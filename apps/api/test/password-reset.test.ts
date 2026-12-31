import { createHash } from 'node:crypto';
import { test, before, after, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import argon2 from 'argon2';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import {
  ResetTokenInvalidError,
  processForgotPassword,
  resetPassword,
  resetPasswordResetRateLimiters,
} from '../src/auth/service.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import { flushMailJobs } from '../src/mail/notify.ts';
import { decodeQuotedPrintable, startFakeSmtp, type FakeSmtpServer } from './fake-smtp.ts';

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

function configureFakeSmtpEnv(smtp: FakeSmtpServer): void {
  clearMailEnv();
  process.env.MAIL_HOST = smtp.host;
  process.env.MAIL_PORT = String(smtp.port);
  process.env.MAIL_SECURE = 'false';
  process.env.MAIL_INSECURE_TEST = 'true';
  process.env.MAIL_USER = 'jotbury-no-reply@example.com';
  process.env.MAIL_PASSWORD = 'smtp-secret-password-reset-test';
  process.env.PUBLIC_BASE_URL = 'https://jotbury.example.com';
}

function extractTextAndHtml(rawBody: string): { text: string; html: string } {
  const textIdx = rawBody.search(/content-type:\s*text\/plain/i);
  const htmlIdx = rawBody.search(/content-type:\s*text\/html/i);
  assert.ok(textIdx !== -1, 'text/plain part present');
  assert.ok(htmlIdx !== -1, 'text/html part present');

  const slicePart = (startIdx: number): string => {
    const afterHeader = rawBody.slice(startIdx);
    const sep = afterHeader.indexOf('\r\n\r\n');
    assert.ok(sep !== -1, 'MIME part has body');
    const bodyAndAfter = afterHeader.slice(sep + 4);
    const nextBoundary = bodyAndAfter.search(/\r\n--/);
    const rawPart = nextBoundary === -1 ? bodyAndAfter : bodyAndAfter.slice(0, nextBoundary);
    return decodeQuotedPrintable(rawPart);
  };

  return {
    text: slicePart(textIdx),
    html: slicePart(htmlIdx),
  };
}

function extractResetTokenFromText(text: string, baseUrl = 'https://jotbury.example.com'): string {
  const prefix = `${baseUrl}/reset-password#token=`;
  const idx = text.indexOf(prefix);
  assert.ok(idx !== -1, `reset link starting with ${prefix} must be present`);
  const after = text.slice(idx + prefix.length);
  const match = after.match(/^([A-Za-z0-9_-]+)/);
  assert.ok(match && match[1].length >= 32, 'reset token present in fragment');
  return match[1];
}

async function waitForMessages(smtp: FakeSmtpServer, expectedCount: number, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (smtp.messages.length < expectedCount && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(smtp.messages.length, expectedCount, `expected ${expectedCount} SMTP message(s)`);
}

// Registering a user also sends a welcome mail through the same mail env, and that mail races the
// reset mail these tests count. Registration therefore waits for its own mail to land, then forgets it.
let activeSmtp: FakeSmtpServer | null = null;
async function startSmtp(): Promise<FakeSmtpServer> {
  activeSmtp = await startFakeSmtp();
  return activeSmtp;
}

async function getClosedPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => resolve(port));
    });
    s.once('error', reject);
  });
}

async function registerUser(
  app: App,
  name: string,
): Promise<{ accessToken: string; refreshToken: string; userId: string; email: string }> {
  const email = `pwreset-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, password: 'initial-password-123', name },
  });
  assert.equal(reg.statusCode, 200, `register failed: ${reg.body}`);
  const body = JSON.parse(reg.body) as {
    accessToken: string;
    refreshToken: string;
    user: { id: string };
  };
  await flushMailJobs();
  if (activeSmtp) activeSmtp.messages.length = 0;
  return {
    accessToken: body.accessToken,
    refreshToken: body.refreshToken,
    userId: body.user.id,
    email,
  };
}

let app: App;
let superC: pg.Client;

before(async () => {
  app = buildApp();
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
});

beforeEach(() => {
  resetPasswordResetRateLimiters();
});

after(async () => {
  await app?.close();
  await superC?.end();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
});

test('forgot-password: identical 200 for existing, non-existing, malformed, unconfigured, and closed SMTP', async () => {
  const envSnap = saveEnv();
  const smtp = await startSmtp();
  try {
    configureFakeSmtpEnv(smtp);
    const user = await registerUser(app, 'Forgot User');

    const existingRes = await app.inject({
      method: 'POST',
      url: '/api/auth/forgot-password',
      remoteAddress: '127.0.0.1',
      headers: { 'cf-connecting-ip': '203.0.113.10' },
      payload: { email: user.email },
    });
    assert.equal(existingRes.statusCode, 200);
    assert.equal(existingRes.body, JSON.stringify({ ok: true }));

    await waitForMessages(smtp, 1);
    const { text, html } = extractTextAndHtml(smtp.messages[0].body);
    assert.deepEqual(smtp.messages[0].rcptTo, [user.email]);
    const token = extractResetTokenFromText(text);
    assert.ok(html.includes(`https://jotbury.example.com/reset-password#token=${token}`));
    assert.ok(!existingRes.body.includes(token), 'token never in HTTP response');

    // Non-existing email: identical 200, resolves cleanly, sends no mail.
    const unknownRes = await app.inject({
      method: 'POST',
      url: '/api/auth/forgot-password',
      remoteAddress: '127.0.0.1',
      headers: { 'cf-connecting-ip': '203.0.113.11' },
      payload: { email: 'nobody-here-999@example.com' },
    });
    assert.equal(unknownRes.statusCode, 200);
    assert.equal(unknownRes.body, existingRes.body);
    await processForgotPassword('nobody-here-999@example.com', '203.0.113.12');
    assert.equal(smtp.messages.length, 1);

    // Malformed email: identical 200 (never 400).
    const malformedRes = await app.inject({
      method: 'POST',
      url: '/api/auth/forgot-password',
      remoteAddress: '127.0.0.1',
      headers: { 'cf-connecting-ip': '203.0.113.13' },
      payload: { email: 'not-an-email' },
    });
    assert.equal(malformedRes.statusCode, 200);
    assert.equal(malformedRes.body, existingRes.body);
    assert.equal(smtp.messages.length, 1);

    // Mail not configured: identical 200, sends nothing.
    clearMailEnv();
    const unconfiguredRes = await app.inject({
      method: 'POST',
      url: '/api/auth/forgot-password',
      remoteAddress: '127.0.0.1',
      headers: { 'cf-connecting-ip': '203.0.113.14' },
      payload: { email: user.email },
    });
    assert.equal(unconfiguredRes.statusCode, 200);
    assert.equal(unconfiguredRes.body, existingRes.body);
    await processForgotPassword(user.email, '203.0.113.15');
    assert.equal(smtp.messages.length, 1);

    // Closed SMTP port: identical 200, detached work never rejects.
    const closedPort = await getClosedPort();
    process.env.MAIL_HOST = '127.0.0.1';
    process.env.MAIL_PORT = String(closedPort);
    process.env.MAIL_SECURE = 'false';
    process.env.MAIL_INSECURE_TEST = 'true';
    process.env.PUBLIC_BASE_URL = 'https://jotbury.example.com';
    const closedRes = await app.inject({
      method: 'POST',
      url: '/api/auth/forgot-password',
      remoteAddress: '127.0.0.1',
      headers: { 'cf-connecting-ip': '203.0.113.16' },
      payload: { email: user.email },
    });
    assert.equal(closedRes.statusCode, 200);
    assert.equal(closedRes.body, existingRes.body);
    await processForgotPassword(user.email, '203.0.113.17');
  } finally {
    // Detached mail jobs from the route read the mail env when they run: let them finish first, or one
    // can fire into the next test's fake SMTP server and add a stray message.
    await flushMailJobs();
    await smtp.close();
    restoreEnv(envSnap);
  }
});

test('password_reset_tokens stores only SHA-256 hash and denies notion_test_user / user-identity access', async () => {
  const envSnap = saveEnv();
  const smtp = await startSmtp();
  try {
    configureFakeSmtpEnv(smtp);
    const user = await registerUser(app, 'Hash RLS User');

    await processForgotPassword(user.email, '203.0.113.20');
    await waitForMessages(smtp, 1);
    const { text } = extractTextAndHtml(smtp.messages[0].body);
    const rawToken = extractResetTokenFromText(text);
    const expectedHash = createHash('sha256').update(rawToken).digest('hex');

    const rows = await superC.query<{
      id: string;
      user_id: string;
      token_hash: string;
      expires_at: Date;
      used_at: Date | null;
      created_at: Date;
    }>(`SELECT id, user_id, token_hash, expires_at, used_at, created_at FROM password_reset_tokens WHERE user_id = $1`, [
      user.userId,
    ]);
    assert.equal(rows.rows.length, 1);
    const row = rows.rows[0];
    assert.equal(row.token_hash, expectedHash);
    assert.notEqual(row.token_hash, rawToken);
    for (const val of Object.values(row)) {
      if (typeof val === 'string') {
        assert.ok(!val.includes(rawToken), 'raw token must not appear in any column');
      }
    }

    // Request-handler role (no identity) cannot SELECT/INSERT/UPDATE.
    await assert.rejects(() => appUserPrisma.$queryRawUnsafe(`SELECT id FROM password_reset_tokens`));
    await assert.rejects(() =>
      appUserPrisma.$executeRawUnsafe(
        `INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at) VALUES ('x', $1, 'h', now())`,
        user.userId,
      ),
    );
    await assert.rejects(() =>
      appUserPrisma.$executeRawUnsafe(`UPDATE password_reset_tokens SET used_at = now() WHERE id = $1`, row.id),
    );

    // Request-handler role WITH user identity still cannot SELECT/INSERT/UPDATE.
    await assert.rejects(() =>
      withIdentity(user.userId, (tx) => tx.$queryRawUnsafe(`SELECT id FROM password_reset_tokens`)),
    );
    await assert.rejects(() =>
      withIdentity(user.userId, (tx) =>
        tx.$executeRawUnsafe(
          `INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at) VALUES ('x2', $1, 'h2', now())`,
          user.userId,
        ),
      ),
    );
    await assert.rejects(() =>
      withIdentity(user.userId, (tx) =>
        tx.$executeRawUnsafe(`UPDATE password_reset_tokens SET used_at = now() WHERE id = $1`, row.id),
      ),
    );
  } finally {
    // Detached mail jobs from the route read the mail env when they run: let them finish first, or one
    // can fire into the next test's fake SMTP server and add a stray message.
    await flushMailJobs();
    await smtp.close();
    restoreEnv(envSnap);
  }
});

test('reset-password: success, replay, expiry, unknown, weak password, supersede, and cross-user isolation', async () => {
  const envSnap = saveEnv();
  const smtp = await startSmtp();
  try {
    configureFakeSmtpEnv(smtp);
    const userA = await registerUser(app, 'User A');
    const userB = await registerUser(app, 'User B');
    await superC.query(`UPDATE users SET must_change_password = true WHERE id = $1`, [userA.userId]);

    // Unknown token -> generic 400.
    const unknownRes = await app.inject({
      method: 'POST',
      url: '/api/auth/reset-password',
      remoteAddress: '127.0.0.1',
      headers: { 'cf-connecting-ip': '203.0.113.30' },
      payload: { token: 'unknown-token-value-that-does-not-exist', newPassword: 'new-password-456' },
    });
    assert.equal(unknownRes.statusCode, 400);
    assert.equal(unknownRes.body, JSON.stringify({ error: 'invalid or expired link' }));

    // Request first token for User A.
    await processForgotPassword(userA.email, '203.0.113.31');
    await waitForMessages(smtp, 1);
    const token1 = extractResetTokenFromText(extractTextAndHtml(smtp.messages[0].body).text);

    // Second forgot request invalidates first token.
    await processForgotPassword(userA.email, '203.0.113.32');
    await waitForMessages(smtp, 2);
    const token2 = extractResetTokenFromText(extractTextAndHtml(smtp.messages[1].body).text);
    assert.notEqual(token1, token2);

    const oldTokenRes = await app.inject({
      method: 'POST',
      url: '/api/auth/reset-password',
      remoteAddress: '127.0.0.1',
      headers: { 'cf-connecting-ip': '203.0.113.33' },
      payload: { token: token1, newPassword: 'new-password-456' },
    });
    assert.equal(oldTokenRes.statusCode, 400);
    assert.equal(oldTokenRes.body, unknownRes.body);

    // Weak password is rejected without consuming token2.
    const weakRes = await app.inject({
      method: 'POST',
      url: '/api/auth/reset-password',
      remoteAddress: '127.0.0.1',
      headers: { 'cf-connecting-ip': '203.0.113.34' },
      payload: { token: token2, newPassword: 'short' },
    });
    assert.equal(weakRes.statusCode, 400);

    // Valid reset with token2 -> 200 { ok: true }, no tokens returned.
    smtp.clear();
    const okRes = await app.inject({
      method: 'POST',
      url: '/api/auth/reset-password',
      remoteAddress: '127.0.0.1',
      headers: { 'cf-connecting-ip': '203.0.113.35' },
      payload: { token: token2, newPassword: 'new-password-456' },
    });
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.body, JSON.stringify({ ok: true }));

    // Sends password_changed security mail.
    assert.equal(smtp.messages.length, 1);
    assert.deepEqual(smtp.messages[0].rcptTo, [userA.email]);
    assert.equal(smtp.messages[0].headers.subject, 'Your Jotbury password was changed');

    // Old password fails, new password works, mustChangePassword cleared.
    const oldLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: userA.email, password: 'initial-password-123' },
    });
    assert.equal(oldLogin.statusCode, 401);

    const newLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: userA.email, password: 'new-password-456' },
    });
    assert.equal(newLogin.statusCode, 200);
    assert.equal((JSON.parse(newLogin.body) as { user: { mustChangePassword: boolean } }).user.mustChangePassword, false);

    // Prior refresh token of User A is revoked.
    const refreshRes = await app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: userA.refreshToken },
    });
    assert.equal(refreshRes.statusCode, 401);

    // User B's password is unchanged (token of User A cannot change User B).
    const userBLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: userB.email, password: 'initial-password-123' },
    });
    assert.equal(userBLogin.statusCode, 200);

    // Replay of token2 fails with identical generic 400.
    const replayRes = await app.inject({
      method: 'POST',
      url: '/api/auth/reset-password',
      remoteAddress: '127.0.0.1',
      headers: { 'cf-connecting-ip': '203.0.113.36' },
      payload: { token: token2, newPassword: 'another-password-789' },
    });
    assert.equal(replayRes.statusCode, 400);
    assert.equal(replayRes.body, unknownRes.body);

    // Expired token fails with identical generic 400.
    smtp.clear();
    await processForgotPassword(userA.email, '203.0.113.37');
    await waitForMessages(smtp, 1);
    const token3 = extractResetTokenFromText(extractTextAndHtml(smtp.messages[0].body).text);
    const token3Hash = createHash('sha256').update(token3).digest('hex');
    await superC.query(`UPDATE password_reset_tokens SET expires_at = now() - interval '1 minute' WHERE token_hash = $1`, [
      token3Hash,
    ]);

    const expiredRes = await app.inject({
      method: 'POST',
      url: '/api/auth/reset-password',
      remoteAddress: '127.0.0.1',
      headers: { 'cf-connecting-ip': '203.0.113.38' },
      payload: { token: token3, newPassword: 'another-password-789' },
    });
    assert.equal(expiredRes.statusCode, 400);
    assert.equal(expiredRes.body, unknownRes.body);
  } finally {
    // Detached mail jobs from the route read the mail env when they run: let them finish first, or one
    // can fire into the next test's fake SMTP server and add a stray message.
    await flushMailJobs();
    await smtp.close();
    restoreEnv(envSnap);
  }
});

test('rate limits: 4th user request sends no mail, 11th IP forgot is silent, 11th IP reset returns 429', async () => {
  const envSnap = saveEnv();
  const smtp = await startSmtp();
  try {
    configureFakeSmtpEnv(smtp);
    const user = await registerUser(app, 'Rate Limit User');

    // 3 mails per user per hour (using distinct IPs so IP limit does not trigger first).
    for (let i = 0; i < 3; i++) {
      await processForgotPassword(user.email, `203.0.113.${50 + i}`);
    }
    await waitForMessages(smtp, 3);

    // 4th request for same user inside an hour: still 200, no 4th mail.
    const fourthRes = await app.inject({
      method: 'POST',
      url: '/api/auth/forgot-password',
      remoteAddress: '127.0.0.1',
      headers: { 'cf-connecting-ip': '203.0.113.55' },
      payload: { email: user.email },
    });
    assert.equal(fourthRes.statusCode, 200);
    assert.equal(fourthRes.body, JSON.stringify({ ok: true }));
    await processForgotPassword(user.email, '203.0.113.56');
    assert.equal(smtp.messages.length, 3);

    // 10 forgot requests per client IP per hour; 11th is silent (still 200, no mail).
    const otherUser = await registerUser(app, 'IP Limit User');
    smtp.clear();
    for (let i = 0; i < 10; i++) {
      await processForgotPassword('nobody-ip-limit@example.com', '203.0.113.80');
    }
    const eleventhForgot = await app.inject({
      method: 'POST',
      url: '/api/auth/forgot-password',
      remoteAddress: '127.0.0.1',
      headers: { 'cf-connecting-ip': '203.0.113.80' },
      payload: { email: otherUser.email },
    });
    assert.equal(eleventhForgot.statusCode, 200);
    assert.equal(eleventhForgot.body, JSON.stringify({ ok: true }));
    await processForgotPassword(otherUser.email, '203.0.113.80');
    assert.equal(smtp.messages.length, 0);

    // Over IPv6 all addresses of a /64 count together, and another /64 for itself.
    for (let i = 0; i < 10; i++) {
      await processForgotPassword('nobody-ip-limit@example.com', `2001:db8:0:1:${i}::1`);
    }
    await processForgotPassword(otherUser.email, '2001:db8:0:1:ffff::1');
    assert.equal(smtp.messages.length, 0);
    await processForgotPassword(otherUser.email, '2001:db8:0:2::1');
    assert.equal(smtp.messages.length, 1);

    // 10 reset attempts per client IP per hour; 11th gets 429.
    for (let i = 0; i < 10; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/reset-password',
        remoteAddress: '127.0.0.1',
        headers: { 'cf-connecting-ip': '203.0.113.90' },
        payload: { token: 'nonexistent-token', newPassword: 'valid-password-123' },
      });
      assert.equal(res.statusCode, 400);
    }
    const eleventhReset = await app.inject({
      method: 'POST',
      url: '/api/auth/reset-password',
      remoteAddress: '127.0.0.1',
      headers: { 'cf-connecting-ip': '203.0.113.90' },
      payload: { token: 'nonexistent-token', newPassword: 'valid-password-123' },
    });
    assert.equal(eleventhReset.statusCode, 429);
  } finally {
    // Detached mail jobs from the route read the mail env when they run: let them finish first, or one
    // can fire into the next test's fake SMTP server and add a stray message.
    await flushMailJobs();
    await smtp.close();
    restoreEnv(envSnap);
  }
});

test('processForgotPassword: 8 parallel calls for one user create exactly 3 tokens (1 unused) and send 3 mails', async () => {
  const envSnap = saveEnv();
  const smtp = await startSmtp();
  try {
    configureFakeSmtpEnv(smtp);
    const user = await registerUser(app, 'Parallel Reset User');

    await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        processForgotPassword(user.email, `203.0.113.${120 + i}`),
      ),
    );

    await waitForMessages(smtp, 3);
    assert.equal(smtp.messages.length, 3);

    const rows = await superC.query<{ id: string; used_at: Date | null }>(
      `SELECT id, used_at FROM password_reset_tokens WHERE user_id = $1`,
      [user.userId],
    );
    assert.equal(rows.rows.length, 3, 'at most 3 tokens created');
    assert.equal(
      rows.rows.filter((r) => r.used_at === null).length,
      1,
      'exactly 1 token remains unused',
    );
  } finally {
    // Detached mail jobs from the route read the mail env when they run: let them finish first, or one
    // can fire into the next test's fake SMTP server and add a stray message.
    await flushMailJobs();
    await smtp.close();
    restoreEnv(envSnap);
  }
});

test('resetPassword does not call hashPassword for an unknown token', async () => {
  const hashSpy = mock.method(argon2, 'hash');
  try {
    await assert.rejects(
      () => resetPassword('unknown-token-that-does-not-exist-999', 'valid-password-123'),
      ResetTokenInvalidError,
    );
    assert.equal(hashSpy.mock.callCount(), 0, 'hashPassword must not run before token lookup');
  } finally {
    hashSpy.mock.restore();
  }
});
