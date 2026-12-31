// Guests (the guests design; section 10 is binding). RLS tests act as the guest's own database session
// (withIdentity), API tests go through the HTTP layer. Every test fails if its guard is removed.
//
//   S8  section 8 tests (RLS: reads, writes, refusals, revocation; API: route deny, shared-with-me, invite rules,
//       token never returned, database refusal, audit rows, mention scope).
//   I1..I16  one test (or more) per section 10 item.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import {
  type Actor,
  type App,
  SUPER_CFG,
  addMember,
  auth,
  createPage,
  inviteNewGuest,
  paragraph,
  registerActor,
  shareWithGuest,
  sqlAs,
  sqlFailsAs,
  writeDoc,
} from './guests-helpers.ts';

process.env.JOTBURY_GUESTS = '1';

/** A superuser statement in a transaction where the guest flag is on (the API sets it per transaction). */
async function superWithFlag(sql: string, params: unknown[]): Promise<void> {
  const c = new pg.Client(SUPER_CFG);
  await c.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SELECT set_config('app.guests_enabled', 'on', true)`);
    await c.query(sql, params);
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    await c.end();
  }
}

let app: App;
let superC: pg.Client;
let owner: Actor; // owner of workspace A
let editorM: Actor; // editor member of A
let viewerM: Actor; // viewer member of A
let outsider: Actor; // unrelated account with its own workspace
let guest: Actor & { inviteToken: string }; // pure guest (new account through a guest invite), viewer on pageG
let parentId: string;
let pageG: string; // the guest's page (child of parentId, workspace-visible)
let sibling: string;
let child: string;
let docBlockG: string;

before(async () => {
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
  await app.ready();
  owner = await registerActor(app, 'owner');
  editorM = await registerActor(app, 'editor');
  viewerM = await registerActor(app, 'viewer');
  outsider = await registerActor(app, 'outsider');
  await addMember(app, owner, editorM, 'editor');
  await addMember(app, owner, viewerM, 'viewer');
  parentId = await createPage(app, owner, 'Parent');
  pageG = await createPage(app, owner, 'Guest page', { parentId });
  sibling = await createPage(app, owner, 'Sibling', { parentId });
  child = await createPage(app, owner, 'Child', { parentId: pageG });
  docBlockG = (await writeDoc(app, owner, pageG, paragraph('hello guest'))).id;
  await writeDoc(app, owner, sibling, paragraph('sibling secret'));
  await writeDoc(app, owner, child, paragraph('child secret'));
  await writeDoc(app, owner, parentId, paragraph('parent secret'));
  guest = await inviteNewGuest(app, superC, owner, pageG, 'viewer', 'pure');
});

after(async () => {
  await app.close();
  await superC.end();
});

// ---------------------------------------------------------------------------------------------------------------
// Section 8 — RLS level, acting as the guest's database session.
// ---------------------------------------------------------------------------------------------------------------

test('S8 RLS: a guest reads the granted page blocks and nothing else in the workspace', async () => {
  const own = await sqlAs<{ n: number }>(guest.userId, `SELECT count(*)::int AS n FROM blocks WHERE page_id = $1`, pageG);
  assert.equal(own[0].n, 1, 'granted page blocks readable');
  for (const other of [sibling, parentId, child]) {
    const r = await sqlAs<{ n: number }>(guest.userId, `SELECT count(*)::int AS n FROM blocks WHERE page_id = $1`, other);
    assert.equal(r[0].n, 0, `blocks of ${other} hidden`);
  }
  // Counted over this test's own tenants (workspace A and the outsider's workspace) and its own users, never the
  // whole shared database: an unscoped count runs the guest RLS function on every block of every tenant, and the
  // shared test database only grows (gate 2026-12-19: 13.5 s, past Prisma's 5 s transaction limit). Every row the
  // guest could wrongly see in these tenants is still counted.
  const outsiderPage = await createPage(app, outsider, 'Outsider page');
  await writeDoc(app, outsider, outsiderPage, paragraph('outsider secret'));
  const tenants = [owner.workspaceId, outsider.workspaceId];
  const people = [owner.userId, editorM.userId, viewerM.userId, outsider.userId];
  const inScope = await superC.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM blocks WHERE workspace_id = ANY($1::text[])`,
    [tenants],
  );
  assert.ok(inScope.rows[0].n >= 5, 'the scope holds the other pages\' blocks, so "exactly one" means something');
  const allBlocks = await sqlAs<{ n: number }>(
    guest.userId,
    `SELECT count(*)::int AS n FROM blocks WHERE workspace_id = ANY($1::text[])`,
    tenants,
  );
  assert.equal(allBlocks[0].n, 1, 'exactly the one granted doc block is visible');
  // Pages, members, teamspaces, databases, search docs, other users and other people's notifications: nothing.
  for (const sql of [
    `SELECT count(*)::int AS n FROM pages WHERE workspace_id = ANY($1::text[])`,
    `SELECT count(*)::int AS n FROM workspace_members WHERE workspace_id = ANY($1::text[])`,
    `SELECT count(*)::int AS n FROM teamspaces WHERE workspace_id = ANY($1::text[])`,
    `SELECT count(*)::int AS n FROM databases WHERE workspace_id = ANY($1::text[])`,
    `SELECT count(*)::int AS n FROM notifications WHERE workspace_id = ANY($1::text[])`,
    `SELECT count(*)::int AS n FROM workspaces WHERE id = ANY($1::text[])`,
    `SELECT count(*)::int AS n FROM page_versions WHERE workspace_id = ANY($1::text[])`,
  ]) {
    const r = await sqlAs<{ n: number }>(guest.userId, sql, tenants);
    assert.equal(r[0].n, 0, sql);
  }
  const others = await sqlAs<{ n: number }>(
    guest.userId,
    `SELECT count(*)::int AS n FROM users WHERE id = ANY($1::text[])`,
    people,
  );
  assert.equal(others[0].n, 0, 'no other user of these tenants is visible');
  // Their own grant and guest row are visible to them; nobody else's.
  const grants = await sqlAs<{ n: number }>(
    guest.userId,
    `SELECT count(*)::int AS n FROM page_permissions WHERE workspace_id = ANY($1::text[])`,
    tenants,
  );
  assert.equal(grants[0].n, 1);
  const guests = await sqlAs<{ n: number }>(
    guest.userId,
    `SELECT count(*)::int AS n FROM workspace_guests WHERE workspace_id = ANY($1::text[])`,
    tenants,
  );
  assert.equal(guests[0].n, 1);
});

test('S8 RLS: a viewer guest cannot write; an editor guest writes only that page and cannot create, trash, move or share', async () => {
  // Direct writes never reach a guest: no INSERT/UPDATE/DELETE policy branch.
  const upd = await sqlAs<{ n: number }>(
    guest.userId,
    `WITH u AS (UPDATE blocks SET content = $2 WHERE id = $1 RETURNING 1) SELECT count(*)::int AS n FROM u`,
    docBlockG,
    JSON.stringify(paragraph('pwned')),
  );
  assert.equal(upd[0].n, 0, 'viewer guest: block update affects nothing');
  // Viewer is not a valid projector actor.
  const v = await superC.query(`SELECT version FROM blocks WHERE id = $1`, [docBlockG]);
  const viewerWrite = await app.inject({
    method: 'PATCH',
    url: `/blocks/${docBlockG}`,
    headers: auth(guest.token),
    payload: { content: JSON.stringify(paragraph('viewer edit')) },
  });
  assert.equal(viewerWrite.statusCode, 403);
  const v2 = await superC.query(`SELECT version FROM blocks WHERE id = $1`, [docBlockG]);
  assert.equal(v2.rows[0].version, v.rows[0].version);

  // Upgrade to editor: content edits of THIS page go through; everything else stays denied.
  const up = await app.inject({
    method: 'PUT',
    url: `/pages/${pageG}/access/grants`,
    headers: auth(owner.token),
    payload: { userId: guest.userId, role: 'editor' },
  });
  assert.equal(up.statusCode, 200, up.body);
  const edit = await app.inject({
    method: 'PATCH',
    url: `/blocks/${docBlockG}`,
    headers: auth(guest.token),
    payload: { content: JSON.stringify(paragraph('guest edit')), baseVersion: v.rows[0].version },
  });
  assert.equal(edit.statusCode, 200, edit.body);
  assert.deepEqual(Object.keys(JSON.parse(edit.body)).sort(), ['content', 'id', 'position', 'type', 'version']);
  const stored = await superC.query(`SELECT content, updated_by FROM blocks WHERE id = $1`, [docBlockG]);
  assert.match(stored.rows[0].content, /guest edit/);
  assert.equal(stored.rows[0].updated_by, guest.userId);

  // A sibling's doc block is not reachable, even by id.
  const sibBlock = await superC.query(`SELECT id FROM blocks WHERE page_id = $1 AND type = 'doc'`, [sibling]);
  const sibEdit = await app.inject({
    method: 'PATCH',
    url: `/blocks/${sibBlock.rows[0].id}`,
    headers: auth(guest.token),
    payload: { content: JSON.stringify(paragraph('x')) },
  });
  assert.equal(sibEdit.statusCode, 404);

  // Create page / trash / move / share are refused at the database for the guest session.
  const ws = owner.workspaceId!;
  assert.ok(
    await sqlFailsAs(
      guest.userId,
      `INSERT INTO pages (id, workspace_id, title, created_by) VALUES (gen_random_uuid()::text, $1, 'x', current_setting('app.user_id', true))`,
      ws,
    ),
  );
  const trash = await sqlAs<{ n: number }>(
    guest.userId,
    `WITH u AS (UPDATE pages SET deleted_at = now(), parent_id = NULL WHERE id = $1 RETURNING 1) SELECT count(*)::int AS n FROM u`,
    pageG,
  );
  assert.equal(trash[0].n, 0);
  assert.ok(
    await sqlFailsAs(
      guest.userId,
      `INSERT INTO page_shares (id, page_id, workspace_id, token, permission, created_by) VALUES (gen_random_uuid()::text, $1, $2, 'tok' || gen_random_uuid()::text, 'view', current_setting('app.user_id', true))`,
      pageG,
      ws,
    ),
  );
  assert.ok(
    await sqlFailsAs(
      guest.userId,
      `INSERT INTO page_permissions (id, workspace_id, page_id, user_id, role) VALUES (gen_random_uuid()::text, $1, $2, $3, 'viewer')`,
      ws,
      sibling,
      guest.userId,
    ),
  );
  // Back to viewer for the remaining tests.
  const down = await app.inject({
    method: 'PUT',
    url: `/pages/${pageG}/access/grants`,
    headers: auth(owner.token),
    payload: { userId: guest.userId, role: 'viewer' },
  });
  assert.equal(down.statusCode, 200);
});

test('S8 RLS: grants to non-members and non-guests are refused; cross-workspace grants are refused', async () => {
  const ws = owner.workspaceId!;
  // Outsider is neither a member nor a guest of A.
  assert.ok(
    await sqlFailsAs(
      owner.userId,
      `INSERT INTO page_permissions (id, workspace_id, page_id, user_id, role) VALUES (gen_random_uuid()::text, $1, $2, $3, 'viewer')`,
      ws,
      sibling,
      outsider.userId,
    ),
  );
  const api = await app.inject({
    method: 'PUT',
    url: `/pages/${sibling}/access/grants`,
    headers: auth(owner.token),
    payload: { userId: outsider.userId, role: 'viewer' },
  });
  assert.equal(api.statusCode, 400);
  // Cross-workspace: the guest's grant row cannot claim another workspace for a page of A.
  assert.ok(
    await sqlFailsAs(
      owner.userId,
      `INSERT INTO page_permissions (id, workspace_id, page_id, user_id, role) VALUES (gen_random_uuid()::text, $1, $2, $3, 'viewer')`,
      outsider.workspaceId,
      sibling,
      guest.userId,
    ),
  );
  // Even the superuser path (no RLS) cannot plant a guest grant pointing at another workspace: the trigger refuses.
  await superC.query(`INSERT INTO workspace_guests (workspace_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [
    outsider.workspaceId,
    guest.userId,
  ]);
  await assert.rejects(
    superWithFlag(
      `INSERT INTO page_permissions (id, workspace_id, page_id, user_id, role) VALUES (gen_random_uuid()::text, $1, $2, $3, 'viewer')`,
      [outsider.workspaceId, sibling, guest.userId],
    ),
    /guest_cross_workspace/,
  );
  await superC.query(`DELETE FROM workspace_guests WHERE workspace_id = $1 AND user_id = $2`, [outsider.workspaceId, guest.userId]);
});

test('S8 RLS: removing the last grant removes access immediately and drops the guest row', async () => {
  const tmp = await createPage(app, owner, 'Temp share');
  await writeDoc(app, owner, tmp, paragraph('temp'));
  const g = await inviteNewGuest(app, superC, owner, tmp, 'viewer', 'temp');
  const before1 = await sqlAs<{ n: number }>(g.userId, `SELECT count(*)::int AS n FROM blocks WHERE page_id = $1`, tmp);
  assert.equal(before1[0].n, 1);
  const del = await app.inject({ method: 'DELETE', url: `/pages/${tmp}/access/grants/${g.userId}`, headers: auth(owner.token) });
  assert.equal(del.statusCode, 200, del.body);
  const after1 = await sqlAs<{ n: number }>(g.userId, `SELECT count(*)::int AS n FROM blocks WHERE page_id = $1`, tmp);
  assert.equal(after1[0].n, 0);
  const row = await superC.query(`SELECT 1 FROM workspace_guests WHERE user_id = $1`, [g.userId]);
  assert.equal(row.rowCount, 0, 'last grant gone -> guest row gone');
  const page = await app.inject({ method: 'GET', url: `/pages/${tmp}`, headers: auth(g.token) });
  assert.equal(page.statusCode, 404);
});

// ---------------------------------------------------------------------------------------------------------------
// Section 8 — API level.
// ---------------------------------------------------------------------------------------------------------------

test('S8 API: /me/shared-pages returns only the caller\'s own grants', async () => {
  const other = await createPage(app, owner, 'Other guest page');
  await inviteNewGuest(app, superC, owner, other, 'commenter', 'other');
  const res = await app.inject({ method: 'GET', url: '/me/shared-pages', headers: auth(guest.token) });
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body) as { groups: Array<{ workspaceName: string; pages: Array<Record<string, unknown>> }> };
  assert.equal(body.groups.length, 1);
  assert.deepEqual(
    body.groups[0].pages.map((p) => p.id),
    [pageG],
  );
  assert.deepEqual(Object.keys(body.groups[0].pages[0]).sort(), ['icon', 'id', 'role', 'title']);
  assert.ok(!res.body.includes(owner.workspaceId!), 'no workspace id');
  // A member with no guest grants sees an empty list.
  const m = await app.inject({ method: 'GET', url: '/me/shared-pages', headers: auth(viewerM.token) });
  assert.deepEqual(JSON.parse(m.body), { groups: [] });
});

test('S8 API: an invite requires a role; a new address never gets the token back', async () => {
  const noRole = await app.inject({
    method: 'POST',
    url: `/pages/${sibling}/guests`,
    headers: auth(owner.token),
    payload: { email: 'someone@example.com' },
  });
  assert.equal(noRole.statusCode, 400);
  const badRole = await app.inject({
    method: 'POST',
    url: `/pages/${sibling}/guests`,
    headers: auth(owner.token),
    payload: { email: 'someone@example.com', role: 'owner' },
  });
  assert.equal(badRole.statusCode, 400);
  const email = `gst-tok-${Date.now()}@example.com`;
  const ok = await app.inject({
    method: 'POST',
    url: `/pages/${sibling}/guests`,
    headers: auth(owner.token),
    payload: { email, role: 'viewer' },
  });
  assert.equal(ok.statusCode, 200, ok.body);
  const body = JSON.parse(ok.body) as Record<string, unknown>;
  assert.equal(body.kind, 'invited');
  assert.equal(body.linkWithheld, true);
  assert.ok(!('token' in body) && !('link' in body));
  const { rows } = await superC.query(`SELECT token, role::text AS role, page_role, page_id FROM invites WHERE email = $1`, [email]);
  assert.ok(!ok.body.includes(rows[0].token), 'token never in the response');
  assert.equal(rows[0].page_role, 'viewer');
  assert.equal(rows[0].page_id, sibling);
  // Guest invites are not listed (or resent) as workspace invites.
  const list = await app.inject({ method: 'GET', url: `/workspaces/${owner.workspaceId}/invites`, headers: auth(owner.token) });
  assert.ok(!list.body.includes(email));
  const inviteId = (await superC.query(`SELECT id FROM invites WHERE email = $1`, [email])).rows[0].id as string;
  const resend = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/invites/${inviteId}/resend`,
    headers: auth(owner.token),
  });
  assert.equal(resend.statusCode, 404);
  // A viewer member is not a share manager.
  const viewerTry = await app.inject({
    method: 'POST',
    url: `/pages/${sibling}/guests`,
    headers: auth(viewerM.token),
    payload: { email: 'v@example.com', role: 'viewer' },
  });
  assert.equal(viewerTry.statusCode, 403);
  // An outsider cannot even see the page.
  const outsiderTry = await app.inject({
    method: 'POST',
    url: `/pages/${sibling}/guests`,
    headers: auth(outsider.token),
    payload: { email: 'o@example.com', role: 'viewer' },
  });
  assert.equal(outsiderTry.statusCode, 404);
  // Members are shared with through member grants, not as guests.
  const member = await shareWithGuest(app, owner, sibling, editorM, 'viewer');
  assert.equal(member.statusCode, 400);
});

test('S8 API + I6: database pages (row or host) are refused, and a guest page cannot become a database host', async () => {
  const db = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/databases`,
    headers: auth(owner.token),
    payload: { name: 'Guest DB' },
  });
  assert.equal(db.statusCode, 200, db.body);
  const dbBody = JSON.parse(db.body) as { id: string; pageId: string };
  const row = await app.inject({ method: 'POST', url: `/databases/${dbBody.id}/rows`, headers: auth(owner.token), payload: {} });
  assert.equal(row.statusCode, 200, row.body);
  const rowId = (JSON.parse(row.body) as { id: string }).id;
  for (const pid of [dbBody.pageId, rowId]) {
    const newAddr = await app.inject({
      method: 'POST',
      url: `/pages/${pid}/guests`,
      headers: auth(owner.token),
      payload: { email: `gst-db-${Date.now()}@example.com`, role: 'viewer' },
    });
    assert.equal(newAddr.statusCode, 400, `invite on database page ${pid}`);
    const existing = await shareWithGuest(app, owner, pid, outsider, 'viewer');
    assert.equal(existing.statusCode, 400, `grant on database page ${pid}`);
  }
  // Converting a guest-reachable page into a database host is refused (trigger, every path).
  await assert.rejects(
    superWithFlag(
      `INSERT INTO databases (id, workspace_id, page_id, name, created_by) VALUES (gen_random_uuid()::text, $1, $2, 'x', $3)`,
      [owner.workspaceId, pageG, owner.userId],
    ),
    /guest_database_refused/,
  );
  await assert.rejects(
    superWithFlag(`UPDATE pages SET database_id = $2 WHERE id = $1`, [pageG, dbBody.id]),
    /guest_database_refused/,
  );
  // Acceptance re-checks: an invite whose page became a database page (bypassing triggers) is not accepted.
  const p2 = await createPage(app, owner, 'Becomes DB');
  const email = `gst-acc-db-${Date.now()}@example.com`;
  const inv = await app.inject({
    method: 'POST',
    url: `/pages/${p2}/guests`,
    headers: auth(owner.token),
    payload: { email, role: 'viewer' },
  });
  assert.equal(inv.statusCode, 200);
  const tok = (await superC.query(`SELECT token FROM invites WHERE email = $1`, [email])).rows[0].token as string;
  await superC.query(`SET session_replication_role = replica`);
  await superC.query(`UPDATE pages SET database_id = $2 WHERE id = $1`, [p2, dbBody.id]);
  await superC.query(`SET session_replication_role = origin`);
  const acc = await app.inject({ method: 'POST', url: '/auth/accept-invite', payload: { token: tok, name: 'X', password: 'password123' } });
  assert.equal(acc.statusCode, 404);
  assert.equal((await superC.query(`SELECT 1 FROM users WHERE email = $1`, [email])).rowCount, 0, 'no account created');
});

test('S8 API + I15: audit rows are written for guest invited / added / grant changed / removed and guest actions', async () => {
  const p = await createPage(app, owner, 'Audit page');
  await writeDoc(app, owner, p, paragraph('a'));
  const g = await inviteNewGuest(app, superC, owner, p, 'commenter', 'audit');
  const changed = await app.inject({
    method: 'PUT',
    url: `/pages/${p}/access/grants`,
    headers: auth(owner.token),
    payload: { userId: g.userId, role: 'viewer' },
  });
  assert.equal(changed.statusCode, 200);
  const existing = await registerActor(app, 'audit-existing');
  const added = await shareWithGuest(app, owner, p, existing, 'viewer');
  assert.equal(added.statusCode, 200, added.body);
  assert.equal(JSON.parse(added.body).kind, 'invited', 'an existing account gets the same invite as a new address');
  const removed = await app.inject({
    method: 'DELETE',
    url: `/workspaces/${owner.workspaceId}/guests/${existing.userId}`,
    headers: auth(owner.token),
  });
  assert.equal(removed.statusCode, 200);
  assert.deepEqual(JSON.parse(removed.body), { ok: true, removed: true });
  const { rows } = await superC.query<{ action: string; actor_user_id: string; meta: Record<string, unknown> }>(
    `SELECT action, actor_user_id, meta FROM audit_log WHERE workspace_id = $1 AND (meta->>'guest' = 'true' OR meta->>'kind' = 'guest')
       AND (target_id = $2 OR meta->>'pageId' = $2 OR meta->>'granteeId' IN ($3, $4)) ORDER BY created_at`,
    [owner.workspaceId, p, g.userId, existing.userId],
  );
  const events = rows.map((r) => `${r.action}:${String(r.meta.event)}`);
  assert.ok(events.includes('invite.create:guest.invited'), events.join());
  assert.ok(events.includes('invite.accept:guest.added'), events.join());
  assert.ok(events.includes('page.grant_set:guest.grant_changed'), events.join());
  assert.ok(
    rows.some((r) => r.action === 'invite.accept' && r.actor_user_id === existing.userId && r.meta.event === 'guest.added'),
    'the existing account is added only by accepting, attributed to that account',
  );
  assert.ok(events.includes('page.grant_remove:guest.removed'), events.join());
  const accept = rows.find((r) => r.action === 'invite.accept');
  assert.equal(accept?.actor_user_id, g.userId, 'acceptance attributed to the guest');
});

test('S8 API + I14: mention candidates are page-scoped and list only people who can read the page', async () => {
  const priv = await createPage(app, owner, 'Private with guest', { visibility: 'private' });
  await writeDoc(app, owner, priv, paragraph('p'));
  const g = await inviteNewGuest(app, superC, owner, priv, 'viewer', 'mention');
  const res = await app.inject({ method: 'GET', url: `/pages/${priv}/mention-candidates`, headers: auth(owner.token) });
  assert.equal(res.statusCode, 200);
  const users = (JSON.parse(res.body) as { users: Array<{ id: string | null; name: string }> }).users;
  const ids = users.map((u) => u.id);
  assert.ok(ids.includes(owner.userId));
  assert.ok(ids.includes(g.userId), 'the guest can read it');
  assert.ok(!ids.includes(editorM.userId) && !ids.includes(viewerM.userId), 'members without access are not listed');
  // The guest caller sees display names only.
  const asGuest = await app.inject({ method: 'GET', url: `/pages/${priv}/mention-candidates`, headers: auth(g.token) });
  const gUsers = (JSON.parse(asGuest.body) as { users: Array<{ id: string | null }> }).users;
  assert.ok(gUsers.length >= 2 && gUsers.every((u) => u.id === null));
  // Someone who cannot read the page gets the same 404 as for a page that does not exist.
  const asViewer = await app.inject({ method: 'GET', url: `/pages/${priv}/mention-candidates`, headers: auth(viewerM.token) });
  assert.equal(asViewer.statusCode, 404);
});

// ---------------------------------------------------------------------------------------------------------------
// Section 10 items.
// ---------------------------------------------------------------------------------------------------------------

test('I1: the general page helpers are NOT widened for guests', async () => {
  const r = await sqlAs<{ g: string | null; rd: boolean; wr: boolean; wiw: boolean; cw: boolean }>(
    guest.userId,
    `SELECT public.page_grant_role($1) AS g, public.can_read_page_by_id($1) AS rd, public.can_write_page_by_id($1) AS wr,
            public.can_write_page_in_workspace($1, $2) AS wiw, public.can_write_content($2) AS cw`,
    pageG,
    owner.workspaceId,
  );
  assert.deepEqual(r[0], { g: null, rd: false, wr: false, wiw: false, cw: false });
  const ws = await sqlAs<{ n: number }>(guest.userId, `SELECT count(*)::int AS n FROM public.my_workspace_ids()`);
  assert.equal(ws[0].n, 0, 'guests are never in my_workspace_ids()');
  const g = await sqlAs<{ r: boolean }>(guest.userId, `SELECT public.can_guest_read_page($1, $2) AS r`, pageG, owner.workspaceId);
  assert.equal(g[0].r, true);
  const wrongWs = await sqlAs<{ r: boolean }>(guest.userId, `SELECT public.can_guest_read_page($1, $2) AS r`, pageG, outsider.workspaceId);
  assert.equal(wrongWs[0].r, false, 'pinned to the page\'s own workspace');
});

test('I2 + I16: assets are pinned to the granted page; uploads are member-only', async () => {
  const imgId = '00000000-0000-4000-8000-' + Date.now().toString(16).padStart(12, '0').slice(-12);
  const otherImg = '00000000-0000-4000-9000-' + Date.now().toString(16).padStart(12, '0').slice(-12);
  await superC.query(
    `INSERT INTO images (id, workspace_id, page_id, mime, ext, size_bytes, sha256, created_by)
     VALUES ($1, $3, $2, 'image/png', 'png', 1, 'x', $4), ($5, $3, $6, 'image/png', 'png', 1, 'x', $4)`,
    [imgId, pageG, owner.workspaceId, owner.userId, otherImg, sibling],
  );
  const seen = await sqlAs<{ id: string }>(guest.userId, `SELECT id FROM images WHERE id IN ($1, $2)`, imgId, otherImg);
  assert.deepEqual(seen.map((r) => r.id), [imgId]);
  const other = await app.inject({ method: 'GET', url: `/images/${otherImg}`, headers: auth(guest.token) });
  assert.equal(other.statusCode, 404);
  const upload = await app.inject({
    method: 'POST',
    url: `/pages/${pageG}/images`,
    headers: { ...auth(guest.token), 'content-type': 'multipart/form-data; boundary=x' },
    payload: '--x--',
  });
  assert.equal(upload.statusCode, 404);
  const fileUp = await app.inject({
    method: 'POST',
    url: `/pages/${pageG}/files`,
    headers: { ...auth(guest.token), 'content-type': 'multipart/form-data; boundary=x' },
    payload: '--x--',
  });
  assert.equal(fileUp.statusCode, 404);
});

test('I3: guest DTOs carry only allow-listed fields; /pages/:id/access is a 404', async () => {
  const page = await app.inject({ method: 'GET', url: `/pages/${pageG}`, headers: auth(guest.token) });
  assert.equal(page.statusCode, 200, page.body);
  assert.deepEqual(Object.keys(JSON.parse(page.body)).sort(), [
    'cover',
    'font',
    'fullWidth',
    'icon',
    'id',
    'locked',
    'role',
    'smallText',
    'title',
  ]);
  for (const leak of [owner.workspaceId!, parentId, owner.userId]) assert.ok(!page.body.includes(leak));
  const blocks = await app.inject({ method: 'GET', url: `/pages/${pageG}/blocks`, headers: auth(guest.token) });
  assert.equal(blocks.statusCode, 200);
  const list = JSON.parse(blocks.body) as Array<Record<string, unknown>>;
  assert.equal(list.length, 1);
  assert.deepEqual(Object.keys(list[0]).sort(), ['content', 'id', 'position', 'type', 'version']);
  for (const leak of [owner.workspaceId!, owner.userId]) assert.ok(!blocks.body.includes(leak));
  const access = await app.inject({ method: 'GET', url: `/pages/${pageG}/access`, headers: auth(guest.token) });
  assert.equal(access.statusCode, 404);
});

test('I4: clean documents only — grant refused on page links / mentions, adding them later refused, Y doc rebuilt', async () => {
  const linked = await createPage(app, owner, 'Has link');
  await writeDoc(app, owner, linked, { type: 'doc', content: [{ type: 'pageLink', attrs: { pageId: sibling } }] });
  const r1 = await shareWithGuest(app, owner, linked, outsider, 'viewer');
  assert.equal(r1.statusCode, 400);
  assert.match(JSON.parse(r1.body).error, /page links or mentions/);
  const r1b = await app.inject({
    method: 'POST',
    url: `/pages/${linked}/guests`,
    headers: auth(owner.token),
    payload: { email: `gst-link-${Date.now()}@example.com`, role: 'viewer' },
  });
  assert.equal(r1b.statusCode, 400);
  const mentioned = await createPage(app, owner, 'Has mention');
  await writeDoc(app, owner, mentioned, {
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'mention', attrs: { kind: 'user', id: viewerM.userId, label: 'V' } }] }],
  });
  const stored = await superC.query(`SELECT content FROM blocks WHERE page_id = $1 AND type = 'doc'`, [mentioned]);
  if (/"mention"/.test(stored.rows[0].content)) {
    const r2 = await shareWithGuest(app, owner, mentioned, outsider, 'viewer');
    assert.equal(r2.statusCode, 400);
  }
  // While a guest grant exists, a member cannot add a page link (REST write path -> 400, nothing stored).
  const add = await app.inject({
    method: 'PATCH',
    url: `/blocks/${docBlockG}`,
    headers: auth(owner.token),
    payload: { content: JSON.stringify({ type: 'doc', content: [{ type: 'pageLink', attrs: { pageId: sibling } }] }) },
  });
  assert.equal(add.statusCode, 400);
  const after1 = await superC.query(`SELECT content FROM blocks WHERE id = $1`, [docBlockG]);
  assert.doesNotMatch(after1.rows[0].content, /pageLink/);
  // Before the first guest grant the stored Y document is dropped (rebuilt from the sanitised projection).
  const fresh = await createPage(app, owner, 'Ydoc page');
  await writeDoc(app, owner, fresh, paragraph('y'));
  await superC.query(
    `INSERT INTO page_ydocs (page_id, state, state_vector, doc_block_version, byte_size, updated_at)
     VALUES ($1, '\\x00'::bytea, '\\x00'::bytea, 1, 1, now()) ON CONFLICT (page_id) DO NOTHING`,
    [fresh],
  );
  const g = await shareWithGuest(app, owner, fresh, outsider, 'viewer');
  assert.equal(g.statusCode, 200, g.body);
  assert.equal((await superC.query(`SELECT 1 FROM page_ydocs WHERE page_id = $1`, [fresh])).rowCount, 0);
  // Guest edits cannot introduce them either.
  await app.inject({
    method: 'PUT',
    url: `/pages/${fresh}/access/grants`,
    headers: auth(owner.token),
    payload: { userId: outsider.userId, role: 'editor' },
  });
  const block = await superC.query(`SELECT id FROM blocks WHERE page_id = $1 AND type = 'doc'`, [fresh]);
  const gEdit = await app.inject({
    method: 'PATCH',
    url: `/blocks/${block.rows[0].id}`,
    headers: auth(outsider.token),
    payload: { content: JSON.stringify({ type: 'doc', content: [{ type: 'pageLink', attrs: { pageId: sibling } }] }) },
  });
  assert.equal(gEdit.statusCode, 400);
  // The database backstop refuses it on every path.
  await assert.rejects(
    superWithFlag(`UPDATE blocks SET content = $2 WHERE id = $1`, [
      block.rows[0].id,
      JSON.stringify({ type: 'doc', content: [{ type: 'pageLink', attrs: { pageId: sibling } }] }),
    ]),
    /guest_clean_doc/,
  );
});

test('I5: no history for guests — versions list, read and restore are 404', async () => {
  const v = await superC.query(`SELECT id FROM page_versions WHERE page_id = $1 LIMIT 1`, [pageG]);
  const vid = v.rows[0]?.id ?? '00000000-0000-4000-8000-000000000000';
  for (const [method, url] of [
    ['GET', `/pages/${pageG}/versions`],
    ['GET', `/pages/${pageG}/versions/${vid}`],
    ['POST', `/pages/${pageG}/versions/${vid}/restore`],
  ] as const) {
    const res = await app.inject({ method, url, headers: auth(guest.token) });
    assert.equal(res.statusCode, 404, `${method} ${url}`);
  }
});

test('I7: per-resource authorization — a member of their own workspace and a guest of another', async () => {
  const pg2 = await createPage(app, owner, 'Mixed guest page');
  await writeDoc(app, owner, pg2, paragraph('mixed'));
  const share = await shareWithGuest(app, owner, pg2, outsider, 'viewer');
  assert.equal(share.statusCode, 200, share.body);
  // Member mode in their own workspace is untouched.
  const ownPage = await createPage(app, outsider, 'Outsider own');
  const own = await app.inject({ method: 'GET', url: `/pages/${ownPage}`, headers: auth(outsider.token) });
  assert.equal(own.statusCode, 200);
  assert.ok('workspaceId' in JSON.parse(own.body), 'member DTO unchanged');
  const ownList = await app.inject({ method: 'GET', url: `/pages?workspaceId=${outsider.workspaceId}`, headers: auth(outsider.token) });
  assert.equal(ownList.statusCode, 200);
  // Guest mode in A: allow-listed routes answer with the guest DTO; the rest are 404.
  const gp = await app.inject({ method: 'GET', url: `/pages/${pg2}`, headers: auth(outsider.token) });
  assert.equal(gp.statusCode, 200);
  assert.ok(!('workspaceId' in JSON.parse(gp.body)));
  const blockId = (await superC.query(`SELECT id FROM blocks WHERE page_id = $1`, [pg2])).rows[0].id as string;
  // The REST-fallback poll answers the guest DTO {id, version} for the page's document block.
  const ver = await app.inject({ method: 'GET', url: `/blocks/${blockId}/version`, headers: auth(outsider.token) });
  assert.equal(ver.statusCode, 200, ver.body);
  assert.deepEqual(Object.keys(JSON.parse(ver.body)).sort(), ['id', 'version']);
  for (const [method, url] of [
    ['GET', `/pages/${pg2}/export`],
    ['GET', `/pages/${pg2}/access`],
    ['GET', `/pages?workspaceId=${owner.workspaceId}`],
    ['GET', `/workspaces/${owner.workspaceId}/members`],
    ['GET', `/search?workspaceId=${owner.workspaceId}&q=mixed`],
    ['PATCH', `/pages/${pg2}`],
    ['DELETE', `/pages/${pg2}`],
  ] as const) {
    const res = await app.inject({ method, url, headers: auth(outsider.token), ...(method === 'PATCH' ? { payload: { title: 'x' } } : {}) });
    assert.equal(res.statusCode, 404, `${method} ${url} -> ${res.statusCode}`);
    assert.deepEqual(JSON.parse(res.body), { error: 'not found' });
  }
  // A page in A that was never shared looks exactly like a page that does not exist.
  const unshared = await app.inject({ method: 'GET', url: `/pages/${sibling}`, headers: auth(outsider.token) });
  const missing = await app.inject({ method: 'GET', url: '/pages/00000000-0000-4000-8000-00000000abcd', headers: auth(outsider.token) });
  assert.equal(unshared.statusCode, 404);
  assert.equal(unshared.body, missing.body);
});

test('I8: ancestors return only the page itself for a guest', async () => {
  const res = await app.inject({ method: 'GET', url: `/pages/${pageG}/ancestors`, headers: auth(guest.token) });
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body) as { current: { id: string }; ancestors: unknown[] };
  assert.equal(body.current.id, pageG);
  assert.deepEqual(body.ancestors, []);
  assert.ok(!res.body.includes(parentId), 'parent id never returned');
  const visit = await app.inject({ method: 'POST', url: `/pages/${pageG}/visit`, headers: auth(guest.token) });
  assert.deepEqual(JSON.parse(visit.body), { ok: true });
});

test('I9: acceptance is one locked, single-use, email-bound transaction with re-checks and the cap', async () => {
  const p = await createPage(app, owner, 'Accept page');
  // Existing account, signed-in acceptance path: the invite email must equal the signed-in account.
  const invitee = { email: `gst-acc-${Date.now()}@example.com` };
  const res = await app.inject({
    method: 'POST',
    url: `/pages/${p}/guests`,
    headers: auth(owner.token),
    payload: { email: invitee.email, role: 'commenter' },
  });
  assert.equal(res.statusCode, 200);
  const tok = (await superC.query(`SELECT token FROM invites WHERE email = $1`, [invitee.email])).rows[0].token as string;
  // Someone else signed in cannot take it.
  const wrong = await app.inject({ method: 'POST', url: '/guest-invites/accept', headers: auth(viewerM.token), payload: { token: tok } });
  assert.equal(wrong.statusCode, 404);
  // New account: the email comes from the invite, never the caller.
  const acc = await app.inject({
    method: 'POST',
    url: '/auth/accept-invite',
    payload: { token: tok, name: 'Acc', password: 'password123', email: 'attacker@example.com' },
  });
  assert.equal(acc.statusCode, 200, acc.body);
  const created = JSON.parse(acc.body) as { user: { id: string; email: string }; guest: boolean; workspaceId: null };
  assert.equal(created.user.email, invitee.email);
  assert.equal(created.guest, true);
  assert.equal(created.workspaceId, null);
  assert.equal((await superC.query(`SELECT 1 FROM workspace_members WHERE user_id = $1`, [created.user.id])).rowCount, 0, 'no membership');
  // Single use.
  const again = await app.inject({ method: 'POST', url: '/auth/accept-invite', payload: { token: tok, name: 'B', password: 'password123' } });
  assert.equal(again.statusCode, 404);
  // Signed-in acceptance by the right account works once.
  const p2 = await createPage(app, owner, 'Accept page 2');
  await app.inject({ method: 'POST', url: `/pages/${p2}/guests`, headers: auth(owner.token), payload: { email: `x${Date.now()}@example.com`, role: 'viewer' } });
  const signedIn = await registerActor(app, 'signed-in');
  const invRow = await superC.query(
    `INSERT INTO invites (id, workspace_id, email, role, kind, token, expires_at, created_by, page_id, page_role)
     VALUES (gen_random_uuid()::text, $1, $2, 'viewer', 'guest', 'tok' || gen_random_uuid()::text, now() + interval '1 day', $3, $4, 'editor') RETURNING token`,
    [owner.workspaceId, signedIn.email, owner.userId, p2],
  );
  const sTok = invRow.rows[0].token as string;
  const ok = await app.inject({ method: 'POST', url: '/guest-invites/accept', headers: auth(signedIn.token), payload: { token: sTok } });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.deepEqual(JSON.parse(ok.body), { pageId: p2 });
  const twice = await app.inject({ method: 'POST', url: '/guest-invites/accept', headers: auth(signedIn.token), payload: { token: sTok } });
  assert.equal(twice.statusCode, 404);
  // A member who accepts gets no guest row.
  const mTok = (
    await superC.query(
      `INSERT INTO invites (id, workspace_id, email, role, kind, token, expires_at, created_by, page_id, page_role)
       VALUES (gen_random_uuid()::text, $1, $2, 'viewer', 'guest', 'tok' || gen_random_uuid()::text, now() + interval '1 day', $3, $4, 'viewer') RETURNING token`,
      [owner.workspaceId, viewerM.email, owner.userId, p2],
    )
  ).rows[0].token as string;
  const mem = await app.inject({ method: 'POST', url: '/guest-invites/accept', headers: auth(viewerM.token), payload: { token: mTok } });
  assert.equal(mem.statusCode, 200);
  assert.equal((await superC.query(`SELECT 1 FROM workspace_guests WHERE user_id = $1`, [viewerM.userId])).rowCount, 0);
  // The cap is re-checked at acceptance.
  const capPage = await createPage(app, owner, 'Cap page');
  const capEmail = `gst-cap-${Date.now()}@example.com`;
  await app.inject({ method: 'POST', url: `/pages/${capPage}/guests`, headers: auth(owner.token), payload: { email: capEmail, role: 'viewer' } });
  const capTok = (await superC.query(`SELECT token FROM invites WHERE email = $1`, [capEmail])).rows[0].token as string;
  process.env.JOTBURY_GUEST_CAP = '1';
  try {
    const capped = await app.inject({ method: 'POST', url: '/auth/accept-invite', payload: { token: capTok, name: 'C', password: 'password123' } });
    assert.equal(capped.statusCode, 404);
    const capInvite = await app.inject({
      method: 'POST',
      url: `/pages/${capPage}/guests`,
      headers: auth(owner.token),
      payload: { email: `gst-cap2-${Date.now()}@example.com`, role: 'viewer' },
    });
    assert.equal(capInvite.statusCode, 400);
    assert.match(JSON.parse(capInvite.body).error, /guest limit/);
  } finally {
    delete process.env.JOTBURY_GUEST_CAP;
  }
});

test('I11: guest grant removal takes the (workspace, user) lock first', async () => {
  const p = await createPage(app, owner, 'Lock page');
  const g = await inviteNewGuest(app, superC, owner, p, 'viewer', 'lock');
  const holder = new pg.Client(SUPER_CFG);
  await holder.connect();
  try {
    await holder.query('BEGIN');
    await holder.query(`SELECT public.guest_lock($1, $2)`, [owner.workspaceId, g.userId]);
    let done = false;
    const pending = app
      .inject({ method: 'DELETE', url: `/pages/${p}/access/grants/${g.userId}`, headers: auth(owner.token) })
      .then((r) => {
        done = true;
        return r;
      });
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(done, false, 'removal waits for the lock');
    await holder.query('COMMIT');
    const res = await pending;
    assert.equal(res.statusCode, 200);
    assert.equal((await superC.query(`SELECT 1 FROM workspace_guests WHERE user_id = $1`, [g.userId])).rowCount, 0);
  } finally {
    await holder.end();
  }
});

test('I12: shared-with-me goes through a caller-scoped function; workspaces/members/users stay closed', async () => {
  const r = await sqlAs<{ page_id: string; workspace_name: string }>(guest.userId, `SELECT page_id, workspace_name FROM public.guest_shared_pages()`);
  assert.deepEqual(r.map((x) => x.page_id), [pageG]);
  const other = await sqlAs<{ n: number }>(viewerM.userId, `SELECT count(*)::int AS n FROM public.guest_shared_pages()`);
  assert.equal(other[0].n, 0);
});

test('I13: the full roster is owner/admin only; a share manager sees only guests on pages they can write', async () => {
  const editorInA = { ...editorM, workspaceId: owner.workspaceId };
  const editorPage = await createPage(app, editorInA, 'Editor private', { visibility: 'private' });
  await writeDoc(app, editorInA, editorPage, paragraph('e'));
  const ge = await inviteNewGuest(app, superC, editorInA, editorPage, 'viewer', 'roster');
  const full = await app.inject({ method: 'GET', url: `/workspaces/${owner.workspaceId}/guests`, headers: auth(owner.token) });
  assert.equal(full.statusCode, 200);
  const fullIds = (JSON.parse(full.body) as { guests: Array<{ userId: string }> }).guests.map((g) => g.userId);
  assert.ok(fullIds.includes(guest.userId) && fullIds.includes(ge.userId));
  const mine = await app.inject({ method: 'GET', url: `/workspaces/${owner.workspaceId}/guests`, headers: auth(editorM.token) });
  assert.equal(mine.statusCode, 200);
  const mineBody = JSON.parse(mine.body) as { guests: Array<{ userId: string; pages: Array<{ id: string }> }> };
  const ids = mineBody.guests.map((g) => g.userId);
  assert.ok(ids.includes(ge.userId));
  assert.ok(!ids.includes(guest.userId) || mineBody.guests.find((g) => g.userId === guest.userId)!.pages.every((p) => p.id !== editorPage));
  // Pages an editor cannot write never appear (owner's private pages).
  const priv = await createPage(app, owner, 'Owner private', { visibility: 'private' });
  await inviteNewGuest(app, superC, owner, priv, 'viewer', 'roster-priv');
  const mine2 = await app.inject({ method: 'GET', url: `/workspaces/${owner.workspaceId}/guests`, headers: auth(editorM.token) });
  assert.ok(!mine2.body.includes(priv));
  const viewerRes = await app.inject({ method: 'GET', url: `/workspaces/${owner.workspaceId}/guests`, headers: auth(viewerM.token) });
  assert.equal(viewerRes.statusCode, 403);
  const outsiderRes = await app.inject({ method: 'GET', url: `/workspaces/${owner.workspaceId}/guests`, headers: auth(outsider.token) });
  assert.equal(outsiderRes.statusCode, 404);
  // Removal is owner/admin only.
  const editorRemove = await app.inject({
    method: 'DELETE',
    url: `/workspaces/${owner.workspaceId}/guests/${ge.userId}`,
    headers: auth(editorM.token),
  });
  assert.equal(editorRemove.statusCode, 403);
  // Share popover: share managers see the guest grantee's name and a guest flag.
  const acc = await app.inject({ method: 'GET', url: `/pages/${editorPage}/access`, headers: auth(editorM.token) });
  assert.equal(acc.statusCode, 200, acc.body);
  const grants = (JSON.parse(acc.body) as { grants: Array<{ userId: string; name: string; guest?: boolean }> }).grants;
  const gg = grants.find((x) => x.userId === ge.userId);
  assert.equal(gg?.guest, true);
  assert.equal(gg?.name, ge.name);
});

test('I14: a member mentioning a guest in a comment notifies nobody outside the page readers', async () => {
  const res = await app.inject({
    method: 'POST',
    url: `/pages/${pageG}/comments`,
    headers: auth(owner.token),
    payload: { body: 'hi', mentions: [guest.userId] },
  });
  assert.ok(res.statusCode === 400 || res.statusCode === 200);
  const n = await superC.query(`SELECT 1 FROM notifications WHERE user_id = $1`, [guest.userId]);
  assert.equal(n.rowCount, 0);
});

test('I15: guest comments follow the grant role, are audited as the guest and never use the member audit path', async () => {
  const viewerTry = await app.inject({ method: 'POST', url: `/pages/${pageG}/comments`, headers: auth(guest.token), payload: { body: 'no' } });
  assert.equal(viewerTry.statusCode, 403);
  await app.inject({
    method: 'PUT',
    url: `/pages/${pageG}/access/grants`,
    headers: auth(owner.token),
    payload: { userId: guest.userId, role: 'commenter' },
  });
  const ok = await app.inject({ method: 'POST', url: `/pages/${pageG}/comments`, headers: auth(guest.token), payload: { body: 'from the guest' } });
  assert.equal(ok.statusCode, 200, ok.body);
  const { id } = JSON.parse(ok.body) as { id: string };
  const reply = await app.inject({
    method: 'POST',
    url: `/pages/${pageG}/comments`,
    headers: auth(guest.token),
    payload: { body: 'reply', parentId: id, blockId: docBlockG },
  });
  assert.equal(reply.statusCode, 200, reply.body);
  const badParent = await app.inject({
    method: 'POST',
    url: `/pages/${pageG}/comments`,
    headers: auth(guest.token),
    payload: { body: 'x', parentId: '00000000-0000-4000-8000-000000000000' },
  });
  assert.equal(badParent.statusCode, 400);
  const empty = await app.inject({ method: 'POST', url: `/pages/${pageG}/comments`, headers: auth(guest.token), payload: {} });
  assert.equal(empty.statusCode, 400);
  const list = await app.inject({ method: 'GET', url: `/pages/${pageG}/comments`, headers: auth(guest.token) });
  const threads = JSON.parse(list.body) as Array<{ id: string; body: string; mine: boolean; author: Record<string, unknown>; replies: unknown[] }>;
  const mineThread = threads.find((t) => t.id === id)!;
  assert.equal(mineThread.mine, true);
  assert.equal(mineThread.replies.length, 1);
  assert.deepEqual(Object.keys(mineThread.author), ['name']);
  assert.ok(!list.body.includes(owner.userId) && !list.body.includes(guest.userId), 'no author ids');
  const audit = await superC.query(`SELECT actor_user_id, meta FROM audit_log WHERE action = 'comment.create' AND meta->>'commentId' = $1`, [id]);
  assert.equal(audit.rowCount, 1);
  assert.equal(audit.rows[0].actor_user_id, guest.userId);
  assert.equal(audit.rows[0].meta.guest, true);
  // The member audit writer refuses a guest (membership-checked), so guest activity cannot reach webhooks through it.
  assert.ok(
    await sqlFailsAs(
      guest.userId,
      `SELECT public.record_audit_log($1, 'user', 'comment.create', 'page', $2, NULL, NULL, '{}'::jsonb)`,
      owner.workspaceId,
      pageG,
    ),
  );
  // The guest audit function only takes allow-listed actions and a current grant.
  assert.ok(await sqlFailsAs(guest.userId, `SELECT public.record_guest_audit($1, 'member.remove', '{}'::jsonb)`, pageG));
  assert.ok(await sqlFailsAs(guest.userId, `SELECT public.record_guest_audit($1, 'comment.create', '{}'::jsonb)`, sibling));
  // Members see the guest's name as the author (not the deleted-user fallback), through the page-scoped lookup.
  const memberList = await app.inject({ method: 'GET', url: `/pages/${pageG}/comments`, headers: auth(viewerM.token) });
  assert.equal(memberList.statusCode, 200, memberList.body);
  const memberThread = (JSON.parse(memberList.body) as { threads: Array<{ id: string; author: { name: string } }> }).threads.find((t) => t.id === id);
  assert.equal(memberThread?.author.name, guest.name);
  // The lookup is page-scoped: someone who cannot read the comment gets nothing back.
  const leak = await sqlAs<{ name: string }>(outsider.userId, `SELECT name FROM public.comment_author_names(ARRAY[$1]::text[])`, id);
  assert.equal(leak.length, 0);
  const sib = await createPage(app, owner, 'Former guest page');
  await writeDoc(app, owner, sib, paragraph('f'));
  const former = await inviteNewGuest(app, superC, owner, sib, 'commenter', 'former');
  const fc = await app.inject({ method: 'POST', url: `/pages/${sib}/comments`, headers: auth(former.token), payload: { body: 'bye' } });
  const fcId = (JSON.parse(fc.body) as { id: string }).id;
  await app.inject({ method: 'DELETE', url: `/pages/${sib}/access/grants/${former.userId}`, headers: auth(owner.token) });
  const afterRemoval = await app.inject({ method: 'GET', url: `/pages/${sib}/comments`, headers: auth(owner.token) });
  const formerThread = (JSON.parse(afterRemoval.body) as { threads: Array<{ id: string; author: { name: string } }> }).threads.find((t) => t.id === fcId);
  assert.equal(formerThread?.author.name, 'Deleted user', 'no longer a guest or member: the lookup returns nothing');
  // Comment resolution stays member-only.
  const resolve = await app.inject({ method: 'POST', url: `/comments/${id}/resolve`, headers: auth(guest.token) });
  assert.equal(resolve.statusCode, 404);
  await app.inject({
    method: 'PUT',
    url: `/pages/${pageG}/access/grants`,
    headers: auth(owner.token),
    payload: { userId: guest.userId, role: 'viewer' },
  });
});

test('flag off: every guest route is a 404, the gate is skipped and the database closes guest paths', async () => {
  delete process.env.JOTBURY_GUESTS;
  try {
    for (const [method, url] of [
      ['GET', '/me/shared-pages'],
      ['POST', `/pages/${pageG}/guests`],
      ['GET', `/workspaces/${owner.workspaceId}/guests`],
      ['DELETE', `/workspaces/${owner.workspaceId}/guests/${guest.userId}`],
      ['POST', '/guest-invites/accept'],
      ['GET', `/pages/${pageG}/mention-candidates`],
    ] as const) {
      const res = await app.inject({ method, url, headers: auth(owner.token), payload: method === 'GET' || method === 'DELETE' ? undefined : {} });
      assert.equal(res.statusCode, 404, `${method} ${url}`);
    }
    // Today's behaviour for the guest account: nothing is readable.
    const page = await app.inject({ method: 'GET', url: `/pages/${pageG}`, headers: auth(guest.token) });
    assert.equal(page.statusCode, 404);
    assert.deepEqual(JSON.parse(page.body), { error: 'page not found' }, 'the route itself answered, not the gate');
    const blocks = await sqlAs<{ n: number }>(guest.userId, `SELECT count(*)::int AS n FROM blocks WHERE page_id = $1`, pageG);
    assert.equal(blocks[0].n, 0, 'guest branch closed in the database');
    // The share list still loads for a manager; a guest grantee shows without display data (users policy).
    const acc = await app.inject({ method: 'GET', url: `/pages/${pageG}/access`, headers: auth(owner.token) });
    assert.equal(acc.statusCode, 200, acc.body);
    const gGrant = (JSON.parse(acc.body) as { grants: Array<{ userId: string; name: string; guest?: boolean }> }).grants.find(
      (x) => x.userId === guest.userId,
    );
    assert.equal(gGrant?.name, '');
    assert.equal(gGrant?.guest, undefined);
    // Existing grant behaviour for non-members is unchanged (400).
    const grant = await app.inject({
      method: 'PUT',
      url: `/pages/${pageG}/access/grants`,
      headers: auth(owner.token),
      payload: { userId: guest.userId, role: 'editor' },
    });
    assert.equal(grant.statusCode, 400);
    // A pending guest invite cannot be claimed while the flag is off.
    const email = `gst-off-${Date.now()}@example.com`;
    await superC.query(
      `INSERT INTO invites (id, workspace_id, email, role, kind, token, expires_at, created_by, page_id, page_role)
       VALUES (gen_random_uuid()::text, $1, $2, 'viewer', 'guest', 'off' || gen_random_uuid()::text, now() + interval '1 day', $3, $4, 'viewer')`,
      [owner.workspaceId, email, owner.userId, pageG],
    );
    const tok = (await superC.query(`SELECT token FROM invites WHERE email = $1`, [email])).rows[0].token as string;
    const claim = await app.inject({ method: 'POST', url: '/auth/accept-invite', payload: { token: tok, name: 'Off', password: 'password123' } });
    assert.equal(claim.statusCode, 404);
    const preview = await app.inject({ method: 'GET', url: `/invites/${tok}/preview` });
    assert.equal(preview.statusCode, 404, 'a guest invite does not exist while the flag is off');
  } finally {
    process.env.JOTBURY_GUESTS = '1';
  }
});
