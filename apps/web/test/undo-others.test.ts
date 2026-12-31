import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Node as PmNode } from '@tiptap/pm/model';
import { liftListItem, sinkListItem } from '@tiptap/pm/schema-list';
import { TextSelection, type EditorState, type Transaction } from '@tiptap/pm/state';
import * as Y from 'yjs';
import { turnBlockInto, turnSelectionInto, type TurnIntoId } from '../src/extensions/turn-into.ts';
import { n, people, schema, type Person } from './live-people.ts';

// Undo and redo with somebody else on the page: what they wrote stays. Alone, everything is as y-prosemirror does it.

const words = (text: string) => (text ? schema.text(text) : null);
const p = (text = '') => n.paragraph.create(null, words(text));
const h = (text: string) => n.heading.create(null, words(text));
const li = (text: string, ...more: PmNode[]) => n.listItem.create(null, [p(text), ...more]);
const ul = (...items: (string | PmNode)[]) => n.bulletList.create(null, items.map((item) => (typeof item === 'string' ? li(item) : item)));
const todos = (...items: string[]) => n.taskList.create(null, items.map((item) => n.taskItem.create(null, words(item))));
const quote = (...blocks: PmNode[]) => n.blockquote.create(null, blocks);
const toggle = (title: string, ...blocks: PmNode[]) => n.toggle.create(null, [n.toggleSummary.create(null, words(title)), n.toggleContent.create(null, blocks)]);
const image = (imageId: string) => n.image.create({ imageId });
const table = (...rows: string[][]) => n.table.create(null, rows.map((row) => n.tableRow.create(null, row.map((cell) => n.tableCell.create(null, p(cell))))));

const SHORT: Record<string, string> = { paragraph: 'p', heading: 'h', bulletList: 'ul', listItem: 'li', taskList: 'todos', taskItem: 'todo', blockquote: 'quote', toggleSummary: 'title', toggleContent: 'body', tableRow: 'row', tableCell: 'cell' };
function show(node: PmNode): string {
  if (node.isText) return node.text!;
  const inside = node.children.map(show);
  if (node.type === n.doc) return inside.join(' ');
  if (node.type === n.mention) return `@${node.attrs.label}`;
  return `${SHORT[node.type.name] ?? node.type.name}(${node.attrs.imageId ?? inside.join(node.isTextblock ? '' : ' ')})`;
}

const CASES: { name: string; start: PmNode[]; ann: PmNode[]; ben: PmNode[]; undone: string }[] = [
  {
    name: 'words in a list item that was written anew stand in a line of their own, and the old line is back',
    start: [ul('above', 'mine', 'theirs'), p('end')],
    ann: [ul('above'), p('mine'), ul('theirs'), p('end')],
    ben: [ul('above'), p('mine'), ul('theirs and more'), p('end')],
    undone: 'ul(li(p(above)) li(p(mine)) li(p(theirs))) ul(li(p( and more))) p(end)',
  },
  {
    name: 'new list items',
    start: [ul('first', 'above', 'mine', 'theirs', 'last'), p('end')],
    ann: [ul('first', 'above'), p('mine'), ul('theirs', 'last'), p('end')],
    ben: [ul('first', 'above'), p('mine'), ul('theirs', 'last', 'new 1', 'new 2'), p('end')],
    undone: 'ul(li(p(first)) li(p(above)) li(p(mine)) li(p(theirs)) li(p(last))) ul(li(p(new 1)) li(p(new 2))) p(end)',
  },
  {
    name: 'a list under a list item: the item keeps its first line, empty',
    start: [ul('above', 'mine', 'theirs'), p('end')],
    ann: [ul('above'), p('mine'), ul('theirs'), p('end')],
    ben: [ul('above'), p('mine'), ul(li('theirs', ul('under it'))), p('end')],
    undone: 'ul(li(p(above)) li(p(mine)) li(p(theirs))) ul(li(p() ul(li(p(under it))))) p(end)',
  },
  {
    name: 'words in the line that was taken out',
    start: [ul('above', 'mine', 'theirs'), p('end')],
    ann: [ul('above'), p('mine'), ul('theirs'), p('end')],
    ben: [ul('above'), p('mine and more'), ul('theirs'), p('end')],
    undone: 'ul(li(p(above)) li(p(mine)) li(p(theirs))) p( and more) p(end)',
  },
  {
    name: 'words in the title of a toggle that a line became: it keeps its body, empty',
    start: [p('mine'), p('end')],
    ann: [toggle('mine', p()), p('end')],
    ben: [toggle('mine and more', p()), p('end')],
    undone: 'toggle(title( and more) body(p())) p(mine) p(end)',
  },
  {
    name: 'words in the body of a toggle: it keeps its title, empty',
    start: [p('mine'), p('end')],
    ann: [toggle('mine', p()), p('end')],
    ben: [toggle('mine', p('the body')), p('end')],
    undone: 'toggle(title() body(p(the body))) p(mine) p(end)',
  },
  {
    name: 'a picture and nothing else',
    start: [p('one'), p('end')],
    ann: [quote(p('one')), p('end')],
    ben: [quote(p('one'), image('theirs')), p('end')],
    undone: 'quote(image(theirs)) p(one) p(end)',
  },
  {
    name: 'a mention and nothing else',
    start: [p(), p('end')],
    ann: [quote(p()), p('end')],
    ben: [quote(n.paragraph.create(null, n.mention.create({ label: 'Ann' }))), p('end')],
    undone: 'quote(p(@Ann)) p() p(end)',
  },
  {
    name: 'words around a mention that was put into an old line: only the mention goes',
    start: [p('one'), p('end')],
    ann: [n.paragraph.create(null, [schema.text('one'), n.mention.create({ label: 'Ann' })]), p('end')],
    ben: [n.paragraph.create(null, [schema.text('one'), n.mention.create({ label: 'Ann' }), schema.text(' two')]), p('end')],
    undone: 'p(one two) p(end)',
  },
  {
    name: 'words in one cell of a new table: its row keeps its cells, the other row goes',
    start: [p('end')],
    ann: [table(['a', 'b'], ['c', 'd']), p('end')],
    ben: [table(['a', 'b'], ['c', 'd theirs']), p('end')],
    undone: 'table(row(cell(p()) cell(p( theirs)))) p(end)',
  },
  {
    name: 'words in one cell of a new row: the row stays as long as the others',
    start: [table(['a', 'b'], ['c', 'd']), p('end')],
    ann: [table(['a', 'b'], ['', ''], ['c', 'd']), p('end')],
    ben: [table(['a', 'b'], ['', 'theirs'], ['c', 'd']), p('end')],
    undone: 'table(row(cell(p(a)) cell(p(b))) row(cell(p()) cell(p(theirs))) row(cell(p(c)) cell(p(d)))) p(end)',
  },
  {
    name: 'words in one cell of a new column: the column stays in every row',
    start: [table(['a', 'b'], ['c', 'd']), p('end')],
    ann: [table(['a', 'new', 'b'], ['c', '', 'd']), p('end')],
    ben: [table(['a', 'new', 'b'], ['c', 'theirs', 'd']), p('end')],
    undone: 'table(row(cell(p(a)) cell(p()) cell(p(b))) row(cell(p(c)) cell(p(theirs)) cell(p(d)))) p(end)',
  },
  {
    name: 'words in one new row, and nothing in the other one: only that goes',
    start: [table(['a']), p('end')],
    ann: [table(['a'], ['one'], ['two']), p('end')],
    ben: [table(['a'], ['one'], ['two theirs']), p('end')],
    undone: 'table(row(cell(p(a))) row(cell(p( theirs)))) p(end)',
  },
  {
    name: 'two tables with a new column: only the one that they wrote in keeps it',
    start: [table(['a'], ['b']), table(['c']), p('end')],
    ann: [table(['a', ''], ['b', '']), table(['c', 'd']), p('end')],
    ben: [table(['a', ''], ['b', '']), table(['c', 'd theirs']), p('end')],
    undone: 'table(row(cell(p(a))) row(cell(p(b)))) table(row(cell(p(c)) cell(p( theirs)))) p(end)',
  },
  {
    name: 'a list under an item with more in it: only the first line, which it needs, stays with it',
    start: [p('end')],
    ann: [ul(li('mine', quote(p('mine too')))), p('end')],
    ben: [ul(li('mine', quote(p('mine too')), ul('theirs'))), p('end')],
    undone: 'ul(li(p() ul(li(p(theirs))))) p(end)',
  },
  {
    name: 'nothing of theirs in it: gone in full',
    start: [ul('above', 'mine', 'theirs'), p('end')],
    ann: [ul('above'), p('mine'), ul('theirs'), p('end')],
    ben: [ul('above'), p('mine'), ul('theirs'), p('end, and more')],
    undone: 'ul(li(p(above)) li(p(mine)) li(p(theirs))) p(end, and more)',
  },
];

for (const { name, start, ann: change, ben: since, undone } of CASES) {
  test(`undo leaves what somebody else has written since: ${name}`, () => {
    const { all: [ann, ben], sync } = people(2, start);
    const now = () => (sync(), show(ben.state.doc));
    ann.write(...change);
    sync();
    ben.write(...since);
    const before = now();
    ann.undo.undo();
    assert.equal(now(), undone);
    ann.undo.redo();
    assert.equal(now(), before, 'redone');
    ann.undo.undo();
    assert.equal(now(), undone, 'and once more');
  });
}

test('undo in the list that was split: words that were written since anywhere in it are never lost, and nothing is there twice', () => {
  for (const size of [3, 6, 7]) {
    for (let out = 2; out < size; out++) {
      for (let first = 1; first <= size; first++) {
        for (let later = 1; later <= size; later++) {
          if (first === out || later === out) continue;
          const names = Array.from({ length: size }, (_, i) => `item ${i + 1}`);
          const { all: [ann, ben], sync } = people(2, [ul(...names), p('end')]);
          const lines = () => {
            sync();
            const found: string[] = [];
            ben.state.doc.descendants((node) => void (node.isTextblock && found.push(node.textContent)));
            return found;
          };
          ben.goTo(`item ${first}`);
          sync();
          ann.write(ul(...names.slice(0, out - 1)), p(names[out - 1]), ul(...names.slice(out)), p('end'));
          sync();
          ben.goTo(`item ${later}`);
          ben.type(' later');
          const parted = lines();
          ann.undo.undo();
          const after = lines();
          const label = `item ${out} of ${size} taken out, the other one in item ${first} and then ${later}`;
          const inLine = names.map((name, i) => (i + 1 === later ? `${name} later` : name));
          const beside = after.filter((line) => line !== ' later');
          assert.deepEqual(after.includes(' later') ? beside : after, [...(after.includes(' later') ? names : inLine), 'end'], label);
          ann.undo.redo();
          assert.deepEqual(lines(), parted, `${label}: redone`);
        }
      }
    }
  }
});

test('a block that stays is the block it was: its level, its tick, its number', () => {
  const attributes = [n.heading.create({ level: 3, collapsible: true }, words('mine')), n.taskList.create(null, n.taskItem.create({ checked: true, indent: 2 }, words('mine'))), n.orderedList.create({ start: 7 }, li('mine'))];
  for (const block of attributes) {
    const { all: [ann, ben], sync } = people(2, [p('mine'), p('end')]);
    ann.write(block, p('end'));
    sync();
    ben.goTo('mine');
    ben.type(' and more');
    sync();
    const before = ben.state.doc;
    ann.undo.undo();
    sync();
    const undone = ben.state.doc;
    const kept = undone.children.find((child) => child.type === block.type)!;
    assert.equal(kept.textContent, ' and more');
    assert.deepEqual([kept.attrs, kept.firstChild!.attrs], [block.attrs, block.firstChild!.attrs]);
    ann.undo.redo();
    sync();
    assert.ok(ben.state.doc.eq(before), 'redone');
    ann.undo.undo();
    sync();
    assert.ok(ben.state.doc.eq(undone), 'and once more');
  }
});

test('undoing only an attribute, in a block where somebody else has written since, takes it back', () => {
  const { all: [ann, ben], sync } = people(2, [p('end')]);
  ann.write(n.heading.create({ level: 2 }, words('mine')), p('end'));
  ann.write(n.heading.create({ level: 3 }, words('mine')), p('end'));
  sync();
  ben.goTo('mine');
  ben.type(' and more');
  sync();
  ann.undo.undo();
  sync();
  assert.equal(ben.state.doc.firstChild!.attrs.level, 2);
  assert.equal(ben.state.doc.firstChild!.textContent, 'mine and more');
});

test('undo leaves nothing behind where somebody else wrote and took it away again, or made words bold', () => {
  const { all: [ann, ben], sync } = people(2, [ul('above', 'mine', 'theirs'), p('end')]);
  ann.write(ul('above'), p('mine'), ul('theirs'), p('end'));
  sync();
  ben.goTo('theirs');
  ben.type(' and more');
  sync();
  const { head } = ben.state.selection;
  ben.dispatch(ben.state.tr.delete(head - 9, head).addMark(head - 15, head - 9, schema.marks.bold.create()));
  sync();
  ann.undo.undo();
  sync();
  assert.equal(show(ben.state.doc), 'ul(li(p(above)) li(p(mine)) li(p(theirs))) p(end)');
});

test('a block that somebody else wrote in keeps its last line, although that is new and everything old was taken away', () => {
  const { all: [ann, ben], sync } = people(2, [toggle('title', p('old')), p('end')]);
  ann.write(toggle('title', p('old'), p('new')), p('end'));
  sync();
  ben.write(toggle('title', p('new')), p('end'));
  sync();
  ann.undo.undo();
  sync();
  assert.equal(show(ben.state.doc), 'toggle(title(title) body(p())) p(end)');
});

test('a block that was taken away and brought back is still the one that this person wrote', () => {
  const { all: [ann, ben], sync } = people(2, [p('end')]);
  ann.write(ul('mine'), p('end'));
  ann.write(p('end'));
  ann.undo.undo();
  sync();
  ben.goTo('mine');
  ben.type(' and more');
  sync();
  ann.undo.undo();
  sync();
  assert.equal(show(ben.state.doc), 'ul(li(p( and more))) p(end)');
});

test('undo after undo: what somebody else wrote in between stays, also in a block that was taken away and brought back', () => {
  const { all: [ann, ben], sync } = people(2, [p('mine'), p('end')]);
  ann.write(ul('mine'), p('end'));
  sync();
  for (const word of [' one', ' two']) {
    ben.goTo(ben.state.doc.firstChild!.textContent);
    ben.type(word);
    sync();
    ann.write(h(`${ann.state.doc.firstChild!.textContent}`), p('end'));
    ann.undo.undo();
    sync();
  }
  assert.equal(show(ben.state.doc), 'ul(li(p(mine one two))) p(end)');
  ann.undo.undo();
  sync();
  assert.equal(show(ben.state.doc), 'ul(li(p( one two))) p(mine) p(end)');
  ann.undo.redo();
  sync();
  assert.equal(show(ben.state.doc), 'ul(li(p(mine one two))) p(end)');
});

test('and only what they wrote last, in the latest copy of the block', () => {
  const { all: [ann, ben], sync } = people(2, [p('end')]);
  ann.write(ul('mine'), p('end'));
  const thereAndBack = () => {
    ann.write(p('end'));
    ann.undo.undo();
    sync();
  };
  thereAndBack();
  ben.goTo('mine');
  ben.type(' theirs');
  sync();
  thereAndBack();
  ann.undo.undo();
  sync();
  assert.equal(show(ben.state.doc), 'ul(li(p( theirs))) p(end)');
});

test('a line that was brought back and that somebody else wrote in the middle of leaves nothing of it twice', () => {
  const { all: [ann, ben], sync } = people(2, [p('one two'), p('end')]);
  ann.write(quote(p('one two')), p('end'));
  ann.write(h('one two'), p('end'));
  ann.undo.undo();
  sync();
  ben.goTo('one two');
  ben.goTo(ben.state.selection.head - 4);
  ben.type('-half');
  sync();
  ann.undo.undo();
  sync();
  assert.equal(show(ben.state.doc), 'quote(p(-half)) p(one two) p(end)');
});

test('a line that was brought back twice, and that somebody else has taken away since, is nothing to undo any more', () => {
  const { all: [ann, ben], sync } = people(2, [p('end')]);
  ann.write(ul('one two'), p('mine'), p('end'));
  const thereAndBack = () => {
    ann.write(p('mine'), p('end'));
    ann.undo.undo();
    sync();
  };
  thereAndBack();
  ben.goTo('one two');
  ben.dispatch(ben.state.tr.insertText('-half', ben.state.selection.head - 4));
  sync();
  thereAndBack();
  ben.dispatch(ben.state.tr.delete(0, ben.state.doc.firstChild!.nodeSize));
  sync();
  ann.undo.undo();
  sync();
  assert.equal(show(ben.state.doc), 'p(end)');
});

test('undoing only words, in a line that was brought back, takes nothing of what somebody else wrote right behind them', () => {
  const { all: [ann, ben], sync } = people(2, [p('one'), p('end')]);
  ann.goTo('one');
  ann.type(' mine');
  sync();
  ben.goTo('one mine');
  ben.type(' theirs');
  sync();
  ann.write(h('one mine theirs'), p('end'));
  ann.undo.undo();
  ann.undo.undo();
  sync();
  assert.equal(show(ben.state.doc), 'p(one theirs) p(end)');
});

test('and what somebody else wrote there and this person has taken away for good does not keep the block', () => {
  const { all: [ann, ben], sync } = people(2, [p('end')]);
  ann.write(ul('mine'), p('end'));
  sync();
  ben.goTo('mine');
  ben.type(' and more');
  sync();
  ann.write(p('end'));
  ann.undo.undo();
  ann.edit('mine and more', (state) => state.tr.delete(state.selection.from + 4, state.selection.to).setMeta('addToHistory', false));
  ann.undo.undo();
  sync();
  assert.equal(show(ben.state.doc), 'p(end)');
});

test('several undos: each asks again what is in a block by then', () => {
  const { all: [ann, ben], sync } = people(2, [p('end')]);
  ann.write(ul('one'), p('end'));
  ann.write(ul('one', 'two'), p('end'));
  ann.undo.undo();
  sync();
  ben.goTo('one');
  ben.type(' and more');
  sync();
  ann.undo.undo();
  sync();
  assert.equal(show(ben.state.doc), 'ul(li(p( and more))) p(end)');
});

test('a change that the editor keeps out of the undo stays out of it', () => {
  const { all: [ann] } = people(1, [p('one'), p('end')]);
  ann.dispatch(ann.state.tr.insertText('not mine ', 1).setMeta('addToHistory', false));
  assert.ok(ann.undo.undo() === null);
  assert.equal(show(ann.state.doc), 'p(not mine one) p(end)');
});

// The same changes at random, with the editor's own commands: every run can be repeated by its number.
function random(seed: number): (below: number) => number {
  let s = Math.imul(seed, 2654435761) >>> 0;
  return (below) => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
}
const INTO: TurnIntoId[] = ['paragraph', 'h2', 'bulletList', 'taskList', 'orderedList', 'toggle', 'callout', 'blockquote'];
/** One change of a page, or null when what came up is not possible there. */
function change(state: EditorState, r: (below: number) => number, word: () => string, kinds: number): Transaction | null {
  const lines: { from: number; to: number }[] = [];
  state.doc.descendants((node, pos) => void (node.isTextblock && lines.push({ from: pos + 1, to: pos + 1 + node.content.size })));
  if (lines.length === 0) return null;
  const { from, to } = lines[r(lines.length)];
  const $from = state.doc.resolve(from);
  let tr = state.tr;
  const into = INTO[r(INTO.length)];
  const items = () => Array.from({ length: 1 + r(4) }, word);
  const kind = r(kinds);
  if (kind <= 1) tr.insertText(word(), from + r(to - from + 1));
  else if (kind === 2) turnBlockInto(tr, into, $from.before(1));
  else if (kind === 3) turnSelectionInto(tr.setSelection(TextSelection.create(state.doc, from, to)), into, { list: () => {}, quote: () => {} });
  else if (kind === 4) (r(2) ? liftListItem : sinkListItem)(n.listItem)(state.apply(tr.setSelection(TextSelection.create(state.doc, from, to))), (lifted) => (tr = state.tr.replaceWith(0, state.doc.content.size, lifted.doc.content)));
  else if (kind === 5) tr.insert($from.after(1), [ul(...items()), todos(...items()), toggle(word(), image(word()), p()), table([word(), ''], [word(), word()]), image(word()), n.codeBlock.create(null, words(word())), quote(p(word()), ul(...items()), image(word())), n.callout.create(null, words(word()))][r(8)]);
  else if (kind === 6 && $from.parent.type !== n.codeBlock) tr.insert(from + r(to - from + 1), n.mention.create({ label: word() }));
  else if (kind === 7) tr.delete(from + r(to - from + 1), to);
  else if (kind === 8 && $from.parent.type === n.paragraph) tr.insert(from, state.schema.text(word())).split(from + 1);
  else if (kind === 9 && state.doc.childCount > 1) tr.delete($from.before(1), $from.after(1));
  return tr.docChanged ? tr : null;
}
const start = (r: (below: number) => number, word: () => string) => Array.from({ length: 1 + r(3) }, () => [p(word()), ul(word(), word(), word()), todos(word(), word(), word(), word()), toggle(word(), p(word()))][r(4)]);
const counter = (of: string) => {
  let count = 0;
  return () => `${of}${count++}`;
};
const step = (person: Person, tr: Transaction | null) => {
  if (!tr) return;
  person.undo.stopCapturing();
  person.dispatch(tr);
  let line = -1;
  person.state.doc.descendants((node, pos) => void (line === -1 && node.isTextblock && (line = pos + 1)));
  if (line !== -1) person.dispatch(person.state.tr.setSelection(TextSelection.create(person.state.doc, line)));
};

test('alone, undo and redo write the same live document as they always did, to the byte', () => {
  // The last three are runs in which y-prosemirror leaves something behind: so does this undo, for somebody alone.
  for (const seed of [...Array.from({ length: 400 }, (_, i) => i + 1), 5919, 6585, 7803]) {
    const runs = [false, true].map((asBefore) => {
      const [r, word] = [random(seed), counter('w')];
      const { all: [ann] } = people(1, start(r, word), asBefore);
      return Array.from({ length: 12 }, () => {
        const what = r(5);
        if (what === 3) ann.undo.undo();
        else if (what === 4) ann.undo.redo();
        else step(ann, change(ann.state, r, word, 10));
        return Y.encodeStateAsUpdate(ann.doc);
      });
    });
    assert.equal(runs[0].length, runs[1].length);
    const differs = runs[0].findIndex((bytes, step) => Buffer.compare(bytes, runs[1][step]) !== 0);
    assert.equal(differs, -1, `run ${seed}: the first step that is not the same`);
  }
});

test('with somebody else on the page, no undo or redo takes away anything that they have written', () => {
  let undone = 0;
  for (let seed = 1; seed <= 400; seed++) {
    // Whatever Ben writes is a sign of its own, so that each can be found again wherever it was written.
    let signs = 0;
    const theirs = () => String.fromCodePoint(0x4e00 + signs++);
    const [r, mine] = [random(seed), counter('a')];
    const { all: [ann, ben], sync } = people(2, start(r, counter('w')));
    for (let i = 0; i < 12; i++) {
      const what = r(5);
      if (what === 0) step(ann, change(ann.state, r, mine, 7));
      else if (what <= 2) step(ben, change(ben.state, r, theirs, 2));
      else undone += (what === 3 ? ann.undo.undo() : ann.undo.redo()) ? 1 : 0;
      sync();
      const { textContent } = ben.state.doc;
      for (let sign = 0; sign < signs; sign++) assert.equal(textContent.split(String.fromCodePoint(0x4e00 + sign)).length, 2, `run ${seed}: sign ${sign} is there once: ${show(ben.state.doc)}`);
    }
  }
  assert.ok(undone > 500, `${undone} steps were undone or redone`);
});
