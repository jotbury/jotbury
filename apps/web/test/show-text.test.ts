import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CommandManager, type Editor, extensions } from '@tiptap/core';
import { history, redo, redoDepth, undo, undoDepth } from '@tiptap/pm/history';
import { Schema } from '@tiptap/pm/model';
import { EditorState, Plugin, type Transaction } from '@tiptap/pm/state';
import { forgetUndo, showText } from '../src/editor/show-text.ts';

const schema = new Schema({ nodes: { doc: { content: 'paragraph+' }, paragraph: { content: 'text*' }, text: {} } });
const page = (...lines: string[]) => schema.node('doc', null, lines.map((text) => schema.node('paragraph', null, text ? [schema.text(text)] : [])));
const lines = (state: EditorState) => Array.from({ length: state.doc.childCount }, (_, i) => state.doc.child(i).textContent);

/** An editor that has shown one page, in which the first line was deleted and a typed word was taken back. */
function used(): EditorState {
  let state = EditorState.create({ doc: page('first', 'second'), plugins: [new Plugin({}), history()] });
  state = state.apply(state.tr.delete(0, state.doc.child(0).nodeSize));
  state = state.apply(state.tr.insertText('typed ', 1).setTime(Date.now() + 5_000)); // a step of its own: long after the first
  undo(state, (tr) => (state = state.apply(tr)));
  assert.deepEqual(lines(state), ['second']);
  assert.deepEqual([undoDepth(state), redoDepth(state)], [1, 1]);
  return state;
}

function load(state: EditorState): EditorState {
  const tr = state.tr.replaceWith(0, state.doc.content.size, page('another', 'page').content);
  forgetUndo(tr, state);
  return state.apply(tr);
}

test('nothing from before a loaded text can be undone or redone', () => {
  const state = load(used());
  assert.deepEqual(lines(state), ['another', 'page']);
  assert.deepEqual([undoDepth(state), redoDepth(state)], [0, 0]);
  const never = (_: Transaction) => assert.fail('something was undone');
  assert.equal(undo(state, never), false);
  assert.equal(redo(state, never), false);
});

test('what is typed after it can', () => {
  let state = load(used());
  const apply = (tr: Transaction) => (state = state.apply(tr));
  apply(state.tr.insertText('!', 8));
  assert.deepEqual(lines(state), ['another!', 'page']);
  undo(state, apply);
  assert.deepEqual(lines(state), ['another', 'page']);
  redo(state, apply);
  assert.deepEqual(lines(state), ['another!', 'page']);
});

test('an editor without an undo history shows the text all the same', () => {
  const state = load(EditorState.create({ doc: page('before'), plugins: [new Plugin({})] }));
  assert.deepEqual(lines(state), ['another', 'page']);
});

test('showText replaces the whole text, in one step that is no change by the person', () => {
  const sent: Transaction[] = [];
  const editor = {
    state: used(),
    schema,
    options: {},
    extensionManager: { commands: extensions.Commands.config.addCommands!.call({} as never) },
    view: {
      dispatch(tr: Transaction) {
        sent.push(tr);
        editor.state = editor.state.apply(tr);
      },
    },
    chain: () => new CommandManager({ editor: editor as unknown as Editor }).chain(),
  };
  showText(editor as unknown as Editor, page('another', 'page').toJSON());
  assert.deepEqual(lines(editor.state), ['another', 'page']);
  assert.deepEqual([undoDepth(editor.state), redoDepth(editor.state)], [0, 0]);
  assert.deepEqual(sent.map((tr) => tr.getMeta('preventUpdate')), [true]); // nothing is saved for it
});
