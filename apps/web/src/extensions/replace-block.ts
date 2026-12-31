import type { Fragment, Node as PmNode } from '@tiptap/pm/model';
import { Selection, TextSelection, type Transaction } from '@tiptap/pm/state';

// Steps of the block commands (to-do list, toggle, columns). They work on the transaction only, so they can be
// tested without a browser. All of them count positions from the transaction's own document: a slash-menu command runs in
// the same transaction that has just deleted the "/query".

/** Makes a block from the text of the line it is to replace. */
type BuildBlock = (text: Fragment) => PmNode;

/**
 * Puts the block that `build` makes from the text of the line holding the cursor in the place of that line. The cursor
 * stays at the same place in the text, now inside the new block. With `keepLine`, for a block that does not take the text
 * over, a line that has text stays, below the new block. Where the block may not stand (the first line of a list item) the
 * line is lifted out first with `clearNodes`, as the heading command does; false where it cannot be placed even then (a
 * to-do's text, a toggle's title).
 */
export function placeBlock(tr: Transaction, clearNodes: () => unknown, build: BuildBlock, keepLine = false): boolean {
  if (place(tr, build, keepLine)) return true;
  clearNodes();
  return place(tr, build, keepLine);
}

function place(tr: Transaction, build: BuildBlock, keepLine: boolean): boolean {
  const { $from } = tr.selection;
  const line = $from.parent;
  if (!line.isTextblock) return false;
  const keep = keepLine && line.content.size > 0;
  const block = build(line.content);
  const index = $from.index(-1);
  if (!$from.node(-1).canReplaceWith(index, keep ? index : index + 1, block.type)) return false;
  const start = $from.before();
  tr.replaceWith(start, keep ? start : $from.after(), block);
  const firstText = Selection.near(tr.doc.resolve(start + 1));
  tr.setSelection(TextSelection.create(tr.doc, firstText.from + (keep ? 0 : $from.parentOffset))).scrollIntoView();
  return true;
}

/** Enter on an empty to-do: the to-do becomes an empty line, and the list ends (or is split) there. */
export function leaveTaskList(tr: Transaction): boolean {
  const { $from } = tr.selection;
  if ($from.parent.type.name !== 'taskItem' || $from.parent.content.size > 0) return false;
  const list = $from.node(-1);
  const listStart = $from.before(-1);
  const before = list.cut(0, $from.before() - listStart - 1);
  const after = list.cut($from.after() - listStart - 1);
  const line = list.type.schema.nodes.paragraph.create();
  tr.replaceWith(listStart, $from.after(-1), [before, line, after].filter((node) => node === line || node.childCount > 0));
  const lineStart = listStart + (before.childCount > 0 ? before.nodeSize : 0);
  tr.setSelection(TextSelection.create(tr.doc, lineStart + 1)).scrollIntoView();
  return true;
}

/**
 * Enter in a toggle's title: the toggle opens and the text after the cursor becomes the first line inside it, with the
 * cursor there. An empty first line that is already there is used instead of adding another one.
 */
export function enterToggle(tr: Transaction): boolean {
  const { $from } = tr.selection;
  if ($from.parent.type.name !== 'toggleSummary') return false;
  const rest = $from.parent.content.cut($from.parentOffset);
  const togglePos = $from.before(-1);
  const titleEnd = $from.end();
  const firstLine = $from.node(-1).child(1).child(0);
  // Positions behind the title first, so that the ones before it still hold.
  if (rest.size > 0 || firstLine.type.name !== 'paragraph' || firstLine.content.size > 0) {
    tr.insert(titleEnd + 2, $from.doc.type.schema.nodes.paragraph.create(null, rest));
  }
  tr.delete($from.pos, titleEnd);
  tr.setNodeAttribute(togglePos, 'open', true);
  tr.setSelection(TextSelection.create(tr.doc, $from.pos + 3)).scrollIntoView();
  return true;
}

/** Opens or closes the toggle at `pos`. A cursor in the part that is being hidden moves to the end of the title. */
export function setToggleOpen(tr: Transaction, pos: number, open: boolean): void {
  tr.setNodeAttribute(pos, 'open', open);
  const toggle = tr.doc.nodeAt(pos)!;
  const titleEnd = pos + toggle.child(0).nodeSize;
  if (!open && tr.selection.to > titleEnd && tr.selection.from < pos + toggle.nodeSize) {
    tr.setSelection(TextSelection.create(tr.doc, titleEnd));
  }
}
