import type { Command, Content, JSONContent } from '@tiptap/core';
import { NodeSelection, Selection, TextSelection, type Transaction } from '@tiptap/pm/state';

// A block that has no text of its own (a divider, a picture, a file, an equation, a database, a link to a page …) stays
// selected when the editor puts it in, and the next letter typed replaces what is selected: the new block, or with the
// editor's own divider command the whole list or table below it.

/**
 * Puts the cursor behind such a block that was just put in: in front of the text that was behind the cursor on its line
 * (`rest`), or else on an empty line of its own, which is added unless one is there already.
 */
export function cursorBehind(tr: Transaction, rest: boolean): true {
  if (!(tr.selection instanceof NodeSelection)) return true;
  const $end = tr.selection.$to;
  if (rest) {
    tr.setSelection(Selection.findFrom($end, 1, true)!);
  } else {
    const { paragraph } = tr.doc.type.schema.nodes;
    const next = $end.nodeAfter;
    if (next?.type !== paragraph || next.content.size > 0) tr.insert($end.pos, paragraph.create());
    tr.setSelection(TextSelection.create(tr.doc, $end.pos + 1));
  }
  tr.scrollIntoView();
  return true;
}

/** Such a block is selected. A right-click selects it, and that alone does not mean that it may give way to something else. */
export const isBlockWithoutText = (selection: Selection): boolean =>
  selection instanceof NodeSelection && selection.node.isAtom && selection.node.isBlock;

/**
 * For what the right-click menu puts in. A block without text, or a formula in a line, stays, and the cursor goes behind it.
 * Text and cells that are marked give way, as they do to what is typed.
 */
export const behindClicked: Command = ({ tr }) => {
  const { selection } = tr;
  if (isBlockWithoutText(selection)) return cursorBehind(tr, false);
  if (selection instanceof NodeSelection && selection.node.isInline) tr.setSelection(TextSelection.create(tr.doc, selection.to));
  return true;
};

const textBehind = ({ $to }: Selection) => $to.parent.isTextblock && $to.parentOffset < $to.parent.content.size;

/** Puts `block` in at the cursor; an empty line gives way to it. The cursor ends behind it, on a line to type on. */
export const insertBlock =
  (block: JSONContent): Command =>
  ({ tr, commands }) => {
    const { from, to, $from } = tr.selection;
    const rest = textBehind(tr.selection);
    // In front of the text of a line: above that line. Put in at the cursor it would leave an empty line above itself.
    const at = rest && from === to && $from.parentOffset === 0 ? $from.before() : { from, to };
    return commands.insertContentAt(at, block) && cursorBehind(tr, rest);
  };

/**
 * Puts `block` in for what was typed to get it: "/link", say. Only that goes; text that stands on the line stays, below the
 * block, and an empty line becomes the block. When `typed` is not in front of the cursor any more, `block` goes in there.
 */
export const insertFor =
  (typed: string, block: JSONContent): Command =>
  (props) => {
    const { tr, commands } = props;
    const { $from } = tr.selection;
    const start = $from.parentOffset - typed.length;
    if (!typed || start < 0 || $from.parent.textBetween(start, $from.parentOffset) !== typed) return insertBlock(block)(props);
    const line = $from.before();
    const hasText = $from.parent.content.size > typed.length;
    tr.delete($from.pos - typed.length, $from.pos);
    return commands.insertContentAt(hasText ? line : { from: line, to: line + 2 }, block) && cursorBehind(tr, hasText);
  };

/** Puts in what was pasted, HTML or nodes. When it ends with such a block, the cursor ends behind it as well. */
export const insertPasted =
  (content: Content): Command =>
  ({ tr, commands }) => {
    const rest = textBehind(tr.selection);
    return commands.insertContent(content) && cursorBehind(tr, rest);
  };
