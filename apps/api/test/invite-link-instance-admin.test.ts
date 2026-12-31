// Gap N-3 (2026-12-18, the owner: "instance admin only"). An invite to an address with no Jotbury account withholds its
// link from the inviter (audit WH-04), so when mail is not configured (or the send cap is hit) nobody holds a usable
// link. An INSTANCE ADMIN (JOTBURY_INSTANCE_ADMINS) now always gets the link: in both create-invite replies, on resend and
// in the pending list. With no public base URL the link is null and the admin gets `invitePath` instead. Everyone else
// keeps the WH-04 behaviour (link null, linkWithheld true).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';

type App = ReturnType<typeof buildApp>;
const ENV_KEYS = ['MAIL_HOST', 'PUBLIC_BASE_URL', 'JOTBURY_INSTANCE_ADMINS'] as const;
const savedEnv: Record<string, string | undefined> = {};
let app: App;

before(async () => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  delete process.env.MAIL_HOST; // mail not configured: no invite mail goes out
  app = buildApp();
  await app.ready();
});

after(async () => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  await app?.close();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

const auth = (token: string) => ({ authorization: `Bearer ${token}` });
const uniq = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

async function register(label: string) {
  const email = `n3-${label}-${uniq()}@example.com`;
  const reg = await app.inject({ method: 'POST', url: '/auth/register', payload: { email, password: 'password123', name: `N3 ${label}` } });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = JSON.parse(reg.body) as { accessToken: string };
  const ws = JSON.parse((await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) })).body) as Array<{ id: string }>;
  return { email, jwt: body.accessToken, workspaceId: ws[0].id };
}

interface Reply {
  id: string;
  token?: string;
  link: string | null;
  invitePath?: string | null;
  linkWithheld: boolean;
  emailSent: boolean;
}
interface Row {
  id: string;
  email: string;
  link: string | null;
  invitePath: string | null;
  linkWithheld: boolean;
}

async function invite(u: { jwt: string; workspaceId: string }, email: string): Promise<Reply> {
  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${u.workspaceId}/invites`,
    headers: auth(u.jwt),
    payload: { email, role: 'editor' },
  });
  assert.equal(res.statusCode, 200, res.body);
  return JSON.parse(res.body) as Reply;
}
async function legacyInvite(u: { jwt: string; workspaceId: string }, email: string): Promise<Reply> {
  const res = await app.inject({
    method: 'POST',
    url: '/invites',
    headers: auth(u.jwt),
    payload: { workspaceId: u.workspaceId, email, role: 'viewer' },
  });
  assert.equal(res.statusCode, 200, res.body);
  return JSON.parse(res.body) as Reply;
}
async function resend(u: { jwt: string; workspaceId: string }, id: string): Promise<Reply> {
  const res = await app.inject({ method: 'POST', url: `/workspaces/${u.workspaceId}/invites/${id}/resend`, headers: auth(u.jwt) });
  assert.equal(res.statusCode, 200, res.body);
  return JSON.parse(res.body) as Reply;
}
async function list(u: { jwt: string; workspaceId: string }): Promise<Row[]> {
  const res = await app.inject({ method: 'GET', url: `/workspaces/${u.workspaceId}/invites`, headers: auth(u.jwt) });
  assert.equal(res.statusCode, 200, res.body);
  return JSON.parse(res.body) as Row[];
}

test('N-3: with mail failing, an ordinary inviter still gets no link for a new address (WH-04 kept)', async () => {
  process.env.PUBLIC_BASE_URL = 'https://jotbury.example.test';
  const admin = await register('admin');
  const plain = await register('plain');
  process.env.JOTBURY_INSTANCE_ADMINS = admin.email;

  const created = await invite(plain, `new-${uniq()}@example.com`);
  assert.equal(created.emailSent, false, 'mail is not configured');
  assert.equal(created.linkWithheld, true);
  assert.ok(created.link === null && created.invitePath === null && !('token' in created));

  const legacy = await legacyInvite(plain, `new2-${uniq()}@example.com`);
  assert.equal(legacy.linkWithheld, true);
  assert.ok(legacy.link === null && !('token' in legacy) && !legacy.invitePath);

  const again = await resend(plain, created.id);
  assert.equal(again.linkWithheld, true);
  assert.ok(again.link === null && !again.invitePath);

  const row = (await list(plain)).find((r) => r.id === created.id);
  assert.ok(row);
  assert.equal(row.linkWithheld, true);
  assert.ok(row.link === null && row.invitePath === null);
});

test('N-3: an instance admin gets the link for a new address on create, resend and list, and it creates the account', async () => {
  process.env.PUBLIC_BASE_URL = 'https://jotbury.example.test';
  const admin = await register('admin2');
  process.env.JOTBURY_INSTANCE_ADMINS = ` ${admin.email.toUpperCase()} `;
  const newcomer = `newcomer-${uniq()}@example.com`;

  const created = await invite(admin, newcomer);
  assert.equal(created.emailSent, false, 'mail is not configured');
  assert.equal(created.linkWithheld, false);
  assert.match(created.link ?? '', /^https:\/\/jotbury\.example\.test\/invite\/.+/);
  assert.match(created.invitePath ?? '', /^\/invite\/.+/);

  const legacy = await legacyInvite(admin, `newcomer2-${uniq()}@example.com`);
  assert.equal(legacy.linkWithheld, false);
  assert.ok(legacy.token && legacy.link && legacy.invitePath === `/invite/${encodeURIComponent(legacy.token)}`);

  const again = await resend(admin, created.id);
  assert.equal(again.linkWithheld, false);
  assert.equal(again.link, created.link);
  assert.equal(again.invitePath, created.invitePath);

  const row = (await list(admin)).find((r) => r.id === created.id);
  assert.ok(row);
  assert.equal(row.linkWithheld, false);
  assert.equal(row.link, created.link);
  assert.equal(row.invitePath, created.invitePath);

  // The link works: accepting it creates the newcomer's account and joins the workspace.
  const token = decodeURIComponent(created.invitePath!.slice('/invite/'.length));
  const newPassword = ['newcomer', 'pass', '123'].join('-'); // a made-up test value
  const accepted = await app.inject({
    method: 'POST',
    url: '/auth/accept-invite',
    payload: { token, name: 'New Comer', password: newPassword },
  });
  assert.equal(accepted.statusCode, 200, accepted.body);
  const signin = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: newcomer, password: newPassword } });
  assert.equal(signin.statusCode, 200, signin.body);
});

test('N-3: with no public base URL an instance admin gets invitePath (link null) on create, resend and list', async () => {
  delete process.env.PUBLIC_BASE_URL;
  const admin = await register('admin3');
  process.env.JOTBURY_INSTANCE_ADMINS = admin.email;

  const created = await invite(admin, `nobase-${uniq()}@example.com`);
  assert.equal(created.linkWithheld, false);
  assert.equal(created.link, null);
  assert.match(created.invitePath ?? '', /^\/invite\/.+/);

  const legacy = await legacyInvite(admin, `nobase2-${uniq()}@example.com`);
  assert.equal(legacy.linkWithheld, false);
  assert.equal(legacy.link, null);
  assert.equal(legacy.invitePath, `/invite/${encodeURIComponent(legacy.token!)}`);

  const again = await resend(admin, created.id);
  assert.equal(again.link, null);
  assert.equal(again.invitePath, created.invitePath);

  const row = (await list(admin)).find((r) => r.id === created.id);
  assert.ok(row);
  assert.equal(row.link, null);
  assert.equal(row.invitePath, created.invitePath);
});
