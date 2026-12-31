// Jotbury — regression tests for the invite findings of the 2026-11-24 security audit.
//
//  WH-04  an ordinary workspace admin must not be able to mint an invite link for an instance-admin address that
//         has no account yet (accepting it would create that account and hand over instance-admin rights).
//  WH-04  (wider) the invite link for an address with no account is only ever emailed: no API reply carries it.
//  WH-12  invite mail counts against the per-workspace daily send cap like every other mail from a workspace.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { decodeQuotedPrintable, startFakeSmtp, type FakeSmtpServer } from './fake-smtp.ts';

type App = ReturnType<typeof buildApp>;

function pgConfig(url: string): pg.ConnectionConfig {
  const u = new URL(url);
  const cfg: pg.ConnectionConfig = { user: u.username, database: u.pathname.replace(/^\//, ''), host: u.hostname };
  if (u.port) cfg.port = Number(u.port);
  if (u.password) cfg.password = u.password;
  return cfg;
}

const SUPER_CFG: pg.ConnectionConfig = process.env.DATABASE_URL
  ? pgConfig(process.env.DATABASE_URL)
  : { host: '/tmp', user: 'postgres', database: 'notion_test' };

const MAIL_KEYS = [
  'MAIL_HOST',
  'MAIL_PORT',
  'MAIL_SECURE',
  'MAIL_INSECURE_TEST',
  'MAIL_USER',
  'MAIL_PASSWORD',
  'MAIL_FROM',
  'PUBLIC_BASE_URL',
  'JOTBURY_INSTANCE_ADMINS',
] as const;

let app: App;
let superC: pg.Client;
let smtp: FakeSmtpServer;
const savedEnv: Record<string, string | undefined> = {};

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function register(label: string) {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `audit-inv-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `Audit ${label}` },
  });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const ws = JSON.parse((await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) })).body) as Array<{
    id: string;
  }>;
  return { email, jwt: body.accessToken, userId: body.user.id, workspaceId: ws[0].id };
}

before(async () => {
  for (const k of MAIL_KEYS) savedEnv[k] = process.env[k];
  smtp = await startFakeSmtp();
  process.env.MAIL_HOST = smtp.host;
  process.env.MAIL_PORT = String(smtp.port);
  process.env.MAIL_SECURE = 'false';
  process.env.MAIL_INSECURE_TEST = 'true';
  process.env.MAIL_USER = 'jotbury-no-reply@example.com';
  process.env.MAIL_PASSWORD = 'smtp-secret-audit-invites-test';
  process.env.PUBLIC_BASE_URL = 'https://jotbury.example.com';
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
  await app.ready();
});

after(async () => {
  for (const k of MAIL_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  await app?.close();
  await smtp?.close();
  await superC?.end();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

test('WH-04: an ordinary admin cannot invite an unregistered instance-admin address; an instance admin can', async () => {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const target = `squat-target-${uniq}@example.com`;
  const owner = await register('wh04-owner');
  process.env.JOTBURY_INSTANCE_ADMINS = `${target.toUpperCase()}, ${owner.email}`;

  // The owner of a workspace is an instance admin only if listed; list the target but use a second, ordinary admin.
  const plain = await register('wh04-plain');
  process.env.JOTBURY_INSTANCE_ADMINS = target.toUpperCase();

  const squat = await app.inject({
    method: 'POST',
    url: `/workspaces/${plain.workspaceId}/invites`,
    headers: auth(plain.jwt),
    payload: { email: target, role: 'admin' },
  });
  assert.equal(squat.statusCode, 403, squat.body);
  assert.ok(!/invitePath|"token"/.test(squat.body), 'no invite link handed back');
  const rows = await superC.query(`SELECT 1 FROM invites WHERE lower(email) = $1`, [target]);
  assert.equal(rows.rowCount, 0, 'no invite row was created');

  // A normal invite from the same admin still works.
  const normal = await app.inject({
    method: 'POST',
    url: `/workspaces/${plain.workspaceId}/invites`,
    headers: auth(plain.jwt),
    payload: { email: `normal-${uniq}@example.com`, role: 'editor' },
  });
  assert.equal(normal.statusCode, 200, normal.body);

  // An instance admin (the owner, now listed) may invite that address.
  process.env.JOTBURY_INSTANCE_ADMINS = `${target.toUpperCase()}, ${owner.email}`;
  const allowed = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/invites`,
    headers: auth(owner.jwt),
    payload: { email: target, role: 'admin' },
  });
  assert.equal(allowed.statusCode, 200, allowed.body);
});

test('WH-12: invite mail is recorded against the sending workspace so its daily cap applies', async () => {
  const owner = await register('wh12');
  delete process.env.JOTBURY_INSTANCE_ADMINS;
  const inv = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/invites`,
    headers: auth(owner.jwt),
    payload: { email: `cap-${Date.now().toString(36)}@example.com`, role: 'editor' },
  });
  assert.equal(inv.statusCode, 200, inv.body);
  assert.equal((JSON.parse(inv.body) as { emailSent: boolean }).emailSent, true);

  const outbox = await superC.query<{ workspace_id: string | null }>(
    `SELECT workspace_id FROM email_outbox WHERE template = 'invite' AND workspace_id = $1`,
    [owner.workspaceId],
  );
  assert.equal(outbox.rowCount, 1, 'the invite mail was counted against the workspace');
});

interface InviteReply {
  id: string;
  token?: string;
  link?: string | null;
  invitePath?: string | null;
  linkWithheld?: boolean;
  emailSent: boolean;
}

test('WH-04 wider: an ordinary inviter never gets the invite link, for a new address or an existing account', async () => {
  delete process.env.JOTBURY_INSTANCE_ADMINS;
  const owner = await register('wh04w-owner');
  const existing = await register('wh04w-existing');
  const newcomer = `newcomer-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}@example.com`;
  const before = smtp.messages.length;

  // New address, workspace route.
  const created = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/invites`,
    headers: auth(owner.jwt),
    payload: { email: newcomer, role: 'editor' },
  });
  assert.equal(created.statusCode, 200, created.body);
  const reply = JSON.parse(created.body) as InviteReply;
  assert.equal(reply.linkWithheld, true);
  assert.equal(reply.emailSent, true);
  assert.ok(!('token' in reply) && !reply.link && !reply.invitePath, `no link in the reply: ${created.body}`);
  assert.ok(!created.body.includes('/invite/'), 'no invite path anywhere in the reply');
  const mail = smtp.messages.slice(before).find((m) => m.rcptTo.includes(newcomer));
  assert.ok(mail, 'the invite was emailed');
  assert.ok(decodeQuotedPrintable(mail.body).includes('/invite/'), 'the email carries the link');

  // New address, the older route.
  const newcomer2 = `newcomer2-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}@example.com`;
  const legacy = await app.inject({
    method: 'POST',
    url: '/invites',
    headers: auth(owner.jwt),
    payload: { workspaceId: owner.workspaceId, email: newcomer2, role: 'viewer' },
  });
  assert.equal(legacy.statusCode, 200, legacy.body);
  const legacyReply = JSON.parse(legacy.body) as InviteReply;
  assert.equal(legacyReply.linkWithheld, true);
  assert.ok(!('token' in legacyReply) && !legacyReply.link, `no link in the older route's reply: ${legacy.body}`);

  // An address that already has an account gets the same answer (review of gap 9: a different answer told the
  // inviter which addresses have an account). It accepts from its Inbox or the emailed link.
  const known = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/invites`,
    headers: auth(owner.jwt),
    payload: { email: existing.email.toUpperCase(), role: 'editor' },
  });
  assert.equal(known.statusCode, 200, known.body);
  const knownReply = JSON.parse(known.body) as InviteReply;
  assert.equal(knownReply.linkWithheld, true);
  assert.ok(!('token' in knownReply) && !knownReply.link && !knownReply.invitePath, 'existing account: no link either');

  // The pending list withholds the same links, and a resend does not return one.
  const list = JSON.parse(
    (await app.inject({ method: 'GET', url: `/workspaces/${owner.workspaceId}/invites`, headers: auth(owner.jwt) })).body,
  ) as Array<{ email: string; link: string | null; invitePath: string | null; linkWithheld: boolean }>;
  const rowNew = list.find((r) => r.email === newcomer);
  const rowKnown = list.find((r) => r.email === existing.email.toLowerCase());
  assert.ok(rowNew && rowKnown);
  assert.equal(rowNew.linkWithheld, true);
  assert.ok(rowNew.link === null && rowNew.invitePath === null);
  assert.equal(rowKnown.linkWithheld, true);
  assert.ok(rowKnown.link === null && rowKnown.invitePath === null);

  const resend = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/invites/${reply.id}/resend`,
    headers: auth(owner.jwt),
  });
  assert.equal(resend.statusCode, 200, resend.body);
  const resendReply = JSON.parse(resend.body) as { link: string | null; linkWithheld: boolean };
  assert.equal(resendReply.link, null);
  assert.equal(resendReply.linkWithheld, true);

  // A resend to an address that already has an account returns no link either.
  const resendKnown = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/invites/${knownReply.id}/resend`,
    headers: auth(owner.jwt),
  });
  assert.equal(resendKnown.statusCode, 200, resendKnown.body);
  const resendKnownReply = JSON.parse(resendKnown.body) as { link: string | null; linkWithheld: boolean };
  assert.equal(resendKnownReply.linkWithheld, true);
  assert.equal(resendKnownReply.link, null, 'an existing account gets no link on resend either');

  // The link still works for the person it was emailed to: the invite row and its token exist.
  const row = await superC.query<{ token: string }>(`SELECT token FROM invites WHERE id = $1`, [reply.id]);
  assert.equal(row.rowCount, 1);
});
