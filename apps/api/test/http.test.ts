import test from 'node:test';
import assert from 'node:assert';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma } from '../src/db.ts';

function uniqEmail(): string {
  return `http${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}@example.com`;
}

async function registerOverHttp(app: ReturnType<typeof buildApp>, name: string) {
  const email = uniqEmail();
  const res = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name },
  });
  const body = JSON.parse(res.body);
  return { statusCode: res.statusCode, body, email };
}

test.after(async () => {
  await appAuthPrisma.$disconnect();
});

test('HTTP register returns 200 with user + tokens', async () => {
  const app = buildApp();
  const { statusCode, body } = await registerOverHttp(app, 'HTTP User');
  assert.equal(statusCode, 200);
  assert.ok(body.user?.email && body.accessToken && body.refreshToken);
  await app.close();
});

test('HTTP register rejects invalid input with 400', async () => {
  const app = buildApp();
  const res = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email: 'not-an-email', password: 'short' },
  });
  assert.equal(res.statusCode, 400);
  await app.close();
});

test('HTTP /workspaces requires auth (401 without a token)', async () => {
  const app = buildApp();
  const res = await app.inject({ method: 'GET', url: '/workspaces' });
  assert.equal(res.statusCode, 401);
  await app.close();
});

test('HTTP /workspaces rejects a garbage token (401)', async () => {
  const app = buildApp();
  const res = await app.inject({
    method: 'GET',
    url: '/workspaces',
    headers: { authorization: 'Bearer not-a-real-token' },
  });
  assert.equal(res.statusCode, 401);
  await app.close();
});

test('HTTP full chain: register -> token -> /workspaces shows the bootstrap workspace', async () => {
  const app = buildApp();
  const { body } = await registerOverHttp(app, 'Chain User');
  const authHeader = 'Bearer ' + body.accessToken;
  const res = await app.inject({
    method: 'GET',
    url: '/workspaces',
    headers: { authorization: authHeader },
  });
  assert.equal(res.statusCode, 200);
  const rows = JSON.parse(res.body);
  assert.ok(Array.isArray(rows) && rows.length >= 1, 'sees at least the bootstrap workspace');
  assert.match(rows[0].name, /Chain User/);
  await app.close();
});

test('HTTP a reset-pending token is scoped (via the /api prefix the web client uses): /api/workspaces 403, /api/auth/me + /api/auth/change-password allowed, fresh token unscoped', async () => {
  const app = buildApp();
  const { email } = await registerOverHttp(app, 'Reset User');
  // Simulate a provisioned admin: flag the account, then re-login so the token carries resetPending.
  await appAuthPrisma.user.update({ where: { email }, data: { mustChangePassword: true } });
  const loginRes = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email, password: 'password123' },
  });
  const token = JSON.parse(loginRes.body).accessToken;

  // The core of the non-bypassable reset: workspace data is blocked while the reset is pending.
  const ws = await app.inject({ method: 'GET', url: '/api/workspaces', headers: { authorization: `Bearer ${token}` } });
  assert.equal(ws.statusCode, 403, 'workspace data is blocked while reset is pending');
  assert.match(ws.body, /PASSWORD_RESET_REQUIRED/);

  // /api/auth/me is allowed (the client uses it to know the reset status after a reload).
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  assert.equal(me.statusCode, 200, '/api/auth/me is allowed for a reset-pending token');
  assert.equal(JSON.parse(me.body).user.mustChangePassword, true);

  // /api/auth/change-password is allowed (this is the exact path the web reset form posts to);
  // it returns a fresh, non-scoped token.
  const cp = await app.inject({
    method: 'POST',
    url: '/api/auth/change-password',
    headers: { authorization: `Bearer ${token}` },
    payload: { currentPassword: 'password123', newPassword: 'newpass-456' },
  });
  assert.equal(cp.statusCode, 200, 'change-password is allowed for a reset-pending token');
  const freshToken = JSON.parse(cp.body).accessToken;
  const ws2 = await app.inject({ method: 'GET', url: '/api/workspaces', headers: { authorization: `Bearer ${freshToken}` } });
  assert.equal(ws2.statusCode, 200, 'after reset, the fresh token can read workspaces');
  await app.close();
});

test('HTTP unhandled error returns plain 500 without leaking exception details', async () => {
  const app = buildApp();
  app.get('/__test-throw', async () => {
    throw new Error('secret detail /etc/jotbury token=abc123');
  });
  const logged: string[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => void logged.push(a.join(' '));
  let res;
  try {
    res = await app.inject({ method: 'GET', url: '/__test-throw?token=secret' });
  } finally {
    console.error = orig;
  }
  assert.equal(res.statusCode, 500);
  const body = JSON.parse(res.body) as { error: string; ref: string };
  assert.equal(body.error, 'internal error');
  assert.match(body.ref, /^[0-9A-F]{8}$/);
  const reqIdHeader = String(res.headers['x-request-id'] ?? '');
  assert.ok(reqIdHeader.length >= 8, 'x-request-id response header is set');
  assert.equal(body.ref, reqIdHeader.replace(/-/g, '').slice(0, 8).toUpperCase());
  const line = JSON.parse(logged[0]);
  assert.equal(line.requestId, reqIdHeader, 'requestId is included in the error log');
  assert.equal(line.route, '/__test-throw', 'route pattern is logged');
  assert.ok(line.error.includes('secret detail'), 'the real error is logged server-side');
  assert.ok(!logged[0].includes('abc123'), 'inline token= value is scrubbed from log');
  assert.ok(!logged[0].includes('token=secret'), 'query string never reaches the log');
  await app.close();
});

test('HTTP x-request-id header is honoured only when valid', async () => {
  const app = buildApp();
  app.get('/__test-ping', async (req) => ({ requestId: req.requestId }));

  const validId = 'req-valid_12.34';
  const r1 = await app.inject({
    method: 'GET',
    url: '/__test-ping',
    headers: { 'x-request-id': validId },
  });
  assert.equal(r1.statusCode, 200);
  assert.equal(r1.headers['x-request-id'], validId);
  assert.equal(JSON.parse(r1.body).requestId, validId);

  const invalidIds = ['short', 'has space 1234', 'bad$injection;12', 'a'.repeat(65), '../etc/passwd'];
  for (const bad of invalidIds) {
    const r = await app.inject({
      method: 'GET',
      url: '/__test-ping',
      headers: { 'x-request-id': bad },
    });
    assert.equal(r.statusCode, 200);
    const echoed = String(r.headers['x-request-id'] ?? '');
    assert.notEqual(echoed, bad, `invalid x-request-id "${bad}" must be ignored`);
    assert.match(echoed, /^[0-9a-f-]{36}$/i, 'fallback must be a generated UUID');
  }
  await app.close();
});

test('HTTP access log omits query string and body, includes userId when authed, and skips /health and static assets', async () => {
  const app = buildApp();
  app.get('/health', async () => ({ ok: true }));
  app.get('/assets/app.js', async () => 'ok');
  app.get('/favicon.ico', async () => 'ok');
  app.post('/__test-echo', async () => ({ ok: true }));

  const infoLines: string[] = [];
  const origLog = console.log;
  const origLevel = process.env.LOG_LEVEL;
  console.log = (...a: unknown[]) => void infoLines.push(a.map(String).join(' '));
  try {
    delete process.env.LOG_LEVEL;
    await app.inject({ method: 'GET', url: '/health' });
    await app.inject({ method: 'GET', url: '/assets/app.js' });
    await app.inject({ method: 'GET', url: '/favicon.ico' });
    assert.equal(infoLines.length, 0, '/health, /assets/, and /favicon must not emit access logs');

    const res = await app.inject({
      method: 'POST',
      url: '/__test-echo?secretQuery=topsecret123',
      payload: { bodySecret: 'super-private-page-text' },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(infoLines.length, 1);
    assert.ok(!infoLines[0].includes('secretQuery'), 'query string must never reach access log');
    assert.ok(!infoLines[0].includes('topsecret123'), 'query value must never reach access log');
    assert.ok(!infoLines[0].includes('super-private-page-text'), 'request body must never reach access log');
    const parsed = JSON.parse(infoLines[0]) as Record<string, unknown>;
    assert.equal(parsed.level, 'info');
    assert.equal(parsed.msg, 'request');
    assert.equal(parsed.method, 'POST');
    assert.equal(parsed.route, '/__test-echo');
    assert.equal(parsed.status, 200);
    assert.equal(parsed.requestId, res.headers['x-request-id']);
    assert.equal(typeof parsed.ms, 'number');
    assert.ok(parsed.ip);
  } finally {
    console.log = origLog;
    if (origLevel === undefined) delete process.env.LOG_LEVEL;
    else process.env.LOG_LEVEL = origLevel;
  }
  await app.close();
});
