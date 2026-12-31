import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma } from '../src/db.ts';
import { isMailConfigured } from '../src/mail/mailer.ts';
import { decodeQuotedPrintable, startFakeSmtp } from './fake-smtp.ts';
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

async function registerUser(
  app: App,
  name: string,
): Promise<{ token: string; workspaceId: string; userId: string; email: string }> {
  const email = `mailsec-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}@example.com`;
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

test('password_changed: sends on success only, never on wrong/same password, and never leaks password or SMTP creds', async () => {
  const envSnap = saveEnv();
  const smtp = await startFakeSmtp();
  try {
    clearMailEnv();
    process.env.MAIL_HOST = smtp.host;
    process.env.MAIL_PORT = String(smtp.port);
    process.env.MAIL_SECURE = 'false';
    process.env.MAIL_INSECURE_TEST = 'true';
    process.env.MAIL_USER = 'jotbury-no-reply@example.com';
    process.env.MAIL_PASSWORD = 'smtp-secret-password-pwtest';
    process.env.PUBLIC_BASE_URL = 'https://jotbury.example.com';

    const user = await registerUser(app, 'Password User');
    const newPassword = 'new-super-secret-password-987';

    // Wrong current password -> 400, no mail.
    const wrong = await app.inject({
      method: 'POST',
      url: '/auth/change-password',
      headers: { authorization: `Bearer ${user.token}` },
      payload: { currentPassword: 'wrong-password', newPassword },
    });
    assert.equal(wrong.statusCode, 400);
    assert.equal(smtp.messages.length, 0);

    // Same password -> 400, no mail.
    const same = await app.inject({
      method: 'POST',
      url: '/auth/change-password',
      headers: { authorization: `Bearer ${user.token}` },
      payload: { currentPassword: 'password123', newPassword: 'password123' },
    });
    assert.equal(same.statusCode, 400);
    assert.equal(smtp.messages.length, 0);

    // Valid change -> 200, 1 mail to user.email.
    const ok = await app.inject({
      method: 'POST',
      url: '/auth/change-password',
      headers: { authorization: `Bearer ${user.token}` },
      payload: { currentPassword: 'password123', newPassword },
    });
    assert.equal(ok.statusCode, 200);
    assert.equal(smtp.messages.length, 1);

    const msg = smtp.messages[0];
    assert.deepEqual(msg.rcptTo, [user.email]);
    assert.equal(msg.headers.subject, 'Your Jotbury password was changed');
    const { text, html } = extractTextAndHtml(msg.body);
    assert.ok(text.includes('https://jotbury.example.com/'));
    assert.ok(html.includes('https://jotbury.example.com/'));
    assert.ok(!text.includes(newPassword) && !html.includes(newPassword));
    assert.ok(!text.includes('password123') && !html.includes('password123'));
    assert.ok(!text.includes('smtp-secret-password-pwtest') && !html.includes('smtp-secret-password-pwtest'));
  } finally {
    await smtp.close();
    restoreEnv(envSnap);
  }
});

test('removed_from_workspace: admin removal mails only removed member; self-leave mails nobody', async () => {
  const envSnap = saveEnv();
  const smtp = await startFakeSmtp();
  try {
    clearMailEnv();
    process.env.MAIL_HOST = smtp.host;
    process.env.MAIL_PORT = String(smtp.port);
    process.env.MAIL_SECURE = 'false';
    process.env.MAIL_INSECURE_TEST = 'true';
    process.env.MAIL_USER = 'jotbury-no-reply@example.com';
    process.env.MAIL_PASSWORD = 'smtp-secret-password-rmtest';
    process.env.PUBLIC_BASE_URL = 'https://jotbury.example.com';

    const owner = await registerUser(app, 'WS Owner');
    await superC.query(`UPDATE workspaces SET name = $1 WHERE id = $2`, [
      'Security Test WS',
      owner.workspaceId,
    ]);
    const leaver = await addMemberToWorkspace(app, owner.token, owner.workspaceId, 'editor', 'Leaving Editor');
    const target = await addMemberToWorkspace(app, owner.token, owner.workspaceId, 'viewer', 'Removed Viewer');
    smtp.clear();

    // Self-leave never sends removed_from_workspace to the leaver (only member_left to admins).
    const leaveRes = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/leave`,
      headers: { authorization: `Bearer ${leaver.token}` },
    });
    assert.equal(leaveRes.statusCode, 200);
    assert.ok(
      !smtp.messages.some((m) => m.rcptTo.includes(leaver.email)),
      'leaver does not receive removed_from_workspace on self-leave',
    );
    smtp.clear();

    // Removal by owner/admin mails ONLY the removed member.
    const rmRes = await app.inject({
      method: 'DELETE',
      url: `/workspaces/${owner.workspaceId}/members/${target.userId}`,
      headers: { authorization: `Bearer ${owner.token}` },
    });
    assert.equal(rmRes.statusCode, 200);
    assert.equal(smtp.messages.length, 1);

    const msg = smtp.messages[0];
    assert.deepEqual(msg.rcptTo, [target.email]);
    assert.equal(msg.headers.subject, 'You were removed from Security Test WS on Jotbury');
    const { text, html } = extractTextAndHtml(msg.body);
    assert.ok(text.includes('Security Test WS'));
    assert.ok(html.includes('Security Test WS'));
    assert.ok(!text.includes('smtp-secret-password-rmtest') && !html.includes('smtp-secret-password-rmtest'));
  } finally {
    await smtp.close();
    restoreEnv(envSnap);
  }
});

test('api_token_created and connection_created: mail owners/admins only (not editors), never leak secrets', async () => {
  const envSnap = saveEnv();
  const smtp = await startFakeSmtp();
  try {
    clearMailEnv();
    process.env.MAIL_HOST = smtp.host;
    process.env.MAIL_PORT = String(smtp.port);
    process.env.MAIL_SECURE = 'false';
    process.env.MAIL_INSECURE_TEST = 'true';
    process.env.MAIL_USER = 'jotbury-no-reply@example.com';
    process.env.MAIL_PASSWORD = 'smtp-secret-password-tokconn';
    process.env.PUBLIC_BASE_URL = 'https://jotbury.example.com';
    process.env.WEBHOOK_SECRET_KEY = Buffer.alloc(32, 7).toString('base64');

    const owner = await registerUser(app, 'Tok Owner');
    await superC.query(`UPDATE workspaces SET name = $1 WHERE id = $2`, [
      'Acme Eng',
      owner.workspaceId,
    ]);
    const admin = await addMemberToWorkspace(app, owner.token, owner.workspaceId, 'admin', 'Tok Admin');
    const editor = await addMemberToWorkspace(app, owner.token, owner.workspaceId, 'editor', 'Tok Editor');
    smtp.clear();

    // Create API token -> 2 mails (owner + admin, editor gets nothing).
    const tokRes = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/tokens`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { name: 'CI Deploy Token', scopes: ['workspace:read'] },
    });
    assert.equal(tokRes.statusCode, 201);
    const tokBody = JSON.parse(tokRes.body) as { token: string };
    assert.equal(smtp.messages.length, 2);

    const tokRecipients = smtp.messages.flatMap((m) => m.rcptTo).sort();
    assert.deepEqual(tokRecipients, [admin.email, owner.email].sort());
    assert.ok(!tokRecipients.includes(editor.email));

    for (const msg of smtp.messages) {
      assert.equal(msg.headers.subject, 'New API token created in Acme Eng');
      const { text, html } = extractTextAndHtml(msg.body);
      assert.ok(text.includes('CI Deploy Token'));
      assert.ok(html.includes('CI Deploy Token'));
      assert.ok(!text.includes(tokBody.token) && !html.includes(tokBody.token), 'token secret never in mail');
      assert.ok(!text.includes('smtp-secret-password-tokconn') && !html.includes('smtp-secret-password-tokconn'));
    }

    smtp.clear();

    // Create connection -> 2 mails (owner + admin, editor gets nothing, and no api_token_created mail).
    const connRes = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/connections`,
      headers: { authorization: `Bearer ${admin.token}` },
      payload: { name: 'n8n Sync', kind: 'n8n', level: 'read' },
    });
    assert.equal(connRes.statusCode, 201);
    const connBody = JSON.parse(connRes.body) as { token: string; signingSecret: string };
    assert.equal(smtp.messages.length, 2);

    const connRecipients = smtp.messages.flatMap((m) => m.rcptTo).sort();
    assert.deepEqual(connRecipients, [admin.email, owner.email].sort());
    assert.ok(!connRecipients.includes(editor.email));

    for (const msg of smtp.messages) {
      assert.equal(msg.headers.subject, 'New connection created in Acme Eng');
      const { text, html } = extractTextAndHtml(msg.body);
      assert.ok(text.includes('n8n Sync'));
      assert.ok(html.includes('n8n Sync'));
      assert.ok(!text.includes(connBody.token) && !html.includes(connBody.token), 'connection token never in mail');
      assert.ok(
        !text.includes(connBody.signingSecret) && !html.includes(connBody.signingSecret),
        'signing secret never in mail',
      );
      assert.ok(!text.includes('smtp-secret-password-tokconn') && !html.includes('smtp-secret-password-tokconn'));
    }
  } finally {
    await smtp.close();
    restoreEnv(envSnap);
  }
});

test('all four flows succeed when mail is not configured or SMTP port is closed', async () => {
  const envSnap = saveEnv();
  const closedPort = await getClosedPort();
  const errCalls: unknown[][] = [];
  const errMock = mock.method(console, 'error', (...args: unknown[]) => {
    errCalls.push(args);
  });

  try {
    // 1. Not configured
    clearMailEnv();
    process.env.WEBHOOK_SECRET_KEY = Buffer.alloc(32, 8).toString('base64');
    assert.equal(isMailConfigured(), false);

    const owner = await registerUser(app, 'Unconfigured Owner');
    const target = await addMemberToWorkspace(app, owner.token, owner.workspaceId, 'viewer', 'Unconf Member');

    const cp1 = await app.inject({
      method: 'POST',
      url: '/auth/change-password',
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { currentPassword: 'password123', newPassword: 'password456' },
    });
    assert.equal(cp1.statusCode, 200);
    // A password change ends every access token issued before it; carry on with the session the change returned.
    owner.token = (JSON.parse(cp1.body) as { accessToken: string }).accessToken;

    const tok1 = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/tokens`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { name: 'Unconf Token', scopes: ['workspace:read'] },
    });
    assert.equal(tok1.statusCode, 201);

    const conn1 = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/connections`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { name: 'Unconf Conn', kind: 'custom', level: 'read' },
    });
    assert.equal(conn1.statusCode, 201);

    const rm1 = await app.inject({
      method: 'DELETE',
      url: `/workspaces/${owner.workspaceId}/members/${target.userId}`,
      headers: { authorization: `Bearer ${owner.token}` },
    });
    assert.equal(rm1.statusCode, 200);

    // 2. Closed SMTP port
    process.env.MAIL_HOST = '127.0.0.1';
    process.env.MAIL_PORT = String(closedPort);
    process.env.MAIL_SECURE = 'false';
    process.env.MAIL_INSECURE_TEST = 'true';
    process.env.MAIL_USER = 'jotbury-no-reply@example.com';
    process.env.MAIL_PASSWORD = 'closed-port-secret-password';
    process.env.PUBLIC_BASE_URL = 'https://jotbury.example.com';

    const target2 = await addMemberToWorkspace(app, owner.token, owner.workspaceId, 'viewer', 'Down SMTP Member');

    const cp2 = await app.inject({
      method: 'POST',
      url: '/auth/change-password',
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { currentPassword: 'password456', newPassword: 'password789' },
    });
    assert.equal(cp2.statusCode, 200);
    // A password change ends every access token issued before it; carry on with the session the change returned.
    owner.token = (JSON.parse(cp2.body) as { accessToken: string }).accessToken;

    const tok2 = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/tokens`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { name: 'Down Port Token', scopes: ['workspace:read'] },
    });
    assert.equal(tok2.statusCode, 201);
    const tok2Body = JSON.parse(tok2.body) as { token: string };

    const conn2 = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/connections`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { name: 'Down Port Conn', kind: 'custom', level: 'read' },
    });
    assert.equal(conn2.statusCode, 201);
    const conn2Body = JSON.parse(conn2.body) as { token: string; signingSecret: string };

    const rm2 = await app.inject({
      method: 'DELETE',
      url: `/workspaces/${owner.workspaceId}/members/${target2.userId}`,
      headers: { authorization: `Bearer ${owner.token}` },
    });
    assert.equal(rm2.statusCode, 200);

    const logged = errCalls.flat().map(String).join(' ');
    assert.ok(!logged.includes('closed-port-secret-password'));
    assert.ok(!logged.includes(tok2Body.token));
    assert.ok(!logged.includes(conn2Body.token));
    assert.ok(!logged.includes(conn2Body.signingSecret));
    assert.ok(!logged.includes(owner.email));
    assert.ok(!logged.includes(target2.email));
  } finally {
    errMock.mock.restore();
    restoreEnv(envSnap);
  }
});

test('header injection: CR/LF and <script> in workspace, token, or connection names produce clean subjects and escaped HTML', async () => {
  const envSnap = saveEnv();
  const smtp = await startFakeSmtp();
  try {
    clearMailEnv();
    process.env.MAIL_HOST = smtp.host;
    process.env.MAIL_PORT = String(smtp.port);
    process.env.MAIL_SECURE = 'false';
    process.env.MAIL_INSECURE_TEST = 'true';
    process.env.PUBLIC_BASE_URL = 'https://jotbury.example.com';
    process.env.WEBHOOK_SECRET_KEY = Buffer.alloc(32, 9).toString('base64');

    const owner = await registerUser(app, 'Injection Owner');
    await superC.query(`UPDATE workspaces SET name = $1 WHERE id = $2`, [
      'Ops <script>alert(1)</script>\r\nX-Injected: bad',
      owner.workspaceId,
    ]);

    const tokRes = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/tokens`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { name: 'Tok <script>t()</script>\r\nBcc: evil@example.com', scopes: ['workspace:read'] },
    });
    assert.equal(tokRes.statusCode, 201);

    const connRes = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/connections`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { name: 'Conn <script>c()</script>\r\nBcc: evil@example.com', kind: 'custom', level: 'read' },
    });
    assert.equal(connRes.statusCode, 201);

    assert.equal(smtp.messages.length, 2);
    for (const msg of smtp.messages) {
      assert.equal(msg.headers.bcc, undefined);
      assert.equal(msg.headers['x-injected'], undefined);
      assert.ok(msg.headers.subject);
      assert.ok(!/[\r\n]/.test(msg.headers.subject));
      const { html } = extractTextAndHtml(msg.body);
      assert.ok(!html.includes('<script>'));
      assert.ok(html.includes('&lt;script&gt;'));
    }
  } finally {
    await smtp.close();
    restoreEnv(envSnap);
  }
});

test('rate limit: more than 5 security mails to one recipient inside an hour stops sending without failing requests', async () => {
  const envSnap = saveEnv();
  const smtp = await startFakeSmtp();
  try {
    clearMailEnv();
    process.env.MAIL_HOST = smtp.host;
    process.env.MAIL_PORT = String(smtp.port);
    process.env.MAIL_SECURE = 'false';
    process.env.MAIL_INSECURE_TEST = 'true';
    process.env.PUBLIC_BASE_URL = 'https://jotbury.example.com';

    const owner = await registerUser(app, 'Rate Limit Owner');

    for (let i = 1; i <= 6; i++) {
      const res = await app.inject({
        method: 'POST',
        url: `/workspaces/${owner.workspaceId}/tokens`,
        headers: { authorization: `Bearer ${owner.token}` },
        payload: { name: `Token ${i}`, scopes: ['workspace:read'] },
      });
      assert.equal(res.statusCode, 201, `request ${i} should succeed even when rate-limited`);
    }

    assert.equal(smtp.messages.length, 5, 'only 5 security mails delivered within an hour');
  } finally {
    await smtp.close();
    restoreEnv(envSnap);
  }
});
