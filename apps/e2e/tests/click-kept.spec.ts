import type { APIRequestContext, Browser, Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { loginViaUi, okay } from '../helpers.ts';
import { openDocPage, outline, paragraph, workspaceIdOf, type DocNode } from './editor-helpers.ts';
import { memberOf } from './live-page.ts';

// Ann and Ben are on one page. Ben clicks into another line, and in that moment something of Ann's arrives: a letter, or only
// where her cursor is now. The browser has put the cursor into the new line, but the editor hears of it some milliseconds
// later. Until 2026-12-22 the editor drew Ann's change with the cursor where it knew it, and so put Ben back into the line he
// had left, without a sign. What he typed then went into that line.

const cell = (line: string): DocNode => ({ type: 'tableCell', content: [paragraph(line)] });
const table = (...line: string[]): DocNode => ({ type: 'table', content: [{ type: 'tableRow', content: line.map(cell) }] });
const START = [paragraph('first line'), paragraph('second line'), paragraph('third line'), table('left', 'right')];
/** The page once Ben has typed an X: with `changed` instead of these blocks. */
const page = (changed: Record<number, DocNode | null>) => START.map((block, i) => (i in changed ? changed[i] : block)).filter((block) => block !== null);

interface Shown {
  getJSON(): DocNode;
  commands: { insertContentAt(at: number, node: DocNode, options: { updateSelection: boolean }): boolean };
  view: { dom: HTMLElement; composing: boolean; posAtDOM(node: Node, offset: number): number };
  state: { doc: { textBetween(from: number, to: number, between: string): string }; selection: { from: number; to: number; anchor: number; head: number; $from: { parent: { textContent: string }; parentOffset: number } } };
}
/** The messages of the live session, held back in Ben's browser and let through in one moment. */
interface Held {
  hold(): void;
  holds(): boolean;
  kinds(): number[];
  letThroughAt(event: string, times: number, after: boolean): void;
  /** Once they are through: whether the browser had put the cursor where the editor did not know it to be, when they were drawn. */
  ahead: boolean | null;
}
type Wide = typeof globalThis & { held: Held };

/** Runs in Ben's browser before the app does. */
function holdMessages(): void {
  let waiting: { kind: number; deliver: () => void }[] | null = null;
  const listen = WebSocket.prototype.addEventListener as (type: string, listener: (event: MessageEvent) => void, options?: unknown) => void;
  WebSocket.prototype.addEventListener = function (this: WebSocket, type: string, listener: (event: MessageEvent) => void, options?: unknown) {
    const hears = (event: MessageEvent) => {
      if (waiting && typeof event.data !== 'string') waiting.push({ kind: new Uint8Array(event.data as ArrayBuffer)[0], deliver: () => listener.call(this, event) });
      else listener.call(this, event);
    };
    listen.call(this, type, type === 'message' ? hears : listener, options);
  } as typeof WebSocket.prototype.addEventListener;
  const isAhead = () => {
    const { view, state } = (document.querySelector('.ProseMirror') as HTMLElement & { editor: Shown }).editor;
    const { anchorNode, anchorOffset, focusNode, focusOffset } = getSelection()!;
    if (!view.dom.contains(anchorNode)) return false;
    return view.posAtDOM(anchorNode!, anchorOffset) !== state.selection.anchor || view.posAtDOM(focusNode!, focusOffset) !== state.selection.head;
  };
  const letThrough = () => {
    const before = isAhead();
    // A letter is drawn within its message, a cursor in a task that the message asks for, which comes right after this one.
    setTimeout(() => (held.ahead = before || isAhead()));
    const all = waiting!;
    waiting = null;
    for (const message of all) message.deliver();
  };
  const held: Held = {
    ahead: null,
    hold: () => {
      waiting = [];
      held.ahead = null;
    },
    holds: () => waiting !== null,
    kinds: () => (waiting ?? []).map((message) => message.kind),
    letThroughAt(event, times, after) {
      const next = new MessageChannel();
      next.port1.onmessage = letThrough;
      let left = times;
      window.addEventListener(event, () => {
        if ((left -= 1) !== 0) return;
        if (after) next.port2.postMessage(null);
        else letThrough();
      }, true);
    },
  };
  (window as unknown as Wide).held = held;
}

const line = (editor: Locator, text: string) => editor.locator('p', { hasText: text });
const shown = async (editor: Locator) => outline(await editor.evaluate((el) => (el as unknown as { editor: Shown }).editor.getJSON()));
/** What is marked, or the text in front of the cursor in its line. */
const cursor = (editor: Locator) =>
  editor.evaluate((el) => {
    const { doc, selection } = (el as unknown as { editor: Shown }).editor.state;
    const { $from, from, to } = selection;
    return from === to ? `${$from.parent.textContent.slice(0, $from.parentOffset)}|` : `[${doc.textBetween(from, to, ' / ')}]`;
  });

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

type Kind = 'letter' | 'cursor';
const KINDS: Record<Kind, 0 | 1> = { letter: 0, cursor: 1 };

/** The page open for Ann, who is at the end of the last line, and for Ben, who is at the beginning of the first one. */
async function annAndBen({ page: ann, request, browser }: { page: Page; request: APIRequestContext; browser: Browser }, { hasTouch = false, role = 'editor' as 'editor' | 'viewer', blocks = START } = {}) {
  const { user, pageId, editor: hers, errors } = await openDocPage(ann, request, [...blocks, paragraph('Ann:')]);
  const workspaceId = await workspaceIdOf(request, user);
  const member = await memberOf(request, { id: pageId, title: '', workspaceId, owner: user }, role, 'Ben');
  const ben = await (await browser.newContext({ hasTouch })).newPage();
  ben.on('pageerror', (e) => errors.push(e.message));
  await ben.addInitScript(holdMessages);
  await loginViaUi(ben, member);
  await ben.goto(`/page/${pageId}`);
  const editor = ben.locator('.ProseMirror');
  await line(editor, 'Ann:').waitFor();
  await line(hers, 'Ann:').click();
  await expect.poll(() => cursor(hers)).toBe('Ann:|');
  await line(editor, 'first line').click();
  await ben.keyboard.press('Home');
  if (role === 'editor') await expect.poll(() => cursor(editor)).toBe('|');
  await expect(editor.locator('.collaboration-cursor__caret')).toHaveCount(1);

  return {
    ann,
    ben,
    user,
    pageId,
    hers,
    editor,
    /**
     * Ann writes a letter or moves her cursor. Ben gets the message in the moment in which `event` happens for the `times`th time.
     * A letter comes right after a button or a key went down or something was written, because the browser does its own part
     * when all have heard of the event. A cursor is drawn after that in any case.
     */
    async sends(kind: Kind, event: string, times = 1, after = kind === 'letter' && /down$|^input$/.test(event)) {
      await expect.poll(() => ben.evaluate(() => (window as unknown as Wide).held.holds()), 'the message before this one is through').toBe(false);
      await ben.evaluate(() => (window as unknown as Wide).held.hold());
      await ann.keyboard.press(kind === 'letter' ? 'x' : 'ArrowLeft');
      await expect.poll(() => ben.evaluate(() => (window as unknown as Wide).held.kinds())).toContain(KINDS[kind]);
      await ben.evaluate((args) => (window as unknown as Wide).held.letThroughAt(...args), [event, times, after] as const);
    },
    /** Waits until Ben has it, and until the browser has told the editor of the cursor: of the new one, or of the old one that the editor has put back. */
    async arrived(ahead: boolean) {
      await expect.poll(() => ben.evaluate(() => (window as unknown as Wide).held.ahead), 'the browser was ahead of the editor').toBe(ahead);
      await ben.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    },
    async bothSee(content: DocNode[]) {
      const expected = outline({ type: 'doc', content });
      await expect.poll(() => shown(editor)).toBe(expected);
      await expect.poll(() => shown(hers)).toBe(expected);
    },
    async close() {
      expect(errors).toEqual([]);
      await ben.context().close();
    },
  };
}

const ANN: Record<Kind, { name: string; line: string }> = {
  letter: { name: 'a letter of the other person', line: 'Ann:x' },
  cursor: { name: 'the cursor of the other person', line: 'Ann:' },
};

/** `at`: the event of the browser at which a letter of Ann's comes. Her cursor is drawn a task later, so it comes when the button goes down. */
const BEN: { name: string; at: string; touch?: boolean; does: (ben: Page, editor: Locator) => Promise<void>; then: string; typed: DocNode[] }[] = [
  {
    name: 'a click',
    at: 'click',
    does: async (_, editor) => line(editor, 'third line').click(),
    then: 'third line|',
    typed: page({ 2: paragraph('third lineX') }),
  },
  {
    name: 'a click, while the button is still down',
    at: 'mousedown',
    does: async (ben, editor) => {
      await line(editor, 'third line').hover();
      await ben.mouse.down();
      await expect.poll(() => ben.evaluate(() => (window as unknown as Wide).held.ahead)).not.toBeNull();
      await ben.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
      await ben.mouse.up();
    },
    then: 'third line|',
    typed: page({ 2: paragraph('third lineX') }),
  },
  {
    name: 'an arrow key',
    at: 'keydown',
    does: async (ben) => ben.keyboard.press('ArrowDown'),
    then: '|',
    typed: page({ 1: paragraph('Xsecond line') }),
  },
  {
    name: 'a click with Shift',
    at: 'click',
    does: async (_, editor) => line(editor, 'second line').click({ modifiers: ['Shift'] }),
    then: '[first line / second line]',
    typed: page({ 0: paragraph('X'), 1: null }),
  },
  {
    name: 'a double click on a word',
    at: 'dblclick',
    does: async (_, editor) => line(editor, 'second line').dblclick({ position: { x: 10, y: 10 } }),
    then: '[second]',
    typed: page({ 1: paragraph('X line') }),
  },
  {
    name: 'a click into a cell of a table',
    at: 'click',
    does: async (_, editor) => editor.locator('td').nth(1).click(),
    then: 'right|',
    typed: page({ 3: table('left', 'rightX') }),
  },
  {
    name: 'a tap',
    at: 'click',
    touch: true,
    does: async (_, editor) => line(editor, 'third line').tap(),
    then: 'third line|',
    typed: page({ 2: paragraph('third lineX') }),
  },
];

for (const kind of ['letter', 'cursor'] as const) {
  const { name: what, line: hers } = ANN[kind];
  for (const { name, at, touch, does, then, typed } of BEN) {
    test(`${name} is kept when ${what} arrives in that moment`, async ({ page, request, browser }) => {
      const { ben, editor, sends, arrived, bothSee, close } = await annAndBen({ page, request, browser }, { hasTouch: touch });
      const event = kind === 'cursor' && at !== 'keydown' ? 'mousedown' : at;
      await sends(kind, event, at === 'dblclick' && event !== at ? 2 : 1);
      await does(ben, editor);
      await arrived(true);
      expect(await shown(editor)).toBe(outline({ type: 'doc', content: [...START, paragraph(hers)] }));
      expect(await cursor(editor)).toBe(then);

      await ben.keyboard.type('X');
      await bothSee([...typed, paragraph(hers)]);
      await ben.keyboard.press('ControlOrMeta+z');
      await bothSee([...START, paragraph(hers)]);
      // What was marked is not marked again by an undo, also without anybody else on the page.
      expect(await cursor(editor)).toBe(then.startsWith('[') ? then.replace(/^\[(.*?)( \/ .*)?\]$/, '$1|') : then);
      await close();
    });
  }

  test(`what a reader has marked stays marked when ${what} arrives in that moment`, async ({ page, request, browser }) => {
    const { ben, editor, sends, arrived, close } = await annAndBen({ page, request, browser }, { role: 'viewer' });
    await expect(editor).toHaveAttribute('contenteditable', 'false');
    await sends(kind, 'dblclick');
    await line(editor, 'second line').dblclick({ position: { x: 10, y: 10 } });
    await arrived(true);
    expect(await ben.evaluate(() => getSelection()!.toString())).toBe('second');
    await close();
  });

  test(`a selection that is being dragged goes on when ${what} arrives meanwhile`, async ({ page, request, browser }) => {
    const { ben, editor, sends, bothSee, close } = await annAndBen({ page, request, browser });
    const [from, over, to] = await Promise.all(['first line', 'second line', 'third line'].map(async (text) => (await line(editor, text).boundingBox())!));
    await ben.mouse.move(from.x + 1, from.y + from.height / 2);
    await sends(kind, 'mousedown');
    await ben.mouse.down();
    for (const [i, box] of [over, to].entries()) {
      await sends(kind, 'mousemove');
      await ben.mouse.move(box.x + 1, box.y + box.height / 2);
      await expect.poll(() => cursor(editor)).toBe(['[first line / ]', '[first line / second line / ]'][i]);
    }
    await ben.mouse.up();
    await ben.keyboard.type('X');
    await bothSee([paragraph('Xthird line'), ...START.slice(3), paragraph(kind === 'letter' ? 'Ann:xxx' : 'Ann:')]);
    await close();
  });

  for (const [method, steps, word] of [['an accent', ['´'], 'é'], ['a Japanese word', ['に', 'にほ', 'にほん'], '日本']] as const) {
    test(`${method} of an input method is written to its end when ${what} arrives meanwhile`, async ({ page, request, browser }) => {
      const { ben, editor, sends, bothSee, close } = await annAndBen({ page, request, browser });
      const keys = await ben.context().newCDPSession(ben);
      for (const [i, text] of steps.entries()) {
        await sends(kind, 'input');
        await keys.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
        await expect.poll(() => cursor(editor)).toBe(`${text}|`);
        expect(await editor.evaluate((el) => (el as unknown as { editor: Shown }).editor.view.composing), `still writing after step ${i + 1}`).toBe(true);
      }
      await sends(kind, 'input');
      await keys.send('Input.insertText', { text: word });
      await bothSee([paragraph(`${word}first line`), ...START.slice(1), paragraph(kind === 'letter' ? `Ann:${'x'.repeat(steps.length + 1)}` : 'Ann:')]);
      expect(await cursor(editor)).toBe(`${word}|`);
      await close();
    });
  }

  test(`a selected divider stays selected when ${what} arrives`, async ({ page, request, browser }) => {
    const { ben, editor, sends, bothSee, close } = await annAndBen({ page, request, browser }, { blocks: [...START, { type: 'horizontalRule' }] });
    await sends(kind, 'click');
    await editor.locator('hr').click();
    await expect.poll(() => shown(editor)).toContain(ANN[kind].line);
    await expect(editor.locator('.ProseMirror-selectednode')).toHaveCount(1);
    await ben.keyboard.press('Delete');
    await bothSee([...START, paragraph(hers)]);
    await close();
  });

  test(`a selected picture stays selected when ${what} arrives`, async ({ page, request, browser }) => {
    const { ben, hers, editor, user, pageId, sends, bothSee, close } = await annAndBen({ page, request, browser });
    const headers = { Authorization: `Bearer ${user.accessToken}` };
    const uploaded = await request.post(`/api/pages/${pageId}/images`, { headers, multipart: { file: { name: 'a.png', mimeType: 'image/png', buffer: PNG } } });
    await okay(uploaded);
    const { id: imageId } = (await uploaded.json()) as { id: string };
    await hers.evaluate((el, id) => (el as unknown as { editor: Shown }).editor.commands.insertContentAt(0, { type: 'image', attrs: { imageId: id } }, { updateSelection: false }), imageId);
    const picture = editor.locator('img:not(.ProseMirror-separator)');
    await expect.poll(() => picture.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
    await sends(kind, 'click');
    await picture.click();
    await expect.poll(() => shown(editor)).toContain(ANN[kind].line);
    await expect(editor.locator('.ProseMirror-selectednode img:not(.ProseMirror-separator)')).toHaveCount(1);
    await ben.keyboard.press('Delete');
    await bothSee([...START, paragraph(ANN[kind].line)]);
    await close();
  });

  test(`somebody who writes in the title stays there when ${what} arrives`, async ({ page, request, browser }) => {
    const { ben, editor, sends, bothSee, close } = await annAndBen({ page, request, browser });
    const title = ben.getByLabel('Page title');
    await sends(kind, 'mousedown');
    await title.click();
    await sends(kind, 'keydown');
    await ben.keyboard.type('XY');
    await expect(title).toHaveValue(/XY/);
    await expect(title).toBeFocused();
    await bothSee([...START, paragraph(kind === 'letter' ? 'Ann:xx' : 'Ann:')]);
    expect(await cursor(editor)).toBe('|');
    await close();
  });
}

// The editor reads a letter right after the event in which it was written, and a message comes by itself. So this moment is made here.
test('a letter that the editor has not read yet is kept when the other person writes in the same line in that moment', async ({ page, request, browser }) => {
  const { ben, editor, sends, bothSee, close } = await annAndBen({ page, request, browser });
  await line(editor, 'Ann:').click();
  await ben.keyboard.press('Home');
  await expect.poll(() => cursor(editor)).toBe('|');
  await sends('letter', 'input', 1, false);
  await ben.keyboard.type('X');
  await bothSee([...START, paragraph('XAnn:x')]);
  expect(await cursor(editor)).toBe('X|');
  await close();
});
