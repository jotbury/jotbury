// A page that is made private loses its guests and its open guest invites (2026-12-22, decided by the owner): in the same
// transaction, for every page that becomes private, whoever invites, adds or accepts at that moment. Colleagues with a
// grant of their own and public links stay as they are. Whoever wants a guest back has to invite them again.

import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import * as Y from 'yjs';
import { buildApp } from '../src/app.ts';
import { closeAllCollabRooms, readLiveState, recheckPageCollabClients, setCollabWriterForTest } from '../src/collab/rooms.ts';
import { replacementEnd } from '../src/collab/invalidate.ts';
import { materializeDocBlock } from '../src/blocks/service.ts';
import { clearCollabTicketState } from '../src/collab/tickets.ts';
import { closeDatabasePools } from '../src/db.ts';
import { maskEmail } from '../src/members/service.ts';
import {
  type Actor,
  type App,
  SUPER_CFG,
  acceptPendingGuestInvite,
  addMember,
  auth,
  createPage,
  inviteNewGuest,
  paragraph,
  registerActor,
  shareWithGuest,
  sqlAs,
  uniq,
  writeDoc,
} from './guests-helpers.ts';
import { eventually, pageById, paragraph as yParagraph, type Peer } from './helpers/collab-room.ts';

process.env.JOTBURY_GUESTS = '1';

let app: App;
let db: pg.Client;
let admin: Actor; // owns the workspace, has created none of the pages
let maker: Actor; // an editor; creates the pages and makes them private
let colleague: Actor; // another editor
let W: string;

before(async () => {
  db = new pg.Client(SUPER_CFG);
  await db.connect();
  app = buildApp();
  await app.ready();
  admin = await registerActor(app, 'pv-admin');
  W = admin.workspaceId!;
  maker = await member('pv-maker');
  colleague = await member('pv-colleague');
  // Every guest and invite of this file is in one workspace.
  process.env.JOTBURY_GUEST_CAP = '500';
});

afterEach(async () => {
  setCollabWriterForTest(null);
  clearCollabTicketState();
  await closeAllCollabRooms();
});

after(async () => {
  delete process.env.JOTBURY_GUEST_CAP;
  await app.close();
  await db.end();
  await closeDatabasePools();
});

/** A member of the workspace whose pages go there, too. */
async function member(label: string, role = 'editor'): Promise<Actor> {
  const m = await registerActor(app, label);
  await addMember(app, admin, m, role);
  return { ...m, workspaceId: W };
}

type Answer = { status: number; body: any };
async function call(who: Actor | { token: string }, method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: object): Promise<Answer> {
  const res = await app.inject({ method, url, headers: auth(who.token), ...(payload ? { payload } : {}) });
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
}
async function ok(who: Actor, method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: object): Promise<any> {
  const res = await call(who, method, url, payload);
  assert.equal(res.status, 200, `${method} ${url}: ${JSON.stringify(res.body)}`);
  return res.body;
}

const makePrivate = (page: string, who = maker) => call(who, 'PATCH', `/pages/${page}/move-space`, { visibility: 'private' });
const openAgain = (page: string) => ok(maker, 'PATCH', `/pages/${page}/move-space`, { visibility: 'workspace' });
const newPage = (title: string, parentId?: string) => createPage(app, maker, title, { parentId });
const newGuest = (page: string, role = 'editor') => inviteNewGuest(app, db, maker, page, role, 'pv');

/** An open invite: the answer to it has not come yet. */
async function invite(page: string, email = `pv-open-${uniq()}@example.com`): Promise<string> {
  await ok(maker, 'POST', `/pages/${page}/guests`, { email, role: 'viewer' });
  return email;
}

const column = async (sql: string, ...args: unknown[]): Promise<string[]> => (await db.query(sql, args)).rows.map((r) => Object.values(r)[0] as string);
const grantsOn = (page: string) => column(`SELECT user_id FROM page_permissions WHERE page_id = $1 ORDER BY user_id`, page);
const openInvitesOn = (page: string) => column(`SELECT email FROM invites WHERE page_id = $1 AND accepted_at IS NULL ORDER BY email`, page);
const spaceOf = async (page: string) => (await column(`SELECT visibility FROM pages WHERE id = $1`, page))[0];
const isGuest = async (who: Actor) => (await column(`SELECT user_id FROM workspace_guests WHERE workspace_id = $1 AND user_id = $2`, W, who.userId)).length === 1;
const mayRead = async (who: Actor, page: string) => (await call(who, 'GET', `/pages/${page}`)).status === 200;
const removals = async (page: string) =>
  (await db.query(`SELECT actor_user_id, target_type, meta FROM audit_log WHERE target_id = $1 AND action = 'page.grant_remove' ORDER BY created_at, id`, [page])).rows;

// ---------------------------------------------------------------------------------------------------------------
// What goes and what stays
// ---------------------------------------------------------------------------------------------------------------

test('a page made private: its guests and open invites go, with those of every page inside; the colleague with a grant and the public link stay', async () => {
  const [root, elsewhere] = [await newPage('Root'), await newPage('Elsewhere')];
  const [sub, binned] = [await newPage('Sub', root), await newPage('Binned', root)];
  await writeDoc(app, maker, root, paragraph('root text'));
  const [a, b] = [await newGuest(root), await newGuest(sub, 'viewer')];
  assert.equal((await shareWithGuest(app, maker, binned, a, 'viewer')).statusCode, 200);
  assert.equal((await shareWithGuest(app, maker, elsewhere, b, 'viewer')).statusCode, 200);
  const both = await invite(root);
  await invite(sub, both); // the same address on two pages is one person
  const other = await invite(binned);
  const otherToken = (await column(`SELECT token FROM invites WHERE email = $1`, other))[0];
  await ok(maker, 'DELETE', `/pages/${binned}`);
  await ok(maker, 'PUT', `/pages/${root}/access/grants`, { userId: colleague.userId, role: 'viewer' });
  const { token } = await ok(maker, 'POST', `/pages/${root}/share`, { permission: 'view' });
  await writeDoc(app, maker, sub, paragraph('sub text'));
  const { token: toEdit } = await ok(maker, 'POST', `/pages/${sub}/share`, { permission: 'edit' });

  const res = await makePrivate(root);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual([res.body.guestsRemoved, res.body.invitesRemoved], [2, 2]);
  assert.ok(!('closeSessions' in res.body));

  for (const page of [root, sub, binned]) {
    assert.equal(await spaceOf(page), 'private');
    assert.deepEqual(await openInvitesOn(page), []);
  }
  assert.deepEqual([await grantsOn(root), await grantsOn(sub), await grantsOn(binned)], [[colleague.userId], [], []]);
  assert.deepEqual([await mayRead(a, root), await mayRead(b, sub), await mayRead(b, elsewhere)], [false, false, true]);
  assert.deepEqual([await isGuest(a), await isGuest(b)], [false, true], 'whoever has no page left is no guest any more');

  // The colleague and the link: exactly as before.
  assert.equal(await mayRead(colleague, root), true);
  assert.equal(await mayRead(colleague, sub), false, 'their grant is for the one page');
  const link = await app.inject({ method: 'GET', url: `/share/${token}` });
  assert.equal(link.statusCode, 200);
  assert.match(link.body, /root text/);
  const [shown] = (await app.inject({ method: 'GET', url: `/share/${toEdit}` })).json().blocks;
  const visitor = await app.inject({
    method: 'POST',
    url: `/share/${toEdit}/blocks`,
    payload: { blockId: shown.id, position: shown.position, type: 'doc', content: JSON.stringify({ type: 'doc', content: [paragraph('by a visitor')] }) },
  });
  assert.equal(visitor.statusCode, 200, visitor.body);
  assert.match((await column(`SELECT content FROM blocks WHERE page_id = $1 AND type = 'doc'`, sub))[0], /by a visitor/);

  // What the audit log says of each page: how many, and who.
  const [onRoot, onSub, onBinned] = [await removals(root), await removals(sub), await removals(binned)];
  assert.deepEqual([onRoot.length, onSub.length, onBinned.length], [1, 1, 1]);
  for (const [[entry], who] of [[onRoot, a], [onSub, b], [onBinned, a]] as const) {
    assert.deepEqual([entry.actor_user_id, entry.target_type], [maker.userId, 'page']);
    const { inviteIds, ...meta } = entry.meta;
    assert.deepEqual(meta, { guest: true, event: 'guest.removed_by_private', guestCount: 1, inviteCount: 1, granteeIds: [who.userId] });
    assert.equal(inviteIds.length, 1);
    assert.match(inviteIds[0], /^[0-9a-f-]{36}$/);
  }

  // Nobody comes back by themselves: not with the page, not from the bin, not through the old link.
  await ok(maker, 'POST', `/pages/${binned}/restore-from-trash`);
  assert.equal(await spaceOf(binned), 'private');
  await openAgain(root);
  assert.deepEqual([await mayRead(a, root), await mayRead(a, binned), await mayRead(b, sub)], [false, false, false]);
  const dead = await app.inject({ method: 'POST', url: '/auth/accept-invite', payload: { token: otherToken, name: 'Late', password: 'password123' } });
  assert.equal(dead.statusCode, 404, dead.body);
  assert.deepEqual([await openInvitesOn(root), await openInvitesOn(binned)], [[], []]);
});

test('a guest invited to a page that is private already keeps it: when it is moved to private again, and when the page above it becomes private', async () => {
  const [root] = [await newPage('Above')];
  const sub = await newPage('Private inside', root);
  await db.query(`UPDATE pages SET visibility = 'private' WHERE id = $1`, [sub]);
  const [meant, passing] = [await newGuest(sub, 'viewer'), await newGuest(root, 'viewer')];
  const waiting = await invite(sub);
  assert.deepEqual((await ok(maker, 'GET', `/pages/${root}/move-targets`)).losesAccess, { guests: [passing.name], invites: [] });
  assert.deepEqual((await ok(maker, 'GET', `/pages/${sub}/move-targets`)).losesAccess, { guests: [], invites: [] });
  for (const page of [sub, root]) {
    const res = await makePrivate(page);
    assert.deepEqual([res.status, res.body.guestsRemoved, res.body.invitesRemoved], [200, page === root ? 1 : 0, 0]);
    assert.deepEqual([await grantsOn(sub), await openInvitesOn(sub)], [[meant.userId], [waiting]]);
  }
  assert.deepEqual([await mayRead(meant, sub), await mayRead(passing, root)], [true, false]);
  assert.deepEqual(await removals(sub), []);
  // And a new invite, on purpose, to the page that is private now.
  assert.equal((await shareWithGuest(app, maker, root, passing, 'viewer')).statusCode, 200);
  assert.equal(await mayRead(passing, root), true);
});

test('private pages from before this rule keep their guests, and scripts/count-private-guests.sql counts them without naming anybody', async () => {
  const script = readFileSync(new URL('../scripts/count-private-guests.sql', import.meta.url), 'utf8');
  const count = async (): Promise<number[]> => {
    const results = (await db.query(script)) as unknown as pg.QueryResult[];
    return results.flatMap((result) => result.rows ?? []).flatMap((row) => Object.values(row).map(Number));
  };
  const start = await count();
  const since = async () => (await count()).map((n, i) => n - start[i]);

  const root = await newPage('Made private long ago');
  const { id: database } = await ok(maker, 'POST', `/workspaces/${W}/databases`, { name: 'D', parentId: root });
  const [host] = await column(`SELECT page_id FROM databases WHERE id = $1`, database);
  const { id: row } = await ok(maker, 'POST', `/databases/${database}/rows`, { title: 'Row' });
  const inside = await newPage('Under a row', row);
  const meant = await createPage(app, maker, 'Private from the start', { visibility: 'private' });
  const [a, b] = [await newGuest(root), await newGuest(inside, 'viewer')];
  assert.equal((await shareWithGuest(app, maker, inside, a, 'viewer')).statusCode, 200);
  assert.equal((await shareWithGuest(app, maker, meant, b, 'viewer')).statusCode, 200);
  await invite(inside, await invite(root));
  await ok(maker, 'PUT', `/pages/${root}/access/grants`, { userId: colleague.userId, role: 'viewer' });
  assert.deepEqual(await since(), [1, 1, 0, 0, 0], 'so far only the page that was private from the start');

  // The move as the server made it before: the pages, and one entry for the page that was moved.
  await db.query(`UPDATE pages SET visibility = 'private' WHERE id = ANY($1)`, [[root, host, row, inside]]);
  await db.query(
    `INSERT INTO audit_log (id, workspace_id, actor_user_id, action, target_type, target_id, meta, created_at)
     VALUES (gen_random_uuid(), $1, $2, 'page.move_space', 'page', $3, '{"toVisibility":"private"}', now() AT TIME ZONE 'UTC')`,
    [W, maker.userId, root],
  );
  assert.deepEqual(await since(), [3, 2, 2, 1, 2], 'three pages, two guests; one address invited to two pages; two pages were made private afterwards');
  assert.deepEqual([await mayRead(a, root), await mayRead(a, inside), await mayRead(b, meant)], [true, true, true], 'nothing takes them away by itself');
});

test('any other move leaves the guests alone, and does not wait for somebody who is adding one', async () => {
  const page = await newPage('To a teamspace');
  const guest = await newGuest(page, 'viewer');
  const open = await invite(page);
  const team = await ok(admin, 'POST', `/workspaces/${W}/teamspaces`, { name: `T ${uniq()}` });
  await ok(admin, 'POST', `/teamspaces/${team.id}/members`, { userId: maker.userId, role: 'editor' });
  for (const where of [{ visibility: 'teamspace', teamspaceId: team.id }, { visibility: 'workspace' }]) {
    await db.query('BEGIN');
    await db.query('SELECT public.guest_cap_lock($1)', [W]);
    let waited = false;
    const letGo = setTimeout(() => {
      waited = true;
      void db.query('ROLLBACK'); // or a move that waits for this would never answer, and neither would this test
    }, 5_000);
    const res = await call(maker, 'PATCH', `/pages/${page}/move-space`, where).finally(() => clearTimeout(letGo));
    if (!waited) await db.query('ROLLBACK');
    assert.deepEqual([res.status, waited], [200, false], JSON.stringify(res.body));
    assert.deepEqual([res.body.guestsRemoved, res.body.invitesRemoved], [0, 0]);
    assert.deepEqual([await grantsOn(page), await openInvitesOn(page), await mayRead(guest, page)], [[guest.userId], [open], true]);
  }
});

test('a move to private that is refused takes nobody away', async () => {
  const page = await newPage('Refused');
  const guest = await newGuest(page, 'viewer');
  const open = await invite(page);
  for (const who of [admin, colleague]) assert.equal((await makePrivate(page, who)).status, 403);
  assert.equal((await makePrivate(page, guest)).status, 404);
  assert.deepEqual([await spaceOf(page), await grantsOn(page), await openInvitesOn(page)], ['workspace', [guest.userId], [open]]);
});

test('with guests switched off they go as well: they would be back when guests are switched on again', async () => {
  const page = await newPage('Switched off');
  const guest = await newGuest(page, 'viewer');
  process.env.JOTBURY_GUESTS = '0';
  try {
    const res = await makePrivate(page);
    assert.deepEqual([res.status, res.body.guestsRemoved], [200, 1]);
  } finally {
    process.env.JOTBURY_GUESTS = '1';
  }
  assert.equal(await mayRead(guest, page), false);
});

test('more people than one audit entry can hold: every id is in the log', async () => {
  const page = await newPage('Many');
  await db.query(
    `INSERT INTO invites (id, workspace_id, email, role, kind, token, expires_at, created_by, page_id, page_role)
     SELECT gen_random_uuid()::text, $1, 'pv-many-' || n || '@example.com', 'viewer', 'guest', gen_random_uuid()::text, now() + interval '1 day', $2, $3, 'viewer'
       FROM generate_series(1, 21) n`,
    [W, maker.userId, page],
  );
  const ids = await column(`SELECT id FROM invites WHERE page_id = $1`, page);
  assert.equal((await makePrivate(page)).body.invitesRemoved, 21);
  const entries = await removals(page);
  assert.deepEqual(entries.map((e) => [e.meta.inviteCount, e.meta.inviteIds.length]).sort(), [[21, 1], [21, 20]]);
  assert.deepEqual(entries.flatMap((e) => e.meta.inviteIds).sort(), ids.sort());
});

// ---------------------------------------------------------------------------------------------------------------
// Who may know the names
// ---------------------------------------------------------------------------------------------------------------

test('who would lose access is told only to the person who may make the page private: names of guests, masked addresses of open invites', async () => {
  const root = await newPage('Names');
  const sub = await newPage('Names inside', root);
  const [a, b] = [await newGuest(root, 'viewer'), await newGuest(sub, 'viewer')];
  await db.query(`UPDATE users SET name = CASE id WHEN $1 THEN 'Ann Example' ELSE 'Ben Example' END WHERE id IN ($1, $2)`, [a.userId, b.userId]);
  assert.equal((await shareWithGuest(app, maker, sub, a, 'viewer')).statusCode, 200);
  const open = await invite(sub);
  for (const [dead, set] of [['late', `expires_at = now() - interval '1 day'`], ['no', `declined_at = now()`]]) {
    await db.query(`UPDATE invites SET ${set} WHERE email = $1`, [await invite(root, `pv-${dead}-${uniq()}@example.com`)]);
  }
  await ok(maker, 'PUT', `/pages/${root}/access/grants`, { userId: colleague.userId, role: 'editor' });

  const targets = await ok(maker, 'GET', `/pages/${root}/move-targets`);
  assert.equal(targets.private, true);
  assert.deepEqual(targets.losesAccess, { guests: ['Ann Example', 'Ben Example'], invites: [maskEmail(open)] });
  assert.ok(!JSON.stringify(targets).includes(open));
  for (const who of [admin, colleague]) {
    const theirs = await ok(who, 'GET', `/pages/${root}/move-targets`);
    assert.deepEqual([theirs.private, theirs.losesAccess], [false, undefined]);
  }
  assert.equal((await call(a, 'GET', `/pages/${root}/move-targets`)).status, 404);

  // The same for the two functions in the database, whoever calls them.
  const list = (who: Actor, ws = W) => sqlAs(who.userId, `SELECT * FROM public.guests_on_my_pages($1, $2::text[])`, ws, [root, sub]);
  const remove = (who: Actor, ws = W) => sqlAs(who.userId, `SELECT * FROM public.remove_guests_from_private_pages($1, $2::text[])`, ws, [root, sub]);
  assert.equal((await list(maker)).length, 4);
  assert.deepEqual(await remove(maker), [], 'the pages are not private');
  await db.query(`UPDATE pages SET visibility = 'private' WHERE id = ANY($1)`, [[root, sub]]);
  for (const who of [admin, colleague, a, { ...a, userId: '' }]) assert.deepEqual([await list(who), await remove(who)], [[], []]);
  assert.equal((await list(maker)).length, 4);
  // The maker has a workspace of their own, too, and may write there. Named with these pages, it must not open them.
  const [own] = await column(`SELECT workspace_id FROM workspace_members WHERE user_id = $1 AND workspace_id <> $2 AND role = 'owner'`, maker.userId, W);
  assert.ok(own);
  assert.deepEqual([await list(maker, own), await remove(maker, own)], [[], []], 'pages of another workspace');
  await db.query(`UPDATE workspace_members SET role = 'viewer' WHERE workspace_id = $1 AND user_id = $2`, [W, maker.userId]);
  try {
    assert.deepEqual([await list(maker), await remove(maker)], [[], []], 'who may not write in the workspace any more');
    assert.deepEqual([await list(maker, own), await remove(maker, own)], [[], []], 'nor by way of the workspace where they still may');
  } finally {
    await db.query(`UPDATE workspace_members SET role = 'editor' WHERE workspace_id = $1 AND user_id = $2`, [W, maker.userId]);
  }
  assert.equal((await grantsOn(sub)).length, 2);
  assert.equal((await remove(maker)).length, 4);
  for (const fn of ['guests_on_my_pages', 'remove_guests_from_private_pages']) {
    const [open_] = (await db.query(`SELECT has_function_privilege('public', 'public.${fn}(text, text[])', 'execute') AS any`)).rows;
    assert.equal(open_.any, false, fn);
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Every way a page could become private
// ---------------------------------------------------------------------------------------------------------------

test('a page inside a database: when the page that holds the database becomes private, its guests go as well', async () => {
  const host = await newPage('Host');
  const { id: database } = await ok(maker, 'POST', `/workspaces/${W}/databases`, { name: 'D', parentId: host });
  const inside = await newPage('Under a row', (await ok(maker, 'POST', `/databases/${database}/rows`, { title: 'Row' })).id);
  const guest = await newGuest(inside, 'viewer');
  assert.deepEqual((await ok(maker, 'GET', `/pages/${host}/move-targets`)).losesAccess.guests, [guest.name]);
  assert.equal((await makePrivate(host)).body.guestsRemoved, 1);
  assert.deepEqual([await spaceOf(inside), await grantsOn(inside)], ['private', []]);
});

test('no other request makes a page private: not a move under a private page, not a key, not a connection', async () => {
  // All by the owner of the workspace, who may make keys, on a page of their own.
  const [page, hidden] = [await createPage(app, admin, 'Stays'), await createPage(app, admin, 'Hidden', { visibility: 'private' })];
  const guest = await inviteNewGuest(app, db, admin, page, 'viewer', 'pv');
  const key = await call(admin, 'POST', `/workspaces/${W}/tokens`, { name: 'k', scopes: ['workspace:read', 'pages:read', 'pages:write', 'blocks:read', 'blocks:write'] });
  const token = { token: key.body.token as string };
  const tried: Array<[string, Answer, number]> = [
    ['dragged under a private page', await call(admin, 'PATCH', `/pages/${page}`, { parentId: hidden }), 422],
    ['a field of the page', await call(admin, 'PATCH', `/pages/${page}`, { title: 'Stays 2', visibility: 'private' }), 200],
    ['a key, on the route of the dialog', await call(token, 'PATCH', `/pages/${page}/move-space`, { visibility: 'private' }), 403],
    ['a key, on its own route', await call(token, 'PATCH', `/v1/pages/${page}`, { title: 'Stays 3', visibility: 'private', parentId: hidden }), 200],
    ['a key, asking who is a guest', await call(token, 'GET', `/pages/${page}/move-targets`), 403],
  ];
  for (const [what, answer, status] of tried) assert.equal(answer.status, status, `${what}: ${JSON.stringify(answer.body)}`);
  assert.deepEqual([await spaceOf(page), await mayRead(guest, page)], ['workspace', true]);
  // The tools of the MCP server that write pages: none of them moves one.
  const writer = await call(admin, 'POST', `/workspaces/${W}/tokens`, { name: 'w', scopes: ['pages:write', 'blocks:write', 'databases:write'] });
  const tools = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: { ...auth(writer.body.token), accept: 'application/json, text/event-stream' },
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
  });
  assert.equal(tools.statusCode, 200, tools.body);
  assert.match(tools.body, /"create_page"/);
  assert.doesNotMatch(tools.body, /move|visibility|private/i, 'no tool moves a page');
});

test('a copy of a shared page is a new page: it has no guests, and neither has a page created under a private one', async () => {
  const page = await newPage('Original');
  const guest = await newGuest(page, 'viewer');
  await invite(page);
  const copy = await ok(maker, 'POST', `/pages/${page}/duplicate`, {});
  const copyId = copy.id ?? copy.page.id;
  const under = await createPage(app, maker, 'Under', { parentId: await createPage(app, maker, 'Private', { visibility: 'private' }) });
  assert.equal(await spaceOf(under), 'private');
  for (const id of [copyId, under]) assert.deepEqual([await grantsOn(id), await openInvitesOn(id)], [[], []]);
  assert.equal(await mayRead(guest, page), true);
});

// ---------------------------------------------------------------------------------------------------------------
// At the same moment
// ---------------------------------------------------------------------------------------------------------------

/** Sessions of the database that wait for this one, directly. */
const waitingFor = async (pid: number, look: pg.Client): Promise<number[]> =>
  (await look.query(`SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))`, [pid])).rows.map((r) => r.pid as number);

/**
 * `first` is stopped where it writes to `table`: for most the audit log, at their end, when they hold all they have locked
 * and changed. `second` starts then, and has to wait for it. After that both go on. Both answers.
 */
async function overlapping<A, B>(first: () => Promise<A>, second: () => Promise<B>, table = 'audit_log'): Promise<[A, B]> {
  const look = new pg.Client(SUPER_CFG);
  await look.connect();
  let running: [Promise<A>, Promise<B>] | undefined;
  try {
    await db.query('BEGIN');
    await db.query(`LOCK TABLE ${table} IN SHARE ROW EXCLUSIVE MODE`);
    const me = (await db.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
    const one = first();
    let firstPid = 0;
    await eventually('the first one is at its end', async () => ((firstPid = (await waitingFor(me, look))[0] ?? 0) > 0));
    running = [one, second()];
    await eventually('the second one waits for the first', async () => (await waitingFor(firstPid, look)).length > 0);
  } finally {
    await db.query('COMMIT');
    await look.end();
  }
  return Promise.all(running);
}

/** `first` stands still before its commit, holding everything it has, until `meanwhile` is over. */
async function heldAtItsEnd<A>(first: () => Promise<A>, meanwhile: () => Promise<void>): Promise<A> {
  const look = new pg.Client(SUPER_CFG);
  await look.connect();
  let running: Promise<A> | undefined;
  try {
    await db.query('BEGIN');
    await db.query('LOCK TABLE audit_log IN SHARE ROW EXCLUSIVE MODE');
    const me = (await db.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
    running = first();
    await eventually('it is at its end', async () => (await waitingFor(me, look)).length > 0);
    await meanwhile();
  } finally {
    await db.query('COMMIT');
    await look.end();
  }
  return running;
}

/** Each brings one more guest or invite to `page`: what to run, what it answers when it was too late, and who it was. */
const COMERS: Record<string, { late: number; table?: string; come: (page: string) => Promise<() => Promise<Answer>> }> = {
  'somebody with an account accepts an invite': {
    late: 404,
    come: async (page) => {
      const guest = await registerActor(app, 'pv-accepts');
      await invite(page, guest.email);
      return async () => {
        const res = await acceptPendingGuestInvite(app, guest, page);
        return { status: res.statusCode, body: res.body };
      };
    },
  },
  'somebody new accepts an invite': {
    late: 404,
    table: 'workspace_guests', // their acceptance goes to the audit log after its commit
    come: async (page) => {
      const [token] = await column(`SELECT token FROM invites WHERE email = $1`, await invite(page));
      return async () => {
        const res = await app.inject({ method: 'POST', url: '/auth/accept-invite', payload: { token, name: 'New', password: 'password123' } });
        return { status: res.statusCode, body: res.body };
      };
    },
  },
  'the same person invites somebody in another window': {
    late: 409,
    come: async (page) => () => call(maker, 'POST', `/pages/${page}/guests`, { email: `pv-race-${uniq()}@example.com`, role: 'editor' }),
  },
  'a colleague invites somebody': {
    late: 409,
    come: async (page) => () => call(colleague, 'POST', `/pages/${page}/guests`, { email: `pv-race-${uniq()}@example.com`, role: 'editor' }),
  },
  'the same person adds a guest of another page in another window': {
    late: 409,
    come: async (page) => {
      const guest = await newGuest(await newPage('Other page of the guest'), 'viewer');
      return () => call(maker, 'PUT', `/pages/${page}/access/grants`, { userId: guest.userId, role: 'editor' });
    },
  },
  'a colleague adds a guest of another page': {
    late: 403,
    come: async (page) => {
      const guest = await newGuest(await newPage('Other page of the guest'), 'viewer');
      return () => call(colleague, 'PUT', `/pages/${page}/access/grants`, { userId: guest.userId, role: 'editor' });
    },
  },
};

for (const [name, { late, table, come }] of Object.entries(COMERS)) {
  test(`${name}, just before the page becomes private: it goes through, and is gone with the move`, async () => {
    const page = await newPage('Race');
    const comes = await come(page);
    const [came, moved] = await overlapping(comes, () => makePrivate(page), table);
    assert.equal(came.status, 200, JSON.stringify(came.body));
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.equal(moved.body.guestsRemoved + moved.body.invitesRemoved, 1);
    assert.deepEqual([await spaceOf(page), await grantsOn(page), await openInvitesOn(page)], ['private', [], []]);
  });

  test(`${name}, while the page is becoming private: it is refused`, async () => {
    const page = await newPage('Race');
    const comes = await come(page);
    const [moved, came] = await overlapping(() => makePrivate(page), comes);
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.equal(came.status, late, JSON.stringify(came.body));
    assert.deepEqual([await spaceOf(page), await grantsOn(page), await openInvitesOn(page)], ['private', [], []]);
  });
}

test('a guest loses their last two pages at the same moment, one by hand and one by a move to private: they are no guest any more', async () => {
  const [page, other] = [await newPage('Made private'), await newPage('Taken by hand')];
  const guest = await newGuest(page);
  assert.equal((await shareWithGuest(app, maker, other, guest, 'viewer')).statusCode, 200);
  const byHandFirst = () => call(maker, 'DELETE', `/pages/${other}/access/grants/${guest.userId}`);
  const [byHand, moved] = await overlapping(byHandFirst, () => makePrivate(page), 'page_permissions'); // held before it deletes
  assert.deepEqual([byHand.status, moved.status, moved.body.guestsRemoved], [200, 200, 1], JSON.stringify([byHand.body, moved.body]));
  assert.deepEqual([await grantsOn(page), await grantsOn(other), await isGuest(guest)], [[], [], false]);
});

test('a guest is added and the page is made private while a save holds it: neither waits for the other for ever', async () => {
  for (const order of ['the guest first', 'the move first']) {
    const page = await newPage('Held by a save');
    const guest = await newGuest(await newPage('Other page of the guest'), 'viewer');
    const look = new pg.Client(SUPER_CFG);
    await look.connect();
    const add = () => call(maker, 'PUT', `/pages/${page}/access/grants`, { userId: guest.userId, role: 'viewer' });
    const starts: Array<() => Promise<Answer>> = [add, () => makePrivate(page)];
    if (order === 'the move first') starts.reverse();
    const running: Array<Promise<Answer>> = [];
    try {
      await db.query('BEGIN');
      await db.query('SELECT 1 FROM pages WHERE id = $1 FOR UPDATE', [page]);
      const me = (await db.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
      running.push(starts[0]());
      let firstPid = 0;
      await eventually('the first one waits for the save', async () => ((firstPid = (await waitingFor(me, look))[0] ?? 0) > 0));
      running.push(starts[1]());
      await eventually('the second one waits, too', async () => (await waitingFor(firstPid, look)).length + (await waitingFor(me, look)).length > 1);
    } finally {
      await db.query('COMMIT');
      await look.end();
    }
    const answers = await Promise.all(running);
    const [added, moved] = order === 'the guest first' ? answers : answers.reverse();
    assert.equal(moved.status, 200, `${order}: ${JSON.stringify(moved.body)}`);
    assert.equal(added.status, order === 'the guest first' ? 200 : 409, `${order}: ${JSON.stringify(added.body)}`);
    assert.deepEqual([await spaceOf(page), await grantsOn(page)], ['private', []], order);
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Somebody is typing
// ---------------------------------------------------------------------------------------------------------------

const documentOf = async (page: string) => (await column(`SELECT content FROM blocks WHERE page_id = $1 AND type = 'doc'`, page))[0];

/** Everything the server has of a page: the document, its history and the live state. */
async function everywhere(page: string): Promise<string> {
  const stored = new Y.Doc();
  for (const { state } of (await db.query(`SELECT state FROM page_ydocs WHERE page_id = $1`, [page])).rows) Y.applyUpdate(stored, new Uint8Array(state));
  return [await documentOf(page), ...(await column(`SELECT content::text FROM page_versions WHERE page_id = $1`, page)), stored.getXmlFragment('default').toString()].join(' ');
}

let words = 0;
const word = () => `word${(words += 1)}x`;

/** Typed, and still in the browser: it sends what is typed every 75 ms, or when it is asked. */
function typedNotSent(by: Peer): string {
  const w = word();
  by.doc.transact(() => by.doc.getXmlFragment('default').push([yParagraph(w)]), 'remote');
  return w;
}

/** Everything the rights just given have started is over, and what the browsers sent on joining is dealt with. A word that
 *  arrives in the middle of it can make the server close the connection, on purpose: a browser comes back, these do not. */
async function settled(page: string): Promise<void> {
  await eventually('what everybody sent on joining is dealt with', () => readLiveState(page) === 'saved');
  await recheckPageCollabClients(page);
}

test('guests are typing on the page and on the page inside it when it becomes private: every word is kept, they are disconnected at once, and nothing of theirs gets in afterwards', async () => {
  const root = await newPage('Typing');
  const pages = [root, await newPage('Typing inside', root)];
  await ok(maker, 'PUT', `/pages/${root}/access/grants`, { userId: colleague.userId, role: 'editor' });
  const open: Array<{ page: string; guest: Peer; sees: Peer; kept: string[] }> = [];
  for (const page of pages) {
    await writeDoc(app, maker, page, paragraph('before'));
    const guest = await newGuest(page);
    const { join } = pageById(page, W);
    open.push({ page, guest: await join(guest, { guest: true }), sees: await join(maker), kept: [] });
  }
  const mate = await pageById(root, W).join(colleague);
  for (const o of open) {
    await settled(o.page);
    o.kept.push(word());
    o.guest.type(o.kept[0]);
    await eventually('the word is on the other screen', () => o.sees.text().includes(o.kept[0]));
    assert.equal(readLiveState(o.page), 'unsaved');
    o.kept.push(typedNotSent(o.guest));
  }

  const res = await makePrivate(root);
  assert.deepEqual([res.status, res.body.guestsRemoved], [200, 2], JSON.stringify(res.body));
  for (const o of open) {
    assert.deepEqual(o.guest.closes, [{ code: 4003, reason: 'access_removed' }], 'before the answer to the move');
    assert.equal(o.guest.control.at(-1)!.type, 'reload');
    const content = await documentOf(o.page);
    for (const w of o.kept) assert.equal(content.split(w).length, 2, `${w} is on the page, once`);
    assert.equal(replacementEnd(o.page), undefined, 'nothing holds the page any more');
    const late = word();
    o.guest.type(late);
    const mine = word();
    o.sees.type(mine);
    await eventually('the page goes on for its owner', async () => (await everywhere(o.page)).includes(mine));
    assert.ok(!(o.sees.text() + (await everywhere(o.page))).includes(late));
    assert.deepEqual(o.sees.closes, []);
  }
  assert.deepEqual(mate.closes, [], 'the colleague with a grant types on');
  const theirs = word();
  mate.type(theirs);
  await eventually('and is seen', () => open[0].sees.text().includes(theirs));
  assert.equal(await call(open[0].guest.actor, 'POST', '/collab/ticket', { pageId: root }).then((r) => r.status === 200), false, 'no way back in');
});

for (const answers of [true, false]) {
  test(`guests on two pages send edits without a pause${answers ? '' : ', and their browsers never answer the question for the last ones'}: the page is private within seconds, with every word that others have seen`, async () => {
    const root = await newPage('Never stops');
    const pages = [root, await newPage('Never stops inside', root)];
    const open: Array<{ page: string; guest: Peer; sees: Peer; sent: string[] }> = [];
    for (const page of pages) {
      await writeDoc(app, maker, page, paragraph('before'));
      const { join } = pageById(page, W);
      open.push({ page, guest: await join(await newGuest(page), { guest: true }), sees: await join(maker), sent: [] });
    }
    for (const page of pages) await settled(page);
    // From now on nothing the server says reaches such a browser; what it sends still arrives.
    if (!answers) for (const o of open) o.guest.socket.send = () => undefined;
    const sends = (o: (typeof open)[number]) => {
      if (o.guest.closes.length === 0) o.guest.type((o.sent.push(word()), o.sent.at(-1)!));
    };
    const timer = setInterval(() => open.forEach(sends), 40); // the server disconnects who sends more than 30 messages in a second
    let saves = 0;
    setCollabWriterForTest({
      materializeDebounceMs: 60_000, // nothing but the move saves
      // And one more arrives during every save.
      materializeDoc: async (author, pageId, content, version) => {
        saves += 1;
        open.filter((o) => o.page === pageId).forEach(sends);
        return materializeDocBlock(author, pageId, content, version);
      },
    });
    let took = 0;
    let atTheAnswer: string[][] = [];
    try {
      for (const o of open) await eventually('others see it', () => o.sees.text().includes('word'));
      const started = Date.now();
      const res = await makePrivate(root);
      took = Date.now() - started;
      atTheAnswer = open.map((o) => o.sent.filter((w) => o.sees.text().includes(w)));
      assert.deepEqual([res.status, res.body.guestsRemoved], [200, 2], JSON.stringify(res.body));
    } finally {
      clearInterval(timer);
    }
    assert.ok(took < 10_000, `took ${took} ms`); // about half a second, or two when they do not answer; more on a slow database
    assert.ok(saves > 0 && saves <= 2 * 4, `${saves} saves`); // two while they type on, then one during which they wait
    assert.ok(answers || took >= 990, `the second in which they may answer: ${took} ms`);
    for (const [i, o] of open.entries()) {
      assert.equal(o.guest.closes[0].reason, 'access_removed');
      const content = await documentOf(o.page);
      const seen = atTheAnswer[i];
      assert.ok(seen.length > 0 && seen.every((w) => content.includes(w)), 'what others have seen is saved when the move answers');
      assert.ok(o.sent.every((w) => seen.includes(w) || !(content + o.sees.text()).includes(w)), 'and nothing else gets in');
    }
  });
}

test('only a guest who may not write has the page open: nobody is asked for words, and the guest is disconnected all the same', async () => {
  const page = await newPage('Only read');
  await writeDoc(app, maker, page, paragraph('before'));
  const reads = await pageById(page, W).join(await newGuest(page, 'viewer'), { guest: true });
  await settled(page);
  const res = await makePrivate(page);
  assert.deepEqual([res.status, res.body.guestsRemoved], [200, 1], JSON.stringify(res.body));
  assert.deepEqual(reads.closes, [{ code: 4003, reason: 'access_removed' }]);
});

for (const [who, ownerWrote] of [['the owner has written on it, too', true], ['nobody else has written on it', false]] as const) {
  test(`what a guest has typed cannot be saved (${who}): the page is made private all the same, nothing more of theirs gets in, and the words are saved later`, async () => {
    const page = await newPage('Not saved');
    if (ownerWrote) await writeDoc(app, maker, page, paragraph('before'));
    const guest = await newGuest(page);
    const { join } = pageById(page, W);
    const [types, sees] = [await join(guest, { guest: true }), await join(maker)];
    await settled(page);
    const w = word();
    types.type(w);
    await eventually('the word is on the other screen', () => sees.text().includes(w));
    setCollabWriterForTest({ materializeDoc: () => Promise.reject(new Error('it cannot be stored')) });
    const late = word();
    const res = await heldAtItsEnd(
      () => makePrivate(page),
      async () => {
        types.type(late);
        await new Promise((resolve) => setTimeout(resolve, 300)); // others would have it long before
      },
    );
    assert.deepEqual([res.status, res.body.guestsRemoved], [200, 1], JSON.stringify(res.body));
    assert.deepEqual([await spaceOf(page), await grantsOn(page)], ['private', []]);
    assert.deepEqual(types.closes, [{ code: 4003, reason: 'access_removed' }]);
    setCollabWriterForTest(null);
    const mine = word();
    sees.type(mine);
    await eventually('all of it is saved', async () => (await documentOf(page) ?? '').includes(mine));
    assert.ok((await documentOf(page)).includes(w));
    assert.ok(!(sees.text() + (await everywhere(page))).includes(late));
    assert.deepEqual(sees.closes, []);
  });
}

test('a page inside that is in the trash with words still waiting stops neither the move nor the saving of the others', async () => {
  const root = await newPage('With a bin');
  const sub = await newPage('In the bin', root);
  await writeDoc(app, maker, root, paragraph('before'));
  await writeDoc(app, maker, sub, paragraph('before'));
  const { join } = pageById(sub, W);
  const [types, sees] = [await join(await newGuest(sub), { guest: true }), await join(maker)];
  const writes = await pageById(root, W).join(maker);
  await settled(sub);
  await settled(root);
  const [w, onRoot, during] = [word(), word(), word()];
  let saves = 0;
  setCollabWriterForTest({
    materializeDebounceMs: 60_000, // nothing but the move saves
    // One more arrives during the first save, so one round is not enough.
    materializeDoc: async (author, pageId, content, version) => {
      if (saves++ === 0) writes.type(during);
      return materializeDocBlock(author, pageId, content, version);
    },
  });
  types.type(w);
  await eventually('the word is on the other screen', () => sees.text().includes(w));
  await db.query(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [sub]);
  assert.equal(readLiveState(sub), 'unsaved');
  writes.type(onRoot);
  await eventually('this one waits as well', () => readLiveState(root) === 'unsaved');
  const res = await makePrivate(root);
  assert.deepEqual([res.status, res.body.guestsRemoved], [200, 1], JSON.stringify(res.body));
  const content = await documentOf(root);
  assert.deepEqual([content.includes(onRoot), content.includes(during)], [true, true], 'saved when the move answers');
  assert.deepEqual(await grantsOn(sub), []);
});
