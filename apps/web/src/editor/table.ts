import { isChangeOrigin } from '@tiptap/extension-collaboration';
import { Table as TableExtension } from '@tiptap/extension-table';
import type { Node as PmNode } from '@tiptap/pm/model';
import { Plugin, type EditorState, type Transaction } from '@tiptap/pm/state';
import { fixTables, tableEditing, TableMap } from '@tiptap/pm/tables';
import { Mapping } from '@tiptap/pm/transform';

// Every row of a table has to be equally wide, or the table commands go wrong. When one person adds a column while another
// adds a row, the new row comes out one cell short: neither could know of the other. The table plugin then puts empty cells
// into it, in every open tab by itself. Yjs keeps the cells of all of them, so the row becomes too long, the other rows are
// repaired in the same way, and with three people typing on a page a table grew by hundreds of columns a second (found
// 2026-12-22; a table that was stored uneven was enough).
// So here a short row gets no cell: its last cell is made wider. Setting the same width twice sets it once, however many
// tabs do it, and no cell is added or taken away that somebody else could be typing in. For the same reason the number of
// rows stays as it is: with another number y-prosemirror can take one row for another and write it anew.

/** The widest and highest cell the server stores (apps/api/src/blocks). No cell is made larger here: storable.ts would cut it
 *  down again, and the two would go on for ever. */
const MOST = 20;

interface Span {
  colspan: number;
  rowspan: number;
}
interface Cell extends Span {
  row: number;
  col: number;
}

/** One column more for a cell. */
function reach(taken: boolean[][], cell: Cell): void {
  for (let row = cell.row; row < cell.row + cell.rowspan; row += 1) taken[row][cell.col + cell.colspan] = true;
  cell.colspan += 1;
}

/** Where the cells come to lie: each in the first place of its row that no cell from a row above reaches into. */
function layOut(rows: Span[][]): { taken: boolean[][]; cells: Cell[][] } {
  const taken = rows.map((): boolean[] => []);
  const cells = rows.map((spans, row) => {
    let col = 0;
    return spans.map(({ colspan, rowspan }) => {
      while (taken[row][col]) col += 1;
      const cell = { row, col, colspan: 0, rowspan: Math.min(rowspan, rows.length - row) };
      while (cell.colspan < colspan && !taken[row][col]) {
        reach(taken, cell);
        col += 1;
      }
      return cell;
    });
  });
  return { taken, cells };
}

/** Each cell in its own row only. */
const flat = (rows: Span[][]): Span[][] => rows.map((row) => row.map(({ colspan }) => ({ colspan, rowspan: 1 })));

/** Nobody can see or reach a row without a cell: the cells above reach into it. */
function coverEmptyRows(rows: Span[][]): Span[][] {
  const covered = rows.map((row) => row.map((span) => ({ ...span })));
  covered.forEach((row, r) => {
    if (row.length > 0) return;
    covered.slice(0, r).forEach((above, a) => above.forEach((span) => (span.rowspan += a + span.rowspan === r ? 1 : 0)));
  });
  return covered;
}

/**
 * When a single row is longer than all others, its wide cells give way, not all the other rows. That comes of two people
 * who change the width of one cell at the same moment: one of the two widths stays.
 */
function giveWay(rows: Cell[][]): Cell[][] {
  const lengths = rows.map((row) => row.reduce((sum, { colspan }) => sum + colspan, 0));
  const longest = Math.max(...lengths);
  const others = lengths.filter((length) => length < longest);
  if (others.length < rows.length - 1 || rows.flat().some(({ rowspan }) => rowspan > 1)) return rows;
  const row = rows[lengths.indexOf(longest)];
  let over = longest - Math.max(...others);
  for (const cell of [...row].reverse()) {
    const less = Math.min(over, cell.colspan - 1);
    cell.colspan -= less;
    over -= less;
  }
  return rows;
}

/** Takes out the columns in which no cell begins: they are only width, of the cells that lie across them. */
function withoutSpareColumns(rows: Cell[][]): { width: number; spans: Span[][] } {
  const begins: number[] = [];
  for (const { col } of rows.flat()) begins[col] = 1;
  const before = [0];
  const upTo = (col: number) => {
    while (before.length <= col) before.push(before.at(-1)! + (begins[before.length - 1] ?? 0));
    return before[col];
  };
  const spans = rows.map((row) => row.map(({ col, colspan, rowspan }) => ({ colspan: upTo(col + colspan) - upTo(col), rowspan })));
  return { width: before.at(-1)!, spans };
}

/** The same cells with rows of one width. A row comes out with more cells only when it has too few to fill it. */
function evenRows(rows: Span[][]): Span[][] {
  const covered = coverEmptyRows(rows);
  if (covered.flat().some(({ rowspan }) => rowspan > MOST)) return evenRows(flat(rows));
  const { width, spans } = withoutSpareColumns(layOut(giveWay(layOut(covered).cells)).cells);
  const { taken, cells } = layOut(spans);
  for (const last of cells.flatMap((row) => row.slice(-1))) {
    const free = (col: number) => col < width && taken.slice(last.row, last.row + last.rowspan).every((row) => !row[col]);
    while (last.colspan < MOST && free(last.col + last.colspan)) reach(taken, last);
  }
  const missing = taken.map((row) => width - row.filter(Boolean).length);
  if (missing.every((columns) => columns === 0)) return cells;
  // A cell that reaches into the rows below stands beside a short one: all of them stay in their own row then.
  if (rows.flat().some(({ rowspan }) => rowspan > 1)) return evenRows(flat(rows));
  // More columns than the last cell can take: the cells before it take the rest, and new cells what is left then.
  return cells.map((row, r) => {
    for (const cell of [...row].reverse()) {
      const more = Math.min(missing[r], MOST - cell.colspan);
      cell.colspan += more;
      missing[r] -= more;
    }
    const added: Span[] = [];
    for (; row.length > 0 && missing[r] > 0; missing[r] -= MOST) added.push({ colspan: Math.min(missing[r], MOST), rowspan: row[0].rowspan });
    return [...row, ...added];
  });
}

/** Makes the rows of the table at `pos` equally wide. The result depends on nothing but the table: every tab makes the same. */
function even(tr: Transaction, table: PmNode, pos: number): void {
  const before = tr.steps.length;
  const at = (inside: number) => tr.mapping.slice(before).map(pos + 1 + inside);
  const rows: Array<{ row: PmNode; offset: number }> = [];
  table.forEach((row, offset) => {
    // An empty row that no cell can reach into goes: at the top, or too far below. Filling it would add up.
    if ([...rows.slice(1 - MOST), { row }].some((near) => near.row.childCount > 0)) rows.push({ row, offset });
    else tr.delete(at(offset), at(offset + row.nodeSize));
  });
  if (rows.length === 0) {
    tr.delete(pos, pos + tr.doc.nodeAt(pos)!.nodeSize);
    return;
  }
  const wanted = evenRows(rows.map(({ row }) => row.children.map(({ attrs: { colspan, rowspan } }) => ({ colspan, rowspan }))));
  rows.forEach(({ row, offset }, r) => {
    row.forEach((cell, inside, i) => {
      const { colspan, rowspan } = wanted[r][i];
      const place = at(offset + 1 + inside);
      if (cell.attrs.rowspan !== rowspan) tr.setNodeAttribute(place, 'rowspan', rowspan);
      if (cell.attrs.colspan === colspan) return;
      tr.setNodeAttribute(place, 'colspan', colspan);
      // The widths of single columns, from a pasted table: as many as the cell had columns.
      if (cell.attrs.colwidth) tr.setNodeAttribute(place, 'colwidth', null);
    });
    const added = wanted[r].slice(row.childCount).map(({ colspan, rowspan }) => row.lastChild!.type.createAndFill({ colspan, rowspan })!);
    if (added.length > 0) tr.insert(at(offset + row.nodeSize - 1), added);
  });
}

/** Columns of differing widths do no harm: only the first row's widths are shown, and nobody can set them here. */
const isUneven = (table: PmNode): boolean => TableMap.get(table).problems?.some(({ type }) => type !== 'colwidth mismatch') ?? false;

/** Whether there is a column in which no cell begins. */
function hasSpareColumn(table: PmNode): boolean {
  const { map, width } = TableMap.get(table);
  return new Set(map.flatMap((cell, i) => (map[i - 1] !== cell ? [i % width] : []))).size < width;
}

/** Repairs the tables that a change made uneven. */
export function evenTables(transactions: readonly Transaction[], before: EditorState, state: EditorState): Transaction | null | undefined {
  const start = before.doc.content.findDiffStart(state.doc.content);
  if (start === null) return null;
  const end = before.doc.content.findDiffEnd(state.doc.content)!.b;
  // Not what arrived from others, and not a page that was loaded.
  const own = transactions.every((tr) => !isChangeOrigin(tr) && !tr.getMeta('preventUpdate'));
  const back = new Mapping(transactions.flatMap((tr) => tr.mapping.maps)).invert();
  const found: Array<{ pos: number; pasted: boolean }> = [];
  // A table that has become uneven differs from what was there at its start and at its end: both places are inside it, also
  // when they cross, as they do where one of two equal cells went.
  state.doc.nodesBetween(start, end, (table, pos) => {
    if (table.type.spec.tableRole !== 'table') return;
    const was = own ? before.doc.resolve(back.map(pos + 1)).parent : null;
    const known = was?.type === table.type;
    // A column that was there only for a longer row goes with that row: the cells made wider for it are as before.
    if (isUneven(table) || (known && hasSpareColumn(table) && !hasSpareColumn(was))) found.push({ pos, pasted: own && !known });
  });
  if (found.length === 0) return null;
  // A table with rows of different length that this person just pasted: nobody else has it yet, so empty cells cannot add up.
  // They are put in once, which does not suffice where cells lie across each other.
  const pasted = found.every((one) => one.pasted);
  const tr = (pasted && fixTables(state, before)) || state.tr;
  for (const { pos } of found) {
    const now = tr.mapping.map(pos);
    const table = tr.doc.nodeAt(now);
    if (!pasted || (table?.type.spec.tableRole === 'table' && isUneven(table))) even(tr, table!, now);
  }
  return tr;
}

/** The table plugin with its own repair taken out: it looks at what changed from the first state to the second, here nothing. */
export function tablePlugins(): Plugin[] {
  const { spec } = tableEditing();
  return [
    new Plugin({ appendTransaction: evenTables }),
    new Plugin({
      ...spec,
      appendTransaction(transactions, _before, state) {
        return spec.appendTransaction!.call(this, transactions, state, state);
      },
    }),
  ];
}

/** Tables as they are shown and edited everywhere in the app. */
export const Table = TableExtension.extend({ addProseMirrorPlugins: tablePlugins });
