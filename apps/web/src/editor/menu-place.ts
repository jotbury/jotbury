import type { Node as PmNode } from '@tiptap/pm/model';
import { NodeSelection, Selection, TextSelection, type EditorState } from '@tiptap/pm/state';
import { cellAround, CellSelection, selectedRect } from '@tiptap/pm/tables';
import type { EditorView } from '@tiptap/pm/view';
import { absolutePositionToRelativePosition, relativePositionToAbsolutePosition, ySyncPluginKey, type ProsemirrorBinding } from 'y-prosemirror';
import type * as Y from 'yjs';
import { wordAt, type Word } from '../spell/word-at.ts';

// What the right-click menu acts on: what was clicked, and still that when others have changed the page before an item is
// chosen. Whoever has only the cursor to go by deletes the row that the cursor was in, or the one that has moved up in the
// place of a deleted one.

/** A menu opened with the mouse or a finger. With the menu key or Shift+F10 it opens on what the cursor is in. */
export const isPointed = ({ button, ctrlKey, pointerType }: { button: number; ctrlKey: boolean; pointerType?: string }): boolean =>
  button === 2 || (button === 0 && ctrlKey) || pointerType === 'touch';

type Click = { clientX: number; clientY: number; target: Element };

/**
 * Selects what was clicked, as a click with the left button does, unless it is part of what was selected `before`: that
 * stays selected. A click beside the page's text counts for the text next to it, and one on the handle beside a block for that
 * block. Any other tool floats over the text and is no part of it: the toolbar over marked text leaves that text marked.
 */
export function selectClicked(view: EditorView, click: Click, before: Selection): void {
  const isBeside = click.target.contains(view.dom) || click.target.closest('.edit2-drag-handle-wrap') !== null;
  if (!isBeside && !view.dom.contains(click.target)) return;
  const selection = isIn(view, click, before) ? before : at(view, click);
  if (selection) view.dispatch(view.state.tr.setSelection(selection));
}

function isIn(view: EditorView, { clientX, clientY, target }: Click, selection: Selection): boolean {
  if (selection instanceof CellSelection) {
    const cell = target.closest('td, th');
    const pos = cell ? view.posAtDOM(cell, 0) : -1;
    return selection.ranges.some(({ $from, $to }) => $from.pos <= pos && pos <= $to.pos);
  }
  const pos = view.posAtCoords({ left: clientX, top: clientY })?.pos ?? -1;
  if (selection.from < pos && pos < selection.to) return true;
  // On the outer half of the first or last letter the nearest place for a cursor is at the edge of what is marked.
  const marked = document.createRange();
  const [from, to] = [view.domAtPos(selection.from), view.domAtPos(selection.to)];
  marked.setStart(from.node, from.offset);
  marked.setEnd(to.node, to.offset);
  return [...marked.getClientRects()].some((box) => box.left <= clientX && clientX <= box.right && box.top <= clientY && clientY <= box.bottom);
}

function at(view: EditorView, { clientX, clientY }: Click): Selection | null {
  const page = view.dom.getBoundingClientRect();
  const within = (value: number, from: number, to: number) => Math.max(from + 1, Math.min(value, to - 1));
  const found = view.posAtCoords({ left: within(clientX, page.left, page.right), top: within(clientY, page.top, page.bottom) });
  if (!found) return null;
  const { doc } = view.state;
  const block = found.inside < 0 ? null : doc.nodeAt(found.inside);
  if (block?.isAtom && NodeSelection.isSelectable(block)) return NodeSelection.create(doc, found.inside);
  // Between two blocks: into a line that follows, and not into the table or onto the divider above it, where "Delete table" or
  // "Paste" would take that away. Below the last line of a cell: back into that line, not on into the next cell.
  const $pos = doc.resolve(found.pos);
  const { nodeBefore, nodeAfter } = $pos;
  return Selection.near($pos, !nodeBefore || nodeBefore.isAtom || nodeAfter?.isTextblock ? 1 : -1);
}

/** What is to be selected on the page as it is now, or null when it is gone. */
type Here = (now: EditorState) => Selection | null;

export interface MenuPlace {
  selection: Here;
  /** The cursor in the clicked row, in the clicked column and in the clicked table. Null outside a table. */
  table: { row: Here; column: Here; whole: Here } | null;
  /** Where the word begins now. */
  word: (word: Word) => (now: EditorState) => number | null;
}

/** Remembers what is selected in the page, to find it again after others have changed the page. */
export function menuPlace(state: EditorState, inTable: boolean): MenuPlace {
  const find = finder(state);
  const selection = selectionIn(state, find);
  return {
    selection,
    table: inTable ? tableIn(state, find, selection) : null,
    word: ({ word, from, to }) => {
      const [first, last] = [find.text(from), find.text(to - 1)];
      return ({ doc }) => {
        const pos = first(doc);
        if (pos === null || last(doc) !== pos + word.length - 1) return null;
        return wordAt(doc, pos + 1)?.word === word ? pos : null;
      };
    },
  };
}

/** Where a block or a place in a text is now, or null when it is gone. */
type Place = (now: PmNode) => number | null;
interface Finder {
  block(pos: number): Place;
  text(pos: number): Place;
}

function finder(state: EditorState): Finder {
  const { doc } = state;
  const live = (ySyncPluginKey.getState(state) as { binding: ProsemirrorBinding } | undefined)?.binding;
  const block = (pos: number): Place => (live ? partOf(live.type, doc, pos) : sameAs(doc, pos));
  const text = (pos: number): Place => {
    const start = doc.resolve(pos).before();
    const line = block(start);
    const place = live && absolutePositionToRelativePosition(pos, live.type, live.mapping);
    return (now) => {
      const found = line(now);
      if (found === null) return null;
      if (!live) return found + pos - start;
      // It is null when none of the line's text is left, say with a mention in its place: then the line's start.
      return Math.max(found + 1, relativePositionToAbsolutePosition(live.doc, live.type, place, live.mapping) ?? 0);
    };
  };
  return { block, text };
}

/** In live editing: the part of the live document that the editor shows as the block at `pos`. It stays the same part, whatever
 *  is changed in it or around it, until somebody deletes it. */
function partOf(page: Y.XmlFragment, doc: PmNode, pos: number): Place {
  const $pos = doc.resolve(pos);
  let part = page;
  for (let depth = 0; depth <= $pos.depth; depth++) part = part.get($pos.index(depth)) as Y.XmlElement;
  return (now) => {
    const path: number[] = [];
    for (let inside = part; inside !== page; inside = inside.parent as Y.XmlFragment) {
      const index = (inside.parent as Y.XmlFragment).toArray().indexOf(inside as Y.XmlElement);
      if (index < 0) return null;
      path.unshift(index);
    }
    return path.reduce((start, index) => now.resolve(start).posAtIndex(index) + 1, 0) - 1;
  };
}

/** Without live editing the page is loaded again as somebody else has saved it. Only what stands before or behind everything
 *  that is different then is known to be the same block. */
function sameAs(doc: PmNode, from: number): Place {
  const to = from + doc.nodeAt(from)!.nodeSize;
  return (now) => {
    const start = doc.content.findDiffStart(now.content);
    if (start === null || to <= start) return from;
    const end = doc.content.findDiffEnd(now.content)!;
    return from >= end.a ? from + end.b - end.a : null;
  };
}

function selectionIn({ selection }: EditorState, { block, text }: Finder): Here {
  if (selection instanceof CellSelection) {
    const cells: Place[] = [];
    selection.forEachCell((_cell, pos) => cells.push(block(pos)));
    const [anchor, head] = [block(selection.$anchorCell.pos), block(selection.$headCell.pos)];
    // All of the marked cells, or nothing: what somebody else has put between them is not marked.
    return ({ doc }) => {
      const now = cells.map((cell) => cell(doc));
      if (now.includes(null)) return null;
      const marked = CellSelection.create(doc, anchor(doc)!, head(doc)!);
      let isSame = true;
      marked.forEachCell((_cell, pos) => (isSame &&= now.includes(pos)));
      return isSame ? marked : null;
    };
  }
  if (selection instanceof NodeSelection) {
    const { node, from } = selection;
    const place = node.isInline ? text(from) : block(from);
    return ({ doc }) => {
      const pos = place(doc);
      return pos !== null && doc.nodeAt(pos)?.eq(node) ? NodeSelection.create(doc, pos) : null;
    };
  }
  if (selection instanceof TextSelection) {
    const [anchor, head] = [text(selection.anchor), text(selection.head)];
    return ({ doc }) => {
      const [from, to] = [anchor(doc), head(doc)];
      return from === null || to === null ? null : TextSelection.create(doc, from, to);
    };
  }
  return (now) => now.selection; // The whole page, or the cursor between two blocks.
}

function tableIn(state: EditorState, { block }: Finder, selection: Here): MenuPlace['table'] {
  const { map, table, tableStart, left, right, top, bottom } = selectedRect(state);
  const cell = map.map[top * map.width + left];
  const isOne = map.cellsInRect({ left, right, top, bottom }).length === 1;
  /** The cursor in the clicked cell, or when that is gone in another one that is as high (or as wide) and still is. */
  const inOneOf = (cells: number[], size: 'rowspan' | 'colspan' | null): Here => {
    const places = cells.map((pos) => ({ place: block(tableStart + pos), was: size && table.nodeAt(pos)!.attrs[size] }));
    return (now) => {
      const cursor = selection(now);
      for (const { place, was } of places) {
        const pos = place(now.doc);
        if (pos === null || (size && now.doc.nodeAt(pos)!.attrs[size] !== was)) continue;
        const found = [cursor, Selection.near(now.doc.resolve(pos + 1))].find((there) => there && cellAround(there.$head)?.pos === pos);
        if (found) return found;
      }
      return null;
    };
  };
  const inRow = map.cellsInRect({ left: 0, right: map.width, top, bottom });
  const inColumn = map.cellsInRect({ left, right, top: 0, bottom: map.height });
  const row = inRow.filter((pos) => map.findCell(pos).top === top && map.findCell(pos).bottom === bottom);
  const column = inColumn.filter((pos) => map.findCell(pos).left === left && map.findCell(pos).right === right);
  return {
    row: isOne ? inOneOf([cell, ...row], 'rowspan') : selection,
    column: isOne ? inOneOf([cell, ...column], 'colspan') : selection,
    whole: inOneOf([cell, ...inRow, ...inColumn], null),
  };
}

/** The marked text. Of marked cells one line for each row, with tabs between the cells, as a spreadsheet takes it. */
export function selectedText({ doc, selection }: EditorState): string {
  if (!(selection instanceof CellSelection)) return doc.textBetween(selection.from, selection.to, '\n');
  const rows: string[] = [];
  selection.content().content.descendants((node) => {
    if (node.type.spec.tableRole !== 'row') return true;
    rows.push(node.children.map((cell) => cell.textBetween(0, cell.content.size, ' ')).join('\t'));
    return false;
  });
  return rows.join('\n');
}
