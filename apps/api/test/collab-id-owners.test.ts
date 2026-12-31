// Nobody loses words because somebody else writes under the id that Yjs knows their browser by (LE-3, review
// 2026-12-22). The words are looked for in what the server has stored, not on the screen of the person who typed them:
// there they were all the time.

import { test, before, beforeEach, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import * as Y from 'yjs';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as encoding from 'lib0/encoding';
import { buildApp } from '../src/app.ts';
import { assertUsableUpdate } from '../src/collab/frames.ts';
import { IdOwners, MAX_IDS_PER_PERSON } from '../src/collab/id-owners.ts';
import { closeAllCollabRooms, flushRoomState, getRoomForTest, MSG_AWARENESS, setCollabWriterForTest } from '../src/collab/rooms.ts';
import { clearCollabTicketState, collabRefusalCountForTest } from '../src/collab/tickets.ts';
import { closeDatabasePools } from '../src/db.ts';
import { type Actor, addMember, type App, inviteNewGuest } from './guests-helpers.ts';
import { openSuper, storedYText } from './helpers/collab-server.ts';
import { collected, eventually, guestsAsStarted, newPage, type Page, paragraph, type Peer, team } from './helpers/collab-room.ts';

const ID_IN_USE = [{ code: 4010, reason: 'editing id in use' }];
const FULL_TEXT = 'one two three four five six seven eight nine ten';

let app: App;
let superC: pg.Client;
let ann: Actor;
let ben: Actor;
let cem: Actor;

before(async () => {
  app = buildApp();
  superC = await openSuper();
  [ann, ben, cem] = await team(app, 2);
});
beforeEach(() => clearCollabTicketState());
afterEach(async () => {
  setCollabWriterForTest(null);
  guestsAsStarted();
  await closeAllCollabRooms();
});
after(async () => {
  await app.close();
  await superC.end();
  await closeDatabasePools();
});

/** Everything received so far has been dealt with, and what the server sent back has been answered. */
async function settled(page: Page): Promise<void> {
  const room = getRoomForTest(page.id) as unknown as { opQueue: Promise<void> };
  for (let seen: unknown = null; seen !== room.opQueue; ) {
    seen = room.opQueue;
    await room.opQueue;
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** The message with which a browser names its id and shows its cursor. */
function naming(doc: Y.Doc): Uint8Array {
  const awareness = new awarenessProtocol.Awareness(doc);
  const e = encoding.createEncoder();
  encoding.writeVarUint(e, MSG_AWARENESS);
  encoding.writeVarUint8Array(e, awarenessProtocol.encodeAwarenessUpdate(awareness, [doc.clientID]));
  awareness.destroy();
  return encoding.toUint8Array(e);
}
/** Joins as the web app does: it names its id before it sends anything of its document. */
async function join(page: Page, actor: Actor, doc = new Y.Doc(), opts: { guest?: boolean } = {}): Promise<Peer> {
  const peer = await page.join(actor, { doc, earlyMessages: [naming(doc)], ...opts });
  await settled(page);
  return peer;
}
const clockOf = (doc: Y.Doc) => Y.getState(doc.store, doc.clientID);
const stored = (page: Page) => storedYText(superC, page.id);

/** Types a word at a time at the end of one paragraph; `during` runs after the third word, before the server has it. */
async function typeText(page: Page, writer: Peer, during?: () => void): Promise<void> {
  writer.type('');
  const text = (writer.doc.getXmlFragment('default').toArray().at(-1) as Y.XmlElement).get(0) as Y.XmlText;
  await settled(page);
  for (const [i, word] of FULL_TEXT.split(' ').entries()) {
    if (i === 3) during?.();
    writer.type(() => text.insert(text.length, i === 0 ? word : ` ${word}`));
    if (i !== 3) await settled(page);
  }
}
const nobodyBlamed = (page: Page) =>
  assert.deepEqual([ann, ben, cem].map((a) => collabRefusalCountForTest(page.id, a.userId)), [0, 0, 0]);

for (const [name, ahead] of [['at the place of the next letter', 0], ['a few letters ahead', 7]] as const) {
  for (const inAnswer of [false, true]) {
    test(`something forged under the id of a person who is typing, ${name}${inAnswer ? ', in the answer to a sync request' : ''}: every word is stored`, async () => {
      const page = await newPage(app, ann);
      const [writer, forger] = [await join(page, ann), await join(page, ben)];
      await typeText(page, writer, () => {
        const forged = collected(writer.doc.clientID, 1, clockOf(writer.doc) + ahead);
        if (inAnswer) forger.answer(forged);
        else forger.update(forged);
      });
      assert.ok((await stored(page)).includes(FULL_TEXT), await stored(page));
      assert.deepEqual(writer.closes, []);
      assert.deepEqual(forger.closes, inAnswer ? [] : ID_IN_USE);
      nobodyBlamed(page);
    });
  }
}

test('an id is taken at the moment its owner joins: whoever names it first has it, and the other is told at once', async () => {
  const page = await newPage(app, ann);
  const mine = new Y.Doc();
  const theirs = new Y.Doc();
  theirs.clientID = mine.clientID;
  const forger = await join(page, ben, theirs);
  const writer = await page.join(ann, { doc: mine, earlyMessages: [naming(mine)] });
  assert.deepEqual(writer.closes, ID_IN_USE, 'before a word is typed');
  assert.deepEqual(forger.closes, []);

  const again = await join(page, ann);
  await typeText(page, again);
  assert.ok((await stored(page)).includes(FULL_TEXT));

  const late = new Y.Doc();
  late.clientID = again.doc.clientID;
  assert.deepEqual((await join(page, cem, late)).closes, ID_IN_USE);
  assert.deepEqual(again.closes, []);
  nobodyBlamed(page);
});

for (const how of ['as an edit', 'in the answer to a sync request'] as const) {
  test(`the server restarts, and something is forged ${how} under the id of a person who is not back yet: they are told, and lose nothing`, async () => {
    const page = await newPage(app, ann);
    const doc = new Y.Doc();
    (await join(page, ann, doc)).type('before');
    await settled(page);
    await closeAllCollabRooms();
    doc.destroy();

    const forger = await join(page, ben);
    const forged = collected(doc.clientID, 5, clockOf(doc));
    if (how === 'as an edit') forger.update(forged);
    else forger.answer(forged);
    await settled(page);

    const back = await page.join(ann, { doc, earlyMessages: [naming(doc)] });
    assert.deepEqual(back.closes, ID_IN_USE);
    nobodyBlamed(page);
  });
}

test('somebody who knows the ids in the page takes them first whenever it is opened again: nobody is kept out, and no word is lost without a sign', async () => {
  const page = await newPage(app, ann);
  let doc = new Y.Doc();
  let writer = await join(page, ann, doc);
  writer.type('typed 0');
  await settled(page);
  const expected = ['typed 0'];

  for (let round = 1; round <= 3; round++) {
    writer.leave();
    await closeAllCollabRooms(); // everybody has left, or the server restarts
    const { rows: [{ state }] } = await superC.query(`SELECT state FROM page_ydocs WHERE page_id = $1`, [page.id]);
    const known = new Y.Doc();
    Y.applyUpdate(known, state);
    /** Joins once under every id that stands in the page, as somebody who wants to be first would. */
    const takeAll = async () => {
      const closes: unknown[] = [];
      for (const id of Y.decodeStateVector(Y.encodeStateVector(known)).keys()) {
        const under = new Y.Doc();
        under.clientID = id;
        closes.push(...(await join(page, ben, under)).closes);
      }
      return closes;
    };
    assert.deepEqual(await takeAll(), [], 'nobody else was there, so they have them');

    writer = await page.join(ann, { doc, earlyMessages: [naming(doc)] });
    assert.deepEqual(writer.closes, ID_IN_USE, 'told at once, before the server has taken a word');
    // From here on as her browser does it: a new document, with a new id. It is refused no more, however often she
    // reconnects and however often they try for every id they can see.
    doc = new Y.Doc();
    for (let reconnect = 0; reconnect < 3; reconnect++) {
      writer = await join(page, ann, doc);
      const text = `typed ${round} ${reconnect}`;
      writer.type(text);
      expected.push(text);
      await settled(page);
      assert.deepEqual(writer.closes, []);
      writer.leave();
      Y.applyUpdate(known, Y.encodeStateAsUpdate(doc));
      assert.ok((await takeAll()).length > 0, 'her new id is hers, also while she is away');
    }
    writer = await join(page, ann, doc);
    assert.deepEqual(writer.closes, []);
  }
  const text = await stored(page);
  for (const word of expected) assert.equal(text.split(`>${word}<`).length, 2, word);
  nobodyBlamed(page);
});

test('a person comes back after hours, also to a server that has restarted: what they typed offline is stored, under the id they had', async () => {
  for (const restarted of [false, true]) {
    const page = await newPage(app, ann);
    const doc = new Y.Doc();
    const first = await join(page, ann, doc);
    const other = await join(page, ben);
    first.type('before');
    await settled(page);
    first.leave();
    doc.getXmlFragment('default').push([paragraph('typed offline')]);
    other.type('meanwhile');
    await settled(page);
    if (restarted) await closeAllCollabRooms();
    const back = await join(page, ann, doc);
    back.type('and after');
    await settled(page);
    for (const text of ['before', 'typed offline', 'meanwhile', 'and after']) assert.equal((await stored(page)).split(text).length, 2, text);
    assert.deepEqual(back.closes, []);
    nobodyBlamed(page);
  }
});

test('one person in two browsers, one of which connects again before its old connection has ended', async () => {
  const page = await newPage(app, ann);
  const [desk, phone] = [await join(page, ann), await join(page, ann)];
  desk.type('from the desk');
  phone.type('from the phone');
  await settled(page);
  const again = await join(page, ann, phone.doc);
  again.type('from the phone again');
  await settled(page);
  for (const text of ['from the desk', 'from the phone', 'from the phone again']) assert.match(await stored(page), new RegExp(text));
  for (const peer of [desk, phone, again]) assert.deepEqual(peer.closes, []);
});

test('a member who has become a guest goes on under the same id', async () => {
  process.env.JOTBURY_GUESTS = '1';
  const page = await newPage(app, ann);
  const doc = new Y.Doc();
  const member = await join(page, ben, doc);
  member.type('as a member');
  await settled(page);
  member.leave();
  const guest = await join(page, ben, doc, { guest: true });
  assert.deepEqual(guest.closes, []);
});

for (const leaves of [false, true]) {
  test(`a guest who becomes a member of the workspace while they have the page open ${leaves ? 'types and leaves' : 'types on'}: that is stored, and so is what everybody else types`, async () => {
    process.env.JOTBURY_GUESTS = '1';
    const page = await newPage(app, ann);
    const guest = await inviteNewGuest(app, superC, ann, page.id, 'editor');
    const [other, theirs] = [await join(page, ann), await join(page, guest, new Y.Doc(), { guest: true })];
    theirs.type('as a guest');
    await settled(page);
    await addMember(app, ann, guest, 'editor');
    theirs.type('as a member');
    if (leaves) theirs.leave();
    other.type('from somebody else');
    await eventually('all is stored', async () => {
      const text = await stored(page);
      return ['as a guest', 'as a member', 'from somebody else'].every((words) => text.split(words).length === 2);
    });
    assert.deepEqual([other.closes, theirs.closes], [[], []]);
  });
}

/** The page as the database has it now; the result puts it back, as a restored backup does. */
async function backup(page: Page): Promise<() => Promise<void>> {
  await flushRoomState(page.id);
  const { rows: [doc] } = await superC.query(`SELECT * FROM page_ydocs WHERE page_id = $1`, [page.id]);
  const { rows: [block] } = await superC.query(`SELECT id, content, version FROM blocks WHERE page_id = $1 AND type = 'doc' AND deleted_at IS NULL`, [page.id]);
  return async () => {
    await superC.query(`UPDATE page_ydocs SET state = $2, state_vector = $3, doc_block_version = $4 WHERE page_id = $1`, [page.id, doc.state, doc.state_vector, doc.doc_block_version]);
    await superC.query(`UPDATE blocks SET content = $2, version = $3 WHERE id = $1`, [block.id, block.content, block.version]);
  };
}

test('the database goes back to an older copy: the browsers bring back what it lacks, their own words and those of people who are away', async () => {
  const page = await newPage(app, ann);
  const [a, b, c] = [await join(page, ann), await join(page, ben), await join(page, cem)];
  a.type('in the backup');
  await settled(page);
  const restore = await backup(page);
  a.type('ann one');
  await settled(page);
  b.leave(); // Ben's browser has only the first of Ann's words, Cem's has all of them
  a.type('ann two');
  c.type('cem');
  await settled(page);
  await closeAllCollabRooms();
  await restore();
  assert.doesNotMatch(await stored(page), /ann one/);

  const benBack = await join(page, ben, b.doc);
  const cemBack = await join(page, cem, c.doc);
  cemBack.type('and on');
  await settled(page);
  for (const text of ['in the backup', 'ann one', 'ann two', 'cem', 'and on']) assert.equal((await stored(page)).split(`>${text}<`).length, 2, text);
  assert.deepEqual([benBack.closes, cemBack.closes], [[], []]);

  // The server cannot tell whether that is all she wrote. Her browser keeps its words, starts a new document and brings
  // in what is missing (apps/web/test/collab-provider.test.ts).
  const annBack = await page.join(ann, { doc: a.doc, earlyMessages: [naming(a.doc)] });
  assert.deepEqual(annBack.closes, ID_IN_USE);
  nobodyBlamed(page);
});

test('the database goes back to an older copy, and the person whose words it lacks is there: theirs count, also when others are quicker', async () => {
  const page = await newPage(app, ann);
  const [a, b] = [await join(page, ann), await join(page, ben)];
  a.type('in the backup');
  await settled(page);
  const restore = await backup(page);
  a.type('ann one');
  b.type('ben');
  await settled(page);
  await closeAllCollabRooms();
  await restore();

  const onItsWay = new Y.Doc(); // Ann's browser is there, its answer to the server's sync request is not
  onItsWay.clientID = a.doc.clientID;
  const annBack = await join(page, ann, onItsWay);
  const benBack = await join(page, ben, b.doc);
  assert.doesNotMatch(await stored(page), /ann one/, 'not from somebody else while she is there');
  annBack.update(Y.encodeStateAsUpdate(a.doc));
  benBack.type('and on');
  await settled(page);
  for (const text of ['in the backup', 'ann one', 'ben', 'and on']) assert.equal((await stored(page)).split(`>${text}<`).length, 2, text);
  assert.deepEqual([annBack.closes, benBack.closes], [[], []]);
  nobodyBlamed(page);
});

test('the id of somebody who has left stays theirs while their last words wait to be stored', async () => {
  const page = await newPage(app, ann);
  const [writer, forger] = [await join(page, ann), await join(page, ben)];
  let release!: () => void;
  let reach!: () => void;
  const reached = new Promise<void>((resolve) => (reach = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  setCollabWriterForTest({ beforeBatchPersist: () => (reach(), released) });
  const before = clockOf(writer.doc);
  forger.type('being stored');
  await reached;
  writer.type('last words');
  writer.leave();
  forger.answer(collected(writer.doc.clientID, 3, before));
  release();
  await settled(page);
  assert.match(await stored(page), /last words/);
  const back = await join(page, ann, writer.doc);
  back.type('and back');
  await settled(page);
  assert.match(await stored(page), /and back/);
  assert.deepEqual(back.closes, []);
});

test('whose an id is', () => {
  const doc = new Y.Doc();
  const ids = new IdOwners();
  const nobody = () => false;
  const everybody = () => true;
  const edit = { userId: 'ben', own: true };
  const reply = { userId: 'ben', own: false };
  const admit = (id: number, sender: typeof edit, present: (userId: string) => boolean) => {
    const update = collected(id);
    return ids.admit(update, assertUsableUpdate(update), doc, sender, present);
  };
  assert.ok(ids.claim(1, 'ann'));
  assert.ok(ids.claim(1, 'ann'), 'again, after a reconnect');
  assert.ok(!ids.claim(1, 'ben'));
  assert.equal(admit(1, edit, nobody), null, 'nobody writes under the id of another, here or not');
  assert.equal(assertUsableUpdate(admit(1, reply, everybody)!).size, 0, 'their own browser sends it');
  assert.ok(ids.claim(1, 'ann'), 'and it stays theirs');
  assert.equal(assertUsableUpdate(admit(1, reply, nobody)!).size, 1, 'after a restored backup only others may have it');
  assert.ok(!ids.claim(1, 'ann'), 'then their browser has to start afresh');
  assert.equal(assertUsableUpdate(admit(1, { userId: 'cem', own: false }, everybody)!).size, 1, 'and a third may have more of it');

  assert.ok(admit(2, edit, everybody));
  assert.ok(!ids.claim(2, 'ann'), 'who writes under an id without naming it has it as well');
  assert.ok(admit(2, edit, everybody));
  Y.applyUpdate(doc, collected(3));
  assert.ok(admit(3, edit, everybody));
  assert.ok(ids.claim(3, 'ann'), 'what the page has already is nothing new, so it says nothing about the id');
});

test('an update with something of several people loses only what is not to be taken from its sender', () => {
  const ids = new IdOwners();
  ids.claim(1, 'ann');
  const update = Y.mergeUpdates([collected(1), collected(2), collected(3)]);
  const rest = ids.admit(update, assertUsableUpdate(update), new Y.Doc(), { userId: 'ben', own: false }, () => true)!;
  assert.deepEqual([...assertUsableUpdate(rest).keys()].sort(), [2, 3]);
});

test('one person cannot fill the memory with ids, and does not use up those of others', () => {
  const ids = new IdOwners();
  const ends = new Map(Array.from({ length: MAX_IDS_PER_PERSON }, (_, i) => [i + 1, 1]));
  const admit = (more: ReadonlyMap<number, number>, userId: string, own: boolean) => ids.admit(collected(1), more, new Y.Doc(), { userId, own }, () => true);
  assert.ok(admit(ends, 'ben', false));
  const next = new Map([[MAX_IDS_PER_PERSON + 1, 1]]);
  assert.equal(admit(next, 'ben', false), null);
  assert.ok(!ids.claim(MAX_IDS_PER_PERSON + 1, 'ben'));
  assert.ok(ids.claim(MAX_IDS_PER_PERSON + 1, 'ann'));
});
