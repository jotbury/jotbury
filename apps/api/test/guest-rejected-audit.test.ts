// A live edit with forbidden content is refused, and whoever sent it is suspended from the page and put on record. For a
// guest nothing was put on record: the entry was written by a function that takes members of the workspace only.
process.env.JOTBURY_GUESTS = '1';

import { test, before, beforeEach, after, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import * as Y from 'yjs';
import { buildApp } from '../src/app.ts';
import { closeAllCollabRooms, getRoomForTest } from '../src/collab/rooms.ts';
import { clearCollabTicketState } from '../src/collab/tickets.ts';
import { appUserPrisma, closeDatabasePools } from '../src/db.ts';
import { GUEST_ROUTES, normalizeRoute, USER_SCOPED_GUEST_ROUTES } from '../src/guests/gate.ts';
import { requireAuth, withIdentity } from '../src/middleware/auth.ts';
import { type Actor, addMember, type App, auth, inviteNewGuest, paragraph as docWith, registerActor, writeDoc } from './guests-helpers.ts';
import { openSuper } from './helpers/collab-server.ts';
import { eventually, logged, newPage, type Page, type Peer } from './helpers/collab-room.ts';

const ACTION = 'collab.rejected';

let app: App;
let superC: pg.Client;
let owner: Actor;
let member: Actor;
const routes: Array<{ method: string; url: string }> = [];

before(async () => {
  app = buildApp();
  app.addHook('onRoute', ({ method, url, preHandler, websocket }) => {
    if (websocket || ![preHandler].flat().includes(requireAuth as never)) return;
    for (const m of [method].flat()) if (m !== 'HEAD') routes.push({ method: m, url });
  });
  await app.ready();
  superC = await openSuper();
  owner = await registerActor(app, 'rejected-owner');
  member = await registerActor(app, 'rejected-member');
  await addMember(app, owner, member, 'editor');
});

beforeEach(() => clearCollabTicketState());

afterEach(async () => {
  mock.restoreAll();
  await closeAllCollabRooms();
});

after(async () => {
  await app.close();
  await superC.end();
  await closeDatabasePools();
});

/** A page with one line that a guest may edit. */
async function guestPage(): Promise<{ page: Page; guest: Actor; blockId: string }> {
  const page = await newPage(app, owner);
  const { id: blockId } = await writeDoc(app, owner, page.id, docWith('one line'));
  return { page, guest: await inviteNewGuest(app, superC, owner, page.id, 'editor', 'rejected'), blockId };
}

const script = () => new Y.XmlElement('script');

/** All of `peers` send forbidden content at once, and the server has dealt with it. */
const refused = (page: Page, ...peers: Peer[]) => refusedFor(script, page, ...peers);

async function refusedFor(content: () => Y.XmlElement | Y.XmlText, page: Page, ...peers: Peer[]): Promise<void> {
  const room = getRoomForTest(page.id) as never as { opQueue: Promise<void> };
  for (const peer of peers) peer.type((root) => root.insert(0, [content()]));
  await eventually('everybody is sent away', () => peers.every((p) => p.closes.length > 0));
  await room.opQueue;
  assert.deepEqual(peers.map((p) => p.closes), peers.map(() => [{ code: 4008, reason: 'invalid document' }]));
}

/** Has `happens` take place between the refusal and the entry about it: before the first question to the database after the
 *  room was given up, or as late as before a member's entry is written. Any earlier, and the server learns of it when it
 *  looks at the edit. */
function beforeTheEntry(page: Page, happens: () => Promise<unknown>, late = false): void {
  type Tx = { $queryRawUnsafe: (sql: string, ...params: unknown[]) => Promise<unknown> };
  type Work = (tx: Tx) => Promise<unknown>;
  const room = getRoomForTest(page.id) as never as { poisoned: boolean };
  const ask = appUserPrisma.$transaction.bind(appUserPrisma) as never as (work: Work, ...rest: unknown[]) => Promise<unknown>;
  let over = false;
  mock.method(appUserPrisma, '$transaction', async (work: Work, ...rest: unknown[]) => {
    if (!room.poisoned || over) return ask(work, ...rest);
    over = true;
    if (!late) {
      await happens();
      return ask(work, ...rest);
    }
    return ask((tx) => {
      const write = async (sql: string, ...params: unknown[]) => {
        if (sql.includes('record_audit_log')) await happens();
        return tx.$queryRawUnsafe(sql, ...params);
      };
      return work(new Proxy(tx, { get: (of, key) => (key === '$queryRawUnsafe' ? write : Reflect.get(of, key)) }));
    }, ...rest);
  });
}

const entries = async (page: Page) =>
  (
    await superC.query(
      `SELECT workspace_id, actor_user_id, actor_kind, target_type, meta FROM audit_log WHERE action = $1 AND target_id = $2 ORDER BY created_at`,
      [ACTION, page.id],
    )
  ).rows;

const entryOf = ({ userId }: Actor, { workspaceId }: Page, more = {}) => ({
  workspace_id: workspaceId,
  actor_user_id: userId,
  actor_kind: 'user',
  target_type: 'page',
  meta: { reasonCount: 1, reason: 'document contains disallowed nodes, marks, or attributes', ...more },
});

test('a refused edit of a guest leaves one entry: the guest, the page, its workspace', async () => {
  const { page, guest } = await guestPage();
  const lines = await logged(async () => refused(page, await page.join(guest, { guest: true }), await page.join(guest, { guest: true })));
  assert.deepEqual(await entries(page), [entryOf(guest, page, { guest: true })]);
  assert.deepEqual(lines.filter((l) => l.msg === 'audit write failed'), []);

  // Suspended for ten minutes, so there is no second entry before that.
  const again = await app.inject({ method: 'POST', url: '/collab/ticket', headers: auth(guest.token), payload: { pageId: page.id } });
  assert.equal(again.statusCode, 403, again.body);
});

test('a refused edit of a member leaves the entry it always left', async () => {
  const { page } = await guestPage();
  await refused(page, await page.join(member));
  assert.deepEqual(await entries(page), [entryOf(member, page)]);
});

test('a guest and a member at once: one entry each', async () => {
  const { page, guest } = await guestPage();
  await refused(page, await page.join(guest, { guest: true }), await page.join(member));
  const rows = await entries(page);
  const of = ({ userId }: Actor) => rows.filter((e) => e.actor_user_id === userId);
  assert.deepEqual([rows.length, of(guest), of(member)], [2, [entryOf(guest, page, { guest: true })], [entryOf(member, page)]]);
});

test('the reason can name a mark that the sender made up: what looks like an address or a token is blacked out for both', async () => {
  const { page, guest } = await guestPage();
  const madeUp = () => {
    const text = new Y.XmlText();
    text.insert(0, 'words', { 'someone@example.com': 1 });
    return text;
  };
  await refusedFor(madeUp, page, await page.join(guest, { guest: true }));
  await refusedFor(madeUp, page, await page.join(member));
  const reason = 'invalid mark value for [redacted]';
  assert.deepEqual(await entries(page), [entryOf(guest, page, { reason, guest: true }), entryOf(member, page, { reason })]);
});

for (const [who, late] of [['guest', false], ['member', false], ['member', true]] as const) {
  test(`the access of a ${who} has ended a moment before${late ? ', after the look at their role' : ''}: the entry names them, and only operators see it`, async () => {
    const { page, guest } = await guestPage();
    const actor = who === 'guest' ? guest : await registerActor(app, 'rejected-leaver');
    if (who === 'member') await addMember(app, owner, actor, 'editor');
    const peer = await page.join(actor, { guest: who === 'guest' });
    beforeTheEntry(page, async () => {
      const { rowCount } =
        who === 'guest'
          ? await superC.query('DELETE FROM page_permissions WHERE page_id = $1 AND user_id = $2', [page.id, actor.userId])
          : await superC.query('DELETE FROM workspace_members WHERE workspace_id = $1 AND user_id = $2', [page.workspaceId, actor.userId]);
      assert.equal(rowCount, 1);
    }, late);
    await refused(page, peer);
    assert.deepEqual(await entries(page), [{ ...entryOf(actor, page, { accessEnded: true, workspaceId: page.workspaceId }), workspace_id: null }]);
    const seen = (user: Actor) => withIdentity(user.userId, (tx) => tx.auditLog.count({ where: { action: ACTION, targetId: page.id } }));
    assert.deepEqual([await seen(owner), await seen(actor)], [0, 0]);
  });
}

test('the database does not answer: the log says so, and nobody gets an entry for ended access', async () => {
  const { page, guest } = await guestPage();
  const peer = await page.join(guest, { guest: true });
  beforeTheEntry(page, () => Promise.reject(new Error('connection lost')));
  const lines = await logged(() => refused(page, peer));
  assert.deepEqual(lines.filter((l) => l.msg === 'audit write failed').map((l) => l.action), [ACTION]);
  assert.deepEqual(await entries(page), []);
});

test('the entry is refused for a page without a grant, for a guest and for everybody else', async () => {
  const { page, guest } = await guestPage();
  const other = await newPage(app, owner);
  const stranger = await registerActor(app, 'rejected-stranger');
  const write = (actor: Actor, target: Page) =>
    withIdentity(actor.userId, (tx) => tx.$queryRawUnsafe(`SELECT public.record_guest_audit($1, $2, '{}'::jsonb)::text AS ok`, target.id, ACTION));
  const notAGuest = /42501.*not a guest of this page/s;
  for (const [actor, target] of [[guest, other], [stranger, page], [member, page], [owner, page]] as const) {
    await assert.rejects(write(actor, target), notAGuest);
  }
  await superC.query('DELETE FROM page_permissions WHERE page_id = $1 AND user_id = $2', [page.id, guest.userId]);
  await assert.rejects(write(guest, page), notAGuest);
  assert.deepEqual([...(await entries(page)), ...(await entries(other))], []);
});

test('a guest cannot write the entry themselves, whatever is sent to any route', async () => {
  const { page, guest, blockId } = await guestPage();
  const allowed = new Set([...Object.keys(GUEST_ROUTES), ...USER_SCOPED_GUEST_ROUTES]);
  const answered = new Set<string>();
  const content = JSON.stringify(docWith('words'));
  const all = { pageId: page.id, workspaceId: owner.workspaceId, type: 'doc', content, body: ACTION };
  // Some routes refuse a field they do not know, so each gets small bodies as well.
  const bodies = [{ content }, { body: ACTION }, { pageId: page.id }, all, { ...all, action: ACTION, p_action: ACTION, reason: 'x', meta: { action: ACTION } }];
  for (const { method, url } of routes) {
    const target = url.replace(/:[A-Za-z]+/g, (_, at: number) => (at !== url.indexOf(':') ? ACTION : url.includes('/blocks/:') ? blockId : page.id));
    for (const payload of method === 'GET' ? [undefined] : bodies) {
      const res = await app.inject({ method: method as 'GET', url: `${target}?action=${ACTION}`, headers: auth(guest.token), payload });
      const key = `${method} ${normalizeRoute(url)}`;
      if (res.statusCode === 200 && allowed.has(key)) answered.add(key);
    }
  }
  assert.ok(routes.length > 150, `${routes.length} routes`);
  for (const key of ['PATCH /blocks/:id', 'POST /pages/:pageId/comments', 'POST /collab/ticket']) assert.ok(answered.has(key), `${key} has answered the guest`);
  const { rows } = await superC.query('SELECT count(*)::int AS n FROM audit_log WHERE action = $1 AND (actor_user_id = $2 OR target_id = $3)', [ACTION, guest.userId, page.id]);
  assert.equal(rows[0].n, 0);
});
