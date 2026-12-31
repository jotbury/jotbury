import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getSchema } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import TableCell from '@tiptap/extension-table-cell';
import TableHeader from '@tiptap/extension-table-header';
import TableRow from '@tiptap/extension-table-row';
import type { Node as PmNode } from '@tiptap/pm/model';
import { EditorState, NodeSelection, Plugin, TextSelection, type Command, type Transaction } from '@tiptap/pm/state';
import {
  addColumnAfter, addColumnBefore, addRowAfter, addRowBefore, CellSelection, deleteCellSelection, deleteColumn, deleteRow, goToNextCell,
  mergeCells, tableEditing, TableMap,
} from '@tiptap/pm/tables';
import { prosemirrorToYDoc, undo, ySyncPlugin, ySyncPluginKey, yUndoPlugin } from 'y-prosemirror';
import * as Y from 'yjs';
import { Storable } from '../src/editor/storable.ts';
import { Table, tablePlugins } from '../src/editor/table.ts';

const schema = getSchema([StarterKit.configure({ history: false }), Table, TableRow, TableHeader, TableCell]);
const storable = (Storable.config.addProseMirrorPlugins as unknown as () => Plugin[]).call({ storage: { linksRefused: false } });

// A table is written as its rows, a cell as its text; "2:text" is two columns wide, "2x3:text" also three rows high, and
// "#text" a header cell.
const paragraph = (text: string) => ({ type: 'paragraph', content: text ? [{ type: 'text', text }] : [] });
function cellOf(written: string) {
  const [, colspan = '1', rowspan = '1', header, text] = /^(?:(\d+)(?:x(\d+))?:)?(#?)(.*)$/.exec(written)!;
  return { type: header ? 'tableHeader' : 'tableCell', attrs: { colspan: +colspan, rowspan: +rowspan }, content: [paragraph(text)] };
}
const table = (...rows: string[][]) => ({ type: 'table', content: rows.map((cells) => ({ type: 'tableRow', content: cells.map(cellOf) })) });
const page = (...content: unknown[]) => schema.nodeFromJSON({ type: 'doc', content });
const around = (...rows: string[][]) => page(paragraph('above'), table(...rows), paragraph('below'));

function written(node: PmNode): string[][] {
  return node.children.map((row) =>
    row.children.map((cell) => {
      const { colspan, rowspan } = cell.attrs;
      const size = rowspan > 1 ? `${colspan}x${rowspan}:` : colspan > 1 ? `${colspan}:` : '';
      return `${size}${cell.type.name === 'tableHeader' ? '#' : ''}${cell.textContent}`;
    }),
  );
}
const tableOf = (doc: PmNode) => doc.children.find((node) => node.type.name === 'table')!;
const isEven = (node: PmNode) => !TableMap.get(node).problems;

const open = (doc: PmNode) => EditorState.create({ doc, plugins: [...storable, ...tablePlugins()] });
const all = (state: EditorState, doc: PmNode) => state.tr.replaceWith(0, state.doc.content.size, doc.content);
/** The page as this tab shows it when `doc` is what others have made of it. */
const arrived = (doc: PmNode, start = open(page(paragraph('')))) => {
  return start.apply(all(start, doc).setMeta(ySyncPluginKey, { isChangeOrigin: true }));
};

const SHAPES: Array<[string, string[][], string[][]]> = [
  ['a new row, and a column that its author did not know of', [['a', 'b', 'c'], ['', ''], ['d', 'e', 'f']], [['a', 'b', 'c'], ['', '2:'], ['d', 'e', 'f']]],
  ['a deleted column, and a new row that still has it', [['a', 'b'], ['', '', ''], ['d', 'e']], [['a', '2:b'], ['', '', ''], ['d', '2:e']]],
  ['two rows of different length', [['a'], ['b', 'c', 'd'], ['e', 'f']], [['3:a'], ['b', 'c', 'd'], ['e', '2:f']]],
  ['a header row', [['#a', '#b'], ['c', 'd', 'e']], [['#a', '2:#b'], ['c', 'd', 'e']]],
  ['a merged cell at the end of the row, over all columns there were', [['3:a'], ['b', 'c', 'd'], ['', '', '', '']], [['4:a'], ['b', 'c', '2:d'], ['', '', '', '']]],
  ['a cell over two rows at the end of both', [['a', '1x2:b'], ['c'], ['', '', '']], [['a', '2x2:b'], ['c'], ['', '', '']]],
  ['a cell over two rows in the middle', [['a', '2x2:b', 'c'], ['d', 'e'], ['', '', '', '', '']], [['a', '2x2:b', '2:c'], ['d', '2:e'], ['', '', '', '', '']]],
  ['a cell over two rows beside a row that is too long for it', [['a', '1x2:b'], ['c', 'd']], [['a', 'b'], ['c', 'd']]],
  ['a cell higher than the table', [['1x5:a', 'b'], ['c']], [['1x2:a', 'b'], ['c']]],
  ['a cell wider than the place left by a higher one', [['a', '1x2:b', 'c'], ['3:d']], [['a', 'b', 'c'], ['3:d']]],
  ['a column in which no cell begins', [['a', '3:b', 'c'], ['d', '3:e', 'f'], ['g', '3:h']], [['a', 'b', 'c'], ['d', 'e', 'f'], ['g', '2:h']]],
  ['one row made longer than all others by a wide cell', [['a', 'b', 'c'], ['d', 'e', 'f'], ['g', '3:h', 'i']], [['a', 'b', 'c'], ['d', 'e', 'f'], ['g', 'h', 'i']]],
  ['the same, with a second wide cell that has to give way', [['a', 'b', 'c'], ['3:g', '2:h', 'i']], [['a', 'b', 'c'], ['g', 'h', 'i']]],
  ['the same, the last of the wide cells first', [['a', 'b', 'c', 'd'], ['2:g', '2:h', 'i']], [['a', 'b', 'c', 'd'], ['2:g', 'h', 'i']]],
  ['not so where a higher cell makes up for the length', [['1x2:a', '2:b', 'c'], ['d', 'e', 'f'], ['g', 'h', 'i']], [['1x2:a', '2:b', 'c'], ['d', 'e', 'f'], ['g', 'h', '2:i']]],
  ['the same, but with more cells than the others have columns', [['a', 'b'], ['g', '3:h', 'i']], [['a', '2:b'], ['g', 'h', 'i']]],
  ['a row without a cell', [['a', 'b'], [], ['c', 'd', 'e']], [['1x2:a', '2x2:b'], [], ['c', 'd', 'e']]],
  ['two rows without a cell, below a row that is short', [['a', 'b', 'c'], ['d'], [], []], [['a', 'b', 'c'], ['3x3:d'], [], []]],
  ['rows without a cell at the top', [[], [], ['a', 'b']], [['a', 'b']]],
  ['more columns missing than one cell can take', [['a', 'b', 'c'], Array.from({ length: 30 }, () => '')], [['a', '9:b', '20:c'], Array.from({ length: 30 }, () => '')]],
];
for (const [name, before, after] of SHAPES) {
  test(`arrives from others: ${name}`, () => {
    const shown = arrived(around(...before));
    assert.deepEqual(written(tableOf(shown.doc)), after);
    assert.ok(isEven(tableOf(shown.doc)));
    assert.equal(shown.doc.childCount, 3);
  });
}

test('a row with too few cells to fill it gets as many as it needs, no wider than the server stores', () => {
  const long = Array.from({ length: 47 }, () => '');
  assert.deepEqual(written(tableOf(arrived(around(['#a'], long)).doc)), [['20:#a', '20:#', '7:#'], long]);
  assert.deepEqual(written(tableOf(arrived(around(['a'], [], long)).doc)), [['20x2:a', '20x2:', '7x2:'], [], long]);
  // Not only because storable.ts cuts them down.
  const alone = EditorState.create({ doc: page(paragraph('')), plugins: tablePlugins() });
  assert.deepEqual(written(tableOf(arrived(around(['a'], long), alone).doc)), [['20:a', '20:', '7:'], long]);
});

test('rows without a cell below each other: as many as a cell of the size the server stores can cover, and the rest go', () => {
  const none = (count: number): string[][] => Array.from({ length: count }, () => []);
  assert.deepEqual(written(tableOf(arrived(around(['a', 'b'], ...none(19), ['c'])).doc)), [['1x20:a', '1x20:b'], ...none(19), ['2:c']]);
  assert.deepEqual(written(tableOf(arrived(around(['a', 'b'], ...none(25), ['c'])).doc)), [['1x20:a', '1x20:b'], ...none(19), ['2:c']]);
  assert.deepEqual(written(tableOf(arrived(around(['1x3:a', 'b'], ['c'], ['d'], ...none(19))).doc)), [['a', 'b'], ['2:c'], ['2x20:d'], ...none(19)], 'one that would be too high');
  // The same on a page that is loaded, and after an own change.
  const start = open(page(paragraph('x')));
  const loaded = start.apply(all(start, around(['a'], ...none(25))).setMeta('preventUpdate', true));
  assert.deepEqual(written(tableOf(loaded.doc)), [['1x20:a'], ...none(19)]);
});

test('every repair comes to rest, whatever the table: it asks for nothing that the server\'s limits take back', () => {
  const random = randomFrom(7);
  const upTo = (most: number) => Math.floor(random() * (most + 1));
  let rounds = 0;
  const counter = () => {
    rounds += 1;
    assert.ok(rounds < 20, 'the repairs undo each other');
    return null;
  };
  let repaired = 0;
  for (let i = 0; i < 600; i += 1) {
    const span = () => 1 + (random() < 0.3 ? upTo(45) : 0);
    const cells = () => Array.from({ length: 1 + upTo(i % 5 ? 4 : 26) }, () => ({ colspan: span(), rowspan: span() }));
    const rows = Array.from({ length: 1 + upTo(i % 3 ? 5 : 45) }, () => (random() < (i % 3 ? 0.2 : 0.9) ? [] : cells()));
    /** With spans of any size, or as the server passes it on. */
    const doc = (most: number) => {
      const json = table(...rows.map((row) => row.map(({ colspan, rowspan }) => `${Math.min(most, colspan)}x${Math.min(most, rowspan)}:x`)));
      const all = json.content.flatMap((row) => row.content) as Array<{ attrs: Record<string, unknown> }>;
      all.forEach(({ attrs }, n) => (attrs.colwidth = n % 5 ? null : Array.from({ length: attrs.colspan as number }, () => 100)));
      return page(paragraph('above'), json, paragraph('below'));
    };
    const start = EditorState.create({ doc: page(paragraph('')), plugins: [...storable, ...tablePlugins(), new Plugin({ appendTransaction: counter })] });
    const ways = { pasted: all(start, doc(99)), loaded: all(start, doc(99)).setMeta('preventUpdate', true), 'from others': all(start, doc(20)).setMeta(ySyncPluginKey, { isChangeOrigin: true }) };
    for (const [way, tr] of Object.entries(ways)) {
      const about = `${way}: ${JSON.stringify(rows.map((row) => row.map(({ colspan, rowspan }) => `${colspan}x${rowspan}`)))}`;
      rounds = 0;
      const shown = start.apply(tr);
      const after = shown.doc.children.slice(1);
      if (after.length === 2) {
        repaired += 1;
        assert.deepEqual((TableMap.get(after[0]).problems ?? []).filter(({ type }) => type !== 'colwidth mismatch'), [], about);
        assert.ok(after[0].children.flatMap((row) => row.children).every(({ attrs }) => attrs.colspan <= 20 && attrs.rowspan <= 20), about);
        // Storable looks at a cell again when its own person types in it: it finds nothing to take back.
        const cell = inCell(shown, 'x');
        rounds = 0;
        const typed = shown.apply(shown.tr.insertText('!', cell));
        assert.equal(JSON.stringify(typed.doc.toJSON()).replace('!', ''), JSON.stringify(shown.doc.toJSON()), about);
      }
    }
  }
  assert.ok(repaired > 1200);
});

test('a table without any cell is taken out, as before', () => {
  assert.deepEqual(arrived(around([], [])).doc.toJSON(), page(paragraph('above'), paragraph('below')).toJSON());
});

test('several tables, also one inside another', () => {
  const inner = table(['a'], ['b', 'c']);
  const outer = table(['x', 'y', 'z'], ['v', 'w']);
  (outer.content[0].content[0] as { content: unknown[] }).content = [inner, paragraph('x')];
  const shown = arrived(page(outer, paragraph('between'), inner)).doc;
  assert.deepEqual(written(shown.lastChild!), [['2:a'], ['b', 'c']]);
  assert.deepEqual(written(shown.firstChild!.firstChild!.firstChild!.firstChild!), [['2:a'], ['b', 'c']]);
  assert.deepEqual(written(shown.firstChild!)[1], ['v', '2:w']);
});

test('the widths of columns, from a pasted table: a cell made wider loses its own, and they start no repair', () => {
  const json = table(['a', 'b'], ['c', 'd', 'e']);
  (json.content[0].content[1].attrs as Record<string, unknown>).colwidth = [120];
  const shown = tableOf(arrived(page(json)).doc);
  assert.deepEqual({ ...shown.child(0).child(1).attrs }, { colspan: 2, rowspan: 1, colwidth: null });

  // Before, the table plugin wrote [0, 100] into the wide cell and Storable took it out again, without end: the tab froze.
  const pasted = table(['a', 'b', 'c'], ['d', '2:e']);
  (pasted.content[0].content[2].attrs as Record<string, unknown>).colwidth = [100];
  const start = open(page(paragraph('x')));
  const { state, transactions } = start.applyTransaction(start.tr.insert(0, schema.nodeFromJSON(pasted)));
  assert.equal(transactions.length, 1);
  assert.equal(state.doc.firstChild!.child(1).child(1).attrs.colwidth, null);
});

const inCell = (state: EditorState, text: string): number => {
  let found = -1;
  state.doc.descendants((node, pos) => (node.isTextblock && node.textContent === text && found < 0 ? (found = pos + 1) : 0) === 0);
  return found;
};
const cursorIn = (state: EditorState, text: string) => state.apply(state.tr.setSelection(TextSelection.create(state.doc, inCell(state, text))));
function after(state: EditorState, command: Command): EditorState {
  let next = state;
  assert.ok(command(state, (tr: Transaction) => (next = state.apply(tr))), 'the command can be used');
  return next;
}

test('one\'s own: a table with rows of different length that was just pasted gets empty cells, as before', () => {
  const start = open(page(paragraph('x')));
  const pasted = start.apply(start.tr.insert(0, schema.nodeFromJSON(table(['a', 'b', 'c'], ['d']))));
  assert.deepEqual(written(pasted.doc.firstChild!), [['a', 'b', 'c'], ['d', '', '']]);
  // The same table when the page is loaded: every tab that opens it does this.
  const loaded = start.apply(all(start, around(['a', 'b', 'c'], ['d'])).setMeta('preventUpdate', true));
  assert.deepEqual(written(tableOf(loaded.doc)), [['a', 'b', 'c'], ['3:d']]);
  // A cell taken out of a table that others have as well.
  const even = open(around(['a', 'b'], ['c', 'd']));
  const at = inCell(even, 'd') - 2;
  const cut = even.apply(even.tr.delete(at, at + 5));
  assert.deepEqual(written(tableOf(cut.doc)), [['a', 'b'], ['2:c']]);
  // In the same step as a pasted one: the rule for the table that others have holds for both.
  const both = even.tr.delete(at, at + 5);
  const { doc } = even.apply(both.insert(both.doc.content.size, schema.nodeFromJSON(table(['p', 'q'], ['r']))));
  assert.deepEqual([written(tableOf(doc)), written(doc.lastChild!)], [[['a', 'b'], ['2:c']], [['p', 'q'], ['2:r']]]);
  // One of several that are the same.
  const same = open(around(['a', 'b', 'c'], ['x', 'x', 'x']));
  const first = inCell(same, 'x') - 2;
  assert.deepEqual(written(tableOf(same.apply(same.tr.delete(first, first + 5)).doc)), [['a', 'b', 'c'], ['x', '2:x']]);
});

test('one\'s own: a letter, or a change elsewhere, leaves every table as it is', () => {
  const start = open(around(['2:a', 'b'], ['2:c', 'd']));
  const typed = start.applyTransaction(start.tr.insertText('!', inCell(start, 'a')));
  assert.equal(typed.transactions.length, 1);
  assert.deepEqual(written(tableOf(typed.state.doc)), [['2:!a', 'b'], ['2:c', 'd']], 'also a column in which no cell begins');
  assert.equal(start.applyTransaction(start.tr.setMeta('nothing', true)).transactions.length, 1);
  assert.equal(start.applyTransaction(start.tr.insertText('!', 1)).transactions.length, 1);
  const twice = start.applyTransaction(start.tr.insert(start.doc.content.size, start.doc.lastChild!));
  assert.equal(twice.transactions.length, 1, 'a copy of what is beside it');
});

test('the wide cells go again with the row or the column they were made wide for', () => {
  const shown = arrived(around(['a', 'b'], ['x', 'y', 'z'], ['c', 'd']));
  assert.deepEqual(written(tableOf(shown.doc)), [['a', '2:b'], ['x', 'y', 'z'], ['c', '2:d']]);
  for (const command of [deleteRow, deleteColumn]) {
    const less = after(cursorIn(shown, 'z'), command);
    assert.deepEqual(written(tableOf(less.doc)), command === deleteRow ? [['a', 'b'], ['c', 'd']] : [['a', 'b'], ['x', 'y'], ['c', 'd']]);
  }
  const short = arrived(around(['a', 'b', 'c'], ['x', 'y']));
  assert.deepEqual(written(tableOf(after(cursorIn(short, 'x'), deleteRow).doc)), [['a', 'b', 'c']]);
  assert.deepEqual(written(tableOf(after(cursorIn(short, 'c'), deleteColumn).doc)), [['a', 'b'], ['x', 'y']]);
});

test('everything one can do with a table works on a repaired one, in every cell, and leaves it even', () => {
  const tables = [[['a', 'b', 'c'], ['d', 'e']], [['a', 'b'], ['c', 'd', 'e']], [['#a', '#b', '1x2:#c'], ['d', 'e'], ['f', 'g', 'h', 'i']], [['a', 'b'], [], ['c', 'd', 'e']]];
  const nextCell = goToNextCell(1);
  const tab: Command = (state, dispatch) => nextCell(state, dispatch) || addRowAfter(state, dispatch);
  const wholeRow: Command = (state, dispatch) => {
    const cell = state.selection.$from.node(-1).type.spec.tableRole ? state.selection.$from.before(-1) : 0;
    const selected = state.apply(state.tr.setSelection(CellSelection.rowSelection(state.doc.resolve(cell))));
    return deleteCellSelection(selected, (tr) => dispatch!(state.tr.replaceWith(0, state.doc.content.size, tr.doc.content)));
  };
  const everyCell: Command = (state, dispatch) => {
    const cells: number[] = [];
    state.doc.descendants((node, pos) => void (node.type.spec.tableRole?.includes('cell') && cells.push(pos)));
    const selected = state.apply(state.tr.setSelection(CellSelection.create(state.doc, cells[0], cells.at(-1)!)));
    return mergeCells(selected, (tr) => dispatch!(state.tr.replaceWith(0, state.doc.content.size, tr.doc.content)));
  };
  let tried = 0;
  for (const rows of tables) {
    const shown = arrived(around(...rows));
    for (const command of [addColumnBefore, addColumnAfter, addRowBefore, addRowAfter, deleteColumn, deleteRow, tab, wholeRow, everyCell]) {
      for (const text of rows.flat().map((cell) => cell.replace(/^.*[:#]/, ''))) {
        let next = cursorIn(shown, text);
        command(next, (tr) => (next = next.apply(tr)));
        assert.ok(isEven(tableOf(next.doc)), `${JSON.stringify(rows)}, in "${text}": ${JSON.stringify(written(tableOf(next.doc)))}`);
        next.doc.check();
        tried += 1;
      }
    }
  }
  assert.equal(tried, 9 * (5 + 5 + 9 + 5));
});

test('the table plugin\'s own work beside the repair is still done: a table selected as a block becomes its cells', () => {
  const start = open(around(['a', 'b'], ['c', 'd']));
  const selected = start.apply(start.tr.setSelection(NodeSelection.create(start.doc, start.doc.firstChild!.nodeSize)));
  assert.ok(selected.selection instanceof CellSelection);
  const both = start.apply(all(start, around(['a', 'b'], ['c'])).setMeta(ySyncPluginKey, { isChangeOrigin: true }));
  assert.deepEqual(written(tableOf(both.doc)), [['a', 'b'], ['2:c']]);
});

// Several people on one page, without a browser: the real plugins of the live editor, Yjs, and a server that passes on what
// it gets, each time after 20 to 60 ms. Everything is drawn from the seed.

function randomFrom(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One browser tab: as much of an editor as its plugins need. */
class Tab {
  readonly doc = new Y.Doc();
  state: EditorState;
  private readonly views: Array<{ update?: (view: Tab, before: EditorState) => void }>;
  constructor(update: Uint8Array, id: number, tables: Plugin[] = tablePlugins()) {
    this.doc.clientID = id;
    Y.applyUpdate(this.doc, update);
    this.state = EditorState.create({ schema, plugins: [ySyncPlugin(this.doc.getXmlFragment('default')), yUndoPlugin(), ...storable, ...tables] });
    this.views = this.state.plugins.flatMap((plugin) => (plugin.spec.view ? [plugin.spec.view.call(plugin, this as never) as never] : []));
  }
  hasFocus(): boolean {
    return false;
  }
  dispatch(tr: Transaction): void {
    const before = this.state;
    this.state = before.apply(tr);
    for (const view of this.views ?? []) view.update?.(this, before);
  }
  run(command: Command): boolean {
    return command(this.state, (tr) => this.dispatch(tr));
  }
  goTo(at: number): void {
    this.dispatch(this.state.tr.setSelection(TextSelection.create(this.state.doc, at)));
  }
  /** The ends of all lines, in tables or outside them. */
  lines(inTable: boolean, alsoEmpty: boolean): number[] {
    const ends: number[] = [];
    this.state.doc.descendants((node, pos, parent) => {
      if (node.isTextblock && (parent!.type.name !== 'doc') === inTable && (alsoEmpty || node.childCount > 0)) ends.push(pos + 1 + node.content.size);
    });
    return ends;
  }
  stored(): string {
    return this.doc.getXmlFragment('default').toString();
  }
}
const updateOf = (doc: PmNode): Uint8Array => Y.encodeStateAsUpdate(prosemirrorToYDoc(doc, 'default'));
const columnsOf = (doc: PmNode): number => Math.max(...tableOf(doc).children.map((row) => row.children.reduce((sum, cell) => sum + cell.attrs.colspan, 0)));

interface Plan {
  people: number;
  start: PmNode;
  /** What the first ones do at the same moment, before anybody types. */
  first?: Command[];
  typing: 'in the table' | 'outside the table';
  /** Whether they go on adding columns and rows while they type. */
  building?: boolean;
  tables?: () => Plugin[];
}

/** Plays it to the end, and returns by how many columns the table was ever wider than what people had made it. */
function together(seed: number, { people, start, first = [], typing, building = false, tables = tablePlugins }: Plan) {
  const random = randomFrom(seed);
  const server = new Y.Doc();
  Y.applyUpdate(server, updateOf(start));
  const tabs = Array.from({ length: people }, (_, i) => new Tab(updateFrom(server), 100 + i, tables()));
  const events: Array<{ at: number; go: () => void }> = [];
  let now = 0;
  const later = (at: number, go: () => void) => {
    const place = events.findIndex((event) => event.at > at);
    events.splice(place < 0 ? events.length : place, 0, { at, go });
  };
  /** A connection: everything arrives, in the order it was sent. */
  const connection = () => {
    let free = 0;
    return (go: () => void) => later((free = Math.max(free, now + 20 + random() * 40)), go);
  };
  const down = tabs.map(connection);
  tabs.forEach((tab, i) => {
    const up = connection();
    tab.doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === 'network') return;
      up(() => {
        Y.applyUpdate(server, update);
        down.forEach((send, j) => i !== j && send(() => Y.applyUpdate(tabs[j].doc, update, 'network')));
      });
    });
  });

  const words: string[] = [];
  let made = columnsOf(start);
  const change = (tab: Tab, command: Command) => {
    const cells = tab.lines(true, true);
    tab.goTo(cells[Math.floor(random() * cells.length)]);
    if (command === addColumnAfter) made += 1;
    assert.ok(tab.run(command));
  };
  const act = (tab: Tab, i: number, step: number) => {
    const what = random();
    if (building && what < 0.2) return change(tab, what < 0.1 ? addColumnAfter : addRowAfter);
    // Only the first one starts in an empty cell: where two people start in the same empty line at once, y-prosemirror can
    // lose a word, in a table or not.
    const lines = tab.lines(typing === 'in the table', i === 0);
    const { parent } = tab.state.selection.$from;
    if (random() < 0.4 || step === 0 || (i > 0 && parent.childCount === 0)) tab.goTo(lines[Math.floor(random() * lines.length)]);
    const word = `w${i}x${step}.`;
    words.push(word);
    tab.dispatch(tab.state.tr.insertText(word));
  };
  first.forEach((command, i) => change(tabs[i], command));
  tabs.forEach((tab, i) => {
    let at = random() * 60;
    for (let step = 0; step < 8; step += 1, at += 30 + random() * 90) later(at, () => act(tab, i, step));
  });

  let over = 0;
  const untilQuiet = () => {
    for (let event = events.shift(); event; event = events.shift()) {
      now = event.at;
      event.go();
      over = Math.max(over, ...tabs.map((tab) => columnsOf(tab.state.doc) - made));
      if (over > 200) return;
    }
  };
  untilQuiet();
  if (over > 200) return { over, tabs };
  const about = `seed ${seed}`;
  const screens = () => tabs.map((tab) => JSON.stringify(tab.state.doc.toJSON()));
  assert.equal(new Set(screens()).size, 1, `${about}: all see the same`);
  // One more letter anywhere: what is stored is then what the screens show.
  tabs[0].goTo(1);
  tabs[0].dispatch(tabs[0].state.tr.insertText('!'));
  untilQuiet();
  assert.equal(new Set(screens()).size, 1, `${about}: all see the same after one more letter`);
  const shown = prosemirrorToYDoc(tabs[0].state.doc, 'default').getXmlFragment('default').toString();
  assert.equal(server.getXmlFragment('default').toString(), shown, `${about}: stored as it is shown`);
  const text = tabs[0].state.doc.textContent;
  if (tables === tablePlugins) assert.deepEqual(words.filter((word) => !text.includes(word)), [], `${about}: no word is lost`);
  return { over, tabs };
}
const updateFrom = (doc: Y.Doc): Uint8Array => Y.encodeStateAsUpdate(doc);

const EVEN = around(['a', 'b'], ['c', 'd']);
const UNEVEN = around(['a', 'b', 'c'], ['d', 'e', 'f'], ['g', 'h']);
const TALL = around(['#a', '2x2:#b'], ['c'], ['d', 'e', 'f']);
const CASES: Array<[string, Pick<Plan, 'start' | 'first'>]> = [
  ['one adds a column while another adds a row', { start: EVEN, first: [addColumnAfter, addRowAfter] }],
  ['the page was stored with an uneven table', { start: UNEVEN }],
  ['the same with cells over several rows and columns', { start: TALL, first: [addColumnAfter, addRowAfter] }],
];
const RUNS = 70;
for (const [name, plan] of CASES) {
  for (const typing of ['in the table', 'outside the table'] as const) {
    test(`${name}, and 2, 3 or 5 people type ${typing}: the table does not grow by itself`, () => {
      for (const people of [2, 3, 5]) for (let seed = 1; seed <= RUNS; seed += 1) assert.equal(together(seed, { ...plan, people, typing }).over, 0, `${people} people, seed ${seed}`);
    });
  }
  test(`${name}, and they go on adding columns and rows: never wider than what they added and one more`, () => {
    for (const people of [2, 3, 5]) for (let seed = 1; seed <= RUNS; seed += 1) assert.ok(together(seed, { ...plan, people, typing: 'in the table', building: true }).over <= 1, `${people} people, seed ${seed}`);
  });
}

test('with the table plugin\'s own repair these same runs show the fault', () => {
  for (const [name, plan] of CASES) {
    for (const typing of ['in the table', 'outside the table'] as const) {
      const over = Array.from({ length: 10 }, (_, seed) => together(seed + 1, { ...plan, people: 3, typing, tables: () => [tableEditing()] }).over);
      assert.ok(Math.min(...over) > 1, `${name}, ${typing}: ${over}`);
    }
  }
});

test('in Yjs the repair is a width set on the cell that is there: whoever types in it meanwhile keeps the words', () => {
  const server = new Y.Doc();
  Y.applyUpdate(server, updateOf(UNEVEN));
  const [ann, bob] = [1, 2].map((id) => new Tab(updateFrom(server), id));
  const cell = (tab: Tab) => ((tab.doc.getXmlFragment('default').get(1) as Y.XmlElement).get(2) as Y.XmlElement).get(1) as Y.XmlElement;
  const before = cell(ann);
  assert.equal(before.getAttribute('colspan'), 1, 'the repair is not sent by itself');
  ann.goTo(1);
  ann.dispatch(ann.state.tr.insertText('!'));
  bob.goTo(inCell(bob.state, 'h') + 1);
  bob.dispatch(bob.state.tr.insertText('ello'));
  Y.applyUpdate(ann.doc, updateFrom(bob.doc), 'network');
  Y.applyUpdate(bob.doc, updateFrom(ann.doc), 'network');
  assert.ok(cell(ann) === before, 'the same cell');
  assert.equal(cell(ann).getAttribute('colspan'), 2);
  assert.equal(ann.stored(), bob.stored());
  for (const tab of [ann, bob]) assert.deepEqual(written(tableOf(tab.state.doc)), [['a', 'b', 'c'], ['d', 'e', 'f'], ['g', '2:hello']]);

  // Undo takes back the letter only. The width may go with it in Yjs, never on the screen.
  ann.run(undo as unknown as Command);
  assert.equal(ann.state.doc.textContent, bob.state.doc.textContent.replace('!', ''));
  assert.deepEqual(written(tableOf(ann.state.doc))[2], ['g', '2:hello']);
});

test('an own row that came out short because of somebody else\'s new column goes again with undo', () => {
  const update = updateOf(EVEN);
  const [ann, bob] = [1, 2].map((id) => new Tab(update, id));
  ann.goTo(inCell(ann.state, 'c'));
  bob.goTo(inCell(bob.state, 'b'));
  assert.ok(ann.run(addRowAfter) && bob.run(addColumnAfter));
  Y.applyUpdate(ann.doc, updateFrom(bob.doc), 'network');
  const rows = () => written(tableOf(ann.state.doc));
  assert.deepEqual(rows(), [['a', 'b', ''], ['c', 'd', ''], ['', '2:']]);
  assert.ok(ann.run(undo as unknown as Command));
  assert.deepEqual(rows(), [['a', 'b', ''], ['c', 'd', '']]);
});
