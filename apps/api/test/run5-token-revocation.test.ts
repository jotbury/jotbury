// Pen-test run-5: a forced password change or a reset ends every API and connection token the account created, including
// tokens in a workspace the account has since left (the old revocation ran under the user's RLS identity, which hides
// those rows, so they worked again once the account was re-added). Also: revoke_user_api_tokens refuses to run
// without the account's credential lock and is not executable by the request-handler role.
// WH-13 decision (2026-12-18): a voluntary change keeps API tokens; only the forced first-login change revokes them.

import { test, before, after } from 'node:test';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { resetPassword } from '../src/auth/service.ts';
import { lockCredentials } from '../src/auth/credential-lock.ts';
import { hashPasswordResetToken } from '../src/auth/tokens.ts';

type App = ReturnType<typeof buildApp>;

function pgConfig(url: string): pg.ConnectionConfig {
  const u = new URL(url);
  const cfg: pg.ConnectionConfig = { user: u.username, database: u.pathname.replace(/^\//, ''), host: u.hostname };
  if (u.port) cfg.port = Number(u.port);
  if (u.password) cfg.password = u.password;
  return cfg;
}
const SUPER_CFG: pg.ConnectionConfig = process.env.DATABASE_URL
  ? pgConfig(process.env.DATABASE_URL)
  : { host: '/tmp', user: 'postgres', database: 'notion_test' };

let superC: pg.Client;
let app: App;
let savedSecretKey: string | undefined;

before(async () => {
  // Connections need a signing-secret key; a fixed test-only value.
  savedSecretKey = process.env.WEBHOOK_SECRET_KEY;
  process.env.WEBHOOK_SECRET_KEY = randomBytes(32).toString('base64');
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
  await app.ready();
});

after(async () => {
  await app?.close();
  await superC?.end();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
  if (savedSecretKey === undefined) delete process.env.WEBHOOK_SECRET_KEY;
  else process.env.WEBHOOK_SECRET_KEY = savedSecretKey;
});

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

async function register(label: string) {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email: `run5-${label}-${uniq}@example.com`, password: 'password123', name: `Run5 ${label}` },
  });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const ws = JSON.parse((await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) })).body) as Array<{ id: string }>;
  return { jwt: body.accessToken, userId: body.user.id, workspaceId: ws[0].id };
}

async function addMember(workspaceId: string, userId: string): Promise<void> {
  await superC.query(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'admin')`, [workspaceId, userId]);
}

/** U mints an API token and a connection token in owner O's workspace W, then leaves W. Both work before leaving. */
async function tokensInLeftWorkspace(label: string) {
  const owner = await register(`${label}-o`);
  const user = await register(`${label}-u`);
  const w = owner.workspaceId;
  await addMember(w, user.userId);

  const tok = await app.inject({
    method: 'POST',
    url: `/workspaces/${w}/tokens`,
    headers: auth(user.jwt),
    payload: { name: 'Run5 token', scopes: ['workspace:read'] },
  });
  assert.equal(tok.statusCode, 201, tok.body);
  const apiToken = (JSON.parse(tok.body) as { token: string }).token;
  const conn = await app.inject({
    method: 'POST',
    url: `/workspaces/${w}/connections`,
    headers: auth(user.jwt),
    payload: { name: 'Run5 conn', kind: 'custom', level: 'read' },
  });
  assert.equal(conn.statusCode, 201, conn.body);
  const connToken = (JSON.parse(conn.body) as { token: string }).token;
  assert.equal((await app.inject({ method: 'GET', url: '/v1/me', headers: auth(apiToken) })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: '/v1/pages', headers: auth(connToken) })).statusCode, 200);

  const left = await app.inject({ method: 'POST', url: `/workspaces/${w}/leave`, headers: auth(user.jwt) });
  assert.ok(left.statusCode === 200 || left.statusCode === 204, left.body);
  return { owner, user, w, apiToken, connToken };
}

async function assertRevokedAfterReAdd(s: Awaited<ReturnType<typeof tokensInLeftWorkspace>>) {
  await addMember(s.w, s.user.userId);
  assert.equal((await app.inject({ method: 'GET', url: '/v1/me', headers: auth(s.apiToken) })).statusCode, 401, 'API token');
  assert.equal((await app.inject({ method: 'GET', url: '/v1/pages', headers: auth(s.connToken) })).statusCode, 401, 'connection token');
  const { rows } = await superC.query(
    `SELECT count(*)::int AS n FROM api_tokens WHERE created_by = $1 AND revoked_at IS NULL`,
    [s.user.userId],
  );
  assert.equal(rows[0].n, 0);
}

async function changePasswordVia(jwt: string): Promise<void> {
  const changed = await app.inject({
    method: 'POST',
    url: '/auth/change-password',
    headers: auth(jwt),
    payload: { currentPassword: 'password123', newPassword: 'a-new-password-456' },
  });
  assert.equal(changed.statusCode, 200, changed.body);
}

test('run-5: a forced password change ends API and connection tokens in a workspace the account has left', async () => {
  const s = await tokensInLeftWorkspace('change');
  await superC.query(`UPDATE users SET must_change_password = true WHERE id = $1`, [s.user.userId]);
  await changePasswordVia(s.user.jwt);
  await assertRevokedAfterReAdd(s);
});

test('run-5: a voluntary password change keeps API and connection tokens (WH-13 decision)', async () => {
  const s = await tokensInLeftWorkspace('voluntary');
  await changePasswordVia(s.user.jwt);
  await addMember(s.w, s.user.userId);
  assert.equal((await app.inject({ method: 'GET', url: '/v1/me', headers: auth(s.apiToken) })).statusCode, 200, 'API token');
  assert.equal((await app.inject({ method: 'GET', url: '/v1/pages', headers: auth(s.connToken) })).statusCode, 200, 'connection token');
});

test('run-5: resetting the password ends API and connection tokens in a workspace the account has left', async () => {
  const s = await tokensInLeftWorkspace('reset');
  const raw = randomBytes(32).toString('base64url');
  await appAuthPrisma.passwordResetToken.create({
    data: { userId: s.user.userId, tokenHash: hashPasswordResetToken(raw), expiresAt: new Date(Date.now() + 10 * 60_000) },
  });
  await resetPassword(raw, 'a-reset-password-789');
  await assertRevokedAfterReAdd(s);
});

test('run-5: revoke_user_api_tokens refuses without the credential lock and is not granted to the app role', async () => {
  const u = await register('guard');
  // Without the lock: refused, nothing revoked.
  await assert.rejects(
    appAuthPrisma.$transaction((tx) => tx.$queryRawUnsafe(`SELECT public.revoke_user_api_tokens($1)`, u.userId)),
    /credential lock not held/,
  );
  // Holding a different account's lock does not count.
  const other = await register('guard-other');
  await assert.rejects(
    appAuthPrisma.$transaction(async (tx) => {
      await lockCredentials(tx, other.userId);
      return tx.$queryRawUnsafe(`SELECT public.revoke_user_api_tokens($1)`, u.userId);
    }),
    /credential lock not held/,
  );
  await assert.rejects(
    appAuthPrisma.$transaction((tx) => tx.$queryRawUnsafe(`SELECT public.revoke_user_api_tokens(NULL)`)),
    /credential lock not held/,
  );
  // Under the account's own lock it runs (nothing to revoke here).
  const n = await appAuthPrisma.$transaction(async (tx) => {
    await lockCredentials(tx, u.userId);
    return tx.$queryRawUnsafe<Array<{ revoke_user_api_tokens: number }>>(`SELECT public.revoke_user_api_tokens($1)`, u.userId);
  });
  assert.equal(n[0].revoke_user_api_tokens, 0);
  // The request-handler role cannot execute it at all.
  await assert.rejects(
    appUserPrisma.$transaction((tx) => tx.$queryRawUnsafe(`SELECT public.revoke_user_api_tokens($1)`, u.userId)),
    /permission denied/,
  );
});
