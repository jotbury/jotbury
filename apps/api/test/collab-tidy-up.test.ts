// Yjs tidies a document up after every change; tidyUp does it first, much faster on long pages (review 2026-12-22, LE-2).
// It touches everybody's text, so it is held against Yjs itself: the same edits, the same document to the last byte.
import { isDeepStrictEqual } from 'node:util';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as Y from 'yjs';
import { takeIn } from '../src/collab/take-in.ts';
import { tidyUp } from '../src/collab/tidy-up.ts';
import { cpuMs, slowness } from '../src/collab/work-limit.ts';
import { paragraph } from './helpers/collab-room.ts';

/** Random, but the same each time it is run with this seed. */
function chance(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
}

const rootOf = (doc: Y.Doc) => doc.getXmlFragment('default');
const textIn = (root: Y.XmlFragment, i: number) => (root.get(i) as Y.XmlElement).get(0) as Y.XmlText;

/** One thing that somebody does on a page. */
function edit(doc: Y.Doc, undo: Y.UndoManager, pick: (below: number) => number): void {
  const root = rootOf(doc);
  const lines = root.length;
  const at = pick(lines || 1);
  const some = Math.min(lines - at, 1 + pick(12));
  const kind = lines < 5 ? 0 : pick(10);
  if (kind === 0) root.insert(at, Array.from({ length: 1 + pick(20) }, (_, i) => paragraph(`line ${i}`)));
  else if (kind === 1) root.delete(at, some);
  else if (kind === 2) {
    // Another type for some lines, as the editor does it: each is taken out and a new one put in.
    for (let i = at; i < at + some; i++) {
      root.delete(i, 1);
      const heading = new Y.XmlElement('heading');
      heading.setAttribute('level', '2');
      heading.insert(0, [new Y.XmlText(`heading ${i}`)]);
      root.insert(i, [heading]);
    }
  } else if (kind === 3) for (let i = lines - 1; i >= 0; i -= 2) root.delete(i, 1);
  else if (kind === 4) for (let i = at; i < at + some; i++) (root.get(i) as Y.XmlElement).setAttribute('indent', String(pick(3)));
  else if (kind === 5) textIn(root, at).format(0, 3, { bold: pick(2) ? true : null });
  else if (kind === 6) textIn(root, at).delete(0, pick(3));
  else if (kind === 7) for (const letter of 'typed') textIn(root, at).insert(pick(2), letter);
  else if (kind === 8) undo.undo();
  else undo.redo();
}

/** Everything that Yjs keeps of a document, piece by piece. */
const pieces = (doc: Y.Doc) =>
  [...doc.store.clients].map(([id, structs]) => [id, structs.map((s) => [s.constructor.name, s.id.clock, s.length, s.deleted, s instanceof Y.Item ? s.content.constructor.name : ''])]);

const sameBytes = (a: Y.Doc, b: Y.Doc) => Buffer.from(Y.encodeStateAsUpdate(a)).equals(Y.encodeStateAsUpdate(b));

function expectSame(tidied: Y.Doc, plain: Y.Doc, what: string): void {
  assert.ok(sameBytes(tidied, plain), what);
  assert.ok(isDeepStrictEqual(pieces(tidied), pieces(plain)), what); // yes or no: a difference would fill the memory
  assert.ok(rootOf(tidied).toString() === rootOf(plain).toString(), what);
}

/** What three people do at the same time, round after round, goes into a document that is tidied up and into one that is not. */
function expectSameHistories(seeds: number, rounds: number, act: (person: { doc: Y.Doc; undo: Y.UndoManager }, pick: (below: number) => number) => void) {
  const seen = { done: 0, left: 0 };
  for (let seed = 1; seed <= seeds; seed++) {
    const pick = chance(seed);
    const people = [1, 2, 3].map((id) => {
      const doc = new Y.Doc();
      doc.clientID = id * 1000 + seed;
      return { doc, undo: new Y.UndoManager(rootOf(doc), { captureTimeout: 0, trackedOrigins: new Set(['typed']) }), sent: Y.encodeStateVector(doc) };
    });
    const plain = new Y.Doc();
    const tidied = new Y.Doc();
    tidied.on('afterTransaction', (transaction) => {
      if (transaction._needFormattingCleanup) seen.left += 1;
      else if (transaction.deleteSet.clients.size > 0) seen.done += 1;
      tidyUp(transaction);
    });
    for (let round = 0; round < rounds; round++) {
      for (const person of round === 0 ? people.slice(0, 1) : people) act(person, pick);
      for (const person of people) {
        const update = Y.encodeStateAsUpdate(person.doc, person.sent);
        person.sent = Y.encodeStateVector(person.doc);
        for (const doc of [plain, tidied]) Y.applyUpdate(doc, update, 'server');
        expectSame(tidied, plain, `seed ${seed}, round ${round}`);
        for (const other of people) if (other !== person) Y.applyUpdate(other.doc, update, 'server');
      }
    }
  }
  return seen;
}

test('a document that is tidied up is the one that Yjs makes, byte for byte, whatever people do', () => {
  const { done, left } = expectSameHistories(150, 12, ({ doc, undo }, pick) => {
    doc.transact(() => {
      for (let n = 1 + pick(4); n > 0; n--) if (pick(9) > 1) edit(doc, undo, (below) => (below === 10 ? pick(8) : pick(below)));
    }, 'typed');
    if (pick(4) === 0) edit(doc, undo, (below) => (below === 10 ? 8 + pick(2) : pick(below)));
  });
  assert.ok(done > 500 && left > 50, `${done} changes tidied up, ${left} left to Yjs`);
});

test('the same when several people make the same few words bold, and not bold, and change them', () => {
  const { left } = expectSameHistories(400, 7, ({ doc }, pick) => {
    const root = rootOf(doc);
    if (root.length === 0) return root.insert(0, [paragraph('abcdefgh')]);
    const text = textIn(root, 0);
    doc.transact(() => {
      for (let n = 1 + pick(3); n > 0; n--) {
        const at = pick(text.length || 1);
        const some = Math.min(text.length - at, 1 + pick(4));
        const kind = pick(4);
        if (kind === 0) text.insert(at, 'xy');
        else if (kind === 1) text.delete(at, some);
        else text.format(at, some, { bold: pick(2) ? true : null });
      }
    });
  });
  assert.ok(left > 1_000, `${left} changes left to Yjs`);
});

test('an attribute that was set and taken away again, and is then set anew', () => {
  const author = new Y.Doc();
  const [plain, tidied] = [new Y.Doc(), new Y.Doc()];
  tidied.on('afterTransaction', tidyUp);
  let sent = Y.encodeStateVector(author);
  const heading = new Y.XmlElement('heading');
  rootOf(author).insert(0, [heading]);
  for (const levels of [['1', '2'], [null], ['3']]) {
    for (const level of levels) level === null ? heading.removeAttribute('level') : heading.setAttribute('level', level);
    const update = Y.encodeStateAsUpdate(author, sent);
    sent = Y.encodeStateVector(author);
    for (const doc of [plain, tidied]) Y.applyUpdate(doc, update);
    expectSame(tidied, plain, `after ${levels}`);
    const there = rootOf(tidied).get(0) as Y.XmlElement;
    assert.equal(there.getAttribute('level'), levels.at(-1) ?? undefined);
    // What the next attribute goes behind is the last one that is there, not one that has become part of another.
    const last = there._map.get('level')!;
    assert.ok(Y.getItem(tidied.store, last.id) === last);
  }
});

test('what somebody can still undo keeps its content', () => {
  const [plain, tidied] = [false, true].map((tidy) => {
    const doc = new Y.Doc();
    doc.clientID = 7;
    const root = rootOf(doc);
    root.insert(0, ['one', 'two', 'three'].map(paragraph));
    const undo = new Y.UndoManager(root);
    if (tidy) doc.on('afterTransaction', tidyUp);
    root.delete(0, 2);
    undo.undo();
    return doc;
  });
  assert.equal(rootOf(tidied).toString(), '<paragraph>one</paragraph><paragraph>two</paragraph><paragraph>three</paragraph>');
  expectSame(tidied, plain, 'after undo');
});

test('a page of 20,000 lines: everything made a heading, every second line deleted, all deleted, each of it undone: a tenth of the time', () => {
  const LINES = 20_000;
  const author = new Y.Doc();
  const root = rootOf(author);
  root.insert(0, Array.from({ length: LINES }, (_, i) => paragraph(`line ${i} of an ordinary page`)));
  const undo = new Y.UndoManager(root, { captureTimeout: 0, trackedOrigins: new Set(['typed']) });
  const steps: Record<string, () => void> = {
    headings: () => {
      root.delete(0, LINES);
      root.insert(0, Array.from({ length: LINES }, (_, i) => {
        const heading = new Y.XmlElement('heading');
        heading.insert(0, [new Y.XmlText(`line ${i} of an ordinary page`)]);
        return heading;
      }));
    },
    'every second line deleted': () => {
      for (let i = LINES - 1; i >= 0; i -= 2) root.delete(i, 1);
    },
    'all deleted': () => root.delete(0, root.length),
  };
  const page = new Y.Doc();
  const plain = new Y.Doc();
  for (const doc of [page, plain]) Y.applyUpdate(doc, Y.encodeStateAsUpdate(author));
  let took = 0;
  const send = (what: string, work: () => void) => {
    const before = Y.encodeStateVector(author);
    work();
    const update = Y.encodeStateAsUpdate(author, before);
    const start = cpuMs();
    takeIn(page, update, 'server');
    took += cpuMs() - start;
    Y.applyUpdate(plain, update);
    assert.ok(sameBytes(page, plain), what);
  };
  for (const [what, work] of Object.entries(steps)) {
    send(what, () => author.transact(work, 'typed'));
    send(`${what}, undone`, () => void undo.undo());
  }
  assert.ok(took < 1_500 * slowness(), `${took} ms`); // 0.4 s, and more than 4 s without tidyUp
});
