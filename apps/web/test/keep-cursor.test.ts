import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { getExtensionField } from '@tiptap/core';
import { Schema } from '@tiptap/pm/model';
import { EditorState, TextSelection, type Plugin, type Transaction } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { yCursorPluginKey } from 'y-prosemirror';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { ARRIVING, KeepCursor } from '../src/editor/collab/keep-cursor.ts';

// What the browser does with it is tested in apps/e2e/tests/click-kept.spec.ts. Here: when the browser's cursor is taken over.

const schema = new Schema({ nodes: { doc: { content: 'paragraph+' }, paragraph: { content: 'text*' }, text: {} } });
const line = (text: string) => schema.node('paragraph', null, schema.text(text));

/** Its clock would keep the test running. */
const opened: Awareness[] = [];
afterEach(() => opened.splice(0).forEach((awareness) => awareness.destroy()));

/** An editor whose browser is ahead: it has the cursor at 9, and the editor still knows it at 1. */
function open({ composing = false } = {}) {
  const seen: string[] = [];
  const view = {
    composing,
    state: EditorState.create({ doc: schema.node('doc', null, [line('first'), line('second')]) }),
    dispatch(tr: Transaction) {
      view.state = view.state.apply(tr);
      seen.push(`${tr.getMeta(yCursorPluginKey) ? 'the cursors of the others' : 'a change'}, own cursor at ${view.state.selection.from}`);
    },
    domObserver: {
      flush() {
        view.state = view.state.apply(view.state.tr.setSelection(TextSelection.create(view.state.doc, 9)));
        seen.push('taken over');
      },
    },
  };
  const awareness = new Awareness(new Y.Doc());
  opened.push(awareness);
  const [plugin] = getExtensionField<() => Plugin[]>(KeepCursor, 'addProseMirrorPlugins', { name: 'keepCursor', options: { awareness }, storage: {} } as never)();
  const { dispatch } = view;
  const own = plugin.spec.view!(view as unknown as EditorView);
  const at = () => view.state.selection.from;
  return { view, seen, awareness, at, before: dispatch, close: () => own.destroy!() };
}
const cursors = (state: EditorState) => state.tr.setMeta(yCursorPluginKey, { awarenessUpdated: true });

test('the browser is ahead: its cursor is taken over before a message changes the document', () => {
  const { awareness, at } = open();
  assert.equal(at(), 1);
  awareness.emit(ARRIVING, []);
  assert.equal(at(), 9);
});

test('the cursors of the others are drawn with the cursor that the browser has', () => {
  const { view, seen } = open();
  view.dispatch(cursors(view.state));
  assert.deepEqual(seen, ['taken over', 'the cursors of the others, own cursor at 9']);
});

test('a change of this person is made as it is, and nothing is taken over in the middle of it', () => {
  const { view, seen } = open();
  view.dispatch(view.state.tr.insertText('a', 2));
  assert.deepEqual(seen, ['a change, own cursor at 1']);
});

test('an input method that is writing is left alone', () => {
  const { view, seen, awareness, at } = open({ composing: true });
  awareness.emit(ARRIVING, []);
  assert.equal(at(), 1);
  view.dispatch(cursors(view.state));
  assert.deepEqual(seen, ['the cursors of the others, own cursor at 1']);
});

test('an editor that is closed hears nothing any more, and has its own way of drawing back', () => {
  const { view, awareness, at, before, close } = open();
  close();
  awareness.emit(ARRIVING, []);
  assert.equal(at(), 1);
  assert.ok(view.dispatch === before);
});
