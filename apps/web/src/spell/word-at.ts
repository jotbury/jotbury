import type { Node as PmNode } from '@tiptap/pm/model';

export type Word = { word: string; from: number; to: number };

const WORD_CHAR = /[A-Za-z'’]/;

/** The word at `pos` that can be looked up in the dictionary: none in code. */
export function wordAt(doc: PmNode, pos: number): Word | null {
  const $pos = doc.resolve(pos);

  for (let d = $pos.depth; d >= 0; d--) {
    if ($pos.node(d).type.name === 'codeBlock') return null;
  }
  if ($pos.marks().some((m) => m.type.name === 'code')) return null;

  const parent = $pos.parent;
  if (!parent.isTextblock) return null;
  const parentStart = $pos.start();
  const targetOffset = $pos.parentOffset;

  let text = '';
  let nodeStart = 0;
  let offsetInNode = 0;
  let found = false;
  let isCode = false;

  parent.forEach((child, childOffset) => {
    if (found || !child.isText) return;
    const len = child.nodeSize;
    if (targetOffset >= childOffset && targetOffset <= childOffset + len) {
      found = true;
      text = child.text!;
      nodeStart = parentStart + childOffset;
      offsetInNode = targetOffset - childOffset;
      isCode = child.marks.some((m) => m.type.name === 'code');
    }
  });

  if (!found || isCode) return null;

  let idx = offsetInNode;
  if (idx >= text.length || !WORD_CHAR.test(text[idx])) {
    if (idx > 0 && WORD_CHAR.test(text[idx - 1])) {
      idx -= 1;
    } else {
      return null;
    }
  }

  let start = idx;
  while (start > 0 && WORD_CHAR.test(text[start - 1])) start--;
  let end = idx + 1;
  while (end < text.length && WORD_CHAR.test(text[end])) end++;

  while (start < end && (text[start] === "'" || text[start] === '’')) start++;
  while (end > start && (text[end - 1] === "'" || text[end - 1] === '’')) end--;

  const word = text.slice(start, end);
  const letterCount = (word.match(/[A-Za-z]/g) ?? []).length;
  if (letterCount < 2 || /\d/.test(word)) return null;

  return { word, from: nodeStart + start, to: nodeStart + end };
}
