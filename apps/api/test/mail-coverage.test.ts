import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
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
  setMaxSuggestionMailKeysForTest,
  type ConnectionRuntimeRecord,
} from '../src/connections/service.ts';
import { appAuthPrisma } from '../src/db.ts';
import {
  flushMailJobs,
  notifyInviteRevoked,
  notifyMemberLeft,
  notifyRepeatedFailedSignins,
  notifySuggestionWaiting,
  notifyWebhookDisabled,
} from '../src/mail/notify.ts';
import { resolveViewFilter } from '@jotbury/shared';
import { createApiToken, revokeApiToken } from '../src/tokens/service.ts';
import { AUTO_DISABLE_FAILURES, processPendingDeliveries } from '../src/webhooks/worker.ts';
import { startFakeSmtp, type FakeSmtpServer } from './fake-smtp.ts';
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
  process.env.MAIL_PASSWORD = 'smtp-secret-password-cov';
  process.env.PUBLIC_BASE_URL = 'https://jotbury.example.com';
  process.env.WEBHOOK_SECRET_KEY = Buffer.alloc(32, 13).toString('base64');
}

async function registerUser(
  app: App,
  name: string,
): Promise<{ token: string; workspaceId: string; userId: string; email: string }> {
  const email = `mailcov-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}@example.com`;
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

async function setPref(token: string, kind: string, enabled: boolean): Promise<void> {
  const res = await app.inject({
    method: 'PUT',
    url: `/api/notification-preferences/${kind}`,
    headers: { authorization: `Bearer ${token}` },
    payload: { enabled },
  });
  assert.equal(res.statusCode, 200, `pref ${kind} failed: ${res.body}`);
}

async function createPage(token: string, workspaceId: string, title: string, visibility: 'private' | 'workspace') {
  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/pages`,
    headers: { authorization: `Bearer ${token}` },
    payload: { title, visibility },
  });
  assert.equal(res.statusCode, 200, `page create failed: ${res.body}`);
  return JSON.parse(res.body) as { id: string };
}

/** An input object whose `key` property throws (code EBOOM) when a notifier reads it. */
function boomOn<T extends object>(input: T, key: keyof T): T {
  const copy = { ...input };
  Object.defineProperty(copy, key, {
    get() {
      throw Object.assign(new Error('boom'), { code: 'EBOOM' });
    },
  });
  return copy;
}

/**
 * Runs `fn` while PUBLIC_BASE_URL reads normally once (the isMailConfigured check) and as unset on
 * every later read: models the config disappearing between the two reads inside a notifier.
 */
async function withBaseUrlVanishing(fn: () => Promise<void>): Promise<void> {
  const realEnv = process.env;
  let reads = 0;
  process.env = new Proxy(realEnv, {
    get(target, prop) {
      if (prop === 'PUBLIC_BASE_URL') {
        reads += 1;
        if (reads > 1) return undefined;
      }
      return target[prop as string];
    },
  });
  try {
    await fn();
  } finally {
    process.env = realEnv;
  }
}

function captureErrors(): { lines: () => string[]; restore: () => void } {
  const calls: string[] = [];
  const m = mock.method(console, 'error', (...args: unknown[]) => {
    calls.push(args.map(String).join(' '));
  });
  return { lines: () => calls, restore: () => m.mock.restore() };
}

let app: App;
let superC: pg.Client;

/**
 * Insert a member-less user with a blank email. `users.email` is unique, so a blank-email row left behind by an aborted
 * earlier run (killed process, crashed test) would fail every later run against the same database: sweep those first.
 */
async function insertBlankEmailUser(id: string, workspaceId: string): Promise<void> {
  await superC.query(`DELETE FROM workspace_members WHERE user_id IN (SELECT id FROM users WHERE email = '')`);
  await superC.query(`DELETE FROM users WHERE email = ''`);
  await superC.query(
    `INSERT INTO users (id, email, password_hash, name, created_at) VALUES ($1, '', 'x', 'Blank Email', now())`,
    [id],
  );
  await superC.query(
    `INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES ($1, $2, 'admin', now())`,
    [workspaceId, id],
  );
}
let smtp: FakeSmtpServer;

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

test('every mail notifier stays silent when mail is not configured', async () => {
  const envSnap = saveEnv();
  smtp = await startFakeSmtp();
  try {
    clearMailEnv();
    await notifyRepeatedFailedSignins({ userId: 'u-1', email: 'nobody@example.com' });
    await notifyInviteRevoked({
      workspaceId: 'w-1',
      workspaceName: 'W',
      inviterName: 'I',
      email: 'nobody@example.com',
      revokedByUserId: 'u-1',
    });
    await notifyMemberLeft({
      workspaceId: 'w-1',
      workspaceName: 'W',
      leaverUserId: 'u-2',
      leaverName: 'L',
      admins: [{ userId: 'u-1', email: 'nobody@example.com' }],
    });
    await notifySuggestionWaiting({
      workspaceId: 'w-1',
      actorUserId: 'u-1',
      pageId: 'p-1',
      pageTitle: 'T',
      connectionName: 'C',
    });
    await notifyWebhookDisabled({ workspaceId: 'w-1', actorUserId: 'u-1', targetUrl: 'https://h.example.org/x' });
    await flushMailJobs();
    assert.equal(smtp.messages.length, 0);
  } finally {
    await smtp.close();
    restoreEnv(envSnap);
  }
});

test('notifiers send nothing when the public base URL disappears after the configured check', async () => {
  const envSnap = saveEnv();
  smtp = await startFakeSmtp();
  try {
    configureMailEnv(smtp);
    await withBaseUrlVanishing(() =>
      notifyRepeatedFailedSignins({ userId: 'u-1', email: 'nobody@example.com' }),
    );
    await withBaseUrlVanishing(() =>
      notifyMemberLeft({
        workspaceId: 'w-1',
        workspaceName: 'W',
        leaverUserId: 'u-2',
        leaverName: 'L',
        admins: [{ userId: 'u-1', email: 'nobody@example.com' }],
      }),
    );
    await withBaseUrlVanishing(() =>
      notifySuggestionWaiting({
        workspaceId: 'w-1',
        actorUserId: 'u-1',
        pageId: 'p-1',
        pageTitle: 'T',
        connectionName: 'C',
      }),
    );
    await withBaseUrlVanishing(() =>
      notifyWebhookDisabled({ workspaceId: 'w-1', actorUserId: 'u-1', targetUrl: 'https://h.example.org/x' }),
    );
    await flushMailJobs();
    assert.equal(smtp.messages.length, 0);
  } finally {
    await smtp.close();
    restoreEnv(envSnap);
  }
});

test('notifier failures are logged by template with a safe code and never thrown', async () => {
  const envSnap = saveEnv();
  smtp = await startFakeSmtp();
  const errs = captureErrors();
  try {
    configureMailEnv(smtp);
    await notifyRepeatedFailedSignins(boomOn({ userId: 'u-1', email: 'nobody@example.com' }, 'userId'));
    await notifyInviteRevoked(
      boomOn(
        {
          workspaceId: 'w-1',
          workspaceName: 'W',
          inviterName: 'I',
          email: 'nobody@example.com',
          revokedByUserId: 'u-1',
        },
        'workspaceName',
      ),
    );
    await notifyMemberLeft(
      boomOn(
        {
          workspaceId: 'w-1',
          workspaceName: 'W',
          leaverUserId: 'u-2',
          leaverName: 'L',
          admins: [{ userId: 'u-1', email: 'nobody@example.com' }],
        },
        'admins',
      ),
    );
    await notifySuggestionWaiting(
      boomOn(
        { workspaceId: 'w-1', actorUserId: 'u-1', pageId: 'p-1', pageTitle: 'T', connectionName: 'C' },
        'actorUserId',
      ),
    );
    await notifyWebhookDisabled(
      boomOn({ workspaceId: 'w-1', actorUserId: 'u-1', targetUrl: 'https://h.example.org/x' }, 'actorUserId'),
    );
    await flushMailJobs();

    const logged = errs.lines().map((l) => JSON.parse(l) as Record<string, string>);
    const byTemplate = (t: string) => logged.find((l) => l.template === t);
    assert.equal(byTemplate('repeated_failed_signins')?.msg, 'security mail notify failed');
    assert.equal(byTemplate('invite_revoked')?.msg, 'security mail notify failed');
    assert.equal(byTemplate('member_left')?.msg, 'notification mail failed');
    assert.equal(byTemplate('suggestion_waiting')?.msg, 'notification mail failed');
    assert.equal(byTemplate('webhook_disabled')?.msg, 'notification mail failed');
    for (const t of [
      'repeated_failed_signins',
      'invite_revoked',
      'member_left',
      'suggestion_waiting',
      'webhook_disabled',
    ]) {
      assert.equal(byTemplate(t)?.code, 'EBOOM', `${t} logs the safe error code`);
    }
    assert.equal(smtp.messages.length, 0);
  } finally {
    errs.restore();
    await smtp.close();
    restoreEnv(envSnap);
  }
});

test('member_left: an admin list holding only the leaver sends nothing', async () => {
  const envSnap = saveEnv();
  smtp = await startFakeSmtp();
  try {
    configureMailEnv(smtp);
    await notifyMemberLeft({
      workspaceId: 'w-1',
      workspaceName: 'W',
      leaverUserId: 'u-leaver',
      leaverName: 'L',
      admins: [
        { userId: 'u-leaver', email: 'leaver@example.com' },
        { userId: 'u-blank', email: '' },
      ],
    });
    await flushMailJobs();
    assert.equal(smtp.messages.length, 0);
  } finally {
    await smtp.close();
    restoreEnv(envSnap);
  }
});

test('suggestion_waiting: skips blank-email admins and admins who switched it off; sends nothing when nobody can read the page', async () => {
  const envSnap = saveEnv();
  smtp = await startFakeSmtp();
  const blankId = crypto.randomUUID();
  const errs = captureErrors();
  try {
    configureMailEnv(smtp);
    const owner = await registerUser(app, 'Cov Sug Owner');
    const adminOff = await addMemberToWorkspace(app, owner.token, owner.workspaceId, 'admin', 'Cov Sug Off');
    const editor = await addMemberToWorkspace(app, owner.token, owner.workspaceId, 'editor', 'Cov Sug Editor');
    // A member row whose user has a blank email (never mailed).
    await insertBlankEmailUser(blankId, owner.workspaceId);
    await setPref(adminOff.token, 'suggestion_waiting', false);
    const publicPage = await createPage(owner.token, owner.workspaceId, 'Cov Public Page', 'workspace');
    smtp.clear();

    await notifySuggestionWaiting({
      workspaceId: owner.workspaceId,
      actorUserId: owner.userId,
      pageId: publicPage.id,
      pageTitle: 'Cov Public Page',
      connectionName: 'Cov Conn',
    });
    await flushMailJobs();
    assert.deepEqual(
      smtp.messages.flatMap((m) => m.rcptTo),
      [owner.email],
      'only the opted-in admin with an address is mailed',
    );

    // A private page of an editor is unreadable to every owner/admin: nobody is mailed.
    const editorPrivate = await createPage(editor.token, owner.workspaceId, 'Cov Editor Private', 'private');
    smtp.clear();
    await notifySuggestionWaiting({
      workspaceId: owner.workspaceId,
      actorUserId: owner.userId,
      pageId: editorPrivate.id,
      pageTitle: 'Cov Editor Private',
      connectionName: 'Cov Conn',
    });
    await flushMailJobs();
    assert.equal(smtp.messages.length, 0);
    assert.deepEqual(errs.lines().filter((l) => l.includes('mail')), [], 'the blank address was skipped, not attempted');
  } finally {
    errs.restore();
    await superC.query(`DELETE FROM workspace_members WHERE user_id = $1`, [blankId]);
    await superC.query(`DELETE FROM users WHERE id = $1`, [blankId]);
    await smtp.close();
    restoreEnv(envSnap);
  }
});

test('webhook_disabled: host fallbacks, occurredAt default, missing actor, blank-email and opted-out admins', async () => {
  const envSnap = saveEnv();
  smtp = await startFakeSmtp();
  const blankId = crypto.randomUUID();
  const errs = captureErrors();
  try {
    configureMailEnv(smtp);
    const owner = await registerUser(app, 'Cov WH Owner');
    await superC.query(`UPDATE workspaces SET name = $1 WHERE id = $2`, ['Cov WH WS', owner.workspaceId]);
    const adminOff = await addMemberToWorkspace(app, owner.token, owner.workspaceId, 'admin', 'Cov WH Off');
    await insertBlankEmailUser(blankId, owner.workspaceId);
    await setPref(adminOff.token, 'webhook_disabled', false);
    smtp.clear();

    // No actor: nothing to read the admins with, so nothing is sent.
    await notifyWebhookDisabled({ workspaceId: owner.workspaceId, actorUserId: null, targetUrl: 'https://h.example.org/x' });
    await flushMailJobs();
    assert.equal(smtp.messages.length, 0);

    // Unparseable URL -> fixed fallback label; occurredAt omitted -> "now".
    await notifyWebhookDisabled({ workspaceId: owner.workspaceId, actorUserId: owner.userId, targetUrl: 'not a url' });
    await flushMailJobs();
    assert.equal(smtp.messages.length, 1);
    assert.deepEqual(smtp.messages[0].rcptTo, [owner.email]);
    assert.ok(smtp.messages[0].body.includes('webhook target'));
    assert.ok(!smtp.messages[0].body.includes('not a url'));

    // A URL with an empty host also falls back to the fixed label.
    smtp.clear();
    await notifyWebhookDisabled({
      workspaceId: owner.workspaceId,
      actorUserId: owner.userId,
      targetUrl: 'file:///etc/passwd',
      occurredAt: new Date('2026-11-20T18:00:00Z'),
    });
    await flushMailJobs();
    assert.equal(smtp.messages.length, 1);
    assert.ok(smtp.messages[0].body.includes('webhook target'));
    assert.ok(!smtp.messages[0].body.includes('passwd'));

    // The only mailable admin opts out: nobody is mailed.
    await setPref(owner.token, 'webhook_disabled', false);
    smtp.clear();
    await notifyWebhookDisabled({ workspaceId: owner.workspaceId, actorUserId: owner.userId, targetUrl: 'https://h.example.org/x' });
    await flushMailJobs();
    assert.equal(smtp.messages.length, 0);
    assert.deepEqual(errs.lines().filter((l) => l.includes('mail')), [], 'the blank address was skipped, not attempted');
  } finally {
    errs.restore();
    await superC.query(`DELETE FROM workspace_members WHERE user_id = $1`, [blankId]);
    await superC.query(`DELETE FROM users WHERE id = $1`, [blankId]);
    await smtp.close();
    restoreEnv(envSnap);
  }
});

test('names fall back to generic wording when the workspace or leaver row is not visible', async () => {
  const envSnap = saveEnv();
  smtp = await startFakeSmtp();
  try {
    configureMailEnv(smtp);
    await superC.query(`DROP POLICY IF EXISTS cov_hide_ws ON workspaces`);
    await superC.query(`DROP POLICY IF EXISTS cov_hide_user ON users`);

    // webhook_disabled: workspace row hidden from the actor's identity.
    const owner = await registerUser(app, 'Cov Hide Owner');
    await superC.query(`UPDATE workspaces SET name = 'COV-HIDE-WS' WHERE id = $1`, [owner.workspaceId]);
    await superC.query(
      `CREATE POLICY cov_hide_ws ON workspaces AS RESTRICTIVE FOR SELECT USING (name <> 'COV-HIDE-WS')`,
    );
    smtp.clear();
    await notifyWebhookDisabled({ workspaceId: owner.workspaceId, actorUserId: owner.userId, targetUrl: 'https://h.example.org/x' });
    await flushMailJobs();
    assert.equal(smtp.messages.length, 1);
    assert.equal(smtp.messages[0].headers.subject, 'Webhook disabled in your workspace');
    await superC.query(`DROP POLICY cov_hide_ws ON workspaces`);

    // member_left through the real leave route: workspace and leaver rows hidden under the leaver's identity.
    const owner2 = await registerUser(app, 'Cov Leave Owner');
    const leaver = await addMemberToWorkspace(app, owner2.token, owner2.workspaceId, 'editor', 'COV-HIDE-USER');
    await superC.query(`UPDATE workspaces SET name = 'COV-HIDE-WS' WHERE id = $1`, [owner2.workspaceId]);
    await superC.query(
      `CREATE POLICY cov_hide_ws ON workspaces AS RESTRICTIVE FOR SELECT USING (name <> 'COV-HIDE-WS')`,
    );
    await superC.query(
      `CREATE POLICY cov_hide_user ON users AS RESTRICTIVE FOR SELECT
         USING (name <> 'COV-HIDE-USER' OR current_user = 'notion_auth_user')`,
    );
    smtp.clear();
    const leave = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner2.workspaceId}/leave`,
      headers: { authorization: `Bearer ${leaver.token}` },
    });
    assert.equal(leave.statusCode, 200, leave.body);
    assert.equal(smtp.messages.length, 1);
    assert.deepEqual(smtp.messages[0].rcptTo, [owner2.email]);
    assert.equal(smtp.messages[0].headers.subject, 'A member left your workspace on Jotbury');
  } finally {
    await superC.query(`DROP POLICY IF EXISTS cov_hide_ws ON workspaces`);
    await superC.query(`DROP POLICY IF EXISTS cov_hide_user ON users`);
    await smtp.close();
    restoreEnv(envSnap);
  }
});

test('webhook worker: an undecryptable signing key that exhausts retries auto-disables and mails the admins', async () => {
  const envSnap = saveEnv();
  smtp = await startFakeSmtp();
  try {
    configureMailEnv(smtp);
    const owner = await registerUser(app, 'Cov Decrypt Owner');
    await superC.query(`UPDATE workspaces SET name = $1 WHERE id = $2`, ['Cov Decrypt WS', owner.workspaceId]);
    const whId = crypto.randomUUID();
    await superC.query(
      `INSERT INTO webhooks (id, workspace_id, url, secret_encrypted, events, enabled, created_by, failure_count, created_at)
       VALUES ($1, $2, $3, $4, ARRAY['page.create']::text[], true, $5, $6, now())`,
      [
        whId,
        owner.workspaceId,
        'https://hooks.example.org/decrypt',
        'not-a-valid-ciphertext',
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
    const errs = captureErrors();
    let summary;
    try {
      summary = await processPendingDeliveries({ timeoutMs: 1000, claimWorkspaceIds: [owner.workspaceId] });
    } finally {
      errs.restore();
    }
    assert.equal(summary.failed, 1);
    assert.equal(summary.autoDisabled, 1);
    assert.deepEqual(smtp.messages.flatMap((m) => m.rcptTo), [owner.email]);
    assert.equal(smtp.messages[0].headers.subject, 'Webhook disabled in Cov Decrypt WS');
    const row = await superC.query<{ enabled: boolean }>(`SELECT enabled FROM webhooks WHERE id = $1`, [whId]);
    assert.equal(row.rows[0].enabled, false);
  } finally {
    await smtp.close();
    restoreEnv(envSnap);
  }
});

test('webhook worker: an undecryptable signing key whose creator left the workspace and with no admins left still auto-disables (null actor)', async () => {
  const envSnap = saveEnv();
  smtp = await startFakeSmtp();
  try {
    configureMailEnv(smtp);
    const owner = await registerUser(app, 'Cov NoActor Owner');
    const outsider = await registerUser(app, 'Cov NoActor Creator');
    await superC.query(`UPDATE workspace_members SET role = 'viewer' WHERE workspace_id = $1`, [owner.workspaceId]);
    const whId = crypto.randomUUID();
    await superC.query(
      `INSERT INTO webhooks (id, workspace_id, url, secret_encrypted, events, enabled, created_by, failure_count, created_at)
       VALUES ($1, $2, $3, $4, ARRAY['page.create']::text[], true, $5, $6, now())`,
      [
        whId,
        owner.workspaceId,
        'https://hooks.example.org/noactor',
        'not-a-valid-ciphertext',
        outsider.userId,
        AUTO_DISABLE_FAILURES - 1,
      ],
    );
    await superC.query(
      `INSERT INTO webhook_deliveries (id, webhook_id, workspace_id, event, payload, status, attempts, next_attempt_at, created_at)
       VALUES ($1, $2, $3, 'page.create', '{"ok":true}'::jsonb, 'pending', 5, now() - interval '1 minute', now())`,
      [crypto.randomUUID(), whId, owner.workspaceId],
    );
    smtp.clear();
    const errs = captureErrors();
    let summary;
    try {
      summary = await processPendingDeliveries({ timeoutMs: 1000, claimWorkspaceIds: [owner.workspaceId] });
      await flushMailJobs();
    } finally {
      errs.restore();
    }
    assert.equal(summary.autoDisabled, 1);
    assert.equal(smtp.messages.length, 0);
    const row = await superC.query<{ enabled: boolean }>(`SELECT enabled FROM webhooks WHERE id = $1`, [whId]);
    assert.equal(row.rows[0].enabled, false);
  } finally {
    await smtp.close();
    restoreEnv(envSnap);
  }
});

test('resolveViewFilter: malformed today throws; shifted dates clamp to the 0001 and 9999 bounds', () => {
  const props = new Map([['d', { type: 'date' as const }]]);
  const resolve = (today: string, offsetDays: number) =>
    resolveViewFilter(
      { propertyId: 'd', op: 'on_or_before', value: { $today: true, offsetDays } },
      { userId: 'u', today, startOfDay: (day) => day },
      props,
    );
  assert.throws(() => resolve('not-a-date', 1), /Invalid UTC date string: "not-a-date"/);
  assert.deepEqual(resolve('0001-01-01', -1), { propertyId: 'd', op: 'on_or_before', value: '0001-01-01' });
  assert.deepEqual(resolve('9999-12-31', 1), { propertyId: 'd', op: 'on_or_before', value: '9999-12-31' });
  assert.deepEqual(resolve('2026-11-25', 1), { propertyId: 'd', op: 'on_or_before', value: '2026-11-26' });
});

test('revokeApiToken with notify:false revokes without sending the revoked mail', async () => {
  const envSnap = saveEnv();
  smtp = await startFakeSmtp();
  try {
    configureMailEnv(smtp);
    const owner = await registerUser(app, 'Cov Tok Owner');
    const created = await createApiToken(
      owner.userId,
      owner.workspaceId,
      { name: 'Cov Quiet', scopes: ['workspace:read'] },
      { notify: false, credentialVersion: 0 },
    );
    smtp.clear();
    const revoked = await revokeApiToken(owner.userId, created.id, { notify: false });
    await flushMailJobs();
    assert.equal(revoked.wasAlreadyRevoked, false);
    assert.equal(smtp.messages.length, 0);
    const row = await superC.query<{ revoked_at: Date | null }>(`SELECT revoked_at FROM api_tokens WHERE id = $1`, [created.id]);
    assert.ok(row.rows[0].revoked_at);

    // Without the option the same revoke does mail the owner/admins.
    const second = await createApiToken(owner.userId, owner.workspaceId, { name: 'Cov Loud', scopes: ['workspace:read'] }, { notify: false, credentialVersion: 0 });
    smtp.clear();
    await revokeApiToken(owner.userId, second.id);
    await flushMailJobs();
    assert.equal(smtp.messages.length, 1);
  } finally {
    await smtp.close();
    restoreEnv(envSnap);
  }
});

test('createConnection: a failed connection insert surfaces the original error even when the token rollback also fails', async () => {
  const envSnap = saveEnv();
  try {
    configureMailEnv({ host: '127.0.0.1', port: 1 });
    const owner = await registerUser(app, 'Cov Roll Owner');
    await superC.query(`DROP TRIGGER IF EXISTS cov_block_conn_insert ON connections`);
    await superC.query(`DROP TRIGGER IF EXISTS cov_block_token_update ON api_tokens`);
    await superC.query(
      `CREATE OR REPLACE FUNCTION public.cov_block_write() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN RAISE EXCEPTION 'cov forced failure on %', TG_TABLE_NAME; END $$`,
    );
    await superC.query(
      `CREATE TRIGGER cov_block_conn_insert BEFORE INSERT ON connections FOR EACH ROW
         WHEN (NEW.name = 'COV-ROLLBACK') EXECUTE FUNCTION public.cov_block_write()`,
    );
    await superC.query(
      `CREATE TRIGGER cov_block_token_update BEFORE UPDATE ON api_tokens FOR EACH ROW
         WHEN (NEW.name = 'Connection: COV-ROLLBACK') EXECUTE FUNCTION public.cov_block_write()`,
    );
    await assert.rejects(
      createConnection(owner.userId, owner.workspaceId, { name: 'COV-ROLLBACK', kind: 'custom', level: 'read' }, 0),
      /cov forced failure on connections/,
    );
    // The rollback revoke was blocked too, and its failure did not mask the original error.
    const tok = await superC.query<{ revoked_at: Date | null }>(
      `SELECT revoked_at FROM api_tokens WHERE workspace_id = $1 AND name = 'Connection: COV-ROLLBACK'`,
      [owner.workspaceId],
    );
    assert.equal(tok.rows.length, 1);
    assert.equal(tok.rows[0].revoked_at, null);

    // With the revoke unblocked, the same failure rolls the token back.
    await superC.query(`DROP TRIGGER cov_block_token_update ON api_tokens`);
    await assert.rejects(
      createConnection(owner.userId, owner.workspaceId, { name: 'COV-ROLLBACK', kind: 'custom', level: 'read' }, 0),
      /cov forced failure on connections/,
    );
    const tok2 = await superC.query<{ revoked_at: Date | null }>(
      `SELECT revoked_at FROM api_tokens WHERE workspace_id = $1 AND name = 'Connection: COV-ROLLBACK' ORDER BY created_at DESC`,
      [owner.workspaceId],
    );
    assert.equal(tok2.rows.length, 2);
    assert.ok(tok2.rows[0].revoked_at, 'second minted token was rolled back');
  } finally {
    await superC.query(`DROP TRIGGER IF EXISTS cov_block_conn_insert ON connections`);
    await superC.query(`DROP TRIGGER IF EXISTS cov_block_token_update ON api_tokens`);
    await superC.query(`DROP FUNCTION IF EXISTS public.cov_block_write()`);
    restoreEnv(envSnap);
  }
});

test('failed-signin tracker: a full map trims stale attempts out of surviving buckets and evicts a quiet bucket', () => {
  resetFailedSigninTracker();
  try {
    const t0 = 1_800_000_000_000;
    const MIN = 60_000;
    // 9,999 buckets with one fresh attempt, then one bucket (inserted last) with a stale and a fresh attempt.
    for (let i = 0; i < 9_999; i++) recordFailedSignin(`fill-${i}@example.com`, t0 + 10 * MIN);
    recordFailedSignin('mixed@example.com', t0);
    recordFailedSignin('mixed@example.com', t0 + 10 * MIN);
    assert.equal(getFailedSigninTrackerSize(), 10_000);

    // A new key 16 minutes in: the first attempt of "mixed" is out of the 15-minute window, the rest are not.
    const now = t0 + 16 * MIN;
    assert.equal(recordFailedSignin('newcomer@example.com', now), false);
    assert.equal(getFailedSigninTrackerSize(), 10_000, 'one quiet bucket was evicted to make room');

    // "mixed" survived with only its fresh attempt: four more make five and trigger exactly one notice.
    const results = [1, 2, 3, 4].map(() => recordFailedSignin('mixed@example.com', now));
    assert.deepEqual(results, [false, false, false, true]);
  } finally {
    resetFailedSigninTracker();
  }
});

test('suggestion mail limiter: purges stale keys, then evicts the oldest key when the map is full of fresh ones', async () => {
  const envSnap = saveEnv();
  smtp = await startFakeSmtp();
  const CAP = 10;
  const TOTAL = CAP + 2;
  const prefix = `covsug${Date.now().toString(36)}`;
  resetSuggestionMailLimiter();
  try {
    assert.equal(setMaxSuggestionMailKeysForTest(CAP), 10_000, 'the list the app itself keeps');
    process.env.NODE_ENV = 'production';
    setMaxSuggestionMailKeysForTest(1); // does nothing there: the list keeps CAP names below
    process.env.NODE_ENV = 'test';
    configureMailEnv(smtp);
    const owner = await registerUser(app, 'Cov Lim Owner');
    const editor = await addMemberToWorkspace(app, owner.token, owner.workspaceId, 'editor', 'Cov Lim Editor');
    const page = await createPage(editor.token, owner.workspaceId, 'Cov Limiter Page', 'workspace');
    await setPref(owner.token, 'suggestion_waiting', false);

    await superC.query(
      `INSERT INTO api_tokens (id, workspace_id, created_by, name, prefix, token_hash, scopes, created_at)
       SELECT $1::text || '-t-' || i, $2, $3, 'cov limiter ' || i, 'covlim', $1::text || '-h-' || i, ARRAY['workspace:read']::text[], now()
       FROM generate_series(0, $4::int - 1) AS i`,
      [prefix, owner.workspaceId, editor.userId, TOTAL],
    );
    await superC.query(
      `INSERT INTO connections (id, workspace_id, name, kind, level, scope, created_by, token_id, signing_secret_encrypted, enabled, created_at, updated_at)
       SELECT $1::text || '-c-' || i, $2, 'cov limiter ' || i, 'custom', 'suggest', 'workspace', $3, $1::text || '-t-' || i, 'x', true, now(), now()
       FROM generate_series(0, $4::int - 1) AS i`,
      [prefix, owner.workspaceId, editor.userId, TOTAL],
    );

    const conn = (i: number): ConnectionRuntimeRecord => ({
      id: `${prefix}-c-${i}`,
      workspaceId: owner.workspaceId,
      name: `cov limiter ${i}`,
      kind: 'custom',
      level: 'suggest',
      effectiveLevel: 'suggest',
      scope: 'workspace',
      pageIds: [],
      readsUntrustedContent: false,
      createdBy: editor.userId,
      enabled: true,
      revokedAt: null,
    });
    const doc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'cov' }] }] };
    const suggest = (i: number) => createSuggestionForConnection(conn(i), page.id, { document: doc });

    // Key 1 is the oldest fresh key. Key 0 is then recorded two hours in the past, so it is stale
    // by the time the map fills up. Keys 2..CAP-1 follow: the map sits at its cap.
    await suggest(1);
    const realNow = Date.now();
    const nowMock = mock.method(Date, 'now', () => realNow - 2 * 60 * 60 * 1000);
    try {
      await suggest(0);
    } finally {
      nowMock.mock.restore();
    }
    for (let i = 2; i < CAP; i++) await suggest(i);
    // New key CAP: the stale key 0 is purged, which makes room without evicting any fresh key.
    await suggest(CAP);
    // Turn mail back on for the owner to observe who is still rate limited. A call for a key that
    // is already cooling down changes nothing, so these probes do not disturb the map.
    await setPref(owner.token, 'suggestion_waiting', true);
    smtp.clear();
    await suggest(1);
    assert.equal(smtp.messages.length, 0, 'key 1 survived the purge of the stale key');
    // New key CAP + 1: no stale keys left, so the oldest fresh key (1) is evicted.
    await suggest(CAP + 1);
    smtp.clear();

    await suggest(CAP + 1);
    assert.equal(smtp.messages.length, 0, 'newest key is still inside its 1h cooldown');
    await suggest(2);
    assert.equal(smtp.messages.length, 0, 'key 2 was not evicted: the stale key made the room');
    await suggest(1);
    assert.equal(smtp.messages.length, 1, 'evicted key lost its cooldown and mails again');
  } finally {
    resetSuggestionMailLimiter();
    await superC.query(`DELETE FROM connections WHERE id LIKE $1`, [`${prefix}-c-%`]);
    await superC.query(`DELETE FROM api_tokens WHERE id LIKE $1`, [`${prefix}-t-%`]);
    await smtp.close();
    restoreEnv(envSnap);
  }
});
