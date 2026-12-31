import type { Editor, JSONContent } from '@tiptap/core';
import type { EditorState, Plugin, Transaction } from '@tiptap/pm/state';

/**
 * Shows a text that was loaded and not typed: a page when it is opened, or as somebody else has saved it. Undo starts
 * afresh with it. In the undo history it would be one more step: the undo before the first typed word would empty the page,
 * and the empty page would be saved (found 2026-12-22). Keeping only this step out of the history is not enough: a first or
 * last block deleted before would come back, at the edge of another text.
 */
export function showText(editor: Editor, text: JSONContent): void {
  editor.chain().setContent(text, false).command(({ tr }) => forgetUndo(tr, editor.state)).run();
}

/**
 * Empties the undo history with this transaction. The history plugin takes a new state under its own key, as it does for its
 * own undo. A live editor has no such plugin: it undoes only what this person typed.
 */
export function forgetUndo(tr: Transaction, state: EditorState): true {
  const history = undoOf(state);
  if (history) tr.setMeta(history, { historyState: history.spec.state!.init({}, state) });
  return true;
}

/** The plugin that undoes and redoes over REST. Its transactions carry its key. */
export function undoOf(state: EditorState): Plugin | undefined {
  return state.plugins.find((plugin) => 'newGroupDelay' in (plugin.spec.config ?? {}));
}
