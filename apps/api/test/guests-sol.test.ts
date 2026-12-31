// Guests: the diff-review findings (2026-11-27), one test per finding.
//   F1 CRITICAL  the first grant serialises with document writers on the page lock (no unclean doc behind a grant)
//   F2 HIGH      a guest REST write is re-authorised in the projecting transaction (revocation in between -> refused)
//   F3 HIGH      an accepted invite that downgrades a grant hard-closes the guest's sockets
//   F4 MEDIUM    one lock order (cap lock first) and the cap holds under parallel grants
//   F5 MEDIUM    flag off makes guest data inert (members edit as before, guest invite previews 404)

import { test as nodeTest, before, after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
// @ts-expect-error ws ships no types and @types/ws is not installed
import WebSocket from 'ws';
import { buildApp } from '../src/app.ts';
import { closeAllCollabRooms } from '../src/collab/rooms.ts';
import { clearCollabTicketState } from '../src/collab/tickets.ts';
import { setBeforeGuestWriteHookForTest } from '../src/guests/gate.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import {
  type Actor,
  type App,
  SUPER_CFG,
  acceptPendingGuestInvite,
  auth,
  createPage,
  inviteNewGuest,
  paragraph,
  registerActor,
  writeDoc,
} from './guests-helpers.ts';

process.env.JOTBURY_GUESTS = '1';

const test = (name: string, fn: (t: TestContext) => unknown | Promise<unknown>) => nodeTest(name, { timeout: 30_000 }, fn as never);

let app: App;
let superC: pg.Client;
let baseWsUrl = '';
let owner: Actor;

const LINK_DOC = (target: string) => JSON.stringify({ type: 'doc', content: [{ type: 'pageLink', attrs: { pageId: target } }] });

function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`timed out: ${what}`)), ms))]);
}

async function holdLock(sql: string, params: unknown[]): Promise<pg.Client> {
  const holder = new pg.Client(SUPER_CFG);
  await holder.connect();
  await holder.query('BEGIN');
  await holder.query(sql, params);
  return holder;
}

function track<T>(p: Promise<T>): { promise: Promise<T>; done: () => boolean } {
  let finished = false;
  const promise = p.then((v) => {
    finished = true;
    return v;
  });
  return { promise, done: () => finished };
}

before(async () => {
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
  const addr = await app.listen({ port: 0, host: '127.0.0.1' });
  baseWsUrl = addr.replace(/^http:/, 'ws:');
  owner = await registerActor(app, 'sol-owner');
});

after(async () => {
  setBeforeGuestWriteHookForTest(null);
  await closeAllCollabRooms();
  clearCollabTicketState();
  await app.close();
  await superC.end();
});

test('F1: a page link committed while a first grant waits on the page lock makes the grant fail; no access to an unclean doc', async () => {
  const p = await createPage(app, owner, 'F1 page');
  const block = await writeDoc(app, owner, p, paragraph('clean'));
  const invitee = await registerActor(app, 'f1-invitee');
  // A document writer holds the page lock and commits a page link (this session has no guest flag: as if the
  // writer's checks ran before any guest access existed).
  const holder = await holdLock(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [p]);
  const grant = track(
    app.inject({ method: 'POST', url: `/pages/${p}/guests`, headers: auth(owner.token), payload: { email: invitee.email, role: 'viewer' } }),
  );
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(grant.done(), false, 'the grant waits for the document writer');
  await holder.query(`UPDATE blocks SET content = $2 WHERE id = $1`, [block.id, LINK_DOC(p)]);
  await holder.query('COMMIT');
  await holder.end();
  const res = await grant.promise;
  assert.equal(res.statusCode, 400, res.body);
  assert.equal((await superC.query(`SELECT 1 FROM page_permissions WHERE page_id = $1 AND user_id = $2`, [p, invitee.userId])).rowCount, 0);
});

test('F2: revocation between authorisation and projection refuses the write (no system-attributed fallback)', async () => {
  const p = await createPage(app, owner, 'F2 page');
  const block = await writeDoc(app, owner, p, paragraph('v1')); // the owner is a recent valid editor
  const g = await inviteNewGuest(app, superC, owner, p, 'editor', 'f2');
  const keep = await createPage(app, owner, 'F2 keep');
  await app.inject({ method: 'POST', url: `/pages/${keep}/guests`, headers: auth(owner.token), payload: { email: g.email, role: 'viewer' } });
  assert.equal((await acceptPendingGuestInvite(app, g, keep)).statusCode, 200);
  const before1 = await superC.query(`SELECT content, version FROM blocks WHERE id = $1`, [block.id]);
  setBeforeGuestWriteHookForTest(async () => {
    await superC.query(`DELETE FROM page_permissions WHERE page_id = $1 AND user_id = $2`, [p, g.userId]);
  });
  try {
    const res = await app.inject({
      method: 'PATCH',
      url: `/blocks/${block.id}`,
      headers: auth(g.token),
      payload: { content: JSON.stringify(paragraph('after revocation')), baseVersion: before1.rows[0].version },
    });
    assert.equal(res.statusCode, 403, res.body);
  } finally {
    setBeforeGuestWriteHookForTest(null);
  }
  const after1 = await superC.query(`SELECT content, version FROM blocks WHERE id = $1`, [block.id]);
  assert.equal(after1.rows[0].version, before1.rows[0].version);
  assert.equal(after1.rows[0].content, before1.rows[0].content);
  // The page vanishing in between is a 404.
  const p2 = await createPage(app, owner, 'F2 gone');
  const b2 = await writeDoc(app, owner, p2, paragraph('x'));
  await app.inject({ method: 'POST', url: `/pages/${p2}/guests`, headers: auth(owner.token), payload: { email: g.email, role: 'editor' } });
  assert.equal((await acceptPendingGuestInvite(app, g, p2)).statusCode, 200);
  setBeforeGuestWriteHookForTest(async () => {
    await superC.query(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [p2]);
  });
  try {
    const gone = await app.inject({ method: 'PATCH', url: `/blocks/${b2.id}`, headers: auth(g.token), payload: { content: JSON.stringify(paragraph('y')) } });
    assert.equal(gone.statusCode, 404);
  } finally {
    setBeforeGuestWriteHookForTest(null);
  }
});

test('F3: accepting an invite that lowers an existing grant hard-closes the guest\'s socket after commit', async () => {
  const p = await createPage(app, owner, 'F3 page');
  await writeDoc(app, owner, p, paragraph('f3'));
  const g = await inviteNewGuest(app, superC, owner, p, 'editor', 'f3');
  const t = await app.inject({ method: 'POST', url: '/collab/ticket', headers: auth(g.token), payload: { pageId: p } });
  const { ticket, readOnly } = JSON.parse(t.body) as { ticket: string; readOnly: boolean };
  assert.equal(readOnly, false);
  const ws = new WebSocket(`${baseWsUrl}/collab/${p}`, ['jotbury.collab.v1', `ticket.${ticket}`], {
    headers: { origin: baseWsUrl.replace(/^ws:/, 'http:') },
  });
  const closed = new Promise<number>((r) => ws.on('close', (code: number) => r(code)));
  await within(new Promise((r) => ws.on('open', r)), 5000, 'open');
  await new Promise((r) => setTimeout(r, 200));
  const tok = (
    await superC.query(
      `INSERT INTO invites (id, workspace_id, email, role, kind, token, expires_at, created_by, page_id, page_role)
       VALUES (gen_random_uuid()::text, $1, $2, 'viewer', 'guest', 'f3' || gen_random_uuid()::text, now() + interval '1 day', $3, $4, 'viewer')
       RETURNING token`,
      [owner.workspaceId, g.email, owner.userId, p],
    )
  ).rows[0].token as string;
  const acc = await app.inject({ method: 'POST', url: '/guest-invites/accept', headers: auth(g.token), payload: { token: tok } });
  assert.equal(acc.statusCode, 200, acc.body);
  assert.equal(await within(closed, 3000, 'close after downgrade by acceptance'), 4003);
});

test('F4: one lock order — accept and removal both wait on the workspace cap lock, then finish without deadlock', async () => {
  const p = await createPage(app, owner, 'F4 page');
  const g = await inviteNewGuest(app, superC, owner, p, 'viewer', 'f4');
  const tok = (
    await superC.query(
      `INSERT INTO invites (id, workspace_id, email, role, kind, token, expires_at, created_by, page_id, page_role)
       VALUES (gen_random_uuid()::text, $1, $2, 'viewer', 'guest', 'f4' || gen_random_uuid()::text, now() + interval '1 day', $3, $4, 'editor')
       RETURNING token`,
      [owner.workspaceId, g.email, owner.userId, p],
    )
  ).rows[0].token as string;
  const holder = await holdLock(`SELECT public.guest_cap_lock($1)`, [owner.workspaceId]);
  const accept = track(app.inject({ method: 'POST', url: '/guest-invites/accept', headers: auth(g.token), payload: { token: tok } }));
  const remove = track(app.inject({ method: 'DELETE', url: `/workspaces/${owner.workspaceId}/guests/${g.userId}`, headers: auth(owner.token) }));
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(accept.done(), false, 'acceptance takes the cap lock before the invite row');
  assert.equal(remove.done(), false, 'removal takes the cap lock first');
  await holder.query('COMMIT');
  await holder.end();
  const [a, r] = await within(Promise.all([accept.promise, remove.promise]), 10_000, 'both finish');
  assert.ok([200, 404].includes(a.statusCode), a.body);
  assert.equal(r.statusCode, 200, r.body);
});

test('F4: parallel invites to distinct people (accounts) cannot exceed the guest cap, nor can their acceptances', async () => {
  const capOwner = await registerActor(app, 'f4-cap-owner');
  // One page per person, so the page document lock does not serialise the grants: only the cap lock can.
  const pages = await Promise.all([0, 1, 2, 3, 4, 5].map((i) => createPage(app, capOwner, `F4 cap page ${i}`)));
  const people = await Promise.all([0, 1, 2, 3, 4, 5].map((i) => registerActor(app, `f4-cap-${i}`)));
  process.env.JOTBURY_GUEST_CAP = '3';
  try {
    const results = await Promise.all(
      people.map((x, i) =>
        app.inject({ method: 'POST', url: `/pages/${pages[i]}/guests`, headers: auth(capOwner.token), payload: { email: x.email, role: 'viewer' } }),
      ),
    );
    assert.equal(results.filter((r) => r.statusCode === 200).length, 3, results.map((r) => r.statusCode).join(','));
    assert.equal(results.filter((r) => r.statusCode === 400).length, 3);
    const invited = people.filter((_, i) => results[i].statusCode === 200);
    const accepts = await Promise.all(invited.map((x) => acceptPendingGuestInvite(app, x, pages[people.indexOf(x)])));
    assert.deepEqual(accepts.map((r) => r.statusCode), [200, 200, 200]);
  } finally {
    delete process.env.JOTBURY_GUEST_CAP;
  }
  const n = await superC.query(`SELECT count(*)::int AS n FROM workspace_guests WHERE workspace_id = $1`, [capOwner.workspaceId]);
  assert.equal(n.rows[0].n, 3);
});

test('F5: with the flag off, guest data is inert; turned back on, an unclean page stays closed to the guest', async () => {
  const p = await createPage(app, owner, 'F5 page');
  const block = await writeDoc(app, owner, p, paragraph('f5'));
  const g = await inviteNewGuest(app, superC, owner, p, 'viewer', 'f5');
  const email = `gst-f5-${Date.now()}@example.com`;
  await app.inject({ method: 'POST', url: `/pages/${p}/guests`, headers: auth(owner.token), payload: { email, role: 'viewer' } });
  const tok = (await superC.query(`SELECT token FROM invites WHERE email = $1`, [email])).rows[0].token as string;
  delete process.env.JOTBURY_GUESTS;
  try {
    // A member edits exactly as before: a page link is accepted on a page with dormant guest data.
    const edit = await app.inject({ method: 'PATCH', url: `/blocks/${block.id}`, headers: auth(owner.token), payload: { content: LINK_DOC(p) } });
    assert.equal(edit.statusCode, 200, edit.body);
    // The database guards are inert too (a database host may be created on it).
    await withIdentity(owner.userId, (tx) =>
      tx.$executeRawUnsafe(
        `INSERT INTO databases (id, workspace_id, page_id, name, created_by) VALUES (gen_random_uuid()::text, $1, $2, 'f5', $3)`,
        owner.workspaceId,
        p,
        owner.userId,
      ),
    );
    await superC.query(`DELETE FROM databases WHERE page_id = $1`, [p]);
    const preview = await app.inject({ method: 'GET', url: `/invites/${tok}/preview` });
    assert.equal(preview.statusCode, 404);
  } finally {
    process.env.JOTBURY_GUESTS = '1';
  }
  // Flag back on: the guest cannot see the page while it carries a page link (fail closed)...
  const closedPage = await app.inject({ method: 'GET', url: `/pages/${p}`, headers: auth(g.token) });
  assert.equal(closedPage.statusCode, 404);
  // ...and sees it again once a member removes the link.
  const fix = await app.inject({ method: 'PATCH', url: `/blocks/${block.id}`, headers: auth(owner.token), payload: { content: JSON.stringify(paragraph('clean again')) } });
  assert.equal(fix.statusCode, 200);
  const open = await app.inject({ method: 'GET', url: `/pages/${p}`, headers: auth(g.token) });
  assert.equal(open.statusCode, 200);
  const preview = await app.inject({ method: 'GET', url: `/invites/${tok}/preview` });
  assert.equal(preview.statusCode, 200);
});

// review pass 1 (MEDIUM): mention candidates must not tell a guest that an ungranted page exists.
test('S1-2: mention candidates for a page the caller cannot read is the same 404 as for a page that does not exist', async () => {
  const granted = await createPage(app, owner, 'S1-2 granted');
  await writeDoc(app, owner, granted, paragraph('g'));
  const hidden = await createPage(app, owner, 'S1-2 hidden');
  const g = await inviteNewGuest(app, superC, owner, granted, 'viewer', 's12');
  const ok = await app.inject({ method: 'GET', url: `/pages/${granted}/mention-candidates`, headers: auth(g.token) });
  assert.equal(ok.statusCode, 200, ok.body);
  const guessed = await app.inject({ method: 'GET', url: `/pages/${hidden}/mention-candidates`, headers: auth(g.token) });
  const missing = await app.inject({ method: 'GET', url: `/pages/does-not-exist-${Date.now()}/mention-candidates`, headers: auth(g.token) });
  assert.equal(guessed.statusCode, 404, guessed.body);
  assert.equal(missing.statusCode, 404, missing.body);
  assert.equal(guessed.body, missing.body);
  // A member asking about a deleted page of their own workspace gets the same 404.
  await superC.query(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [hidden]);
  const gone = await app.inject({ method: 'GET', url: `/pages/${hidden}/mention-candidates`, headers: auth(owner.token) });
  assert.equal(gone.statusCode, 404);
});
