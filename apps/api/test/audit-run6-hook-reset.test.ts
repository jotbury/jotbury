// Security audit run-6 (2026-12-18), finding jotbury.connections.hook-secret-survives-password-reset.
//
// A forgot-password reset (or the forced first-login change, or the operator reset script) ends every API token the
// account created, but an inbound hook was authenticated by its signing secret alone, so whoever saved a connection's
// id and secret during an earlier compromise kept writing (and reading back) pages as the account after the reset.
// Now the same definer call, in the same transaction and under the same credential lock, also disables the account's
// connections, and a hook is accepted only while its connection's API token is live, so re-enabling alone does not
// bring the old secret back: the creator rotates, which mints a new token and a new secret.
// A voluntary password change keeps tokens and hooks (WH-13 decision, 2026-12-18).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { resetPassword } from '../src/auth/service.ts';
import { hashPasswordResetToken } from '../src/auth/tokens.ts';
import { resetHookRateLimiter } from '../src/routes/hooks.ts';
import { SUPER_CFG } from './guests-helpers.ts';
import { ensureRls } from './helpers/rls.ts';

type App = ReturnType<typeof buildApp>;

let app: App;
let superC: pg.Client;
let savedSecretKey: string | undefined;

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

before(async () => {
  savedSecretKey = process.env.WEBHOOK_SECRET_KEY;
  process.env.WEBHOOK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  await ensureRls(superC);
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

async function setup(label: string) {
  resetHookRateLimiter();
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `run6-hook-${label}-${uniq}@example.com`;
  const reg = await app.inject({ method: 'POST', url: '/auth/register', payload: { email, password: 'password123', name: 'Run6' } });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const ws = JSON.parse((await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) })).body) as Array<{ id: string }>;
  const workspaceId = ws[0].id;
  const pageRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/pages`,
    headers: auth(body.accessToken),
    payload: { title: 'Hook target' },
  });
  assert.equal(pageRes.statusCode, 200, pageRes.body);
  const pageId = (JSON.parse(pageRes.body) as { id: string }).id;
  const connRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/connections`,
    headers: auth(body.accessToken),
    payload: { kind: 'n8n', name: 'Run6 hook', level: 'edit' },
  });
  assert.equal(connRes.statusCode, 201, connRes.body);
  const conn = JSON.parse(connRes.body) as { id: string; signingSecret: string };
  const send = (secret: string) => {
    const payload = JSON.stringify({
      action: 'append',
      pageId,
      document: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'run6-marker' }] }] },
    });
    const ts = String(Math.floor(Date.now() / 1000));
    const deliveryId = `evt-${crypto.randomUUID()}`;
    const sig = `sha256=${crypto.createHmac('sha256', secret).update(`${ts}.${deliveryId}.${payload}`, 'utf8').digest('hex')}`;
    return app.inject({
      method: 'POST',
      url: `/hooks/${conn.id}`,
      headers: { 'content-type': 'application/json', 'x-jotbury-signature': sig, 'x-jotbury-timestamp': ts, 'x-jotbury-delivery': deliveryId },
      payload,
    });
  };
  const ok = await send(conn.signingSecret);
  assert.equal(ok.statusCode, 200, `the hook works before anything happens: ${ok.body}`);
  return { email, userId: body.user.id, jwt: body.accessToken, conn, send };
}

async function enabledOf(connectionId: string): Promise<boolean> {
  const r = await superC.query<{ enabled: boolean }>('SELECT enabled FROM connections WHERE id = $1', [connectionId]);
  return r.rows[0].enabled;
}

async function login(email: string, password: string): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/auth/login', payload: { email, password } });
  assert.equal(res.statusCode, 200, res.body);
  return (JSON.parse(res.body) as { accessToken: string }).accessToken;
}

test('run-6: a forgot-password reset disables the account\'s hooks; re-enabling alone does not revive the old secret, rotating does', async () => {
  const s = await setup('reset');
  const raw = crypto.randomBytes(32).toString('base64url');
  await appAuthPrisma.passwordResetToken.create({
    data: { userId: s.userId, tokenHash: hashPasswordResetToken(raw), expiresAt: new Date(Date.now() + 10 * 60_000) },
  });
  await resetPassword(raw, 'a-reset-password-789');

  resetHookRateLimiter();
  const after = await s.send(s.conn.signingSecret);
  assert.equal(after.statusCode, 401, `the saved secret no longer writes after the reset: ${after.body}`);
  assert.equal(await enabledOf(s.conn.id), false, 'the connection shows as disabled');

  const jwt = await login(s.email, 'a-reset-password-789');
  const reenable = await app.inject({ method: 'PATCH', url: `/connections/${s.conn.id}`, headers: auth(jwt), payload: { enabled: true } });
  assert.equal(reenable.statusCode, 200, reenable.body);
  resetHookRateLimiter();
  const revived = await s.send(s.conn.signingSecret);
  assert.equal(revived.statusCode, 401, `re-enabling does not bring the old secret back: ${revived.body}`);

  const rotated = await app.inject({ method: 'POST', url: `/connections/${s.conn.id}/rotate`, headers: auth(jwt) });
  assert.equal(rotated.statusCode, 200, rotated.body);
  const fresh = (JSON.parse(rotated.body) as { signingSecret: string }).signingSecret;
  resetHookRateLimiter();
  assert.equal((await s.send(s.conn.signingSecret)).statusCode, 401, 'the old secret stays dead');
  const works = await s.send(fresh);
  assert.equal(works.statusCode, 200, `the rotated secret works: ${works.body}`);
});

test('run-6: the forced first-login change disables the account\'s hooks', async () => {
  const s = await setup('forced');
  await superC.query('UPDATE users SET must_change_password = true WHERE id = $1', [s.userId]);
  const changed = await app.inject({
    method: 'POST',
    url: '/auth/change-password',
    headers: auth(s.jwt),
    payload: { currentPassword: 'password123', newPassword: 'a-new-password-456' },
  });
  assert.equal(changed.statusCode, 200, changed.body);
  resetHookRateLimiter();
  const after = await s.send(s.conn.signingSecret);
  assert.equal(after.statusCode, 401, after.body);
  assert.equal(await enabledOf(s.conn.id), false);
});

test('run-6: a voluntary password change keeps the account\'s hooks (WH-13 decision)', async () => {
  const s = await setup('voluntary');
  const changed = await app.inject({
    method: 'POST',
    url: '/auth/change-password',
    headers: auth(s.jwt),
    payload: { currentPassword: 'password123', newPassword: 'a-new-password-456' },
  });
  assert.equal(changed.statusCode, 200, changed.body);
  resetHookRateLimiter();
  const after = await s.send(s.conn.signingSecret);
  assert.equal(after.statusCode, 200, after.body);
  assert.equal(await enabledOf(s.conn.id), true);
});
