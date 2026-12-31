// Jotbury — a password change or reset ends every access token issued before it (pen-test finding, 2026-11-27).
//
// The access token (JWT, 15 min) carries the account's credential_version as `cv`. requireAuth compares it with the
// stored value, and a change or reset increments the stored value, so a token minted before the change is a 401 even
// though its signature and expiry are still good. A token issued before this change has no `cv` and counts as 0.

import { test } from 'node:test';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma } from '../src/db.ts';
import { resetPassword } from '../src/auth/service.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import { hashPasswordResetToken, verifyAccessToken } from '../src/auth/tokens.ts';

type App = ReturnType<typeof buildApp>;

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function register(app: App, label: string) {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `credver-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `Credver ${label}` },
  });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = JSON.parse(reg.body) as { accessToken: string; refreshToken: string; user: { id: string } };
  const ws = JSON.parse((await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) })).body) as Array<{
    id: string;
  }>;
  return { email, jwt: body.accessToken, refreshToken: body.refreshToken, userId: body.user.id, workspaceId: ws[0].id };
}

async function changePassword(app: App, token: string, from: string, to: string) {
  const res = await app.inject({
    method: 'POST',
    url: '/auth/change-password',
    headers: auth(token),
    payload: { currentPassword: from, newPassword: to },
  });
  assert.equal(res.statusCode, 200, res.body);
  return JSON.parse(res.body) as { accessToken: string; refreshToken: string };
}

async function me(app: App, token: string) {
  return app.inject({ method: 'GET', url: '/auth/me', headers: auth(token) });
}

test('an access token issued before a password change is rejected after it', async () => {
  const app = buildApp();
  try {
    const user = await register(app, 'change');
    assert.equal((await me(app, user.jwt)).statusCode, 200);
    const fresh = await changePassword(app, user.jwt, 'password123', 'a-new-password-456');

    const stale = await me(app, user.jwt);
    assert.equal(stale.statusCode, 401);
    assert.deepEqual(JSON.parse(stale.body), { error: 'unauthorized' });
    // The session the change itself returned carries the new version and works.
    assert.equal((await me(app, fresh.accessToken)).statusCode, 200);
    assert.equal(verifyAccessToken(fresh.accessToken).cv, 1);
  } finally {
    await app.close();
  }
});

test('an access token issued before a password reset is rejected after it', async () => {
  const app = buildApp();
  try {
    const user = await register(app, 'reset');
    assert.equal((await me(app, user.jwt)).statusCode, 200);

    const rawReset = randomBytes(32).toString('base64url');
    await appAuthPrisma.passwordResetToken.create({
      data: { userId: user.userId, tokenHash: hashPasswordResetToken(rawReset), expiresAt: new Date(Date.now() + 10 * 60_000) },
    });
    await resetPassword(rawReset, 'a-reset-password-789');

    const stale = await me(app, user.jwt);
    assert.equal(stale.statusCode, 401);
    assert.deepEqual(JSON.parse(stale.body), { error: 'unauthorized' });
    const row = await appAuthPrisma.user.findUnique({ where: { id: user.userId }, select: { credentialVersion: true } });
    assert.equal(row?.credentialVersion, 1);
  } finally {
    await app.close();
  }
});

test('a new sign-in after the change works and carries the current version', async () => {
  const app = buildApp();
  try {
    const user = await register(app, 'relogin');
    await changePassword(app, user.jwt, 'password123', 'a-new-password-456');
    const login = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email: user.email, password: 'a-new-password-456' },
    });
    assert.equal(login.statusCode, 200, login.body);
    const token = (JSON.parse(login.body) as { accessToken: string }).accessToken;
    assert.equal(verifyAccessToken(token).cv, 1);
    assert.equal((await me(app, token)).statusCode, 200);
  } finally {
    await app.close();
  }
});

test('an access token minted before the change cannot mint an API token after it', async () => {
  const app = buildApp();
  try {
    const user = await register(app, 'mint');
    await changePassword(app, user.jwt, 'password123', 'a-new-password-456');
    const res = await app.inject({
      method: 'POST',
      url: `/workspaces/${user.workspaceId}/tokens`,
      headers: auth(user.jwt),
      payload: { name: 'Stolen', scopes: ['workspace:read'] },
    });
    assert.equal(res.statusCode, 401, res.body);
    const minted = await withIdentity(user.userId, (tx) => tx.apiToken.count({ where: { createdBy: user.userId } }));
    assert.equal(minted, 0);
  } finally {
    await app.close();
  }
});

test('a token issued before this change (no cv) still works while credential_version is 0, and fails after a change', async () => {
  const app = buildApp();
  try {
    const user = await register(app, 'legacy');
    const secret = process.env.JWT_SECRET ?? 'test-only-secret-not-for-production';
    const legacy = jwt.sign({ sub: user.userId, email: user.email, resetPending: false }, secret, { expiresIn: 900 });
    assert.equal((jwt.decode(legacy) as Record<string, unknown>).cv, undefined);
    assert.equal(verifyAccessToken(legacy).cv, 0);
    assert.equal((await me(app, legacy)).statusCode, 200);

    await changePassword(app, user.jwt, 'password123', 'a-new-password-456');
    assert.equal((await me(app, legacy)).statusCode, 401);
  } finally {
    await app.close();
  }
});

test('refreshing an access token issues the current version', async () => {
  const app = buildApp();
  try {
    const user = await register(app, 'refresh');
    assert.equal(verifyAccessToken(user.jwt).cv, 0);
    const fresh = await changePassword(app, user.jwt, 'password123', 'a-new-password-456');
    const res = await app.inject({ method: 'POST', url: '/auth/refresh', payload: { refreshToken: fresh.refreshToken } });
    assert.equal(res.statusCode, 200, res.body);
    const token = (JSON.parse(res.body) as { accessToken: string }).accessToken;
    assert.equal(verifyAccessToken(token).cv, 1);
    assert.equal((await me(app, token)).statusCode, 200);
  } finally {
    await app.close();
  }
});
