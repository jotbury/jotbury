// Who a notification about a mention names, when what comes into the page was not written by the person whose message let
// it in. Somebody could mention Cleo in Bert's name: they sent the mention so that it waited for the next key Bert would
// press, and it came in with that key (third tester, 2026-12-22). Nobody is named for what they did not write.

import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import * as Y from 'yjs';
import { buildApp } from '../src/app.ts';
import { closeAllCollabRooms, flushRoomState, getRoomForTest } from '../src/collab/rooms.ts';
import { clearCollabTicketState } from '../src/collab/tickets.ts';
import { closeDatabasePools } from '../src/db.ts';
import type { Actor, App } from './guests-helpers.ts';
import { openSuper } from './helpers/collab-server.ts';
import { newPage, type Page, type Peer, team } from './helpers/collab-room.ts';

let app: App;
let superC: pg.Client;
let anna: Actor;
let bert: Actor;
let cleo: Actor;

before(async () => {
  app = buildApp();
  superC = await openSuper();
  [anna, bert, cleo] = await team(app, 2);
});

beforeEach(() => clearCollabTicketState());
afterEach(() => closeAllCollabRooms());

after(async () => {
  await app.close();
  await superC.end();
  await closeDatabasePools();
});

/** Everything received so far is in the page. */
async function arrived(page: Page): Promise<void> {
  const room = getRoomForTest(page.id) as never as { opQueue: Promise<void> };
  for (let seen: unknown = null; seen !== room.opQueue; ) {
    seen = room.opQueue;
    await room.opQueue;
  }
}

/** ...and the page is saved. */
async function saved(page: Page): Promise<void> {
  await arrived(page);
  await flushRoomState(page.id);
}

/** Who has been told about a mention on the page, and in whose name. */
async function told(page: Page): Promise<string[]> {
  const { rows } = await superC.query<{ user_id: string; actor_id: string }>(
    `SELECT user_id, actor_id FROM notifications WHERE page_id = $1 AND kind = 'doc_mention' ORDER BY created_at`,
    [page.id],
  );
  const name = (id: string) => Object.entries({ anna, bert, cleo }).find(([, a]) => a.userId === id)![0];
  return rows.map((r) => `${name(r.user_id)} by ${name(r.actor_id)}`);
}

function mentions(person: Actor): Y.XmlElement {
  const mention = new Y.XmlElement('mention');
  for (const [key, value] of Object.entries({ kind: 'user', id: person.userId, label: person.name })) mention.setAttribute(key, value);
  const p = new Y.XmlElement('paragraph');
  p.insert(0, [mention]);
  return p;
}

const words = (doc: Y.Doc) => (doc.getXmlFragment('default').get(0) as Y.XmlElement).get(0) as Y.XmlText;
const press = (peer: Peer, key: string) => words(peer.doc).insert(words(peer.doc).length, key);

/** What `change` does to the page, written under the id `as`, in an update that waits until `peer` presses a key. */
function waitingFor(peer: Peer, as: number, change: (root: Y.XmlFragment) => void): Uint8Array {
  const future = new Y.Doc();
  Y.applyUpdate(future, Y.encodeStateAsUpdate(peer.doc));
  future.clientID = peer.doc.clientID;
  words(future).insert(words(future).length, '?');
  const theirs = new Y.Doc();
  Y.applyUpdate(theirs, Y.encodeStateAsUpdate(future));
  theirs.clientID = as;
  const before = Y.encodeStateVector(theirs);
  words(theirs).insert(words(theirs).length, ' ');
  change(theirs.getXmlFragment('default'));
  return Y.encodeStateAsUpdate(theirs, before);
}

/** A page with one line of Bert's, open in his browser and in Anna's. */
async function together(): Promise<{ page: Page; a: Peer; b: Peer }> {
  const page = await newPage(app, anna);
  const [a, b] = [await page.join(anna), await page.join(bert)];
  b.type('line');
  await saved(page);
  return { page, a, b };
}

test('a mention that waited for the next key of somebody else is told in the name of who wrote it', async () => {
  const { page, a, b } = await together();
  a.update(waitingFor(b, a.doc.clientID, (root) => root.push([mentions(cleo)])));
  await saved(page);
  assert.deepEqual(await told(page), []);
  press(b, 'x');
  await saved(page);
  assert.deepEqual(await told(page), ['cleo by anna']);
});

test('a mention under an id that nobody is known to write with, brought by one and let in by another: nobody is named, and nobody is told', async () => {
  const { page, a, b } = await together();
  a.answer(waitingFor(b, 77, (root) => root.push([mentions(cleo)])));
  await saved(page);
  press(b, 'x');
  await saved(page);
  assert.match(b.text(), /mention/);
  assert.deepEqual(await told(page), []);
});

test('...but whoever mentions the same person as well, before the page is saved, is named', async () => {
  const { page, a, b } = await together();
  a.answer(waitingFor(b, 77, (root) => root.push([mentions(cleo)])));
  press(b, 'x');
  b.type((root) => root.push([mentions(cleo)]));
  await saved(page);
  assert.deepEqual(await told(page), ['cleo by bert']);
});

test('words of somebody who is away, brought by another browser: that one is not named for the mention in them', async () => {
  const { page, a, b } = await together();
  a.leave();
  const brought = new Y.Doc();
  Y.applyUpdate(brought, Y.encodeStateAsUpdate(a.doc));
  brought.clientID = a.doc.clientID;
  const before = Y.encodeStateVector(brought);
  brought.getXmlFragment('default').push([mentions(cleo)]);
  b.answer(Y.encodeStateAsUpdate(brought, before));
  await saved(page);
  assert.match(getRoomForTest(page.id)!.doc.getXmlFragment('default').toString(), /mention/);
  assert.deepEqual(await told(page), []);
});

test('a deletion made in advance, of a mention that somebody is about to type, does not count as theirs: they type it again, and the person is told', async () => {
  const { page, a, b } = await together();
  a.type((root) => root.push([mentions(cleo)]));
  await saved(page);
  a.type((root) => root.delete(root.length - 1, 1));
  await arrived(page);
  assert.doesNotMatch(b.text(), /mention/);
  const next = new Y.Doc();
  Y.applyUpdate(next, Y.encodeStateAsUpdate(b.doc));
  next.clientID = b.doc.clientID;
  next.getXmlFragment('default').push([mentions(cleo)]);
  const before = Y.encodeStateVector(next);
  next.getXmlFragment('default').delete(1, 1);
  a.update(Y.encodeStateAsUpdate(next, before));
  b.type((root) => root.push([mentions(cleo)]));
  await saved(page);
  assert.doesNotMatch(b.text(), /mention/);
  b.type((root) => root.push([mentions(cleo)]));
  await saved(page);
  assert.match(b.text(), /mention/);
  assert.deepEqual(await told(page), ['cleo by anna', 'cleo by bert']);
});

test('a mention that somebody cuts, and pastes after the page has been saved, is the old one: nobody is told again', async () => {
  const { page, a, b } = await together();
  a.type((root) => root.push([mentions(cleo)]));
  await saved(page);
  b.type((root) => root.delete(root.length - 1, 1));
  await saved(page);
  b.type((root) => root.push([mentions(cleo)]));
  await saved(page);
  assert.deepEqual(await told(page), ['cleo by anna']);
});
