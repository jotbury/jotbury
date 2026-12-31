// Jotbury — regression tests for the session findings of the 2026-11-24 security audit.
//
//  WH-03  a collaboration socket opened before a password change must be closed by the next access recheck.
//  WH-06  of two uses of one refresh token only one can go on, and presenting a spent one ends every session.
//  WH-07  email identity is case-insensitive: a case variant of an existing address cannot register.
//  WH-13  a forced password change (first login after an admin reset or account creation) and a forgot-password reset
//         end the account's API tokens; a voluntary change keeps them (the owner's decision, 2026-12-18).

import { test } from 'node:test';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import pg from 'pg';
import { SUPER_CFG } from './guests-helpers.ts';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma } from '../src/db.ts';
import { resetPassword } from '../src/auth/service.ts';
import { hashPasswordResetToken } from '../src/auth/tokens.ts';
import { checkCollabAccess } from '../src/collab/access.ts';
import {
  closeAllCollabRooms,
  getRoomClientCount,
  joinCollabRoom,
  recheckPageCollabClients,
  type CollabSocket,
} from '../src/collab/rooms.ts';

type App = ReturnType<typeof buildApp>;

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function register(app: App, label: string) {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `audit-sess-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `Audit ${label}` },
  });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = JSON.parse(reg.body) as { accessToken: string; refreshToken: string; user: { id: string } };
  const ws = JSON.parse((await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) })).body) as Array<{
    id: string;
  }>;
  return { email, jwt: body.accessToken, refreshToken: body.refreshToken, userId: body.user.id, workspaceId: ws[0].id };
}

function openSocket() {
  const closes: Array<{ code?: number; reason?: string }> = [];
  const sent: Array<string | Uint8Array> = [];
  const socket: CollabSocket = {
    readyState: 1,
    send: (data) => {
      sent.push(data);
    },
    close: (code, reason) => {
      closes.push({ code, reason });
      socket.readyState = 3;
    },
    ping: () => {},
    terminate: () => {
      socket.readyState = 3;
    },
    on: () => {},
    off: () => {},
  };
  return { socket, closes, sent };
}

test('WH-03: a collaboration socket opened before a password change is closed by the next access recheck', async () => {
  const app = buildApp();
  try {
    const user = await register(app, 'wh03');
    const page = JSON.parse(
      (
        await app.inject({
          method: 'POST',
          url: '/pages',
          headers: auth(user.jwt),
          payload: { workspaceId: user.workspaceId, title: 'Collab session' },
        })
      ).body,
    ) as { id: string };

    const access = await checkCollabAccess(user.userId, page.id);
    assert.ok(access.allowed && access.workspaceId);
    const live = openSocket();
    await joinCollabRoom({
      pageId: page.id,
      workspaceId: access.workspaceId,
      userId: user.userId,
      userName: 'Audit',
      canWrite: access.canWrite,
      credentialEpoch: access.credentialEpoch,
      socket: live.socket,
    });
    assert.equal(getRoomClientCount(page.id), 1);

    // Nothing changed yet: the recheck keeps the socket.
    await recheckPageCollabClients(page.id);
    assert.equal(getRoomClientCount(page.id), 1, 'an unchanged account keeps its socket');
    assert.equal(live.closes.length, 0);

    // The password changes (the stolen session is meant to die with it).
    const changed = await app.inject({
      method: 'POST',
      url: '/auth/change-password',
      headers: auth(user.jwt),
      payload: { currentPassword: 'password123', newPassword: 'a-new-password-456' },
    });
    assert.equal(changed.statusCode, 200, changed.body);

    await recheckPageCollabClients(page.id);
    assert.equal(getRoomClientCount(page.id), 0, 'the socket is gone after the password changed');
    assert.equal(live.closes.length, 1);
    assert.equal(live.closes[0].code, 4003);
  } finally {
    await closeAllCollabRooms();
    await app.close();
  }
});

// Two at once cannot be told from one whose answer got lost, so both are answered: renewal-repeated.test.ts.
test('WH-06: two at once get one session that only one of them can go on with, and reuse of a spent token ends them all', async () => {
  const app = buildApp();
  try {
    const user = await register(app, 'wh06');
    const refresh = async (token: string) => {
      const res = await app.inject({ method: 'POST', url: '/auth/refresh', payload: { refreshToken: token } });
      return { status: res.statusCode, token: (JSON.parse(res.body) as { refreshToken?: string }).refreshToken! };
    };

    const [a, b] = await Promise.all([refresh(user.refreshToken), refresh(user.refreshToken)]);
    assert.deepEqual([a.status, b.status], [200, 200]);
    const next = await refresh(a.token);
    assert.equal(next.status, 200);

    // Whoever holds the other answer is found as soon as they use it: every refresh token of the account is revoked,
    // including the one the first of them just received.
    assert.equal((await refresh(b.token)).status, 401);
    assert.equal((await refresh(next.token)).status, 401, 'the session started from the stolen token is dead too');
  } finally {
    await app.close();
  }
});

test('WH-07: a case variant of an existing email cannot register, and login ignores case', async () => {
  const app = buildApp();
  try {
    const user = await register(app, 'wh07');
    const variant = user.email.toUpperCase();
    const dup = await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: { email: variant, password: 'password123', name: 'Case Twin' },
    });
    assert.notEqual(dup.statusCode, 200, `the case variant must not register: ${dup.body}`);

    const login = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: variant, password: 'password123' } });
    assert.equal(login.statusCode, 200, login.body);
    assert.equal((JSON.parse(login.body) as { user: { id: string } }).user.id, user.userId);

    // A new account is stored lower-cased.
    const mixed = `Mixed.Case-${Date.now().toString(36)}@Example.com`;
    const reg = await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: { email: mixed, password: 'password123', name: 'Mixed' },
    });
    assert.equal(reg.statusCode, 200, reg.body);
    assert.equal((JSON.parse(reg.body) as { user: { email: string } }).user.email, mixed.toLowerCase());
  } finally {
    await app.close();
  }
});

async function mintApiToken(app: App, user: { jwt: string; workspaceId: string }): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${user.workspaceId}/tokens`,
    headers: auth(user.jwt),
    payload: { name: 'Audit token', scopes: ['workspace:read'] },
  });
  assert.equal(res.statusCode, 201, res.body);
  return (JSON.parse(res.body) as { token: string }).token;
}

async function changeTo(app: App, jwt: string, newPassword: string) {
  const changed = await app.inject({
    method: 'POST',
    url: '/auth/change-password',
    headers: auth(jwt),
    payload: { currentPassword: 'password123', newPassword },
  });
  assert.equal(changed.statusCode, 200, changed.body);
  return JSON.parse(changed.body) as { accessToken: string; refreshToken: string };
}

test('WH-13: a voluntary password change keeps the account\'s API tokens and still ends its sessions', async () => {
  const app = buildApp();
  try {
    const user = await register(app, 'wh13-change');
    const token = await mintApiToken(app, user);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/me', headers: auth(token) })).statusCode, 200);

    await changeTo(app, user.jwt, 'a-new-password-456');

    assert.equal((await app.inject({ method: 'GET', url: '/v1/me', headers: auth(token) })).statusCode, 200, 'API token kept');
    const refreshed = await app.inject({ method: 'POST', url: '/auth/refresh', payload: { refreshToken: user.refreshToken } });
    assert.equal(refreshed.statusCode, 401, 'old session ended');
    assert.equal((await app.inject({ method: 'GET', url: '/auth/me', headers: auth(user.jwt) })).statusCode, 401, 'old access token ended');
  } finally {
    await app.close();
  }
});

test('WH-13: a forced password change (reset pending) ends the account\'s API tokens', async () => {
  const app = buildApp();
  const superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  try {
    const user = await register(app, 'wh13-forced');
    const token = await mintApiToken(app, user);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/me', headers: auth(token) })).statusCode, 200);
    // The state an admin reset or account creation leaves: the next change is the forced first-login reset.
    await superC.query(`UPDATE users SET must_change_password = true WHERE id = $1`, [user.userId]);

    await changeTo(app, user.jwt, 'a-new-password-456');

    assert.equal((await app.inject({ method: 'GET', url: '/v1/me', headers: auth(token) })).statusCode, 401);
  } finally {
    await superC.end();
    await app.close();
  }
});

test('WH-13: resetting the password ends the account\'s API tokens', async () => {
  const app = buildApp();
  try {
    const user = await register(app, 'wh13-reset');
    const token = await mintApiToken(app, user);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/me', headers: auth(token) })).statusCode, 200);

    const rawReset = randomBytes(32).toString('base64url');
    await appAuthPrisma.passwordResetToken.create({
      data: { userId: user.userId, tokenHash: hashPasswordResetToken(rawReset), expiresAt: new Date(Date.now() + 10 * 60_000) },
    });
    await resetPassword(rawReset, 'a-reset-password-789');

    assert.equal((await app.inject({ method: 'GET', url: '/v1/me', headers: auth(token) })).statusCode, 401);
  } finally {
    await app.close();
  }
});
