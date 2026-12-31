// Jotbury — two invite kinds: 'workspace' (share this workspace) and 'account' (new person with their own workspace).

import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { renderInvite } from '../src/mail/templates.ts';
import { decodeQuotedPrintable, startFakeSmtp } from './fake-smtp.ts';
import { ensureRls } from './helpers/rls.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

type App = ReturnType<typeof buildApp>;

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

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

interface Actor {
  userId: string;
  email: string;
  token: string;
  workspaceId: string;
}

async function registerActor(app: App, label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `acctinv-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `AcctInv ${label}` },
  });
  assert.equal(reg.statusCode, 200, `register ${label}: ${reg.body}`);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const wsRes = await app.inject({
    method: 'GET',
    url: '/workspaces',
    headers: auth(body.accessToken),
  });
  assert.equal(wsRes.statusCode, 200, wsRes.body);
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
let savedAdmins: string | undefined;

before(async () => {
  savedAdmins = process.env.JOTBURY_INSTANCE_ADMINS;
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  const migrationSql = readFileSync(
    new URL('../prisma/migrations/20261121010000_invite_kind/migration.sql', import.meta.url),
    'utf8',
  );
  await superC.query(migrationSql);
  await ensureRls(superC);

  app = buildApp();
  await app.ready();
});

after(async () => {
  if (savedAdmins === undefined) delete process.env.JOTBURY_INSTANCE_ADMINS;
  else process.env.JOTBURY_INSTANCE_ADMINS = savedAdmins;
  await app?.close();
  await superC?.end();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
});

test('JOTBURY_INSTANCE_ADMINS unset means 403 for everyone and instanceAdmin=false on /auth/me', async () => {
  delete process.env.JOTBURY_INSTANCE_ADMINS;
  const owner = await registerActor(app, 'unset-owner');

  const meRes = await app.inject({
    method: 'GET',
    url: '/auth/me',
    headers: auth(owner.token),
  });
  assert.equal(meRes.statusCode, 200);
  const meBody = JSON.parse(meRes.body) as { user: { instanceAdmin: boolean } };
  assert.equal(meBody.user.instanceAdmin, false);

  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/invites`,
    headers: auth(owner.token),
    payload: { email: 'someone-new@example.com', name: 'New Person', kind: 'account' },
  });
  assert.equal(res.statusCode, 403, res.body);
  assert.deepEqual(JSON.parse(res.body), { error: 'forbidden' });
});

test('non-admin manager gets 403; non-manager instance admin gets 403; instance admin succeeds (case-insensitive)', async () => {
  const owner = await registerActor(app, 'inst-owner');
  const nonAdminManager = await registerActor(app, 'non-admin-mgr');
  const editorInstanceAdmin = await registerActor(app, 'editor-inst-admin');

  // Add nonAdminManager as admin and editorInstanceAdmin as editor in owner's workspace
  for (const [target, role] of [
    [nonAdminManager, 'admin'],
    [editorInstanceAdmin, 'editor'],
  ] as const) {
    const inv = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/invites`,
      headers: auth(owner.token),
      payload: { email: target.email, role },
    });
    assert.equal(inv.statusCode, 200);
    const token = await mailedInviteToken(inv);
    const acc = await app.inject({
      method: 'POST',
      url: '/invites/accept',
      headers: auth(target.token),
      payload: { token },
    });
    assert.equal(acc.statusCode, 200);
  }

  // Set JOTBURY_INSTANCE_ADMINS with mixed case and extra whitespace
  process.env.JOTBURY_INSTANCE_ADMINS = `  ${owner.email.toUpperCase()} , ${editorInstanceAdmin.email.toUpperCase()}  `;

  // /auth/me reflects instanceAdmin accurately
  const ownerMe = JSON.parse(
    (await app.inject({ method: 'GET', url: '/auth/me', headers: auth(owner.token) })).body,
  ) as { user: { instanceAdmin: boolean } };
  assert.equal(ownerMe.user.instanceAdmin, true);

  const nonAdminMe = JSON.parse(
    (await app.inject({ method: 'GET', url: '/auth/me', headers: auth(nonAdminManager.token) })).body,
  ) as { user: { instanceAdmin: boolean } };
  assert.equal(nonAdminMe.user.instanceAdmin, false);

  // Non-admin manager gets 403
  const nonAdminRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/invites`,
    headers: auth(nonAdminManager.token),
    payload: { email: 'blocked-by-nonadmin@example.com', kind: 'account' },
  });
  assert.equal(nonAdminRes.statusCode, 403);
  assert.deepEqual(JSON.parse(nonAdminRes.body), { error: 'forbidden' });

  // Non-manager (editor) whose email IS in JOTBURY_INSTANCE_ADMINS gets 403
  const editorRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/invites`,
    headers: auth(editorInstanceAdmin.token),
    payload: { email: 'blocked-by-role@example.com', kind: 'account' },
  });
  assert.equal(editorRes.statusCode, 403);
  assert.deepEqual(JSON.parse(editorRes.body), { error: 'forbidden' });

  // Instance admin + manager succeeds
  const okRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/invites`,
    headers: auth(owner.token),
    payload: { email: 'allowed-acct@example.com', name: 'Allowed Person', kind: 'account', role: 'viewer' },
  });
  assert.equal(okRes.statusCode, 200, okRes.body);
  const created = JSON.parse(okRes.body) as { id: string; kind: string; role: string };
  assert.equal(created.kind, 'account');
  assert.equal(created.role, 'editor');

  // Audit meta records kind
  const auditRows = await superC.query(
    `SELECT meta FROM audit_log WHERE target_id = $1 AND action = 'invite.create'`,
    [created.id],
  );
  assert.equal(auditRows.rows.length, 1);
  assert.equal((auditRows.rows[0].meta as { kind?: string }).kind, 'account');
});

test('account invite for existing email returns 409', async () => {
  const owner = await registerActor(app, 'exist-owner');
  const existing = await registerActor(app, 'exist-other');
  process.env.JOTBURY_INSTANCE_ADMINS = owner.email;

  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/invites`,
    headers: auth(owner.token),
    payload: { email: existing.email.toUpperCase(), name: 'Already There', kind: 'account' },
  });
  assert.equal(res.statusCode, 409, res.body);
  assert.deepEqual(JSON.parse(res.body), { error: 'that email already has an account' });
});

test('account invite: preview hides issuing workspace, anonymous accept creates personal workspace (owner) without joining issuing workspace, single-use, and normal accept rejects', async () => {
  const owner = await registerActor(app, 'flow-owner');
  process.env.JOTBURY_INSTANCE_ADMINS = owner.email;

  // Give the issuing workspace a distinctive name so we can assert it never leaks
  const secretWsName = `IssuingSecret-${Date.now().toString(36)}`;
  await superC.query(`UPDATE workspaces SET name = $1 WHERE id = $2`, [secretWsName, owner.workspaceId]);

  const uniq = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const inviteeEmail = `new-person-${uniq}@example.com`;

  const invRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/invites`,
    headers: auth(owner.token),
    payload: { email: inviteeEmail, name: 'Brand New', kind: 'account' },
  });
  assert.equal(invRes.statusCode, 200, invRes.body);
  const inv = JSON.parse(invRes.body) as { id: string; token: string; kind: string };
  assert.equal(inv.kind, 'account');

  // Pending list returns kind for both account and workspace invites
  const wsInvRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/invites`,
    headers: auth(owner.token),
    payload: { email: `ws-share-${uniq}@example.com`, role: 'viewer' },
  });
  assert.equal(wsInvRes.statusCode, 200);

  const listRes = await app.inject({
    method: 'GET',
    url: `/workspaces/${owner.workspaceId}/invites`,
    headers: auth(owner.token),
  });
  assert.equal(listRes.statusCode, 200);
  const pending = JSON.parse(listRes.body) as Array<{ id: string; kind: string }>;
  const acctRow = pending.find((p) => p.id === inv.id);
  const wsRow = pending.find((p) => p.id !== inv.id);
  assert.equal(acctRow?.kind, 'account');
  assert.equal(wsRow?.kind, 'workspace');

  // Preview does NOT contain the issuing workspace name
  const prevRes = await app.inject({
    method: 'GET',
    url: `/invites/${encodeURIComponent(inv.token)}/preview`,
  });
  assert.equal(prevRes.statusCode, 200, prevRes.body);
  const prev = JSON.parse(prevRes.body) as { kind: string; workspaceName: string; maskedEmail: string };
  assert.equal(prev.kind, 'account');
  assert.equal(prev.workspaceName, '');
  assert.ok(!prevRes.body.includes(secretWsName), 'preview must not leak issuing workspace name');

  // Existing signed-in account calling normal /invites/accept on an account invite is rejected (404)
  // Even if an existing user happened to have that email, accept_workspace_invite must reject kind='account'.
  const otherInvRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/invites`,
    headers: auth(owner.token),
    payload: { email: `other-acct-${uniq}@example.com`, kind: 'account' },
  });
  assert.equal(otherInvRes.statusCode, 200);
  const otherInv = JSON.parse(otherInvRes.body) as { token: string };
  const otherAccept = await app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: auth(owner.token),
    payload: { token: otherInv.token },
  });
  assert.equal(otherAccept.statusCode, 404);

  // Anonymous accept creates user + personal workspace (owner) and does NOT add to issuing workspace
  const accRes = await app.inject({
    method: 'POST',
    url: '/auth/accept-invite',
    payload: { token: inv.token, name: 'Brand New', password: 'strongpassword123' },
  });
  assert.equal(accRes.statusCode, 200, accRes.body);
  const accBody = JSON.parse(accRes.body) as {
    user: { id: string; email: string };
    accessToken: string;
    workspaceId: string;
    role: string;
  };
  assert.equal(accBody.user.email, inviteeEmail);
  assert.equal(accBody.role, 'owner');
  assert.notEqual(accBody.workspaceId, owner.workspaceId);

  const wsListRes = await app.inject({
    method: 'GET',
    url: '/workspaces',
    headers: auth(accBody.accessToken),
  });
  assert.equal(wsListRes.statusCode, 200);
  const wsList = JSON.parse(wsListRes.body) as Array<{ id: string; role: string }>;
  assert.equal(wsList.length, 1);
  assert.equal(wsList[0].id, accBody.workspaceId);
  assert.equal(wsList[0].role, 'owner');

  // Verify DB has NO membership in issuing workspace
  const memRows = await superC.query(
    `SELECT 1 FROM workspace_members WHERE workspace_id = $1 AND user_id = $2`,
    [owner.workspaceId, accBody.user.id],
  );
  assert.equal(memRows.rows.length, 0);

  // Token is single-use
  const replay = await app.inject({
    method: 'POST',
    url: '/auth/accept-invite',
    payload: { token: inv.token, name: 'Replay', password: 'strongpassword123' },
  });
  assert.equal(replay.statusCode, 404);
});

test('account invite email says own workspace, omits issuing workspace name, and skips invite_accepted mail', async () => {
  const rendered = renderInvite({
    workspaceName: 'Secret Issuing Workspace',
    inviterName: 'Alex',
    role: 'editor',
    link: 'https://jotbury.example.com/invite/tok',
    expiresAt: '2026-12-01T00:00:00Z',
    kind: 'account',
  });
  assert.ok(rendered.text.includes('You have been invited to Jotbury and will get your own workspace'));
  assert.ok(!rendered.subject.includes('Secret Issuing Workspace'));
  assert.ok(!rendered.text.includes('Secret Issuing Workspace'));
  assert.ok(!rendered.html.includes('Secret Issuing Workspace'));

  const envKeys = ['MAIL_HOST', 'MAIL_PORT', 'MAIL_SECURE', 'MAIL_INSECURE_TEST', 'MAIL_USER', 'MAIL_PASSWORD', 'PUBLIC_BASE_URL'] as const;
  const snap: Record<string, string | undefined> = {};
  for (const k of envKeys) snap[k] = process.env[k];

  const smtp = await startFakeSmtp();
  try {
    process.env.MAIL_HOST = smtp.host;
    process.env.MAIL_PORT = String(smtp.port);
    process.env.MAIL_SECURE = 'false';
    process.env.MAIL_INSECURE_TEST = 'true';
    process.env.MAIL_USER = 'jotbury-no-reply@example.com';
    process.env.MAIL_PASSWORD = 'smtp-secret-password';
    process.env.PUBLIC_BASE_URL = 'https://jotbury.example.com';

    const owner = await registerActor(app, 'mail-owner');
    process.env.JOTBURY_INSTANCE_ADMINS = owner.email;
    const secretWsName = `MailSecretWs-${Date.now().toString(36)}`;
    await superC.query(`UPDATE workspaces SET name = $1 WHERE id = $2`, [secretWsName, owner.workspaceId]);

    const inviteeEmail = `mail-acct-${Date.now().toString(36)}@example.com`;
    const invRes = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/invites`,
      headers: auth(owner.token),
      payload: { email: inviteeEmail, name: 'Mail Invitee', kind: 'account' },
    });
    assert.equal(invRes.statusCode, 200);
    const inv = JSON.parse(invRes.body) as { token: string };

    assert.equal(smtp.messages.length, 1);
    const inviteMail = decodeQuotedPrintable(smtp.messages[0].body);
    assert.ok(inviteMail.includes('You have been invited to Jotbury and will get your own workspace'));
    assert.ok(!inviteMail.includes(secretWsName));

    // Accept invite: should send welcome mail to invitee, NOT invite_accepted to inviter
    const accRes = await app.inject({
      method: 'POST',
      url: '/auth/accept-invite',
      payload: { token: inv.token, name: 'Mail Invitee', password: 'strongpassword123' },
    });
    assert.equal(accRes.statusCode, 200);

    // Wait briefly in case any async mail fires
    await new Promise((r) => setTimeout(r, 50));
    const recipients = smtp.messages.slice(1).flatMap((m) => m.rcptTo);
    assert.ok(!recipients.includes(owner.email), 'inviter must NOT receive invite_accepted email for account invite');
    assert.ok(recipients.includes(inviteeEmail), 'invitee receives welcome email');
  } finally {
    await smtp.close();
    for (const k of envKeys) {
      if (snap[k] === undefined) delete process.env[k];
      else process.env[k] = snap[k];
    }
  }
});

test('signed-in account whose email MATCHES an account invite cannot use it to join the issuing workspace', async () => {
  const owner = await registerActor(app, 'guard-owner');
  const victim = await registerActor(app, 'guard-victim');
  const token = `guardtok-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  // An account invite for an email that already has an account cannot be created through the API
  // (409), so plant one directly to prove accept_workspace_invite itself refuses kind = 'account'.
  await superC.query(
    `INSERT INTO invites (id, workspace_id, email, name, role, kind, token, expires_at, created_by, created_at)
     VALUES (gen_random_uuid()::text, $1, $2, NULL, 'editor', 'account', $3,
             (now() AT TIME ZONE 'UTC') + interval '1 day', $4, (now() AT TIME ZONE 'UTC'))`,
    [owner.workspaceId, victim.email, token, owner.userId],
  );
  const res = await app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: auth(victim.token),
    payload: { token },
  });
  assert.equal(res.statusCode, 404, res.body);
  const mem = await superC.query(
    `SELECT 1 FROM workspace_members WHERE workspace_id = $1 AND user_id = $2`,
    [owner.workspaceId, victim.userId],
  );
  assert.equal(mem.rows.length, 0, 'account invite must never add membership to the issuing workspace');
});

test('ordinary workspace admin cannot list, resend or revoke an account invite (token stays instance-admin only)', async () => {
  const boss = await registerActor(app, 'vis-boss');
  const admin = await registerActor(app, 'vis-admin');
  process.env.JOTBURY_INSTANCE_ADMINS = boss.email;
  await superC.query(
    `INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
     VALUES ($1, $2, 'admin', (now() AT TIME ZONE 'UTC'))`,
    [boss.workspaceId, admin.userId],
  );
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const created = await app.inject({
    method: 'POST',
    url: `/workspaces/${boss.workspaceId}/invites`,
    headers: auth(boss.token),
    payload: { email: `vis-${uniq}@example.com`, kind: 'account' },
  });
  assert.equal(created.statusCode, 200, created.body);
  const inv = JSON.parse(created.body) as { id: string; token: string };

  const listAdmin = await app.inject({ method: 'GET', url: `/workspaces/${boss.workspaceId}/invites`, headers: auth(admin.token) });
  assert.equal(listAdmin.statusCode, 200, listAdmin.body);
  assert.ok(!listAdmin.body.includes(inv.token), 'admin list must not contain the account invite token');
  assert.ok(!(JSON.parse(listAdmin.body) as { id: string }[]).some((r) => r.id === inv.id));

  const listBoss = await app.inject({ method: 'GET', url: `/workspaces/${boss.workspaceId}/invites`, headers: auth(boss.token) });
  assert.ok((JSON.parse(listBoss.body) as { id: string }[]).some((r) => r.id === inv.id), 'instance admin still sees it');

  const resend = await app.inject({ method: 'POST', url: `/workspaces/${boss.workspaceId}/invites/${inv.id}/resend`, headers: auth(admin.token) });
  assert.equal(resend.statusCode, 404, resend.body);
  const revoke = await app.inject({ method: 'DELETE', url: `/workspaces/${boss.workspaceId}/invites/${inv.id}`, headers: auth(admin.token) });
  assert.equal(revoke.statusCode, 404, revoke.body);
  const still = await superC.query(`SELECT 1 FROM invites WHERE id = $1`, [inv.id]);
  assert.equal(still.rows.length, 1, 'ordinary admin must not have deleted it');
});

test('invite kind is immutable and an account invite for a since-registered email answers generically', async () => {
  const owner = await registerActor(app, 'imm-owner');
  const existing = await registerActor(app, 'imm-existing');
  const token = `immtok-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const ins = await superC.query(
    `INSERT INTO invites (id, workspace_id, email, name, role, kind, token, expires_at, created_by, created_at)
     VALUES (gen_random_uuid()::text, $1, $2, NULL, 'editor', 'account', $3,
             (now() AT TIME ZONE 'UTC') + interval '1 day', $4, (now() AT TIME ZONE 'UTC'))
     RETURNING id`,
    [owner.workspaceId, existing.email, token, owner.userId],
  );
  await assert.rejects(
    superC.query(`UPDATE invites SET kind = 'workspace' WHERE id = $1`, [ins.rows[0].id]),
    /invite kind is immutable/,
  );
  const res = await app.inject({
    method: 'POST',
    url: '/auth/accept-invite',
    payload: { token, name: 'Late', password: 'strongpassword123' },
  });
  assert.equal(res.statusCode, 404, res.body);
  assert.ok(!/ACCOUNT_EXISTS|account_exists|already/i.test(res.body), 'must not reveal that the account exists');
});

test('instance admin revokes an account invite: row gone, withdrawal mail names no issuing workspace', async () => {
  const envKeys = ['MAIL_HOST', 'MAIL_PORT', 'MAIL_SECURE', 'MAIL_INSECURE_TEST', 'MAIL_USER', 'MAIL_PASSWORD', 'PUBLIC_BASE_URL'] as const;
  const snap: Record<string, string | undefined> = {};
  for (const k of envKeys) snap[k] = process.env[k];
  const smtp = await startFakeSmtp();
  try {
    process.env.MAIL_HOST = smtp.host;
    process.env.MAIL_PORT = String(smtp.port);
    process.env.MAIL_SECURE = 'false';
    process.env.MAIL_INSECURE_TEST = 'true';
    process.env.MAIL_USER = 'jotbury-no-reply@example.com';
    process.env.MAIL_PASSWORD = 'smtp-secret-password';
    process.env.PUBLIC_BASE_URL = 'https://jotbury.example.com';

    const boss = await registerActor(app, 'rev-boss');
    process.env.JOTBURY_INSTANCE_ADMINS = boss.email;
    const secretWsName = `RevSecretWs-${Date.now().toString(36)}`;
    await superC.query(`UPDATE workspaces SET name = $1 WHERE id = $2`, [secretWsName, boss.workspaceId]);

    const inviteeEmail = `rev-acct-${Date.now().toString(36)}@example.com`;
    const created = await app.inject({
      method: 'POST',
      url: `/workspaces/${boss.workspaceId}/invites`,
      headers: auth(boss.token),
      payload: { email: inviteeEmail, kind: 'account' },
    });
    assert.equal(created.statusCode, 200, created.body);
    const inv = JSON.parse(created.body) as { id: string };
    const before = smtp.messages.length;

    const revoke = await app.inject({
      method: 'DELETE',
      url: `/workspaces/${boss.workspaceId}/invites/${inv.id}`,
      headers: auth(boss.token),
    });
    assert.equal(revoke.statusCode, 200, revoke.body);
    assert.deepEqual(JSON.parse(revoke.body), { ok: true });
    const gone = await superC.query(`SELECT 1 FROM invites WHERE id = $1`, [inv.id]);
    assert.equal(gone.rows.length, 0, 'invite row deleted');

    for (let i = 0; i < 50 && smtp.messages.length === before; i++) await new Promise((r) => setTimeout(r, 20));
    const sent = smtp.messages.slice(before);
    assert.equal(sent.length, 1, 'one withdrawal mail');
    assert.deepEqual(sent[0].rcptTo, [inviteeEmail]);
    const text = decodeQuotedPrintable(sent[0].body);
    assert.ok(!text.includes(secretWsName), 'issuing workspace name must not leak in the withdrawal mail');
    assert.ok(text.includes('Jotbury'), 'falls back to the generic Jotbury name');
  } finally {
    await smtp.close();
    for (const k of envKeys) {
      if (snap[k] === undefined) delete process.env[k];
      else process.env[k] = snap[k];
    }
  }
});

// routes/members.ts GET /invites/:token/preview: only NotFoundError becomes the anti-enumeration 404; any other failure
// from previewInvite is rethrown to the app error handler (a 500 with a ref, never the invite 404).
test('invite preview: a database fault is a 500 from the error handler, never the invite 404', async () => {
  const failing = mock.method(appAuthPrisma, '$queryRawUnsafe', async () => {
    throw new Error('the database is gone');
  });
  const res = await app.inject({ method: 'GET', url: '/invites/abcdefghijkl/preview' }).finally(() => failing.mock.restore());
  assert.equal(failing.mock.callCount(), 1);
  assert.equal(res.statusCode, 500, res.body);
  assert.notEqual(res.statusCode, 404);
  const body = JSON.parse(res.body) as { error: string; ref: string };
  assert.equal(body.error, 'internal error');
  assert.match(body.ref, /^[0-9A-F]{8}$/);
});
