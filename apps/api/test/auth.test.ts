import test from 'node:test';
import assert from 'node:assert';
import pg from 'pg';
import { appAuthPrisma } from '../src/db.ts';
import { register, login, refresh, logout, changePassword, AuthError } from '../src/auth/service.ts';
import { verifyAccessToken } from '../src/auth/tokens.ts';

// Superuser (socket) is used ONLY to verify the side effects that the auth role
// is intentionally not allowed to read back (workspace membership).
// DATABASE_URL (superuser) lets parallel build streams each use their own cloned test database.
function superCfg(): { host: string; user: string; database: string; port?: number; password?: string } {
  if (!process.env.DATABASE_URL) return { host: '/tmp', user: 'postgres', database: 'notion_test' };
  const u = new URL(process.env.DATABASE_URL);
  return {
    user: decodeURIComponent(u.username),
    database: u.pathname.replace(/^\//, ''),
    host: u.hostname,
    ...(u.port ? { port: Number(u.port) } : {}),
    ...(u.password ? { password: decodeURIComponent(u.password) } : {}),
  };
}
const SUPER_CFG = superCfg();
async function superq<T>(text: string, params: unknown[] = []): Promise<T[]> {
  const c = new pg.Client(SUPER_CFG);
  try {
    await c.connect();
    const r = await c.query(text, params);
    return r.rows as T[];
  } finally {
    await c.end();
  }
}

function uniqEmail(): string {
  return `u${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}@example.com`;
}

test.after(async () => {
  await appAuthPrisma.$disconnect();
});

test('register creates user + workspace + owner membership and returns tokens', async () => {
  const email = uniqEmail();
  const res = await register(email, 'password123', 'Test User');
  assert.ok(res.accessToken && res.refreshToken, 'tokens issued');

  const [u] = await superq<{ id: string }>('SELECT id FROM users WHERE email = $1', [email]);
  assert.ok(u, 'user row exists');
  const [m] = await superq<{ n: number }>(
    'SELECT count(*)::int AS n FROM workspace_members wm WHERE wm.user_id = $1 AND wm.role = $2',
    [u.id, 'owner'],
  );
  assert.equal(Number(m.n), 1, 'exactly one owner membership');

  const payload = verifyAccessToken(res.accessToken);
  assert.equal(payload.sub, u.id, 'access token carries the user id');
});

test('duplicate register is rejected', async () => {
  const email = uniqEmail();
  await register(email, 'password123', 'Dupe');
  await assert.rejects(() => register(email, 'password123', 'Dupe2'), AuthError);
});

test('login succeeds with the correct password', async () => {
  const email = uniqEmail();
  await register(email, 'secret999', 'Login User');
  const res = await login(email, 'secret999');
  assert.ok(res.accessToken && res.refreshToken);
});

test('login rejects a wrong password and an unknown email', async () => {
  const email = uniqEmail();
  await register(email, 'secret999', 'X');
  await assert.rejects(() => login(email, 'wrong-password'), AuthError);
  await assert.rejects(() => login(uniqEmail(), 'whatever'), AuthError);
});

test('refresh rotates the token — the presented token is dead afterwards', async () => {
  const email = uniqEmail();
  const reg = await register(email, 'password123', 'Rot');
  const r1 = await refresh(reg.refreshToken);
  assert.ok(r1.accessToken && r1.refreshToken);
  const r2 = await refresh(r1.refreshToken);
  assert.ok(r2.accessToken, 'rotated token works');
  await assert.rejects(() => refresh(reg.refreshToken), AuthError, 'old refresh token must not work twice');
  // Presenting the spent token again is treated as theft (audit WH-06): every session of the account ends.
  await assert.rejects(() => refresh(r2.refreshToken), AuthError, 'reuse of a spent token ends the newer session too');
});

test('logout revokes the refresh token', async () => {
  const email = uniqEmail();
  const reg = await register(email, 'password123', 'Log');
  await logout(reg.refreshToken);
  await assert.rejects(() => refresh(reg.refreshToken), AuthError);
});

test('changePassword changes the credential and clears the forced-reset flag', async () => {
  const email = uniqEmail();
  await register(email, 'first-pass-123', 'Reset User');
  // Simulate a provisioned admin: flag the account for a forced reset.
  await superq(`UPDATE users SET must_change_password = true WHERE email = $1`, [email]);
  const loginRes = await login(email, 'first-pass-123');
  assert.equal(loginRes.user.mustChangePassword, true, 'login surfaces the forced-reset flag');

  await changePassword(loginRes.user.id, 'first-pass-123', 'second-pass-456');

  const [after] = await superq<{ n: number }>(
    'SELECT must_change_password::int AS n FROM users WHERE email = $1',
    [email],
  );
  assert.equal(Number(after.n), 0, 'flag cleared after the change');
  await assert.rejects(() => login(email, 'first-pass-123'), AuthError, 'old credential no longer works');
  const login2 = await login(email, 'second-pass-456');
  assert.equal(login2.user.mustChangePassword, false, 'no longer flagged after reset');
});

test('changePassword rejects a wrong current credential and leaves it unchanged', async () => {
  const email = uniqEmail();
  await register(email, 'first-pass-123', 'Wrong User');
  const loginRes = await login(email, 'first-pass-123');
  await assert.rejects(
    () => changePassword(loginRes.user.id, 'not-the-current', 'second-pass-456'),
    AuthError,
  );
  await login(email, 'first-pass-123'); // still valid
});

test('changePassword rejects reusing the current credential', async () => {
  const email = uniqEmail();
  await register(email, 'first-pass-123', 'Reuse User');
  const loginRes = await login(email, 'first-pass-123');
  await assert.rejects(
    () => changePassword(loginRes.user.id, 'first-pass-123', 'first-pass-123'),
    AuthError,
    'reusing the current credential must be rejected',
  );
});

test('changePassword revokes all prior refresh tokens and returns a fresh session', async () => {
  const email = uniqEmail();
  await register(email, 'first-pass-123', 'Revoke User');
  const loginRes = await login(email, 'first-pass-123');
  const res = await changePassword(loginRes.user.id, 'first-pass-123', 'second-pass-456');
  assert.ok(res.accessToken && res.refreshToken, 'returns a fresh session');
  await assert.rejects(() => refresh(loginRes.refreshToken), AuthError, 'prior refresh token revoked');
  assert.ok((await refresh(res.refreshToken)).accessToken, 'fresh refresh token works');
  await assert.rejects(() => login(email, 'first-pass-123'), AuthError);
  await login(email, 'second-pass-456');
});
