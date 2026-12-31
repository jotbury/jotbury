import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import {
  getFailedSigninTrackerSize,
  recordFailedSignin,
  resetFailedSigninTracker,
} from '../src/auth/service.ts';
import {
  createConnection,
  createSuggestionForConnection,
  resetSuggestionMailLimiter,
  type ConnectionRuntimeRecord,
} from '../src/connections/service.ts';
import { appAuthPrisma } from '../src/db.ts';
import { isMailConfigured } from '../src/mail/mailer.ts';
import { flushMailJobs, notifyRepeatedFailedSignins } from '../src/mail/notify.ts';
import { hashRecipient } from '../src/mail/outbox.ts';
import {
  AUTO_DISABLE_FAILURES,
  processPendingDeliveries,
} from '../src/webhooks/worker.ts';
import { encryptWebhookSecret, generateWebhookSecret } from '../src/webhooks/crypto.ts';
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

function configureMailEnv(smtp: { host: string; port: number }): void {
  clearMailEnv();
  process.env.MAIL_HOST = smtp.host;
  process.env.MAIL_PORT = String(smtp.port);
  process.env.MAIL_SECURE = 'false';
  process.env.MAIL_INSECURE_TEST = 'true';
  process.env.MAIL_USER = 'jotbury-no-reply@example.com';
  process.env.MAIL_PASSWORD = 'smtp-secret-password-missing';
  process.env.PUBLIC_BASE_URL = 'https://jotbury.example.com';
  process.env.WEBHOOK_SECRET_KEY = Buffer.alloc(32, 11).toString('base64');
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

function assertNoPrefsLink(rawBody: string): { text: string; html: string } {
  const { text, html } = extractTextAndHtml(rawBody);
  assert.ok(!text.includes('/settings/notifications'), 'security mail text omits preferences link');
  assert.ok(!html.includes('/settings/notifications'), 'security mail html omits preferences link');
  assert.ok(!html.includes('Manage these emails'), 'security mail omits manage link');
  return { text, html };
}

function assertHasPrefsLink(rawBody: string): { text: string; html: string } {
  const { text, html } = extractTextAndHtml(rawBody);
  const expected = 'https://jotbury.example.com/settings/notifications';
  assert.ok(text.split('\n').includes(expected), 'notification text includes plain preferences URL');
  assert.ok(html.includes(`href="${expected}"`), 'notification html includes escaped preferences href');
  assert.ok(html.includes('Manage these emails'), 'notification html includes Manage these emails');
  return { text, html };
}

async function registerUser(
  app: App,
  name: string,
): Promise<{ token: string; workspaceId: string; userId: string; email: string }> {
  const email = `mailmiss-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}@example.com`;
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

test('api_token_revoked: mails owners/admins only, skips re-revoke, never leaks secret, ignores prefs', async () => {
  const envSnap = saveEnv();
  const smtp = await startFakeSmtp();
  try {
    configureMailEnv(smtp);
    const owner = await registerUser(app, 'TokRev Owner');
    await superC.query(`UPDATE workspaces SET name = $1 WHERE id = $2`, ['Revoke WS', owner.workspaceId]);
    const admin = await addMemberToWorkspace(app, owner.token, owner.workspaceId, 'admin', 'TokRev Admin');
    const editor = await addMemberToWorkspace(app, owner.token, owner.workspaceId, 'editor', 'TokRev Editor');

    // Security kind cannot be disabled via preferences API (400).
    const prefRes = await app.inject({
      method: 'PUT',
      url: '/api/notification-preferences/api_token_revoked',
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { enabled: false },
    });
    assert.equal(prefRes.statusCode, 400);

    const tokRes = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/tokens`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { name: 'Deploy <script>t()</script>\r\nBcc: bad@example.com', scopes: ['workspace:read'] },
    });
    assert.equal(tokRes.statusCode, 201);
    const tokBody = JSON.parse(tokRes.body) as { id: string; token: string };
    smtp.clear();

    const revRes = await app.inject({
      method: 'DELETE',
      url: `/tokens/${tokBody.id}`,
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(revRes.statusCode, 200);
    assert.equal(smtp.messages.length, 2);

    const rcpts = smtp.messages.flatMap((m) => m.rcptTo).sort();
    assert.deepEqual(rcpts, [admin.email, owner.email].sort());
    assert.ok(!rcpts.includes(editor.email));

    for (const msg of smtp.messages) {
      assert.equal(msg.headers.subject, 'API token revoked in Revoke WS');
      assert.equal(msg.headers.bcc, undefined);
      const { text, html } = assertNoPrefsLink(msg.body);
      assert.ok(text.includes('TokRev Admin'));
      assert.ok(!html.includes('<script>'));
      assert.ok(html.includes('&lt;script&gt;'));
      assert.ok(!text.includes(tokBody.token) && !html.includes(tokBody.token));
    }

    // Re-revoking the same token sends nothing.
    smtp.clear();
    const revAgain = await app.inject({
      method: 'DELETE',
      url: `/tokens/${tokBody.id}`,
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(revAgain.statusCode, 200);
    assert.equal(smtp.messages.length, 0);
  } finally {
    await smtp.close();
    restoreEnv(envSnap);
  }
});

test('connection_revoked & connection_rotated: mail owners/admins only, never leak token or signingSecret', async () => {
  const envSnap = saveEnv();
  const smtp = await startFakeSmtp();
  try {
    configureMailEnv(smtp);
    const owner = await registerUser(app, 'Conn Owner');
    await superC.query(`UPDATE workspaces SET name = $1 WHERE id = $2`, ['Conn WS', owner.workspaceId]);
    const admin = await addMemberToWorkspace(app, owner.token, owner.workspaceId, 'admin', 'Conn Admin');
    const editor = await addMemberToWorkspace(app, owner.token, owner.workspaceId, 'editor', 'Conn Editor');

    const connRes = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/connections`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { name: 'Prod Hook', kind: 'custom', level: 'read' },
    });
    assert.equal(connRes.statusCode, 201);
    const conn1 = JSON.parse(connRes.body) as { id: string; token: string; signingSecret: string };
    smtp.clear();

    // Rotate connection -> 2 mails (owner + admin, not editor), no secrets.
    const rotRes = await app.inject({
      method: 'POST',
      url: `/connections/${conn1.id}/rotate`,
      headers: { authorization: `Bearer ${owner.token}` },
    });
    assert.equal(rotRes.statusCode, 200);
    const conn2 = JSON.parse(rotRes.body) as { token: string; signingSecret: string };
    assert.equal(smtp.messages.length, 2);
    assert.deepEqual(smtp.messages.flatMap((m) => m.rcptTo).sort(), [admin.email, owner.email].sort());
    assert.ok(!smtp.messages.flatMap((m) => m.rcptTo).includes(editor.email));
    for (const msg of smtp.messages) {
      assert.equal(msg.headers.subject, 'Connection credentials rotated in Conn WS');
      const { text, html } = assertNoPrefsLink(msg.body);
      assert.ok(text.includes('Prod Hook'));
      assert.ok(text.includes('Conn Owner'));
      for (const secret of [conn1.token, conn1.signingSecret, conn2.token, conn2.signingSecret]) {
        assert.ok(!text.includes(secret) && !html.includes(secret), 'connection secret never in rotated mail');
      }
    }
    smtp.clear();

    // Revoke connection -> 2 mails (owner + admin), no secrets.
    const revRes = await app.inject({
      method: 'DELETE',
      url: `/connections/${conn1.id}`,
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(revRes.statusCode, 200);
    assert.equal(smtp.messages.length, 2);
    for (const msg of smtp.messages) {
      assert.equal(msg.headers.subject, 'Connection revoked in Conn WS');
      const { text, html } = assertNoPrefsLink(msg.body);
      assert.ok(text.includes('Prod Hook'));
      assert.ok(text.includes('Conn Admin'));
      for (const secret of [conn1.token, conn1.signingSecret, conn2.token, conn2.signingSecret]) {
        assert.ok(!text.includes(secret) && !html.includes(secret), 'connection secret never in revoked mail');
      }
    }

    // Re-revoking sends nothing.
    smtp.clear();
    const revAgain = await app.inject({
      method: 'DELETE',
      url: `/connections/${conn1.id}`,
      headers: { authorization: `Bearer ${admin.token}` },
    });
    assert.equal(revAgain.statusCode, 200);
    assert.equal(smtp.messages.length, 0);
  } finally {
    await smtp.close();
    restoreEnv(envSnap);
  }
});

test('repeated_failed_signins: threshold 5, 1h cooldown, success clears, unknown email byte-identical, bounded Map', async () => {
  const envSnap = saveEnv();
  const smtp = await startFakeSmtp();
  resetFailedSigninTracker();
  try {
    configureMailEnv(smtp);
    const user = await registerUser(app, 'Signin User');
    smtp.clear();

    // 4 failures -> 0 mails
    for (let i = 1; i <= 4; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/auth/login',
        payload: { email: user.email, password: `wrong-${i}` },
      });
      assert.equal(res.statusCode, 401);
    }
    await flushMailJobs();
    assert.equal(smtp.messages.length, 0);

    // 5th failure -> 1 mail
    const fail5 = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email: user.email, password: 'wrong-5' },
    });
    assert.equal(fail5.statusCode, 401);
    await flushMailJobs();
    assert.equal(smtp.messages.length, 1);

    await flushMailJobs();
    const msg = smtp.messages[0];
    assert.deepEqual(msg.rcptTo, [user.email]);
    assert.equal(msg.headers.subject, 'Failed sign-in attempts on your Jotbury account');
    const { text, html } = assertNoPrefsLink(msg.body);
    assert.ok(text.includes('https://jotbury.example.com/forgot-password'));
    assert.ok(html.includes('https://jotbury.example.com/forgot-password'));
    assert.ok(text.toLowerCase().includes('several failed sign-in attempts'));
    assert.ok(!text.includes('127.0.0.1'), 'no IP address in mail');

    // 6th failure inside 1 hour -> 0 additional mails
    smtp.clear();
    const fail6 = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email: user.email, password: 'wrong-6' },
    });
    assert.equal(fail6.statusCode, 401);
    await flushMailJobs();
    assert.equal(smtp.messages.length, 0);

    // Successful login clears counter (and cooldown) so 4 failures send nothing, 5th sends 1.
    const okLogin = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email: user.email, password: 'password123' },
    });
    assert.equal(okLogin.statusCode, 200);
    for (let i = 1; i <= 4; i++) {
      await app.inject({
        method: 'POST',
        url: '/auth/login',
        payload: { email: user.email, password: `wrong-after-${i}` },
      });
    }
    await flushMailJobs();
    assert.equal(smtp.messages.length, 0, '4 failures after successful login send nothing');
    await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email: user.email, password: 'wrong-after-5' },
    });
    await flushMailJobs();
    assert.equal(smtp.messages.length, 1, '5th failure after successful login sends 1 mail');
    smtp.clear();

    // Unknown email: 5+ failures send nothing, and response is byte-identical to known email with wrong password.
    const unknownEmail = `nobody-${Date.now().toString(36)}@example.com`;
    let unknownResBody = '';
    let unknownStatus = 0;
    for (let i = 1; i <= 6; i++) {
      const r = await app.inject({
        method: 'POST',
        url: '/auth/login',
        payload: { email: unknownEmail, password: 'wrong' },
      });
      unknownStatus = r.statusCode;
      unknownResBody = r.body;
    }
    await flushMailJobs();
    assert.equal(smtp.messages.length, 0);
    assert.equal(unknownStatus, fail5.statusCode);
    assert.equal(unknownResBody, fail5.body);

    // Map cap: 10,050 distinct emails stay <= 10,000.
    resetFailedSigninTracker();
    const now = Date.now();
    for (let i = 0; i < 10_050; i++) {
      recordFailedSignin(`cap-${i}@example.com`, now);
    }
    assert.ok(getFailedSigninTrackerSize() <= 10_000, 'failed sign-in map stays under 10,000 cap');
  } finally {
    resetFailedSigninTracker();
    await smtp.close();
    restoreEnv(envSnap);
  }
});

test('invite_revoked: mails invitee with no link, skips expired/accepted, uses the ordinary quota', async () => {
  const envSnap = saveEnv();
  const smtp = await startFakeSmtp();
  try {
    configureMailEnv(smtp);
    const owner = await registerUser(app, 'InvRev Owner');
    await superC.query(`UPDATE workspaces SET name = $1 WHERE id = $2`, ['Invite WS', owner.workspaceId]);

    // Pending valid invite -> revoke sends 1 mail with no link.
    const inviteeEmail = `revokee-${Date.now().toString(36)}@example.com`;
    const invRes = await app.inject({
      method: 'POST',
      url: '/invites',
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { workspaceId: owner.workspaceId, email: inviteeEmail, role: 'editor' },
    });
    assert.equal(invRes.statusCode, 200);
    const invRow = (
      await superC.query<{ id: string }>(`SELECT id FROM invites WHERE lower(email) = lower($1)`, [inviteeEmail])
    ).rows[0];
    smtp.clear();

    const revRes = await app.inject({
      method: 'DELETE',
      url: `/workspaces/${owner.workspaceId}/invites/${invRow.id}`,
      headers: { authorization: `Bearer ${owner.token}` },
    });
    assert.equal(revRes.statusCode, 200);
    assert.equal(smtp.messages.length, 1);

    const msg = smtp.messages[0];
    assert.deepEqual(msg.rcptTo, [inviteeEmail]);
    assert.equal(msg.headers.subject, 'Your invitation to Invite WS was withdrawn');
    const { text, html } = assertNoPrefsLink(msg.body);
    assert.ok(text.includes('Invite WS'));
    assert.ok(text.includes('InvRev Owner'));
    assert.ok(!text.includes('https://') && !html.includes('https://'), 'invite_revoked contains no link');
    smtp.clear();

    // Expired invite -> revoke succeeds (200) and sends nothing.
    const expEmail = `expired-${Date.now().toString(36)}@example.com`;
    await app.inject({
      method: 'POST',
      url: '/invites',
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { workspaceId: owner.workspaceId, email: expEmail, role: 'editor' },
    });
    const expRow = (
      await superC.query<{ id: string }>(`SELECT id FROM invites WHERE lower(email) = lower($1)`, [expEmail])
    ).rows[0];
    await superC.query(`UPDATE invites SET expires_at = now() - interval '1 hour' WHERE id = $1`, [expRow.id]);
    smtp.clear();

    const revExp = await app.inject({
      method: 'DELETE',
      url: `/workspaces/${owner.workspaceId}/invites/${expRow.id}`,
      headers: { authorization: `Bearer ${owner.token}` },
    });
    assert.equal(revExp.statusCode, 200);
    assert.equal(smtp.messages.length, 0, 'expired invite revoke sends nothing');

    // invite_revoked shares the ordinary quota (5/hr) with the invite mails themselves (audit run-7): the invite and
    // revoke mails of cycles 1-2 go out, cycle 3's invite is the fifth ordinary mail, so its revoke mail is held.
    const capTarget = `caprev-${Date.now().toString(36)}@example.com`;
    for (let i = 1; i <= 3; i++) {
      await app.inject({
        method: 'POST',
        url: '/invites',
        headers: { authorization: `Bearer ${owner.token}` },
        payload: { workspaceId: owner.workspaceId, email: capTarget, role: 'editor' },
      });
      const r = (
        await superC.query<{ id: string }>(
          `SELECT id FROM invites WHERE lower(email) = lower($1) ORDER BY created_at DESC LIMIT 1`,
          [capTarget],
        )
      ).rows[0];
      smtp.clear();
      const del = await app.inject({
        method: 'DELETE',
        url: `/workspaces/${owner.workspaceId}/invites/${r.id}`,
        headers: { authorization: `Bearer ${owner.token}` },
      });
      assert.equal(del.statusCode, 200);
      if (i <= 2) {
        assert.equal(smtp.messages.length, 1, `revoke mail of cycle ${i} sent`);
      } else {
        assert.equal(smtp.messages.length, 0, 'sixth ordinary mail within 1h is rate-limited');
      }
    }
  } finally {
    await smtp.close();
    restoreEnv(envSnap);
  }
});

test('member_left: mails owners/admins (honours switch), never mails or charges leaver', async () => {
  const envSnap = saveEnv();
  const smtp = await startFakeSmtp();
  try {
    configureMailEnv(smtp);
    const owner = await registerUser(app, 'Left Owner');
    await superC.query(`UPDATE workspaces SET name = $1 WHERE id = $2`, ['Left WS', owner.workspaceId]);
    const adminOn = await addMemberToWorkspace(app, owner.token, owner.workspaceId, 'admin', 'Admin On');
    const adminOff = await addMemberToWorkspace(app, owner.token, owner.workspaceId, 'admin', 'Admin Off');
    const editor = await addMemberToWorkspace(app, owner.token, owner.workspaceId, 'editor', 'Staying Editor');
    const leaver = await addMemberToWorkspace(app, owner.token, owner.workspaceId, 'editor', 'Departing User');

    // adminOff opts out of member_left.
    const prefOff = await app.inject({
      method: 'PUT',
      url: '/api/notification-preferences/member_left',
      headers: { authorization: `Bearer ${adminOff.token}` },
      payload: { enabled: false },
    });
    assert.equal(prefOff.statusCode, 200);
    smtp.clear();

    const leaveRes = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/leave`,
      headers: { authorization: `Bearer ${leaver.token}` },
    });
    assert.equal(leaveRes.statusCode, 200);
    assert.equal(smtp.messages.length, 2, 'only owner and adminOn receive member_left');

    const rcpts = smtp.messages.flatMap((m) => m.rcptTo).sort();
    assert.deepEqual(rcpts, [adminOn.email, owner.email].sort());
    assert.ok(!rcpts.includes(adminOff.email));
    assert.ok(!rcpts.includes(editor.email));
    assert.ok(!rcpts.includes(leaver.email));

    for (const msg of smtp.messages) {
      assert.equal(msg.headers.subject, 'Departing User left Left WS on Jotbury');
      assertHasPrefsLink(msg.body);
    }

    // Verify leaver was NOT charged in email_outbox.
    const leaverHash = hashRecipient(leaver.email);
    const outboxRows = await superC.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM email_outbox WHERE to_hash = $1 AND template = 'member_left'`,
      [leaverHash],
    );
    assert.equal(Number(outboxRows.rows[0].count), 0);
  } finally {
    await smtp.close();
    restoreEnv(envSnap);
  }
});

test('access_removed: mails grantee with page title only, honours switch, skips non-members', async () => {
  const envSnap = saveEnv();
  const smtp = await startFakeSmtp();
  try {
    configureMailEnv(smtp);
    const owner = await registerUser(app, 'Access Owner');
    const grantee = await addMemberToWorkspace(app, owner.token, owner.workspaceId, 'viewer', 'Grantee Viewer');

    const pageRes = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/pages`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { title: 'Secret <script>p()</script> Plan', visibility: 'private' },
    });
    assert.equal(pageRes.statusCode, 200);
    const page = JSON.parse(pageRes.body) as { id: string };

    // Add doc content that must NEVER appear in access_removed email.
    const secretBodyText = 'CONFIDENTIAL_PAGE_BODY_DO_NOT_LEAK';
    await app.inject({
      method: 'PUT',
      url: `/pages/${page.id}/blocks`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: {
        blocks: [
          {
            id: crypto.randomUUID(),
            type: 'doc',
            position: 'V',
            content: JSON.stringify({
              type: 'doc',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: secretBodyText }] }],
            }),
          },
        ],
      },
    });

    await app.inject({
      method: 'PUT',
      url: `/pages/${page.id}/access/grants`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { userId: grantee.userId, role: 'viewer' },
    });
    smtp.clear();

    // Remove grant -> 1 mail to grantee.
    const rmGrant = await app.inject({
      method: 'DELETE',
      url: `/pages/${page.id}/access/grants/${grantee.userId}`,
      headers: { authorization: `Bearer ${owner.token}` },
    });
    assert.equal(rmGrant.statusCode, 200);
    assert.equal(smtp.messages.length, 1);
    const msg = smtp.messages[0];
    assert.deepEqual(msg.rcptTo, [grantee.email]);
    const { text, html } = assertHasPrefsLink(msg.body);
    assert.ok(!html.includes('<script>'));
    assert.ok(html.includes('&lt;script&gt;'));
    assert.ok(!text.includes(secretBodyText) && !html.includes(secretBodyText), 'no page content in mail');

    // Opt-out respected.
    await app.inject({
      method: 'PUT',
      url: '/api/notification-preferences/access_removed',
      headers: { authorization: `Bearer ${grantee.token}` },
      payload: { enabled: false },
    });
    await app.inject({
      method: 'PUT',
      url: `/pages/${page.id}/access/grants`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { userId: grantee.userId, role: 'viewer' },
    });
    smtp.clear();
    await app.inject({
      method: 'DELETE',
      url: `/pages/${page.id}/access/grants/${grantee.userId}`,
      headers: { authorization: `Bearer ${owner.token}` },
    });
    assert.equal(smtp.messages.length, 0, 'opted-out grantee receives nothing');

    // Re-enable preference, remove member from workspace, then remove grant -> non-member receives nothing.
    await app.inject({
      method: 'PUT',
      url: '/api/notification-preferences/access_removed',
      headers: { authorization: `Bearer ${grantee.token}` },
      payload: { enabled: true },
    });
    await app.inject({
      method: 'PUT',
      url: `/pages/${page.id}/access/grants`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { userId: grantee.userId, role: 'viewer' },
    });
    await app.inject({
      method: 'DELETE',
      url: `/workspaces/${owner.workspaceId}/members/${grantee.userId}`,
      headers: { authorization: `Bearer ${owner.token}` },
    });
    smtp.clear();
    await app.inject({
      method: 'DELETE',
      url: `/pages/${page.id}/access/grants/${grantee.userId}`,
      headers: { authorization: `Bearer ${owner.token}` },
    });
    assert.equal(smtp.messages.length, 0, 'non-member receives nothing');
  } finally {
    await smtp.close();
    restoreEnv(envSnap);
  }
});

test('repeated_failed_signins: notifier does no config/render work inside the caller stack (timing oracle)', async () => {
  const envSnap = saveEnv();
  const smtp = await startFakeSmtp();
  const realEnv = process.env;
  try {
    configureMailEnv(smtp);
    const run = async (userId: string | null): Promise<{ sync: string[]; after: string[] }> => {
      const seen: string[] = [];
      process.env = new Proxy(realEnv, {
        get(t, k, r) {
          if (typeof k === 'string' && ((k.startsWith('MAIL_') && k !== 'MAIL_DETACH') || k === 'PUBLIC_BASE_URL')) seen.push(k);
          return Reflect.get(t, k, r);
        },
      });
      const p = notifyRepeatedFailedSignins({ userId, email: 'timing@example.com' });
      const sync = [...seen];
      await p;
      process.env = realEnv;
      return { sync, after: [...seen] };
    };
    const known = await run('00000000-0000-0000-0000-000000000001');
    const unknown = await run(null);
    // Nothing is read synchronously for either: the first statement of the job yields.
    assert.deepEqual(known.sync, [], 'known account: no mail config read before the first await');
    assert.deepEqual(unknown.sync, [], 'unknown account: no mail config read before the first await');
    assert.ok(known.after.length > 0, 'known account does the mail work after yielding');
    assert.equal(unknown.after.length, 0, 'unknown account does no mail work');
  } finally {
    process.env = realEnv;
    await smtp.close();
    restoreEnv(envSnap);
  }
});

test('recordFailedSignin result sequence does not depend on whether the account exists', async () => {
  resetFailedSigninTracker();
  const now = Date.now();
  const seq = (email: string) => [0, 1, 2, 3, 4, 5].map((i) => recordFailedSignin(email, now + i));
  const registered = await registerUser(app, 'Seq User');
  const a = seq(registered.email);
  const b = seq(`ghost-${Date.now().toString(36)}@example.com`);
  assert.deepEqual(a, [false, false, false, false, true, false]);
  assert.deepEqual(a, b);
  resetFailedSigninTracker();
});

test('failed-signin tracker: flooding cannot evict an active cooldown', () => {
  resetFailedSigninTracker();
  const now = Date.now();
  const victim = 'victim@example.com';
  for (let i = 0; i < 4; i++) assert.equal(recordFailedSignin(victim, now), false);
  assert.equal(recordFailedSignin(victim, now), true, 'victim notified once');
  for (let i = 0; i < 10_000; i++) recordFailedSignin(`flood-${i}@example.com`, now + 1);
  assert.ok(getFailedSigninTrackerSize() <= 10_000);
  for (let i = 0; i < 5; i++) {
    assert.equal(recordFailedSignin(victim, now + 2 + i), false, 'cooldown survives the flood');
  }
  assert.ok(getFailedSigninTrackerSize() <= 10_000);
  resetFailedSigninTracker();
});

test('failed-signin tracker: when every bucket holds a cooldown, new keys are not tracked', () => {
  resetFailedSigninTracker();
  const now = Date.now();
  for (let i = 0; i < 10_000; i++) {
    for (let j = 0; j < 5; j++) recordFailedSignin(`full-${i}@example.com`, now);
  }
  assert.equal(getFailedSigninTrackerSize(), 10_000);
  for (let j = 0; j < 6; j++) {
    assert.equal(recordFailedSignin('newcomer@example.com', now + 1), false);
  }
  assert.equal(getFailedSigninTrackerSize(), 10_000);
  // Existing keys still tracked; after the cooldown elapses the full map frees up again.
  const later = now + 2 * 60 * 60 * 1000;
  for (let j = 0; j < 4; j++) recordFailedSignin('newcomer@example.com', later);
  assert.equal(recordFailedSignin('newcomer@example.com', later), true);
  assert.ok(getFailedSigninTrackerSize() <= 10_000);
  resetFailedSigninTracker();
});

test('suggestion_waiting: an admin who cannot read a private page gets no mail (title or URL)', async () => {
  const envSnap = saveEnv();
  const smtp = await startFakeSmtp();
  resetSuggestionMailLimiter();
  try {
    configureMailEnv(smtp);
    const owner = await registerUser(app, 'Priv Owner');
    const admin = await addMemberToWorkspace(app, owner.token, owner.workspaceId, 'admin', 'Priv Admin');
    const conn = await createConnection(owner.userId, owner.workspaceId, {
      name: 'Priv Suggester',
      kind: 'ai_agent',
      level: 'suggest',
    }, 0);
    const runtimeConn: ConnectionRuntimeRecord = {
      id: conn.id,
      workspaceId: conn.workspaceId,
      name: conn.name,
      kind: conn.kind,
      level: conn.level,
      effectiveLevel: conn.effectiveLevel,
      scope: conn.scope,
      pageIds: conn.pageIds,
      readsUntrustedContent: conn.readsUntrustedContent,
      createdBy: conn.createdBy,
      enabled: conn.enabled,
      revokedAt: null,
    };
    const mk = async (title: string, visibility: 'private' | 'workspace') => {
      const r = await app.inject({
        method: 'POST',
        url: `/workspaces/${owner.workspaceId}/pages`,
        headers: { authorization: `Bearer ${owner.token}` },
        payload: { title, visibility },
      });
      assert.equal(r.statusCode, 200);
      return JSON.parse(r.body) as { id: string };
    };
    const doc = {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x' }] }],
    };
    const priv = await mk('TOP-SECRET-PRIVATE-TITLE', 'private');
    smtp.clear();
    await createSuggestionForConnection(runtimeConn, priv.id, { document: doc });
    const rcpts = smtp.messages.flatMap((m) => m.rcptTo);
    assert.deepEqual(rcpts, [owner.email], 'only the page owner is mailed');
    assert.ok(!rcpts.includes(admin.email));
    const adminBodies = smtp.messages.filter((m) => m.rcptTo.includes(admin.email));
    assert.equal(adminBodies.length, 0);

    resetSuggestionMailLimiter();
    smtp.clear();
    const pub = await mk('Visible Page', 'workspace');
    await createSuggestionForConnection(runtimeConn, pub.id, { document: doc });
    assert.deepEqual(smtp.messages.flatMap((m) => m.rcptTo).sort(), [admin.email, owner.email].sort());
  } finally {
    resetSuggestionMailLimiter();
    await smtp.close();
    restoreEnv(envSnap);
  }
});

test('suggestion_waiting: mails owners/admins with 1h per-connection rate limit, honours switch, no page body', async () => {
  const envSnap = saveEnv();
  const smtp = await startFakeSmtp();
  resetSuggestionMailLimiter();
  try {
    configureMailEnv(smtp);
    const owner = await registerUser(app, 'Sug Owner');
    const admin = await addMemberToWorkspace(app, owner.token, owner.workspaceId, 'admin', 'Sug Admin');
    const editor = await addMemberToWorkspace(app, owner.token, owner.workspaceId, 'editor', 'Sug Editor');

    const pageRes = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/pages`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { title: 'Roadmap <script>x()</script>', visibility: 'workspace' },
    });
    assert.equal(pageRes.statusCode, 200);
    const page = JSON.parse(pageRes.body) as { id: string };

    const conn = await createConnection(owner.userId, owner.workspaceId, {
      name: 'AI Suggester',
      kind: 'ai_agent',
      level: 'suggest',
    }, 0);
    const runtimeConn: ConnectionRuntimeRecord = {
      id: conn.id,
      workspaceId: conn.workspaceId,
      name: conn.name,
      kind: conn.kind,
      level: conn.level,
      effectiveLevel: conn.effectiveLevel,
      scope: conn.scope,
      pageIds: conn.pageIds,
      readsUntrustedContent: conn.readsUntrustedContent,
      createdBy: conn.createdBy,
      enabled: conn.enabled,
      revokedAt: null,
    };
    smtp.clear();

    const secretSuggestionText = 'SUGGESTION_BODY_TEXT_NOT_IN_MAIL';
    await createSuggestionForConnection(runtimeConn, page.id, {
      document: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: secretSuggestionText }] }],
      },
      summary: 'Update intro',
    });
    assert.equal(smtp.messages.length, 2);
    const rcpts = smtp.messages.flatMap((m) => m.rcptTo).sort();
    assert.deepEqual(rcpts, [admin.email, owner.email].sort());
    assert.ok(!rcpts.includes(editor.email));

    for (const msg of smtp.messages) {
      const { text, html } = assertHasPrefsLink(msg.body);
      assert.ok(text.includes('AI Suggester'));
      assert.ok(text.includes(`https://jotbury.example.com/page/${page.id}`));
      assert.ok(!html.includes('<script>'));
      assert.ok(!text.includes(secretSuggestionText) && !html.includes(secretSuggestionText));
    }

    // 2nd suggestion from same connection within 1 hour -> 0 mails.
    smtp.clear();
    await createSuggestionForConnection(runtimeConn, page.id, {
      document: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Second suggestion' }] }],
      },
    });
    assert.equal(smtp.messages.length, 0, 'rate-limited to 1 mail per connection per hour');
  } finally {
    resetSuggestionMailLimiter();
    await smtp.close();
    restoreEnv(envSnap);
  }
});

test('webhook_disabled: worker sends once on auto-disable with target host only, honours switch', async () => {
  const envSnap = saveEnv();
  const smtp = await startFakeSmtp();
  try {
    configureMailEnv(smtp);
    const owner = await registerUser(app, 'WH Owner');
    await superC.query(`UPDATE workspaces SET name = $1 WHERE id = $2`, ['WH WS', owner.workspaceId]);
    const admin = await addMemberToWorkspace(app, owner.token, owner.workspaceId, 'admin', 'WH Admin');

    const whId = crypto.randomUUID();
    const whSecret = generateWebhookSecret();
    await superC.query(
      `INSERT INTO webhooks (id, workspace_id, url, secret_encrypted, events, enabled, created_by, failure_count, created_at)
       VALUES ($1, $2, $3, $4, ARRAY['page.create']::text[], true, $5, $6, now())`,
      [
        whId,
        owner.workspaceId,
        'https://hooks.example.org/secret-path/endpoint?token=whsec',
        encryptWebhookSecret(whSecret),
        owner.userId,
        AUTO_DISABLE_FAILURES - 1,
      ],
    );
    await superC.query(
      `INSERT INTO webhook_deliveries (id, webhook_id, workspace_id, event, payload, status, attempts, next_attempt_at, created_at)
       VALUES ($1, $2, $3, 'page.create', '{"ok":true}'::jsonb, 'pending', 5, now() - interval '1 minute', now())`,
      [crypto.randomUUID(), whId, owner.workspaceId],
    );
    smtp.clear();

    const closedPort = await getClosedPort();
    const summary = await processPendingDeliveries({
      claimWorkspaceIds: [owner.workspaceId],
      ssrfOptions: {
        dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
        allowLoopbackForTest: true,
      },
      timeoutMs: 1000,
    });
    void closedPort;
    assert.equal(summary.autoDisabled, 1);
    assert.equal(smtp.messages.length, 2);
    assert.deepEqual(smtp.messages.flatMap((m) => m.rcptTo).sort(), [admin.email, owner.email].sort());

    for (const msg of smtp.messages) {
      assert.equal(msg.headers.subject, 'Webhook disabled in WH WS');
      const { text, html } = assertHasPrefsLink(msg.body);
      assert.ok(text.includes('hooks.example.org'), 'target host included');
      assert.ok(!text.includes('secret-path') && !html.includes('secret-path'), 'full URL path never included');
      assert.ok(!text.includes('token=whsec') && !html.includes('token=whsec'), 'URL query never included');
      assert.ok(!text.includes(whSecret) && !html.includes(whSecret), 'webhook secret never included');
    }

    // Running worker again sends nothing.
    smtp.clear();
    const summary2 = await processPendingDeliveries({ claimWorkspaceIds: [owner.workspaceId] });
    assert.equal(summary2.autoDisabled, 0);
    assert.equal(smtp.messages.length, 0);
  } finally {
    await smtp.close();
    restoreEnv(envSnap);
  }
});

test('all new flows succeed when mail is unconfigured or SMTP port is closed', async () => {
  const envSnap = saveEnv();
  const closedPort = await getClosedPort();
  const errCalls: unknown[][] = [];
  const errMock = mock.method(console, 'error', (...args: unknown[]) => {
    errCalls.push(args);
  });

  try {
    clearMailEnv();
    process.env.WEBHOOK_SECRET_KEY = Buffer.alloc(32, 12).toString('base64');
    assert.equal(isMailConfigured(), false);

    const owner = await registerUser(app, 'Down Owner');
    const member = await addMemberToWorkspace(app, owner.token, owner.workspaceId, 'editor', 'Down Member');

    const tok = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/tokens`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { name: 'Down Tok', scopes: ['workspace:read'] },
    });
    const tokId = (JSON.parse(tok.body) as { id: string }).id;
    assert.equal(
      (await app.inject({ method: 'DELETE', url: `/tokens/${tokId}`, headers: { authorization: `Bearer ${owner.token}` } })).statusCode,
      200,
    );

    // Closed SMTP port
    process.env.MAIL_HOST = '127.0.0.1';
    process.env.MAIL_PORT = String(closedPort);
    process.env.MAIL_SECURE = 'false';
    process.env.MAIL_INSECURE_TEST = 'true';
    process.env.PUBLIC_BASE_URL = 'https://jotbury.example.com';

    const leaveRes = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/leave`,
      headers: { authorization: `Bearer ${member.token}` },
    });
    assert.equal(leaveRes.statusCode, 200);

    const logged = errCalls.flat().map(String).join(' ');
    assert.ok(!logged.includes(owner.email));
    assert.ok(!logged.includes(member.email));
  } finally {
    errMock.mock.restore();
    restoreEnv(envSnap);
  }
});
