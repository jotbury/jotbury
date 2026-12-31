import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma } from '../src/db.ts';
import { isLoopbackMailHost, sendMail } from '../src/mail/mailer.ts';
import { TEMPLATE_IDS } from '../src/mail/templates.ts';
import { startFakeSmtp } from './fake-smtp.ts';

type App = ReturnType<typeof buildApp>;

const MAIL_ENV_KEYS = [
  'MAIL_HOST',
  'MAIL_PORT',
  'MAIL_SECURE',
  'MAIL_INSECURE_TEST',
  'MAIL_USER',
  'MAIL_PASSWORD',
  'MAIL_FROM',
  'PUBLIC_BASE_URL',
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
  for (const k of MAIL_ENV_KEYS) snap[k] = process.env[k];
  return snap;
}

function restoreEnv(snap: Record<string, string | undefined>): void {
  for (const k of MAIL_ENV_KEYS) {
    if (snap[k] === undefined) delete process.env[k];
    else process.env[k] = snap[k];
  }
}

function clearMailEnv(): void {
  for (const k of MAIL_ENV_KEYS) delete process.env[k];
}

async function registerUser(
  app: App,
  name: string,
): Promise<{ token: string; workspaceId: string; userId: string; email: string }> {
  const email = `mailadm${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}@example.com`;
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

let app: App;
let superC: pg.Client;

before(async () => {
  app = buildApp();
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
});

after(async () => {
  await app?.close();
  await superC?.end();
  await appAuthPrisma.$disconnect();
});

test('mail admin routes return 401 unauthenticated, 403 for non-admin members, and 403 for API tokens', async () => {
  const admin = await registerUser(app, 'Admin User');
  const member = await registerUser(app, 'Plain Member');

  // Downgrade member's personal workspace membership so they hold no owner/admin role anywhere.
  await superC.query(`UPDATE workspace_members SET role = 'editor' WHERE user_id = $1`, [
    member.userId,
  ]);

  // Mint an API token as admin to verify JWT-only guard.
  const tokRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${admin.workspaceId}/tokens`,
    headers: { authorization: `Bearer ${admin.token}` },
    payload: { name: 'Mail Admin Probe', scopes: ['workspace:read'] },
  });
  assert.equal(tokRes.statusCode, 201);
  const { token: apiToken } = JSON.parse(tokRes.body) as { token: string };

  const endpoints = [
    { method: 'GET' as const, url: '/api/admin/mail/status' },
    { method: 'POST' as const, url: '/api/admin/mail/test', payload: { to: 'x@example.com' } },
    { method: 'GET' as const, url: '/api/admin/mail/templates' },
    { method: 'GET' as const, url: '/api/admin/mail/templates/test/preview?format=html' },
  ];

  for (const ep of endpoints) {
    const unauth = await app.inject({ method: ep.method, url: ep.url, payload: ep.payload });
    assert.equal(unauth.statusCode, 401, `${ep.method} ${ep.url} requires auth`);

    const memberRes = await app.inject({
      method: ep.method,
      url: ep.url,
      headers: { authorization: `Bearer ${member.token}` },
      payload: ep.payload,
    });
    assert.equal(memberRes.statusCode, 403, `${ep.method} ${ep.url} denies non-admin member`);

    const tokenRes = await app.inject({
      method: ep.method,
      url: ep.url,
      headers: { authorization: `Bearer ${apiToken}` },
      payload: ep.payload,
    });
    assert.equal(tokenRes.statusCode, 403, `${ep.method} ${ep.url} denies API token`);
  }
});

test('GET /api/admin/mail/status returns relay classification and never leaks credentials', async () => {
  const envSnap = saveEnv();
  try {
    const admin = await registerUser(app, 'Status Admin');

    clearMailEnv();
    process.env.MAIL_HOST = '127.0.0.1';
    process.env.MAIL_PORT = '2525';
    process.env.MAIL_USER = 'secret-smtp-user';
    process.env.MAIL_PASSWORD = 'super-secret-mail-password-999';
    process.env.MAIL_FROM = 'Jotbury <jotbury-no-reply@example.com>';
    process.env.PUBLIC_BASE_URL = 'https://jotbury.example.com';

    const loopbackRes = await app.inject({
      method: 'GET',
      url: '/api/admin/mail/status',
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(loopbackRes.statusCode, 200);
    assert.ok(!loopbackRes.body.includes('super-secret-mail-password-999'), 'password never in status');
    assert.ok(!loopbackRes.body.includes('secret-smtp-user'), 'user never in status');
    const loopbackBody = JSON.parse(loopbackRes.body) as {
      configured: boolean;
      host: string | null;
      port: number | null;
      from: string;
      publicBaseUrl: string | null;
      relay: string | null;
    };
    assert.equal(loopbackBody.configured, true);
    assert.equal(loopbackBody.host, '127.0.0.1');
    assert.equal(loopbackBody.port, 2525);
    assert.equal(loopbackBody.from, 'Jotbury <jotbury-no-reply@example.com>');
    assert.equal(loopbackBody.publicBaseUrl, 'https://jotbury.example.com');
    assert.equal(loopbackBody.relay, 'loopback');

    process.env.MAIL_HOST = 'smtp-relay.gmail.com';
    const extRes = await app.inject({
      method: 'GET',
      url: '/api/admin/mail/status',
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(extRes.statusCode, 200);
    const extBody = JSON.parse(extRes.body) as { relay: string | null };
    assert.equal(extBody.relay, 'external');

    clearMailEnv();
    const unconfRes = await app.inject({
      method: 'GET',
      url: '/api/admin/mail/status',
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(unconfRes.statusCode, 200);
    const unconfBody = JSON.parse(unconfRes.body) as { configured: boolean; relay: string | null; host: string | null };
    assert.equal(unconfBody.configured, false);
    assert.equal(unconfBody.host, null);
    assert.equal(unconfBody.relay, null);
  } finally {
    restoreEnv(envSnap);
  }
});

test('POST /api/admin/mail/test sends via loopback fake-smtp, validates email, and explains failures', async () => {
  const envSnap = saveEnv();
  const smtp = await startFakeSmtp();
  try {
    const admin = await registerUser(app, 'Test Mail Admin');

    clearMailEnv();
    // Note: MAIL_INSECURE_TEST is intentionally unset to verify loopback plaintext works in production mode.
    process.env.MAIL_HOST = smtp.host; // 127.0.0.1
    process.env.MAIL_PORT = String(smtp.port);
    process.env.MAIL_SECURE = 'false';
    process.env.PUBLIC_BASE_URL = 'https://jotbury.example.com';

    const badEmail = await app.inject({
      method: 'POST',
      url: '/api/admin/mail/test',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { to: 'bad@example.com\r\nBcc: evil@example.com' },
    });
    assert.equal(badEmail.statusCode, 400);

    // Different address is rejected with 400 and sends nothing.
    const otherRes = await app.inject({
      method: 'POST',
      url: '/api/admin/mail/test',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { to: `other-${Date.now().toString(36)}@example.com` },
    });
    assert.equal(otherRes.statusCode, 400);
    assert.deepEqual(JSON.parse(otherRes.body), {
      error: 'test mail can only be sent to your own address',
    });
    assert.equal(smtp.messages.length, 0);

    // No body defaults to the caller's own email.
    const defaultRes = await app.inject({
      method: 'POST',
      url: '/api/admin/mail/test',
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(defaultRes.statusCode, 200);
    assert.deepEqual(JSON.parse(defaultRes.body), { sent: true });
    assert.equal(smtp.messages.length, 1);
    assert.deepEqual(smtp.messages[0].rcptTo, [admin.email]);

    // Explicit own email (case-insensitive) succeeds.
    const okRes = await app.inject({
      method: 'POST',
      url: '/api/admin/mail/test',
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { to: admin.email.toUpperCase() },
    });
    assert.equal(okRes.statusCode, 200);
    assert.deepEqual(JSON.parse(okRes.body), { sent: true });
    assert.equal(smtp.messages.length, 2);

    // Closed port -> ECONNREFUSED mapped to plain words.
    const closedPort = await new Promise<number>((resolve, reject) => {
      const s = net.createServer();
      s.listen(0, '127.0.0.1', () => {
        const addr = s.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        s.close(() => resolve(port));
      });
      s.once('error', reject);
    });
    process.env.MAIL_PORT = String(closedPort);

    const failRes = await app.inject({
      method: 'POST',
      url: '/api/admin/mail/test',
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(failRes.statusCode, 200);
    const failBody = JSON.parse(failRes.body) as { sent: boolean; reason?: string; explanation?: string };
    assert.equal(failBody.sent, false);
    assert.equal(failBody.reason, 'send_failed');
    assert.match(failBody.explanation ?? '', /relay|port/i);
  } finally {
    await smtp.close();
    restoreEnv(envSnap);
  }
});

test('GET /api/admin/mail/templates and preview set strict CSP and security headers', async () => {
  const admin = await registerUser(app, 'Preview Admin');

  const listRes = await app.inject({
    method: 'GET',
    url: '/api/admin/mail/templates',
    headers: { authorization: `Bearer ${admin.token}` },
  });
  assert.equal(listRes.statusCode, 200);
  const list = JSON.parse(listRes.body) as { id: string; title: string }[];
  assert.equal(list.length, TEMPLATE_IDS.length);
  for (const id of TEMPLATE_IDS) {
    assert.ok(list.some((item) => item.id === id && item.title.length > 0), `listed ${id}`);
  }

  const htmlRes = await app.inject({
    method: 'GET',
    url: '/api/admin/mail/templates/invite/preview?format=html',
    headers: { authorization: `Bearer ${admin.token}` },
  });
  assert.equal(htmlRes.statusCode, 200);
  assert.match(htmlRes.headers['content-type'] ?? '', /^text\/html\b/i);
  assert.equal(
    htmlRes.headers['content-security-policy'],
    "default-src 'none'; style-src 'unsafe-inline'; img-src data:",
  );
  assert.equal(htmlRes.headers['x-content-type-options'], 'nosniff');
  assert.equal(htmlRes.headers['cache-control'], 'no-store');
  assert.ok(htmlRes.body.includes('<!doctype html>'));

  const textRes = await app.inject({
    method: 'GET',
    url: '/api/admin/mail/templates/password_changed/preview?format=text',
    headers: { authorization: `Bearer ${admin.token}` },
  });
  assert.equal(textRes.statusCode, 200);
  assert.match(textRes.headers['content-type'] ?? '', /^text\/plain\b/i);
  assert.equal(textRes.headers['x-content-type-options'], 'nosniff');
  assert.equal(textRes.headers['cache-control'], 'no-store');

  const missingRes = await app.inject({
    method: 'GET',
    url: '/api/admin/mail/templates/nonexistent_template/preview',
    headers: { authorization: `Bearer ${admin.token}` },
  });
  assert.equal(missingRes.statusCode, 404);
});

test('loopback plain SMTP works without MAIL_INSECURE_TEST while non-loopback host without TLS fails', async () => {
  assert.equal(isLoopbackMailHost('127.0.0.1'), true);
  assert.equal(isLoopbackMailHost('::1'), true);
  assert.equal(isLoopbackMailHost('localhost'), false);
  assert.equal(isLoopbackMailHost('smtp.gmail.com'), false);

  const envSnap = saveEnv();
  const smtp = await startFakeSmtp();
  try {
    clearMailEnv();
    process.env.MAIL_HOST = '127.0.0.1';
    process.env.MAIL_PORT = String(smtp.port);
    process.env.MAIL_SECURE = 'false';
    process.env.PUBLIC_BASE_URL = 'https://jotbury.example.com';

    const ok = await sendMail({
      to: `loopback-${Date.now().toString(36)}@example.com`,
      subject: 'Loopback test',
      text: 'hello',
      html: '<p>hello</p>',
      template: 'test',
    });
    assert.equal(ok.sent, true);

    process.env.MAIL_HOST = 'non-loopback.example.invalid';
    const fail = await sendMail({
      to: `nonloopback-${Date.now().toString(36)}@example.com`,
      subject: 'Non-loopback test',
      text: 'hello',
      html: '<p>hello</p>',
      template: 'test',
    });
    assert.equal(fail.sent, false);
    assert.equal(fail.reason, 'send_failed');
  } finally {
    await smtp.close();
    restoreEnv(envSnap);
  }
});
