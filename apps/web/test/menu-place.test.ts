import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Node as PmNode } from '@tiptap/pm/model';
import { AllSelection, EditorState, NodeSelection, TextSelection, type Selection } from '@tiptap/pm/state';
import { cellAround, CellSelection } from '@tiptap/pm/tables';
import type { EditorView } from '@tiptap/pm/view';
import { isPointed, menuPlace, selectClicked, selectedText } from '../src/editor/menu-place.ts';
import { wordAt } from '../src/spell/word-at.ts';
import { end, n, p, page, people, schema } from './live-people.ts';

type Cell = string | PmNode;
const cell = (content: Cell, attrs?: object) => (typeof content === 'string' ? n.tableCell.create(attrs, n.paragraph.create(null, content ? schema.text(content) : null)) : content);
const table = (...rows: Cell[][]) => n.table.create(null, rows.map((cells) => n.tableRow.create(null, cells.map((content) => cell(content)))));
const ROWS = [['a1', 'b1', 'c1'], ['a2', 'b2', 'c2'], ['a3', 'b3', 'c3']];

/** Ann has the menu open; Ben changes the page meanwhile. Live, or each with a copy of the page as it was saved. */
function pair(how: 'live' | 'REST', ...blocks: PmNode[]) {
  if (how === 'REST') {
    let ann = EditorState.create({ doc: page(...blocks) });
    return {
      get ann() { return ann; },
      select: (selection: (doc: PmNode) => Selection) => void (ann = ann.apply(ann.tr.setSelection(selection(ann.doc)))),
      ben: (...now: PmNode[]) => void (ann = EditorState.create({ doc: page(...now) })),
    };
  }
  const { all: [ann, ben], sync } = people(2, blocks);
  return {
    get ann() { return ann.state; },
    select: (selection: (doc: PmNode) => Selection) => ann.dispatch(ann.state.tr.setSelection(selection(ann.state.doc))),
    ben: (...now: PmNode[]) => { ben.write(...now); sync(); },
  };
}

/** Where the text of the block that reads `text` begins. */
function find(doc: PmNode, text: string): number {
  let at = -1;
  doc.descendants((node, pos) => void (at < 0 && node.isTextblock && node.textContent === text && (at = pos + 1)));
  assert.notEqual(at, -1, `"${text}" is on the page`);
  return at;
}
const cursor = (text: string, offset = 0) => (doc: PmNode) => TextSelection.create(doc, find(doc, text) + offset);
const cellPos = (doc: PmNode, text: string) => cellAround(doc.resolve(find(doc, text)))!.pos;
const cells = (from: string, to: string) => (doc: PmNode) => CellSelection.create(doc, cellPos(doc, from), cellPos(doc, to));
/** Not assert.equal: when that fails, Node writes out both sides to compare them, and a selection holds the whole live page. That
 *  is 1.7 million lines and took all memory of the computer. */
const isGone = (place: unknown, why = 'nothing is to be found') => assert.ok(place === null, why);
/** The text of the cell or line that is selected, or null. */
const reads = (selection: Selection | null) => selection && (cellAround(selection.$head)?.nodeAfter ?? selection.$head.parent).textContent;
const marked = (selection: Selection | null) => {
  if (!(selection instanceof CellSelection)) return null;
  const texts: string[] = [];
  selection.forEachCell((node) => texts.push(node.textContent));
  return texts;
};

for (const how of ['live', 'REST'] as const) {
  test(`${how}: the clicked row is found again where it is now, or not at all`, () => {
    const both = pair(how, table(...ROWS), end());
    both.select(cursor('b2', 1));
    const place = menuPlace(both.ann, true).table!;
    assert.deepEqual([place.row, place.column, place.whole].map((here) => reads(here(both.ann))), ['b2', 'b2', 'b2'], 'nothing has changed');
    assert.deepEqual([place.row, place.column, place.whole].map((here) => here(both.ann)!.$head.parentOffset), [1, 1, 1], 'the cursor stays where it is');
    both.ben(p('above')[0], table(ROWS[0], ['', '', ''], ROWS[1], ROWS[2]), end());
    assert.deepEqual([place.row, place.column, place.whole].map((here) => reads(here(both.ann))), ['b2', 'b2', 'b2'], 'a row and a line above it');
    both.ben(p('above')[0], table(ROWS[0], ['', '', ''], ROWS[2]), end());
    isGone(place.row(both.ann), 'the row is deleted');
    if (how === 'live') assert.deepEqual([place.column, place.whole].map((here) => reads(here(both.ann))), ['b1', 'b1'], 'its column is not');
    both.ben(p('above')[0], end());
    for (const here of [place.row, place.column, place.whole]) isGone(here(both.ann), 'the table is deleted');
  });

  test(`${how}: a cursor in a line that is still there, and one in a line that is gone`, () => {
    const both = pair(how, p('first')[0], p('clicked')[0], p('next')[0]);
    both.select(cursor('clicked', 3));
    const { selection } = menuPlace(both.ann, false);
    isGone(menuPlace(both.ann, false).table);
    both.ben(p('first')[0], p('clicked')[0], p('next and more')[0]);
    assert.equal(reads(selection(both.ann)), 'clicked', 'only what is below has changed');
    const next = p(how === 'live' ? 'next and more' : 'next')[0];
    both.ben(p('one more')[0], p('first')[0], p('clicked')[0], next);
    assert.equal(reads(selection(both.ann)), 'clicked');
    assert.equal(selection(both.ann)!.$head.parentOffset, 3);
    both.ben(p('one more')[0], p('first')[0], next);
    isGone(selection(both.ann));
  });

  test(`${how}: marked cells are all found again, or none`, () => {
    const both = pair(how, table(...ROWS), end());
    both.select(cells('a1', 'b2'));
    const place = menuPlace(both.ann, true);
    both.ben(p('above')[0], how === 'live' ? table(...ROWS, ['', '', '']) : table(...ROWS), end());
    for (const here of [place.selection, place.table!.row, place.table!.column]) assert.deepEqual(marked(here(both.ann)), ['a1', 'b1', 'a2', 'b2']);
    assert.equal(reads(place.table!.whole(both.ann)), 'a1');
    if (how === 'live') {
      both.ben(p('above')[0], table(ROWS[0], ['x', 'y', 'z'], ROWS[1], ROWS[2], ['', '', '']), end());
      isGone(place.selection(both.ann), 'a row that is not marked stands between them');
    }
    both.ben(p('above')[0], table(ROWS[1], ROWS[2]), end());
    isGone(place.selection(both.ann), 'some of them are deleted');
  });

  test(`${how}: a word is found again, or not when it reads differently`, () => {
    const both = pair(how, p('above')[0], p('a mispelled word')[0], end());
    const at = find(both.ann.doc, 'a mispelled word') + 2;
    const word = wordAt(both.ann.doc, at + 4)!;
    assert.deepEqual(word, { word: 'mispelled', from: at, to: at + 9 });
    const now = menuPlace(both.ann, false).word(word);
    assert.equal(now(both.ann), at);
    both.ben(p('above and more')[0], p('a mispelled word')[0], end());
    assert.equal(now(both.ann), at + 9);
    if (how === 'live') {
      both.ben(p('above and more')[0], p('Now a mispelled word')[0], end());
      assert.equal(now(both.ann), at + 13);
      both.ben(p('above and more')[0], p('Now a mispelleds word')[0], end());
      assert.equal(now(both.ann), null, 'it has a letter more');
    }
    both.ben(p('above and more')[0], p('Now a misspelled word')[0], end());
    assert.equal(now(both.ann), null, 'it has been corrected');
    both.ben(p('above and more')[0], end());
    assert.equal(now(both.ann), null, 'its line is deleted');
  });
}

test('two words that read the same: when the clicked one is deleted, the other one does not stand for it', () => {
  const both = pair('live', p('one mispelled and mispelled')[0], end());
  const now = menuPlace(both.ann, false).word(wordAt(both.ann.doc, 7)!);
  assert.equal(now(both.ann), 5);
  both.ben(p('mispelled')[0], end());
  assert.equal(now(both.ann), null);
});

test('a word right behind bold text is found again', () => {
  const both = pair('live', n.paragraph.create(null, [schema.text('Note: ', [schema.marks.bold.create()]), schema.text('mispelled')]), end());
  assert.equal(menuPlace(both.ann, false).word(wordAt(both.ann.doc, 9)!)(both.ann), 7);
});

test('the clicked column is deleted: its row is still there', () => {
  const both = pair('live', table(...ROWS), end());
  both.select(cursor('b2'));
  const { row, column } = menuPlace(both.ann, true).table!;
  both.ben(table(['a1', 'c1'], ['a2', 'c2'], ['a3', 'c3']), end());
  isGone(column(both.ann));
  assert.equal(reads(row(both.ann)), 'a2');
});

test('the line with the cursor is deleted, its cell is not: the cursor goes to the start of the cell', () => {
  const lines = (...texts: string[]) => n.tableCell.create(null, texts.flatMap((text) => p(text)));
  const both = pair('live', table(['a1', lines('one', 'two')]), end());
  both.select(cursor('two', 1));
  const place = menuPlace(both.ann, true);
  both.ben(table(['a1', lines('one')]), end());
  isGone(place.selection(both.ann));
  const selection = place.table!.row(both.ann)!;
  assert.deepEqual([selection.$head.parent.textContent, selection.$head.parentOffset], ['one', 0]);
});

test('merged cells: only a cell that is as high as the clicked one stands for its row, and as wide for its column', () => {
  const both = pair('live', table([cell('tall', { rowspan: 2 }), 'b1', 'c1'], ['b2', 'c2'], [cell('wide', { colspan: 2 }), 'c3']), end());
  both.select(cursor('b2'));
  const { row, column, whole } = menuPlace(both.ann, true).table!;
  // Ben deletes the clicked cell and all that is like it.
  both.ben(table([cell('tall', { rowspan: 2 }), 'b1', 'c1'], [], [cell('wide', { colspan: 2 }), 'c3']), end());
  isGone(row(both.ann), 'the tall cell belongs to another row as well');
  assert.equal(reads(column(both.ann)), 'b1');
  both.ben(table([cell('tall', { rowspan: 2 }), cell('b1', { colspan: 2 })], [], [cell('wide', { colspan: 2 }), 'c3']), end());
  isGone(column(both.ann), 'it belongs to another column as well by now');
  assert.equal(reads(whole(both.ann)), 'b1');
});

test('merged cells: when one was clicked, no smaller one stands for its rows or columns, and no wider one for its column', () => {
  const [tall, wide] = [cell('tall', { rowspan: 2 }), cell('wide', { colspan: 2 })];
  const both = pair('live', table([tall, 'b1', 'c1'], ['b2', 'c2'], [wide, 'c3']), end());
  both.select(cursor('tall'));
  const { row, column, whole } = menuPlace(both.ann, true).table!;
  both.ben(table(['b1', 'c1'], ['b2', 'c2'], [wide, 'c3']), end());
  isGone(row(both.ann), 'one row is less than what was clicked');
  isGone(column(both.ann), 'two columns are more than what was clicked');
  assert.equal(reads(whole(both.ann)), 'b1');

  const other = pair('live', table([tall, 'b1', 'c1'], ['b2', 'c2'], [wide, 'c3']), end());
  other.select(cursor('wide'));
  const { column: columns } = menuPlace(other.ann, true).table!;
  other.ben(table([tall, 'b1', 'c1'], ['b2', 'c2']), end());
  isGone(columns(other.ann), 'one column is less than what was clicked');
});

test('a table inside a cell: the cursor does not go into it', () => {
  const both = pair('live', table(['a1', n.tableCell.create(null, table(['inner'])), 'c1'], ['a2', 'b2', 'c2']), end());
  both.select(cursor('c1'));
  const { row, whole } = menuPlace(both.ann, true).table!;
  const inner = n.tableCell.create(null, table(['inner']));
  both.ben(table(['a1', inner], ['a2', 'b2', 'c2']), end());
  assert.equal(reads(row(both.ann)), 'a1');
  both.ben(table([inner], ['a2', 'b2', 'c2']), end());
  isGone(row(both.ann));
  assert.equal(reads(whole(both.ann)), 'c2');
});

test('a selected picture and a mention are found again, or not when they are gone', () => {
  const image = (id: string) => n.image.create({ imageId: id });
  const mention = (label: string) => n.mention.create({ label });
  const text = (...parts: Array<string | PmNode>) => n.paragraph.create(null, parts.map((part) => (typeof part === 'string' ? schema.text(part) : part)));
  const bold = schema.text('Dear ', [schema.marks.bold.create()]);
  const both = pair('live', image('one'), text(bold, 'to ', mention('Ann'), mention('Ben')), end());
  both.select((doc) => NodeSelection.create(doc, 0));
  const picture = menuPlace(both.ann, false).selection;
  both.select((doc) => NodeSelection.create(doc, 10));
  const person = menuPlace(both.ann, false).selection;
  both.ben(p('above')[0], image('one'), text('hello, ', bold, 'to ', mention('Ann'), mention('Ben')), end());
  assert.equal((picture(both.ann) as NodeSelection).node.attrs.imageId, 'one');
  assert.equal((person(both.ann) as NodeSelection).node.attrs.label, 'Ann');
  both.ben(p('above')[0], image('two'), text('hello, to ', mention('Ben')), end());
  isGone(person(both.ann), 'the one behind it is somebody else');
  both.ben(p('above')[0], text('hello, to ', mention('Ben')), end());
  isGone(picture(both.ann));
});

test('all of the text of a line is deleted and written anew: the cursor stays within the line', () => {
  const both = pair('live', p('first')[0], p('clicked')[0], end());
  both.select(cursor('clicked', 5));
  const { selection } = menuPlace(both.ann, false);
  both.ben(p('first')[0], n.paragraph.create(), end());
  const { $head } = selection(both.ann)!;
  assert.deepEqual([$head.index(0), $head.parentOffset], [1, 0]);
  both.ben(p('first')[0], p('clicked')[0], end());
  both.select(cursor('clicked', 5));
  const again = menuPlace(both.ann, false).selection;
  both.ben(p('first')[0], n.paragraph.create(null, n.mention.create({ label: 'Ann' })), end());
  const start = again(both.ann)!.$head;
  assert.deepEqual([start.index(0), start.parentOffset], [1, 0], 'a mention in place of the text');
});

test('the whole page stays selected', () => {
  const both = pair('live', p('first')[0], end());
  both.select((doc) => new AllSelection(doc));
  const { selection } = menuPlace(both.ann, false);
  both.ben(p('first')[0], p('more')[0], end());
  const all = selection(both.ann)!;
  assert.ok(all instanceof AllSelection && all.$from.doc === both.ann.doc);
});

test('marked text to copy: lines as they are, cells as a spreadsheet takes them', () => {
  const select = (selection: (doc: PmNode) => Selection, ...blocks: PmNode[]) => {
    const state = EditorState.create({ doc: page(...blocks) });
    return selectedText(state.apply(state.tr.setSelection(selection(state.doc))));
  };
  const two = n.tableCell.create(null, [...p('b2'), ...p('more')]);
  const blocks = [table(['a1', 'b1', 'c1'], ['a2', two, 'c2']), ...p('first'), ...p('second')];
  assert.equal(select(cells('a1', 'c1'), ...blocks), 'a1\tb1\tc1');
  assert.equal(select((doc) => CellSelection.create(doc, cellPos(doc, 'a2'), cellPos(doc, 'b1')), ...blocks), 'a1\tb1\na2\tb2 more');
  assert.equal(select(cells('a1', 'c2'), ...blocks), 'a1\tb1\tc1\na2\tb2 more\tc2');
  assert.equal(select((doc) => TextSelection.create(doc, find(doc, 'first') + 1, find(doc, 'second') + 3), ...blocks), 'irst\nsec');
  assert.equal(select(cursor('first', 2), ...blocks), '');
});

test('a click with the right button, Control and click on a Mac and a finger point at something, the menu key does not', () => {
  assert.equal(isPointed({ button: 2, ctrlKey: false, pointerType: 'mouse' }), true);
  assert.equal(isPointed({ button: 0, ctrlKey: true, pointerType: 'mouse' }), true);
  assert.equal(isPointed({ button: 0, ctrlKey: false, pointerType: 'touch' }), true);
  assert.equal(isPointed({ button: 0, ctrlKey: false }), false, 'Firefox');
  assert.equal(isPointed({ button: -1, ctrlKey: false, pointerType: 'mouse' }), false, 'Chrome');
});

test('the word to look up in the dictionary: none in code, none that is no word', () => {
  const code = schema.marks.code.create();
  const doc = page(
    n.paragraph.create(null, [schema.text("a 'quoted' word, 42 x ... "), schema.text('madeUp', [code]), n.mention.create(), schema.text('bold', [schema.marks.bold.create()]), schema.text('er')]),
    n.codeBlock.create(null, schema.text('const')),
    n.image.create(),
  );
  const at = (text: string, offset = 0) => {
    let found = -1;
    doc.descendants((node, pos) => void (node.isText && node.text!.includes(text) && (found = pos + node.text!.indexOf(text) + offset)));
    return wordAt(doc, found)?.word ?? null;
  };
  assert.equal(at('quoted', 3), 'quoted');
  assert.equal(at("'quoted"), 'quoted', 'on its first quote');
  assert.equal(at('word', 4), 'word', 'behind its last letter');
  assert.equal(at('bold', 2), 'bold');
  assert.equal(at('42', 1), null);
  assert.equal(at('x ...'), null, 'one letter');
  assert.equal(at('...', 2), null);
  assert.equal(at('madeUp', 3), null);
  assert.equal(at('const', 2), null);
  assert.equal(wordAt(doc, doc.content.size), null, 'between blocks');
  assert.equal(wordAt(page(n.paragraph.create()), 1), null, 'an empty line');
  assert.equal(wordAt(page(...p('... word')), 1), null, 'in front of the first dot');
  assert.equal(wordAt(page(...p("rock '' roll")), 7), null, 'nothing but quotes');
});

/** Where the mouse is, as the browser would tell it. The page is 100 wide and high. */
interface Mouse {
  /** On the text, on what stands around it, on the handle beside a block, or on a toolbar over the text. */
  on?: 'text' | 'around' | 'handle' | 'toolbar';
  x?: number;
  /** The nearest place in the text, and the block under the mouse. */
  pos?: number;
  inside?: number;
  cell?: number;
  /** The marked text is drawn here. */
  marked?: { left: number; right: number; top: number; bottom: number };
}

/** What is selected after a right-click in this page, and at which x the page was asked for its text. */
function rightClick(before: EditorState, { on = 'text', x = 50, pos, inside = -1, cell, marked }: Mouse) {
  const view = {
    state: before,
    asked: [] as number[],
    dispatch: (tr: EditorState['tr']) => void (view.state = view.state.apply(tr)),
    dom: { contains: (target: unknown) => target === clicked && on === 'text', getBoundingClientRect: () => ({ left: 0, right: 100, top: 0, bottom: 100 }) },
    posAtCoords: ({ left }: { left: number }) => (view.asked.push(left), pos === undefined ? null : { pos, inside }),
    posAtDOM: () => cell,
    domAtPos: (at: number) => ({ node: 'text', offset: at }),
  };
  const clicked = {
    contains: (dom: unknown) => dom === view.dom && on === 'around',
    closest: (what: string) => (what === 'td, th' ? cell !== undefined : on === 'handle') || null,
  };
  const range = { setStart: () => {}, setEnd: () => {}, getClientRects: () => (marked ? [marked] : []) };
  Object.assign(globalThis, { document: { createRange: () => range } });
  selectClicked(view as unknown as EditorView, { clientX: x, clientY: 50, target: clicked as unknown as Element }, before.selection);
  return { selection: view.state.selection, x: view.asked.at(-1) };
}
const opened = (selection: (doc: PmNode) => Selection, ...blocks: PmNode[]) => {
  const state = EditorState.create({ doc: page(...blocks) });
  return state.apply(state.tr.setSelection(selection(state.doc)));
};
const places = ({ from, to }: Selection) => [from, to];

test('a right-click puts the cursor where it was made, but not when it was made in the marked text', () => {
  const state = opened((doc) => TextSelection.create(doc, find(doc, 'marked') + 1, find(doc, 'marked') + 4), p('first')[0], p('marked')[0]);
  const { from, to } = state.selection;
  const first = find(state.doc, 'first') + 2;
  assert.deepEqual(places(rightClick(state, { pos: first }).selection), [first, first]);
  assert.deepEqual(places(rightClick(state, { pos: from + 1 }).selection), [from, to], 'in the middle');
  // On the outer half of a letter at the edge the place is the same as beside the marked text. What is drawn there decides.
  const drawn = { left: 40, right: 60, top: 40, bottom: 60 };
  for (const pos of [from, to]) {
    assert.deepEqual(places(rightClick(state, { pos, marked: drawn }).selection), [from, to], 'on its first or last letter');
    for (const beside of [{ left: 51 }, { right: 49 }, { top: 51 }, { bottom: 49 }])
      assert.deepEqual(places(rightClick(state, { pos, marked: { ...drawn, ...beside } }).selection), [pos, pos], `beside it: ${Object.keys(beside)}`);
  }
  assert.deepEqual(places(rightClick(state, {}).selection), [from, to], 'the browser knows no place there');
});

test('a right-click in marked cells leaves them marked, one in another cell or below the table does not', () => {
  const state = opened(cells('b1', 'c2'), table(...ROWS), end());
  const click = (text: string, inCell = true) => {
    const pos = find(state.doc, text);
    return rightClick(state, { pos, inside: pos - 1, cell: inCell ? pos - 1 : undefined }).selection;
  };
  for (const text of ['b1', 'c1', 'b2', 'c2']) assert.deepEqual(marked(click(text)), ['b1', 'c1', 'b2', 'c2'], text);
  for (const text of ['a1', 'a2', 'b3']) assert.deepEqual([marked(click(text)), reads(click(text))], [null, text]);
  assert.equal(reads(click('end', false)), 'end');
});

test('a block without text is selected; between two blocks the click counts for text, not for the table or picture above it', () => {
  const heading = n.heading.create(null, schema.text('head'));
  const state = opened(cursor('one'), table(['one']), heading, table(['two', 'three']), n.image.create(), table(['four']), n.image.create(), p('last')[0]);
  const { doc } = state;
  const [, afterOne, , afterThree, afterImage, , beforeLast] = doc.children.map((_, i) => doc.resolve(0).posAtIndex(i));
  const image = rightClick(state, { pos: afterThree, inside: afterThree }).selection;
  assert.ok(image instanceof NodeSelection && image.from === afterThree);
  const near = (pos: number) => rightClick(state, { pos }).selection;
  assert.equal(reads(near(afterOne)), 'head', 'a line follows the table');
  assert.equal(reads(near(afterThree)), 'three', 'a picture follows the table');
  assert.equal(reads(near(afterImage)), 'four', 'a table follows the picture');
  assert.equal(reads(near(beforeLast + 1)), 'last');
  // In a cell, above its first and below its last line.
  const two = find(doc, 'two');
  assert.deepEqual([places(near(two - 1)), places(near(two + 4))], [[two, two], [two + 3, two + 3]]);
});

test('a click beside the text or on the handle of a block counts for the text next to it, one on a toolbar over the text does not', () => {
  const state = opened(cursor('one'), p('one')[0], p('two')[0]);
  const two = find(state.doc, 'two');
  for (const [on, x, asked] of [['around', -30, 1], ['around', 130, 99], ['handle', -10, 1], ['text', 50, 50]] as const) {
    const now = rightClick(state, { on, x, pos: two });
    assert.deepEqual([reads(now.selection), now.x], ['two', asked], `${on} at ${x}`);
  }
  assert.equal(reads(rightClick(state, { on: 'toolbar', pos: two }).selection), 'one');
});
