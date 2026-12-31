// src/collab/take-in.ts: applying what one person sends without it failing for what somebody else has sent.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import { assertUsableUpdate } from '../src/collab/frames.ts';
import { encodeIntegratedState } from '../src/collab/rooms.ts';
import { takeIn } from '../src/collab/take-in.ts';
import { contradictoryUpdate, type Random, seeded } from './helpers/collab-fuzz.ts';
import { collected, handmade, paragraph } from './helpers/collab-room.ts';

const nothingWaits = (doc: Y.Doc) => doc.store.pendingStructs === null && doc.store.pendingDs === null;
const text = (doc: Y.Doc) => doc.getXmlFragment('default').toString();
const below = (random: Random, n: number) => Math.floor(random() * n);

/** Somebody who types: every change is queued as the update it would send. */
function typist(clientID: number) {
  const doc = new Y.Doc();
  doc.clientID = clientID;
  const queue: Uint8Array[] = [];
  doc.on('update', (u: Uint8Array, origin: unknown) => {
    if (origin !== 'remote') queue.push(u);
  });
  const root = doc.getXmlFragment('default');
  const change = (random: Random, label: string) => {
    const at = root.length > 0 ? (root.get(below(random, root.length)) as Y.XmlElement).firstChild : null;
    if (!(at instanceof Y.XmlText) || random() < 0.3) root.insert(below(random, root.length + 1), [paragraph(label)]);
    else if (random() < 0.2) root.delete(below(random, root.length), 1);
    else if (random() < 0.2) at.format(0, at.length, { bold: true });
    else at.insert(below(random, at.length + 1), label);
  };
  return { doc, queue, change };
}

test('honest edits end in the document they make together, in whatever order and however often they arrive (seeded)', () => {
  const random = seeded(7);
  let parked = 0;
  for (let round = 0; round < 150; round++) {
    const people = [typist(1), typist(2), typist(3)];
    const updates: Uint8Array[] = [];
    for (let i = 0; i < 30; i++) {
      const who = people[below(random, 3)];
      who.change(random, `w${i} `);
      updates.push(...who.queue.splice(0));
      // Now and then two of them exchange what they have, or one sends everything again, as after a reconnect.
      const other = people[below(random, 3)];
      if (random() < 0.3) Y.applyUpdate(who.doc, Y.encodeStateAsUpdate(other.doc), 'remote');
      if (random() < 0.1) updates.push(Y.encodeStateAsUpdate(who.doc));
    }
    for (let i = updates.length - 1; i > 0; i--) {
      if (random() < 0.3) {
        const j = below(random, i + 1);
        [updates[i], updates[j]] = [updates[j], updates[i]];
      }
    }
    const doc = new Y.Doc();
    for (const update of updates) {
      takeIn(doc, update, 'test');
      if (doc.store.pendingStructs !== null) parked += 1;
    }
    const together = new Y.Doc();
    Y.applyUpdate(together, Y.mergeUpdates(people.map((who) => Y.encodeStateAsUpdate(who.doc))));
    assert.ok(nothingWaits(doc));
    assert.ok(text(doc) === text(together));
    assert.ok(Buffer.compare(Y.encodeStateVector(doc), Y.encodeStateVector(together)) === 0);
  }
  assert.ok(parked > 500, `updates waited for others: ${parked}`);
});

test('updates in the second format (what the room keeps of parked content) go in the same way', () => {
  const person = typist(1);
  person.doc.getXmlFragment('default').push([paragraph('one')]);
  person.doc.getXmlFragment('default').push([paragraph('two')]);
  const doc = new Y.Doc();
  takeIn(doc, Y.convertUpdateFormatV1ToV2(person.queue[1]), 'test', true);
  assert.equal(text(doc), '');
  takeIn(doc, Y.convertUpdateFormatV1ToV2(person.queue[0]), 'test', true);
  assert.equal(text(doc), text(person.doc));
});

test('what waits stays as it is until something it waits for arrives', () => {
  const [a, b] = [typist(1), typist(2)];
  for (const word of ['one', 'two', 'three']) a.doc.getXmlFragment('default').push([paragraph(word)]);
  b.doc.getXmlFragment('default').push([paragraph('other')]);
  const doc = new Y.Doc();
  takeIn(doc, a.queue[1], 'test');
  const waiting = doc.store.pendingStructs;
  assert.ok(waiting);
  takeIn(doc, b.queue[0], 'test');
  assert.ok(doc.store.pendingStructs === waiting, 'not read again for every keystroke of somebody else');
  takeIn(doc, a.queue[2], 'test');
  assert.ok(doc.store.pendingStructs !== waiting);
  assert.match(text(doc), /^<paragraph>other<\/paragraph>$/);
  takeIn(doc, a.queue[0], 'test');
  assert.ok(doc.store.pendingStructs === null);
  for (const word of ['one', 'two', 'three', 'other']) assert.match(text(doc), new RegExp(word));
});

test('deletes that wait stay as they are as well, and what they delete is never shown', () => {
  const [a, b] = [typist(1), typist(2)];
  for (const who of [a, b]) {
    who.doc.getXmlFragment('default').push([paragraph(`kept ${who.doc.clientID}`)]);
    who.doc.getXmlFragment('default').push([paragraph(`gone ${who.doc.clientID}`)]);
    who.doc.getXmlFragment('default').delete(1, 1);
  }
  const doc = new Y.Doc();
  const sent: Uint8Array[] = [];
  doc.on('update', (u: Uint8Array) => void sent.push(u));
  takeIn(doc, a.queue[2], 'test');
  const waiting = doc.store.pendingDs;
  assert.ok(waiting);
  takeIn(doc, a.queue[0], 'test');
  assert.ok(doc.store.pendingDs === waiting, 'not read again for every keystroke');
  takeIn(doc, b.queue[2], 'test');
  assert.ok(doc.store.pendingDs !== waiting);
  sent.length = 0;
  takeIn(doc, a.queue[1], 'test');
  assert.equal(text(doc), '<paragraph>kept 1</paragraph>');
  assert.equal(sent.length, 1);
  assert.ok(!Buffer.from(sent[0]).includes('gone'), 'nor is it sent to anybody');
  assert.ok(doc.store.pendingDs, 'the other delete waits on');
  takeIn(doc, b.queue[1], 'test');
  takeIn(doc, b.queue[0], 'test');
  assert.ok(nothingWaits(doc));
  assert.deepEqual(text(doc).match(/\w+ \d/g)?.sort(), ['kept 1', 'kept 2']);
});

test('what waits is cut as well: something else can have taken its place meanwhile', () => {
  const person = typist(1);
  person.doc.getXmlFragment('default').push([paragraph('typed')]);
  const doc = new Y.Doc();
  takeIn(doc, handmade(1, (e) => {
    encoding.writeUint8(e, 4 | 128); // three letters after the person's first struct
    encoding.writeVarUint(e, 1);
    encoding.writeVarUint(e, 0);
    encoding.writeVarString(e, 'abc');
  }, 900), 'test');
  assert.ok(doc.store.pendingStructs);
  takeIn(doc, collected(900), 'test');
  takeIn(doc, person.queue[0], 'test');
  assert.match(text(doc), /<paragraph>typed<\/paragraph>/);
  assert.ok(doc.store.pendingStructs === null);
});

/** Types into a document that others fill with contradictory updates, some of them at the typist's own next clock.
 *  Returns how many of the typist's updates threw. */
function typeAmongHostileUpdates(rounds: number, apply: (doc: Y.Doc, update: Uint8Array) => void): { honest: number; threw: number } {
  const random = seeded(11);
  const seen = { honest: 0, threw: 0 };
  /** The document once `update` is in it, tried on a copy first as the room does; null when it throws. */
  const copyWith = (doc: Y.Doc, update: Uint8Array): Y.Doc | null => {
    const copy = new Y.Doc();
    Y.applyUpdate(copy, encodeIntegratedState(doc));
    copy.store.pendingStructs = doc.store.pendingStructs && { ...doc.store.pendingStructs, missing: new Map(doc.store.pendingStructs.missing) };
    copy.store.pendingDs = doc.store.pendingDs;
    try {
      apply(copy, update);
      Y.encodeStateAsUpdate(copy);
      return copy;
    } catch {
      return null;
    }
  };
  for (let round = 0; round < rounds; round++) {
    let room = new Y.Doc();
    const person = typist(77);
    const send = (update: Uint8Array) => {
      seen.honest += 1;
      const next = copyWith(room, update);
      if (next) room = next;
      else seen.threw += 1;
      return next !== null;
    };
    let going = true;
    for (let i = 0; i < 25 && going; i++) {
      const clock = Y.getState(person.doc.store, 77);
      for (let k = below(random, 3); k > 0; k--) {
        const update = contradictoryUpdate(random, [900, 901, 77], clock);
        try {
          assertUsableUpdate(update);
        } catch {
          continue;
        }
        room = copyWith(room, update) ?? room;
      }
      person.change(random, `typed ${i}`);
      const how = random();
      if (how < 0.1 && person.queue.length > 1) going = send(person.queue.splice(1, 1)[0]); // overtakes the one before it
      else if (how < 0.75) for (const update of person.queue.splice(0)) going &&= send(update);
      else if (how < 0.9) {
        person.queue.length = 0;
        going = send(Y.encodeStateAsUpdate(person.doc, Y.encodeStateVector(room))); // a reconnect
      }
    }
  }
  return seen;
}

test("nothing that others put into the document or leave waiting in it makes a typist's update throw (seeded)", () => {
  const { honest, threw } = typeAmongHostileUpdates(150, (doc, update) => takeIn(doc, update, 'test'));
  assert.ok(honest > 2_000, String(honest));
  assert.equal(threw, 0);
  // The same people with Y.applyUpdate: this is what got the typist closed and suspended.
  assert.ok(typeAmongHostileUpdates(150, (doc, update) => Y.applyUpdate(doc, update)).threw > 0);
});
