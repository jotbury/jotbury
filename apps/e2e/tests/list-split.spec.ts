import type { APIRequestContext, Browser, Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { expectSaved, openDocPage, outline, paragraph, text, workspaceIdOf, type DocNode } from './editor-helpers.ts';
import { loginViaUi, type TestUser } from '../helpers.ts';
import { memberOf } from './live-page.ts';

// Two people in one list. When one of them takes an item out of it, the list becomes two lists, and one of the two is written
// anew. Until 2026-12-22 that was the shorter one: whoever was typing in it lost letters, and the rest of what they typed
// landed in another line. Now the half that the other person is in stays as it is.

const bullets = (...items: string[]): DocNode => ({ type: 'bulletList', content: items.map((item) => ({ type: 'listItem', content: [paragraph(item)] })) });
const todos = (...items: string[]): DocNode => ({ type: 'taskList', content: items.map((item) => ({ type: 'taskItem', attrs: { checked: false }, ...(item ? { content: [text(item)] } : {}) })) });

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
type Take = (page: Page, editor: Locator) => Promise<void>;
const select = (editor: Locator) => editor.getByText('mine', { exact: true }).click({ clickCount: 3 });
const button = (name: string): Take => async (page, editor) => {
  await select(editor);
  await page.getByRole('toolbar', { name: 'Text formatting' }).getByRole('button', { name, exact: true }).click();
};
const listButton = button('• List');
const intoHeading: Take = async (page, editor) => {
  await select(editor);
  await page.getByRole('toolbar', { name: 'Text formatting' }).locator('button[aria-haspopup="menu"]').first().click();
  await page.getByRole('menuitem', { name: 'Heading 2', exact: true }).click();
};
const enterInEmptyItem: Take = async (page, editor) => {
  await editor.locator('li').nth(1).click();
  await expect.poll(() => lineOf(editor)).toBe('');
  await page.keyboard.press('Enter');
};

const CASES: { name: string; list: (...items: string[]) => DocNode; items: string[]; take: Take; made: string }[] = [
  { name: 'three bullets, the other one below', list: bullets, items: ['above', 'mine', 'theirs'], take: listButton, made: 'paragraph("mine")' },
  { name: 'six bullets, the other one in the last', list: bullets, items: ['x1', 'x2', 'x3', 'x4', 'mine', 'theirs'], take: listButton, made: 'paragraph("mine")' },
  { name: 'six bullets, the other one in the first', list: bullets, items: ['theirs', 'mine', 'x1', 'x2', 'x3', 'x4'], take: listButton, made: 'paragraph("mine")' },
  { name: 'three to-dos, one made a heading, the other one below', list: todos, items: ['above', 'mine', 'theirs'], take: intoHeading, made: 'heading("mine")' },
  { name: 'three to-dos, one made a heading with the button for it, the other one below', list: todos, items: ['above', 'mine', 'theirs'], take: button('H2'), made: 'heading("mine")' },
  { name: 'six to-dos, one made a bullet, the other one in the first', list: todos, items: ['theirs', 'mine', 'x1', 'x2', 'x3', 'x4'], take: listButton, made: 'bulletList(listItem(paragraph("mine")))' },
  { name: 'Enter in an empty to-do, the other one below', list: todos, items: ['above', '', 'theirs'], take: enterInEmptyItem, made: 'paragraph' },
];

interface Shown { getJSON(): DocNode; state: { selection: { $head: { parent: { textContent: string }; parentOffset: number } } } }
const shown = async (editor: Locator): Promise<string> => outline(await editor.evaluate((el) => (el as unknown as { editor: Shown }).editor.getJSON()));
/** The text of the line in front of the cursor, as the editor has it. */
const before = (editor: Locator): Promise<string> =>
  editor.evaluate((el) => {
    const { $head } = (el as unknown as { editor: Shown }).editor.state.selection;
    return $head.parent.textContent.slice(0, $head.parentOffset);
  });

const lineOf = (editor: Locator): Promise<string> =>
  editor.evaluate((el) => (el as unknown as { editor: Shown }).editor.state.selection.$head.parent.textContent);

async function secondPerson(browser: Browser, user: TestUser, pageId: string): Promise<{ page: Page; editor: Locator }> {
  const page = await (await browser.newContext()).newPage();
  await loginViaUi(page, user);
  await page.goto(`/page/${pageId}`);
  const editor = page.locator('.ProseMirror[contenteditable="true"]');
  await editor.getByText('theirs').waitFor();
  return { page, editor };
}

/** Two people with `blocks` open, and what each of them has to look like after a change. */
async function twoPeople(page: Page, request: APIRequestContext, browser: Browser, blocks: DocNode[]) {
  const { user, pageId, editor, errors, refusals } = await openDocPage(page, request, blocks);
  const ben = await memberOf(request, { id: pageId, title: '', workspaceId: await workspaceIdOf(request, user), owner: user }, 'editor', 'Ben');
  const other = await secondPerson(browser, ben, pageId);
  /** On both screens and in the database. */
  const everywhere = async (expected: string) => {
    await expect.poll(() => shown(other.editor), 'on the screen of the other one').toBe(expected);
    await expect.poll(() => shown(editor), 'on the screen of the one who changes the page').toBe(expected);
    await expectSaved(request, user, pageId, expected);
  };
  const close = async () => {
    expect(errors).toEqual([]);
    expect(refusals()).toBe(0);
    await other.page.context().close();
  };
  return { editor, other, everywhere, close };
}

for (const { name, list, items, take, made } of CASES) {
  test(`an item taken out of a list while somebody else types in another one: ${name}`, async ({ page, request, browser }) => {
    const { editor, other, everywhere, close } = await twoPeople(page, request, browser, [list(...items), paragraph('end')]);
    const out = items.findIndex((item) => item === 'mine' || item === '');
    const typed = (theirs: string) => items.map((item) => (item === 'theirs' ? theirs : item));
    const whole = (theirs: string) => outline({ type: 'doc', content: [list(...typed(theirs)), paragraph('end')] });
    const parted = (theirs: string) =>
      [outline({ type: 'doc', content: [list(...typed(theirs).slice(0, out))] }), made, outline({ type: 'doc', content: [list(...typed(theirs).slice(out + 1)), paragraph('end')] })].join(' ');
    await other.editor.getByText('theirs', { exact: true }).click();
    await other.page.keyboard.press('End');
    await expect.poll(() => before(other.editor)).toBe('theirs');
    const typing = other.page.keyboard.type(LETTERS, { delay: 60 });
    await expect(editor.locator('li', { hasText: 'theirsABC' }).locator('.collaboration-cursor__caret')).toBeVisible();
    await take(page, editor);
    await typing;
    await everywhere(parted(`theirs${LETTERS}`));
    expect(await before(other.editor), 'the cursor of the one who types').toBe(`theirs${LETTERS}`);

    await page.keyboard.press('ControlOrMeta+z');
    await everywhere(whole(`theirs${LETTERS}`));
    await other.page.keyboard.type(' and on');
    await everywhere(whole(`theirs${LETTERS} and on`));

    await other.page.reload();
    await everywhere(whole(`theirs${LETTERS} and on`));
    await close();
  });
}

// Undo takes away the blocks that a change wrote. What somebody else has written into them since stays, in a line of its own.
const cell = (line: string | DocNode): DocNode => ({ type: 'tableCell', content: [typeof line === 'string' ? paragraph(line) : line] });
const table = (...rows: DocNode[][]): DocNode => ({ type: 'table', content: rows.map((content) => ({ type: 'tableRow', content })) });
const toggle = (title: string, ...content: DocNode[]): DocNode => ({ type: 'toggle', attrs: { open: true }, content: [{ type: 'toggleSummary', content: [text(title)] }, { type: 'toggleContent', content }] });
const tableMenu = (item: string): Take => async (page, editor) => {
  await editor.getByText('mine', { exact: true }).click();
  await expect.poll(() => lineOf(editor)).toBe('mine');
  await editor.getByText('mine', { exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: item, exact: true }).click();
};
const doc = (...content: DocNode[]): string => outline({ type: 'doc', content });

const SINCE: { name: string; start: DocNode[]; take: Take; made: DocNode[]; where: (editor: Locator) => Locator; written: DocNode[]; undone: DocNode[] }[] = [
  {
    name: 'in another line of the list that was split',
    start: [bullets('first', 'mine', 'x1', 'x2', 'theirs', 'x4')],
    take: listButton,
    made: [bullets('first'), paragraph('mine'), bullets('x1', 'x2', 'theirs', 'x4')],
    where: (editor) => editor.getByText('first', { exact: true }),
    written: [bullets('first later'), paragraph('mine'), bullets('x1', 'x2', 'theirs', 'x4')],
    undone: [bullets(' later'), bullets('first', 'mine', 'x1', 'x2', 'theirs', 'x4')],
  },
  {
    name: 'in a line in a table that became a list',
    start: [table([cell('mine'), cell('theirs')])],
    take: listButton,
    made: [table([cell(bullets('mine')), cell('theirs')])],
    where: (editor) => editor.getByText('mine', { exact: true }),
    written: [table([cell(bullets('mine later')), cell('theirs')])],
    undone: [table([{ type: 'tableCell', content: [bullets(' later'), paragraph('mine')] }, cell('theirs')])],
  },
  {
    name: 'in a line in a toggle that became a list',
    start: [toggle('theirs', paragraph('above'), paragraph('mine'))],
    take: listButton,
    made: [toggle('theirs', paragraph('above'), bullets('mine'))],
    where: (editor) => editor.getByText('mine', { exact: true }),
    written: [toggle('theirs', paragraph('above'), bullets('mine later'))],
    undone: [toggle('theirs', paragraph('above'), bullets(' later'), paragraph('mine'))],
  },
  {
    name: 'in a new row of a table, which stays as long as the others',
    start: [table([cell('mine'), cell('theirs')], [cell('x1'), cell('x2')])],
    take: tableMenu('Add row below'),
    made: [table([cell('mine'), cell('theirs')], [cell(''), cell('')], [cell('x1'), cell('x2')])],
    where: (editor) => editor.locator('td').nth(3),
    written: [table([cell('mine'), cell('theirs')], [cell(''), cell(' later')], [cell('x1'), cell('x2')])],
    undone: [table([cell('mine'), cell('theirs')], [cell(''), cell(' later')], [cell('x1'), cell('x2')])],
  },
  {
    name: 'in a new column of a table, which stays in every row',
    start: [table([cell('mine'), cell('theirs')], [cell('x1'), cell('x2')])],
    take: tableMenu('Add column right'),
    made: [table([cell('mine'), cell(''), cell('theirs')], [cell('x1'), cell(''), cell('x2')])],
    where: (editor) => editor.locator('td').nth(4),
    written: [table([cell('mine'), cell(''), cell('theirs')], [cell('x1'), cell(' later'), cell('x2')])],
    undone: [table([cell('mine'), cell(''), cell('theirs')], [cell('x1'), cell(' later'), cell('x2')])],
  },
];

for (const { name, start, take, made, where, written, undone } of SINCE) {
  test(`undo, redo and undo leave what somebody else has written since: ${name}`, async ({ page, request, browser }) => {
    const { editor, other, everywhere, close } = await twoPeople(page, request, browser, [...start, paragraph('end')]);
    await take(page, editor);
    await everywhere(doc(...made, paragraph('end')));
    const line = (await where(other.editor).innerText()).trim();
    await where(other.editor).click();
    await expect.poll(() => lineOf(other.editor)).toBe(line);
    await other.page.keyboard.press('End');
    await expect.poll(() => before(other.editor)).toBe(line);
    await other.page.keyboard.type(' later');
    await everywhere(doc(...written, paragraph('end')));
    for (const [key, expected] of [['ControlOrMeta+z', undone], ['ControlOrMeta+Shift+z', written], ['ControlOrMeta+z', undone]] as const) {
      await page.keyboard.press(key);
      await everywhere(doc(...expected, paragraph('end')));
    }
    await other.page.reload();
    await everywhere(doc(...undone, paragraph('end')));
    await close();
  });
}
