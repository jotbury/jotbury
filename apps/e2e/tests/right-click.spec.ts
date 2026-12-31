import { randomUUID } from 'node:crypto';
import type { APIRequestContext, Browser, Locator, Page } from '@playwright/test';
import { outline, workspaceIdOf } from './editor-helpers.ts';
import { expect, test } from './fixtures.ts';
import { loginViaUi, newUser, serverHasGuests, type TestUser } from '../helpers.ts';
import {
  authz, backLive, bodyOf, expectEditable, expectFrozen, failRequests, guestOf, line, memberOf, Network, newSafePage, openAs, passTimeUntil, putCaret, saveOverRest, shownLines, storedDoc, storedLines, TICKET, untilOver,
  type SafePage,
} from './live-page.ts';

// The right-click menu in the text acted where the cursor was, not where the person had clicked: "Delete row" on row 3
// deleted row 2, and "Delete table" on the second table the first one.

type DocNode = Awaited<ReturnType<typeof storedDoc>>;

test.use({ permissions: ['clipboard-read', 'clipboard-write'] });

const table = (...rows: string[][]): DocNode => ({
  type: 'table',
  content: rows.map((cells) => ({ type: 'tableRow', content: cells.map((text) => ({ type: 'tableCell', content: text.split('/').map(line) })) })),
});
/** The first cell is two rows high, the first one of the last row two columns wide. */
const MERGED: DocNode = table(['tall', 'b1', 'c1'], ['b2', 'c2'], ['wide', 'c3']);
MERGED.content![0].content![0].attrs = { rowspan: 2 };
MERGED.content![2].content![0].attrs = { colspan: 2 };
const ROWS = [['a1', 'b1', 'c1'], ['a2', 'b2', 'c2'], ['a3', 'b3', 'c3']];
const DELETED_ROW_3 = [ROWS[0], ROWS[1]];

/** Every table on the screen, by its rows. */
const tables = (page: Page): Promise<string[][][]> =>
  bodyOf(page).locator('table').evaluateAll((all) =>
    all.map((el) => [...(el as HTMLTableElement).rows].map((row) => [...row.cells].map((cell) => {
      const copy = cell.cloneNode(true) as HTMLElement;
      copy.querySelectorAll('.collaboration-cursor__caret').forEach((caret) => caret.remove());
      return (copy.textContent ?? '').replace(/[\u2060\u200b]/g, '');
    }))),
  );

const cell = (page: Page, text: string): Locator => bodyOf(page).locator('td').filter({ hasText: text });
const menu = (page: Page): Locator => page.locator('.context-menu');
const items = (page: Page): Promise<string[]> => menu(page).getByRole('menuitem').allTextContents();
/** A picture of one dot. */
const DOT = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const PICTURE = { name: 'dot.png', mimeType: 'image/png', buffer: Buffer.from(DOT, 'base64') };
const TABLE_ITEMS = ['Add row below', 'Add column right', 'Delete row', 'Delete column', 'Delete table'];

/** Puts the cursor in a cell, and waits until the editor knows of it: a moment after the browser has put it there. */
async function goTo(page: Page, text: string): Promise<void> {
  await cell(page, text).click();
  await expect
    .poll(() => bodyOf(page).evaluate((el) => (el as unknown as { editor: { state: { selection: { $head: { parent: { textContent: string } } } } } }).editor.state.selection.$head.parent.textContent))
    .toBe(text);
}

/** One step back, as soon as the editor has the keyboard again after a menu. */
async function undo(page: Page): Promise<void> {
  await expect(bodyOf(page)).toBeFocused();
  await page.keyboard.press('ControlOrMeta+z');
}

async function choose(page: Page, item: string): Promise<void> {
  await menu(page).getByRole('menuitem', { name: item, exact: true }).click();
  await expect(menu(page)).toHaveCount(0);
}

async function choosePicture(page: Page): Promise<void> {
  const chooser = page.waitForEvent('filechooser');
  await choose(page, 'Image…');
  await (await chooser).setFiles(PICTURE);
}

/** Empty lines, so that the toolbar over marked text does not cover what is clicked next. */
const ROOM = [line(''), line(''), line(''), line('')];

async function opened(page: Page, request: APIRequestContext, content: DocNode[]): Promise<SafePage> {
  const owner = await newUser(request);
  const plan = await newSafePage(request, owner, content);
  await openAs(page, owner, plan);
  await expectEditable(page);
  return plan;
}

async function lock(request: APIRequestContext, plan: SafePage): Promise<void> {
  const locked = await request.patch(`/api/pages/${plan.id}`, { headers: authz(plan.owner), data: { locked: true } });
  expect(locked.ok(), await locked.text()).toBeTruthy();
}

/** Marks the cells from one to the other with the mouse. */
async function markCells(page: Page, from: string, to: string): Promise<void> {
  const [start, end] = [(await cell(page, from).boundingBox())!, (await cell(page, to).boundingBox())!];
  await page.mouse.move(start.x + 12, start.y + start.height / 2);
  await page.mouse.down();
  await page.mouse.move(end.x + end.width / 2, end.y + end.height / 2, { steps: 5 });
  await page.mouse.up();
}
const markedCells = (page: Page): Promise<string[]> => bodyOf(page).locator('.selectedCell').allTextContents();

for (const [item, rows] of [
  ['Add row below', [...ROWS, ['', '', '']]],
  ['Add column right', ROWS.map(([a, b, c]) => [a, b, '', c])],
  ['Delete row', DELETED_ROW_3],
  ['Delete column', ROWS.map(([a, , c]) => [a, c])],
] as const) {
  test(`"${item}" acts on the row and column that were clicked, not on those with the cursor`, async ({ page, request }) => {
    const plan = await opened(page, request, [table(...ROWS), line('below')]);
    await goTo(page, 'a2');
    await cell(page, 'b3').click({ button: 'right' });
    await choose(page, item);
    await expect.poll(() => tables(page)).toEqual([rows]);
    await expect.poll(async () => (await storedDoc(request, plan)).content![0].content!.length).toBe(rows.length);

    // One step back for one thing done: the click itself is none.
    await undo(page);
    await expect.poll(() => tables(page)).toEqual([ROWS]);
  });
}

test('"Delete table" deletes the table that was clicked, and is not offered on a line of text', async ({ page, request }) => {
  await opened(page, request, [line('above'), table(['one']), line('between'), table(['two']), line('below')]);
  await goTo(page, 'one');
  await bodyOf(page).getByText('below').click({ button: 'right' });
  expect((await items(page)).filter((item) => TABLE_ITEMS.includes(item))).toEqual([]);
  await page.keyboard.press('Escape');

  await goTo(page, 'one');
  await cell(page, 'two').click({ button: 'right' });
  await choose(page, 'Delete table');
  await expect.poll(() => tables(page)).toEqual([[['one']]]);
});

test('on a page just opened, a right-click in a table offers what can be done with it, there', async ({ page, request }) => {
  await opened(page, request, [line('above'), table(...ROWS)]);
  await cell(page, 'b3').click({ button: 'right' });
  expect((await items(page)).slice(-5)).toEqual(TABLE_ITEMS);
  await choose(page, 'Delete row');
  await expect.poll(() => tables(page)).toEqual([DELETED_ROW_3]);
});

test('the empty part of a cell and the space beside the text belong to what is there', async ({ page, request }) => {
  const [first, second] = [table(['b1', 'a1'], ['b2/second/third/fourth', 'a2'], ['b3', 'a3'], ['b4', 'a4'], ['b5', 'a5']), line('a short line')];
  const list = (text: string): DocNode[] => [{ type: 'bulletList', content: [{ type: 'listItem', content: [line(text)] }] }];
  first.content![3].content![1].content = list('a4');
  first.content![4].content![0].content = list('b5');
  await opened(page, request, [first, second, line('the last line')]);
  // Below the only line of a cell, where the next thing on the page is the next row, above it, and above the list in one, also
  // in the first cell of a row, where the thing before is the row above.
  for (const [clicked, side, left] of [
    ['a2', 'bottom', ['a1', 'a3', 'a4', 'a5']],
    ['a3', 'top', ['a1', 'a4', 'a5']],
    ['a4', 'top', ['a1', 'a5']],
    ['b5', 'top', ['a1']],
  ] as const) {
    await goTo(page, 'a1');
    const { height } = (await cell(page, clicked).boundingBox())!;
    await cell(page, clicked).click({ button: 'right', position: { x: 20, y: side === 'top' ? 2 : height - 3 } });
    await choose(page, 'Delete row');
    await expect.poll(async () => (await tables(page))[0].map(([, text]) => text)).toEqual(left);
  }

  // Left of the text, where there is nothing to click on.
  const [body, text] = [(await page.locator('.editor-body').boundingBox())!, (await bodyOf(page).getByText('a short line').boundingBox())!];
  await goTo(page, 'a1');
  await page.mouse.click(Math.max(body.x + 1, text.x - 20), text.y + text.height / 2, { button: 'right' });
  await choose(page, 'Heading');
  await expect(bodyOf(page).locator('h2')).toHaveText(['a short line']);
});

test('between two blocks the click counts for the text, and not for the table or the divider above it', async ({ page, request }) => {
  const plan = await opened(page, request, [
    line('the first line'), table(['one']), { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'below the table' }] }, { type: 'horizontalRule' }, { type: 'bulletList', content: [{ type: 'listItem', content: [line('an item')] }] }, line('last'),
  ]);
  /** Right-clicks where the editor finds neither the block nor what follows it, but the place between the two. */
  const under = async (block: Locator) => {
    const [x, y] = await block.evaluate((el) => {
      const { view, state } = (el.closest('.ProseMirror') as unknown as {
        editor: { view: { posAtCoords: (at: { left: number; top: number }) => { pos: number; inside: number } | null }; state: { doc: { resolve: (pos: number) => { depth: number } } } };
      }).editor;
      const { left, bottom } = el.getBoundingClientRect();
      const isBetween = (top: number) => {
        const found = view.posAtCoords({ left: left + 40, top });
        return found !== null && found.inside < 0 && state.doc.resolve(found.pos).depth === 0;
      };
      // Whole numbers: the browser rounds the place of a click.
      return [Math.round(left) + 40, Array.from({ length: 20 }, (_, i) => Math.ceil(bottom) + i).find(isBetween) ?? -1];
    });
    expect(y).toBeGreaterThan(0);
    await page.mouse.click(x, y, { button: 'right' });
  };
  await goTo(page, 'one');
  await under(bodyOf(page).locator('table'));
  expect((await items(page)).filter((item) => TABLE_ITEMS.includes(item))).toEqual([]);
  await choose(page, 'Heading');
  await expect(bodyOf(page).locator('h2')).toHaveText(['below the table']);

  await page.evaluate(() => navigator.clipboard.writeText('PASTED'));
  await goTo(page, 'one');
  await under(bodyOf(page).locator('hr'));
  await choose(page, 'Paste');
  await expect(bodyOf(page).locator('li')).toHaveText(['PASTEDan item']);
  await expect.poll(async () => (await storedDoc(request, plan)).content!.map(({ type }) => type)).toEqual(['paragraph', 'table', 'heading', 'horizontalRule', 'bulletList', 'paragraph']);

  // Above the first line there is a part of the page that has no text.
  await goTo(page, 'one');
  const [body, text] = [(await page.locator('.editor-body').boundingBox())!, (await bodyOf(page).boundingBox())!];
  expect(text.y).toBeGreaterThan(body.y + 6);
  await page.mouse.click(body.x + 40, body.y + 5, { button: 'right' });
  await choose(page, 'Heading');
  await expect(bodyOf(page).locator('h2')).toHaveText(['the first line', 'below the table']);
});

test('beside a table the click counts for the row next to it', async ({ page, request }) => {
  await opened(page, request, [line('above'), table(...ROWS, ['a4', 'b4', 'c4']), line('below')]);
  const { x, width } = (await page.locator('.editor-body').boundingBox())!;
  for (const [clicked, beside, left] of [
    ['a2', x + 1, [ROWS[0], ROWS[2], ['a4', 'b4', 'c4']]],
    ['a3', x + width - 2, [ROWS[0], ['a4', 'b4', 'c4']]],
  ] as const) {
    await goTo(page, 'a1');
    const row = (await cell(page, clicked).boundingBox())!;
    await page.mouse.click(beside, row.y + row.height / 2, { button: 'right' });
    await choose(page, 'Delete row');
    await expect.poll(() => tables(page)).toEqual([left]);
  }
});

test('text is changed and pasted where the click was', async ({ page, request }) => {
  const plan = await opened(page, request, [line('the first line'), line('the second line')]);
  await page.evaluate(() => navigator.clipboard.writeText('PASTED'));
  await putCaret(page, 'the first line', 'start');
  await bodyOf(page).getByText('the second line').click({ button: 'right', position: { x: 2, y: 10 } });
  await expect(menu(page).getByRole('menuitem', { name: 'Copy' })).toBeDisabled();
  await choose(page, 'Paste');
  await expect.poll(() => shownLines(page)).toEqual(['the first line', 'PASTEDthe second line']);
  await bodyOf(page).getByText('the first line').click();
  await bodyOf(page).getByText('the second line').click({ button: 'right' });
  await choose(page, 'Heading');
  await expect(bodyOf(page).locator('h2')).toHaveText(['PASTEDthe second line']);

  await bodyOf(page).getByText('the first line').click();
  await bodyOf(page).getByText('the second line').click({ button: 'right' });
  await choosePicture(page);
  await expect.poll(async () => (await storedDoc(request, plan)).content!.map(({ type }) => type).slice(0, 3)).toEqual(['paragraph', 'heading', 'image']);
});

test('a click on marked text keeps it marked, and one beside it does not', async ({ page, request }) => {
  await opened(page, request, [...ROOM, line('some brave words'), ...ROOM, line('another line')]);
  const first = bodyOf(page).getByText('some brave words');
  const mark = async () => {
    await putCaret(page, 'some brave words', 'end');
    await expect(page.getByRole('toolbar', { name: 'Text formatting' })).toHaveCount(0);
    await first.dblclick({ position: { x: 60, y: 10 } });
    // The toolbar comes when the editor knows of it, which is a moment after the browser has marked the word.
    await expect(page.getByRole('toolbar', { name: 'Text formatting' })).toBeVisible();
    expect(await page.evaluate(() => getSelection()!.toString())).toBe('brave');
  };
  await mark();
  const word = await page.evaluate(() => getSelection()!.getRangeAt(0).getBoundingClientRect().toJSON() as DOMRect);
  // The last letter as well: right of its middle the click is already behind it.
  for (const x of [word.x + word.width / 2, word.right - 1]) {
    await page.mouse.click(x, word.y + word.height / 2, { button: 'right' });
    await choose(page, 'Copy');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('brave');
    await page.evaluate(() => navigator.clipboard.writeText('nothing'));
    await mark();
  }
  for (const [item, tag] of [['Bold', 'strong'], ['Italic', 'em']]) {
    await page.mouse.click(word.x + word.width / 2, word.y + word.height / 2, { button: 'right' });
    await choose(page, item);
    await expect(bodyOf(page).locator(tag)).toHaveText(['brave']);
    await mark();
  }

  await bodyOf(page).getByText('another line').click({ button: 'right' });
  await expect(menu(page).getByRole('menuitem', { name: 'Copy' })).toBeDisabled();
  await choose(page, 'List');
  await expect(bodyOf(page).locator('li')).toHaveText(['another line']);
});

test('beside a line in the middle of what is marked nothing is lost of it', async ({ page, request }) => {
  await opened(page, request, [...ROOM, line('one'), line('two'), line('three'), ...ROOM]);
  const one = (await bodyOf(page).getByText('one').boundingBox())!;
  await putCaret(page, 'one', 'start');
  await page.keyboard.press('Shift+ArrowDown');
  await page.keyboard.press('Shift+ArrowDown');
  await page.keyboard.press('Shift+ArrowRight');
  await expect(page.getByRole('toolbar', { name: 'Text formatting' })).toBeVisible();
  await page.mouse.click(one.x + 300, one.y + one.height / 2, { button: 'right' });
  await choose(page, 'Copy');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('one\ntwo\nt');
});

test('a right-click on the toolbar over marked text leaves that text marked', async ({ page, request }) => {
  await opened(page, request, [...ROOM, line('some brave words'), ...ROOM]);
  await bodyOf(page).getByText('some brave words').dblclick({ position: { x: 60, y: 10 } });
  await page.getByRole('toolbar', { name: 'Text formatting' }).click({ button: 'right', position: { x: 2, y: 2 } });
  await choose(page, 'Bold');
  await expect(bodyOf(page).locator('strong')).toHaveText(['brave']);
});

test('the handle beside a block stands for that block', async ({ page, request }) => {
  await opened(page, request, [table(['one']), line('a line'), table(['two']), line('below')]);
  const handle = page.getByRole('button', { name: /Drag to move or click for block menu/ });
  for (const [beside, item] of [[bodyOf(page).getByText('a line'), 'Heading'], [cell(page, 'two'), 'Delete table']] as const) {
    await goTo(page, 'one');
    await beside.hover();
    await handle.click({ button: 'right' });
    await choose(page, item);
  }
  await expect(bodyOf(page).locator('h2')).toHaveText(['a line']);
  await expect.poll(() => tables(page)).toEqual([[['one']]]);
});

test('a picture or a divider that is clicked is selected, and what is above or below it left alone', async ({ page, request }) => {
  await opened(page, request, [table(['one']), { type: 'horizontalRule' }, table(['two'])]);
  await goTo(page, 'one');
  const { x, y, width, height } = (await bodyOf(page).locator('hr').boundingBox())!;
  await page.mouse.click(x + width / 2, y + height / 2, { button: 'right' });
  await expect(menu(page).getByRole('menuitem', { name: 'Copy' })).toBeDisabled();
  expect((await items(page)).filter((item) => TABLE_ITEMS.includes(item))).toEqual([]);
  await choose(page, 'Heading');
  await page.waitForTimeout(300);
  await expect(bodyOf(page).locator('h2')).toHaveCount(0);
  await expect(bodyOf(page).locator('hr')).toHaveClass(/ProseMirror-selectednode/);
});

/** Every kind of block that has no text of its own. A picture, a file, a page and a database are real ones. */
const WITHOUT_TEXT: Record<string, (request: APIRequestContext, plan: SafePage) => Promise<DocNode['attrs']>> = {
  horizontalRule: async () => ({}),
  image: async (request, plan) => ({ imageId: (await post(request, plan, `/pages/${plan.id}/images`, { multipart: { file: PICTURE } })).id }),
  fileBlock: async (request, plan) => {
    const file = { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('notes') };
    return { fileId: (await post(request, plan, `/pages/${plan.id}/files`, { multipart: { file } })).id };
  },
  pageLink: async (request, plan) => {
    const workspaceId = await workspaceIdOf(request, plan.owner);
    return { pageId: (await post(request, plan, '/pages', { data: { workspaceId, parentId: plan.id, title: 'A page below' } })).id };
  },
  databaseView: async (request, plan) => {
    const { id } = await post(request, plan, `/workspaces/${await workspaceIdOf(request, plan.owner)}/databases`, { data: { name: 'Things' } });
    return { databaseId: id, viewId: null };
  },
  video: async () => ({ fileId: randomUUID() }),
  audio: async () => ({ fileId: randomUUID() }),
  bookmark: async () => ({ url: 'https://example.com/', title: 'A site' }),
  embed: async () => ({ url: 'https://www.youtube.com/watch?v=aqz-KE-bpKQ', provider: 'youtube' }),
  mathBlock: async () => ({ latex: 'a+b' }),
  tableOfContents: async () => ({}),
};
async function post(request: APIRequestContext, plan: SafePage, url: string, body: Parameters<APIRequestContext['post']>[1]): Promise<{ id: string }> {
  const res = await request.post(`/api${url}`, { headers: authz(plan.owner), ...body });
  expect(res.ok(), await res.text()).toBeTruthy();
  return (await res.json()) as { id: string };
}

type WithEditor = HTMLElement & {
  editor: {
    getJSON: () => DocNode;
    commands: { setContent: (doc: DocNode) => void; focus: (at: number) => void };
    view: { nodeDOM: (pos: number) => Node | null };
    state: { doc: { descendants: (each: (node: { type: { name: string } }, pos: number) => void) => void } };
  };
};
const shape = async (page: Page): Promise<string> => outline(await bodyOf(page).evaluate((el) => (el as WithEditor).editor.getJSON()));
/** Shows this page, with the cursor in its first line. */
const fill = (page: Page, content: DocNode[]) =>
  bodyOf(page).evaluate((el, doc) => {
    const { editor } = el as WithEditor;
    editor.commands.setContent(doc);
    editor.commands.focus(2);
  }, { type: 'doc', content });
/** Right-clicks what is of this kind near its upper left corner, where a database has its name. An embed shows another site
 *  there, with a menu of its own: that one is clicked on the line below it. */
async function clickOn(page: Page, type: string): Promise<void> {
  // A picture is drawn a moment after it is put in, and the page is shorter then than with the box that stood in its place.
  // That can scroll the page, which the browser reports with the next frame only, and scrolling closes any menu.
  await expect
    .poll(() => bodyOf(page).evaluate((el) => {
      let missing = -el.querySelectorAll('.img-node-img:not(.img-node-img-pending)').length;
      (el as WithEditor).editor.state.doc.descendants((node) => void (missing += Number(node.type.name === 'image')));
      return missing;
    }))
    .toBe(0);
  await page.evaluate(() => new Promise((shown) => requestAnimationFrame(() => requestAnimationFrame(shown))));
  const [x, y] = await bodyOf(page).evaluate((el, type) => {
    const { state, view } = (el as WithEditor).editor;
    let at = -1;
    state.doc.descendants((node, pos) => void (at = node.type.name === type ? pos : at));
    const box = (view.nodeDOM(at) as HTMLElement).getBoundingClientRect();
    return [box.left + Math.min(12, box.width / 2), type === 'embed' ? box.bottom - 12 : box.top + Math.min(12, box.height / 2)];
  }, type);
  await page.mouse.click(x, y, { button: 'right' });
}

for (const [type, make] of Object.entries(WITHOUT_TEXT)) test(`a clicked block without text stays, whatever the menu does: ${type}`, async ({ page, request }) => {
  const plan = await opened(page, request, [line('above')]);
  await page.evaluate(() => navigator.clipboard.writeText('PASTED'));
  const block = { type, attrs: await make(request, plan) };
  for (const [content, before, after] of [
    [[line('above'), block, line('below')], `paragraph("above") ${type}`, ' paragraph("below")'],
    [[line('above'), { type: 'bulletList', content: [{ type: 'listItem', content: [line('item'), block] }] }], `paragraph("above") bulletList(listItem(paragraph("item") ${type}`, '))'],
    [[line('above'), { type: 'blockquote', content: [block] }], `paragraph("above") blockquote(${type}`, ')'],
  ] as [DocNode[], string, string][]) {
    await fill(page, content);
    for (const item of ['Bold', 'Italic', 'Heading', 'List']) {
      await clickOn(page, type);
      await choose(page, item);
      await page.waitForTimeout(100);
      expect(await shape(page), item).toBe(before + after);
    }
    await clickOn(page, type);
    await choose(page, 'Paste');
    await expect.poll(() => shape(page)).toBe(`${before} paragraph("PASTED")${after}`);
    await undo(page);
    await expect.poll(() => shape(page)).toBe(before + after);
  }
  await clickOn(page, type);
  await choosePicture(page);
  await expect.poll(() => shape(page)).toBe(`paragraph("above") blockquote(${type} image paragraph)`);
  await expect.poll(async () => outline(await storedDoc(request, plan))).toBe(`paragraph("above") blockquote(${type} image paragraph)`);
});

// A formula is selected as a whole. A mention is not: near its beginning the cursor goes in front of it.
for (const [type, attrs, pasted] of [
  ['mathInline', { latex: 'a+b' }, '"ask " mathInline "PASTED first"'],
  ['mention', { kind: 'user', id: randomUUID(), label: 'Piet Colleague' }, '"ask PASTED" mention " first"'],
] as const) test(`what stands within a line stays when it is clicked, and "Heading" is for its line: ${type}`, async ({ page, request }) => {
  await opened(page, request, [line('above')]);
  await page.evaluate(() => navigator.clipboard.writeText('PASTED'));
  await fill(page, [line('above'), { type: 'paragraph', content: [{ type: 'text', text: 'ask ' }, { type, attrs }, { type: 'text', text: ' first' }] }]);
  await clickOn(page, type);
  await choose(page, 'Paste');
  await expect.poll(() => shape(page)).toBe(`paragraph("above") paragraph(${pasted})`);
  await clickOn(page, type);
  await choose(page, 'Heading');
  await expect.poll(() => shape(page)).toBe(`paragraph("above") heading(${pasted})`);
});

test('what a person has marked still gives way to "Paste": words and cells', async ({ page, request }) => {
  await opened(page, request, [...ROOM, line('some brave words'), ...ROOM, table(...ROWS)]);
  await page.evaluate(() => navigator.clipboard.writeText('PASTED'));
  const words = bodyOf(page).getByText('some brave words');
  await words.dblclick({ position: { x: 60, y: 10 } });
  await expect(page.getByRole('toolbar', { name: 'Text formatting' })).toBeVisible();
  await words.click({ button: 'right', position: { x: 60, y: 10 } });
  await choose(page, 'Paste');
  await expect.poll(async () => (await shownLines(page)).filter((text) => text)).toContain('some PASTED words');
  await markCells(page, 'a1', 'b2');
  await cell(page, 'a2').click({ button: 'right' });
  await choose(page, 'Paste');
  // Into the cell where the marking ended.
  await expect.poll(() => tables(page)).toEqual([[['', '', 'c1'], ['', 'PASTED', 'c2'], ROWS[2]]]);
});

test('several marked cells stay marked, and the menu acts on all of them', async ({ page, request }) => {
  await opened(page, request, [...ROOM, table(...ROWS)]);
  await markCells(page, 'a1', 'b2');
  await cell(page, 'a2').click({ button: 'right' });
  expect(await markedCells(page)).toEqual(['a1', 'b1', 'a2', 'b2']);
  await choose(page, 'Copy');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('a1\tb1\na2\tb2');

  await markCells(page, 'a1', 'b2');
  await cell(page, 'b2').click({ button: 'right' });
  await choose(page, 'Bold');
  await expect(bodyOf(page).locator('td strong')).toHaveText(['a1', 'b1', 'a2', 'b2']);

  // Any other cell is that cell alone.
  await markCells(page, 'a1', 'b2');
  await cell(page, 'c3').click({ button: 'right' });
  await choose(page, 'Delete row');
  await expect.poll(() => tables(page)).toEqual([DELETED_ROW_3]);

  await undo(page);
  await expect.poll(() => tables(page)).toEqual([ROWS]);
  await markCells(page, 'a1', 'b2');
  await cell(page, 'a2').click({ button: 'right' });
  await choose(page, 'Delete row');
  await expect.poll(() => tables(page)).toEqual([[ROWS[2]]]);
});

test('merged cells: the menu acts on all rows and columns of the cell that was clicked, and only on those', async ({ page, request }) => {
  await opened(page, request, [MERGED, line('below')]);
  const all = [['tall', 'b1', 'c1'], ['b2', 'c2'], ['wide', 'c3']];
  for (const [clicked, item, left] of [
    ['b2', 'Delete row', [['tall', 'b1', 'c1'], ['wide', 'c3']]],
    ['tall', 'Delete row', [['wide', 'c3']]],
    ['wide', 'Delete column', [['c1'], ['c2'], ['c3']]],
    ['b2', 'Delete column', [['tall', 'c1'], ['c2'], ['wide', 'c3']]],
    ['tall', 'Add row below', [['tall', 'b1', 'c1'], ['b2', 'c2'], ['', '', ''], ['wide', 'c3']]],
  ] as const) {
    await goTo(page, 'c3');
    await cell(page, clicked).click({ button: 'right' });
    await choose(page, item);
    await expect.poll(() => tables(page), `${item} on ${clicked}`).toEqual([left]);
    await undo(page);
    await expect.poll(() => tables(page)).toEqual([all]);
  }
});

for (const typed of [false, true]) test(`on Windows, where the menu comes when the button is let go, ${typed ? 'and somebody types meanwhile: the clicked cell alone' : 'marked cells stay marked as well'}`, async ({ page, request }) => {
  await opened(page, request, [...ROOM, table(...ROWS)]);
  await markCells(page, 'a1', 'b2');
  // There the browser puts its cursor where the button goes down, and the editor follows it before the menu opens.
  await cell(page, 'a2').evaluate(async (td, more) => {
    const { x, y, width, height } = td.getBoundingClientRect();
    const at = { bubbles: true, cancelable: true, button: 2, clientX: x + width / 2, clientY: y + height / 2 };
    td.dispatchEvent(new MouseEvent('mousedown', { ...at, buttons: 2 }));
    const { view } = (td.closest('.ProseMirror') as unknown as { editor: { view: { state: { selection: object; tr: { insertText: (text: string, at: number) => object } }; dispatch: (tr: object) => void } } }).editor;
    // Once more if need be: right after the left button is let go the editor puts its own marking back, and this follows faster than a person can.
    for (let tries = 0; '$anchorCell' in view.state.selection && tries < 50; tries++) {
      getSelection()!.collapse(td.querySelector('p')!.firstChild, 1);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (more) view.dispatch(view.state.tr.insertText('more', 1));
    td.dispatchEvent(new MouseEvent('mouseup', at));
    td.dispatchEvent(new PointerEvent('contextmenu', { ...at, pointerType: 'mouse' }));
  }, typed);
  await choose(page, 'Delete row');
  await expect.poll(() => tables(page)).toEqual([typed ? [ROWS[0], ROWS[2]] : [ROWS[2]]]);
});

test('with the menu key the cursor stays where it is, wherever the mouse is', async ({ page, request }) => {
  await opened(page, request, [table(...ROWS), line('below')]);
  await goTo(page, 'a2');
  await cell(page, 'b3').hover();
  // What Chrome sends for the key, and what Firefox sends for it.
  await page.keyboard.press('ContextMenu');
  await choose(page, 'Delete row');
  await expect.poll(() => tables(page)).toEqual([[ROWS[0], ROWS[2]]]);
  await goTo(page, 'a1');
  await cell(page, 'b3').evaluate((td) => {
    const { x, y } = td.getBoundingClientRect();
    td.dispatchEvent(new PointerEvent('contextmenu', { bubbles: true, cancelable: true, button: 0, clientX: x + 20, clientY: y + 15 }));
  });
  await choose(page, 'Delete row');
  await expect.poll(() => tables(page)).toEqual([[ROWS[2]]]);
});

test('Control and click on a Mac, and a long press with a finger, are right-clicks', async ({ page, request }) => {
  await opened(page, request, [table(...ROWS), line('below')]);
  for (const [clicked, how, left] of [
    ['b3', { ctrlKey: true }, DELETED_ROW_3],
    ['b2', { pointerType: 'touch' }, [ROWS[0]]],
  ] as const) {
    await goTo(page, 'a1');
    await cell(page, clicked).evaluate((td, more) => {
      const { x, y } = td.getBoundingClientRect();
      td.dispatchEvent(new PointerEvent('contextmenu', { bubbles: true, cancelable: true, button: 0, clientX: x + 20, clientY: y + 15, ...more }));
    }, how);
    await choose(page, 'Delete row');
    await expect.poll(() => tables(page)).toEqual([left]);
  }
});

test('a long press on text that was marked earlier does not mark it again', async ({ page, request }) => {
  await opened(page, request, [...ROOM, line('some brave words'), ...ROOM, table(['one'])]);
  const text = bodyOf(page).getByText('some brave words');
  await text.dblclick({ position: { x: 60, y: 10 } });
  await goTo(page, 'one');
  await text.evaluate((p) => {
    const { x, y } = p.getBoundingClientRect();
    p.dispatchEvent(new PointerEvent('contextmenu', { bubbles: true, cancelable: true, button: 0, clientX: x + 60, clientY: y + 10, pointerType: 'touch' }));
  });
  await expect(menu(page).getByRole('menuitem', { name: 'Copy' })).toBeDisabled();
  await choose(page, 'Bold');
  await page.waitForTimeout(300);
  await expect(bodyOf(page).locator('strong')).toHaveCount(0);
});

test('where Chrome marks the word under the mouse, the menu acts there all the same and the word is not taken for marked', async ({ page, request }) => {
  await opened(page, request, [table(...ROWS), line('a mispelled word')]);
  // Chrome on a Mac does this before the page hears of the click; the one that runs the tests does not.
  await page.evaluate(() => {
    window.addEventListener('contextmenu', (event) => {
      const caret = document.caretRangeFromPoint(event.clientX, event.clientY)!;
      const selection = getSelection()!;
      selection.collapse(caret.startContainer, caret.startOffset);
      selection.modify('move', 'backward', 'word');
      selection.modify('extend', 'forward', 'word');
    }, true);
  });
  await goTo(page, 'a2');
  await cell(page, 'b3').click({ button: 'right' });
  await expect(menu(page).getByRole('menuitem', { name: 'Copy' })).toBeDisabled();
  await choose(page, 'Delete row');
  await expect.poll(() => tables(page)).toEqual([DELETED_ROW_3]);

  await goTo(page, 'a2');
  await bodyOf(page).getByText('a mispelled word').click({ button: 'right', position: { x: 40, y: 10 } });
  await choose(page, 'misspelled');
  await expect.poll(async () => (await shownLines(page)).at(-1)).toBe('a misspelled word');
});

test('a right-click is no step of the undo, and a correction is one', async ({ page, request }) => {
  await opened(page, request, [line('a mispelled word'), line('my line')]);
  await putCaret(page, 'my line', 'end');
  await page.keyboard.type(' typed');
  await bodyOf(page).getByText('a mispelled word').click({ button: 'right', position: { x: 40, y: 10 } });
  await expect(menu(page).getByRole('menuitem', { name: 'misspelled' })).toBeVisible();
  await page.keyboard.press('Escape');
  await undo(page);
  await expect.poll(() => shownLines(page)).toEqual(['a mispelled word', 'my line']);

  await bodyOf(page).getByText('a mispelled word').click({ button: 'right', position: { x: 40, y: 10 } });
  await choose(page, 'misspelled');
  await expect.poll(() => shownLines(page)).toEqual(['a misspelled word', 'my line']);
  await undo(page);
  await expect.poll(() => shownLines(page)).toEqual(['a mispelled word', 'my line']);
});

test('Escape closes the menu, and what is typed then goes where the click was', async ({ page, request }) => {
  await opened(page, request, [line('a mispelled word'), line('my line')]);
  await putCaret(page, 'my line', 'end');
  await bodyOf(page).getByText('a mispelled word').click({ button: 'right', position: { x: 2, y: 10 } });
  await page.keyboard.press('Escape');
  await page.keyboard.type('Not ');
  await expect.poll(() => shownLines(page)).toEqual(['Not a mispelled word', 'my line']);
});

test('Escape gives the keyboard back to the text once the spelling suggestions have come', async ({ page, request }) => {
  await opened(page, request, [line('a mispelled word'), line('my line')]);
  await putCaret(page, 'my line', 'end');
  await bodyOf(page).getByText('mispelled').click({ button: 'right', position: { x: 80, y: 10 } });
  await expect(menu(page).getByRole('menuitem', { name: 'misspelled' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(bodyOf(page)).toBeFocused();
});

test('in a page that may only be read the click goes where it went, and marked text can be copied', async ({ page, request }) => {
  const plan = await newSafePage(request, await newUser(request), [...ROOM, line('some brave words'), ...ROOM, line('another line')]);
  const before = await storedDoc(request, plan);
  await openAs(page, await memberOf(request, plan, 'viewer', 'Vera'), plan);
  const first = bodyOf(page).getByText('some brave words');
  await expect(first).toBeVisible();
  await expectFrozen(page);
  await first.dblclick({ position: { x: 60, y: 10 } });
  await first.click({ button: 'right', position: { x: 60, y: 10 } });
  await choose(page, 'Copy');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('brave');
  await bodyOf(page).getByText('another line').click({ button: 'right' });
  await expect(menu(page).getByRole('menuitem', { name: 'Copy' })).toBeDisabled();
  expect(await storedDoc(request, plan)).toEqual(before);
});

const READ_ONLY = [line('some brave words'), table(...ROWS), line('a mispelled word')];

for (const [who, letIn] of [
  ['a member who may only view', (request, plan) => memberOf(request, plan, 'viewer', 'Vera')],
  ['a member who may only comment', (request, plan) => memberOf(request, plan, 'commenter', 'Cleo')],
  ['a guest who may only view', (request, plan) => guestOf(request, plan, 'viewer', 'Gwen')],
  ['a guest who may only comment', (request, plan) => guestOf(request, plan, 'commenter', 'Gus')],
  ['a locked page', (request, plan) => memberOf(request, plan, 'editor', 'Edda')],
] as Array<[string, (request: APIRequestContext, plan: SafePage) => Promise<TestUser>]>) {
  test(`in a page that may only be read no item of the menu changes anything, on the screen either: ${who}`, async ({ page, request }) => {
    const plan = await newSafePage(request, await newUser(request), READ_ONLY);
    if (who.startsWith('a guest') && !(await serverHasGuests(request, plan.owner))) {
      const res = await request.post(`/api/pages/${plan.id}/guests`, { headers: authz(plan.owner), data: { email: 'nobody@example.com', role: 'viewer' } });
      expect(res.status(), 'guests are off').toBe(404);
      return;
    }
    if (who === 'a locked page') await lock(request, plan);
    const before = await storedDoc(request, plan);
    await loginViaUi(page, await letIn(request, plan));
    await page.getByText(plan.title).first().click();
    await expect(cell(page, 'b2')).toBeVisible();
    await expectFrozen(page);
    await page.evaluate(() => navigator.clipboard.writeText('PASTED'));
    const shown = await bodyOf(page).innerHTML();
    let dialogs = 0;
    page.on('filechooser', () => dialogs++);
    const word = bodyOf(page).getByText('mispelled');
    for (const item of ['Bold', 'Italic', 'Heading', 'List', 'Image…', 'Paste', ...TABLE_ITEMS]) {
      if (TABLE_ITEMS.includes(item)) {
        await cell(page, 'b2').click({ button: 'right' });
      } else {
        await word.dblclick({ position: { x: 40, y: 10 } });
        await word.click({ button: 'right', position: { x: 40, y: 10 } });
      }
      await choose(page, item);
      await page.waitForTimeout(100);
      expect(await bodyOf(page).innerHTML(), item).toBe(shown);
    }
    await word.click({ button: 'right', position: { x: 40, y: 10 } });
    await choose(page, 'misspelled');
    await page.waitForTimeout(100);
    expect(await bodyOf(page).innerHTML()).toBe(shown);
    expect(dialogs, 'the dialog to choose a picture').toBe(0);
    expect(await storedDoc(request, plan)).toEqual(before);
  });
}

test('the page is locked while the menu is open: its items do nothing any more', async ({ page, request }) => {
  const plan = await newSafePage(request, await newUser(request), READ_ONLY);
  const before = await storedDoc(request, plan);
  await openAs(page, await memberOf(request, plan, 'editor', 'Edda'), plan);
  await expectEditable(page);
  await cell(page, 'b2').click({ button: 'right' });
  await lock(request, plan);
  await expectFrozen(page);
  await choose(page, 'Delete row');
  await page.waitForTimeout(300);
  expect(await tables(page)).toEqual([ROWS]);
  expect(await storedDoc(request, plan)).toEqual(before);
});

for (const permission of ['view', 'edit']) test(`a public link to ${permission} has no menu of its own, and a right-click changes nothing`, async ({ page, request }) => {
  const plan = await newSafePage(request, await newUser(request), READ_ONLY);
  const before = await storedDoc(request, plan);
  const shared = await request.post(`/api/pages/${plan.id}/share`, { headers: authz(plan.owner), data: { permission } });
  expect(shared.ok(), await shared.text()).toBeTruthy();
  await page.goto(`/p/${((await shared.json()) as { token: string }).token}`);
  await expect(page.getByText(permission === 'edit' ? 'You can edit this page' : 'Shared view')).toBeVisible();
  await expect(cell(page, 'b2')).toBeVisible();
  const shown = await bodyOf(page).innerHTML();
  await cell(page, 'a1').click();
  for (const clicked of [cell(page, 'b2'), bodyOf(page).getByText('mispelled')]) {
    await clicked.click({ button: 'right' });
    await page.waitForTimeout(200);
    await expect(menu(page)).toHaveCount(0);
    expect(await bodyOf(page).innerHTML()).toBe(shown);
  }
  expect(await storedDoc(request, plan)).toEqual(before);
});

/** Two people on one page, each in a browser of their own. */
async function both(browser: Browser, request: APIRequestContext, content: DocNode[]) {
  const owner = await newUser(request, 'Ann');
  const plan = await newSafePage(request, owner, content);
  const [ann, ben] = [await (await browser.newContext()).newPage(), await (await browser.newContext()).newPage()];
  await openAs(ann, owner, plan);
  await openAs(ben, await memberOf(request, plan, 'editor', 'Ben'), plan);
  for (const page of [ann, ben]) await expectEditable(page);
  return { plan, ann, ben };
}

test('what others change while the menu is open: it acts on the row that was clicked, or on none', async ({ browser, request }) => {
  const { plan, ann, ben } = await both(browser, request, [table(...ROWS), line('below')]);
  const chooseInCell = async (page: Page, text: string, item: string) => {
    await cell(page, text).click();
    await cell(page, text).click({ button: 'right' });
    await choose(page, item);
  };
  // A row more above it: the clicked one is another one by its number now.
  await goTo(ann, 'a1');
  await cell(ann, 'b2').click({ button: 'right' });
  await chooseInCell(ben, 'a1', 'Add row below');
  await expect.poll(() => tables(ann)).toEqual([[ROWS[0], ['', '', ''], ROWS[1], ROWS[2]]]);
  await choose(ann, 'Delete row');
  const left = [ROWS[0], ['', '', ''], ROWS[2]];
  for (const page of [ann, ben]) await expect.poll(() => tables(page)).toEqual([left]);

  // The clicked row is gone: nothing happens to the others. Its column and its table are still there.
  await cell(ann, 'b3').click({ button: 'right' });
  await chooseInCell(ben, 'a3', 'Delete row');
  await expect.poll(() => tables(ann)).toEqual([[ROWS[0], ['', '', '']]]);
  await choose(ann, 'Delete row');
  await ann.waitForTimeout(300);
  for (const page of [ann, ben]) expect(await tables(page)).toEqual([[ROWS[0], ['', '', '']]]);

  await cell(ann, 'b1').click({ button: 'right' });
  await chooseInCell(ben, 'a1', 'Delete row');
  await expect.poll(() => tables(ann)).toEqual([[['', '', '']]]);
  await choose(ann, 'Delete column');
  for (const page of [ann, ben]) await expect.poll(() => tables(page)).toEqual([[['', '']]]);
  await expect.poll(async () => (await storedDoc(request, plan)).content![0].content!.map((row) => row.content!.length)).toEqual([2]);
});

test('the clicked row is deleted while the menu is open: the rows beside it are left alone, its column and its table are still what was clicked', async ({ browser, request }) => {
  const rows = ['1', '2', '3', '4', '5', '6', '7'].map((n) => [`a${n}`, `b${n}`, `c${n}`]);
  const { ann, ben } = await both(browser, request, [table(...rows), line('below')]);
  const wider = (row: string[]) => [row[0], row[1], '', row[2]];
  const [first, , , , , , last] = rows;
  for (const [clicked, item, after] of [
    ['b2', 'Delete row', [[first, ...rows.slice(2)]]],
    ['b3', 'Add row below', [[first, ...rows.slice(3)]]],
    ['b4', 'Add column right', [[first, ...rows.slice(4)].map(wider)]],
    ['b5', 'Delete column', [[first, rows[5], last].map(([a, , c]) => [a, '', c])]],
    ['c6', 'Delete table', []],
  ] as const) {
    await cell(ann, clicked).click({ button: 'right' });
    await cell(ben, clicked).click({ button: 'right' });
    await choose(ben, 'Delete row');
    await expect(cell(ann, clicked)).toHaveCount(0);
    await choose(ann, item);
    await ann.waitForTimeout(300);
    for (const page of [ann, ben]) await expect.poll(() => tables(page), item).toEqual(after);
  }
});

test('the clicked table is deleted while the menu is open: "Delete table" leaves the tables above and below it alone', async ({ browser, request }) => {
  const { ann, ben } = await both(browser, request, [table(['above']), table(['clicked']), table(['under it']), line('below')]);
  for (const page of [ann, ben]) await cell(page, 'clicked').click({ button: 'right' });
  await choose(ben, 'Delete table');
  await expect(cell(ann, 'clicked')).toHaveCount(0);
  await choose(ann, 'Delete table');
  await ann.waitForTimeout(300);
  for (const page of [ann, ben]) await expect.poll(() => tables(page)).toEqual([[['above']], [['under it']]]);
});

test('a merged cell that somebody else deletes while the menu is open: no lower cell stands for its rows', async ({ browser, request }) => {
  const { ann, ben } = await both(browser, request, [MERGED, line('below')]);
  await cell(ann, 'tall').click({ button: 'right' });
  await cell(ben, 'tall').click({ button: 'right' });
  await choose(ben, 'Delete column');
  const left = [['b1', 'c1'], ['b2', 'c2'], ['wide', 'c3']];
  for (const page of [ann, ben]) await expect.poll(() => tables(page)).toEqual([left]);
  await choose(ann, 'Delete row');
  await ann.waitForTimeout(300);
  for (const page of [ann, ben]) expect(await tables(page)).toEqual([left]);
});

test('a line that somebody else deletes while the menu is open: "Heading" does not turn the next one into one', async ({ browser, request }) => {
  const { ann, ben } = await both(browser, request, [line('first'), line('clicked'), line('next')]);
  await bodyOf(ann).getByText('clicked').click({ button: 'right' });
  await bodyOf(ben).getByText('clicked').click({ clickCount: 3 });
  await ben.keyboard.press('Backspace');
  await ben.keyboard.press('Backspace');
  await expect.poll(() => shownLines(ann)).toEqual(['first', 'next']);
  await choose(ann, 'Heading');
  await ann.waitForTimeout(300);
  await expect(bodyOf(ann).locator('h2')).toHaveCount(0);
});

test('a suggestion replaces the word it was offered for, or nothing when somebody else has changed that word', async ({ browser, request }) => {
  const { plan, ann, ben } = await both(browser, request, [line('above'), line('a mispelled word'), line('below')]);
  const offer = async () => {
    await bodyOf(ann).getByText('mispelled').click({ button: 'right', position: { x: 40, y: 10 } });
    await expect(menu(ann).getByRole('menuitem', { name: 'misspelled' })).toBeVisible();
  };
  await offer();
  await putCaret(ben, 'above', 'end');
  await ben.keyboard.type(' and more');
  await expect.poll(() => shownLines(ann)).toEqual(['above and more', 'a mispelled word', 'below']);
  await choose(ann, 'misspelled');
  await expect(bodyOf(ben).locator('.collaboration-cursor__label'), "Ann's caret is in the middle of the line now").toHaveCount(1);
  for (const page of [ann, ben]) await expect.poll(() => shownLines(page)).toEqual(['above and more', 'a misspelled word', 'below']);
  await undo(ann);
  await expect.poll(() => shownLines(ann)).toEqual(['above and more', 'a mispelled word', 'below']);

  await offer();
  await bodyOf(ben).getByText('mispelled').dblclick({ position: { x: 40, y: 10 } });
  await ben.keyboard.type('misspelled');
  await putCaret(ben, 'below', 'end');
  await expect.poll(() => shownLines(ann)).toEqual(['above and more', 'a misspelled word', 'below']);
  await choose(ann, 'misspelled');
  await ann.waitForTimeout(300);
  expect(await shownLines(ann)).toEqual(['above and more', 'a misspelled word', 'below']);
  await expect.poll(() => storedLines(request, plan)).toEqual(['above and more', 'a misspelled word', 'below']);
});

test('without live editing: what somebody else has saved meanwhile moves the clicked row, and the menu goes with it', async ({ page, request }) => {
  await page.clock.install();
  await failRequests(page, TICKET, 404);
  // The page asks every half a minute whether somebody else has saved it.
  const lookAgain = () => page.clock.runFor(31_000);
  const plan = await opened(page, request, [line('above'), table(...ROWS), line('below')]);
  await untilOver(page, 'REST');
  await goTo(page, 'a1');
  await cell(page, 'b2').click({ button: 'right' });
  await saveOverRest(request, plan, [line('above, and one more'), line('line'), table(...ROWS), line('below')]);
  await lookAgain();
  await expect(bodyOf(page).getByText('above, and one more')).toBeVisible();
  await choose(page, 'Delete row');
  await expect.poll(() => tables(page)).toEqual([[ROWS[0], ROWS[2]]]);

  await cell(page, 'b3').click({ button: 'right' });
  await expect.poll(async () => JSON.stringify(await storedDoc(request, plan))).not.toContain('b2');
  await saveOverRest(request, plan, [line('above'), table(ROWS[0], ROWS[1]), line('below')]);
  await lookAgain();
  await expect(cell(page, 'b2')).toBeVisible();
  await expect(cell(page, 'b3')).toHaveCount(0);
  await choose(page, 'Delete row');
  await page.waitForTimeout(300);
  expect(await tables(page)).toEqual([[ROWS[0], ROWS[1]]]);
});

for (const way of ['breaks off', 'comes back'] as const) test(`live editing ${way} while the menu is open: its items do nothing to the page as it is read then, and "Copy" still has what was marked`, async ({ page, request }) => {
  await page.clock.install();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const net = await Network.on(page);
  const plan = await opened(page, request, [line('above'), table(...ROWS), line('a mispelled word')]);
  const breaksOff = async () => {
    await net.drop('no live editing');
    await expectFrozen(page);
    await passTimeUntil(page, async () => (await bodyOf(page).getAttribute('contenteditable')) === 'true');
    await untilOver(page, 'REST');
  };
  const comesBack = async () => {
    net.restore();
    await backLive(page);
    await expectEditable(page);
  };
  const [before, meanwhile] = way === 'breaks off' ? [comesBack, breaksOff] : [breaksOff, comesBack];
  const word = bodyOf(page).getByText('mispelled');
  for (const item of ['Delete row', 'Copy']) {
    if (item === 'Copy' || way === 'comes back') await before();
    if (item === 'Copy') {
      await word.dblclick({ position: { x: 40, y: 10 } });
      await word.click({ button: 'right', position: { x: 40, y: 10 } });
    } else {
      await goTo(page, 'a1');
      await cell(page, 'b2').click({ button: 'right' });
    }
    await meanwhile();
    await choose(page, item);
    await page.waitForTimeout(300);
    expect(await tables(page)).toEqual([ROWS]);
  }
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('mispelled');
  expect(errors).toEqual([]);
  // Opened again, it acts on what is there now.
  await cell(page, 'b2').click({ button: 'right' });
  await choose(page, 'Delete row');
  await expect.poll(() => tables(page)).toEqual([[ROWS[0], ROWS[2]]]);
  await expect.poll(async () => { await page.clock.runFor(1_000); return JSON.stringify(await storedDoc(request, plan)); }).not.toContain('b2');
});
