// Jotbury — page grants + share-link settings tests (backlog 6, backend only).
//
// Proves (each test fails if its guard were removed):
//   1. A grant to a member on a private page makes it readable (HTTP + direct SQL RLS).
//   2. A viewer-role member with an 'editor' grant can read but cannot write.
//   3. Grants for non-members are rejected with 400.
//   4. Removing a grant removes access again.
//   5. A grantee (even with an 'editor' grant) cannot manage grants.
//   6. Cross-tenant callers get 404 (no existence leak).
//   7. An expired share link is not found on the anonymous endpoints; expiry is
//      capped at 365 days ahead.
//   8. allowIndexing defaults to false and can be patched.
//   9. page.grant_set / page.grant_remove / share.update audit rows exist and the
//      SQL is_valid_audit_action allowlist matches AUDIT_ACTIONS.
//  10. No secrets (the share token) leak to non-managers.
//  11. The page owner and workspace owners/admins cannot be downgraded; self-grants
//      are rejected.
//
// Uses unique data (no TRUNCATE) so it coexists with the other test files.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { buildApp } from '../src/app.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import { AUDIT_ACTIONS } from '../src/audit.ts';
import type { Role } from '../src/permissions.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

type App = ReturnType<typeof buildApp>;

interface Actor {
  userId: string;
  email: string;
  name: string;
  token: string;
  workspaceId: string;
}

function pgConfig(url: string): pg.ConnectionConfig {
  const u = new URL(url);
  const cfg: pg.ConnectionConfig = {
    user: u.username,
    database: u.pathname.replace(/^\//, ''),
    host: u.hostname,
  };
  if (u.port) cfg.port = Number(u.port);
  if (u.password) cfg.password = u.password;
  return cfg;
}

// Superuser connection for ground-truth checks RLS cannot show (audit_log rows).
const SUPER_CFG: pg.ConnectionConfig = process.env.DATABASE_URL
  ? pgConfig(process.env.DATABASE_URL)
  : { host: '/tmp', user: 'postgres', database: 'notion_test' };

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function registerActor(app: App, label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `pa-${label}-${uniq}@example.com`;
  const name = `PA ${label}`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name },
  });
  assert.equal(reg.statusCode, 200, `register ${label}: ${reg.body}`);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const wsRes = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) });
  assert.equal(wsRes.statusCode, 200);
  const workspaces = JSON.parse(wsRes.body) as Array<{ id: string }>;
  return {
    userId: body.user.id,
    email,
    name,
    token: body.accessToken,
    workspaceId: workspaces[0].id,
  };
}

async function inviteAndAccept(
  app: App,
  inviter: Actor,
  workspaceId: string,
  invitee: Actor,
  role: Role,
): Promise<void> {
  const inv = await app.inject({
    method: 'POST',
    url: '/invites',
    headers: auth(inviter.token),
    payload: { workspaceId, email: invitee.email, role },
  });
  assert.equal(inv.statusCode, 200, `invite ${role}: ${inv.body}`);
  const token = await mailedInviteToken(inv);
  const acc = await app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: auth(invitee.token),
    payload: { token },
  });
  assert.equal(acc.statusCode, 200, `accept ${role}: ${acc.body}`);
}

// Private page (visibility is only settable through this route).
async function createPrivatePage(app: App, actor: Actor, title: string): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${actor.workspaceId}/pages`,
    headers: auth(actor.token),
    payload: { title, visibility: 'private' },
  });
  assert.equal(res.statusCode, 200, `createPrivatePage: ${res.body}`);
  return (JSON.parse(res.body) as { id: string }).id;
}

async function countPagesAs(actorUserId: string, pageId: string): Promise<number> {
  return withIdentity(actorUserId, async (tx) => {
    const rows = await tx.$queryRawUnsafe<{ n: number }[]>(
      `SELECT count(*)::int AS n FROM pages WHERE id = $1::text`,
      pageId,
    );
    return rows[0]?.n ?? 0;
  });
}

async function countBlocksAs(actorUserId: string, pageId: string): Promise<number> {
  return withIdentity(actorUserId, async (tx) => {
    const rows = await tx.$queryRawUnsafe<{ n: number }[]>(
      `SELECT count(*)::int AS n FROM blocks WHERE page_id = $1::text`,
      pageId,
    );
    return rows[0]?.n ?? 0;
  });
}

async function auditActionsFor(pageId: string): Promise<string[]> {
  const client = new pg.Client(SUPER_CFG);
  try {
    await client.connect();
    const res = await client.query(
      `SELECT action FROM audit_log
        WHERE target_id = $1 AND action IN ('page.grant_set', 'page.grant_remove', 'share.update')`,
      [pageId],
    );
    return res.rows.map((r: { action: string }) => r.action);
  } finally {
    await client.end();
  }
}

let app: App;
let owner: Actor;
let editor: Actor;
let viewer: Actor;
let outsider: Actor;
let pageId: string;
let shareToken = '';

before(async () => {
  app = buildApp();
  await app.ready();

  owner = await registerActor(app, 'owner');
  editor = await registerActor(app, 'editor');
  viewer = await registerActor(app, 'viewer');
  outsider = await registerActor(app, 'outsider');

  const ws = owner.workspaceId;
  await inviteAndAccept(app, owner, ws, editor, 'editor');
  await inviteAndAccept(app, owner, ws, viewer, 'viewer');

  pageId = await createPrivatePage(app, owner, `Grant Vault ${Date.now().toString(36)}`);
  const blk = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(owner.token),
    payload: { pageId, type: 'text', content: 'grant vault body' },
  });
  assert.equal(blk.statusCode, 200, `seed block: ${blk.body}`);
});

after(async () => {
  await app?.close();
});

test('1. grant to a member on a private page makes it readable (HTTP + direct SQL)', async () => {
  // Before the grant: invisible to the viewer.
  const before = await app.inject({ method: 'GET', url: `/pages/${pageId}`, headers: auth(viewer.token) });
  assert.equal(before.statusCode, 404);
  assert.equal(await countPagesAs(viewer.userId, pageId), 0);

  const put = await app.inject({
    method: 'PUT',
    url: `/pages/${pageId}/access/grants`,
    headers: auth(owner.token),
    payload: { userId: viewer.userId, role: 'viewer' },
  });
  assert.equal(put.statusCode, 200, put.body);

  // HTTP: the page opens for the grantee.
  const after = await app.inject({ method: 'GET', url: `/pages/${pageId}`, headers: auth(viewer.token) });
  assert.equal(after.statusCode, 200, after.body);
  assert.equal((JSON.parse(after.body) as { visibility: string }).visibility, 'private');

  // Direct SQL as the app role: RLS now returns the page and its blocks.
  assert.equal(await countPagesAs(viewer.userId, pageId), 1);
  assert.equal(await countBlocksAs(viewer.userId, pageId), 1);
});

test('2. viewer-role member with an editor grant can read but cannot write', async () => {
  const put = await app.inject({
    method: 'PUT',
    url: `/pages/${pageId}/access/grants`,
    headers: auth(owner.token),
    payload: { userId: viewer.userId, role: 'editor' },
  });
  assert.equal(put.statusCode, 200, put.body);

  // Read still works (any grant role reads).
  const get = await app.inject({ method: 'GET', url: `/pages/${pageId}`, headers: auth(viewer.token) });
  assert.equal(get.statusCode, 200);

  // Write is capped by the workspace role (viewer): blocks and page title both refuse.
  const blk = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(viewer.token),
    payload: { pageId, type: 'text', content: 'should not land' },
  });
  assert.equal(blk.statusCode, 403, blk.body);
  const patch = await app.inject({
    method: 'PATCH',
    url: `/pages/${pageId}`,
    headers: auth(viewer.token),
    payload: { title: 'hijacked' },
  });
  assert.equal(patch.statusCode, 403, patch.body);
});

test('3. grant for a non-member is rejected with 400', async () => {
  const put = await app.inject({
    method: 'PUT',
    url: `/pages/${pageId}/access/grants`,
    headers: auth(owner.token),
    payload: { userId: outsider.userId, role: 'viewer' },
  });
  assert.equal(put.statusCode, 400, put.body);

  // And RLS agrees: no grant row exists for the outsider.
  const rows = await withIdentity(outsider.userId, (tx) =>
    tx.$queryRawUnsafe<{ n: number }[]>(
      `SELECT count(*)::int AS n FROM page_permissions WHERE page_id = $1::text AND user_id = $2::text`,
      pageId,
      outsider.userId,
    ),
  );
  assert.equal(rows[0]?.n, 0);
});

test('4. removing the grant removes access', async () => {
  const del = await app.inject({
    method: 'DELETE',
    url: `/pages/${pageId}/access/grants/${viewer.userId}`,
    headers: auth(owner.token),
  });
  assert.equal(del.statusCode, 200, del.body);
  assert.equal((JSON.parse(del.body) as { removed: boolean }).removed, true);

  const get = await app.inject({ method: 'GET', url: `/pages/${pageId}`, headers: auth(viewer.token) });
  assert.equal(get.statusCode, 404);
  assert.equal(await countPagesAs(viewer.userId, pageId), 0);
});

test('5. a grantee cannot manage grants (even with an editor grant)', async () => {
  const put = await app.inject({
    method: 'PUT',
    url: `/pages/${pageId}/access/grants`,
    headers: auth(owner.token),
    payload: { userId: viewer.userId, role: 'editor' },
  });
  assert.equal(put.statusCode, 200, put.body);

  // The grantee sees the page but cannot see/manage its access.
  const acc = await app.inject({ method: 'GET', url: `/pages/${pageId}/access`, headers: auth(viewer.token) });
  assert.equal(acc.statusCode, 200, acc.body);
  const accBody = JSON.parse(acc.body) as { canManage: boolean; link: unknown; grants: unknown[] };
  assert.equal(accBody.canManage, false);
  assert.equal(accBody.link, null);
  assert.deepEqual(accBody.grants, []);

  const put2 = await app.inject({
    method: 'PUT',
    url: `/pages/${pageId}/access/grants`,
    headers: auth(viewer.token),
    payload: { userId: editor.userId, role: 'viewer' },
  });
  assert.equal(put2.statusCode, 403, put2.body);
  const del2 = await app.inject({
    method: 'DELETE',
    url: `/pages/${pageId}/access/grants/${editor.userId}`,
    headers: auth(viewer.token),
  });
  assert.equal(del2.statusCode, 403, del2.body);

  // Cleanup: owner removes the viewer grant again.
  const del3 = await app.inject({
    method: 'DELETE',
    url: `/pages/${pageId}/access/grants/${viewer.userId}`,
    headers: auth(owner.token),
  });
  assert.equal(del3.statusCode, 200, del3.body);
});

test('6. cross-tenant caller gets 404 (no existence leak)', async () => {
  const acc = await app.inject({ method: 'GET', url: `/pages/${pageId}/access`, headers: auth(outsider.token) });
  assert.equal(acc.statusCode, 404);
  const put = await app.inject({
    method: 'PUT',
    url: `/pages/${pageId}/access/grants`,
    headers: auth(outsider.token),
    payload: { userId: outsider.userId, role: 'viewer' },
  });
  assert.equal(put.statusCode, 404);
  const del = await app.inject({
    method: 'DELETE',
    url: `/pages/${pageId}/access/grants/${viewer.userId}`,
    headers: auth(outsider.token),
  });
  assert.equal(del.statusCode, 404);
});

test('7. an expired share link is not found on the anonymous endpoints', async () => {
  // A valid edit share first.
  const create = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/share`,
    headers: auth(owner.token),
    payload: { permission: 'edit' },
  });
  assert.equal(create.statusCode, 200, create.body);
  shareToken = (JSON.parse(create.body) as { token: string }).token;
  assert.ok(shareToken.length > 20);

  // Backdate the expiry: the link must behave like a revoked one (404, not 403).
  const past = new Date(Date.now() - 60_000).toISOString();
  const expire = await app.inject({
    method: 'PATCH',
    url: `/pages/${pageId}/share`,
    headers: auth(owner.token),
    payload: { expiresAt: past },
  });
  assert.equal(expire.statusCode, 200, expire.body);

  const getPage = await app.inject({ method: 'GET', url: `/share/${shareToken}` });
  assert.equal(getPage.statusCode, 404);
  const writeBlock = await app.inject({
    method: 'POST',
    url: `/share/${shareToken}/blocks`,
    payload: { blockId: randomUUID(), position: 'V', type: 'text', content: 'x' },
  });
  assert.equal(writeBlock.statusCode, 404);
  const delBlock = await app.inject({ method: 'DELETE', url: `/share/${shareToken}/blocks/some-id` });
  assert.equal(delBlock.statusCode, 404);

  // A future expiry within the cap restores access.
  const soon = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  const renew = await app.inject({
    method: 'PATCH',
    url: `/pages/${pageId}/share`,
    headers: auth(owner.token),
    payload: { expiresAt: soon },
  });
  assert.equal(renew.statusCode, 200, renew.body);
  const open = await app.inject({ method: 'GET', url: `/share/${shareToken}` });
  assert.equal(open.statusCode, 200, open.body);

  // Expiry more than 365 days ahead is refused.
  const tooFar = new Date(Date.now() + 400 * 24 * 60 * 60 * 1000).toISOString();
  const far = await app.inject({
    method: 'PATCH',
    url: `/pages/${pageId}/share`,
    headers: auth(owner.token),
    payload: { expiresAt: tooFar },
  });
  assert.equal(far.statusCode, 400, far.body);

  // Clear the expiry again (null) so later tests see a normal link.
  const clear = await app.inject({
    method: 'PATCH',
    url: `/pages/${pageId}/share`,
    headers: auth(owner.token),
    payload: { expiresAt: null },
  });
  assert.equal(clear.statusCode, 200, clear.body);
});

test('8. allowIndexing defaults to false and can be patched', async () => {
  const acc = await app.inject({ method: 'GET', url: `/pages/${pageId}/access`, headers: auth(owner.token) });
  assert.equal(acc.statusCode, 200, acc.body);
  const body = JSON.parse(acc.body) as { link: { allowIndexing: boolean; token: string; permission: string } };
  assert.equal(body.link.allowIndexing, false);
  assert.equal(body.link.token, shareToken);

  const patch = await app.inject({
    method: 'PATCH',
    url: `/pages/${pageId}/share`,
    headers: auth(owner.token),
    payload: { allowIndexing: true },
  });
  assert.equal(patch.statusCode, 200, patch.body);
  assert.equal((JSON.parse(patch.body) as { allowIndexing: boolean }).allowIndexing, true);
});

test('8b. PATCH share changes the permission; a PATCH that changes nothing writes nothing and says so', async () => {
  const patch = (payload: Record<string, unknown>) =>
    app.inject({ method: 'PATCH', url: `/pages/${pageId}/share`, headers: auth(owner.token), payload });
  const toView = await patch({ permission: 'view' });
  assert.equal(toView.statusCode, 200, toView.body);
  assert.equal((JSON.parse(toView.body) as { updated: boolean; permission: string }).permission, 'view');
  const write = await app.inject({
    method: 'POST',
    url: `/share/${shareToken}/blocks`,
    payload: { blockId: randomUUID(), position: 'V', type: 'text', content: 'x' },
  });
  assert.equal(write.statusCode, 403, 'the link is read-only now');

  const auditBefore = (await auditActionsFor(pageId)).length;
  const same = await patch({ permission: 'view', allowIndexing: true, expiresAt: null });
  assert.equal(same.statusCode, 200, same.body);
  assert.deepEqual(JSON.parse(same.body), { updated: false, permission: 'view', expiresAt: null, allowIndexing: true });
  assert.equal((await auditActionsFor(pageId)).length, auditBefore, 'a no-op PATCH writes no audit row');

  const back = await patch({ permission: 'edit' });
  assert.equal(back.statusCode, 200, back.body);
  assert.equal((JSON.parse(back.body) as { permission: string }).permission, 'edit');
});

test('9. audit rows exist and the SQL allowlist matches AUDIT_ACTIONS', async () => {
  const actions = await auditActionsFor(pageId);
  assert.ok(actions.includes('page.grant_set'), `grant_set missing: ${actions.join(',')}`);
  assert.ok(actions.includes('page.grant_remove'), `grant_remove missing: ${actions.join(',')}`);
  assert.ok(actions.includes('share.update'), `share.update missing: ${actions.join(',')}`);

  // The SQL allowlist in rls.sql must match AUDIT_ACTIONS exactly (drift fails).
  const sql = readFileSync(new URL('../prisma/rls.sql', import.meta.url), 'utf8');
  const m = sql.match(/FUNCTION public\.is_valid_audit_action[\s\S]*?ARRAY\[([\s\S]*?)\]::text\[\]/);
  assert.ok(m, 'is_valid_audit_action definition found in rls.sql');
  const sqlActions = [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]).sort();
  const tsActions = Object.values(AUDIT_ACTIONS).sort();
  assert.deepEqual(sqlActions, tsActions);
});

test('10. no secrets in responses visible to non-managers', async () => {
  // Re-grant the viewer (reader, not a share manager).
  const put = await app.inject({
    method: 'PUT',
    url: `/pages/${pageId}/access/grants`,
    headers: auth(owner.token),
    payload: { userId: viewer.userId, role: 'viewer' },
  });
  assert.equal(put.statusCode, 200, put.body);

  const acc = await app.inject({ method: 'GET', url: `/pages/${pageId}/access`, headers: auth(viewer.token) });
  assert.equal(acc.statusCode, 200, acc.body);
  assert.ok(!acc.body.includes(shareToken), 'share token leaked to a non-manager');
  assert.ok(!/password|token_hash|secret/i.test(acc.body), 'secret-like key in response');

  // The manager view carries the token exactly once, in the link.
  const mine = await app.inject({ method: 'GET', url: `/pages/${pageId}/access`, headers: auth(owner.token) });
  assert.equal(mine.statusCode, 200);
  assert.ok(mine.body.includes(shareToken));

  const del = await app.inject({
    method: 'DELETE',
    url: `/pages/${pageId}/access/grants/${viewer.userId}`,
    headers: auth(owner.token),
  });
  assert.equal(del.statusCode, 200, del.body);
});

test('11. a workspace admin cannot be downgraded by the page owner; an editor grantee cannot manage grants; self-grants are rejected', async () => {
  // An editor grant allows editing only (audit run-6): on a private page the grantee cannot change grants at all.
  const regrant = await app.inject({
    method: 'PUT',
    url: `/pages/${pageId}/access/grants`,
    headers: auth(owner.token),
    payload: { userId: editor.userId, role: 'editor' },
  });
  assert.equal(regrant.statusCode, 200, regrant.body);
  const byGrantee = await app.inject({
    method: 'PUT',
    url: `/pages/${pageId}/access/grants`,
    headers: auth(editor.token),
    payload: { userId: viewer.userId, role: 'viewer' },
  });
  assert.equal(byGrantee.statusCode, 403, byGrantee.body);

  // The page's owner tries to downgrade a workspace admin to 'viewer' — refused because it would cut the admin
  // below their own access.
  const admin = await registerActor(app, 'admin11');
  await inviteAndAccept(app, owner, owner.workspaceId, admin, 'admin');
  const put = await app.inject({
    method: 'PUT',
    url: `/pages/${pageId}/access/grants`,
    headers: auth(owner.token),
    payload: { userId: admin.userId, role: 'viewer' },
  });
  assert.equal(put.statusCode, 400, put.body);

  // 'editor' is the only grant accepted for them (it changes nothing for an admin).
  const ok = await app.inject({
    method: 'PUT',
    url: `/pages/${pageId}/access/grants`,
    headers: auth(owner.token),
    payload: { userId: admin.userId, role: 'editor' },
  });
  assert.equal(ok.statusCode, 200, ok.body);

  // You cannot grant yourself.
  const self = await app.inject({
    method: 'PUT',
    url: `/pages/${pageId}/access/grants`,
    headers: auth(owner.token),
    payload: { userId: owner.userId, role: 'viewer' },
  });
  assert.equal(self.statusCode, 400, self.body);

  // The owner's own access is untouched by the no-op grant.
  const get = await app.inject({ method: 'GET', url: `/pages/${pageId}`, headers: auth(owner.token) });
  assert.equal(get.statusCode, 200);
});
