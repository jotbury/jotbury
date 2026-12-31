import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma } from '../src/db.ts';
import { flushMailJobs } from '../src/mail/notify.ts';
import { startFakeSmtp } from './fake-smtp.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

type App = ReturnType<typeof buildApp>;

const ENV_KEYS = [
  'MAIL_HOST',
  'MAIL_PORT',
  'MAIL_SECURE',
  'MAIL_INSECURE_TEST',
  'MAIL_USER',
  'MAIL_PASSWORD',
  'MAIL_FROM',
  'PUBLIC_BASE_URL',
  'MAIL_DETACH',
  'WEBHOOK_SECRET_KEY',
] as const;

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

function saveEnv(): Record<string, string | undefined> {
  const snap: Record<string, string | undefined> = {};
  for (const k of ENV_KEYS) snap[k] = process.env[k];
  return snap;
}

function restoreEnv(snap: Record<string, string | undefined>): void {
  for (const k of ENV_KEYS) {
    if (snap[k] === undefined) delete process.env[k];
    else process.env[k] = snap[k];
  }
}

function clearMailEnv(): void {
  for (const k of ENV_KEYS) delete process.env[k];
}

async function registerUser(
  app: App,
  name: string,
): Promise<{ token: string; workspaceId: string; userId: string; email: string }> {
  const email = `maildet-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name },
  });
  assert.equal(reg.statusCode, 200, `register failed: ${reg.body}`);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const wsRes = await app.inject({
    method: 'GET',
    url: '/workspaces',
    headers: { authorization: `Bearer ${body.accessToken}` },
  });
  assert.equal(wsRes.statusCode, 200);
  const ws = JSON.parse(wsRes.body) as { id: string }[];
  return { token: body.accessToken, workspaceId: ws[0].id, userId: body.user.id, email };
}

async function addMemberToWorkspace(
  app: App,
  ownerToken: string,
  workspaceId: string,
  role: 'owner' | 'admin' | 'editor' | 'viewer',
  name: string,
): Promise<{ token: string; userId: string; email: string }> {
  const member = await registerUser(app, name);
  const inv = await app.inject({
    method: 'POST',
    url: '/invites',
    headers: { authorization: `Bearer ${ownerToken}` },
    payload: { workspaceId, email: member.email, role },
  });
  assert.equal(inv.statusCode, 200, `invite failed: ${inv.body}`);
  const inviteToken = await mailedInviteToken(inv);

  const acc = await app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: { authorization: `Bearer ${member.token}` },
    payload: { token: inviteToken },
  });
  assert.equal(acc.statusCode, 200, `accept invite failed: ${acc.body}`);
  return { token: member.token, userId: member.userId, email: member.email };
}

let app: App;
let superC: pg.Client;

before(async () => {
  app = buildApp();
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
});

after(async () => {
  await flushMailJobs();
  await app?.close();
  await superC?.end();
  await appAuthPrisma.$disconnect();
});

test('MAIL_DETACH=true: all four security notifiers return within 2s against silent SMTP and flushMailJobs drains cleanly', async () => {
  const envSnap = saveEnv();
  const smtp = await startFakeSmtp({ silent: true });
  try {
    clearMailEnv();
    process.env.MAIL_HOST = smtp.host;
    process.env.MAIL_PORT = String(smtp.port);
    process.env.MAIL_SECURE = 'false';
    process.env.MAIL_INSECURE_TEST = 'true';
    process.env.PUBLIC_BASE_URL = 'https://jotbury.example.com';
    process.env.WEBHOOK_SECRET_KEY = Buffer.alloc(32, 7).toString('base64');

    // Register and invite with mail detached (or before setting MAIL_DETACH) so setup is fast.
    process.env.MAIL_DETACH = 'true';

    const owner = await registerUser(app, 'Detach Owner');
    const target = await addMemberToWorkspace(app, owner.token, owner.workspaceId, 'viewer', 'Detach Target');

    // 1. password_changed
    const t1 = Date.now();
    const cpRes = await app.inject({
      method: 'POST',
      url: '/auth/change-password',
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { currentPassword: 'password123', newPassword: 'password456' },
    });
    assert.equal(cpRes.statusCode, 200);
    assert.ok(Date.now() - t1 < 2000, `change-password took ${Date.now() - t1}ms`);
    // A password change ends every access token issued before it; carry on with the session the change returned.
    owner.token = (JSON.parse(cpRes.body) as { accessToken: string }).accessToken;

    // 2. api_token_created
    const t2 = Date.now();
    const tokRes = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/tokens`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { name: 'Detach Token', scopes: ['workspace:read'] },
    });
    assert.equal(tokRes.statusCode, 201);
    assert.ok(Date.now() - t2 < 2000, `token create took ${Date.now() - t2}ms`);

    // 3. connection_created
    const t3 = Date.now();
    const connRes = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/connections`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { name: 'Detach Conn', kind: 'custom', level: 'read' },
    });
    assert.equal(connRes.statusCode, 201);
    assert.ok(Date.now() - t3 < 2000, `connection create took ${Date.now() - t3}ms`);

    // 4. removed_from_workspace
    const t4 = Date.now();
    const rmRes = await app.inject({
      method: 'DELETE',
      url: `/workspaces/${owner.workspaceId}/members/${target.userId}`,
      headers: { authorization: `Bearer ${owner.token}` },
    });
    assert.equal(rmRes.statusCode, 200);
    assert.ok(Date.now() - t4 < 2000, `member remove took ${Date.now() - t4}ms`);

    // Close the hung SMTP server so in-flight sockets fail immediately, then flush all jobs.
    await smtp.close();
    await flushMailJobs();

    // Nothing left pending: a second flush resolves immediately.
    const flushStart = Date.now();
    await flushMailJobs();
    assert.ok(Date.now() - flushStart < 100, 'no pending mail jobs remain after flushMailJobs');
  } finally {
    await smtp.close();
    await flushMailJobs();
    restoreEnv(envSnap);
  }
});

test('MAIL_DETACH unset in test mode preserves inline delivery before HTTP response returns', async () => {
  const envSnap = saveEnv();
  const smtp = await startFakeSmtp();
  try {
    clearMailEnv();
    delete process.env.MAIL_DETACH;
    process.env.MAIL_HOST = smtp.host;
    process.env.MAIL_PORT = String(smtp.port);
    process.env.MAIL_SECURE = 'false';
    process.env.MAIL_INSECURE_TEST = 'true';
    process.env.PUBLIC_BASE_URL = 'https://jotbury.example.com';

    const user = await registerUser(app, 'Inline Owner');
    const cpRes = await app.inject({
      method: 'POST',
      url: '/auth/change-password',
      headers: { authorization: `Bearer ${user.token}` },
      payload: { currentPassword: 'password123', newPassword: 'password456' },
    });
    assert.equal(cpRes.statusCode, 200);
    assert.equal(smtp.messages.length, 1, 'inline mode delivers mail before response returns');
    assert.deepEqual(smtp.messages[0].rcptTo, [user.email]);
  } finally {
    await smtp.close();
    restoreEnv(envSnap);
  }
});
