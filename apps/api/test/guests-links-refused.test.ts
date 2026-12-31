// A page that a guest can reach takes no page links and no mentions (section 10 of the guests design, item 4). Until
// 2026-12-25 the editor of a member offered them all the same, and what was typed after one was lost with it. Now whoever may
// write is told that the page takes none, and the words of an edit that is refused all the same are kept in the history.

import { test, before, beforeEach, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import * as Y from 'yjs';
import { buildApp } from '../src/app.ts';
import { lateTextKept } from '../src/collab/late-edits.ts';
import { closeAllCollabRooms, getRoomForTest, recheckPageCollabClients, setCollabWriterForTest } from '../src/collab/rooms.ts';
import { clearCollabTicketState } from '../src/collab/tickets.ts';
import { closeDatabasePools } from '../src/db.ts';
import { type Actor, addMember, type App, auth, inviteNewGuest, paragraph as block, registerActor, writeDoc } from './guests-helpers.ts';
import { openSuper, savedText } from './helpers/collab-server.ts';
import { withoutFunction } from './helpers/without-function.ts';
import { eventually, guestsAsStarted, newPage, type Page, paragraph, type Peer, rightsAsked } from './helpers/collab-room.ts';

const NONE = 'linksRefused';

let app: App;
let superC: pg.Client;
let owner: Actor;
let piet: Actor;
let vera: Actor;

before(async () => {
  app = buildApp();
  superC = await openSuper();
  owner = await registerActor(app, 'links-owner');
  piet = await registerActor(app, 'piet-colleague');
  vera = await registerActor(app, 'vera');
  await addMember(app, owner, piet, 'editor');
  await addMember(app, owner, vera, 'viewer');
});
beforeEach(() => {
  process.env.JOTBURY_GUESTS = '1';
  clearCollabTicketState();
});
afterEach(async () => {
  setCollabWriterForTest(null);
  await closeAllCollabRooms();
  guestsAsStarted();
});
after(async () => {
  await app.close();
  await superC.end();
  await closeDatabasePools();
});

/** What a browser was told of its rights, one after the other. */
const told = ({ control }: Peer) => control.filter((m) => m.type === 'ready' || m.type === 'readOnly').map(({ type, readOnly, renewing, linksRefused }) =>
  ({ type, readOnly, ...(renewing && { renewing }), ...(linksRefused !== undefined && { linksRefused }) }));

async function sharedPage(text = 'plan'): Promise<{ page: Page; guest: Actor }> {
  const page = await newPage(app, owner);
  await writeDoc(app, owner, page.id, block(text));
  return { page, guest: await inviteNewGuest(app, superC, owner, page.id, 'editor', 'links-guest') };
}

const removeGuest = async (page: Page, guest: Actor) => {
  const res = await app.inject({ method: 'DELETE', url: `/pages/${page.id}/access/grants/${guest.userId}`, headers: auth(owner.token) });
  assert.equal(res.statusCode, 200, res.body);
};

/** "Ask <mention> about the plan" on a new line, as the editor writes it. */
function askPiet(root: Y.XmlFragment): void {
  const line = new Y.XmlElement('paragraph');
  const mention = new Y.XmlElement('mention');
  for (const [name, value] of Object.entries({ kind: 'user', id: piet.userId, label: piet.name })) mention.setAttribute(name, value);
  line.insert(0, [new Y.XmlText('Ask '), mention, new Y.XmlText(' about the plan')]);
  root.push([line]);
}

async function history(page: Page): Promise<Array<{ by: string; content: string }>> {
  const { rows } = await superC.query(`SELECT author_user_id AS by, content::text FROM page_versions WHERE page_id = $1 AND content::text LIKE '%about the plan%'`, [page.id]);
  return rows;
}

test('who may write a page with a guest is told that it takes no links; who may only read it is not', async () => {
  const { page, guest } = await sharedPage();
  const [writer, reader, outside] = [await page.join(owner), await page.join(vera, { canWrite: false }), await page.join(guest, { guest: true })];
  await rightsAsked(page);
  assert.deepEqual(told(writer), [{ type: 'ready', readOnly: false, [NONE]: true }]);
  assert.deepEqual(told(outside), [{ type: 'ready', readOnly: false, [NONE]: true }]);
  assert.deepEqual(told(reader), [{ type: 'ready', readOnly: true }]);
  assert.doesNotMatch(JSON.stringify(reader.control), /links|guest/i);
});

test('a page without a guest says nothing about links, and neither does a server with guests off', async () => {
  const page = await newPage(app, owner);
  const alone = await page.join(owner);
  await rightsAsked(page);
  assert.deepEqual(told(alone), [{ type: 'ready', readOnly: false }]);
  await closeAllCollabRooms();
  const { page: shared } = await sharedPage();
  delete process.env.JOTBURY_GUESTS;
  assert.deepEqual(told(await shared.join(owner)), [{ type: 'ready', readOnly: false }]);
});

test('the first guest gives everybody a new connection, which says so; when the last one goes the open page hears of it', async () => {
  const page = await newPage(app, owner);
  await writeDoc(app, owner, page.id, block('plan'));
  const before = await page.join(owner);
  await rightsAsked(page);
  const guest = await inviteNewGuest(app, superC, owner, page.id, 'viewer', 'links-live');
  assert.deepEqual(before.closes, [{ code: 4009, reason: 'external_update' }]);

  const [writer, reader] = [await page.join(owner), await page.join(vera, { canWrite: false })];
  await rightsAsked(page);
  assert.equal(told(writer).at(-1)![NONE], true);
  await removeGuest(page, guest);
  assert.deepEqual(told(writer), [{ type: 'ready', readOnly: false, [NONE]: true }, { type: 'readOnly', readOnly: false }]);
  assert.deepEqual(told(reader), [{ type: 'ready', readOnly: true }], 'nothing has changed for who may only read');
  assert.deepEqual([writer.closes, reader.closes], [[], []]);
  await recheckPageCollabClients(page.id);
  assert.equal(told(writer).length, 2, 'told once');
});

test('an invite that runs out, or is taken back, is found out by the next look at the rights', async () => {
  setCollabWriterForTest({ accessRecheckMs: 20 });
  const page = await newPage(app, owner);
  await writeDoc(app, owner, page.id, block('plan'));
  const res = await app.inject({ method: 'POST', url: `/pages/${page.id}/guests`, headers: auth(owner.token), payload: { email: `${randomUUID()}@example.com`, role: 'viewer' } });
  assert.equal(res.statusCode, 200, res.body);
  const writer = await page.join(owner);
  assert.equal(told(writer)[0][NONE], true, 'an invite that nobody has accepted counts');
  await superC.query(`UPDATE invites SET expires_at = now() - interval '1 minute' WHERE page_id = $1`, [page.id]);
  await eventually('the browser hears of it', () => told(writer).length > 1);
  assert.deepEqual(told(writer).at(-1), { type: 'readOnly', readOnly: false });
});

test('when the database cannot say whether a guest is left, the page goes on refusing links', async () => {
  const { page } = await sharedPage();
  const writer = await page.join(owner);
  await rightsAsked(page);
  await withoutFunction('page_has_guest_access', 'refused', () => recheckPageCollabClients(page.id));
  assert.equal((getRoomForTest(page.id) as unknown as { guestReachable: boolean }).guestReachable, true);
  assert.deepEqual(told(writer), [{ type: 'ready', readOnly: false, [NONE]: true }]);
  assert.deepEqual(writer.closes, []);
});

test('who may write again after having only read is told with that', async () => {
  const { page } = await sharedPage();
  const writer = await page.join(piet, { canWrite: false });
  await eventually('the rights are looked up', () => told(writer).length > 1);
  assert.deepEqual(told(writer), [{ type: 'ready', readOnly: true }, { type: 'readOnly', readOnly: false, [NONE]: true }]);
});

test('a mention that is sent all the same is refused as before, and the words around it are kept in the history without the name', async () => {
  const { page } = await sharedPage();
  const writer = await page.join(owner);
  await rightsAsked(page);
  writer.type(askPiet);
  await eventually('refused', () => writer.closes.length > 0);
  assert.deepEqual(writer.closes, [{ code: 4009, reason: 'guest_clean_doc' }]);
  assert.deepEqual(writer.control.slice(-2), [
    { type: 'error', code: 'guest_clean_doc', message: 'pages shared with guests cannot contain page links or mentions' },
    { type: 'reload', reason: 'guest_clean_doc' },
  ]);
  assert.equal(await savedText(superC, page.id).then((text) => /Ask|mention/.test(text)), false, 'nothing of it is on the page');
  assert.deepEqual(await history(page), [], 'the browser may still bring the words itself');
  assert.equal(await lateTextKept(page.id), true);
  const [kept, ...more] = await history(page);
  assert.equal(more.length, 0);
  assert.equal(kept.by, owner.userId);
  assert.match(kept.content, /plan.*Ask .* about the plan/);
  assert.doesNotMatch(kept.content, /mention|piet/i);
});

test('words that the browser has brought to the page itself by then are not kept a second time', async () => {
  const { page } = await sharedPage();
  const writer = await page.join(owner);
  await rightsAsked(page);
  writer.type((root) => {
    const link = new Y.XmlElement('pageLink');
    link.setAttribute('pageId', page.id);
    root.push([paragraph('A line about the plan'), link]);
  });
  await eventually('refused', () => writer.closes.length > 0);
  const again = await page.join(owner);
  again.type('A line about the plan');
  await closeAllCollabRooms();
  assert.match(await savedText(superC, page.id), /A line about the plan/);
  const before = await history(page);
  assert.equal(await lateTextKept(page.id), true);
  assert.deepEqual(await history(page), before);
});
