import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import type { Editor } from '@tiptap/core';

// What a person sees of this is tested in a browser, in apps/e2e/tests/type-ahead.spec.ts. These are moments that no browser test
// can hit on purpose.

// Which editor is live is all that is asked of this file here, and it brings the whole API client with it.
registerHooks({
  load: (url, context, next) =>
    url.endsWith('/collab/useCollab.ts') ? { format: 'module', source: 'export const liveDocOf = () => null;', shortCircuit: true } : next(url, context),
});
const { TypeAhead } = await import('../src/editor/type-ahead.ts');

globalThis.MutationObserver = class {
  observe(): void {}
  disconnect(): void {}
} as unknown as typeof MutationObserver;

/** An editor that is ready, or will be with `create`. React has nothing to draw in it. */
function editorThat(isReady: boolean): Editor & { create(): void } {
  let isEditable = true;
  let hear = () => {};
  return {
    isInitialized: isReady,
    create() {
      this.isInitialized = true;
      hear();
    },
    get isEditable() {
      return isEditable;
    },
    setEditable: (now: boolean) => void (isEditable = now),
    on: (_event: string, listener: () => void) => void (hear = listener),
    off() {},
    state: { doc: null },
    view: { hasFocus: () => false, dom: { querySelector: () => null } },
  } as unknown as Editor & { create(): void };
}

test('a page that is frozen again by what React had left to do takes nothing in, and the letters go on waiting', async () => {
  let asked = 0;
  const editor = editorThat(true);
  const ahead = new TypeAhead(() => {
    asked += 1;
    ahead.freeze(editor);
  }, () => {});
  const inside = ahead as unknown as { waiting: Array<{ text: string }>; frozen: boolean; drawing: object | null };
  inside.waiting.push({ text: 'typed' });

  ahead.release(editor);
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(asked, 1);
  assert.deepEqual(inside.waiting.map(({ text }) => text), ['typed']);
  assert.equal(inside.frozen, true);
  assert.equal(editor.isEditable, false);
  assert.ok(inside.drawing === null, 'the timer of the first try is gone');
});

test('told twice that the page is there, before it is drawn: the first wait is over, and cannot thaw a page that is frozen again', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const editor = editorThat(false);
  const ahead = new TypeAhead(() => {}, () => {});
  const inside = ahead as unknown as { waiting: Array<{ text: string }>; frozen: boolean };
  inside.waiting.push({ text: 'typed' });

  ahead.release(editor);
  ahead.release(editor);
  ahead.freeze(editor);
  t.mock.timers.tick(60_000);

  assert.equal(inside.frozen, true);
  assert.equal(editor.isEditable, false);
  assert.deepEqual(inside.waiting.map(({ text }) => text), ['typed']);
});

test('the page arrives, to be read only, while a character is being composed: it is not taken away half done', () => {
  const editor = editorThat(true);
  editor.setEditable(false);
  const ahead = new TypeAhead(() => {}, () => {});
  const inside = ahead as unknown as { waiting: Array<{ text: string }>; composing: boolean };
  inside.waiting.push({ text: 'typed' });
  inside.composing = true;

  ahead.release(editor);

  assert.deepEqual(inside.waiting.map(({ text }) => text), ['typed']);
});

test('nothing is put into an editor before it is ready, although there is nothing to draw in it', async () => {
  let puts = 0;
  const editor = editorThat(false);
  const ahead = new TypeAhead(() => {
    puts += 1;
    ahead.freeze(editor);
  }, () => {});
  (ahead as unknown as { waiting: Array<{ text: string }> }).waiting.push({ text: 'typed' });

  ahead.release(editor);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(puts, 0);

  editor.create();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(puts, 1);
});

test('text is selected before the page is ready, and the person goes elsewhere: it is forgotten once the page is there', async (t) => {
  globalThis.document = { activeElement: 'a button', body: 'the body' } as unknown as Document;
  t.after(() => void Reflect.deleteProperty(globalThis, 'document'));
  const editor = editorThat(false);
  const doc = { eq: () => true, content: { size: 9 } };
  Object.assign(editor.view, { state: { doc, selection: { from: 1, to: 4 } } });
  const ahead = new TypeAhead(() => {}, () => {});
  const inside = ahead as unknown as { waiting: object[]; selectedIn: Editor | null };
  inside.waiting.push({ text: '', place: { doc, from: 1, at: 4 } });

  ahead.release(editor);
  inside.selectedIn = editor;
  editor.create();
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(inside.waiting.length, 0, 'the page is there');
  assert.ok(inside.selectedIn === null);
});

test('Cmd+A: the text is selected on the screen before the editor selects it, whatever the browser had selected', (t) => {
  const steps: string[] = [];
  globalThis.window = { getSelection: () => ({ selectAllChildren: () => steps.push('on the screen') }) } as unknown as typeof window;
  t.after(() => void Reflect.deleteProperty(globalThis, 'window'));
  const ahead = new TypeAhead(() => {}, () => {});
  const inside = ahead as unknown as { editor: Editor; selectAll(): void };
  inside.editor = Object.assign(editorThat(true), { commands: { selectAll: () => steps.push('in the editor') } }) as unknown as Editor;

  inside.selectAll();

  assert.deepEqual(steps, ['on the screen', 'in the editor']);
});
