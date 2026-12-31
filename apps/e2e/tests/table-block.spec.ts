import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import type { APIRequestContext, Browser, Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { loginViaUi } from '../helpers.ts';
import { Desk, tableTitles } from './big-database.ts';
import { outline, paragraph, savedDoc, type DocNode } from './editor-helpers.ts';
import { bodyOf, expectFrozen, memberOf, Network, outsiderOf, untilOver, type SafePage } from './live-page.ts';

// A table in a page draws its own cells, buttons and fields there, and an open row with an editor of its own. The page's
// editor took a click on any of that for a click on the block: it selected the table and took the keyboard, and the next
// letter, Backspace or paste put itself in the place of the whole table.

test.use({ permissions: ['clipboard-read', 'clipboard-write'], viewport: { width: 1280, height: 1000 } });

const [TODO, DONE] = [randomUUID(), randomUUID()];
const VIEWS = ['table', 'board', 'calendar', 'timeline'] as const;
type View = (typeof VIEWS)[number];

/** The day of the rows, by the local date as in the app. A calendar shows this month: the 10th leaves room to drag to another day. A timeline begins 14 days before today. */
function dayFor(view: View): string {
  const now = new Date();
  return new Date(Date.UTC(now.getFullYear(), now.getMonth(), view === 'timeline' ? now.getDate() : 10)).toISOString().slice(0, 10);
}

interface Plan {
  desk: Desk;
  id: string;
  databaseId: string;
  /** The page of the first row, "One". */
  row: string;
  safePage: SafePage;
  props: { stage: string; note: string; done: string; day: string };
}

const docOf = (content: DocNode[]) => JSON.stringify({ type: 'doc', content });
const tableOf = (databaseId: string, viewId: string | null = null): DocNode => ({ type: 'databaseView', attrs: { databaseId, viewId } });

async function newPlan(request: APIRequestContext, { view = 'table', row = [paragraph('alpha beta gamma')] }: { view?: View; row?: DocNode[] } = {}): Promise<Plan> {
  const desk = await Desk.open(request);
  const { id: databaseId } = await desk.database('Tasks');
  const options = [{ id: TODO, name: 'Todo', color: 'gray' }, { id: DONE, name: 'Finished', color: 'green' }];
  const props = {
    stage: await desk.property(databaseId, 'Stage', 'select', { options }),
    note: await desk.property(databaseId, 'Note', 'text'),
    done: await desk.property(databaseId, 'Done', 'checkbox'),
    day: await desk.property(databaseId, 'Day', 'date'),
  };
  const rows: string[] = [];
  for (const title of ['One', 'Two', 'Three']) rows.push(await desk.row(databaseId, title, { [props.stage]: TODO, [props.day]: { start: dayFor(view) } }));
  const config = {
    table: {},
    board: { groupBy: { propertyId: props.stage } },
    calendar: { calendar: { datePropertyId: props.day } },
    timeline: { timeline: { startPropertyId: props.day } },
  }[view];
  const viewId = view === 'table' ? null : await desk.view(databaseId, 'Other', view, config);
  if (row.length > 0) await desk.post('/blocks', { pageId: rows[0], type: 'doc', content: docOf(row) });
  const { id } = await desk.post('/pages', { workspaceId: desk.workspaceId, title: 'The page' });
  await desk.post('/blocks', { pageId: id, type: 'doc', content: docOf([paragraph('Above'), tableOf(databaseId, viewId), paragraph('Below')]) });
  return { desk, id, databaseId, row: rows[0], safePage: { id, title: 'The page', workspaceId: desk.workspaceId, owner: desk.user }, props };
}

/** Opens the page as `user`, and waits until it can be typed in where it can be. */
async function open(page: Page, plan: Plan, user = plan.desk.user, readOnly = false): Promise<void> {
  await loginViaUi(page, user);
  await page.goto(`/page/${plan.id}`);
  await expect(block(page).getByText('Three').first()).toBeVisible();
  if (!readOnly) await untilOver(page, 'live');
}

async function opened(page: Page, request: APIRequestContext, how: Parameters<typeof newPlan>[1] = {}): Promise<Plan> {
  const plan = await newPlan(request, how);
  await open(page, plan);
  return plan;
}

const block = (page: Page) => bodyOf(page).locator('.db-inline-db-node').first();
const frame = (page: Page) => block(page).locator('.db-inline-db-surface').first();
const rowOf = (page: Page, title = 'One') => block(page).locator('.db-table-data-row').filter({ hasText: title });
const panel = (page: Page) => page.locator('.db-peek-panel').first();
const rowText = (page: Page) => panel(page).locator('.ProseMirror').first();

const UNCHANGED = 'paragraph("Above") databaseView paragraph("Below")';
const shape = (editor: Locator): Promise<string> =>
  editor.evaluate((el) => (el as unknown as { editor: { getJSON: () => DocNode } }).editor.getJSON()).then(outline);
/** Whether the page has the keyboard, and whether its table is selected. */
const pageHas = (page: Page) =>
  bodyOf(page).evaluate((el) => {
    const { selection } = (el as unknown as { editor: { state: { selection: { node?: { type: { name: string } } } } } }).editor.state;
    return { keyboard: document.activeElement === el, table: selection.node?.type.name === 'databaseView' };
  });

/**
 * The page is as it was, here and on the server. That nothing more is on its way there shows once something typed later has
 * arrived: a line below the table, which can be typed in as before.
 */
async function expectUntouched(page: Page, { desk, id, databaseId }: Plan): Promise<void> {
  expect(await shape(bodyOf(page))).toBe(UNCHANGED);
  // Enter opens again what was closed: a menu lies over the line below.
  if (await page.locator('.db-popover').isVisible()) await page.keyboard.press('Escape');
  await expect(page.locator('.db-popover')).toHaveCount(0);
  if (await panel(page).isVisible()) await panel(page).getByRole('button', { name: 'Close', exact: true }).last().click();
  await expect(panel(page)).toHaveCount(0);
  await bodyOf(page).locator(':scope > p').last().click();
  await page.keyboard.press('End');
  await page.keyboard.type(' and on');
  await expect.poll(async () => outline(await savedDoc(desk.request, desk.user, id)), { timeout: 10_000 }).toBe('paragraph("Above") databaseView paragraph("Below and on")');
  expect((await savedDoc(desk.request, desk.user, id))!.content![1].attrs).toMatchObject({ databaseId });
}

const rowData = ({ desk, row }: Plan) => desk.get<{ title: string; values: Record<string, unknown> }>(`/rows/${row}`);
const storedRow = async ({ desk, row }: Plan) => outline(await savedDoc(desk.request, desk.user, row));
const expectRow = (plan: Plan, expected: string) => expect.poll(() => storedRow(plan), { timeout: 10_000 }).toBe(expected);

async function openRow(page: Page, title = 'One', editable = true): Promise<void> {
  await rowOf(page, title).hover();
  await rowOf(page, title).locator('.db-row-open-btn').click();
  await expect(rowText(page)).toHaveAttribute('contenteditable', String(editable));
  if (!editable) return;
  await expect.poll(() => rowText(page).evaluate((el) => (el as unknown as { editor: { extensionManager: { extensions: { name: string }[] } } }).editor.extensionManager.extensions.some(({ name }) => name === 'collaboration'))).toBe(true);
}

const centre = async (what: Locator): Promise<[number, number]> => {
  const box = (await what.boundingBox())!;
  return [box.x + box.width / 2, box.y + box.height / 2];
};
/** On the frame around the table, left of it. */
const onFrame = async (page: Page): Promise<[number, number]> => {
  const box = (await frame(page).boundingBox())!;
  return [box.x + 4, box.y + box.height / 2];
};
async function drag(page: Page, from: [number, number], to: [number, number]): Promise<void> {
  await page.mouse.move(...from);
  await page.mouse.down();
  await page.mouse.move(from[0] + 6, from[1] + 6, { steps: 3 });
  await page.mouse.move(...to, { steps: 12 });
  await page.mouse.up();
}

const CLICKS: Record<string, { click: (page: Page) => Promise<void>; focus?: string }> = {
  'the tab of a view': { click: (page) => block(page).locator('.db-tab').first().click(), focus: '.db-tab' },
  'the search field': { click: (page) => block(page).locator('.db-search-input').click(), focus: '.db-search-input' },
  'the filter, closed with Escape': {
    click: async (page) => {
      await block(page).locator('.db-bar').getByRole('button', { name: /filter/i }).first().click();
      await expect(page.locator('.db-popover')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.locator('.db-popover')).toHaveCount(0);
    },
    focus: '.db-tool-btn',
  },
  'the menu of a column, closed with Escape': {
    click: async (page) => {
      await block(page).locator('.db-th-btn').nth(1).click();
      await expect(page.locator('.db-popover')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.locator('.db-popover')).toHaveCount(0);
    },
    focus: '.db-th-btn',
  },
  'a title cell': { click: (page) => rowOf(page).locator('.db-cell-title').click() },
  'a text cell': { click: (page) => rowOf(page).locator('[data-cell$="-2"]').click() },
  'a checkbox': { click: (page) => rowOf(page).locator('.db-checkbox-btn').click(), focus: '.db-checkbox-btn' },
  'the tick box of a row': {
    click: async (page) => {
      await rowOf(page).hover();
      await rowOf(page).locator('.db-row-checkbox').click();
    },
    focus: '.db-row-checkbox',
  },
  'the name of the table': { click: (page) => block(page).locator('.db-inline-view-title').click() },
  'a row, closed with its button': {
    click: async (page) => {
      await openRow(page);
      await panel(page).getByRole('button', { name: 'Close', exact: true }).click();
      await expect(panel(page)).toHaveCount(0);
    },
    focus: '.db-row-open-btn',
  },
  'a row, closed with Escape': {
    click: async (page) => {
      await openRow(page);
      await page.keyboard.press('Escape');
      await expect(panel(page)).toHaveCount(0);
    },
    focus: '.db-row-open-btn',
  },
};
const KEYS = { 'a letter': 'x', Backspace: 'Backspace', Delete: 'Delete', Enter: 'Enter', paste: 'ControlOrMeta+v' };

for (const [what, { click, focus }] of Object.entries(CLICKS)) test.describe(`a click on ${what}`, () => {
  for (const [name, key] of Object.entries(KEYS)) test(`then ${name}: the page stays as it is`, async ({ page, request }) => {
    const plan = await opened(page, request);
    await page.evaluate(() => navigator.clipboard.writeText('pasted'));
    await click(page);
    expect(await pageHas(page)).toEqual({ keyboard: false, table: false });
    if (focus) await expect(block(page).locator(`${focus}:focus`), 'the keyboard is where the click was').toHaveCount(1);
    await page.keyboard.press(key);
    await expectUntouched(page, plan);
  });
});

test.describe('in the text of a row that is open in the panel', () => {
  const WORDS = 'alpha beta gamma';
  const line = (page: Page, text = WORDS) => rowText(page).locator('p', { hasText: text }).first();
  const end = async (page: Page) => {
    await line(page).click();
    await page.keyboard.press('End');
  };
  /** Marks the first word with the mouse. */
  const markWord = async (page: Page) => {
    const box = await line(page).evaluate((el) => {
      const range = document.createRange();
      range.setStart(el.firstChild!, 0);
      range.setEnd(el.firstChild!, 5);
      const { left, right, top, height } = range.getBoundingClientRect();
      return { left, right, y: top + height / 2 };
    });
    await page.mouse.move(box.left + 1, box.y);
    await page.mouse.down();
    await page.mouse.move((box.left + box.right) / 2, box.y, { steps: 5 });
    await page.mouse.move(box.right, box.y, { steps: 5 });
    await page.mouse.up();
    await expect.poll(() => page.evaluate(() => String(getSelection()))).toBe('alpha');
  };
  const DOES: Record<string, { row?: DocNode[]; does: (page: Page) => Promise<void>; stored: string }> = {
    'typed at once': { does: async (page) => { await end(page); await page.keyboard.type(' XYZ'); }, stored: `paragraph("${WORDS} XYZ")` },
    'typed after a while': { does: async (page) => { await end(page); await page.waitForTimeout(1_500); await page.keyboard.type(' XYZ'); }, stored: `paragraph("${WORDS} XYZ")` },
    'typed after a second click elsewhere': {
      row: [paragraph(WORDS), paragraph('second')],
      does: async (page) => { await end(page); await page.keyboard.type('1'); await line(page, 'second').click(); await page.keyboard.press('End'); await page.keyboard.type('2'); },
      stored: `paragraph("${WORDS}1") paragraph("second2")`,
    },
    Enter: { does: async (page) => { await end(page); await page.keyboard.press('Enter'); await page.keyboard.type('next'); }, stored: `paragraph("${WORDS}") paragraph("next")` },
    'Backspace in an empty row': { row: [], does: async (page) => { await rowText(page).click(); await page.keyboard.press('Backspace'); await page.keyboard.type('new'); }, stored: 'paragraph("new")' },
    'marked with the mouse and typed over': { does: async (page) => { await markWord(page); await page.keyboard.type('X'); }, stored: 'paragraph("X beta gamma")' },
    'a double click and typed over': { does: async (page) => { await line(page).dblclick({ position: { x: 10, y: 10 } }); await page.keyboard.type('X'); }, stored: 'paragraph("X beta gamma")' },
    'everything selected and typed over': { does: async (page) => { await line(page).click(); await page.keyboard.press('ControlOrMeta+a'); await page.keyboard.type('X'); }, stored: 'paragraph("X")' },
    'pasted': { does: async (page) => { await page.evaluate(() => navigator.clipboard.writeText(' pasted')); await end(page); await page.keyboard.press('ControlOrMeta+v'); }, stored: `paragraph("${WORDS} pasted")` },
    'cut': { does: async (page) => { await markWord(page); await page.keyboard.press('ControlOrMeta+x'); await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('alpha'); }, stored: 'paragraph(" beta gamma")' },
    'undone': { does: async (page) => { await end(page); await page.keyboard.type(' gone'); await expect(line(page)).toHaveText(`${WORDS} gone`); await page.keyboard.press('ControlOrMeta+z'); await expect(line(page)).toHaveText(WORDS); await page.keyboard.type('!'); }, stored: `paragraph("${WORDS}!")` },
    'the "/" menu': {
      does: async (page) => { await end(page); await page.keyboard.press('Enter'); await page.keyboard.type('/divider'); await page.getByRole('menu', { name: 'Insert block' }).getByRole('menuitem').filter({ has: page.getByText('Divider', { exact: true }) }).click(); await page.keyboard.type('after'); },
      stored: `paragraph("${WORDS}") horizontalRule paragraph("after")`,
    },
    'a person mentioned with "@"': {
      does: async (page) => { await end(page); await page.keyboard.type(' @E2E'); await page.locator('.edit2-mention-item').filter({ hasText: 'E2E User' }).first().click(); await expect(rowText(page).locator('.edit2-mention-chip')).toBeVisible(); },
      stored: `paragraph("${WORDS} " mention " ")`,
    },
    'a to-do ticked': {
      row: [{ type: 'taskList', content: [{ type: 'taskItem', attrs: { checked: false }, content: [{ type: 'text', text: 'milk' }] }] }],
      does: async (page) => { await rowText(page).locator('input[type=checkbox]').click(); await expect(rowText(page).locator('input[type=checkbox]')).toBeChecked(); await rowText(page).getByText('milk').click(); await page.keyboard.press('End'); await page.keyboard.type('!'); },
      stored: 'taskList(taskItem("milk!"))',
    },
    'an accent put together from two keys': {
      does: async (page) => {
        await end(page);
        const keys = await page.context().newCDPSession(page);
        await keys.send('Input.imeSetComposition', { text: '´', selectionStart: 1, selectionEnd: 1 });
        await keys.send('Input.insertText', { text: 'é' });
        await page.keyboard.type('!');
      },
      stored: `paragraph("${WORDS}é!")`,
    },
    'the panel made as large as the page': { does: async (page) => { await panel(page).getByRole('button', { name: 'Open as full page' }).click(); await end(page); await page.keyboard.type('!'); }, stored: `paragraph("${WORDS}!")` },
    'pasted from the menu of a right click': {
      does: async (page) => { await page.evaluate(() => navigator.clipboard.writeText('PASTED ')); await line(page).click({ button: 'right', position: { x: 2, y: 10 } }); await expect(page.getByRole('menu')).toHaveCount(1); await page.getByRole('menuitem', { name: /^Paste/ }).click(); },
      stored: `paragraph("PASTED ${WORDS}")`,
    },
  };
  for (const [what, { row, does, stored }] of Object.entries(DOES)) test(what, async ({ page, request }) => {
    const plan = await opened(page, request, row ? { row } : {});
    await openRow(page);
    await does(page);
    await expectRow(plan, stored);
    await expectUntouched(page, plan);
    expect(await storedRow(plan)).toBe(stored);
  });
});

test('the title and a property of a row in the panel take what is typed', async ({ page, request }) => {
  const plan = await opened(page, request);
  await openRow(page);
  const field = panel(page).locator('.db-peek-prop-row').filter({ hasText: 'Note' }).locator('.db-peek-prop-val');
  await field.locator('> *').first().click();
  await page.keyboard.type('a note');
  await page.keyboard.press('Enter');
  await panel(page).getByLabel('Page title').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' more');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await rowData(plan)).title).toBe('One more');
  await expect.poll(async () => (await rowData(plan)).values[plan.props.note]).toBe('a note');
  await expectUntouched(page, plan);
});

test('a row with a table of its own: a row opened from there takes what is typed, and both pages keep their table', async ({ page, request }) => {
  const plan = await newPlan(request);
  const inner = await plan.desk.database('Inner');
  const innerRow = await plan.desk.row(inner.id, 'Deep');
  await plan.desk.post('/blocks', { pageId: innerRow, type: 'doc', content: docOf([paragraph('deep text')]) });
  const { id: outerRow } = { id: await plan.desk.row(plan.databaseId, 'Nest') };
  await plan.desk.post('/blocks', { pageId: outerRow, type: 'doc', content: docOf([paragraph('In the row'), tableOf(inner.id), paragraph('End')]) });
  await open(page, plan);
  await openRow(page, 'Nest');
  const nested = rowText(page).locator('.db-inline-db-node');
  await nested.locator('.db-inline-view-title').click();
  await page.keyboard.press('Backspace');
  const deep = nested.locator('.db-table-data-row').filter({ hasText: 'Deep' });
  await deep.hover();
  await deep.locator('.db-row-open-btn').click();
  const text = nested.locator('.db-peek-panel .ProseMirror');
  await expect(text).toHaveAttribute('contenteditable', 'true');
  await text.getByText('deep text').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' XYZ');
  await expect.poll(async () => outline(await savedDoc(request, plan.desk.user, innerRow)), { timeout: 10_000 }).toBe('paragraph("deep text XYZ")');
  await nested.locator('.db-peek-panel').getByRole('button', { name: 'Close', exact: true }).click();
  await expect(nested.locator('.db-peek-panel')).toHaveCount(0);
  await rowText(page).getByText('End', { exact: true }).click();
  await page.keyboard.press('End');
  await page.keyboard.type('!');
  await expect.poll(async () => outline(await savedDoc(request, plan.desk.user, outerRow)), { timeout: 10_000 }).toBe('paragraph("In the row") databaseView paragraph("End!")');
  await expectUntouched(page, plan);
});

// A table that somebody has selected on purpose is the one case in which the page has the keyboard before the click.
test.describe('the table is selected, and then something in it is clicked', () => {
  const INSIDE: Record<string, (page: Page) => Promise<void>> = {
    'the search field': async (page) => { await block(page).locator('.db-search-input').click(); await page.keyboard.type('Two'); await expect(block(page).locator('.db-search-input')).toHaveValue('Two'); },
    'the tick box of a row': async (page) => { await rowOf(page).hover(); await rowOf(page).locator('.db-row-checkbox').click(); await page.keyboard.press('Backspace'); },
    'the name of the table': async (page) => { await block(page).locator('.db-inline-view-title').click(); await page.keyboard.press('Backspace'); },
    'the text of a row': async (page) => { await openRow(page); await rowText(page).getByText('alpha').click(); await page.keyboard.press('End'); await page.keyboard.type('!'); await expect(rowText(page)).toHaveText('alpha beta gamma!'); },
  };
  for (const [what, does] of Object.entries(INSIDE)) test(what, async ({ page, request }) => {
    const plan = await opened(page, request);
    await page.mouse.click(...(await onFrame(page)));
    expect(await pageHas(page)).toEqual({ keyboard: true, table: true });
    await does(page);
    await expectUntouched(page, plan);
  });
});

test.describe('dragging in the table', () => {
  const below = (page: Page) => centre(bodyOf(page).locator(':scope > p').last());
  const grip = async (page: Page) => {
    await rowOf(page).hover();
    return centre(rowOf(page).locator('.db-row-drag-handle'));
  };
  const card = (page: Page) => centre(block(page).locator('.db-board-card').filter({ hasText: 'One' }));
  const chip = (page: Page) => centre(block(page).locator('.db-cal-chip').filter({ hasText: 'One' }));
  const headers = (page: Page) => block(page).locator('.db-table-th').allInnerTexts().then((all) => all.map((name) => name.trim()).filter(Boolean));

  test('a row to another place among the rows', async ({ page, request }) => {
    const plan = await opened(page, request);
    await drag(page, await grip(page), await centre(rowOf(page, 'Three')));
    await expect(tableTitles(page)).toHaveText(['Two', 'Three', 'One']);
    await expectUntouched(page, plan);
  });

  test('a card to another column', async ({ page, request }) => {
    const plan = await opened(page, request, { view: 'board' });
    await drag(page, await card(page), await centre(block(page).locator('.db-board-col').filter({ hasText: 'Finished' })));
    await expect.poll(async () => (await rowData(plan)).values[plan.props.stage]).toBe(DONE);
    await expectUntouched(page, plan);
  });

  test('an entry of the calendar to another day', async ({ page, request }) => {
    const plan = await opened(page, request, { view: 'calendar' });
    const before = JSON.stringify((await rowData(plan)).values[plan.props.day]);
    const day = block(page).locator('.db-cal-cell:not(.is-outside)').filter({ has: page.locator('.db-cal-day-num', { hasText: /^17$/ }) });
    await drag(page, await chip(page), await centre(day));
    await expect.poll(async () => JSON.stringify((await rowData(plan)).values[plan.props.day])).toBe(before.replace(/-10"/g, '-17"'));
    await expectUntouched(page, plan);
  });

  test('a column to another place, and a column made wider', async ({ page, request }) => {
    const plan = await opened(page, request);
    const stage = block(page).locator('.db-table-th').filter({ hasText: 'Stage' });
    expect((await headers(page)).slice(0, 3)).toEqual(['Name', 'Stage', 'Note']);
    await drag(page, await centre(block(page).locator('.db-table-th').filter({ hasText: 'Note' }).locator('.db-th-btn')), await centre(stage));
    await expect.poll(async () => (await headers(page)).slice(0, 3)).toEqual(['Name', 'Note', 'Stage']);
    const { width } = (await stage.boundingBox())!;
    const edge = await centre(stage.locator('[class*=resiz]').first());
    await drag(page, edge, [edge[0] + 60, edge[1]]);
    await expect.poll(async () => Math.round((await stage.boundingBox())!.width - width)).toBeGreaterThan(40);
    await expectUntouched(page, plan);
  });

  for (const [what, view, from] of [
    ['a row', 'table', grip],
    ['a card', 'board', card],
    ['an entry of the calendar', 'calendar', chip],
    ['the tab of a view', 'table', (page: Page) => centre(block(page).locator('.db-tab').first())],
    ['the name of the table', 'table', (page: Page) => centre(block(page).locator('.db-inline-view-title'))],
  ] as const) test(`${what} let go on the text of the page changes nothing there`, async ({ page, request }) => {
    const plan = await opened(page, request, { view });
    await drag(page, await from(page), await below(page));
    await page.waitForTimeout(300);
    await expectUntouched(page, plan);
  });
});

// The page is told that what is dragged in the table is nothing to put anywhere. That may not outlast the drag: React often takes
// the dragged card out of the page before the drag is over, and then the page is not told of its end.
test.describe('after a drag in the table, what is dropped on the page from outside arrives', () => {
  /** Drops this on the line "Below" as the system does it, without the mouse having moved over the page before. */
  async function dropFromOutside(page: Page, data: { items: { mimeType: string; data: string }[]; files?: string[] }): Promise<void> {
    const box = (await bodyOf(page).locator(':scope > p').last().boundingBox())!;
    const system = await page.context().newCDPSession(page);
    for (const type of ['dragEnter', 'dragOver', 'drop'] as const)
      await system.send('Input.dispatchDragEvent', { type, x: box.x + 3, y: box.y + box.height / 2, data: { files: [], ...data, dragOperationsMask: 1 } });
  }
  const dragging = (page: Page) => bodyOf(page).evaluate((el) => (el as unknown as { editor: { view: { dragging: unknown } } }).editor.view.dragging !== null);
  const press = async (page: Page, from: [number, number]) => {
    await page.mouse.move(...from);
    await page.mouse.down();
    await page.mouse.move(from[0] + 6, from[1] + 6, { steps: 3 });
  };
  const grip = async (page: Page) => {
    await rowOf(page).hover();
    return centre(rowOf(page).locator('.db-row-drag-handle'));
  };
  const entry = (page: Page, of: string) => centre(block(page).locator(of).filter({ hasText: 'One' }));
  const ENDS: Record<string, { view: View; does: (page: Page, plan: Plan) => Promise<void> }> = {
    'a card let go in another column': {
      view: 'board',
      does: async (page, plan) => {
        await drag(page, await entry(page, '.db-board-card'), await centre(block(page).locator('.db-board-col').filter({ hasText: 'Finished' })));
        await expect.poll(async () => (await rowData(plan)).values[plan.props.stage]).toBe(DONE);
      },
    },
    'a row let go in another place': { view: 'table', does: async (page) => { await drag(page, await grip(page), await centre(rowOf(page, 'Three'))); await expect(tableTitles(page)).toHaveText(['Two', 'Three', 'One']); } },
    'an entry let go on another day': {
      view: 'calendar',
      does: async (page, plan) => {
        const day = block(page).locator('.db-cal-cell:not(.is-outside)').filter({ has: page.locator('.db-cal-day-num', { hasText: /^17$/ }) });
        await drag(page, await entry(page, '.db-cal-chip'), await centre(day));
        await expect.poll(async () => JSON.stringify((await rowData(plan)).values[plan.props.day])).toContain('-17');
      },
    },
    'a drag ended with Escape': {
      view: 'board',
      does: async (page) => { await press(page, await entry(page, '.db-board-card')); await page.keyboard.press('Escape'); await page.mouse.up(); },
    },
    'a drag let go outside the window': {
      view: 'board',
      does: async (page) => { await press(page, await entry(page, '.db-board-card')); await page.mouse.move(-40, 300, { steps: 5 }); await page.mouse.up(); },
    },
  };
  for (const [how, { view, does }] of Object.entries(ENDS)) test(how, async ({ page, request }, info) => {
    const plan = await opened(page, request, { view });
    await does(page, plan);
    await expect.configure({ soft: true }).poll(() => dragging(page), { message: 'the page has forgotten the drag', timeout: 3_000 }).toBe(false);
    await dropFromOutside(page, { items: [{ mimeType: 'text/plain', data: 'from outside ' }] });
    await expect.poll(async () => outline(await savedDoc(request, plan.desk.user, plan.id)), { timeout: 10_000 }).toBe('paragraph("Above") databaseView paragraph("from outside Below")');
    const picture = info.outputPath('dot.png');
    writeFileSync(picture, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
    const sent = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith(`/pages/${plan.id}/images`), { timeout: 10_000 });
    await dropFromOutside(page, { items: [], files: [picture] });
    expect((await sent).status(), 'the page has taken the picture').toBe(200);
  });
});

// Popovers are drawn at the end of the document, where the page's editor hears nothing of a click. Everything else that opens,
// dialogs too, is drawn in the table.
test.describe('what opens over the table', () => {
  const tool = (page: Page, name: string) => block(page).locator('.db-bar').getByRole('button', { name, exact: true }).click();
  const popover = (page: Page) => page.locator('.db-popover').last();
  const cell = (page: Page, index: number) => rowOf(page).locator(`[data-cell$="-${index}"]`).click();
  const inRow = (does: (page: Page) => Promise<void>) => async (page: Page) => {
    await openRow(page);
    await does(page);
  };
  interface Opens { drawn: 'at the end of the document' | 'in the table'; view?: View; open: (page: Page, plan: Plan) => Promise<void>; what?: (page: Page) => Locator }
  const END = 'at the end of the document';
  const OPENS: Record<string, Opens> = {
    'the menu of a view': { drawn: END, open: (page) => block(page).locator('.db-tab-more').click() },
    'a new view': { drawn: END, open: (page) => tool(page, 'Add view') },
    'the filter': { drawn: END, open: (page) => tool(page, 'Filter') },
    'the sort': { drawn: END, open: (page) => tool(page, 'Sort') },
    'the grouping': { drawn: END, open: (page) => tool(page, 'Group') },
    'the columns to show': { drawn: END, open: (page) => tool(page, 'Properties') },
    'more actions': { drawn: END, open: (page) => tool(page, 'More database actions') },
    'more ways to a new row': { drawn: END, open: (page) => tool(page, 'More new row options') },
    'the menu of a column': { drawn: END, open: (page) => block(page).locator('.db-th-btn').nth(1).click() },
    'the choices of a cell': { drawn: END, open: (page) => cell(page, 1) },
    'the date of a cell': { drawn: END, open: (page) => cell(page, 4) },
    'the files of a cell': { drawn: END, open: (page) => cell(page, 5) },
    'the people of a cell': { drawn: END, open: (page) => cell(page, 6) },
    'a property for the ticked rows': {
      drawn: END,
      open: async (page) => { await rowOf(page).hover(); await rowOf(page).locator('.db-row-checkbox').click(); await block(page).getByRole('button', { name: 'Set property' }).click(); },
    },
    'the import of a file': {
      drawn: 'in the table',
      open: async (page) => { await tool(page, 'More database actions'); await page.getByRole('menuitem', { name: 'Import CSV' }).click(); },
      what: (page) => page.locator('.db-csv-dialog'),
    },
    'the question about the sort': {
      drawn: 'in the table',
      open: async (page, plan) => {
        const [view] = await plan.desk.get<{ id: string }[]>(`/databases/${plan.databaseId}/views`);
        await plan.desk.patch(`/views/${view.id}`, { config: { v: 1, sorts: [{ propertyId: plan.props.day, direction: 'asc' }] } });
        await page.reload();
        await expect(rowOf(page, 'Three')).toBeVisible();
        await untilOver(page, 'live');
        await rowOf(page).hover();
        await drag(page, await centre(rowOf(page).locator('.db-row-drag-handle')), await centre(rowOf(page, 'Three')));
      },
      what: (page) => page.locator('.modal-dialog'),
    },
    'all entries of a day': {
      drawn: 'in the table',
      view: 'calendar',
      open: async (page, plan) => {
        for (const title of ['Four', 'Five']) await plan.desk.row(plan.databaseId, title, { [plan.props.day]: { start: dayFor('calendar') } });
        await page.reload();
        await untilOver(page, 'live');
        await block(page).locator('.db-cal-more-btn').click();
      },
      what: (page) => page.locator('.db-cal-overflow-modal'),
    },
    'the menu of an open row': { drawn: 'in the table', open: inRow((page) => panel(page).getByRole('button', { name: 'Row options' }).click()), what: (page) => panel(page).locator('.db-peek-menu') },
    'the question whether to delete an open row': {
      drawn: 'in the table',
      open: inRow(async (page) => { await panel(page).getByRole('button', { name: 'Row options' }).click(); await panel(page).getByRole('menuitem', { name: 'Delete row' }).click(); }),
      what: (page) => panel(page).locator('.db-peek-confirm'),
    },
    'a new property in an open row': { drawn: END, open: inRow((page) => panel(page).getByRole('button', { name: 'Add a property' }).click()) },
    'the icon of an open row': { drawn: 'in the table', open: inRow(async (page) => { await panel(page).getByLabel('Page title').hover(); await panel(page).getByRole('button', { name: 'Add icon' }).click(); }), what: (page) => panel(page).locator('.icon-picker') },
    'the cover of an open row': { drawn: 'in the table', open: inRow(async (page) => { await panel(page).getByLabel('Page title').hover(); await panel(page).getByRole('button', { name: 'Add cover' }).click(); }), what: (page) => panel(page).locator('.cover-picker') },
  };
  for (const [name, { drawn, view, open: opens, what = popover }] of Object.entries(OPENS)) test(`${name}: a click there and a key leave the page as it is`, async ({ page, request }) => {
    const plan = await newPlan(request, { view });
    await plan.desk.property(plan.databaseId, 'Files', 'files');
    await plan.desk.property(plan.databaseId, 'Who', 'person');
    await open(page, plan);
    await opens(page, plan);
    await expect(what(page)).toBeVisible();
    expect(await what(page).evaluate((el) => (el.closest('.db-inline-view') ? 'in the table' : 'at the end of the document'))).toBe(drawn);
    await what(page).click({ position: { x: 3, y: 3 } });
    expect(await pageHas(page)).toEqual({ keyboard: false, table: false });
    await page.keyboard.press('x');
    await page.keyboard.press('Backspace');
    expect(await shape(bodyOf(page))).toBe(UNCHANGED);
    if (name === 'all entries of a day') await what(page).getByRole('button', { name: 'Close' }).click();
    else await page.keyboard.press('Escape');
    await expect(what(page)).toHaveCount(0);
    await expectUntouched(page, plan);
  });
});

test.describe('with a finger', () => {
  test.use({ hasTouch: true });

  test('a tap in the table does not select it, and one in the text of an open row leads there', async ({ page, request }) => {
    const plan = await opened(page, request);
    for (const inside of ['.db-inline-view-title', '.db-checkbox-btn', '.db-tab']) {
      await page.touchscreen.tap(...(await centre(block(page).locator(inside).first())));
      await page.waitForTimeout(400); // the browser makes a click of a tap, and sends it after the tap
      expect(await pageHas(page), inside).toEqual({ keyboard: false, table: false });
      await page.keyboard.press('x');
      expect(await shape(bodyOf(page)), inside).toBe(UNCHANGED);
    }
    await rowOf(page).locator('.db-row-open-btn').click();
    await expect(rowText(page)).toHaveAttribute('contenteditable', 'true');
    await page.touchscreen.tap(...(await centre(rowText(page).locator('p').first())));
    await expect(rowText(page)).toBeFocused();
    await page.keyboard.press('End');
    await page.keyboard.type('!');
    await expectRow(plan, 'paragraph("alpha beta gamma!")');
    await panel(page).getByRole('button', { name: 'Close', exact: true }).click();
    await expectUntouched(page, plan);
  });

  test('a tap on the frame selects the table', async ({ page, request }) => {
    const plan = await opened(page, request);
    // At its upper edge: near a row the browser takes a finger for the row's, which has more to click.
    const box = (await frame(page).boundingBox())!;
    await page.touchscreen.tap(box.x + box.width / 2, box.y + 3);
    await expect.poll(() => pageHas(page)).toEqual({ keyboard: true, table: true });
    await expectUntouched(page, plan);
  });
});

// Not Tab in the grid: it goes from cell to cell, and behind the last one it makes a new row, as in a table on its own page.
for (const [key, view] of [['Tab', 'board'], ['Shift+Tab', 'table'], ['Shift+Tab', 'board']] as const) test(`${key} leads out of a ${view}, and a letter then does not take its place`, async ({ page, request }) => {
  const plan = await opened(page, request, { view });
  await block(page).locator('.db-search-input').click();
  const inTable = () => block(page).evaluate((el) => el.contains(document.activeElement));
  let presses = 0;
  while (await inTable()) {
    expect(++presses, 'out of the table at last').toBeLessThan(80);
    await page.keyboard.press(key);
  }
  expect(presses, 'it was in there').toBeGreaterThan(0);
  const back = key === 'Shift+Tab';
  expect(await pageHas(page)).toEqual({ keyboard: back, table: false });
  await page.keyboard.press('x');
  expect(await shape(bodyOf(page))).toBe(back ? 'paragraph("xAbove") databaseView paragraph("Below")' : UNCHANGED);
});

test('a table drawn as a timeline: an entry that is clicked opens, and the page stays as it is', async ({ page, request }) => {
  const plan = await opened(page, request, { view: 'timeline' });
  await block(page).locator('.db-timeline-bar-label').filter({ hasText: 'One' }).click();
  await expect(rowText(page)).toHaveAttribute('contenteditable', 'true');
  await rowText(page).getByText('alpha').click();
  await page.keyboard.press('End');
  await page.keyboard.type('!');
  await expectRow(plan, 'paragraph("alpha beta gamma!")');
  await expectUntouched(page, plan);
});

test.describe('the block as a whole is still the page\'s', () => {
  const saved = ({ desk, id }: Plan, expected: string) => expect.poll(async () => outline(await savedDoc(desk.request, desk.user, id)), { timeout: 10_000 }).toBe(expected);
  const handle = async (page: Page, of: Locator) => {
    await of.hover();
    await expect(page.locator('.edit2-drag-btn')).toBeVisible();
    // It moves to the block that the mouse is on a moment later.
    const top = (await of.boundingBox())!.y;
    await expect.poll(async () => Math.abs((await page.locator('.edit2-drag-btn').boundingBox())!.y - top)).toBeLessThan(40);
    return centre(page.locator('.edit2-drag-btn'));
  };

  test('selected at its frame, deleted with Backspace, and back with undo', async ({ page, request }) => {
    const plan = await opened(page, request);
    await page.mouse.click(...(await onFrame(page)));
    expect(await pageHas(page)).toEqual({ keyboard: true, table: true });
    await page.keyboard.press('Backspace');
    await saved(plan, 'paragraph("Above") paragraph("Below")');
    await page.keyboard.press('ControlOrMeta+z');
    await saved(plan, UNCHANGED);
    await expect(rowOf(page)).toBeVisible();
  });

  for (const [how, grip] of [['frame', onFrame], ['handle', (page: Page) => handle(page, block(page).locator('.db-inline-view-title'))]] as const) test(`moved by its ${how}`, async ({ page, request }) => {
    const plan = await opened(page, request);
    await drag(page, await grip(page), await centre(bodyOf(page).locator(':scope > p').last()));
    await saved(plan, 'paragraph("Above") paragraph("Below") databaseView');
    await expect(rowOf(page)).toBeVisible();
  });

  test('a line dragged over the table by its handle is not lost', async ({ page, request }) => {
    const plan = await opened(page, request);
    await drag(page, await handle(page, bodyOf(page).locator(':scope > p').first()), await centre(rowOf(page, 'Two')));
    await expect(rowOf(page, 'Two')).toBeVisible();
    await expectUntouched(page, plan);
  });

  test('copied and pasted', async ({ page, request }) => {
    const plan = await opened(page, request);
    await page.mouse.click(...(await onFrame(page)));
    await page.keyboard.press('ControlOrMeta+c');
    await bodyOf(page).locator(':scope > p').last().click();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await page.keyboard.press('ControlOrMeta+v');
    await expect.poll(async () => (outline(await savedDoc(request, plan.desk.user, plan.id)).match(/databaseView/g) ?? []).length, { timeout: 10_000 }).toBe(2);
  });

  test('the arrow keys go from the line above onto the table and past it', async ({ page, request }) => {
    const plan = await opened(page, request);
    await bodyOf(page).getByText('Above').click();
    await page.keyboard.press('End');
    await page.keyboard.press('ArrowRight');
    expect(await pageHas(page)).toEqual({ keyboard: true, table: true });
    await page.keyboard.press('ArrowRight');
    await page.keyboard.type('x');
    await saved(plan, 'paragraph("Above") databaseView paragraph("xBelow")');
    await page.keyboard.press('Backspace');
    await saved(plan, UNCHANGED);
  });

  for (const [how, options] of [['a right click', { button: 'right' }], ['Ctrl and a click', { modifiers: ['Control'] }]] as const) test(`${how} on its name opens the menu of the page, for the block`, async ({ page, request }) => {
    const plan = await opened(page, request);
    await page.evaluate(() => navigator.clipboard.writeText('PASTED'));
    await block(page).locator('.db-inline-view-title').click(options as Parameters<Locator['click']>[0]);
    await expect(page.getByRole('menu')).toHaveCount(1);
    expect((await pageHas(page)).table).toBe(true);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toHaveCount(0);
    await page.keyboard.press('x');
    expect(await shape(bodyOf(page)), 'a letter after the menu').toBe(UNCHANGED);
    await block(page).locator('.db-inline-view-title').click(options as Parameters<Locator['click']>[0]);
    await page.getByRole('menuitem', { name: /^Paste/ }).click();
    await saved(plan, 'paragraph("Above") databaseView paragraph("PASTED") paragraph("Below")');
  });

  test('a click beside the table does not select it', async ({ page, request }) => {
    const plan = await opened(page, request);
    const box = (await bodyOf(page).boundingBox())!;
    const [, y] = await onFrame(page);
    await page.mouse.click(box.x - 30, y);
    await expectUntouched(page, plan);
  });
});

test.describe('with others', () => {
  const second = async (browser: Browser) => (await browser.newContext({ viewport: { width: 1280, height: 1000 } })).newPage();

  test('someone types on the page and in the row at the same time: everything arrives, the table stays', async ({ page, browser, request }) => {
    const plan = await newPlan(request, { row: [paragraph('alpha'), paragraph('omega')] });
    const bob = await memberOf(request, plan.safePage, 'editor', 'Bob Colleague');
    await open(page, plan);
    const theirs = await second(browser);
    await open(theirs, plan, bob);
    await openRow(page);
    await rowText(page).getByText('alpha').click();
    await page.keyboard.press('End');
    await page.keyboard.type(' one');
    await bodyOf(theirs).getByText('Above').click();
    await theirs.keyboard.press('End');
    await theirs.keyboard.type(' Bob');
    await expect(bodyOf(page).locator(':scope > p').first()).toContainText('Above Bob');
    await page.keyboard.type(' two');
    await openRow(theirs);
    await rowText(theirs).getByText('omega').click();
    await theirs.keyboard.press('End');
    await theirs.keyboard.type(' Bob');
    await expect(rowText(page)).toContainText('omega Bob');
    await page.keyboard.type(' three');
    await expectRow(plan, 'paragraph("alpha one two three") paragraph("omega Bob")');
    await expect.poll(async () => outline(await savedDoc(request, plan.desk.user, plan.id)), { timeout: 10_000 }).toBe('paragraph("Above Bob") databaseView paragraph("Below")');
    await theirs.context().close();
  });

  // Nor is there a guest here: a page with a table cannot be shared with one.
  for (const role of ['viewer', 'commenter'] as const) test(`somebody who may not edit (${role}) clicks in the table and presses keys: the page stays`, async ({ page, request }) => {
    const plan = await newPlan(request);
    await open(page, plan, await memberOf(request, plan.safePage, role, 'Vera Reader'), true);
    for (const key of ['x', 'Backspace', 'Enter']) {
      for (const inside of ['.db-inline-view-title', '.db-tab']) {
        await block(page).locator(inside).first().click();
        await page.keyboard.press(key);
        expect(await shape(bodyOf(page)), key).toBe(UNCHANGED);
      }
    }
    await openRow(page, 'One', false);
    await rowText(page).getByText('alpha').click();
    await page.keyboard.type('x');
    await expect(rowText(page)).toHaveText('alpha beta gamma');
    expect(outline(await savedDoc(request, plan.desk.user, plan.id))).toBe(UNCHANGED);
    expect(await storedRow(plan)).toBe('paragraph("alpha beta gamma")');
  });

  test('while the page waits for its connection, and once it is live again', async ({ page, request }) => {
    const plan = await newPlan(request);
    const net = await Network.on(page);
    await open(page, plan);
    await net.drop('no live editing');
    await expectFrozen(page);
    await block(page).locator('.db-inline-view-title').click();
    await page.keyboard.press('Backspace');
    await block(page).locator('.db-tab').first().click();
    net.restore();
    await untilOver(page, 'live');
    await page.keyboard.press('Backspace');
    await page.keyboard.type('x');
    expect(await shape(bodyOf(page))).toBe(UNCHANGED);
    await expectUntouched(page, plan);
  });
});

// The same fault in the only other block that draws a field to type in over the page.
for (const [type, before, after] of [
  ['mathBlock', { type: 'mathBlock', attrs: { latex: 'a+b' } }, 'mathBlock'],
  ['mathInline', { type: 'paragraph', content: [{ type: 'text', text: 'ask ' }, { type: 'mathInline', attrs: { latex: 'a+b' } }] }, 'paragraph("ask " mathInline)'],
] as const) for (const who of ['its owner', 'a guest']) test(`${who} clicks beside the field of an equation (${type}): the page does not get the keyboard`, async ({ page, request }) => {
  const desk = await Desk.open(request);
  const { id } = await desk.post('/pages', { workspaceId: desk.workspaceId, title: 'Sums' });
  await desk.post('/blocks', { pageId: id, type: 'doc', content: docOf([paragraph('Above'), before as DocNode, paragraph('Below')]) });
  const safePage = { id, title: 'Sums', workspaceId: desk.workspaceId, owner: desk.user };
  await loginViaUi(page, who === 'its owner' ? desk.user : await outsiderOf(request, [safePage], 'Gus Guest'));
  await page.goto(`/page/${id}`);
  await untilOver(page, 'live');
  for (const beside of ['.s4-popover-title', '.s4-math-preview']) {
    await bodyOf(page).locator(type === 'mathBlock' ? '.s4-math-block' : '.s4-math-inline').click();
    await expect(page.locator('.s4-popover-textarea')).toBeFocused();
    await page.locator(beside).click();
    await page.keyboard.type('xy');
    await page.keyboard.press('Backspace');
    expect(await shape(bodyOf(page)), beside).toBe(`paragraph("Above") ${after} paragraph("Below")`);
    await page.locator('.s4-popover-textarea').click();
    await page.keyboard.press('End');
    await page.keyboard.type('+c');
    await page.keyboard.press('Escape');
    await expect(page.locator('.s4-popover')).toHaveCount(0);
  }
  await bodyOf(page).locator(type === 'mathBlock' ? '.s4-math-block' : '.s4-math-inline').click();
  await page.locator('.s4-popover-textarea').fill('c+d');
  await page.locator('.s4-popover-textarea').press('ControlOrMeta+Enter');
  await expect.poll(async () => JSON.stringify(await savedDoc(request, desk.user, id)), { timeout: 10_000 }).toContain('c+d');
});
