// Edits that build on something the server has not received wait in the room, up to 8 MB in all. Two accounts could fill
// that and stay: from then on, whoever typed a word while the page was opening was refused, had to load the page again, and
// was suspended after five times (review 2026-12-22: 3 of 3 people, 30 of 90 words gone). And what waits counted toward the size of the
// page, so the same two accounts could lock it for everybody.

import { test, before, beforeEach, after, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import { buildApp } from '../src/app.ts';
import { checkCollabAccess } from '../src/collab/access.ts';
import { closeAllCollabRooms, flushRoomState, getRoomForTest, PARKED_MAX_BYTES_PER_ROOM, recheckPageCollabClients, setCollabWriterForTest } from '../src/collab/rooms.ts';
import { clearCollabTicketState, collabRefusalCountForTest, isUserBannedFromCollab } from '../src/collab/tickets.ts';
import { setSlownessForTest } from '../src/collab/work-limit.ts';
import { closeDatabasePools } from '../src/db.ts';
import type { Actor, App } from './guests-helpers.ts';
import { openSuper, storedYText } from './helpers/collab-server.ts';
import { handmade, newPage, type Page, paragraph, type Peer, team } from './helpers/collab-room.ts';

const SEND_AGAIN = [{ code: 1013, reason: 'edits needed again' }];
/** As much as fits into one message. */
const FULL = 4_194_240;

let app: App;
let superC: pg.Client;
let mallory: Actor, oscar: Actor, ann: Actor, bob: Actor;

before(async () => {
  app = buildApp();
  superC = await openSuper();
  [mallory, oscar, ann, bob] = await team(app, 3) as [Actor, Actor, Actor, Actor];
});

beforeEach(() => {
  clearCollabTicketState();
  // How long the work takes is not what this is about (collab-hard-work.test.ts): the limits are those of a slow machine, so
  // that nothing depends on what else this one has to do.
  setSlownessForTest(4);
});

afterEach(async () => {
  mock.restoreAll();
  setCollabWriterForTest(null);
  setSlownessForTest(null);
  await closeAllCollabRooms();
});

after(async () => {
  await app.close();
  await superC.end();
  await closeDatabasePools();
});

/** Everything received so far has been dealt with, answers to questions included. */
async function settled(page: Page): Promise<void> {
  const room = getRoomForTest(page.id) as never as { opQueue: Promise<void> } | undefined;
  for (let seen: unknown = null; room && seen !== room.opQueue; ) {
    seen = room.opQueue;
    await room.opQueue;
    await new Promise((r) => setImmediate(r));
  }
}

let nextId = 1_000;
/** Text of `bytes` that waits for a letter nobody ever sends. */
function neverFits(bytes: number, build?: (root: Y.XmlFragment) => void): Uint8Array {
  const doc = new Y.Doc();
  doc.clientID = nextId++;
  const root = doc.getXmlFragment('default');
  root.push([paragraph('a')]);
  const before = Y.encodeStateVector(doc);
  ((root.get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(1, 'P'.repeat(bytes));
  build?.(root);
  return Y.encodeStateAsUpdate(doc, before);
}

/** What happens while a page opens: `peer` already has a line the server is still to get, and types `text` after it. */
function typesEarly(peer: Peer, text: string, lines = 1): void {
  peer.doc.transact(() => peer.doc.getXmlFragment('default').push([paragraph(`before-${text.slice(0, 20)}`)]), 'remote');
  peer.type((root) => root.push(Array.from({ length: lines }, () => paragraph(text))));
}

/** The clock of this process is `ms` ahead from now on. */
function clockAhead(ms: number): void {
  mock.restoreAll();
  const { now } = Date;
  mock.method(Date, 'now', () => now() + ms);
}

/** Somebody opens the page on a slow line and pastes before the server's first message is there. */
async function pastesEarly(page: Page, actor: Actor, text: string, lines: number): Promise<{ peer: Peer; arrives: () => void }> {
  const held: Array<() => void> = [];
  let slow = true;
  const peer = await page.join(actor, { line: (deliver) => void (slow ? held.push(deliver) : deliver()) });
  typesEarly(peer, text, lines);
  await settled(page);
  return {
    peer,
    arrives() {
      slow = false;
      for (const deliver of held.splice(0)) deliver();
    },
  };
}

/** What waits, in bytes: as kept with the name of its sender, and in the page's document. */
function waiting(page: Page): { records: number; content: number } {
  const { parkedUpdates, doc: { store } } = getRoomForTest(page.id)!;
  return {
    records: [...parkedUpdates.values()].reduce((n, u) => n + u.byteLength, 0),
    content: (store.pendingStructs?.update.byteLength ?? 0) + (store.pendingDs?.byteLength ?? 0),
  };
}

const counts = (page: Page, ...who: Actor[]) => who.map((a) => collabRefusalCountForTest(page.id, a.userId));
const reloads = (peer: Peer) => peer.control.filter((m) => m.type === 'reload' || m.type === 'error');

async function pageWith<T extends Actor[]>(...who: T): Promise<{ page: Page; peers: { [K in keyof T]: Peer } }> {
  const page = await newPage(app, mallory);
  const peers: Peer[] = [];
  for (const actor of who) peers.push(await page.join(actor));
  peers.at(-1)!.type('first line');
  await settled(page);
  return { page, peers: peers as never };
}

test('two accounts fill what may wait: words typed while the page opens are not refused, and arrive', async () => {
  const { page, peers: [m, o, a, b] } = await pageWith(mallory, oscar, ann, bob);
  for (const attacker of [m, o]) {
    attacker.update(neverFits(FULL));
    await settled(page);
  }
  assert.ok(waiting(page).records > 2 * FULL, 'the room is full');
  for (const [peer, word] of [[a, 'apple'], [b, 'banana'], [a, 'cherry']] as const) {
    typesEarly(peer, `${word} and a sentence of an ordinary length, as people type them, with a few more words after it`);
    await settled(page);
    assert.ok(waiting(page).records <= PARKED_MAX_BYTES_PER_ROOM);
  }
  const stored = await storedYText(superC, page.id);
  for (const text of ['before-apple', '>apple', 'before-banana', '>banana', 'before-cherry', '>cherry']) assert.ok(stored.includes(text), text);
  assert.deepEqual([a, b].map((p) => [p.closes, reloads(p)]), [[[], []], [[], []]]);
  assert.deepEqual(counts(page, ann, bob), [0, 0]);
  assert.deepEqual(m.closes, SEND_AGAIN, 'whoever had filled it goes, once');
  assert.deepEqual(counts(page, mallory, oscar), [1, 0]);
});

test('whoever fills it again and again is suspended, and nobody else ever loses the connection', async () => {
  const { page, peers: [m, o, a] } = await pageWith(mallory, oscar, ann);
  const attackers = [m, o];
  for (let round = 0; round < 8; round++) {
    for (const [i, { actor, closes }] of attackers.entries()) {
      if (isUserBannedFromCollab(page.id, actor.userId)) continue;
      if (closes.length > 0) attackers[i] = await page.join(actor);
      if (!getRoomForTest(page.id)!.parkedUpdates.has(actor.userId)) attackers[i].update(neverFits(FULL));
      await settled(page);
    }
    typesEarly(a, `word${round}. ${'and some more of it '.repeat(10)}`);
    await settled(page);
  }
  assert.deepEqual([mallory, oscar, ann].map((p) => isUserBannedFromCollab(page.id, p.userId)), [true, false, false], 'one account alone cannot fill it');
  assert.deepEqual([a.closes, reloads(a), counts(page, ann)], [[], [], [0]]);
  const stored = await storedYText(superC, page.id);
  for (let round = 0; round < 8; round++) assert.ok(stored.includes(`>word${round}.`), `word${round}`);
});

test('ordinary edits get in while 8 MB wait: what waits does not count toward the size of the page', async () => {
  const { page, peers: [m, o, a, b] } = await pageWith(mallory, oscar, ann, bob);
  for (const attacker of [m, o]) attacker.update(neverFits(FULL));
  await settled(page);
  for (const [peer, word] of [[a, 'apple'], [b, 'banana']] as const) peer.type(word);
  await settled(page);
  assert.ok(waiting(page).content > 2 * FULL, 'it still waits');
  assert.match(await storedYText(superC, page.id), /apple.*banana|banana.*apple/s);
  await flushRoomState(page.id);
  assert.equal(getRoomForTest(page.id)!.oversized, false);
  assert.deepEqual([m, o, a, b].flatMap((p) => [...p.closes, ...reloads(p)]), []);
});

test('somebody pastes 200 kB in that moment: they are not disconnected, nothing counts against them, and it arrives', async () => {
  const { page, peers: [m, o, a] } = await pageWith(mallory, oscar, ann);
  for (const attacker of [m, o]) attacker.update(neverFits(FULL));
  await settled(page);
  typesEarly(a, 'paste'.repeat(40_000));
  await settled(page);
  assert.ok((await storedYText(superC, page.id)).includes('paste'.repeat(40_000)));
  assert.deepEqual([a.closes, reloads(a), counts(page, ann)], [[], [], [0]]);
});

const PASTE = 'paste'.repeat(20_000);
const pastesStored = async (page: Page) => (await storedYText(superC, page.id)).split(PASTE).length - 1;

test('others hold a little less than the most that may wait, and somebody on a slow line pastes more than each of them while the page opens, five times: nothing ever counts against them', async () => {
  const { page, peers } = await pageWith(mallory, oscar, bob);
  setCollabWriterForTest({ parkedMaxBytesPerRoom: 1_000_000 });
  const attackers: Peer[] = [...peers];
  for (let round = 1; round <= 5; round++) {
    for (const [i, { actor, closes }] of attackers.entries()) {
      if (closes.length > 0) attackers[i] = await page.join(actor);
      if (!getRoomForTest(page.id)!.parkedUpdates.has(actor.userId)) attackers[i].update(neverFits(300_000));
      await settled(page);
    }
    const { peer, arrives } = await pastesEarly(page, ann, PASTE, 4);
    assert.deepEqual(waiting(page), { records: 0, content: 0 }, 'that was too much');
    arrives();
    await settled(page);
    assert.equal(await pastesStored(page), 4 * round);
    assert.deepEqual([peer.closes, reloads(peer), counts(page, ann)], [[], [], [0]]);
    assert.equal(counts(page, mallory, oscar, bob).reduce((n, count) => n + count), round, 'one of the others pays each time');
    peer.leave();
  }
});

test('the paste is there already when somebody else goes over what may wait: they pay, not the paste', async () => {
  const { page, peers: [m, o] } = await pageWith(mallory, oscar);
  setCollabWriterForTest({ parkedMaxBytesPerRoom: 1_000_000 });
  m.update(neverFits(300_000));
  const { peer, arrives } = await pastesEarly(page, ann, PASTE, 4);
  o.update(neverFits(320_000));
  await settled(page);
  assert.deepEqual([m.closes, o.closes, peer.closes, counts(page, mallory, oscar, ann)], [[], SEND_AGAIN, [], [0, 1, 0]]);
  arrives();
  await settled(page);
  assert.equal(await pastesStored(page), 4);
});

test('the answer has arrived, but the paste before it is only being taken in: it still belongs to somebody who answers', async () => {
  const { page, peers: [m] } = await pageWith(mallory);
  setCollabWriterForTest({ parkedMaxBytesPerRoom: 500_000 });
  m.update(neverFits(300_000));
  await settled(page);
  const held: Array<() => void> = [];
  const a = await page.join(ann, { line: (deliver) => void held.push(deliver) });
  let arrived = false;
  setCollabWriterForTest({
    parkedMaxBytesPerRoom: 500_000,
    async beforeBatchPersist() {
      if (arrived) return;
      arrived = true;
      for (const deliver of held.splice(0)) deliver();
      await new Promise((r) => setImmediate(r));
    },
  });
  typesEarly(a, PASTE, 4);
  await settled(page);
  assert.ok(arrived);
  assert.deepEqual([m.closes, a.closes, counts(page, mallory, ann)], [SEND_AGAIN, [], [1, 0]]);
  assert.equal(await pastesStored(page), 4);
});

test('whoever does not answer pays when a minute is over, and not before; an honest browser that slow loses nothing', async () => {
  const { page, peers: [m] } = await pageWith(mallory);
  setCollabWriterForTest({ parkedMaxBytesPerRoom: 300_000 });
  const { peer } = await pastesEarly(page, ann, PASTE, 4);
  assert.deepEqual([peer.closes, counts(page, ann)], [[], [0]]);
  clockAhead(59_000);
  peer.update(neverFits(310_000));
  await settled(page);
  assert.deepEqual([peer.closes, counts(page, ann)], [[], [0]], 'asked twice more, and nothing came');
  clockAhead(61_000);
  peer.update(neverFits(310_000));
  await settled(page);
  assert.deepEqual([peer.closes, reloads(peer), counts(page, ann)], [SEND_AGAIN, [], [1]], 'no "load the page again", which would drop the paste');
  await page.join(ann, { doc: peer.doc });
  await settled(page);
  assert.equal(await pastesStored(page), 4);
  assert.deepEqual(m.closes, []);
});

test('the answer itself brings more that waits for nothing anybody has: with it the time to wait for them is over', async () => {
  const { page } = await pageWith(ann);
  setCollabWriterForTest({ parkedMaxBytesPerRoom: 500_000 });
  const m = await page.join(mallory, { line: () => undefined });
  m.update(neverFits(300_000));
  await settled(page);
  m.answer(neverFits(300_000));
  await settled(page);
  assert.deepEqual([m.closes, counts(page, mallory)], [SEND_AGAIN, [1]]);
});

for (const [seconds, counted] of [[0, 0], [61, 1]]) {
  test(`somebody pastes while the page opens and is gone before the answer: ${counted ? 'after a minute it counts like the text of anybody who has left' : 'it does not count against them'}`, async () => {
    const { page, peers: [m, o] } = await pageWith(mallory, oscar);
    setCollabWriterForTest({ parkedMaxBytesPerRoom: 1_000_000 });
    m.update(neverFits(300_000));
    const { peer } = await pastesEarly(page, ann, PASTE, 4);
    peer.leave();
    clockAhead(seconds * 1_000);
    (await page.join(bob)).leave(); // who left without an answer is looked through whenever somebody leaves
    o.update(neverFits(310_000));
    await settled(page);
    assert.deepEqual(counts(page, ann, mallory, oscar), [counted, 0, 1 - counted]);
    assert.deepEqual([m.closes, o.closes], [[], counted ? [] : SEND_AGAIN]);
    const { leftAsked } = getRoomForTest(page.id) as never as { leftAsked: Map<string, number> };
    assert.equal(leftAsked.has(ann.userId), !counted, 'nor are they kept for ever');
  });
}

test('...and it is the later question that counts, when they had the page open twice and the first window closes last', async () => {
  const { page, peers: [m, o] } = await pageWith(mallory, oscar);
  setCollabWriterForTest({ parkedMaxBytesPerRoom: 1_000_000 });
  m.update(neverFits(300_000));
  const { peer: first } = await pastesEarly(page, ann, 'early', 1);
  clockAhead(40_000);
  const { peer: second } = await pastesEarly(page, ann, PASTE, 4);
  second.leave();
  first.leave();
  clockAhead(65_000);
  o.update(neverFits(310_000));
  await settled(page);
  assert.deepEqual(counts(page, ann, mallory, oscar), [0, 0, 1]);
  assert.deepEqual([m.closes, o.closes], [[], SEND_AGAIN]);
});

for (const dropped of [false, true]) {
  test(`somebody may not write for a while, and their first answer ${dropped ? 'was still waiting its turn when that began' : 'comes in that time'}: when they may again, they are waited for like anybody else`, async () => {
    const { page, peers: [m, o] } = await pageWith(mallory, oscar);
    m.update(neverFits(300_000));
    await settled(page);
    let mayWrite = dropped;
    const hooks = {
      parkedMaxBytesPerRoom: 500_000,
      async checkAccess(userId: string, pageId: string) {
        const access = await checkCollabAccess(userId, pageId);
        return userId === ann.userId ? { ...access, canWrite: mayWrite } : access;
      },
    };
    setCollabWriterForTest(hooks);
    const held: Array<() => void> = [];
    let slow = true;
    const a = await page.join(ann, { canWrite: mayWrite, line: (deliver) => void (slow ? held.push(deliver) : deliver()) });
    const answers = async () => {
      slow = false;
      for (const deliver of held.splice(0)) deliver();
      await new Promise((r) => setImmediate(r));
    };
    if (dropped) {
      setCollabWriterForTest({
        ...hooks,
        async beforeBatchPersist() {
          setCollabWriterForTest(hooks);
          await answers();
          mayWrite = false;
          await recheckPageCollabClients(page.id);
        },
      });
      o.type('a letter');
    } else {
      await answers();
    }
    await settled(page);
    clockAhead(61_000);
    mayWrite = true;
    slow = true;
    await recheckPageCollabClients(page.id);
    typesEarly(a, PASTE, 4);
    await settled(page);
    assert.deepEqual([m.closes, a.closes, counts(page, mallory, ann)], [SEND_AGAIN, [], [1, 0]]);
    await answers();
    await settled(page);
    assert.deepEqual(a.control.filter((c) => c.type === 'readOnly').at(-1), { type: 'readOnly', readOnly: false });
    assert.equal(await pastesStored(page), 4);
  });
}

test('forbidden content that waits goes together with the name of its sender: who completes it later is not refused', async () => {
  const { page, peers: [m, o, a, b] } = await pageWith(mallory, oscar, ann, bob);
  // Bob's next letter is what the forbidden content waits for.
  const next = new Y.Doc();
  Y.applyUpdate(next, Y.encodeStateAsUpdate(b.doc));
  next.clientID = b.doc.clientID;
  const letter = (doc: Y.Doc) => ((doc.getXmlFragment('default').get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, '?');
  letter(next);
  const before = Y.encodeStateVector(next);
  next.clientID = nextId++;
  ((next.getXmlFragment('default').get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(1, '!');
  next.getXmlFragment('default').push([new Y.XmlElement('script')]);
  m.update(Y.encodeStateAsUpdate(next, before));
  await settled(page);
  m.leave();
  setCollabWriterForTest({ parkedMaxBytesPerRoom: 100_000 });
  for (let i = 0; i < 2; i++) {
    o.update(neverFits(60_000));
    await settled(page);
  }
  assert.deepEqual(waiting(page), { records: 0, content: 0 }, 'nothing is left that nobody is named for');
  letter(b.doc);
  a.type('apple');
  await settled(page);
  const stored = await storedYText(superC, page.id);
  assert.match(stored, /\?first line.*apple/s);
  assert.doesNotMatch(stored, /script/);
  assert.deepEqual([a, b].flatMap((p) => p.closes), []);
  assert.deepEqual(o.closes, SEND_AGAIN);
});

test('one account alone sends more than may wait: only its own connections are closed, and it counts once', async () => {
  const { page, peers: [m, a] } = await pageWith(mallory, ann);
  const second = await page.join(mallory);
  typesEarly(a, 'apple');
  for (const connection of [m, second, m]) {
    connection.update(neverFits(2_800_000));
    await settled(page);
  }
  assert.deepEqual([m.closes, second.closes, a.closes], [SEND_AGAIN, SEND_AGAIN, []]);
  assert.deepEqual([mallory, ann].map((p) => isUserBannedFromCollab(page.id, p.userId)), [false, false]);
  assert.deepEqual(counts(page, mallory, ann), [1, 0]);
  a.type('banana');
  await settled(page);
  assert.match(await storedYText(superC, page.id), /apple.*banana/s);
});

test('a great many tiny pieces take little room once they are packed: they count as they were sent', async () => {
  const { page, peers: [m, a] } = await pageWith(mallory, ann);
  setCollabWriterForTest({ parkedMaxBytesPerRoom: 100_000 });
  const pieces = 40_000;
  for (let i = 0; i < 2; i++) {
    m.update(handmade(pieces, (e) => {
      for (let n = 0; n < pieces; n++) for (const part of [0, 1]) encoding.writeVarUint(e, part); // one letter that was deleted
    }, nextId++, 1));
    await settled(page);
    if (i === 0) assert.ok(waiting(page).records > 0 && waiting(page).records < 1_000, `${waiting(page).records} bytes`);
  }
  assert.deepEqual([m.closes, a.closes, counts(page, mallory, ann)], [SEND_AGAIN, [], [1, 0]]);
  assert.deepEqual(waiting(page), { records: 0, content: 0 });
});

test('the largest part is from somebody who has left: it counts against them, and nobody who is there is disconnected', async () => {
  const { page, peers: [m, o, a] } = await pageWith(mallory, oscar, ann);
  m.update(neverFits(FULL));
  await settled(page);
  m.leave();
  o.update(neverFits(FULL - 1_000));
  await settled(page);
  typesEarly(a, 'an apple, more than a thousand letters '.repeat(40));
  await settled(page);
  assert.deepEqual(counts(page, mallory, oscar, ann), [1, 0, 0]);
  assert.deepEqual([o.closes, a.closes], [[], []]);
  assert.match(await storedYText(superC, page.id), /an apple/);
});

test('many have left a little that waits: nobody pays for it, however full it gets', async () => {
  const { page, peers: [m, a] } = await pageWith(mallory, ann);
  m.update(neverFits(30));
  await settled(page);
  const room = getRoomForTest(page.id)!;
  const [record] = room.parkedUpdates.values();
  for (let i = 0; i < 120; i++) (room.parkedUpdates as Map<string, Uint8Array>).set(`gone-${i}`, record);
  setCollabWriterForTest({ parkedMaxBytesPerRoom: 100 * Y.convertUpdateFormatV2ToV1(record).byteLength });
  m.update(neverFits(1));
  await settled(page);
  assert.deepEqual([m.closes, a.closes, counts(page, mallory, ann)], [[], [], [0, 0]]);
  assert.deepEqual(waiting(page), { records: 0, content: 0 });
});
