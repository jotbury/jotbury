import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma } from '../src/db.ts';

// Coverage determinism for src/auth/routes.ts (staging gate 2026-12-17). Two spots of the file were
// reached only by accident of how the V8 coverage of ~200 test processes merges (the `throw e` after the
// change-password AuthError branch; the refresh route's "access token unreadable" fallback was never reached at all).
// Each test below makes the dependency fail through a seam and asserts the observable response.

type App = ReturnType<typeof buildApp>;

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function register(app: App) {
  const email = `authcov-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}@example.com`;
  const res = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: 'Auth Coverage' },
  });
  assert.equal(res.statusCode, 200, res.body);
  return JSON.parse(res.body) as { accessToken: string; refreshToken: string };
}

test('auth coverage: change-password answers 500, not 400, when the credential transaction fails unexpectedly', async () => {
  const app = buildApp();
  const u = await register(app);
  const quiet = mock.method(console, 'error', () => {});
  const original = appAuthPrisma.$transaction;
  (appAuthPrisma as unknown as Record<string, unknown>).$transaction = async () => {
    throw new Error('database unavailable');
  };
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/change-password',
      headers: auth(u.accessToken),
      payload: { currentPassword: 'password123', newPassword: 'password456-new' },
    });
    assert.equal(res.statusCode, 500, res.body);
    assert.equal((JSON.parse(res.body) as { error: string }).error, 'internal error');
  } finally {
    (appAuthPrisma as unknown as Record<string, unknown>).$transaction = original;
    quiet.mock.restore();
  }
  // The failed change left the old password in force.
  const meRes = await app.inject({ method: 'GET', url: '/auth/me', headers: auth(u.accessToken) });
  const email = (JSON.parse(meRes.body) as { user: { email: string } }).user.email;
  const login = await app.inject({ method: 'POST', url: '/auth/login', payload: { email, password: 'password123' } });
  assert.equal(login.statusCode, 200, login.body);
  await app.close();
});

test('auth coverage: refresh still succeeds when the freshly issued access token cannot be read back', async () => {
  const app = buildApp();
  const u = await register(app);
  const verify = mock.method(jwt, 'verify', () => {
    throw new Error('unreadable token');
  });
  let res;
  try {
    res = await app.inject({ method: 'POST', url: '/auth/refresh', payload: { refreshToken: u.refreshToken } });
    assert.ok(verify.mock.calls.length >= 1, 'the route tried to read the new access token');
  } finally {
    verify.mock.restore();
  }
  assert.equal(res.statusCode, 200, res.body);
  const body = JSON.parse(res.body) as { accessToken: string; refreshToken: string };
  assert.ok(body.accessToken.length > 20);
  assert.notEqual(body.refreshToken, u.refreshToken);
  // The rotated pair is a working session.
  const me = await app.inject({ method: 'GET', url: '/auth/me', headers: auth(body.accessToken) });
  assert.equal(me.statusCode, 200, me.body);
  await app.close();
});
