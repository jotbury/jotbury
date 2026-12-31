// Jotbury — races between a password reset and work that authenticated just before it (review of the
// credential_version fix, 2026-11-27). Each test runs a real reset at an exact point through the race-hook seam, so the
// interleaving is deterministic: no sleeps. The refresh test, whose hook point is inside the serialised section after
// the fix, starts the reset and continues as soon as the reset has either finished (old code) or is seen waiting on the
// per-account lock in pg_locks (new code).

import { test, after } from 'node:test';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma } from '../src/db.ts';
import { resetPassword } from '../src/auth/service.ts';
import { hashPasswordResetToken } from '../src/auth/tokens.ts';
import { setRaceHookForTests, type RacePoint } from '../src/auth/race-hook.ts';

type App = ReturnType<typeof buildApp>;

process.env.WEBHOOK_SECRET_KEY ??= Buffer.alloc(32, 9).toString('base64');

const app: App = buildApp();
after(async () => {
  setRaceHookForTests(null);
  await app.close();
});

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function register(label: string) {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `credrace-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `Race ${label}` },
  });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = JSON.parse(reg.body) as { accessToken: string; refreshToken: string; user: { id: string } };
  const ws = JSON.parse((await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) })).body) as Array<{
    id: string;
  }>;
  return { email, jwt: body.accessToken, refreshToken: body.refreshToken, userId: body.user.id, workspaceId: ws[0].id };
}

async function resetFor(userId: string, newPassword = 'a-reset-password-789'): Promise<void> {
  const raw = randomBytes(32).toString('base64url');
  await appAuthPrisma.passwordResetToken.create({
    data: { userId, tokenHash: hashPasswordResetToken(raw), expiresAt: new Date(Date.now() + 10 * 60_000) },
  });
  await resetPassword(raw, newPassword);
}

/** Runs a full reset once, the first time the given point is reached. */
function resetAt(point: RacePoint, userId: string): { fired: () => boolean } {
  let fired = false;
  setRaceHookForTests(async (p) => {
    if (p !== point || fired) return;
    fired = true;
    await resetFor(userId);
  });
  return { fired: () => fired };
}

async function refreshWorks(refreshToken: string): Promise<boolean> {
  const res = await app.inject({ method: 'POST', url: '/auth/refresh', payload: { refreshToken } });
  return res.statusCode === 200;
}

test('sign-in that verified the old password before a reset does not leave a live session behind', async () => {
  const user = await register('login');
  const hook = resetAt('login:verified', user.userId);
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email: user.email, password: 'password123' },
    });
    assert.ok(hook.fired());
    assert.equal(res.statusCode, 401, res.body);
    const live = await appAuthPrisma.refreshToken.count({ where: { userId: user.userId, revokedAt: null } });
    assert.equal(live, 0);
  } finally {
    setRaceHookForTests(null);
  }
});

test('a refresh claimed before a reset cannot hand out a refresh token that outlives it', async () => {
  const user = await register('refresh');
  // Same superuser convention as the other database tests (DATABASE_URL on the box, local socket as the OS user on the Mac gate).
  const superC = new pg.Client({
    connectionString:
      process.env.DATABASE_URL ??
  `postgresql://${encodeURIComponent(process.env.USER || 'postgres')}@/notion_test?host=${encodeURIComponent('/tmp')}`,
  });
  await superC.connect();
  let resetDone: Promise<void> | null = null;
  setRaceHookForTests(async (p) => {
    if (p !== 'refresh:claimed' || resetDone) return;
    let finished = false;
    resetDone = resetFor(user.userId).then(() => {
      finished = true;
    });
    // Continue once the reset has finished (nothing serialises it) or is queued behind this refresh's lock.
    for (;;) {
      if (finished) return;
      const waiting = await superC.query(
        `SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
      );
      if (waiting.rowCount) return;
      await new Promise((r) => setImmediate(r));
    }
  });
  try {
    const res = await app.inject({ method: 'POST', url: '/auth/refresh', payload: { refreshToken: user.refreshToken } });
    assert.ok(resetDone, 'the hook ran');
    await resetDone;
    if (res.statusCode === 200) {
      const body = JSON.parse(res.body) as { accessToken: string; refreshToken: string };
      assert.equal(await refreshWorks(body.refreshToken), false, 'refresh token issued around the reset must be dead');
      assert.equal((await app.inject({ method: 'GET', url: '/auth/me', headers: auth(body.accessToken) })).statusCode, 401);
    } else {
      assert.equal(res.statusCode, 401, res.body);
    }
    const live = await appAuthPrisma.refreshToken.count({ where: { userId: user.userId, revokedAt: null } });
    assert.equal(live, 0);
  } finally {
    setRaceHookForTests(null);
    await superC.end();
  }
});

test('a password change that verified the old password before a reset does not overwrite the reset', async () => {
  const user = await register('change');
  const hook = resetAt('change:verified', user.userId);
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/change-password',
      headers: auth(user.jwt),
      payload: { currentPassword: 'password123', newPassword: 'attacker-password-1' },
    });
    assert.ok(hook.fired());
    assert.equal(res.statusCode, 400, res.body);
    const login = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email: user.email, password: 'a-reset-password-789' },
    });
    assert.equal(login.statusCode, 200, 'the reset password stands');
  } finally {
    setRaceHookForTests(null);
  }
});

test('an API token request authenticated before a reset cannot insert its token after the reset', async () => {
  const user = await register('apitoken');
  const hook = resetAt('apiToken:create', user.userId);
  try {
    const res = await app.inject({
      method: 'POST',
      url: `/workspaces/${user.workspaceId}/tokens`,
      headers: auth(user.jwt),
      payload: { name: 'Raced', scopes: ['workspace:read'] },
    });
    assert.ok(hook.fired());
    assert.equal(res.statusCode, 401, res.body);
    assert.deepEqual(JSON.parse(res.body), { error: 'unauthorized' });
  } finally {
    setRaceHookForTests(null);
  }
});

test('a connection created with a token authenticated before a reset gets no live token', async () => {
  const user = await register('conncreate');
  const hook = resetAt('apiToken:create', user.userId);
  try {
    const res = await app.inject({
      method: 'POST',
      url: `/workspaces/${user.workspaceId}/connections`,
      headers: auth(user.jwt),
      payload: { name: 'Raced conn', kind: 'custom', level: 'read' },
    });
    assert.ok(hook.fired());
    assert.equal(res.statusCode, 401, res.body);
    assert.deepEqual(JSON.parse(res.body), { error: 'unauthorized' });
  } finally {
    setRaceHookForTests(null);
  }
});

test('a connection rotation authenticated before a reset cannot mint a token after it', async () => {
  const user = await register('connrotate');
  const created = await app.inject({
    method: 'POST',
    url: `/workspaces/${user.workspaceId}/connections`,
    headers: auth(user.jwt),
    payload: { name: 'Rotate me', kind: 'custom', level: 'read' },
  });
  assert.equal(created.statusCode, 201, created.body);
  const connId = (JSON.parse(created.body) as { id: string }).id;

  const hook = resetAt('connection:rotate', user.userId);
  try {
    const res = await app.inject({ method: 'POST', url: `/connections/${connId}/rotate`, headers: auth(user.jwt) });
    assert.ok(hook.fired());
    assert.equal(res.statusCode, 401, res.body);
    assert.deepEqual(JSON.parse(res.body), { error: 'unauthorized' });
  } finally {
    setRaceHookForTests(null);
  }
});

test('the race hook cannot be installed outside tests', () => {
  const before = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    assert.throws(() => setRaceHookForTests(async () => {}), /only allowed when NODE_ENV=test/);
  } finally {
    process.env.NODE_ENV = before;
  }
});
