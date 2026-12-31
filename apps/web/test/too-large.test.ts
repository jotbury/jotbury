import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getSchema } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import type { Node as PmNode } from '@tiptap/pm/model';
import { history, redo, undo } from '@tiptap/pm/history';
import { EditorState, type Transaction } from '@tiptap/pm/state';
import { prosemirrorToYDoc, ySyncPlugin, ySyncPluginKey } from 'y-prosemirror';
import type * as Y from 'yjs';
import { TOO_LONG_FOR_A_PARAGRAPH, refusal, TOO_LARGE_TO_ADD, TooLarge } from '../src/editor/too-large.ts';

const schema = getSchema([StarterKit]);
const MB = 1024 * 1024;
const full = 'x'.repeat(200_000);
const paragraph = (text: string, bold = false) => schema.nodes.paragraph.create(null, text ? schema.text(text, bold ? [schema.marks.bold.create()] : []) : []);
/** `bytes` of text in paragraphs that are not full. */
const lines = (bytes: number) => Array.from({ length: Math.ceil(bytes / 100_000) }, () => paragraph('x'.repeat(100_000)));
const rest = (...blocks: PmNode[]) => EditorState.create({ doc: schema.nodes.doc.create(null, blocks) });
const live = (...blocks: PmNode[]) => {
  const { doc } = rest(...blocks);
  return EditorState.create({ doc, plugins: [ySyncPlugin(prosemirrorToYDoc(doc, 'default').getXmlFragment('default'))] });
};
const end = (state: EditorState) => state.doc.content.size;
const append = (state: EditorState, blocks: PmNode[]) => state.tr.insert(end(state), blocks);

for (const [how, page] of [['live', live], ['over REST', rest]] as const) {
  test(`${how}: more than the server takes at once, or as a page, is refused`, () => {
    const small = page(paragraph('one'));
    assert.equal(refusal(append(small, lines(4.1 * MB)), small), TOO_LARGE_TO_ADD);
    assert.equal(refusal(append(small, lines(3.8 * MB)), small), null);
    assert.equal(refusal(append(small, [paragraph('é'.repeat(199_000), true), ...Array.from({ length: 10 }, () => paragraph('é'.repeat(199_000)))]), small), TOO_LARGE_TO_ADD, 'bytes, not characters');
    const large = page(...lines(6 * MB));
    assert.equal(refusal(append(large, lines(3 * MB)), large), TOO_LARGE_TO_ADD);
    assert.equal(refusal(append(large, lines(1 * MB)), large), null);
    assert.equal(refusal(large.tr.insertText('word', 1), large), null);
    assert.equal(refusal(large.tr.replaceWith(0, end(large), lines(3 * MB)), large), null, 'in place of the old text');
  });
}

test('live: what the document holds beside the text on screen counts as well', () => {
  const state = live(paragraph('one'));
  const { doc } = ySyncPluginKey.getState(state) as { doc: Y.Doc };
  doc.getText('beside the page').insert(0, 'x'.repeat(5 * MB));
  assert.equal(refusal(append(state, lines(2 * MB)), state), null);
  assert.equal(refusal(append(state, lines(3.5 * MB)), state), TOO_LARGE_TO_ADD);
});

test('a page of many small blocks is measured as it is stored', () => {
  // Quotation marks take twice the room in JSON.
  const small = (count: number) => Array.from({ length: count }, () => paragraph('"'.repeat(80)));
  const state = rest(...small(30_000));
  assert.equal(refusal(append(state, small(5_000)), state), null);
  assert.equal(refusal(append(state, small(10_000)), state), TOO_LARGE_TO_ADD);
});

test('what a block does not have is not stored, and does not count', () => {
  const code = (count: number) => Array.from({ length: count }, () => schema.nodes.codeBlock.create({ language: null }, schema.text('x'.repeat(132))));
  const state = rest(...code(35_000));
  assert.equal(refusal(append(state, code(5_000)), state), null);
  assert.equal(refusal(append(state, code(10_000)), state), TOO_LARGE_TO_ADD);
});

test('a full text takes no more, and everything else goes on', () => {
  const state = rest(paragraph(full), paragraph('two'));
  assert.equal(refusal(state.tr.insertText('y', 200_001), state), TOO_LONG_FOR_A_PARAGRAPH, 'at its end');
  assert.equal(refusal(state.tr.insertText('x', 5), state), TOO_LONG_FOR_A_PARAGRAPH, 'the same letter as beside it');
  assert.equal(refusal(state.tr.insertText('y', 1, 2), state), null, 'one letter for another');
  assert.equal(refusal(state.tr.delete(200_000, 200_001), state), null);
  assert.equal(refusal(state.tr.split(200_001), state), null);
  assert.equal(refusal(state.tr.insertText('y', end(state) - 1), state), null, 'in the next one');
  assert.equal(refusal(state.tr.join(200_002), state), TOO_LONG_FOR_A_PARAGRAPH, 'the next one joined to it');
  assert.equal(refusal(state.tr.insert(200_001, schema.text('y', [schema.marks.bold.create()])), state), null, 'another style is another text');
  const almost = rest(paragraph('x'.repeat(199_999)));
  assert.equal(refusal(almost.tr.insertText('y', 200_000), almost), null, 'exactly full');
});

test('a text that is over the limit already can be made shorter, not longer', () => {
  const state = rest(paragraph(`${full}more`));
  assert.equal(refusal(state.tr.delete(1, 2), state), null);
  assert.equal(refusal(state.tr.insertText('y', 1, 2), state), null);
  assert.equal(refusal(state.tr.insertText('y', 1), state), TOO_LONG_FOR_A_PARAGRAPH);
});

test('what the person did not put in is never refused: a loaded page, edits of others, undo while the page is live', () => {
  const state = live(paragraph('one'));
  const loaded = (tr: Transaction) => tr.setMeta('preventUpdate', true);
  const arrived = (tr: Transaction) => tr.setMeta(ySyncPluginKey, { isChangeOrigin: true });
  const undone = (tr: Transaction) => tr.setMeta(ySyncPluginKey, { isChangeOrigin: true, isUndoRedoOperation: true });
  for (const from of [loaded, arrived, undone]) {
    assert.equal(refusal(from(append(state, lines(5 * MB))), state), null);
    assert.equal(refusal(from(append(state, [paragraph(`${full}more`)])), state), null);
  }
  assert.equal(refusal(state.tr, state), null, 'no change');
  assert.equal(refusal(state.tr.insertText('x', 1).delete(1, 2), state), null, 'and back');
});

test('over REST a large text that was deleted comes back with undo, and goes again with redo', () => {
  const { doc } = rest(...lines(5 * MB));
  let state = EditorState.create({ doc, plugins: [history(), ...TooLarge.config.addProseMirrorPlugins!.call({} as never)] });
  const dispatch = (tr: Transaction) => void (state = state.apply(tr));
  dispatch(state.tr.delete(0, end(state)));
  assert.equal(state.doc.textContent, '');
  undo(state, dispatch);
  assert.equal(state.doc.eq(doc), true);
  redo(state, dispatch);
  assert.equal(state.doc.textContent, '');
});

test('the person is told once, after the editor is done, and again the next time', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const told: string[] = [];
  (globalThis as { window?: unknown }).window = { alert: (sentence: string) => told.push(sentence) };
  t.after(() => delete (globalThis as { window?: unknown }).window);
  const plugins = TooLarge.config.addProseMirrorPlugins!.call({} as never);
  const state = EditorState.create({ doc: schema.nodes.doc.create(null, [paragraph(full)]), plugins });
  const type = () => state.apply(state.tr.insertText('y', 1));
  assert.ok(type() === state, 'nothing went in');
  type();
  assert.deepEqual(told, []);
  t.mock.timers.tick(0);
  assert.deepEqual(told, [TOO_LONG_FOR_A_PARAGRAPH]);
  type();
  t.mock.timers.tick(0);
  assert.deepEqual(told, [TOO_LONG_FOR_A_PARAGRAPH, TOO_LONG_FOR_A_PARAGRAPH]);
  assert.ok(state.apply(state.tr.delete(1, 2)) !== state);
});
