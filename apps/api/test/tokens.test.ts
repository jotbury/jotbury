// Jotbury — Stream S14 API token management, RLS, and SECURITY DEFINER tests.

import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import { checkBadTokenRateLimit, recordBadTokenAttempt, resetBadTokenLimiter, touchApiToken } from '../src/tokens/auth.ts';
import { MAX_ACTIVE_TOKENS_PER_USER, TOKEN_PREFIX } from '../src/tokens/service.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

type App = ReturnType<typeof buildApp>;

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

let superC: pg.Client;
let app: App;

interface Actor {
  userId: string;
  email: string;
  jwt: string;
  workspaceId: string;
}

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function registerActor(label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `tok-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `Tok ${label}` },
  });
  assert.equal(reg.statusCode, 200, `register ${label}: ${reg.body}`);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const wsRes = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) });
  assert.equal(wsRes.statusCode, 200);
  const workspaces = JSON.parse(wsRes.body) as Array<{ id: string }>;
  return {
    userId: body.user.id,
    email,
    jwt: body.accessToken,
    workspaceId: workspaces[0].id,
  };
}

async function inviteAndAccept(
  inviter: Actor,
  workspaceId: string,
  invitee: Actor,
  role: 'owner' | 'admin' | 'editor' | 'commenter' | 'viewer',
): Promise<void> {
  const inv = await app.inject({
    method: 'POST',
    url: '/invites',
    headers: auth(inviter.jwt),
    payload: { workspaceId, email: invitee.email, role },
  });
  assert.equal(inv.statusCode, 200, `invite ${role}: ${inv.body}`);
  const token = await mailedInviteToken(inv);
  const acc = await app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: auth(invitee.jwt),
    payload: { token },
  });
  assert.equal(acc.statusCode, 200, `accept ${role}: ${acc.body}`);
}

before(async () => {
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
});

after(async () => {
  resetBadTokenLimiter();
  await app?.close();
  await superC?.end();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

test('create returns secret once, list never exposes hash or secret, and audit logs omit secret', async () => {
  const owner = await registerActor('create-list');
  const createRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/tokens`,
    headers: auth(owner.jwt),
    payload: {
      name: 'CI sync',
      scopes: ['workspace:read', 'pages:read', 'pages:write'],
      expiresInDays: 30,
    },
  });
  assert.equal(createRes.statusCode, 201, createRes.body);
  const created = JSON.parse(createRes.body) as {
    id: string;
    token: string;
    prefix: string;
    name: string;
    scopes: string[];
    tokenHash?: string;
    token_hash?: string;
    expiresAt: string | null;
  };
  assert.ok(created.token.startsWith(TOKEN_PREFIX), 'secret starts with jotbury_pat_');
  assert.equal(created.prefix, created.token.slice(TOKEN_PREFIX.length, TOKEN_PREFIX.length + 8));
  assert.equal(created.tokenHash, undefined);
  assert.equal(created.token_hash, undefined);
  assert.ok(created.expiresAt);

  // List never returns secret or hash.
  const listRes = await app.inject({
    method: 'GET',
    url: `/workspaces/${owner.workspaceId}/tokens`,
    headers: auth(owner.jwt),
  });
  assert.equal(listRes.statusCode, 200, listRes.body);
  assert.equal(listRes.body.includes(created.token), false, 'list response must never contain plaintext secret');
  const listed = JSON.parse(listRes.body) as {
    items: Array<Record<string, unknown>>;
    isAdmin: boolean;
  };
  assert.equal(listed.isAdmin, true);
  assert.equal(listed.items.length, 1);
  assert.equal(listed.items[0].id, created.id);
  assert.equal(listed.items[0].prefix, created.prefix);
  assert.equal('token' in listed.items[0], false);
  assert.equal('tokenHash' in listed.items[0], false);
  assert.equal('token_hash' in listed.items[0], false);

  // Audit log recorded token.create with name and scopes, never secret.
  const auditRows = await superC.query<{ action: string; meta: Record<string, unknown> }>(
    `SELECT action, meta FROM audit_log WHERE target_id = $1 AND action = 'token.create'`,
    [created.id],
  );
  assert.equal(auditRows.rows.length, 1);
  assert.equal(auditRows.rows[0].meta.name, 'CI sync');
  assert.deepEqual(auditRows.rows[0].meta.scopes, ['workspace:read', 'pages:read', 'pages:write']);
  assert.equal(JSON.stringify(auditRows.rows[0]).includes(created.token), false);

  // Revoke is idempotent and writes exactly one token.revoke audit row.
  const rev1 = await app.inject({
    method: 'DELETE',
    url: `/tokens/${created.id}`,
    headers: auth(owner.jwt),
  });
  assert.equal(rev1.statusCode, 200, rev1.body);
  const rev2 = await app.inject({
    method: 'DELETE',
    url: `/tokens/${created.id}`,
    headers: auth(owner.jwt),
  });
  assert.equal(rev2.statusCode, 200, rev2.body);

  const revokeAudits = await superC.query(
    `SELECT id FROM audit_log WHERE target_id = $1 AND action = 'token.revoke'`,
    [created.id],
  );
  assert.equal(revokeAudits.rows.length, 1);
});

test('only owners and admins can mint, list or use tokens; viewer, commenter and editor are refused', async () => {
  const owner = await registerActor('role-owner');
  const admin = await registerActor('role-admin');
  await inviteAndAccept(owner, owner.workspaceId, admin, 'admin');

  for (const role of ['viewer', 'commenter', 'editor'] as const) {
    const member = await registerActor(`role-${role}`);
    await inviteAndAccept(owner, owner.workspaceId, member, role);
    const mint = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/tokens`,
      headers: auth(member.jwt),
      payload: { name: `${role} token`, scopes: ['pages:read'] },
    });
    assert.equal(mint.statusCode, 403, `${role} mint: ${mint.body}`);
    const list = await app.inject({
      method: 'GET',
      url: `/workspaces/${owner.workspaceId}/tokens`,
      headers: auth(member.jwt),
    });
    assert.equal(list.statusCode, 403, `${role} list: ${list.body}`);
  }

  const adminMint = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/tokens`,
    headers: auth(admin.jwt),
    payload: { name: 'Admin read token', scopes: ['pages:read', 'workspace:read'] },
  });
  assert.equal(adminMint.statusCode, 201, adminMint.body);
  const { token } = JSON.parse(adminMint.body) as { token: string };

  // A token dies the moment its holder stops being an admin.
  const demote = await app.inject({
    method: 'PUT',
    url: `/workspaces/${owner.workspaceId}/members/${admin.userId}/role`,
    headers: auth(owner.jwt),
    payload: { role: 'editor' },
  });
  assert.equal(demote.statusCode, 200, demote.body);
  const dead = await app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${token}` } });
  assert.equal(dead.statusCode, 401, dead.body);
});

test('API tokens cannot call management routes or legacy non-v1 routes', async () => {
  const owner = await registerActor('no-mgmt');
  const createRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/tokens`,
    headers: auth(owner.jwt),
    payload: {
      name: 'All scopes',
      scopes: ['workspace:read', 'pages:read', 'pages:write', 'blocks:read', 'blocks:write', 'search:read'],
    },
  });
  assert.equal(createRes.statusCode, 201);
  const { id, token } = JSON.parse(createRes.body) as { id: string; token: string };

  for (const req of [
    { method: 'GET' as const, url: `/workspaces/${owner.workspaceId}/tokens` },
    { method: 'POST' as const, url: `/workspaces/${owner.workspaceId}/tokens`, payload: { name: 'x', scopes: ['pages:read'] } },
    { method: 'DELETE' as const, url: `/tokens/${id}` },
    { method: 'GET' as const, url: '/workspaces' },
    { method: 'POST' as const, url: '/pages', payload: { workspaceId: owner.workspaceId, title: 'Bypass' } },
  ]) {
    const res = await app.inject({ ...req, headers: auth(token) });
    assert.equal(res.statusCode, 403, `${req.method} ${req.url} must reject API token with 403, got ${res.statusCode}`);
  }
});

test('enforces max 20 active tokens per user per workspace and frees slot on revoke', async () => {
  const owner = await registerActor('max-cap');
  const ids: string[] = [];

  for (let i = 0; i < MAX_ACTIVE_TOKENS_PER_USER; i++) {
    const res = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/tokens`,
      headers: auth(owner.jwt),
      payload: { name: `Token ${i + 1}`, scopes: ['workspace:read'] },
    });
    assert.equal(res.statusCode, 201, `token ${i + 1}: ${res.body}`);
    ids.push((JSON.parse(res.body) as { id: string }).id);
  }

  const over = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/tokens`,
    headers: auth(owner.jwt),
    payload: { name: 'Token 21', scopes: ['workspace:read'] },
  });
  assert.equal(over.statusCode, 400, over.body);

  // Revoke one and verify a new one can now be minted.
  const rev = await app.inject({
    method: 'DELETE',
    url: `/tokens/${ids[0]}`,
    headers: auth(owner.jwt),
  });
  assert.equal(rev.statusCode, 200);

  const afterRevoke = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/tokens`,
    headers: auth(owner.jwt),
    payload: { name: 'Token 21 after revoke', scopes: ['workspace:read'] },
  });
  assert.equal(afterRevoke.statusCode, 201, afterRevoke.body);
});

test('raw RLS isolates api_tokens between members, allows admins to view all, and blocks hard DELETE', async () => {
  const owner = await registerActor('rls-owner');
  const editorA = await registerActor('rls-admin-a'); // admin: the only kind of member that holds tokens
  const editorB = await registerActor('rls-editor-b');
  const outsider = await registerActor('rls-outsider');

  await inviteAndAccept(owner, owner.workspaceId, editorA, 'admin');
  await inviteAndAccept(owner, owner.workspaceId, editorB, 'editor');

  const tokA = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/tokens`,
    headers: auth(editorA.jwt),
    payload: { name: 'Editor A token', scopes: ['pages:read'] },
  });
  assert.equal(tokA.statusCode, 201);
  const { id: tokenAId } = JSON.parse(tokA.body) as { id: string };

  // Editor B in the SAME workspace cannot SELECT Editor A's token via raw RLS.
  const seenByEditorB = await withIdentity(editorB.userId, (tx) =>
    tx.apiToken.findMany({ where: { id: tokenAId }, select: { id: true } }),
  );
  assert.equal(seenByEditorB.length, 0, 'non-admin peer must not SELECT another member token');

  // Outsider cannot SELECT Editor A's token via raw RLS.
  const seenByOutsider = await withIdentity(outsider.userId, (tx) =>
    tx.apiToken.findMany({ where: { id: tokenAId }, select: { id: true } }),
  );
  assert.equal(seenByOutsider.length, 0, 'outsider must not SELECT token');

  // Owner (admin+) CAN SELECT Editor A's token via raw RLS.
  const seenByOwner = await withIdentity(owner.userId, (tx) =>
    tx.apiToken.findMany({ where: { id: tokenAId }, select: { id: true } }),
  );
  assert.equal(seenByOwner.length, 1, 'workspace owner/admin must see workspace tokens');

  // Editor B cannot revoke Editor A's token via HTTP (404 because RLS hides it).
  const revByB = await app.inject({
    method: 'DELETE',
    url: `/tokens/${tokenAId}`,
    headers: auth(editorB.jwt),
  });
  assert.equal(revByB.statusCode, 404);

  // Hard DELETE on api_tokens is revoked for notion_test_user.
  await assert.rejects(
    withIdentity(owner.userId, (tx) => tx.apiToken.delete({ where: { id: tokenAId } })),
    /permission denied/i,
  );
});

test('verify_api_token and touch_api_token are NOT executable by PUBLIC', async () => {
  const res = await superC.query<{ verify_pub: boolean; touch_pub: boolean }>(`
    SELECT
      has_function_privilege('public', 'public.verify_api_token(text)', 'EXECUTE') AS verify_pub,
      has_function_privilege('public', 'public.touch_api_token(text)', 'EXECUTE')  AS touch_pub
  `);
  assert.equal(res.rows[0].verify_pub, false, 'verify_api_token must not be executable by PUBLIC');
  assert.equal(res.rows[0].touch_pub, false, 'touch_api_token must not be executable by PUBLIC');
});

test('touch_api_token writes last_used_at at most once per minute (two calls, one update)', async () => {
  const owner = await registerActor('touch-throttle');
  const createRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/tokens`,
    headers: auth(owner.jwt),
    payload: { name: 'Touch test', scopes: ['workspace:read'] },
  });
  assert.equal(createRes.statusCode, 201);
  const { id } = JSON.parse(createRes.body) as { id: string };

  const first = await touchApiToken(id);
  assert.equal(first, true, 'first touch should update last_used_at');

  const ts1 = (
    await superC.query<{ last_used_at: Date }>(`SELECT last_used_at FROM api_tokens WHERE id = $1`, [id])
  ).rows[0].last_used_at;
  assert.ok(ts1 instanceof Date);

  const second = await touchApiToken(id);
  assert.equal(second, false, 'second immediate touch must be throttled (no write)');

  const ts2 = (
    await superC.query<{ last_used_at: Date }>(`SELECT last_used_at FROM api_tokens WHERE id = $1`, [id])
  ).rows[0].last_used_at;
  assert.equal(ts2.getTime(), ts1.getTime(), 'last_used_at timestamp must not change on throttled call');
});

test('a token works also when the time of its use cannot be written', async () => {
  const owner = await registerActor('touch-fails');
  const createRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/tokens`,
    headers: auth(owner.jwt),
    payload: { name: 'Touch fails', scopes: ['workspace:read'] },
  });
  assert.equal(createRes.statusCode, 201);
  const { id, token } = JSON.parse(createRes.body) as { id: string; token: string };
  const lastUsed = async () =>
    (await superC.query<{ last_used_at: Date | null }>('SELECT last_used_at FROM api_tokens WHERE id = $1', [id])).rows[0].last_used_at;
  await superC.query(`CREATE FUNCTION test_no_touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'made to fail'; END $$`);
  try {
    await superC.query(`CREATE TRIGGER test_no_touch BEFORE UPDATE ON api_tokens FOR EACH ROW WHEN (NEW.id = '${id}') EXECUTE FUNCTION test_no_touch()`);
    await assert.rejects(touchApiToken(id), /made to fail/);
    const me = await app.inject({ method: 'GET', url: '/v1/me', headers: auth(token) });
    assert.equal(me.statusCode, 200, me.body);
    assert.equal(await lastUsed(), null);
  } finally {
    await superC.query('DROP FUNCTION test_no_touch() CASCADE');
  }
  assert.equal((await app.inject({ method: 'GET', url: '/v1/me', headers: auth(token) })).statusCode, 200);
  assert.ok((await lastUsed()) instanceof Date);
});

test('wrong tokens from more than 10,000 addresses: those whose minute is over are forgotten, the others stay blocked', () => {
  resetBadTokenLimiter();
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  try {
    const old = Array.from({ length: 10_000 }, (_, i) => `old-${i}`);
    for (const ip of old) recordBadTokenAttempt(ip);
    mock.timers.tick(30_000);
    for (let i = 0; i < 20; i++) recordBadTokenAttempt('new');
    assert.equal(checkBadTokenRateLimit('new').limited, true);
    mock.timers.tick(30_000); // the minute of the old ones is over, that of the new one is not
    const forget = mock.method(Map.prototype, 'delete');
    recordBadTokenAttempt('another');
    const forgotten = forget.mock.calls.map(({ arguments: [key] }) => key as string);
    forget.mock.restore();
    assert.ok(forgotten.join() === old.join(), `${forgotten.length} forgotten`);
    assert.deepEqual(checkBadTokenRateLimit('new'), { limited: true, retryAfterSec: 30 });
  } finally {
    mock.timers.reset();
    resetBadTokenLimiter();
  }
});
