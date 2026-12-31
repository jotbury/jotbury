import test from 'node:test';
import assert from 'node:assert';
import { buildApp } from '../src/app.ts';

// Proof that the security middleware is actually in force, not just declared.

test('rate limiting returns 429 once the per-IP cap is exceeded', async () => {
  const app = buildApp({ rateLimitMax: 5 });
  let saw429 = false;
  for (let i = 0; i < 8; i++) {
    const res = await app.inject({ method: 'GET', url: '/workspaces' });
    if (res.statusCode === 429) {
      saw429 = true;
      break;
    }
  }
  assert.ok(saw429, 'expected a 429 after exceeding the rate limit');
  await app.close();
});

test('security headers are set (helmet)', async () => {
  const app = buildApp();
  const res = await app.inject({ method: 'GET', url: '/workspaces' });
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.ok(res.headers['x-frame-options'], 'X-Frame-Options present');
  assert.ok(res.headers['content-security-policy'], 'CSP header present');
  await app.close();
});

test('CORS is locked by default (no cross-origin access)', async () => {
  const app = buildApp();
  const res = await app.inject({
    method: 'GET',
    url: '/workspaces',
    headers: { origin: 'http://evil.example.com' },
  });
  assert.equal(res.headers['access-control-allow-origin'], undefined, 'no ACAO header = cross-origin blocked');
  await app.close();
});

test('registration is closed by default (no open sign-up, no email enumeration)', async () => {
  const prevFlag = process.env.AUTH_ALLOW_REGISTRATION;
  const prevNode = process.env.NODE_ENV;
  const post = (app: ReturnType<typeof buildApp>) =>
    app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: { email: 'nobody@example.com', password: 'password123', name: 'Nope' },
    });
  try {
    // (a) Production default: flag unset, NODE_ENV=production -> 404 (the real default).
    delete process.env.AUTH_ALLOW_REGISTRATION;
    process.env.NODE_ENV = 'production';
    {
      const app = buildApp();
      const res = await post(app);
      assert.equal(res.statusCode, 404, `production default must 404, got ${res.statusCode}`);
      await app.close();
    }
    // (b) Explicit flag=false -> 404 (forced closed in any mode).
    process.env.AUTH_ALLOW_REGISTRATION = 'false';
    {
      const app = buildApp();
      const res = await post(app);
      assert.equal(res.statusCode, 404, `flag=false must 404, got ${res.statusCode}`);
      await app.close();
    }
    // (c) flag=true -> the gate is open: an invalid payload reaches validation (400), not the 404.
    process.env.AUTH_ALLOW_REGISTRATION = 'true';
    {
      const app = buildApp();
      const res = await app.inject({
        method: 'POST',
        url: '/auth/register',
        payload: { email: 'not-an-email', password: 'short', name: '' },
      });
      assert.equal(res.statusCode, 400, `flag=true must open the gate (400, not 404), got ${res.statusCode}`);
      await app.close();
    }
  } finally {
    if (prevFlag === undefined) delete process.env.AUTH_ALLOW_REGISTRATION;
    else process.env.AUTH_ALLOW_REGISTRATION = prevFlag;
    if (prevNode === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNode;
  }
});
