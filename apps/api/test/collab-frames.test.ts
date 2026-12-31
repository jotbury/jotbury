// src/collab/frames.ts: which updates are refused before Yjs is given them.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import { assertUsableUpdate, UnusableUpdateError } from '../src/collab/frames.ts';
import { encodeIntegratedState } from '../src/collab/rooms.ts';
import { takeIn } from '../src/collab/take-in.ts';
import { contradictoryUpdate, mutate, realUpdates, seeded } from './helpers/collab-fuzz.ts';
import { collected, handmade, inRoot } from './helpers/collab-room.ts';

const num = encoding.writeVarUint;
const str = encoding.writeVarString;
const deletes = (...ranges: Array<[number, number]>) => {
  const e = encoding.createEncoder();
  for (const n of [0, 1, 7, ranges.length, ...ranges.flat()]) num(e, n);
  return encoding.toUint8Array(e);
};
const nested = (depth: number) => {
  let value: unknown = 1;
  for (let i = 0; i < depth; i++) value = i % 2 ? [value] : { a: value };
  return value;
};

test('updates an editor sends are accepted', () => {
  for (const update of realUpdates(41)) assertUsableUpdate(update);
  const other = new Y.Doc();
  other.getMap('m').set('any', { list: [1, null, undefined, true, new Uint8Array(3)], text: 'x' });
  other.getArray('a').insert(0, [2 ** 40, 1.5, 'two']);
  other.getText('t').insertEmbed(0, { image: 'x' });
  assertUsableUpdate(Y.encodeStateAsUpdate(other));
  assertUsableUpdate(Y.encodeStateAsUpdate(new Y.Doc()));
  assertUsableUpdate(deletes([0, 1], [4, 2]));
  // Kinds only older editors or other tools write: JSON values, a hook, deleted content, a gap.
  assertUsableUpdate(handmade(4, (e) => {
    inRoot(e, 2);
    num(e, 2);
    str(e, 'undefined');
    str(e, JSON.stringify(nested(60)));
    inRoot(e, 7);
    num(e, 5);
    str(e, 'hook');
    inRoot(e, 1);
    num(e, 3);
    encoding.writeUint8(e, 10);
    num(e, 5);
  }));
});

test('honest editing is never refused: 6,000 random edits by three people, some of them offline, with undo', () => {
  const random = seeded(7);
  const below = (n: number) => Math.floor(random() * n);
  const docs = [0, 1, 2].map(() => new Y.Doc());
  const undo = docs.map((doc) => new Y.UndoManager(doc.getXmlFragment('default'), { captureTimeout: 0 }));
  const outbox: Uint8Array[][] = [[], [], []];
  let checked = 0;
  const check = (u: Uint8Array) => {
    assertUsableUpdate(u);
    checked += 1;
  };
  for (const [i, doc] of docs.entries()) {
    doc.on('update', (u: Uint8Array, origin: unknown) => {
      if (origin === 'remote') return;
      check(u);
      outbox[i].push(u);
    });
  }
  for (let step = 0; step < 6_000; step++) {
    const i = below(3);
    const doc = docs[i];
    const root = doc.getXmlFragment('default');
    const block = root.length > 0 ? (root.get(below(root.length)) as Y.XmlElement) : null;
    const text = block?.firstChild as Y.XmlText | undefined;
    const kind = below(10);
    if (!block || !text || kind === 0) {
      const p = new Y.XmlElement(['paragraph', 'heading', 'taskItem'][below(3)]);
      p.setAttribute('level', below(4) as never);
      p.insert(0, [new Y.XmlText('new 😀 line')]);
      root.insert(below(root.length + 1), [p]);
    } else if (kind === 1 && root.length > 5) root.delete(below(root.length), 1);
    else if (kind === 2) block.setAttribute('indent', below(5) as never);
    else if (kind === 3) text.format(0, text.length, { bold: random() < 0.5 ? {} : null, link: { href: 'https://a.example' } });
    else if (kind === 4 && text.length > 3) text.delete(below(text.length - 2), 2);
    else if (kind === 5) (random() < 0.7 ? undo[i].undo() : undo[i].redo());
    else text.insert(below(text.length + 1), ['a', 'é', 'word ', '😀', '日本'][below(5)]);
    if (random() < 0.1) {
      // Back online: what was typed meanwhile, one by one or merged, and the answer to the other side's sync step 1.
      for (const [j, other] of docs.entries()) {
        if (j === i) continue;
        const merged = Y.mergeUpdates([...outbox[i], Y.encodeStateAsUpdate(doc, Y.encodeStateVector(other))]);
        check(merged);
        Y.applyUpdate(other, merged, 'remote');
      }
      outbox[i] = [];
    }
  }
  for (const doc of docs) check(Y.encodeStateAsUpdate(doc));
  assert.ok(checked > 6_000, String(checked));
});

test('updates that Yjs could not use are refused, with the reason', () => {
  const refused: Array<[why: RegExp, update: Uint8Array]> = [
    [/impossible struct length/, handmade(1, (e) => { encoding.writeUint8(e, 0); num(e, 0); })],
    [/impossible struct length/, handmade(1, (e) => { inRoot(e, 4); str(e, ''); })],
    [/impossible struct length/, handmade(1, (e) => { encoding.writeUint8(e, 10); num(e, Number.MAX_SAFE_INTEGER); }, 7, 1)],
    [/impossible delete length/, deletes([3, 0])],
    [/impossible delete length/, deletes([2, Number.MAX_SAFE_INTEGER])],
    [/depends on itself/, handmade(1, (e) => { encoding.writeUint8(e, 4 | 128); num(e, 7); num(e, 5); str(e, 'x'); }, 7, 5)],
    [/depends on itself/, handmade(1, (e) => { encoding.writeUint8(e, 4 | 64); num(e, 7); num(e, 9); str(e, 'x'); }, 7, 5)],
    [/depends on itself/, handmade(1, (e) => { encoding.writeUint8(e, 4); num(e, 0); num(e, 7); num(e, 5); str(e, 'x'); }, 7, 5)],
    [/unknown type/, handmade(1, (e) => { inRoot(e, 7); num(e, 7); })],
    [/unknown content/, handmade(1, (e) => { inRoot(e, 9); str(e, 'a subdocument'); encoding.writeAny(e, {}); })],
    [/unknown content/, handmade(1, (e) => inRoot(e, 11))],
    [/unknown content/, handmade(1, (e) => { encoding.writeUint8(e, 10 | 32); num(e, 1); })],
    [/nested too deep/, handmade(1, (e) => { inRoot(e, 5); str(e, JSON.stringify(nested(66))); })],
    [/nested too deep/, handmade(1, (e) => { inRoot(e, 8); num(e, 1); encoding.writeAny(e, nested(66) as never); })],
    [/nested too deep/, handmade(1, (e) => { inRoot(e, 6); str(e, 'bold'); str(e, JSON.stringify(nested(66))); })],
  ];
  for (const [why, update] of refused) {
    assert.throws(() => assertUsableUpdate(update), (err: Error) => err instanceof UnusableUpdateError && why.test(err.message), String(why));
  }
  // A dependency on the same client's earlier struct is how all typing looks.
  assertUsableUpdate(handmade(1, (e) => { encoding.writeUint8(e, 4 | 128); num(e, 7); num(e, 4); str(e, 'x'); }, 7, 5));
});

test('an update cut off anywhere is refused', () => {
  const update = realUpdates(41).at(-1)!;
  for (let end = 0; end < update.byteLength; end++) assert.throws(() => assertUsableUpdate(update.slice(0, end)), `cut at ${end}`);
});

test('whatever is accepted decodes, applies at once, and can be stored and loaded again (60,000 seeded updates)', () => {
  const real = realUpdates(41);
  // Clients 1 to 3 have structs that were garbage collected: Y.applyUpdate alone throws for updates that overlap those.
  const base = Y.mergeUpdates([real.at(-1)!, ...[1, 2, 3].map((client) => collected(client))]);
  const random = seeded(41);
  const seen = { refused: 0, applied: 0 };
  for (let i = 0; i < 60_000; i++) {
    const update = i % 2 ? mutate(random, real[Math.floor(random() * real.length)]) : contradictoryUpdate(random, [41, 1, 2, 3]);
    try {
      assertUsableUpdate(update);
    } catch {
      seen.refused += 1;
      continue;
    }
    const hex = Buffer.from(update).toString('hex');
    Y.decodeUpdate(update);
    const doc = new Y.Doc();
    Y.applyUpdate(doc, base);
    const from = performance.now();
    assert.doesNotThrow(() => takeIn(doc, update, 'test'), hex);
    seen.applied += 1;
    const again = new Y.Doc();
    Y.applyUpdate(again, encodeIntegratedState(doc));
    assert.deepEqual(Y.encodeStateVector(again), Y.encodeStateVector(doc), hex);
    assert.ok(performance.now() - from < 1_000, `took over a second: ${hex}`);
  }
  assert.ok(seen.refused > 10_000 && seen.applied > 10_000, JSON.stringify(seen));
});

test('accepted updates of any kind can be merged into one that is accepted, as is done with those held in an outage (10,000 seeded)', () => {
  const real = [41, 1, 2].flatMap((client) => realUpdates(client));
  const random = seeded(43);
  const pickOne = (): Uint8Array => {
    const update = real[Math.floor(random() * real.length)];
    const kind = random();
    return kind < 0.6 ? contradictoryUpdate(random, [41, 1, 2], Math.floor(random() * 30)) : kind < 0.8 ? mutate(random, update) : update;
  };
  for (let i = 0; i < 10_000; i++) {
    const updates: Uint8Array[] = [];
    while (updates.length < 2 + (i % 7)) {
      const update = pickOne();
      try {
        assertUsableUpdate(update);
        updates.push(update);
      } catch (err) {
        assert.ok(err instanceof Error);
      }
    }
    assertUsableUpdate(Y.mergeUpdates(updates));
  }
});
