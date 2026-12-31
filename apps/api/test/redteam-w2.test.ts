// Jotbury — Wave 2 red-team security & correctness fixes regression suite (Stream F4).
// Every test is designed to fail if its corresponding DB/RLS, trigger, or API guard is removed.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import { hashRecipient } from '../src/mail/outbox.ts';
import type { Role } from '../src/permissions.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

type App = ReturnType<typeof buildApp>;

interface Actor {
  userId: string;
  email: string;
  token: string;
  workspaceId: string;
}

const APP_URL =
  process.env.APP_DATABASE_URL ?? 'postgresql://notion_test_user@127.0.0.1:5432/notion_test';
const AUTH_URL =
  process.env.AUTH_DATABASE_URL ?? 'postgresql://notion_auth_user@127.0.0.1:5432/notion_test';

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

const SUPER_CFG: pg.ConnectionConfig = process.env.DATABASE_URL
  ? pgConfig(process.env.DATABASE_URL)
  : { host: '/tmp', user: 'postgres', database: 'notion_test' };

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function registerActor(app: App, label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `rtw2-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `RTW2 ${label}` },
  });
  assert.equal(reg.statusCode, 200, `register ${label}: ${reg.body}`);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const wsRes = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) });
  assert.equal(wsRes.statusCode, 200, wsRes.body);
  const workspaces = JSON.parse(wsRes.body) as Array<{ id: string }>;
  return {
    userId: body.user.id,
    email,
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

let app: App;
let superC: pg.Client;
let appC: pg.Client;
let authC: pg.Client;

before(async () => {
  app = buildApp();
  await app.ready();
  superC = new pg.Client(SUPER_CFG);
  appC = new pg.Client(pgConfig(APP_URL));
  authC = new pg.Client(pgConfig(AUTH_URL));
  await superC.connect();
  await appC.connect();
  await authC.connect();
});

after(async () => {
  await app?.close();
  await superC?.end();
  await appC?.end();
  await authC?.end();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
});

// ---------------------------------------------------------------------------
// 1. email_outbox: RLS enabled, direct INSERT/UPDATE/DELETE revoked from app role
// ---------------------------------------------------------------------------
test('1. email_outbox blocks direct app-role INSERT/UPDATE/DELETE and hides rows via RLS while SECURITY DEFINER functions work', async () => {
  const owner = await registerActor(app, 'outbox-owner');
  const toHash = hashRecipient(`rtw2-${crypto.randomUUID()}@example.com`);

  // SECURITY DEFINER reserve + finalize still works for a workspace member.
  const reserved = await withIdentity(owner.userId, (tx) =>
    tx.$queryRawUnsafe<Array<{ allowed: boolean; reservation_id: string | null }>>(
      `SELECT allowed, reservation_id
         FROM public.mail_outbox_reserve($1::text, 'invite', 'example.com', $2::text, 5, 200)`,
      owner.workspaceId,
      toHash,
    ),
  );
  assert.equal(reserved[0]?.allowed, true);
  assert.ok(reserved[0]?.reservation_id);
  const resId = reserved[0].reservation_id!;

  await withIdentity(owner.userId, (tx) =>
    tx.$executeRawUnsafe(`SELECT public.mail_outbox_finalize($1::text, 'sent', NULL)`, resId),
  );

  // App role SELECT returns 0 rows (RLS with no policy).
  const appSel = await appC.query(`SELECT id FROM email_outbox WHERE id = $1`, [resId]);
  assert.equal(appSel.rows.length, 0, 'app role must see 0 rows on email_outbox');

  // App role direct INSERT, UPDATE, DELETE are all denied (42501 permission denied).
  await assert.rejects(
    () =>
      appC.query(
        `INSERT INTO email_outbox (id, workspace_id, template, to_domain, to_hash, status)
         VALUES ($1, $2, 'invite', 'example.com', $3, 'sent')`,
        [crypto.randomUUID(), owner.workspaceId, toHash],
      ),
    (err: unknown) => (err as { code?: string })?.code === '42501',
    'app role INSERT on email_outbox must fail with 42501',
  );

  await assert.rejects(
    () => appC.query(`UPDATE email_outbox SET status = 'failed' WHERE id = $1`, [resId]),
    (err: unknown) => (err as { code?: string })?.code === '42501',
    'app role UPDATE on email_outbox must fail with 42501',
  );

  await assert.rejects(
    () => appC.query(`DELETE FROM email_outbox WHERE id = $1`, [resId]),
    (err: unknown) => (err as { code?: string })?.code === '42501',
    'app role DELETE on email_outbox must fail with 42501',
  );

  // Auth role has zero access to email_outbox.
  await assert.rejects(
    () => authC.query(`SELECT id FROM email_outbox LIMIT 1`),
    (err: unknown) => (err as { code?: string })?.code === '42501',
    'auth role SELECT on email_outbox must fail with 42501',
  );
});

// ---------------------------------------------------------------------------
// 2. my_workspace_ids(): EXECUTE revoked from PUBLIC and auth role
// ---------------------------------------------------------------------------
test('2. my_workspace_ids() cannot be executed by notion_auth_user, but works for app role', async () => {
  const owner = await registerActor(app, 'myws-owner');

  await assert.rejects(
    () => authC.query(`SELECT public.my_workspace_ids()`),
    (err: unknown) => (err as { code?: string })?.code === '42501',
    'auth role must not have EXECUTE on public.my_workspace_ids()',
  );

  const rows = await withIdentity(owner.userId, (tx) =>
    tx.$queryRawUnsafe<Array<{ id: string }>>(`SELECT public.my_workspace_ids() AS id`),
  );
  assert.ok(
    rows.some((r) => r.id === owner.workspaceId),
    'app role must still be able to execute public.my_workspace_ids()',
  );
});

// ---------------------------------------------------------------------------
// 3. restoreVersionAsCopy preserves visibility and teamspaceId
// ---------------------------------------------------------------------------
test('3. restoreVersionAsCopy copies visibility and teamspaceId from source page for private and teamspace pages', async () => {
  const owner = await registerActor(app, 'rvc-owner');
  const member = await registerActor(app, 'rvc-member');
  const outsider = await registerActor(app, 'rvc-outsider');
  const wsId = owner.workspaceId;

  await inviteAndAccept(app, owner, wsId, member, 'editor');
  await inviteAndAccept(app, owner, wsId, outsider, 'editor');

  // Private page created by member.
  const privRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsId}/pages`,
    headers: auth(member.token),
    payload: { title: 'Private Source', visibility: 'private' },
  });
  assert.equal(privRes.statusCode, 200, privRes.body);
  const privPageId = (JSON.parse(privRes.body) as { id: string }).id;

  const privBlk = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(member.token),
    payload: {
      pageId: privPageId,
      type: 'doc',
      content: JSON.stringify({
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Secret private v1' }] }],
      }),
    },
  });
  assert.equal(privBlk.statusCode, 200, privBlk.body);

  const privVersRes = await app.inject({
    method: 'GET',
    url: `/pages/${privPageId}/versions`,
    headers: auth(member.token),
  });
  assert.equal(privVersRes.statusCode, 200, privVersRes.body);
  const privVersionId = (JSON.parse(privVersRes.body) as { items: Array<{ id: string }> }).items[0].id;

  const privCopyRes = await app.inject({
    method: 'POST',
    url: `/pages/${privPageId}/versions/${privVersionId}/restore-as-copy`,
    headers: auth(member.token),
  });
  assert.equal(privCopyRes.statusCode, 200, privCopyRes.body);
  const privCopy = JSON.parse(privCopyRes.body) as {
    id: string;
    visibility: string;
    teamspaceId: string | null;
  };
  assert.equal(privCopy.visibility, 'private', 'restored copy of private page must remain private');
  assert.equal(privCopy.teamspaceId, null);

  // Even workspace owner must not see the restored private copy.
  const ownerReadPrivCopy = await app.inject({
    method: 'GET',
    url: `/pages/${privCopy.id}`,
    headers: auth(owner.token),
  });
  assert.equal(ownerReadPrivCopy.statusCode, 404, 'owner must not read restored private copy');

  // Teamspace page created by member.
  const tsRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsId}/teamspaces`,
    headers: auth(owner.token),
    payload: { name: 'CopySpace', defaultRole: 'editor' },
  });
  assert.equal(tsRes.statusCode, 200, tsRes.body);
  const tsId = (JSON.parse(tsRes.body) as { id: string }).id;

  const addMem = await app.inject({
    method: 'POST',
    url: `/teamspaces/${tsId}/members`,
    headers: auth(owner.token),
    payload: { userId: member.userId, role: 'editor' },
  });
  assert.equal(addMem.statusCode, 200, addMem.body);

  const tsPageRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsId}/pages`,
    headers: auth(member.token),
    payload: { title: 'Teamspace Source', visibility: 'teamspace', teamspaceId: tsId },
  });
  assert.equal(tsPageRes.statusCode, 200, tsPageRes.body);
  const tsPageId = (JSON.parse(tsPageRes.body) as { id: string }).id;

  const tsBlk = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(member.token),
    payload: {
      pageId: tsPageId,
      type: 'doc',
      content: JSON.stringify({
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Teamspace v1' }] }],
      }),
    },
  });
  assert.equal(tsBlk.statusCode, 200, tsBlk.body);

  const tsVersRes = await app.inject({
    method: 'GET',
    url: `/pages/${tsPageId}/versions`,
    headers: auth(member.token),
  });
  assert.equal(tsVersRes.statusCode, 200, tsVersRes.body);
  const tsVersionId = (JSON.parse(tsVersRes.body) as { items: Array<{ id: string }> }).items[0].id;

  const tsCopyRes = await app.inject({
    method: 'POST',
    url: `/pages/${tsPageId}/versions/${tsVersionId}/restore-as-copy`,
    headers: auth(member.token),
  });
  assert.equal(tsCopyRes.statusCode, 200, tsCopyRes.body);
  const tsCopy = JSON.parse(tsCopyRes.body) as {
    id: string;
    visibility: string;
    teamspaceId: string | null;
  };
  assert.equal(tsCopy.visibility, 'teamspace', 'restored copy of teamspace page must remain in teamspace');
  assert.equal(tsCopy.teamspaceId, tsId);

  const outsiderReadTsCopy = await app.inject({
    method: 'GET',
    url: `/pages/${tsCopy.id}`,
    headers: auth(outsider.token),
  });
  assert.equal(outsiderReadTsCopy.statusCode, 404, 'non-teamspace member must not read restored teamspace copy');
});

// ---------------------------------------------------------------------------
// 4. movePageSpace moves database row pages (and their sub-pages) with host page
// ---------------------------------------------------------------------------
test('4. movePageSpace moves database row pages with their host database page so moving to private hides rows from other members', async () => {
  const owner = await registerActor(app, 'mps-owner');
  const member = await registerActor(app, 'mps-member');
  const wsId = owner.workspaceId;

  await inviteAndAccept(app, owner, wsId, member, 'editor');

  // Owner creates a workspace-visible database and a text property + two rows.
  const dbRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsId}/databases`,
    headers: auth(owner.token),
    payload: { name: 'Confidential Tracker' },
  });
  assert.equal(dbRes.statusCode, 200, dbRes.body);
  const db = JSON.parse(dbRes.body) as { id: string; pageId: string };

  const propRes = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/properties`,
    headers: auth(owner.token),
    payload: { name: 'Notes', type: 'text' },
  });
  assert.equal(propRes.statusCode, 200, propRes.body);
  const notesPropId = (JSON.parse(propRes.body) as { id: string }).id;

  const row1Res = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/rows`,
    headers: auth(owner.token),
    payload: { title: 'Row Alpha', values: { [notesPropId]: 'Secret note 1' } },
  });
  assert.equal(row1Res.statusCode, 200, row1Res.body);
  const row1 = JSON.parse(row1Res.body) as { id: string };

  const row2Res = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/rows`,
    headers: auth(owner.token),
    payload: { title: 'Row Beta', values: { [notesPropId]: 'Secret note 2' } },
  });
  assert.equal(row2Res.statusCode, 200, row2Res.body);
  const row2 = JSON.parse(row2Res.body) as { id: string };

  // Also create a child page nested under row1 to verify recursive traversal from row pages.
  const subPageRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(owner.token),
    payload: { workspaceId: wsId, parentId: row1.id, title: 'Nested under row' },
  });
  assert.equal(subPageRes.statusCode, 200, subPageRes.body);
  const subPageId = (JSON.parse(subPageRes.body) as { id: string }).id;

  // Before move: member can read database and row pages.
  const preRows = await app.inject({
    method: 'GET',
    url: `/databases/${db.id}/rows`,
    headers: auth(member.token),
  });
  assert.equal(preRows.statusCode, 200, preRows.body);
  assert.equal((JSON.parse(preRows.body) as { items: unknown[] }).items.length, 2);

  // Move the database host page to private.
  const moveRes = await app.inject({
    method: 'PATCH',
    url: `/pages/${db.pageId}/move-space`,
    headers: auth(owner.token),
    payload: { visibility: 'private' },
  });
  assert.equal(moveRes.statusCode, 200, moveRes.body);
  const moved = JSON.parse(moveRes.body) as { ok: boolean; moved: number; movedIds: string[] };
  assert.equal(moved.ok, true);
  assert.ok(moved.movedIds.includes(db.pageId), 'host page included in movedIds');
  assert.ok(moved.movedIds.includes(row1.id), 'row1 included in movedIds');
  assert.ok(moved.movedIds.includes(row2.id), 'row2 included in movedIds');
  assert.ok(moved.movedIds.includes(subPageId), 'child page of row1 included in movedIds');

  // After move: member cannot read database, rows, row pages, sub-page, or raw DB rows/values.
  assert.equal(
    (await app.inject({ method: 'GET', url: `/databases/${db.id}`, headers: auth(member.token) })).statusCode,
    404,
  );
  assert.equal(
    (await app.inject({ method: 'GET', url: `/databases/${db.id}/rows`, headers: auth(member.token) })).statusCode,
    404,
  );
  assert.equal(
    (await app.inject({ method: 'GET', url: `/pages/${row1.id}`, headers: auth(member.token) })).statusCode,
    404,
  );
  assert.equal(
    (await app.inject({ method: 'GET', url: `/pages/${row2.id}`, headers: auth(member.token) })).statusCode,
    404,
  );
  assert.equal(
    (await app.inject({ method: 'GET', url: `/pages/${subPageId}`, headers: auth(member.token) })).statusCode,
    404,
  );

  const memberSqlPages = await withIdentity(member.userId, (tx) =>
    tx.page.findMany({ where: { id: { in: [db.pageId, row1.id, row2.id, subPageId] } } }),
  );
  assert.equal(memberSqlPages.length, 0, 'member must see 0 pages via RLS after host database moves to private');

  const memberSqlValues = await withIdentity(member.userId, (tx) =>
    tx.databaseRowValue.findMany({ where: { pageId: { in: [row1.id, row2.id] } } }),
  );
  assert.equal(memberSqlValues.length, 0, 'member must see 0 database_row_values via RLS');

  // Owner can still read the moved database and its rows.
  const ownerRows = await app.inject({
    method: 'GET',
    url: `/databases/${db.id}/rows`,
    headers: auth(owner.token),
  });
  assert.equal(ownerRows.statusCode, 200, ownerRows.body);
  assert.equal((JSON.parse(ownerRows.body) as { items: unknown[] }).items.length, 2);
});

// ---------------------------------------------------------------------------
// 5. prune_idempotency_keys() scoped to caller; privileged sweep variant restricted
// ---------------------------------------------------------------------------
test('5. prune_idempotency_keys() only deletes caller keys and prune_all_idempotency_keys() is privileged-only', async () => {
  const userA = await registerActor(app, 'idem-a');
  const userB = await registerActor(app, 'idem-b');

  const keyAExpired = `k-a-exp-${crypto.randomUUID()}`;
  const keyBExpired = `k-b-exp-${crypto.randomUUID()}`;
  const keyBActive = `k-b-act-${crypto.randomUUID()}`;

  await superC.query(
    `INSERT INTO public.idempotency_keys (key, user_id, route, response, created_at)
     VALUES
       ($1, $2, 'POST /test', '{}'::jsonb, (now() AT TIME ZONE 'UTC') - interval '20 minutes'),
       ($3, $4, 'POST /test', '{}'::jsonb, (now() AT TIME ZONE 'UTC') - interval '20 minutes'),
       ($5, $4, 'POST /test', '{}'::jsonb, (now() AT TIME ZONE 'UTC'))`,
    [keyAExpired, userA.userId, keyBExpired, userB.userId, keyBActive],
  );

  // User A calls prune_idempotency_keys(interval '0 seconds') trying to wipe other users' keys too.
  const pruned = await withIdentity(userA.userId, (tx) =>
    tx.$queryRawUnsafe<Array<{ n: number }>>(
      `SELECT public.prune_idempotency_keys(interval '0 seconds') AS n`,
    ),
  );
  assert.ok((pruned[0]?.n ?? 0) >= 1, 'user A pruned its own key');

  const afterA = await superC.query<{ key: string }>(
    `SELECT key FROM public.idempotency_keys WHERE key = ANY($1::text[])`,
    [[keyAExpired, keyBExpired, keyBActive]],
  );
  const remainingAfterA = new Set(afterA.rows.map((r) => r.key));
  assert.equal(remainingAfterA.has(keyAExpired), false, 'user A expired key must be deleted');
  assert.equal(remainingAfterA.has(keyBExpired), true, 'user B expired key must NOT be deleted by user A');
  assert.equal(remainingAfterA.has(keyBActive), true, 'user B active key must NOT be deleted by user A');

  // App role and auth role cannot call privileged prune_all_idempotency_keys().
  await assert.rejects(
    () => appC.query(`SELECT public.prune_all_idempotency_keys()`),
    (err: unknown) => (err as { code?: string })?.code === '42501',
    'app role must not execute prune_all_idempotency_keys',
  );
  await assert.rejects(
    () => authC.query(`SELECT public.prune_all_idempotency_keys()`),
    (err: unknown) => (err as { code?: string })?.code === '42501',
    'auth role must not execute prune_all_idempotency_keys',
  );

  // Superuser sweep deletes user B's expired key while keeping the active key.
  await superC.query(`SELECT public.prune_all_idempotency_keys(interval '10 minutes')`);
  const afterSweep = await superC.query<{ key: string }>(
    `SELECT key FROM public.idempotency_keys WHERE key = ANY($1::text[])`,
    [[keyBExpired, keyBActive]],
  );
  const remainingAfterSweep = new Set(afterSweep.rows.map((r) => r.key));
  assert.equal(remainingAfterSweep.has(keyBExpired), false, 'sweep must delete expired key');
  assert.equal(remainingAfterSweep.has(keyBActive), true, 'sweep must keep active key');
});

// ---------------------------------------------------------------------------
// 6. v1 audit rows use tunnel-aware client IP; members.ts passes { ip, requestId }
// ---------------------------------------------------------------------------
test('6. v1 audit rows record validated CF-Connecting-IP from loopback (ignoring spoofs) and PATCH /workspaces/:id/members/:userId logs ip and requestId', async () => {
  const owner = await registerActor(app, 'ip-owner');
  const member = await registerActor(app, 'ip-member');
  const wsId = owner.workspaceId;

  await inviteAndAccept(app, owner, wsId, member, 'viewer');

  // Mint PAT with pages:write + blocks:write.
  const tokRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsId}/tokens`,
    headers: auth(owner.token),
    payload: { name: 'IP audit test', scopes: ['pages:write', 'blocks:write', 'pages:read', 'blocks:read'] },
  });
  assert.equal(tokRes.statusCode, 201, tokRes.body);
  const { token: pat } = JSON.parse(tokRes.body) as { token: string };

  const reqCreate = `rtw2-v1-create-${crypto.randomUUID().slice(0, 8)}`;
  const reqPatch = `rtw2-v1-patch-${crypto.randomUUID().slice(0, 8)}`;
  const reqContent = `rtw2-v1-content-${crypto.randomUUID().slice(0, 8)}`;
  const reqSpoof = `rtw2-v1-spoof-${crypto.randomUUID().slice(0, 8)}`;
  const reqMemberRole = `rtw2-mem-role-${crypto.randomUUID().slice(0, 8)}`;

  // 1) POST /v1/pages via loopback with CF-Connecting-IP.
  const createRes = await app.inject({
    method: 'POST',
    url: '/v1/pages',
    remoteAddress: '127.0.0.1',
    headers: {
      ...auth(pat),
      'cf-connecting-ip': '203.0.113.88',
      'x-request-id': reqCreate,
    },
    payload: { title: 'V1 IP Page' },
  });
  assert.equal(createRes.statusCode, 201, createRes.body);
  const pageId = (JSON.parse(createRes.body) as { page: { id: string } }).page.id;

  // 2) PATCH /v1/pages/:id via loopback with CF-Connecting-IP.
  const patchRes = await app.inject({
    method: 'PATCH',
    url: `/v1/pages/${pageId}`,
    remoteAddress: '127.0.0.1',
    headers: {
      ...auth(pat),
      'cf-connecting-ip': '203.0.113.89',
      'x-request-id': reqPatch,
    },
    payload: { title: 'V1 IP Page Updated' },
  });
  assert.equal(patchRes.statusCode, 200, patchRes.body);

  // 3) PUT /v1/pages/:id/content via loopback with CF-Connecting-IP.
  const contentRes = await app.inject({
    method: 'PUT',
    url: `/v1/pages/${pageId}/content`,
    remoteAddress: '127.0.0.1',
    headers: {
      ...auth(pat),
      'cf-connecting-ip': '203.0.113.90',
      'x-request-id': reqContent,
    },
    payload: {
      document: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hi' }] }] },
    },
  });
  assert.equal(contentRes.statusCode, 200, contentRes.body);

  // 4) Non-loopback peer spoofing CF-Connecting-IP must record peer IP, not spoofed header.
  const spoofRes = await app.inject({
    method: 'POST',
    url: '/v1/pages',
    remoteAddress: '198.51.100.44',
    headers: {
      ...auth(pat),
      'cf-connecting-ip': '203.0.113.99',
      'x-request-id': reqSpoof,
    },
    payload: { title: 'V1 Spoof Page' },
  });
  assert.equal(spoofRes.statusCode, 201, spoofRes.body);

  // 5) PATCH /workspaces/:id/members/:userId passes { ip, requestId } into member.role.change audit.
  const roleRes = await app.inject({
    method: 'PATCH',
    url: `/workspaces/${wsId}/members/${member.userId}`,
    remoteAddress: '127.0.0.1',
    headers: {
      ...auth(owner.token),
      'cf-connecting-ip': '203.0.113.91',
      'x-request-id': reqMemberRole,
    },
    payload: { role: 'editor' },
  });
  assert.equal(roleRes.statusCode, 200, roleRes.body);

  const auditRows = await superC.query<{ request_id: string; action: string; ip: string | null; actor_kind: string }>(
    `SELECT request_id, action, ip, actor_kind
       FROM public.audit_log
      WHERE request_id = ANY($1::text[])`,
    [[reqCreate, reqPatch, reqContent, reqSpoof, reqMemberRole]],
  );
  const byReq = new Map(auditRows.rows.map((r) => [r.request_id, r]));

  assert.equal(byReq.get(reqCreate)?.ip, '203.0.113.88');
  assert.equal(byReq.get(reqPatch)?.ip, '203.0.113.89');
  assert.equal(byReq.get(reqContent)?.ip, '203.0.113.90');
  assert.equal(byReq.get(reqSpoof)?.ip, '198.51.100.44', 'spoofed CF-Connecting-IP from non-loopback must be ignored');

  const roleAudit = byReq.get(reqMemberRole);
  assert.ok(roleAudit, 'member.role.change audit row must carry request_id');
  assert.equal(roleAudit.action, 'member.role.change');
  assert.equal(roleAudit.ip, '203.0.113.91', 'member.role.change audit row must carry validated client IP');
});

// ---------------------------------------------------------------------------
// 7. comments/notifications raw INSERT writes UTC timestamps
// ---------------------------------------------------------------------------
test('7. comment mention and reply notifications store UTC created_at timestamps matching (now() AT TIME ZONE UTC)', async () => {
  const owner = await registerActor(app, 'tz-owner');
  const member = await registerActor(app, 'tz-member');
  const wsId = owner.workspaceId;

  await inviteAndAccept(app, owner, wsId, member, 'commenter');

  const pgRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(owner.token),
    payload: { workspaceId: wsId, title: 'UTC Comment Page' },
  });
  assert.equal(pgRes.statusCode, 200, pgRes.body);
  const pageId = (JSON.parse(pgRes.body) as { id: string }).id;

  // Owner mentions member (mention notification).
  const c1Res = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/comments`,
    headers: auth(owner.token),
    payload: { body: 'Ping @member', mentions: [member.userId] },
  });
  assert.equal(c1Res.statusCode, 200, c1Res.body);
  const c1 = JSON.parse(c1Res.body) as { id: string };

  // Member replies to owner's thread (reply notification).
  const c2Res = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/comments`,
    headers: auth(member.token),
    payload: { body: 'Reply back', parentId: c1.id },
  });
  assert.equal(c2Res.statusCode, 200, c2Res.body);
  const c2 = JSON.parse(c2Res.body) as { id: string };

  const notifRows = await superC.query<{
    kind: string;
    skew_sec: number;
  }>(
    `SELECT kind,
            ABS(EXTRACT(EPOCH FROM ((now() AT TIME ZONE 'UTC') - created_at)))::float8 AS skew_sec
       FROM public.notifications
      WHERE comment_id = ANY($1::text[])`,
    [[c1.id, c2.id]],
  );
  assert.equal(notifRows.rows.length, 2, 'expected both mention and reply notifications');
  for (const row of notifRows.rows) {
    assert.ok(
      row.skew_sec < 30,
      `notification (${row.kind}) created_at must be UTC (skew_sec=${row.skew_sec})`,
    );
  }
});

// ---------------------------------------------------------------------------
// 8. sync_page_search_text trigger early-return on no-op UPDATE
// ---------------------------------------------------------------------------
test('8. sync_page_search_text skips recomputing pages.search_text on UPDATE when tracked columns are unchanged', async () => {
  const owner = await registerActor(app, 'trig-owner');

  const pgRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(owner.token),
    payload: { workspaceId: owner.workspaceId, title: 'Trigger Test' },
  });
  assert.equal(pgRes.statusCode, 200, pgRes.body);
  const pageId = (JSON.parse(pgRes.body) as { id: string }).id;

  const blkRes = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(owner.token),
    payload: {
      pageId,
      type: 'doc',
      content: JSON.stringify({
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'RedteamTriggerAlpha' }] }],
      }),
    },
  });
  assert.equal(blkRes.statusCode, 200, blkRes.body);
  const blockId = (JSON.parse(blkRes.body) as { id: string }).id;

  const initial = await superC.query<{ search_text: string }>(
    `SELECT search_text FROM public.pages WHERE id = $1`,
    [pageId],
  );
  assert.equal(initial.rows[0]?.search_text, 'RedteamTriggerAlpha');

  // Plant a sentinel in pages.search_text, then fire the UPDATE trigger with unchanged column values.
  await superC.query(`UPDATE public.pages SET search_text = 'SENTINEL_NOOP_GUARD' WHERE id = $1`, [pageId]);
  await superC.query(
    `UPDATE public.blocks
        SET content = content,
            type = type,
            deleted_at = deleted_at,
            position = position,
            page_id = page_id,
            version = version + 1
      WHERE id = $1`,
    [blockId],
  );

  const afterNoop = await superC.query<{ search_text: string }>(
    `SELECT search_text FROM public.pages WHERE id = $1`,
    [pageId],
  );
  assert.equal(
    afterNoop.rows[0]?.search_text,
    'SENTINEL_NOOP_GUARD',
    'no-op UPDATE must early-return without rewriting pages.search_text',
  );

  // Real content change must still recompute pages.search_text.
  const nextDoc = JSON.stringify({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: 'RedteamTriggerBeta' }] }],
  });
  await superC.query(`UPDATE public.blocks SET content = $1 WHERE id = $2`, [nextDoc, blockId]);

  const afterReal = await superC.query<{ search_text: string }>(
    `SELECT search_text FROM public.pages WHERE id = $1`,
    [pageId],
  );
  assert.equal(afterReal.rows[0]?.search_text, 'RedteamTriggerBeta');
});

// ---------------------------------------------------------------------------
// 9. share_upsert_block: block type allowlist and forced '{}' props
// ---------------------------------------------------------------------------
test('9. anonymous share-edit visitor cannot create database_view or image blocks and cannot persist arbitrary props', async () => {
  const owner = await registerActor(app, 'share-owner');

  const pgRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(owner.token),
    payload: { workspaceId: owner.workspaceId, title: 'Shared Guard Page' },
  });
  assert.equal(pgRes.statusCode, 200, pgRes.body);
  const pageId = (JSON.parse(pgRes.body) as { id: string }).id;

  const shareRes = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/share`,
    headers: auth(owner.token),
    payload: { permission: 'edit' },
  });
  assert.equal(shareRes.statusCode, 200, shareRes.body);
  const { token: shareToken } = JSON.parse(shareRes.body) as { token: string };

  // Direct SQL checks: disallowed block types raise SQLSTATE 22023.
  const badDbBlockId = crypto.randomUUID();
  await assert.rejects(
    () =>
      appC.query(
        `SELECT * FROM public.share_upsert_block($1, $2, NULL, 'W', 'database_view', NULL, $3::jsonb)`,
        [shareToken, badDbBlockId, JSON.stringify({ databaseId: 'forged-db' })],
      ),
    (err: unknown) => (err as { code?: string })?.code === '22023',
    'share_upsert_block must reject database_view with SQLSTATE 22023',
  );

  const badImgBlockId = crypto.randomUUID();
  await assert.rejects(
    () =>
      appC.query(
        `SELECT * FROM public.share_upsert_block($1, $2, NULL, 'X', 'image', NULL, $3::jsonb)`,
        [shareToken, badImgBlockId, JSON.stringify({ src: 'https://evil.example/x.png' })],
      ),
    (err: unknown) => (err as { code?: string })?.code === '22023',
    'share_upsert_block must reject image block type with SQLSTATE 22023',
  );

  // HTTP checks: anonymous visitor cannot create database_view or image blocks.
  const httpDbRes = await app.inject({
    method: 'POST',
    url: `/share/${shareToken}/blocks`,
    payload: {
      blockId: crypto.randomUUID(),
      position: 'W',
      type: 'database_view',
      content: null,
      props: { databaseId: 'forged-db', viewId: 'forged-view' },
    },
  });
  assert.ok(httpDbRes.statusCode >= 400, `database_view must be rejected, got ${httpDbRes.statusCode}`);

  const httpImgRes = await app.inject({
    method: 'POST',
    url: `/share/${shareToken}/blocks`,
    payload: {
      blockId: crypto.randomUUID(),
      position: 'X',
      type: 'image',
      content: null,
      props: { src: 'https://evil.example/x.png' },
    },
  });
  assert.ok(httpImgRes.statusCode >= 400, `image block must be rejected, got ${httpImgRes.statusCode}`);

  // Allowed block types (text, heading_1) succeed on a block of the page, but supplied props are forced to {}.
  const madeRes = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(owner.token),
    payload: { pageId, type: 'text', content: 'By the owner', props: { color: 'red' } },
  });
  assert.equal(madeRes.statusCode, 200, madeRes.body);
  const okBlockId = (JSON.parse(madeRes.body) as { id: string }).id;
  const httpOkRes = await app.inject({
    method: 'POST',
    url: `/share/${shareToken}/blocks`,
    payload: {
      blockId: okBlockId,
      position: 'Y',
      type: 'text',
      content: 'Allowed text',
      props: { injected: true, evil: 'payload' },
    },
  });
  assert.equal(httpOkRes.statusCode, 200, httpOkRes.body);
  const okBlock = JSON.parse(httpOkRes.body) as { id: string; type: string; props: Record<string, unknown> };
  assert.deepEqual(okBlock.props, {}, 'share_upsert_block must force props to {}');

  // Updating an existing block via share_upsert_block also forces props to {}.
  const httpUpdRes = await app.inject({
    method: 'POST',
    url: `/share/${shareToken}/blocks`,
    payload: {
      blockId: okBlock.id,
      position: 'Y',
      type: 'heading_1',
      content: 'Allowed heading',
      props: { injectedOnUpdate: 1 },
    },
  });
  assert.equal(httpUpdRes.statusCode, 200, httpUpdRes.body);
  const updBlock = JSON.parse(httpUpdRes.body) as { props: Record<string, unknown> };
  assert.deepEqual(updBlock.props, {}, 'share_upsert_block update must force props to {}');

  // Verify no disallowed blocks exist on the page.
  const pubPage = await app.inject({ method: 'GET', url: `/share/${shareToken}` });
  assert.equal(pubPage.statusCode, 200, pubPage.body);
  const pubBlocks = (JSON.parse(pubPage.body) as { blocks: Array<{ type: string }> }).blocks;
  assert.equal(
    pubBlocks.some((b) => b.type === 'database_view' || b.type === 'image'),
    false,
    'disallowed block types must not persist on shared page',
  );
});
