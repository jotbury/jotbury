import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma } from '../src/db.ts';
import { MailInputError, getPublicBaseUrl, isMailConfigured, sendMail } from '../src/mail/mailer.ts';
import { hashRecipient } from '../src/mail/outbox.ts';
import { buildInviteLink, renderInvite, renderShareNotice } from '../src/mail/templates.ts';
import { decodeQuotedPrintable, startFakeSmtp } from './fake-smtp.ts';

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

const APP_URL =
  process.env.APP_DATABASE_URL ?? 'postgresql://notion_test_user@127.0.0.1:5432/notion_test';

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

function extractHtmlPart(rawBody: string): string {
  const idx = rawBody.search(/content-type:\s*text\/html/i);
  assert.ok(idx !== -1, 'text/html part present');
  const afterHeader = rawBody.slice(idx);
  const sep = afterHeader.indexOf('\r\n\r\n');
  assert.ok(sep !== -1, 'text/html part has body');
  return decodeQuotedPrintable(afterHeader.slice(sep + 4));
}

async function registerOwner(
  app: App,
  name: string,
): Promise<{ token: string; workspaceId: string; userId: string; email: string }> {
  const email = `mail${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}@example.com`;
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

/** The link of an invite for a new address is emailed, never returned: read its token the way the mailbox holds it. */
async function inviteTokenFor(email: string): Promise<string> {
  const rows = await superC.query<{ token: string }>(
    `SELECT token FROM invites WHERE lower(email) = lower($1) ORDER BY created_at DESC LIMIT 1`,
    [email],
  );
  return rows.rows[0].token;
}
let appC: pg.Client;

before(async () => {
  app = buildApp();
  superC = new pg.Client(SUPER_CFG);
  appC = new pg.Client(pgConfig(APP_URL));
  await superC.connect();
  await appC.connect();
});

after(async () => {
  await app?.close();
  await superC?.end();
  await appC?.end();
  await appAuthPrisma.$disconnect();
});

test('templates: escape HTML, strip CR/LF, cap names/titles at 80 chars, and avoid tables/images', () => {
  const longName = 'A'.repeat(120);
  const longWorkspace = 'W'.repeat(110);
  const longTitle = 'T'.repeat(100);
  const link = buildInviteLink('https://jotbury.example.com/', 'tok+1/2=3');
  assert.equal(link, 'https://jotbury.example.com/invite/tok%2B1%2F2%3D3');

  const inv = renderInvite({
    inviterName: `Alice <script>alert(1)</script>\r\nBcc: evil@example.com`,
    workspaceName: `Team "><img onerror=alert(1)>`,
    role: 'editor',
    link: link!,
    expiresAt: new Date('2026-12-01T00:00:00Z'),
  });
  assert.ok(!/[\r\n]/.test(inv.subject), 'invite subject has no CR/LF');
  assert.match(inv.subject, /invited you to .* on Jotbury$/);
  assert.ok(!inv.html.includes('<script>'), 'script tag escaped in html');
  assert.ok(!inv.html.includes('<img'), 'img tag escaped in html');
  assert.ok(inv.html.includes('&lt;script&gt;'), 'escaped script present');
  assert.ok(inv.html.includes('&quot;&gt;&lt;img'), 'escaped attribute breakout present');
  assert.ok(!/<table/i.test(inv.html), 'table-free HTML');
  assert.ok(inv.html.includes(link!), 'raw link present in html');
  assert.ok(inv.text.includes(link!), 'raw link present in text');
  assert.ok(
    inv.html.includes("You received this because someone invited you to Jotbury. If this wasn&#39;t expected you can ignore this email."),
    'footer present in html',
  );
  assert.ok(
    inv.text.includes("You received this because someone invited you to Jotbury. If this wasn't expected you can ignore this email."),
    'footer present in text',
  );

  const capped = renderInvite({
    inviterName: longName,
    workspaceName: longWorkspace,
    role: 'viewer',
    link: link!,
    expiresAt: '2026-12-01T00:00:00Z',
  });
  assert.equal(
    capped.subject,
    `${'A'.repeat(80)} invited you to ${'W'.repeat(80)} on Jotbury`,
    'inviter and workspace names capped at 80 chars',
  );

  const share = renderShareNotice({
    sharerName: `${longName}\r\nInjected: yes`,
    pageTitle: `${longTitle} <script>x</script>`,
    link: 'https://jotbury.example.com/p/abc',
  });
  assert.ok(!/[\r\n]/.test(share.subject), 'share subject has no CR/LF');
  assert.equal(
    share.subject,
    `${'A'.repeat(80)} shared ${'T'.repeat(80)} on Jotbury`,
    'sharer and page title capped at 80 chars',
  );
  assert.ok(!share.html.includes('<script>'));
  assert.ok(!/<table/i.test(share.html));
  assert.ok(!/<img/i.test(share.html));
});

test('POST /invites end-to-end delivers one message with escaped hostile names and no header injection', async () => {
  const envSnap = saveEnv();
  const smtp = await startFakeSmtp();
  const errCalls: unknown[][] = [];
  const errMock = mock.method(console, 'error', (...args: unknown[]) => {
    errCalls.push(args);
  });

  try {
    clearMailEnv();
    process.env.MAIL_HOST = smtp.host;
    process.env.MAIL_PORT = String(smtp.port);
    process.env.MAIL_SECURE = 'false';
    process.env.MAIL_INSECURE_TEST = 'true';
    process.env.MAIL_USER = 'jotbury-no-reply@example.com';
    process.env.MAIL_PASSWORD = 'super-secret-password-xyz';
    process.env.PUBLIC_BASE_URL = 'https://jotbury.example.com';

    const owner = await registerOwner(app, 'Alice <script>alert(1)</script>\r\nBcc: evil@attacker.test');
    // Set a hostile workspace name with HTML attribute breakout + CRLF.
    await superC.query(`UPDATE workspaces SET name = $1 WHERE id = $2`, [
      'Ops "><img onerror=alert(1)>\r\nX-Injected: bad',
      owner.workspaceId,
    ]);

    const invitee = `invitee-${Date.now().toString(36)}@example.com`;
    const res = await app.inject({
      method: 'POST',
      url: '/invites',
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { workspaceId: owner.workspaceId, email: invitee, role: 'editor' },
    });

    assert.equal(res.statusCode, 200, `invite failed: ${res.body}`);
    const body = JSON.parse(res.body) as {
      token?: string;
      emailSent: boolean;
      emailReason?: string;
      link: string | null;
    };
    assert.equal(body.emailSent, true);
    assert.equal(body.emailReason, undefined);
    // The link of an invite that creates a new account goes to the invitee's mailbox only (audit WH-04).
    assert.equal(body.link, null);
    assert.ok(!('token' in body), 'the reply carries no token');

    assert.equal(smtp.messages.length, 1, 'fake SMTP received exactly one message');
    const msg = smtp.messages[0];
    assert.equal(msg.mailFrom, 'jotbury-no-reply@example.com');
    assert.deepEqual(msg.rcptTo, [invitee]);
    assert.match(msg.headers.from ?? '', /jotbury-no-reply@example\.com/);
    assert.equal(msg.headers.to, invitee);
    assert.equal(msg.headers.bcc, undefined, 'CRLF in inviter name must not inject Bcc header');
    assert.equal(msg.headers['x-injected'], undefined, 'CRLF in workspace name must not inject headers');
    assert.ok(msg.headers.subject, 'subject header present');
    assert.ok(!/[\r\n]/.test(msg.headers.subject), 'subject has no CR/LF');

    const htmlPart = extractHtmlPart(msg.body);
    const inviteToken = await inviteTokenFor(invitee);
    assert.ok(
      htmlPart.includes(`https://jotbury.example.com/invite/${encodeURIComponent(inviteToken)}`),
      'HTML part contains the encoded invite link',
    );
    assert.ok(htmlPart.includes('&lt;script&gt;'), 'script tag escaped in HTML part');
    assert.ok(htmlPart.includes('&quot;&gt;&lt;img'), 'img breakout escaped in HTML part');
    assert.ok(!htmlPart.includes('<script>alert(1)</script>'), 'raw script tag absent from HTML part');
    assert.ok(!htmlPart.includes('<img onerror='), 'raw img tag absent from HTML part');

    const logged = errCalls.flat().map(String).join(' ');
    assert.ok(!logged.includes('super-secret-password-xyz'), 'password never appears in logs');
  } finally {
    errMock.mock.restore();
    await smtp.close();
    restoreEnv(envSnap);
  }
});

test('POST /invites when mail is not configured still returns 200 with emailSent false and not_configured', async () => {
  const envSnap = saveEnv();
  try {
    clearMailEnv();
    assert.equal(isMailConfigured(), false);

    const owner = await registerOwner(app, 'Unconfigured Owner');
    const res = await app.inject({
      method: 'POST',
      url: '/invites',
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { workspaceId: owner.workspaceId, email: 'someone@example.com', role: 'viewer' },
    });

    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body) as {
      token?: string;
      emailSent: boolean;
      emailReason?: string;
      link: string | null;
    };
    // Still created: the pending list shows it, though its link is not handed to the inviter.
    const pending = JSON.parse(
      (await app.inject({
        method: 'GET',
        url: `/workspaces/${owner.workspaceId}/invites`,
        headers: { authorization: `Bearer ${owner.token}` },
      })).body,
    ) as Array<{ email: string }>;
    assert.ok(pending.some((i) => i.email === 'someone@example.com'), 'invite still created');
    assert.equal(body.emailSent, false);
    assert.equal(body.emailReason, 'not_configured');
    assert.equal(body.link, null);
    assert.ok(!('token' in body), 'the reply carries no token');
  } finally {
    restoreEnv(envSnap);
  }
});

test('POST /invites when SMTP server refuses connections still returns 200 and scrubs logs', async () => {
  const envSnap = saveEnv();
  // Grab an unused ephemeral port by binding and immediately closing.
  const closedPort = await new Promise<number>((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => resolve(port));
    });
    s.once('error', reject);
  });

  const errCalls: unknown[][] = [];
  const errMock = mock.method(console, 'error', (...args: unknown[]) => {
    errCalls.push(args);
  });

  try {
    clearMailEnv();
    process.env.MAIL_HOST = '127.0.0.1';
    process.env.MAIL_PORT = String(closedPort);
    process.env.MAIL_SECURE = 'false';
    process.env.MAIL_INSECURE_TEST = 'true';
    process.env.MAIL_USER = 'jotbury-no-reply@example.com';
    process.env.MAIL_PASSWORD = 'very-secret-down-password';
    process.env.PUBLIC_BASE_URL = 'https://jotbury.example.com';

    const owner = await registerOwner(app, 'Down SMTP Owner');
    const invitee = `down-${Date.now().toString(36)}@example.com`;
    const res = await app.inject({
      method: 'POST',
      url: '/invites',
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { workspaceId: owner.workspaceId, email: invitee, role: 'editor' },
    });

    assert.equal(res.statusCode, 200, 'invite succeeds even when SMTP is down');
    const body = JSON.parse(res.body) as {
      token?: string;
      emailSent: boolean;
      emailReason?: string;
      link: string | null;
    };
    assert.ok(!('token' in body), 'the reply carries no token');
    assert.equal(body.emailSent, false);
    assert.equal(body.emailReason, 'send_failed');
    assert.equal(body.link, null, 'a new address never gets its link shown to the inviter, even when mail fails');

    assert.ok(errCalls.length >= 1, 'failure logged');
    const logged = errCalls.flat().map(String).join(' ');
    assert.match(logged, /mail send failed/);
    assert.ok(!logged.includes('very-secret-down-password'), 'password never logged');
    assert.ok(!logged.includes(await inviteTokenFor(invitee)), 'invite token never logged');
    assert.ok(!logged.includes(invitee), 'recipient address never logged');
  } finally {
    errMock.mock.restore();
    restoreEnv(envSnap);
  }
});

test('SMTP auth failure never leaks MAIL_PASSWORD into logs', async () => {
  const envSnap = saveEnv();
  const smtp = await startFakeSmtp({ rejectAuth: true });
  const errCalls: unknown[][] = [];
  const errMock = mock.method(console, 'error', (...args: unknown[]) => {
    errCalls.push(args);
  });

  try {
    clearMailEnv();
    process.env.MAIL_HOST = smtp.host;
    process.env.MAIL_PORT = String(smtp.port);
    process.env.MAIL_SECURE = 'false';
    process.env.MAIL_INSECURE_TEST = 'true';
    process.env.MAIL_USER = 'jotbury-no-reply@example.com';
    process.env.MAIL_PASSWORD = 'top-secret-auth-password-42';
    process.env.PUBLIC_BASE_URL = 'https://jotbury.example.com';

    const result = await sendMail({
      to: `authfail-${Date.now().toString(36)}@example.com`,
      subject: 'Auth failure test',
      text: 'hello',
      html: '<p>hello</p>',
      template: 'invite',
    });

    assert.equal(result.sent, false);
    const logged = errCalls.flat().map(String).join(' ');
    assert.match(logged, /mail send failed/);
    assert.ok(!logged.includes('top-secret-auth-password-42'), 'password never logged on auth failure');
  } finally {
    errMock.mock.restore();
    await smtp.close();
    restoreEnv(envSnap);
  }
});

test('slow SMTP server (greeting never sent) returns within timeout bound', async () => {
  const envSnap = saveEnv();
  const smtp = await startFakeSmtp({ silent: true });
  const errMock = mock.method(console, 'error', () => {});
  // Whatever waits for seconds waits a quarter of that, so the bound below is a quarter as well.
  const { setTimeout: start } = globalThis;
  const timer = (run: () => void, ms = 0, ...rest: never[]) => start(run, ms >= 5_000 ? ms / 4 : ms, ...rest);
  const clock = mock.method(globalThis, 'setTimeout', timer as typeof setTimeout);

  try {
    clearMailEnv();
    process.env.MAIL_HOST = smtp.host;
    process.env.MAIL_PORT = String(smtp.port);
    process.env.MAIL_SECURE = 'false';
    process.env.MAIL_INSECURE_TEST = 'true';
    process.env.PUBLIC_BASE_URL = 'https://jotbury.example.com';

    const owner = await registerOwner(app, 'Slow SMTP Owner');
    const started = Date.now();
    const res = await app.inject({
      method: 'POST',
      url: '/invites',
      headers: { authorization: `Bearer ${owner.token}` },
      payload: {
        workspaceId: owner.workspaceId,
        email: `slow-${Date.now().toString(36)}@example.com`,
        role: 'editor',
      },
    });
    const elapsedMs = Date.now() - started;

    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body) as { emailSent: boolean; emailReason?: string };
    assert.equal(body.emailSent, false);
    assert.equal(body.emailReason, 'timeout');
    assert.ok(elapsedMs * 4 < 20_000, `expected timeout under 20s, took four times ${elapsedMs}ms`);
  } finally {
    clock.mock.restore();
    errMock.mock.restore();
    await smtp.close();
    restoreEnv(envSnap);
  }
});

test('CRLF and invalid addresses are rejected by route validation and MailInputError', async () => {
  const owner = await registerOwner(app, 'CRLF Owner');
  const res = await app.inject({
    method: 'POST',
    url: '/invites',
    headers: { authorization: `Bearer ${owner.token}` },
    payload: {
      workspaceId: owner.workspaceId,
      email: 'victim@example.com\r\nBcc: evil@example.com',
      role: 'editor',
    },
  });
  assert.equal(res.statusCode, 400, 'CRLF in email rejected with 400');

  await assert.rejects(
    () =>
      sendMail({
        to: 'victim@example.com\r\nBcc: evil@example.com',
        subject: 'Hi',
        text: 'x',
        html: '<p>x</p>',
        template: 'invite',
      }),
    MailInputError,
  );

  await assert.rejects(
    () =>
      sendMail({
        to: 'victim@example.com',
        subject: 'Hello\nBcc: evil@example.com',
        text: 'x',
        html: '<p>x</p>',
        template: 'invite',
      }),
    MailInputError,
  );

  await assert.rejects(
    () =>
      sendMail({
        to: 'a@example.com, b@example.com',
        subject: 'Multi recipient',
        text: 'x',
        html: '<p>x</p>',
        template: 'invite',
      }),
    MailInputError,
  );

  await assert.rejects(
    () =>
      sendMail({
        to: `${'a'.repeat(60)}@${'b'.repeat(200)}.com`,
        subject: 'Too long email',
        text: 'x',
        html: '<p>x</p>',
        template: 'invite',
      }),
    MailInputError,
  );
});

test('rate limit caps per-recipient sends at 5/hour, outbox stores no full address, and app role cannot SELECT outbox directly', async () => {
  const envSnap = saveEnv();
  const smtp = await startFakeSmtp();
  const uniqueLocal = `ratelimit-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const targetEmail = `${uniqueLocal}@example.com`;
  const expectedHash = hashRecipient(targetEmail);

  try {
    clearMailEnv();
    process.env.MAIL_HOST = smtp.host;
    process.env.MAIL_PORT = String(smtp.port);
    process.env.MAIL_SECURE = 'false';
    process.env.MAIL_INSECURE_TEST = 'true';
    process.env.PUBLIC_BASE_URL = 'https://jotbury.example.com';

    for (let i = 1; i <= 5; i++) {
      const r = await sendMail({
        to: targetEmail,
        subject: `Invite ${i}`,
        text: 'body',
        html: '<p>body</p>',
        template: 'invite',
      });
      assert.equal(r.sent, true, `send ${i} should succeed`);
    }

    const sixth = await sendMail({
      to: targetEmail,
      subject: 'Invite 6',
      text: 'body',
      html: '<p>body</p>',
      template: 'invite',
    });
    assert.equal(sixth.sent, false, '6th send within an hour must be rate-limited');
    assert.equal(sixth.reason, 'rate_limited');
    assert.equal(smtp.messages.length, 5, 'only 5 messages delivered to SMTP server');

    // Verify outbox rows via superuser: hash + domain only, no full email address.
    const superRows = await superC.query(
      `SELECT id, workspace_id, template, to_domain, to_hash, status, reason
         FROM email_outbox
        WHERE to_hash = $1
        ORDER BY created_at ASC`,
      [expectedHash],
    );
    assert.equal(superRows.rows.length, 6, '5 sent + 1 skipped rate_limited rows recorded');
    for (const row of superRows.rows) {
      assert.equal(row.to_domain, 'example.com');
      assert.equal(row.to_hash, expectedHash);
      const serialized = JSON.stringify(row);
      assert.ok(!serialized.includes(targetEmail), 'outbox row must not store full email');
      assert.ok(!serialized.includes(uniqueLocal), 'outbox row must not store email local part');
    }

    // Verify RLS blocks the app role from reading or writing email_outbox directly.
    const appSelect = await appC.query(`SELECT id FROM email_outbox WHERE to_hash = $1`, [expectedHash]);
    assert.equal(appSelect.rows.length, 0, 'app role must see zero rows via direct SELECT');

    await assert.rejects(
      () =>
        appC.query(
          `INSERT INTO email_outbox (id, template, to_domain, to_hash, status)
           VALUES (gen_random_uuid()::text, 'invite', 'example.com', $1, 'sent')`,
          [expectedHash],
        ),
      (err: unknown) => {
        const code = (err as { code?: string })?.code;
        return code === '42501';
      },
      'app role must be blocked from direct INSERT by RLS',
    );
  } finally {
    await smtp.close();
    restoreEnv(envSnap);
  }
});

test('critical mail does not share the 5-per-hour recipient quota with ordinary mail', async () => {
  const envSnap = saveEnv();
  const smtp = await startFakeSmtp();
  const targetEmail = `quotaclass-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}@example.com`;

  try {
    clearMailEnv();
    process.env.MAIL_HOST = smtp.host;
    process.env.MAIL_PORT = String(smtp.port);
    process.env.MAIL_SECURE = 'false';
    process.env.MAIL_INSECURE_TEST = 'true';
    process.env.PUBLIC_BASE_URL = 'https://jotbury.example.com';

    for (let i = 1; i <= 5; i++) {
      const r = await sendMail({
        to: targetEmail,
        subject: `Ordinary ${i}`,
        text: 'body',
        html: '<p>body</p>',
        template: 'invite',
      });
      assert.equal(r.sent, true, `ordinary send ${i} should succeed`);
    }

    const sixthOrdinary = await sendMail({
      to: targetEmail,
      subject: 'Ordinary 6',
      text: 'body',
      html: '<p>body</p>',
      template: 'invite',
    });
    assert.equal(sixthOrdinary.sent, false);
    assert.equal(sixthOrdinary.reason, 'rate_limited');

    // Five ordinary mails do not block critical mails; 5 critical mails succeed and 6th is blocked.
    for (let i = 1; i <= 5; i++) {
      const r = await sendMail({
        to: targetEmail,
        subject: `Critical ${i}`,
        text: 'body',
        html: '<p>body</p>',
        template: 'password_changed',
      });
      assert.equal(r.sent, true, `critical send ${i} should succeed despite 5 ordinary mails`);
    }

    const sixthCritical = await sendMail({
      to: targetEmail,
      subject: 'Critical 6',
      text: 'body',
      html: '<p>body</p>',
      template: 'password_reset',
    });
    assert.equal(sixthCritical.sent, false);
    assert.equal(sixthCritical.reason, 'rate_limited');
    assert.equal(smtp.messages.length, 10, '5 ordinary + 5 critical messages delivered');
  } finally {
    await smtp.close();
    restoreEnv(envSnap);
  }
});

// Audit run-7 (jotbury.mail.invite-revoked-drains-recipient-security-cap): any workspace owner or admin can invite and
// revoke an address at will, so invite_revoked must not draw on the per-recipient security quota, or five cycles in
// an hour silently suppress that person's password-reset and security mail, whatever workspace they belong to.
test('invite_revoked mail uses the ordinary quota and cannot suppress a password reset', async () => {
  const envSnap = saveEnv();
  const smtp = await startFakeSmtp();
  const targetEmail = `revokecap-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}@example.com`;

  try {
    clearMailEnv();
    process.env.MAIL_HOST = smtp.host;
    process.env.MAIL_PORT = String(smtp.port);
    process.env.MAIL_SECURE = 'false';
    process.env.MAIL_INSECURE_TEST = 'true';
    process.env.PUBLIC_BASE_URL = 'https://jotbury.example.com';

    for (let i = 1; i <= 5; i++) {
      const r = await sendMail({
        to: targetEmail,
        subject: `Withdrawn ${i}`,
        text: 'body',
        html: '<p>body</p>',
        template: 'invite_revoked',
      });
      assert.equal(r.sent, true, `invite_revoked send ${i} should succeed`);
    }

    const reset = await sendMail({
      to: targetEmail,
      subject: 'Reset',
      text: 'body',
      html: '<p>body</p>',
      template: 'password_reset',
    });
    assert.equal(reset.sent, true, 'password_reset still goes out after 5 invite_revoked mails');

    // invite_revoked counts against the ordinary quota instead.
    const ordinary = await sendMail({
      to: targetEmail,
      subject: 'Ordinary',
      text: 'body',
      html: '<p>body</p>',
      template: 'invite',
    });
    assert.equal(ordinary.sent, false);
    assert.equal(ordinary.reason, 'rate_limited');
  } finally {
    await smtp.close();
    restoreEnv(envSnap);
  }
});

test('getPublicBaseUrl accepts https and loopback http only', () => {
  const envSnap = saveEnv();
  try {
    clearMailEnv();
    process.env.MAIL_HOST = '127.0.0.1';

    process.env.PUBLIC_BASE_URL = 'https://jotbury.example.com/';
    assert.equal(getPublicBaseUrl(), 'https://jotbury.example.com');
    assert.equal(isMailConfigured(), true);

    process.env.PUBLIC_BASE_URL = 'http://127.0.0.1:3000';
    assert.equal(getPublicBaseUrl(), 'http://127.0.0.1:3000');
    assert.equal(isMailConfigured(), true);

    process.env.PUBLIC_BASE_URL = 'http://localhost:3000';
    assert.equal(getPublicBaseUrl(), 'http://localhost:3000');

    process.env.PUBLIC_BASE_URL = 'http://[::1]:3000';
    assert.equal(getPublicBaseUrl(), 'http://[::1]:3000');

    process.env.PUBLIC_BASE_URL = 'http://example.com';
    assert.equal(getPublicBaseUrl(), null);
    assert.equal(isMailConfigured(), false);
  } finally {
    restoreEnv(envSnap);
  }
});

test('plaintext SMTP is allowed only for literal loopback IPs, never for the name localhost', async () => {
  const { isLoopbackMailHost } = await import('../src/mail/mailer.ts');
  assert.equal(isLoopbackMailHost('127.0.0.1'), true);
  assert.equal(isLoopbackMailHost('::1'), true);
  assert.equal(isLoopbackMailHost('localhost'), false);
  assert.equal(isLoopbackMailHost('smtp.gmail.com'), false);
  assert.equal(isLoopbackMailHost('127.0.0.1.evil.example'), false);
});
