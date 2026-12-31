import { Extension } from '@tiptap/core';
import { isChangeOrigin } from '@tiptap/extension-collaboration';
import type { Node as PmNode } from '@tiptap/pm/model';
import { type EditorState, Plugin, type Transaction } from '@tiptap/pm/state';
import { MAX_PAGE_TEXT_LENGTH, MAX_YDOC_BYTES } from '@jotbury/shared';
import { prosemirrorToYDoc, ySyncPluginKey } from 'y-prosemirror';
import * as Y from 'yjs';
import { fitsInto } from './collab/live-trail.ts';
import { ROOM_BYTES } from './collab/same-document.ts';
import { undoOf } from './show-text.ts';

// The server does not store an edit that is too large, and not the edits beside it either. So such an edit is refused here,
// before it is in the page: the person is told, and everything else goes on being saved.

/** What the person is told. The limits themselves are in packages/shared/src/live-limits.ts. */
export const TOO_LARGE_TO_ADD = 'That is too large to add here (over 4 MB at once, or over 8 MB for the whole page).';
export const TOO_LONG_FOR_A_PARAGRAPH = 'That is too long for one paragraph (200,000 characters). Split it into several.';

/** From this length on, what is put in is measured. Shorter ones are far below 4 MB, and typing is not slowed down. */
const WORTH_MEASURING = 10_000;

/** Why the server would not store what this transaction puts in, as a sentence for the person. Null: it stores it. */
export function refusal(tr: Transaction, state: EditorState): string | null {
  // A page that was loaded is no edit, however large it is. What the live document says is in it already: the edits of
  // others and, while the page is live, undo. Refusing those would show something else than is stored. Over REST undo must
  // work as well, or a large text that was deleted would be gone.
  const history = undoOf(state);
  if (tr.getMeta('preventUpdate') || isChangeOrigin(tr) || (history && tr.getMeta(history))) return null;
  const start = state.doc.content.findDiffStart(tr.doc.content);
  if (start === null) return null;
  let { a: before, b: after } = state.doc.content.findDiffEnd(tr.doc.content)!;
  // The two ends cross when the same text was there already, as in "aa" typed next to "aa".
  const crossed = Math.max(0, start - Math.min(before, after));
  before += crossed;
  after += crossed;

  if (after - start >= WORTH_MEASURING) {
    const live = (ySyncPluginKey.getState(state) as { doc: Y.Doc } | undefined)?.doc;
    if (!fitsInto(Y.encodeStateAsUpdate(live ?? prosemirrorToYDoc(state.doc, 'default')), tr.doc)) return TOO_LARGE_TO_ADD;
    if (storedBytes(tr.doc) > MAX_YDOC_BYTES - ROOM_BYTES) return TOO_LARGE_TO_ADD;
  }
  // A text that is over the limit already, from an import, can still be made shorter.
  const longest = longestText(tr.doc, start, after);
  return longest > MAX_PAGE_TEXT_LENGTH && longest > longestText(state.doc, start, before) ? TOO_LONG_FOR_A_PARAGRAPH : null;
}

/** The page is stored as JSON too, under the same limit. A page of many small blocks is larger that way. */
function storedBytes(doc: PmNode): number {
  return new TextEncoder().encode(JSON.stringify(doc.toJSON(), (_key, value) => value ?? undefined)).byteLength;
}

/** The server counts a text up to the next change of style, as the editor does. */
function longestText(doc: PmNode, from: number, to: number): number {
  let longest = 0;
  doc.nodesBetween(from, to, (node) => {
    if (node.isText) longest = Math.max(longest, node.nodeSize);
  });
  return longest;
}

export const TooLarge = Extension.create({
  name: 'tooLarge',
  addProseMirrorPlugins() {
    let telling = false;
    return [
      new Plugin({
        filterTransaction: (tr, state) => {
          const sentence = refusal(tr, state);
          if (sentence && !telling) {
            telling = true;
            // Once the editor is done with the key or the paste: the message holds up everything until it is read.
            setTimeout(() => {
              telling = false;
              window.alert(sentence);
            });
          }
          return !sentence;
        },
      }),
    ];
  },
});
