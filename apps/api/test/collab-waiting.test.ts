// Content that waits in the room for the next character of a chosen person comes in with that character. When it breaks a
// rule, the one who typed must not pay for it: what they typed is stored, they stay connected, and nothing is counted
// against them (found by the third tester, 2026-12-22). collab-blame.test.ts has the same for content that throws.

import { randomUUID } from 'node:crypto';
import { test, before, beforeEach, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import * as Y from 'yjs';
import { buildApp } from '../src/app.ts';
import { closeAllCollabRooms, getRoomForTest, setCollabWriterForTest } from '../src/collab/rooms.ts';
import { clearCollabTicketState, collabRefusalCountForTest, isUserBannedFromCollab } from '../src/collab/tickets.ts';
import { closeDatabasePools } from '../src/db.ts';
import { type Actor, type App, auth, registerActor, shareWithGuest } from './guests-helpers.ts';
import { openSuper, storedYText } from './helpers/collab-server.ts';
import { eventually, newPage, type Page, paragraph, type Peer, team } from './helpers/collab-room.ts';

const SEND_AGAIN = [{ code: 1013, reason: 'edits needed again' }];
const INVALID = [{ code: 4008, reason: 'invalid document' }];

let app: App;
let superC: pg.Client;
let anna: Actor;
let bert: Actor;
let reader: Actor;
const guestsBefore = process.env.JOTBURY_GUESTS;

before(async () => {
  process.env.JOTBURY_GUESTS = '1';
  app = buildApp();
  superC = await openSuper();
  [bert, anna, reader] = await team(app, 2);
});

beforeEach(() => clearCollabTicketState());

afterEach(async () => {
  setCollabWriterForTest(null);
  await closeAllCollabRooms();
});

after(async () => {
  if (guestsBefore === undefined) delete process.env.JOTBURY_GUESTS;
  else process.env.JOTBURY_GUESTS = guestsBefore;
  await app.close();
  await superC.end();
  await closeDatabasePools();
});

/** Everything received so far has been dealt with. */
async function settled(page: Page): Promise<void> {
  const room = getRoomForTest(page.id) as never as { opQueue: Promise<void> };
  for (let seen: unknown = null; seen !== room.opQueue; ) {
    seen = room.opQueue;
    await room.opQueue;
  }
}

const words = (doc: Y.Doc) => (doc.getXmlFragment('default').get(0) as Y.XmlElement).get(0) as Y.XmlText;
/** One key pressed at the end of the first line. */
const press = (peer: Peer, key: string) => words(peer.doc).insert(words(peer.doc).length, key);

/** What `build` does to the page, as an update that waits until `peer` has typed one more character. */
function waitingFor(peer: Peer, build: (root: Y.XmlFragment, line: Y.XmlText) => void, writeAs?: number): Uint8Array {
  const future = new Y.Doc();
  Y.applyUpdate(future, Y.encodeStateAsUpdate(peer.doc));
  future.clientID = peer.doc.clientID;
  words(future).insert(words(future).length, '?');
  const mine = new Y.Doc();
  Y.applyUpdate(mine, Y.encodeStateAsUpdate(future));
  if (writeAs) mine.clientID = writeAs;
  const before = Y.encodeStateVector(mine);
  words(mine).insert(words(mine).length, ' ');
  build(mine.getXmlFragment('default'), words(mine));
  return Y.encodeStateAsUpdate(mine, before);
}

const link = (root: Y.XmlFragment) => {
  const el = new Y.XmlElement('pageLink');
  el.setAttribute('pageId', randomUUID());
  root.push([el]);
};
const mention = (root: Y.XmlFragment) => {
  const el = new Y.XmlElement('mention');
  for (const [name, value] of Object.entries({ kind: 'user', id: reader.userId, label: 'Cleo' })) el.setAttribute(name, value);
  const line = new Y.XmlElement('paragraph');
  line.insert(0, [el]);
  root.push([line]);
};
const refusals = (page: Page) => [bert, anna, reader].map((a) => collabRefusalCountForTest(page.id, a.userId));
const suspended = (page: Page) => [bert, anna, reader].map((a) => isUserBannedFromCollab(page.id, a.userId));

/** A page with a line of Bert's, where Bert, Anna and a reader are. */
async function together(shared = false, role = 'viewer'): Promise<{ page: Page; writer: Peer; attacker: Peer; watcher: Peer; guest: Actor | null }> {
  const page = await newPage(app, bert);
  const guest = shared ? await registerActor(app, 'guest') : null;
  if (guest) {
    const res = await shareWithGuest(app, bert, page.id, guest, role);
    assert.equal(res.statusCode, 200, res.body);
  }
  const [writer, attacker, watcher] = [await page.join(bert), await page.join(anna), await page.join(reader)];
  writer.type('bert ');
  await settled(page);
  return { page, writer, attacker, watcher, guest };
}

/** Bert is there, has not been closed or blamed, and what he typed is stored and shown. */
async function unharmed(page: Page, writer: Peer, watcher: Peer, typed: RegExp): Promise<void> {
  assert.deepEqual([writer.closes, watcher.closes], [[], []]);
  assert.match(await storedYText(superC, page.id), typed);
  assert.match(watcher.text(), typed);
  assert.equal(collabRefusalCountForTest(page.id, bert.userId), 0);
  assert.equal(isUserBannedFromCollab(page.id, bert.userId), false);
}

/** `who` has been disconnected, may not come back for a while, and is the only one named, once. */
async function named(page: Page, who: Peer): Promise<void> {
  assert.deepEqual(who.closes, INVALID);
  assert.ok(who.control.some((m) => m.type === 'reload' && m.reason === 'invalid_document'));
  const ticket = await app.inject({ method: 'POST', url: '/collab/ticket', headers: auth(who.actor.token), payload: { pageId: page.id } });
  assert.equal(ticket.statusCode, 403, ticket.body);
  const { rows } = await superC.query(`SELECT actor_user_id FROM audit_log WHERE target_id = $1 AND action = 'collab.rejected' AND actor_user_id = $2`, [page.id, who.actor.userId]);
  assert.equal(rows.length, 1);
}
const rejections = async (page: Page) => (await superC.query(`SELECT count(*)::int AS n FROM audit_log WHERE target_id = $1 AND action = 'collab.rejected'`, [page.id])).rows[0].n;

for (const kind of ['page link', 'mention']) {
  test(`a ${kind} that waits for the next character, on a page shared with a guest: the character is stored, whoever typed it stays, and its sender is named`, async () => {
    const { page, writer, attacker, watcher } = await together(true);
    attacker.update(waitingFor(writer, kind === 'mention' ? mention : link));
    await settled(page);
    assert.deepEqual(attacker.closes, [], 'nothing has happened yet');
    press(writer, '1');
    await settled(page);
    await unharmed(page, writer, watcher, /bert 1/);
    await named(page, attacker);
    assert.equal(await rejections(page), 1);
    assert.equal(getRoomForTest(page.id)!.parkedUpdates.size, 0);
    assert.doesNotMatch(await storedYText(superC, page.id), /<(pagelink|mention)/i);
    press(writer, '2');
    await settled(page);
    await unharmed(page, writer, watcher, /bert 12/);
  });
}

test('it is the sender who is named, by what the server saw arrive: a guest who writes it under the Yjs id of a third person', async () => {
  const { page, writer, attacker, watcher, guest } = await together(true, 'editor');
  const evil = await page.join(guest!, { guest: true });
  await settled(page);
  evil.answer(waitingFor(writer, link, attacker.doc.clientID)); // an answer to a sync request may hold what others wrote
  await settled(page);
  press(writer, '1');
  await settled(page);
  await unharmed(page, writer, watcher, /bert 1/);
  await named(page, evil);
  assert.deepEqual([attacker.closes, await rejections(page)], [[], 1]);
});

test('the same again as soon as they have typed, with one account after the other: not one word is lost', async () => {
  const { page, writer, guest } = await together(true, 'editor');
  for (const [round, who] of [anna, reader, guest!].entries()) {
    const attacker = await page.join(who, { guest: who === guest });
    await settled(page);
    attacker.update(waitingFor(writer, link));
    await settled(page);
    press(writer, `word${round} `);
    await settled(page);
    await named(page, attacker);
    attacker.update(waitingFor(writer, link)); // goes on sending on the closed connection
    press(writer, 'next ');
    await settled(page);
  }
  assert.deepEqual(writer.closes, []);
  assert.match(await storedYText(superC, page.id), /bert word0 next word1 next word2 next /);
  assert.equal(await rejections(page), 3);
});

test('when it would cost too much to find out whose it is, nobody is named, and whoever typed is still not the one to pay', async () => {
  const { page, writer, attacker, watcher } = await together(true);
  setCollabWriterForTest({ attributionBudget: { maxBytes: 1 } });
  attacker.update(waitingFor(writer, link));
  await settled(page);
  press(writer, '1');
  await settled(page);
  await unharmed(page, writer, watcher, /bert 1/);
  assert.deepEqual([attacker.closes, suspended(page)], [SEND_AGAIN, [false, false, false]]);

  // Sent again it is theirs alone, and they are told what is wrong with it.
  const back = await page.join(anna);
  back.type(link);
  await settled(page);
  assert.deepEqual(back.closes, [{ code: 4009, reason: 'guest_clean_doc' }]);
  assert.ok(back.control.some((m) => m.code === 'guest_clean_doc'));
});

test('a link of their own that waited for their own next words: they are told, and nobody is suspended', async () => {
  const { page, writer, attacker, watcher } = await together(true);
  attacker.update(waitingFor(attacker, link));
  await settled(page);
  press(attacker, '1');
  await settled(page);
  assert.deepEqual(attacker.closes, [{ code: 4009, reason: 'guest_clean_doc' }]);
  assert.deepEqual([writer.closes, watcher.closes, suspended(page), await rejections(page)], [[], [], [false, false, false], 0]);
});

test('a trap for somebody who has a link of their own waiting: only who set the trap is named', async () => {
  const { page, writer, attacker, watcher } = await together(true);
  writer.update(waitingFor(writer, link));
  attacker.update(waitingFor(writer, link));
  await settled(page);
  assert.equal(getRoomForTest(page.id)!.parkedUpdates.size, 2);
  press(writer, '1');
  await settled(page);
  assert.match(await storedYText(superC, page.id), /bert 1/);
  await named(page, attacker);
  assert.deepEqual([writer.closes, watcher.closes, suspended(page), await rejections(page)], [SEND_AGAIN, [], [false, true, false], 1]);
});

for (const first of ['the link', 'the character']) {
  test(`a page link and a character of somebody else in one batch (${first} first): the character is stored, whoever sent the link is told`, async () => {
    const { page, writer, attacker, watcher } = await together(true);
    if (first === 'the character') press(writer, '1');
    attacker.type(link);
    if (first === 'the link') press(writer, '1');
    await settled(page);
    await unharmed(page, writer, watcher, /bert 1/);
    assert.deepEqual(attacker.closes, [{ code: 4009, reason: 'guest_clean_doc' }]);
  });
}

test('a page link that waits for a character that comes in the same batch: the character is stored', async () => {
  const { page, writer, attacker, watcher } = await together(true);
  attacker.update(waitingFor(writer, link));
  press(writer, '1');
  await settled(page);
  await unharmed(page, writer, watcher, /bert 1/);
  await named(page, attacker);
});

test('forbidden content that waits for the next character: its sender is named, everybody else goes on', async () => {
  const { page, writer, attacker, watcher } = await together();
  attacker.update(waitingFor(writer, (root) => root.push([new Y.XmlElement('script')])));
  await settled(page);
  press(writer, '1');
  await settled(page);
  await unharmed(page, writer, watcher, /bert 1/);
  await named(page, attacker);
  assert.equal(await rejections(page), 1);
  press(writer, '2');
  await settled(page);
  assert.match(watcher.text(), /bert 12/);
});

test('a text that is too long only together with what waited: whoever typed one character is not refused for it', async () => {
  const { page, writer, watcher } = await together();
  for (let round = 0; round < 5; round++) {
    const attacker = await page.join(anna);
    await settled(page);
    attacker.update(waitingFor(writer, (_, line) => line.insert(line.length, 'x'.repeat(199_998))));
    await settled(page);
    press(writer, String(round));
    await settled(page);
    assert.deepEqual(attacker.closes, SEND_AGAIN, `round ${round}`);
  }
  await unharmed(page, writer, watcher, /bert 01234/);
  assert.deepEqual(suspended(page), [false, true, false]);
});

test('it comes in with words that had to wait themselves, while somebody else has words that wait: only whoever left it pays', async () => {
  const { page, writer, attacker, watcher } = await together();
  writer.doc.transact(() => press(writer, '1'), 'remote'); // not sent yet
  attacker.update(waitingFor(writer, (_, line) => line.insert(line.length, 'x'.repeat(199_997))));
  watcher.socket.send = () => undefined; // a slow line: no question gets through
  watcher.doc.transact(() => press(watcher, 'c'), 'remote');
  press(watcher, 'd');
  await settled(page);
  assert.equal(getRoomForTest(page.id)!.parkedUpdates.size, 2);
  press(writer, '2'); // it builds on the 1, and the answer to the server's question brings both
  await settled(page);
  await eventually('stored', async () => /bert 12/.test(await storedYText(superC, page.id)));
  for (const peer of [writer, attacker, watcher]) assert.deepEqual(peer.closes, SEND_AGAIN); // all that waited is forgotten
  assert.deepEqual(refusals(page), [0, 1, 0]);
});

test('two people whose text is too long only together, in one batch: the first goes in, and only the one who goes over is refused', async () => {
  const { page, writer, attacker, watcher } = await together();
  press(writer, '1');
  words(attacker.doc).insert(0, 'x'.repeat(199_995));
  await settled(page);
  await unharmed(page, writer, watcher, /bert 1/);
  assert.deepEqual(attacker.closes, [{ code: 4008, reason: 'document over a size limit' }]);
  assert.deepEqual(refusals(page), [0, 1, 0]);
});

/** Fills the page with ordinary lines, `kB` in all. */
const fill = (peer: Peer, kB: number) => peer.type((root) => root.push(Array.from({ length: kB }, () => paragraph('x'.repeat(1_000)))));
/** 3.9 MB that wait for ever: the first letter of them never comes. */
function neverComplete(): Uint8Array {
  const doc = new Y.Doc();
  const sent: Uint8Array[] = [];
  doc.on('update', (u: Uint8Array) => void sent.push(u));
  doc.getText('aside').insert(0, 'a');
  doc.getText('aside').insert(1, 'x'.repeat(3_900_000));
  return sent[1];
}

test('8 MB that wait for something do not close the page for the others: what they type is stored', async () => {
  const { page, writer, attacker, watcher } = await together();
  fill(writer, 700);
  await settled(page);
  attacker.update(neverComplete());
  await settled(page);
  attacker.update(neverComplete());
  await settled(page);
  press(writer, '1');
  await settled(page);
  await unharmed(page, writer, watcher, /bert 1/);
  assert.equal(getRoomForTest(page.id)!.oversized, false);
});

test('text that waits for the next word of somebody else and would overfill the page: the word goes in, and whoever left it pays, not once but each time', async () => {
  const { page, writer, attacker, watcher } = await together();
  fill(attacker, 2_500);
  await settled(page);
  fill(writer, 2_600);
  await settled(page);
  let left = attacker;
  for (let round = 1; round <= 5; round++) {
    left.update(waitingFor(writer, (root) => root.push(Array.from({ length: 3_800 }, () => paragraph('w'.repeat(1_000))))));
    await settled(page);
    assert.equal(getRoomForTest(page.id)!.parkedUpdates.size, 1, `it waits, round ${round}`);
    press(writer, String(round));
    await settled(page);
    assert.equal(getRoomForTest(page.id)!.oversized, false);
    assert.equal(getRoomForTest(page.id)!.parkedUpdates.size, 0);
    assert.deepEqual(left.closes, SEND_AGAIN);
    assert.deepEqual(refusals(page), [0, round, 0]);
    if (round < 5) left = await page.join(anna);
  }
  assert.deepEqual(suspended(page), [false, true, false]);
  await unharmed(page, writer, watcher, /bert 12345/);
  assert.doesNotMatch(await storedYText(superC, page.id), /www/);
});

test('...nor does anybody pay for text that the page has room for: what waits takes none of it', async () => {
  const { page, writer, attacker, watcher } = await together();
  fill(writer, 300);
  await settled(page);
  for (let i = 0; i < 2; i++) attacker.update(neverComplete());
  await settled(page);
  assert.deepEqual(attacker.closes, []);
  fill(writer, 500);
  press(writer, '1');
  await settled(page);
  await unharmed(page, writer, watcher, /bert 1/);
  assert.deepEqual(attacker.closes, []);
});

test('a page that is full: whoever goes over it is told and disconnected, the others go on', async () => {
  const { page, writer, attacker, watcher } = await together();
  for (let i = 0; i < 2; i++) {
    fill(await page.join(reader), 3_900);
    await settled(page);
  }
  fill(attacker, 900);
  await settled(page);
  assert.deepEqual(attacker.closes, [{ code: 4008, reason: 'document over a size limit' }]);
  assert.ok(attacker.control.some((m) => m.code === 'doc_too_large'));
  assert.ok(attacker.control.some((m) => m.type === 'reload'));
  assert.deepEqual(refusals(page), [0, 1, 0]);
  press(writer, '1');
  await settled(page);
  await unharmed(page, writer, watcher, /bert 1/);
});

test('the page itself has become too large to be stored: whoever types is told, once for all they sent, and nothing is stored or shown', async () => {
  const { page, writer, attacker, watcher } = await together();
  const before = await storedYText(superC, page.id);
  getRoomForTest(page.id)!.oversized = true;
  for (const key of ['1', '2']) press(writer, key);
  press(attacker, '3');
  await settled(page);
  const told = ({ control }: Peer) => control.filter((m) => m.type === 'error').map((m) => m.code);
  assert.deepEqual([writer, attacker, watcher].map(told), [['doc_too_large'], ['doc_too_large'], []]);
  assert.deepEqual([writer, attacker, watcher].map((p) => p.closes), [[], [], []]);
  assert.equal(await storedYText(superC, page.id), before);
  assert.equal(watcher.text(), '<paragraph>bert </paragraph>');
});

test('words that have to wait beside much of somebody else that waits: they are asked for again and stored, and only the large part costs its sender anything', async () => {
  const { page, writer, attacker, watcher } = await together();
  setCollabWriterForTest({ parkedMaxBytesPerRoom: 2_000 });
  attacker.update(waitingFor(watcher, (_, line) => line.insert(line.length, 'x'.repeat(1_900)))); // a line the reader never types
  await settled(page);
  assert.equal(getRoomForTest(page.id)!.parkedUpdates.size, 1);
  // Two edits of Bert, and the second arrives first.
  const sent: Uint8Array[] = [];
  const typing = new Y.Doc();
  Y.applyUpdate(typing, Y.encodeStateAsUpdate(writer.doc));
  typing.on('update', (u: Uint8Array) => void sent.push(u));
  words(typing).insert(5, '1');
  words(typing).insert(6, 'y'.repeat(200));
  for (const update of sent) Y.applyUpdate(writer.doc, update, 'remote');
  writer.update(sent[1]);
  await settled(page);
  assert.deepEqual([writer.closes, attacker.closes], [[], SEND_AGAIN]);
  assert.equal(getRoomForTest(page.id)!.parkedUpdates.size, 0);
  await unharmed(page, writer, watcher, /bert 1y{200}/);
  assert.deepEqual(refusals(page), [0, 1, 0]);
});

test('honest words that waited beside it are asked for again, and stored', async () => {
  const { page, writer, attacker, watcher } = await together(true);
  // The reader's second edit is there before the first.
  const typing = new Y.Doc();
  Y.applyUpdate(typing, Y.encodeStateAsUpdate(watcher.doc));
  const sent: Uint8Array[] = [];
  typing.on('update', (u: Uint8Array) => void sent.push(u));
  for (const text of ['one', 'two']) typing.getXmlFragment('default').push([paragraph(text)]);
  watcher.update(sent[1]);
  attacker.update(waitingFor(writer, link));
  await settled(page);
  press(writer, '1');
  await settled(page);
  assert.deepEqual([writer.closes, watcher.closes, attacker.closes], [[], SEND_AGAIN, INVALID]);
  await page.join(reader, { doc: typing });
  await eventually('stored', async () => /bert 1.*one.*two/s.test(await storedYText(superC, page.id)));
  assert.deepEqual([refusals(page), suspended(page)], [[0, 0, 0], [false, true, false]]);
});
