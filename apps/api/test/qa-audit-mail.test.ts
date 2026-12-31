// Jotbury — QA1 adversarial integration tests: audit log, client-errors, and outbound mail.
//
// Probes audit log tamper resistance, client-errors scrubbing and limits,
// mail rate-limit atomicity, header injection/HTML escaping, outbox privacy,
// and outbox SECURITY DEFINER tenant isolation. Tests titled "BUG:" assert
// the intended security invariant and are expected to FAIL today.

import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import { audit, AUDIT_ACTIONS } from '../src/audit.ts';
import { MailInputError, sendMail } from '../src/mail/mailer.ts';
import { hashRecipient } from '../src/mail/outbox.ts';
import { decodeQuotedPrintable, startFakeSmtp } from './fake-smtp.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

type App = ReturnType<typeof buildApp>;

interface Actor {
  userId: string;
  email: string;
  token: string;
  workspaceId: string;
}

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

function saveMailEnv(): Record<string, string | undefined> {
  const snap: Record<string, string | undefined> = {};
  for (const k of MAIL_ENV_KEYS) snap[k] = process.env[k];
  return snap;
}

function restoreMailEnv(snap: Record<string, string | undefined>): void {
  for (const k of MAIL_ENV_KEYS) {
    if (snap[k] === undefined) delete process.env[k];
    else process.env[k] = snap[k];
  }
}

function clearMailEnv(): void {
  for (const k of MAIL_ENV_KEYS) delete process.env[k];
}

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

function extractHtmlPart(rawBody: string): string {
  const idx = rawBody.search(/content-type:\s*text\/html/i);
  assert.ok(idx !== -1, 'text/html part present');
  const afterHeader = rawBody.slice(idx);
  const sep = afterHeader.indexOf('\r\n\r\n');
  assert.ok(sep !== -1, 'text/html part has body');
  return decodeQuotedPrintable(afterHeader.slice(sep + 4));
}

async function registerActor(app: App, label: string, name?: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const email = `qaam-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123!', name: name ?? `QAAM ${label}` },
  });
  assert.equal(reg.statusCode, 200, `register ${label}: ${reg.body}`);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const wsRes = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) });
  assert.equal(wsRes.statusCode, 200, `list workspaces ${label}: ${wsRes.body}`);
  const workspaces = JSON.parse(wsRes.body) as { id: string }[];
  return {
    userId: body.user.id,
    email,
    token: body.accessToken,
    workspaceId: workspaces[0].id,
  };
}

let app: App;
let superC: pg.Client;

before(async () => {
  app = buildApp();
  await app.ready();
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
});

after(async () => {
  await app?.close();
  await superC?.end();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

test('BUG: viewer cannot INSERT forged audit_log rows with arbitrary actor/action via raw withIdentity SQL', async () => {
  const owner = await registerActor(app, 'aud-forge-owner');
  const viewer = await registerActor(app, 'aud-forge-viewer');
  const ws = owner.workspaceId;

  const inv = await app.inject({
    method: 'POST',
    url: '/invites',
    headers: auth(owner.token),
    payload: { workspaceId: ws, email: viewer.email, role: 'viewer' },
  });
  assert.equal(inv.statusCode, 200, inv.body);
  const token = await mailedInviteToken(inv);
  const acc = await app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: auth(viewer.token),
    payload: { token },
  });
  assert.equal(acc.statusCode, 200, acc.body);

  // Viewer attempts to forge an audit row blaming the owner for an arbitrary action.
  const forgedReqId = `forged-${crypto.randomUUID().slice(0, 12)}`;
  await assert.rejects(
    () =>
      withIdentity(viewer.userId, (tx) =>
        tx.$executeRawUnsafe(
          `INSERT INTO audit_log (id, workspace_id, actor_user_id, actor_kind, action, request_id, meta)
           VALUES ($1, $2, $3, 'user', 'workspace.delete', $4, '{}'::jsonb)`,
          crypto.randomUUID(),
          ws,
          owner.userId,
          forgedReqId,
        ),
      ),
    /row-level security|permission denied|42501/i,
    'viewer must not be able to INSERT forged audit_log rows with arbitrary actor/action',
  );
});

test('audit_log UPDATE and DELETE refused for app role; auth role cannot SELECT, UPDATE, or DELETE', async () => {
  const owner = await registerActor(app, 'aud-imm-owner');
  const reqId = `imm-${crypto.randomUUID().slice(0, 12)}`;
  await audit({
    workspaceId: owner.workspaceId,
    actorUserId: owner.userId,
    action: AUDIT_ACTIONS.PAGE_CREATE,
    requestId: reqId,
  });

  const seeded = await superC.query<{ id: string }>(`SELECT id FROM audit_log WHERE request_id = $1`, [reqId]);
  assert.equal(seeded.rows.length, 1);
  const rowId = seeded.rows[0].id;

  await assert.rejects(
    () =>
      withIdentity(owner.userId, (tx) =>
        tx.$executeRawUnsafe(`UPDATE audit_log SET action = 'forged' WHERE id = $1`, rowId),
      ),
    /permission denied/i,
    'app role UPDATE on audit_log must fail',
  );

  await assert.rejects(
    () =>
      withIdentity(owner.userId, (tx) =>
        tx.$executeRawUnsafe(`DELETE FROM audit_log WHERE id = $1`, rowId),
      ),
    /permission denied/i,
    'app role DELETE on audit_log must fail',
  );

  await assert.rejects(
    () => appAuthPrisma.$queryRawUnsafe(`SELECT id FROM audit_log LIMIT 1`),
    /permission denied/i,
    'auth role SELECT on audit_log must fail',
  );

  await assert.rejects(
    () => appAuthPrisma.$executeRawUnsafe(`UPDATE audit_log SET action = 'forged' WHERE id = $1`, rowId),
    /permission denied/i,
    'auth role UPDATE on audit_log must fail',
  );

  await assert.rejects(
    () => appAuthPrisma.$executeRawUnsafe(`DELETE FROM audit_log WHERE id = $1`, rowId),
    /permission denied/i,
    'auth role DELETE on audit_log must fail',
  );
});

test('POST /client-errors rejects oversized body, strips nested junk, neutralises unicode control chars and URL header injection', async () => {
  const localApp = buildApp({ rateLimitMax: 200 });
  const warnLines: string[] = [];
  const origWarn = console.warn;
  const origLevel = process.env.LOG_LEVEL;
  console.warn = (...a: unknown[]) => void warnLines.push(a.map(String).join(' '));

  try {
    delete process.env.LOG_LEVEL;

    // 1) Oversized body (> 8 KB) -> 413 or 400.
    const oversized = await localApp.inject({
      method: 'POST',
      url: '/client-errors',
      payload: { message: 'big', stack: 'x'.repeat(10_000) },
    });
    assert.ok(
      oversized.statusCode === 413 || oversized.statusCode === 400,
      `oversized body expected 413/400, got ${oversized.statusCode}`,
    );

    // 2) Nested junk as message -> 400.
    const badType = await localApp.inject({
      method: 'POST',
      url: '/client-errors',
      payload: { message: { nested: { junk: [1, 2, 3] } } },
    });
    assert.equal(badType.statusCode, 400, 'non-string nested message must be 400');

    // 3) Extra nested junk alongside valid fields -> accepted (204) but junk stripped from log.
    warnLines.length = 0;
    const withJunk = await localApp.inject({
      method: 'POST',
      url: '/client-errors',
      payload: {
        message: 'valid message',
        nestedJunk: { deep: { secretMarker: 'JUNK_SHOULD_NOT_APPEAR' } },
      },
    });
    assert.equal(withJunk.statusCode, 204);
    assert.equal(warnLines.length, 1);
    assert.equal(warnLines[0].includes('JUNK_SHOULD_NOT_APPEAR'), false, 'extra nested junk must not be logged');

    // 4) Unicode control characters + header injection in url field.
    warnLines.length = 0;
    const ctrlRes = await localApp.inject({
      method: 'POST',
      url: '/client-errors',
      payload: {
        message: 'err\u0000\u001b[31mred\r\nInjected: yes\u007f',
        stack: 'at f()\u0000\u0007\nline2',
        url: 'https://jotbury.example.com/pages/123\r\nX-Injected: evil\r\nSet-Cookie: a=b?secret=1',
      },
    });
    assert.equal(ctrlRes.statusCode, 204);
    assert.equal(ctrlRes.headers['x-injected'], undefined, 'no injected header in response');
    assert.equal(ctrlRes.headers['set-cookie'], undefined, 'no injected set-cookie in response');
    assert.equal(warnLines.length, 1);
    assert.equal(/[\r\n]/.test(warnLines[0]), false, 'log line must be single-line');
    const parsed = JSON.parse(warnLines[0]) as { message: string; url: string; stack: string[] };
    assert.equal(/[\x00-\x1f\x7f]/.test(parsed.message), false, 'message must contain no control chars');
    assert.equal(/[\x00-\x1f\x7f]/.test(parsed.url), false, 'url must contain no control chars');
    assert.equal(parsed.url.includes('X-Injected'), false, 'header injection after CRLF must be stripped from url');
    assert.equal(parsed.url.includes('secret=1'), false, 'query string must be stripped from url');
    for (const frame of parsed.stack) {
      assert.equal(/[\x00-\x1f\x7f]/.test(frame), false, 'stack frame must contain no control chars');
    }
  } finally {
    console.warn = origWarn;
    if (origLevel === undefined) delete process.env.LOG_LEVEL;
    else process.env.LOG_LEVEL = origLevel;
    await localApp.close();
  }
});

test('POST /client-errors enforces per-IP rate limit (hits 429 well within 200 req/min)', async () => {
  const localApp = buildApp({ rateLimitMax: 200 });
  const warnMock = mock.method(console, 'warn', () => {});
  try {
    let first429At = -1;
    for (let i = 1; i <= 205; i++) {
      const res = await localApp.inject({
        method: 'POST',
        url: '/client-errors',
        payload: { message: `burst ${i}` },
      });
      if (res.statusCode === 429) {
        first429At = i;
        break;
      }
    }
    assert.ok(first429At > 0 && first429At <= 201, `expected 429 within 200 req/min, got first429At=${first429At}`);
  } finally {
    warnMock.mock.restore();
    await localApp.close();
  }
});

test('client-errors and access logs never contain a bearer token, JWT-like string, email, or password=', async () => {
  const localApp = buildApp({ rateLimitMax: 200 });
  const warnLines: string[] = [];
  const infoLines: string[] = [];
  const origWarn = console.warn;
  const origLog = console.log;
  const origLevel = process.env.LOG_LEVEL;
  console.warn = (...a: unknown[]) => void warnLines.push(a.map(String).join(' '));
  console.log = (...a: unknown[]) => void infoLines.push(a.map(String).join(' '));

  const bearerSecret = 'SuperSecretBearerTok999';
  const jwtLike = ['eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9', 'eyJzdWIiOiJ1c2VyMTIzIn0', 'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'].join('.');
  const emailSecret = 'person1@example.com';
  const passwordKv = 'password=UltraSecretPass42!';

  try {
    delete process.env.LOG_LEVEL;

    const res = await localApp.inject({
      method: 'POST',
      url: `/client-errors?password=QueryPass99&email=${encodeURIComponent(emailSecret)}`,
      headers: {
        authorization: `Bearer ${bearerSecret}`,
      },
      payload: {
        message: `Failed: Bearer ${bearerSecret} jwt=${jwtLike} ${emailSecret} ${passwordKv}`,
        stack: `at login (auth.ts:1:1) Bearer ${bearerSecret} ${jwtLike} ${emailSecret} ${passwordKv}`,
        url: `/pages/abc?token=${jwtLike}&${passwordKv}`,
      },
    });
    assert.equal(res.statusCode, 204);

    const allLogs = [...warnLines, ...infoLines].join('\n');
    assert.ok(allLogs.length > 0, 'expected log lines to be captured');
    assert.equal(allLogs.includes(bearerSecret), false, 'logs must never contain bearer token');
    assert.equal(allLogs.includes(jwtLike), false, 'logs must never contain JWT-like string');
    assert.equal(allLogs.includes(emailSecret), false, 'logs must never contain email address');
    assert.equal(allLogs.includes('UltraSecretPass42!'), false, 'logs must never contain password= value');
    assert.equal(allLogs.includes('QueryPass99'), false, 'logs must never contain query password');
    assert.equal(/password=/i.test(allLogs), false, 'logs must never contain raw password=');
  } finally {
    console.warn = origWarn;
    console.log = origLog;
    if (origLevel === undefined) delete process.env.LOG_LEVEL;
    else process.env.LOG_LEVEL = origLevel;
    await localApp.close();
  }
});

test('BUG: parallel invite sends (Promise.all of 20) must not exceed the per-recipient rate limit', async () => {
  const envSnap = saveMailEnv();
  const smtp = await startFakeSmtp();
  const errMock = mock.method(console, 'error', () => {});

  try {
    clearMailEnv();
    process.env.MAIL_HOST = smtp.host;
    process.env.MAIL_PORT = String(smtp.port);
    process.env.MAIL_SECURE = 'false';
    process.env.MAIL_INSECURE_TEST = 'true';
    process.env.PUBLIC_BASE_URL = 'https://jotbury.example.com';

    const owner = await registerActor(app, 'mail-race-owner');
    const targetEmail = `race-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}@example.com`;

    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        app.inject({
          method: 'POST',
          url: '/invites',
          headers: auth(owner.token),
          payload: { workspaceId: owner.workspaceId, email: targetEmail, role: 'viewer' },
        }),
      ),
    );

    for (const r of responses) {
      assert.equal(r.statusCode, 200, r.body);
    }

    const sentCount = responses.filter((r) => (JSON.parse(r.body) as { emailSent: boolean }).emailSent).length;
    assert.ok(
      smtp.messages.length <= 5,
      `per-recipient limit is 5/hour, but parallel sends delivered ${smtp.messages.length} messages (emailSent=${sentCount})`,
    );
  } finally {
    errMock.mock.restore();
    await smtp.close();
    restoreMailEnv(envSnap);
  }
});

test('mail blocks header injection via CR/LF and %0d%0a in names, escapes HTML, and rejects display-name recipient tricks', async () => {
  const envSnap = saveMailEnv();
  const smtp = await startFakeSmtp();

  try {
    clearMailEnv();
    process.env.MAIL_HOST = smtp.host;
    process.env.MAIL_PORT = String(smtp.port);
    process.env.MAIL_SECURE = 'false';
    process.env.MAIL_INSECURE_TEST = 'true';
    process.env.PUBLIC_BASE_URL = 'https://jotbury.example.com';

    const hostileName = 'Mallory <script>alert(1)</script>\r\nBcc: evil1@attacker.test%0d%0aCc: evil2@attacker.test';
    const owner = await registerActor(app, 'mail-hdr-owner', hostileName);
    await superC.query(`UPDATE workspaces SET name = $1 WHERE id = $2`, [
      'WS "><svg onload=alert(1)>\r\nX-Injected: pwned\nBcc: evil3@attacker.test',
      owner.workspaceId,
    ]);

    const invitee = `hdr-target-${Date.now().toString(36)}@example.com`;
    const res = await app.inject({
      method: 'POST',
      url: '/invites',
      headers: auth(owner.token),
      payload: { workspaceId: owner.workspaceId, email: invitee, role: 'editor' },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(smtp.messages.length, 1);

    const msg = smtp.messages[0];
    assert.deepEqual(msg.rcptTo, [invitee]);
    assert.equal(msg.headers.bcc, undefined, 'no injected Bcc header');
    assert.equal(msg.headers.cc, undefined, 'no injected Cc header');
    assert.equal(msg.headers['x-injected'], undefined, 'no injected X-Injected header');
    assert.ok(!/[\r\n]/.test(msg.headers.subject ?? ''), 'subject must not contain CR/LF');

    const htmlPart = extractHtmlPart(msg.body);
    assert.equal(htmlPart.includes('<script>'), false, 'raw <script> must be escaped');
    assert.equal(htmlPart.includes('<svg'), false, 'raw <svg> must be escaped');
    assert.ok(htmlPart.includes('&lt;script&gt;'), 'escaped script tag present');
    assert.ok(htmlPart.includes('&quot;&gt;&lt;svg'), 'escaped svg tag present');

    // Display-name tricks and CRLF in recipient addresses must be rejected by both route and sendMail.
    const badRecipients = [
      '"a@b.c" <x@y.z>',
      'Alice <alice@example.com>',
      'victim@example.com\r\nBcc: evil@example.com',
      'a@example.com, b@example.com',
    ];
    for (const bad of badRecipients) {
      const apiRes = await app.inject({
        method: 'POST',
        url: '/invites',
        headers: auth(owner.token),
        payload: { workspaceId: owner.workspaceId, email: bad, role: 'viewer' },
      });
      assert.equal(apiRes.statusCode, 400, `POST /invites must reject recipient ${JSON.stringify(bad)}`);

      await assert.rejects(
        () =>
          sendMail({
            to: bad,
            subject: 'Test',
            text: 'body',
            html: '<p>body</p>',
            template: 'invite',
          }),
        MailInputError,
        `sendMail must reject recipient ${JSON.stringify(bad)}`,
      );
    }
  } finally {
    await smtp.close();
    restoreMailEnv(envSnap);
  }
});

test('email_outbox never stores the full recipient address, subject, or body', async () => {
  const envSnap = saveMailEnv();
  const smtp = await startFakeSmtp();

  try {
    clearMailEnv();
    process.env.MAIL_HOST = smtp.host;
    process.env.MAIL_PORT = String(smtp.port);
    process.env.MAIL_SECURE = 'false';
    process.env.MAIL_INSECURE_TEST = 'true';
    process.env.PUBLIC_BASE_URL = 'https://jotbury.example.com';

    const localPart = `priv-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const recipient = `${localPart}@example.org`;
    const secretSubject = 'LEAKCHECK_SUBJECT_7711';
    const secretBody = 'LEAKCHECK_BODY_8822';

    const result = await sendMail({
      to: recipient,
      subject: secretSubject,
      text: secretBody,
      html: `<p>${secretBody}</p>`,
      template: 'invite',
    });
    assert.equal(result.sent, true);

    const expectedHash = hashRecipient(recipient);
    const rows = await superC.query(`SELECT * FROM email_outbox WHERE to_hash = $1`, [expectedHash]);
    assert.equal(rows.rows.length, 1);

    const serialized = JSON.stringify(rows.rows[0]);
    assert.equal(serialized.includes(recipient), false, 'outbox must not store full email address');
    assert.equal(serialized.includes(localPart), false, 'outbox must not store email local part');
    assert.equal(serialized.includes(secretSubject), false, 'outbox must not store subject');
    assert.equal(serialized.includes(secretBody), false, 'outbox must not store body');
  } finally {
    await smtp.close();
    restoreMailEnv(envSnap);
  }
});

test('BUG: app-role caller cannot insert or read email_outbox rows for another workspace via SECURITY DEFINER functions', async () => {
  const victim = await registerActor(app, 'outbox-victim');
  const attacker = await registerActor(app, 'outbox-attacker');
  const fakeHash = hashRecipient(`cross-ws-${Date.now().toString(36)}@example.com`);

  // 1) Attacker tries to insert an outbox row attributed to victim's workspace (can exhaust victim's 200/day quota).
  await assert.rejects(
    () =>
      withIdentity(attacker.userId, (tx) =>
        tx.$executeRawUnsafe(
          `SELECT public.mail_outbox_record($1, 'invite', 'example.com', $2, 'sent', NULL)`,
          victim.workspaceId,
          fakeHash,
        ),
      ),
    /row-level security|permission denied|forbidden|42501/i,
    'mail_outbox_record must reject inserting outbox rows for a workspace the caller does not belong to',
  );

  // 2) Attacker tries to read victim's workspace email count via mail_outbox_count.
  await assert.rejects(
    () =>
      withIdentity(attacker.userId, (tx) =>
        tx.$queryRawUnsafe(
          `SELECT recipient_count, workspace_count
             FROM public.mail_outbox_count($1, $2, interval '1 hour', interval '24 hours')`,
          fakeHash,
          victim.workspaceId,
        ),
      ),
    /row-level security|permission denied|forbidden|42501/i,
    'mail_outbox_count must reject reading outbox counts for a workspace the caller does not belong to',
  );
});
