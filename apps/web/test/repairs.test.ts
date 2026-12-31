import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Node as PmNode } from '@tiptap/pm/model';
import { ySyncPluginKey } from 'y-prosemirror';
import * as Y from 'yjs';
import { Repairs } from '../src/editor/collab/repairs.ts';
import { KeepPlaces } from '../src/editor/collab/keep-place.ts';
import { end, n, p, people, schema, type Person } from './live-people.ts';

// A table in which one row comes out shorter than the others, because two people changed it. The editor makes the last cell
// of a short row wider by itself. A number behind a cell says over how many columns it goes.

const cell = (text: string) => n.tableCell.create(null, text ? p(text) : n.paragraph.create());
const table = (...rows: string[][]) => n.table.create(null, rows.map((row) => n.tableRow.create(null, row.map(cell))));
const show = ({ state: { doc } }: Person): string =>
  doc.firstChild!.children.map((row) => row.children.map((one) => one.textContent + ((one.attrs.colspan as number) > 1 ? one.attrs.colspan : '')).join(' ')).join(' / ');

/** The page with a cell more, or one less, at the end of each row. */
const column = (person: Person, change: (row: PmNode) => PmNode[]) => {
  person.undo.stopCapturing();
  const [first, ...rest] = person.state.doc.children;
  person.dispatch(person.state.tr.replaceWith(0, person.state.doc.content.size, [n.table.create(null, first.children.map((row) => n.tableRow.create(null, change(row)))), ...rest]));
};

/** Ann types in two cells and adds a column, and Ben adds a row with three cells. */
function annAndBen() {
  const { all: [ann, ben], sync } = people(2, [table(['a', 'b'], ['c', 'd']), end()]);
  ann.edit('a', (state) => state.tr.insertText('ax'));
  ann.edit('c', (state) => state.tr.insertText('cy'));
  column(ann, (row) => [...row.children, cell('+')]);
  sync();
  const rows = ben.state.doc.firstChild!;
  ben.undo.stopCapturing();
  ben.dispatch(ben.state.tr.insert(1 + rows.content.size, n.tableRow.create(null, [cell('e'), cell('f'), cell('g')])));
  ben.undo.stopCapturing();
  sync();
  assert.equal(show(ann), 'ax b + / cy d + / e f g');
  return { ann, ben, sync };
}

for (const stays of [false, true]) {
  test(`undo goes on, and redo too, after a repair: the other person ${stays ? 'is still there' : 'has left'}`, () => {
    const { ann, sync } = annAndBen();
    const wait = () => (stays ? sync() : ann.cursorMoved());
    const seen = [show(ann)];
    for (let i = 0; i < 3; i++) {
      ann.undo.undo();
      wait();
      seen.push(show(ann));
    }
    assert.deepEqual(seen.slice(1), ['ax b2 / cy d2 / e f g', 'ax b2 / c d2 / e f g', 'a b2 / c d2 / e f g']);
    assert.equal(ann.undo.undoStack.length, 0);
    for (let i = 0; i < 3; i++) {
      ann.undo.redo();
      wait();
    }
    assert.equal(show(ann).replace(/\d/g, ''), seen[0], 'everything is back');
    assert.equal(ann.undo.redoStack.length, 0);
  });
}

test("a repair in somebody else's change is no step of the undo, and does not wipe out the redo", () => {
  const { ann, ben, sync } = annAndBen();
  ben.goTo('e');
  ben.type('1');
  ben.undo.undo();
  const [undo, redo] = [ben.undo.undoStack.length, ben.undo.redoStack.length];
  assert.equal(redo, 1);
  ann.undo.undo();
  sync();
  assert.equal(show(ben), 'ax b2 / cy d2 / e f g');
  assert.deepEqual([ben.undo.undoStack.length, ben.undo.redoStack.length], [undo, redo]);
});

const OWN: Record<string, { change: (person: Person) => void; after: string; undone: string }> = {
  'a letter': { change: (ben) => ben.type('!'), after: 'ax b2 / cy d2 / e! f g', undone: 'ax b2 / cy d2 / e f g' },
  'a paste over several cells': {
    change: (ben) => ben.dispatch(ben.state.tr.replaceWith(0, ben.state.doc.firstChild!.nodeSize, table(['1', '2', '3', '4'], ['5'])).setMeta('paste', true)),
    after: '1 2 3 4 / 54',
    undone: 'ax b2 / cy d2 / e f g',
  },
  'a change that is repaired itself': {
    change: (ben) => ben.dispatch(ben.state.tr.insert(1, n.tableRow.create(null, [cell('new')]))),
    after: 'new3 / ax b2 / cy d2 / e f g',
    undone: 'ax b2 / cy d2 / e f g',
  },
};
for (const [name, { change, after, undone }] of Object.entries(OWN)) {
  test(`${name}, as the very next thing after a change that was repaired, is a step of the undo, and the repair is not`, () => {
    const { ann, ben, sync } = annAndBen();
    ben.goTo('e');
    ben.undo.stopCapturing();
    const steps = ben.undo.undoStack.length;
    ann.undo.undo();
    ben.catchUp(ann);
    assert.equal(show(ben), 'ax b2 / cy d2 / e f g');
    change(ben);
    assert.equal(ben.undo.undoStack.length, steps + 1);
    sync();
    assert.equal(show(ann), after);
    ben.undo.undo();
    sync();
    assert.equal(show(ann), undone);
    ben.undo.redo();
    sync();
    assert.equal(show(ann), after);
  });
}

test('a change made while a repaired change is still being taken in is a step of the undo, and the repair is not', () => {
  const { ann, ben, sync } = annAndBen();
  ben.goTo('e');
  ben.undo.stopCapturing();
  const steps = ben.undo.undoStack.length;
  ann.undo.undo();
  ben.meanwhile = () => ben.type('!');
  ben.catchUp(ann);
  assert.equal(show(ben), 'ax b2 / cy d2 / e! f g');
  sync();
  assert.equal(ben.undo.undoStack.length, steps + 1);
  assert.equal(show(ann), 'ax b2 / cy d2 / e! f g');
  ben.undo.undo();
  sync();
  assert.equal(show(ann), 'ax b2 / cy d2 / e f g');
});

test('a page that needs no repair is neither written nor compared when something arrives', () => {
  const { all: [ann, ben], sync } = people(2, [table(['a', 'b'], ['c', 'd']), end()]);
  let looked = 0;
  ben.doc.on('afterTransaction', ({ origin, meta }: Y.Transaction) => void (origin === ySyncPluginKey && meta.get('addToHistory') === false && looked++));
  ann.goTo('a');
  for (const letter of 'letters') {
    ann.type(letter);
    sync();
  }
  assert.equal(looked, 0);
});

test('five people get the same uneven table: each writes the repair once at most, the page holds it once and stops growing', () => {
  const { all, sync } = people(5, [table(['a', 'b'], ['c', 'd']), end()]);
  const [ann, ben] = all;
  column(ann, (row) => [...row.children, cell('+')]);
  ben.dispatch(ben.state.tr.insert(1, n.tableRow.create(null, [cell('e'), cell('f')])));
  const written = all.map(() => 0);
  all.forEach((person, i) => person.doc.on('update', (_update: Uint8Array, origin: unknown) => void (origin !== 'remote' && written[i]++)));
  for (const person of all) [ann, ben].forEach((from) => person.catchUp(from));
  for (const person of all) person.cursorMoved();
  assert.deepEqual(written, [1, 1, 1, 1, 1]);
  sync();
  const size = () => Y.encodeStateAsUpdate(ann.doc).length;
  const once = size();
  for (let i = 0; i < 10; i++) sync();
  assert.equal(size(), once);
  assert.deepEqual(written, [1, 1, 1, 1, 1]);
  for (const person of all) assert.equal(show(person), 'e f2 / a b + / c d +');
});

/** Draws a number below `below`: the same ones for the same seed. */
function randomFrom(seed: number): (below: number) => number {
  let state = Math.imul(seed, 0x9e3779b1);
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    const mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
  };
}

test('whatever two people do in a table, every own change can be undone and redone, and nothing of the other one goes', () => {
  let repaired = 0;
  for (let seed = 1; seed <= 300; seed++) {
    const random = randomFrom(seed);
    const { all, sync } = people(2, [table(['a', 'b'], ['c', 'd']), end()]);
    const [ann, ben] = all;
    const letters: string[][] = [[], []];
    const act = (who: number) => {
      const person = all[who];
      person.undo.stopCapturing();
      const steps = person.undo.undoStack.length;
      const what = random(4);
      if (what === 0) column(person, (row) => [...row.children, cell('')]);
      else if (what === 1) {
        const width = person.state.doc.firstChild!.firstChild!.childCount;
        person.dispatch(person.state.tr.insert(1, n.tableRow.create(null, Array.from({ length: width }, () => cell('')))));
      } else {
        const letter = String.fromCharCode(0x4e00 + letters[0].length * 2 + letters[1].length * 2 + who);
        letters[who].push(letter);
        const lines: number[] = [];
        person.state.doc.descendants((node, pos) => void (node.isTextblock && lines.push(pos + 1)));
        person.goTo(lines[random(lines.length)]);
        person.type(letter);
      }
      assert.equal(person.undo.undoStack.length, steps + 1, `seed ${seed}: a step of the undo`);
    };
    const settle = () => {
      sync();
      if (show(ann).includes('2')) repaired++;
    };
    const has = (list: string[]) => list.filter((letter) => ann.state.doc.textContent.split(letter).length === 2).length;
    for (let i = 0; i < 10; i++) {
      act(random(2));
      if (random(2)) settle();
      if (random(4) === 0) {
        settle();
        ann.undo.undo();
        settle();
        ann.undo.redo();
        settle();
      }
    }
    settle();
    const page = show(ann);
    const mine = has(letters[0]);
    let steps = 0;
    for (; ann.undo.undoStack.length > 0; steps++) {
      assert.ok(steps < 20, `seed ${seed}: the undo comes to an end`);
      ann.undo.undo();
      settle();
    }
    assert.equal(has(letters[0]), 0, `seed ${seed}: all of the own letters are undone`);
    assert.equal(has(letters[1]), letters[1].length, `seed ${seed}: none of the other one's`);
    while (ann.undo.redoStack.length > 0) {
      ann.undo.redo();
      settle();
    }
    assert.equal(has(letters[0]), mine, `seed ${seed}: all of the own letters are back`);
    assert.equal(has(letters[1]), letters[1].length, `seed ${seed}: and the other one's are there, ${page}`);
    assert.equal(ben.state.doc.textContent, ann.state.doc.textContent);
  }
  assert.ok(repaired > 100, `${repaired} repairs`);
});

test('in the editor it comes before everything else that writes into the live document', () => {
  assert.ok(Repairs.config.priority! > KeepPlaces.config.priority!);
  assert.ok(schema.nodes.table);
});
