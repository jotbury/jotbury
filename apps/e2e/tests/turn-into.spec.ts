import { randomUUID } from 'node:crypto';
import type { Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import {
  createDocPage, cursorBehind, expectAccepted, expectSaved, openDocPage, paragraph, pickSlashItem, savedDoc, text,
  type DocNode,
} from './editor-helpers.ts';
import { newUser } from '../helpers.ts';

// "Turn into", from the menu beside a block and from the toolbar above a selection. From the block menu it did nothing for a
// list, a toggle and a quote, and from the toolbar nothing for the text of a to-do and for a bullet with bullets below it.
// The whole table, every block into every other, is in apps/web/test/turn-into.test.ts.

// Tall enough for the whole menu below a line in the middle.
test.use({ viewport: { width: 1280, height: 1200 } });

const bullets = (...items: string[]): DocNode => ({ type: 'bulletList', content: items.map((i) => ({ type: 'listItem', content: [paragraph(i)] })) });
const todos = (...items: string[]): DocNode => ({
  type: 'taskList',
  content: items.map((i) => ({ type: 'taskItem', attrs: { checked: i.endsWith('done') }, content: [text(i)] })),
});

/** What two lines are after "Turn into", for every entry of the menu. */
const MADE: Record<string, (a: string, b: string) => string> = {
  Text: (a, b) => `paragraph("${a}") paragraph("${b}")`,
  ...Object.fromEntries(
    ['Heading 1', 'Heading 2', 'Heading 3', 'Heading 4', 'Toggle heading 1', 'Toggle heading 2', 'Toggle heading 3'].map((name) => [
      name,
      (a: string, b: string) => `heading("${a}") heading("${b}")`,
    ]),
  ),
  'Bulleted list': (a, b) => `bulletList(listItem(paragraph("${a}")) listItem(paragraph("${b}")))`,
  'Numbered list': (a, b) => `orderedList(listItem(paragraph("${a}")) listItem(paragraph("${b}")))`,
  'To-do list': (a, b) => `taskList(taskItem("${a}") taskItem("${b}"))`,
  'Toggle list': (a, b) => `toggle(toggleSummary("${a}") toggleContent(paragraph)) toggle(toggleSummary("${b}") toggleContent(paragraph))`,
  Callout: (a, b) => `callout("${a}") callout("${b}")`,
  Code: (a, b) => `codeBlock("${a}") codeBlock("${b}")`,
};

async function fromBlockMenu(page: Page, block: Locator, name: string): Promise<void> {
  await block.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await block.hover();
  await page.getByLabel('Drag to move or click for block menu').click();
  await page.getByRole('menuitem', { name: 'Turn into' }).click();
  await page.locator('.edit2-submenu').getByRole('menuitem', { name, exact: true }).click();
}

async function fromToolbar(page: Page, name: string): Promise<void> {
  await page.getByRole('toolbar', { name: 'Text formatting' }).locator('button[aria-haspopup="menu"]').first().click();
  await page.getByRole('menuitem', { name, exact: true }).click();
}

/** A triple click selects the text of the line. (Shift+End selects to the end of the page on a Mac.) */
async function selectLine(line: Locator): Promise<void> {
  await line.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await line.click({ clickCount: 3 });
}

for (const [what, list, own] of [
  ['a to-do list', todos, 'To-do list'],
  ['a bulleted list', bullets, 'Bulleted list'],
] as const) {
  test(`the block menu turns ${what} into everything it offers, and the server takes it`, async ({ page, request }) => {
    const names = Object.keys(MADE).filter((name) => name !== own);
    const blocks = names.flatMap((name) => [list(`${name} first`, `${name} done`), paragraph('between')]);
    const opened = await openDocPage(page, request, blocks);
    for (const name of names) await fromBlockMenu(page, opened.editor.getByText(`${name} first`, { exact: true }), name);
    await expectSaved(
      request,
      opened.user,
      opened.pageId,
      names.map((name) => `${MADE[name](`${name} first`, `${name} done`)} paragraph("between")`).join(' '),
    );
    await expectAccepted(request, opened);
    expect(opened.errors).toEqual([]);
  });
}

test('the toolbar turns one to-do of a list, the others keep their place and their tick, and one undo brings it back', async ({ page, request }) => {
  const names = ['Text', 'Heading 2', 'Bulleted list', 'Toggle list', 'Quote', 'Callout', 'Code'];
  const blocks = names.map((name) => todos('above done', name, 'below'));
  const { user, pageId, editor, errors } = await openDocPage(page, request, blocks);
  for (const name of names) {
    await selectLine(editor.getByText(name, { exact: true }));
    await fromToolbar(page, name);
  }
  const made = [
    'paragraph("Text")',
    'heading("Heading 2")',
    'bulletList(listItem(paragraph("Bulleted list")))',
    'toggle(toggleSummary("Toggle list") toggleContent(paragraph))',
    'blockquote(paragraph("Quote"))',
    'callout("Callout")',
    'codeBlock("Code")',
  ];
  await expectSaved(request, user, pageId, made.map((one) => `taskList(taskItem("above done")) ${one} taskList(taskItem("below"))`).join(' '));
  await expect(editor.getByRole('checkbox', { checked: true })).toHaveCount(names.length);

  await page.waitForTimeout(600); // the editor puts changes less than half a second apart into one undo
  await selectLine(editor.getByText('below').first());
  await fromToolbar(page, 'Heading 1');
  await expect(editor.locator('h1')).toHaveCount(1);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(editor.locator('h1')).toHaveCount(0);
  await expect(editor.getByRole('checkbox')).toHaveCount(names.length * 2);
  expect(errors).toEqual([]);
});

test('the toolbar turns every selected line: text and to-dos into one to-do list, and a bullet with bullets below it', async ({ page, request }) => {
  const nested: DocNode = { type: 'bulletList', content: [{ type: 'listItem', content: [paragraph('parent'), bullets('child')] }] };
  const { user, pageId, editor } = await openDocPage(page, request, [paragraph('start'), todos('one done', 'two'), nested]);
  await cursorBehind(editor, 'start');
  await page.keyboard.press('Shift+ArrowDown');
  await page.keyboard.press('Shift+ArrowDown');
  await fromToolbar(page, 'To-do list');
  await selectLine(editor.getByText('parent'));
  await fromToolbar(page, 'Heading 2');
  // What is typed next goes where the selection was.
  await page.keyboard.press('ArrowRight');
  await page.keyboard.type('!');
  await expectSaved(
    request,
    user,
    pageId,
    'taskList(taskItem("start") taskItem("one done") taskItem("two")) heading("parent!") bulletList(listItem(paragraph("child")))',
  );
  await expect(editor.getByRole('checkbox', { name: 'one done' })).toBeChecked();
});

test('Code keeps the name of a mention, from the toolbar and from the slash menu', async ({ page, request }) => {
  const mention = (label: string): DocNode => ({ type: 'mention', attrs: { kind: 'user', id: randomUUID(), label } });
  const line = (label: string): DocNode => ({ type: 'paragraph', content: [text('ask '), mention(label), text(' today')] });
  const { user, pageId, editor } = await openDocPage(page, request, [line('Ann'), paragraph('between'), line('Bo')]);
  await expect(editor.getByText('Ann')).toBeVisible();
  await selectLine(editor.locator('p').first());
  await fromToolbar(page, 'Code');
  await expect(editor.locator('pre')).toHaveCount(1);
  await selectLine(editor.locator('p').last());
  await page.keyboard.press('ArrowLeft');
  await pickSlashItem(page, 'code', 'Code');
  await expect(editor.locator('pre')).toHaveCount(2);
  await expectSaved(request, user, pageId, 'codeBlock("ask @Ann today") paragraph("between") codeBlock("ask @Bo today")');
});

// The buttons for one kind of line, "H2", "• List" and "1. List", did nothing on a to-do and on the title of a toggle, and
// "H2" nothing on a bullet with bullets below it. They do what "Turn into" does there.
const LINES: Record<string, { is: (line: string) => DocNode; left: string }> = {
  'a to-do': { is: (line) => todos('above', line), left: 'taskList(taskItem("above")) ' },
  'the title of a toggle': {
    is: (line) => ({
      type: 'toggle',
      attrs: { open: true },
      content: [{ type: 'toggleSummary', content: [text(line)] }, { type: 'toggleContent', content: [paragraph()] }],
    }),
    left: '',
  },
  'plain text': { is: paragraph, left: '' },
};
const BUTTONS: Record<string, (line: string) => string> = {
  H2: (line) => `heading("${line}")`,
  '• List': (line) => `bulletList(listItem(paragraph("${line}")))`,
  '1. List': (line) => `orderedList(listItem(paragraph("${line}")))`,
};

for (const [name, made] of Object.entries(BUTTONS)) {
  test(`the button "${name}" turns a to-do and the title of a toggle too, and back into text`, async ({ page, request }) => {
    const lines = Object.keys(LINES);
    const blocks = lines.flatMap((line) => [LINES[line].is(line), paragraph('between')]);
    const opened = await openDocPage(page, request, blocks);
    const { user, pageId, editor, errors } = opened;
    const button = page.getByRole('toolbar', { name: 'Text formatting' }).getByRole('button', { name, exact: true });
    const expected = (one: (line: string) => string) => lines.map((line) => `${LINES[line].left}${one(line)} paragraph("between")`).join(' ');
    for (const line of lines) {
      await selectLine(editor.getByText(line, { exact: true }));
      await button.click();
      await expect(button).toHaveAttribute('aria-pressed', 'true');
    }
    await expectSaved(request, user, pageId, expected(made));
    for (const line of lines) {
      await selectLine(editor.getByText(line, { exact: true }));
      await button.click();
      await expect(button).toHaveAttribute('aria-pressed', 'false');
    }
    await expectSaved(request, user, pageId, expected((line) => `paragraph("${line}")`));
    await expectAccepted(request, opened);
    expect(errors).toEqual([]);
  });
}

test('H2 takes a bullet out that has bullets below it, and a list of to-dos and text turns as a whole', async ({ page, request }) => {
  const nested: DocNode = { type: 'bulletList', content: [{ type: 'listItem', content: [paragraph('parent'), bullets('child')] }] };
  const { user, pageId, editor } = await openDocPage(page, request, [nested, paragraph('start'), todos('one done', 'two')]);
  const toolbar = page.getByRole('toolbar', { name: 'Text formatting' });
  await selectLine(editor.getByText('parent'));
  await toolbar.getByRole('button', { name: 'H2' }).click();
  await cursorBehind(editor, 'start');
  for (let i = 0; i < 3; i++) await page.keyboard.press('Shift+ArrowDown'); // the last one to the end of the last line
  await toolbar.getByRole('button', { name: '1. List' }).click();
  await expectSaved(
    request,
    user,
    pageId,
    'heading("parent") bulletList(listItem(paragraph("child"))) orderedList(listItem(paragraph("start")) listItem(paragraph("one done")) listItem(paragraph("two")))',
  );
});

test('a to-do turns from the right-click menu and with the keyboard as well', async ({ page, request }) => {
  const { user, pageId, editor } = await openDocPage(page, request, [todos('by menu'), paragraph('between'), todos('listed'), paragraph('between'), todos('by keys')]);
  for (const [line, item] of [['by menu', 'Heading'], ['listed', 'List']]) {
    await editor.getByText(line, { exact: true }).click();
    await editor.getByText(line, { exact: true }).click({ button: 'right' });
    await page.getByRole('menuitem', { name: item, exact: true }).click();
  }
  await selectLine(editor.getByText('by keys', { exact: true }));
  await page.keyboard.press('ControlOrMeta+Shift+7');
  await expectSaved(
    request,
    user,
    pageId,
    'heading("by menu") paragraph("between") bulletList(listItem(paragraph("listed"))) paragraph("between") orderedList(listItem(paragraph("by keys")))',
  );
});

test('the buttons of a page that is open to everybody turn a to-do', async ({ page, request }) => {
  const user = await newUser(request);
  const pageId = await createDocPage(request, user, [todos('first'), paragraph('between'), todos('second'), paragraph('between'), todos('third')]);
  const share = await request.post(`/api/pages/${pageId}/share`, { headers: { Authorization: `Bearer ${user.accessToken}` }, data: { permission: 'edit' } });
  await page.goto(`/p/${((await share.json()) as { token: string }).token}`);
  for (const [line, name] of [['first', 'H2'], ['second', '• List'], ['third', '1. List']]) {
    await page.locator('.ProseMirror').getByText(line, { exact: true }).click();
    await page.getByRole('button', { name, exact: true }).click();
  }
  await expectSaved(
    request,
    user,
    pageId,
    'heading("first") paragraph("between") bulletList(listItem(paragraph("second"))) paragraph("between") orderedList(listItem(paragraph("third")))',
  );
});

test('one undo after such a button brings the to-do back complete, with its tick and its indent', async ({ page, request }) => {
  const item = (value: string, checked: boolean, indent: number) => ({ type: 'taskItem', attrs: { checked, indent }, content: [text(value)] });
  const list: DocNode = { type: 'taskList', content: [item('above', false, 0), item('turned', true, 1), item('below', true, 2)] };
  const { user, pageId, editor, errors } = await openDocPage(page, request, [list, paragraph('end')]);
  const before = await savedDoc(request, user, pageId);
  for (const [name, made] of Object.entries(BUTTONS)) {
    await selectLine(editor.getByText('turned', { exact: true }));
    await page.getByRole('toolbar', { name: 'Text formatting' }).getByRole('button', { name, exact: true }).click();
    await expectSaved(request, user, pageId, `taskList(taskItem("above")) ${made('turned')} taskList(taskItem("below")) paragraph("end")`);
    await page.keyboard.press('ControlOrMeta+z');
    await expect.poll(() => savedDoc(request, user, pageId)).toEqual(before);
  }
  expect(errors).toEqual([]);
});
