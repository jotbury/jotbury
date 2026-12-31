import type { Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { createDocPage, expectSaved, openDocPage, outline, paragraph, paste, savedDoc, workspaceIdOf, type DocNode } from './editor-helpers.ts';
import { loginViaUi, newUser } from '../helpers.ts';
import { memberOf } from './live-page.ts';

// The editor makes the rows of a table equally long by itself. When one person adds a column and another one a row, every
// open tab does it, in what has just arrived. Until 2026-12-22 that counted as a step of everybody's undo: it wiped out what
// they could redo, and with nobody else on the page Cmd+Z took back only this repair, again and again.

const cell = (line: string): DocNode => ({ type: 'tableCell', content: [paragraph(line)] });
const row = (...cells: string[]): DocNode => ({ type: 'tableRow', content: cells.map(cell) });
const table = (...rows: DocNode[]): DocNode => ({ type: 'table', content: rows });

type Editor = HTMLElement & {
  editor: { state: { doc: { textBetween(from: number, to: number, between: string): string; content: { size: number } }; selection: { $head: { parent: { textContent: string } } }; plugins: { getState(state: unknown): unknown }[] } };
};
interface Undo {
  undoManager?: { undoStack: unknown[]; redoStack: unknown[]; stopCapturing(): void };
}
/** The words on the page, and how many steps this person can undo and redo. */
const words = (editor: Locator): Promise<string> => editor.evaluate((el: Editor) => el.editor.state.doc.textBetween(0, el.editor.state.doc.content.size, ' ').split(/\s+/).filter(Boolean).join(' '));
const steps = (editor: Locator): Promise<string> =>
  editor.evaluate((el: Editor) => {
    const { undoManager } = el.editor.state.plugins.map((plugin) => plugin.getState(el.editor.state) as Undo | undefined).find((state) => state?.undoManager)!;
    return `undo ${undoManager!.undoStack.length}, redo ${undoManager!.redoStack.length}`;
  });
/** What comes next is a step of its own, however soon it comes. */
const newStep = (editor: Locator): Promise<void> =>
  editor.evaluate((el: Editor) => el.editor.state.plugins.map((plugin) => plugin.getState(el.editor.state) as Undo | undefined).find((state) => state?.undoManager)!.undoManager!.stopCapturing());
const goTo = async (page: Page, editor: Locator, line: string): Promise<void> => {
  await editor.getByText(line, { exact: true }).click();
  await expect.poll(() => editor.evaluate((el: Editor) => el.editor.state.selection.$head.parent.textContent)).toBe(line);
  await page.keyboard.press('End');
};
const tableMenu = async (page: Page, editor: Locator, line: string, item: string): Promise<void> => {
  await goTo(page, editor, line);
  await editor.getByText(line, { exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: item, exact: true }).click();
};
/** How wide each row is, in columns. */
const widths = (editor: Locator): Promise<string> =>
  editor.evaluate((el) => [...el.querySelectorAll('tr')].map((one) => [...one.children].reduce((sum, td) => sum + (td as HTMLTableCellElement).colSpan, 0)).join(' '));
const isEven = async (editor: Locator): Promise<boolean> => new Set((await widths(editor)).split(' ')).size === 1;

/** Keeps back what the server sends to this page, to let it in at a moment of the test's choosing. */
const holdMessages = (): void => {
  const waiting: (() => void)[] = [];
  const live = { holding: false, waiting, arrive: () => ((live.holding = false), waiting.splice(0).forEach((run) => run())) };
  Object.assign(window, { live });
  const listen = WebSocket.prototype.addEventListener as (this: WebSocket, type: string, listener: (event: Event) => void, options?: unknown) => void;
  WebSocket.prototype.addEventListener = function (this: WebSocket, type: string, listener: (event: Event) => void, options?: unknown) {
    const later = (event: Event) => (live.holding ? void waiting.push(() => listener.call(this, event)) : listener.call(this, event));
    listen.call(this, type, type === 'message' ? later : listener, options);
  } as typeof WebSocket.prototype.addEventListener;
};
type Live = Window & { live: { holding: boolean; waiting: unknown[]; arrive(): void } };

/** Ann typed x and y and added a column, each a step of the undo. Then Ben added a row, one cell longer or shorter. */
async function annAndBen({ page, request, browser }: Pick<Parameters<Parameters<typeof test>[2]>[0], 'page' | 'request' | 'browser'>) {
  const { user, pageId, editor, errors, refusals } = await openDocPage(page, request, [table(row('one', 'two'), row('three', 'four')), paragraph('end')]);
  const ben = await memberOf(request, { id: pageId, title: '', workspaceId: await workspaceIdOf(request, user), owner: user }, 'editor', 'Ben');
  const other = await (await browser.newContext()).newPage();
  await other.addInitScript(holdMessages);
  await loginViaUi(other, ben);
  await other.goto(`/page/${pageId}`);
  const theirs = other.locator('.ProseMirror[contenteditable="true"]');
  await theirs.getByText('four').waitFor();
  const both = async (expected: string) => {
    for (const one of [editor, theirs]) await expect.poll(() => words(one)).toBe(expected);
  };
  await goTo(page, editor, 'two');
  await page.keyboard.type('x');
  await newStep(editor);
  await goTo(page, editor, 'three');
  await page.keyboard.type('y');
  await newStep(editor);
  await tableMenu(page, editor, 'one', 'Add column right');
  await newStep(editor);
  await both('one twox threey four end');
  await expect.poll(() => widths(theirs)).toBe('3 3');
  await tableMenu(other, theirs, 'four', 'Add row below');
  for (const one of [editor, theirs]) await expect.poll(() => widths(one)).toBe('3 3 3');
  expect(await steps(editor)).toBe('undo 3, redo 0');
  const close = async () => {
    expect(errors).toEqual([]);
    expect(refusals()).toBe(0);
  };
  return { user, pageId, editor, other, theirs, both, close };
}

for (const stays of [false, true]) {
  test(`undo and redo go on after a table was repaired, ${stays ? 'with the other person still on the page' : 'and the other person has left'}`, async ({ page, request, browser }) => {
    const { user, pageId, editor, other, theirs, close } = await annAndBen({ page, request, browser });
    if (!stays) {
      await other.context().close();
      await expect(editor.locator('.collaboration-cursor__caret')).toHaveCount(0);
    }
    const way = ['one twox threey four end', 'one twox threey four end', 'one twox three four end', 'one two three four end'];
    const look = async (undone: number) => {
      for (const one of stays ? [editor, theirs] : [editor]) {
        await expect.poll(() => words(one)).toBe(way[undone]);
        await expect.poll(() => isEven(one)).toBe(true);
      }
      await expect.poll(() => steps(editor)).toBe(`undo ${3 - undone}, redo ${undone}`);
    };
    await editor.getByText('end', { exact: true }).click();
    for (const [key, order] of [['ControlOrMeta+z', [1, 2, 3]], ['ControlOrMeta+Shift+z', [2, 1, 0]]] as const) {
      for (const undone of order) {
        await page.keyboard.press(key);
        await look(undone);
      }
    }
    await expect.poll(async () => outline(await savedDoc(request, user, pageId)).match(/"[^"]*"/g)?.join(' ')).toBe('"one" "twox" "threey" "four" "end"');
    await close();
  });
}

const letThemIn = (page: Page): Promise<void> => page.evaluate(() => (window as unknown as Live).live.arrive());
/** `line`: the one that is typed in. The cell with "four" is repaired, the one with "threey" is not. */
const AT_ONCE: { name: string; line: string; type: (page: Page, editor: Locator) => Promise<string> }[] = [
  {
    name: 'a letter typed right before it',
    line: 'threey',
    type: async (page) => {
      await page.evaluate(async () => {
        document.execCommand('insertText', false, '!');
        await null; // the editor has read the letter: a browser lets in no message before that
        (window as unknown as Live).live.arrive();
      });
      return '!';
    },
  },
  {
    name: 'a letter typed right after it',
    line: 'four',
    type: async (page) => {
      await page.evaluate(() => {
        (window as unknown as Live).live.arrive();
        document.execCommand('insertText', false, '!');
      });
      return '!';
    },
  },
  {
    name: 'a word being written with an input method',
    line: 'threey',
    type: async (page, editor) => {
      const keys = await page.context().newCDPSession(page);
      await keys.send('Input.imeSetComposition', { text: 'n', selectionStart: 1, selectionEnd: 1 });
      await letThemIn(page);
      await keys.send('Input.imeSetComposition', { text: 'ni', selectionStart: 2, selectionEnd: 2 });
      await keys.send('Input.insertText', { text: '你' });
      await expect.poll(() => words(editor)).toContain('你');
      // When the table around the word changes, Chrome sometimes begins it anew and leaves the "n", which then is written too.
      return /threey(\S+)/.exec(await words(editor))![1];
    },
  },
  {
    name: 'a paste',
    line: 'four',
    type: async (page, editor) => {
      await letThemIn(page);
      await paste(editor, { plain: 'pasted' });
      return 'pasted';
    },
  },
];
for (const { name, line, type } of AT_ONCE) {
  test(`${name} is a step of the undo, when a change arrives in which a table is repaired`, async ({ page, request, browser }) => {
    const { editor, other, theirs, both, close } = await annAndBen({ page, request, browser });
    await goTo(other, theirs, line);
    await newStep(theirs);
    await other.evaluate(() => void ((window as unknown as Live).live.holding = true));
    await page.keyboard.press('ControlOrMeta+z');
    await expect.poll(() => steps(editor)).toBe('undo 2, redo 1');
    await expect.poll(() => other.evaluate(() => (window as unknown as Live).live.waiting.length)).toBeGreaterThan(0);
    const written = `${line}${await type(other, theirs)}`;
    const withCell = (cell: string) => 'one twox threey four end'.replace(line, cell);
    await both(withCell(written));
    for (const [key, cell] of [['ControlOrMeta+z', line], ['ControlOrMeta+Shift+z', written]]) {
      await other.keyboard.press(key);
      await both(withCell(cell));
    }
    await page.keyboard.press('ControlOrMeta+z');
    await both(withCell(written).replace('threey', 'three'));
    await other.context().close();
    await close();
  });
}

test('somebody who may only read repairs a table on the screen, and sends nothing', async ({ page, request }) => {
  const owner = await newUser(request);
  const pageId = await createDocPage(request, owner, [table(row('one', 'two', 'three'), row('four')), paragraph('end')]);
  const vera = await memberOf(request, { id: pageId, title: '', workspaceId: await workspaceIdOf(request, owner), owner }, 'viewer', 'Vera');
  const changes: Buffer[] = [];
  const sent: string[] = [];
  page.on('websocket', (ws) =>
    ws.on('framesent', ({ payload }) => {
      if (typeof payload === 'string') return;
      sent.push(`${payload[0]} ${payload[1]}`);
      if (payload[0] === 0 && payload[1] === 2) changes.push(payload);
    }),
  );
  await loginViaUi(page, vera);
  await page.goto(`/page/${pageId}`);
  const editor = page.locator('.ProseMirror');
  await editor.getByText('four').waitFor();
  await expect.poll(() => widths(editor)).toBe('3 3');
  const stored = JSON.stringify(await savedDoc(request, owner, pageId));
  await editor.getByText('four').click();
  await page.keyboard.type('not allowed');
  await page.reload();
  await editor.getByText('four').waitFor();
  await expect.poll(() => widths(editor)).toBe('3 3');
  expect(sent.length).toBeGreaterThan(0);
  expect(changes).toEqual([]);
  expect(JSON.stringify(await savedDoc(request, owner, pageId))).toBe(stored);
  await expectSaved(request, owner, pageId, outline({ type: 'doc', content: [table(row('one', 'two', 'three'), row('four')), paragraph('end')] }));
});
