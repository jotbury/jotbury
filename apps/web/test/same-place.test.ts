import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Node as PmNode } from '@tiptap/pm/model';
import { Transform } from '@tiptap/pm/transform';
import { samePlace } from '../src/editor/same-place.ts';
import { n, schema } from './live-people.ts';

/** Blocks of a page. "|" in a text marks the caret, and is not part of the text. */
const text = (words: string) => (words ? schema.text(words) : null);
const line = (words = '') => n.paragraph.create(null, text(words));
const lines = (...all: string[]) => all.map(line);
const points = (...all: string[]) => n.bulletList.create(null, all.map((words) => n.listItem.create(null, line(words))));
const todos = (...all: string[]) => n.taskList.create(null, all.map((words) => n.taskItem.create(null, text(words))));
const cell = (...blocks: PmNode[]) => n.tableCell.create(null, blocks);
const table = (...rows: string[][]) => n.table.create(null, rows.map((row) => n.tableRow.create(null, row.map((words) => cell(line(words))))));
const page = (...blocks: PmNode[]) => n.doc.create(null, blocks);

/** Takes the mark out of a page and says where it was. */
function marked(doc: PmNode): { doc: PmNode; at: number } {
  let at = -1;
  doc.descendants((node, pos) => {
    if (node.isText && node.text!.includes('|')) at = pos + node.text!.indexOf('|');
  });
  assert.ok(at >= 0, 'the caret is marked');
  return { doc: new Transform(doc).delete(at, at + 1).doc, at };
}
/** What somebody typed in `before` stands here in `after`, with a new line where it needs one. */
function typed(before: PmNode, after: PmNode): string {
  const { doc, at } = marked(before);
  const spot = samePlace(doc, after, at);
  const change = new Transform(after);
  if (spot.line) change.insert(spot.at, spot.line);
  let caret = spot.at;
  while (!change.doc.resolve(caret).parent.isTextblock) caret += 1;
  change.insert(caret, schema.text('|'));
  change.doc.check();
  return change.doc.toString();
}
function goesTo(before: PmNode, after: PmNode, result: PmNode): void {
  assert.equal(typed(before, after), result.toString());
}

const paragraphs: Array<[what: string, before: string[], after: string[]]> = [
  ['nothing changed', ['one', 'tw|o'], ['one', 'tw|o']],
  ['a line added above', ['one', 'tw|o'], ['new', 'one', 'tw|o']],
  ['a line taken off above', ['old', 'one', 'tw|o'], ['one', 'tw|o']],
  ['a line added below', ['one', 'tw|o', 'three'], ['one', 'tw|o', 'new', 'three']],
  ['words added in front of it in the line', ['tw|o'], ['one and tw|o']],
  ['words added right where it is: it is behind them', ['one|'], ['one and two|']],
  ['the same letter added to a row of them: behind it', ['aa|'], ['aaa|']],
  ['the same letter added behind it', ['a|a'], ['a|aa']],
  ['the word it was in is another one now', ['the old wo|rd here'], ['the old thing| here']],
  ['a sign it was next to is another one now', ['one two 👍|'], ['one two 👎|']],
  ['a sign with the same second half came for the word it was in', ['one two x|👍 three'], ['one two 🡍| three']],
  ['an empty line added to empty lines above', ['', '', 'tw|o'], ['', '', '', 'tw|o']],
  ['changes above and below', ['one', 'tw|o', 'three'], ['new', 'one', 'tw|o', 'three!']],
  ['changes above and below and in the line', ['one', 'two|', 'three'], ['one b', 'b two|', 'three b']],
  ['changes above and below, and a line added next to it', ['one', 'two|', 'three'], ['one b', 'new', 'two b|', 'three b']],
  ['moved to the top, and changes elsewhere', ['one', 'two', 'three', 'fo|ur', 'five'], ['fo|ur', 'one b', 'two', 'three', 'five b']],
  ['the nearer one of two lines that read the same', ['x', 'same|', 'b', 'c', 'd', 'e'], ['x!', 'same|', 'b', 'c', 'same', 'd', 'e!']],
  ['the same, the nearer one further down', ['x', 'b', 'c', 'same|', 'd', 'e'], ['same', 'x!', 'b', 'c', 'same|', 'd', 'e!']],
  ['one of several empty lines, one of the others is filled', ['one', '', '|', 'two', ''], ['one b', 'new', '|', 'two', '', 'x']],
  ['the words in it were taken out', ['one', 'two|', 'three'], ['one b', '|', 'three b']],
];
for (const [what, before, after] of paragraphs) {
  test(`the place of the caret in a later state of the page: ${what}`, () => {
    goesTo(page(...lines(...before)), page(...lines(...after.map((words) => words.replace('|', '')))), page(...lines(...after)));
  });
}

test('lists, to-dos and tables: the line it was in, however many others changed', () => {
  const five = ['milk', 'eggs', 'bread|', 'butter', 'tea'];
  const now = (at: string) => ['milk b', 'eggs', at, 'butter', 'tea b'];
  for (const list of [points, todos]) goesTo(page(line('Shopping'), list(...five), line('Bags')), page(line('Shopping'), list(...now('bread')), line('Bags')), page(line('Shopping'), list(...now('bread|')), line('Bags')));
  const cells = (five: string, one = '1', nine = '9') => page(line('Top'), table([one, '2', '3'], ['4', five, '6'], ['7', '8', nine]), line('End'));
  goesTo(cells('5|'), cells('5', '1 b', '9 b'), cells('5|', '1 b', '9 b'));
});

test('a heading was made of it, and there are changes above and below', () => {
  const heading = (words: string) => n.heading.create({ level: 2 }, text(words));
  goesTo(page(...lines('one', 'two|', 'three')), page(line('one b'), heading('two'), line('three b')), page(line('one b'), heading('two|'), line('three b')));
});

test('the line is gone: a new one in the same place, of the same kind', () => {
  goesTo(page(...lines('one', 'two|', 'three')), page(...lines('one b', 'three b')), page(...lines('one b', '|', 'three b')));
  goesTo(page(...lines('two|', 'three')), page(...lines('three b')), page(...lines('|', 'three b')));
  for (const list of [points, todos]) {
    goesTo(page(list('milk', 'bread|', 'tea')), page(list('milk b', 'tea b')), page(list('milk b', '|', 'tea b')));
    goesTo(page(line('Shopping'), list('bread|', 'tea')), page(line('Shopping'), list('tea b')), page(line('Shopping'), list('|', 'tea b')));
    goesTo(page(line('Shopping'), list('milk', 'bread|'), line('Bags')), page(line('Shopping'), line('Bags b')), page(line('Shopping'), line('|'), line('Bags b')));
  }
});

test('it says something else now: a new line behind it, never in between the words of somebody else', () => {
  goesTo(page(...lines('one', 'two|', 'three')), page(...lines('one b', 'somebody wrote this', 'three b')), page(...lines('one b', 'somebody wrote this', '|', 'three b')));
  goesTo(page(...lines('one', '|', 'three')), page(...lines('one b', 'somebody wrote this', 'three b')), page(...lines('one b', 'somebody wrote this', '|', 'three b')));
  goesTo(page(points('milk', '|', 'tea')), page(points('milk b', 'wine', 'tea b')), page(points('milk b', 'wine', '|', 'tea b')));
});

test('a table: the row and the column, not the next empty cell', () => {
  const rows = (...all: string[][]) => page(line('Top'), table(['Name', 'When', 'Paid'], ...all), line('End'));
  const start = rows(['Ann', '', '|'], ['Ben', '', ''], ['Cid', '', '']);
  goesTo(start, rows(['Zoe', '', ''], ['Ann', 'May', ''], ['Ben', '', ''], ['Cid', '', 'yes']), rows(['Zoe', '', ''], ['Ann', 'May', '|'], ['Ben', '', ''], ['Cid', '', 'yes']));
  goesTo(start, rows(['Ann', 'May', 'yes'], ['Ben', '', ''], ['Cid', '', 'no']), page(line('Top'), n.table.create(null, [
    ...table(['Name', 'When', 'Paid']).children,
    n.tableRow.create(null, [cell(line('Ann')), cell(line('May')), cell(line('yes'), line('|'))]),
    ...table(['Ben', '', ''], ['Cid', '', 'no']).children,
  ]), line('End')));
  // Without the row, or when another one stands there, the letters are below the table.
  goesTo(start, rows(['Ben', '', ''], ['Cid', '', 'yes']), page(...rows(['Ben', '', ''], ['Cid', '', 'yes']).children.slice(0, 2), line('|'), line('End')));
  goesTo(start, rows(['Zoe', 'June', ''], ['Ben', '', ''], ['Cid', '', 'yes']), page(...rows(['Zoe', 'June', ''], ['Ben', '', ''], ['Cid', '', 'yes']).children.slice(0, 2), line('|'), line('End')));
  // An empty row that somebody begins to fill is still the same one.
  goesTo(rows(['Ann', '', ''], ['', '|', '']), rows(['Ann', 'May', ''], ['Dan', '', '']), rows(['Ann', 'May', ''], ['Dan', '|', '']));
});

test('two places are as likely as each other: a line of its own, in neither of them', () => {
  const rows = (...all: string[][]) => page(table(['Name', 'Paid'], ...all), line('End'));
  const after = rows(['Ann x', ''], ['', ''], ['', ''], ['Ben x', '']);
  goesTo(rows(['Ann', ''], ['', '|'], ['Ben', '']), after, page(after.child(0), line('|'), line('End')));
  goesTo(page(...lines('one', '|', 'two')), page(...lines('one b', '', '', 'two b')), page(...lines('one b', '|', '', '', 'two b')));
});

test('a table: a column came or went', () => {
  const start = page(table(['Name', 'When', 'Paid'], ['Ann', '', '|'], ['Ben', 'May', '']));
  goesTo(start, page(table(['Name', 'City', 'When', 'Paid'], ['Ann', '', '', ''], ['Ben', '', 'May', 'no'])), page(table(['Name', 'City', 'When', 'Paid'], ['Ann', '', '', '|'], ['Ben', '', 'May', 'no'])));
  goesTo(start, page(table(['Name', 'Paid'], ['Ann', ''], ['Ben', 'no'])), page(table(['Name', 'Paid'], ['Ann', '|'], ['Ben', 'no'])));
  goesTo(start, page(table(['Name', 'When'], ['Ann', ''], ['Ben', 'June'])), page(table(['Name', 'When'], ['Ann', ''], ['Ben', 'June']), line('|')));
  goesTo(page(table(['a', 'b', 'c'], ['1', '|', 'much more'])), page(table(['a', 'b'], ['other', ''])), page(table(['a', 'b'], ['other', '']), line('|')));
  const uneven = (...second: string[]) => table(['Name'], second);
  goesTo(page(uneven('Ann', '|')), page(uneven('Ann', '', 'new')), page(uneven('Ann', '|', 'new')));
});

test('a table that is not one any more', () => {
  goesTo(page(table(['a', ''], ['b', '|'])), page(line('a'), line('c')), page(line('a'), line('c'), line('|')));
});

test('a line of a cell with several is gone: a new one in that cell', () => {
  const cells = (...first: PmNode[]) => page(n.table.create(null, [n.tableRow.create(null, [cell(...first), cell(line('x'))])]), line('End'));
  goesTo(cells(...lines('same', 'same|')), cells(line('same')), cells(...lines('same', '|')));
  goesTo(cells(...lines('|', 'x')), cells(line('x b')), cells(...lines('|', 'x b')));
});

test('a picture was selected: the letters get a line behind it', () => {
  const image = n.image.create();
  const from = page(line('one'), image, line('two'));
  const behind = (to: PmNode) => samePlace(from, to, from.child(0).nodeSize + 1);
  const spot = behind(page(line('one b'), image, line('two b')));
  assert.equal(spot.at, line('one b').nodeSize + 1);
  assert.equal(spot.line?.type.name, 'paragraph');
  assert.equal(behind(page(line('one b'), line('x'), line('two b'))).at, line('one b').nodeSize + line('x').nodeSize, 'the picture is not there any more');
});

test('a caret between two blocks is in no line: the letters get one of their own there', () => {
  const two = [table(['a', 'b']), table(['c', 'd'])];
  const [from, to] = [page(...two), page(line('new'), ...two)];
  const between = samePlace(from, to, two[0].nodeSize);
  assert.equal(between.at, line('new').nodeSize + two[0].nodeSize);
  assert.equal(between.line?.type.name, 'paragraph');
  const gone = samePlace(from, page(line('new'), two[1]), two[0].nodeSize);
  assert.equal(gone.at, line('new').nodeSize, 'the table above is not there any more');
  assert.equal(samePlace(page(points('a', 'b')), page(line('c')), page(points('a', 'b')).content.size).at, line('c').nodeSize, 'the list above is not there any more');
  const top = samePlace(from, to, 0);
  assert.equal(top.at, 0);
  assert.equal(top.line?.type.name, 'paragraph');
});

test('all of the page was selected: the letters are at the end of what was its last line', () => {
  const from = page(...lines('one', 'two'));
  assert.equal(samePlace(from, page(...lines('one b', 'two', 'new')), from.content.size).at, line('one b').nodeSize + 1 + 'two'.length);
});

test('a very long page is compared line by line, without a look at every pair of letters', () => {
  const many = Array.from({ length: 1_100 }, (_, i) => (i === 500 ? '|' : `line ${i}`));
  const after = many.map((words) => words.replace('|', ''));
  goesTo(page(...lines(...many)), page(...lines('line 0 b', ...after.slice(1, -1), 'x')), page(...lines('line 0 b', ...many.slice(1, -1), 'x')));
});

// Others write, add, take out and move lines at random. The line itself is never touched, so where it ends up is known.
test('random changes elsewhere: never in a line of somebody else', () => {
  let seed = 20261222;
  const below = (limit: number) => {
    seed = (Math.imul(seed, 1_103_515_245) + 12_345) & 0x7fffffff;
    return Math.floor((seed / 0x80000000) * limit);
  };
  const vocabulary = 'milk eggs bread butter tea call send offer check invoice plan book room flight'.split(' ');
  const words = () => Array.from({ length: 1 + below(4) }, () => vocabulary[below(vocabulary.length)]).join(' ');
  const some = (count: number, empty = 0) => Array.from({ length: count }, () => (below(100) < empty ? '' : words()));
  const pages = {
    paragraphs: () => page(...lines(...some(12, 30))),
    points: () => page(line(words()), points(...some(10)), line(words())),
    'to-dos': () => page(line(words()), todos(...some(10)), line(words())),
    table: () => page(line(words()), table(...Array.from({ length: 6 }, () => some(4, 40))), line(words())),
  };
  const textblocks = (doc: PmNode) => {
    const found: Array<{ node: PmNode; pos: number }> = [];
    doc.descendants((node, pos) => {
      if (node.isTextblock) found.push({ node, pos });
    });
    return found;
  };
  for (const [kind, make] of Object.entries(pages)) {
    let [right, own] = [0, 0];
    const wrong: string[] = [];
    for (let round = 0; round < 400; round += 1) {
      const before = make();
      const all = textblocks(before);
      const mine = all[below(all.length)];
      const at = mine.pos + 1 + mine.node.content.size;
      const change = new Transform(before);
      for (let i = 0; i < 3; i += 1) {
        const now = change.mapping.map(at, -1);
        const others = textblocks(change.doc).filter(({ node, pos }) => now <= pos || now > pos + node.nodeSize);
        const { node, pos } = others[below(others.length)];
        const $in = change.doc.resolve(pos);
        const whole = $in.parent.type === n.listItem ? $in.before() : pos;
        const what = kind === 'table' ? 0 : below(3);
        const unit = change.doc.nodeAt(whole)!;
        if (what === 0) change.insert(pos + 1 + node.content.size, schema.text(` ${words()}`));
        else if (what === 1) change.insert(whole, unit.type === n.listItem ? unit.type.create(null, line(words())) : unit.type.create(null, text(words())));
        else if (change.doc.resolve(whole).parent.childCount > 1) change.delete(whole, whole + unit.nodeSize);
      }
      const spot = samePlace(before, change.doc, at);
      const expected = change.mapping.map(at, -1);
      const { parent } = change.doc.resolve(spot.at);
      if (spot.line) own += 1;
      else if (spot.at === expected) right += 1;
      else if (parent.content.size) wrong.push(`${before}\n${change.doc}`);
    }
    assert.deepEqual(wrong, [], kind);
    assert.ok(right >= 390, `${kind}: ${right} of 400 in the line itself, ${own} in a line of their own`);
  }
});

test('two very long pages: nobody waits for a comparison of every line with every other, and what was typed gets a line of its own at the same height', () => {
  const many = (what: string, count: number, at: number, mine: string) => Array.from({ length: count }, (_, i) => (i === at ? mine : `${what} ${i}`));
  const after = (count: number, at: number) => many('new', count, at, 'here somebody writes again');
  const placeIn = (before: string[], now: string[]) => {
    const { doc, at } = marked(page(...lines(...before)));
    const to = page(...lines(...now));
    const spot = samePlace(doc, to, at);
    return { block: to.resolve(spot.at).index(0), isNew: spot.line !== undefined };
  };
  assert.deepEqual(placeIn(many('old', 2_000, 1_500, 'here somebody| writes'), after(2_000, 1_500)), { block: 1_500, isNew: false });
  assert.deepEqual(placeIn(many('old', 10_001, 7_000, 'here somebody| writes'), after(10_001, 7_000)), { block: 7_000, isNew: true });
  assert.deepEqual(placeIn(many('old', 25_000, 20_000, 'here somebody| writes'), after(5_000, 1_000)), { block: 5_000, isNew: true });
});
