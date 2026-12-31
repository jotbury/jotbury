import type { Editor } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import type { Transaction } from '@tiptap/pm/state';
import { changesOf, sameKind } from './live-trail.ts';

/**
 * Makes `page` of the text on screen, which others have worked on meanwhile. Only what differs is written, as when a change of
 * somebody else arrives on a live page: the cursor, what is selected, an open menu and the undo history stay with the rest,
 * and undo takes back only what this person did.
 */
export function showChange({ state, view }: Editor, page: PmNode): void {
  const tr = state.tr.setMeta('addToHistory', false);
  writeChange(tr, state.doc, page, 0);
  if (tr.docChanged) view.dispatch(tr);
}

/** `inside`: where the content of `was` begins. From the last change to the first, so that no place moves before it is used. */
function writeChange(tr: Transaction, was: PmNode, now: PmNode, inside: number): void {
  if (now.isTextblock) {
    const start = was.content.findDiffStart(now.content)!;
    const { a, b } = was.content.findDiffEnd(now.content)!;
    // "aa" that became "aaa": the same letters count at the beginning and at the end.
    const twice = Math.max(0, start - Math.min(a, b));
    tr.replace(inside + start, inside + a + twice, now.slice(start, b + twice));
    return;
  }
  const blocks = was.children;
  for (const { from, to, now: came } of changesOf(blocks, now.children).reverse()) {
    const start = blocks.slice(0, from).reduce((sum, block) => sum + block.nodeSize, inside);
    if (to === from + 1 && came.length === 1 && sameKind(blocks[from], came[0])) writeChange(tr, blocks[from], came[0], start + 1);
    else tr.replaceWith(start, blocks.slice(from, to).reduce((sum, block) => sum + block.nodeSize, start), came);
  }
}
