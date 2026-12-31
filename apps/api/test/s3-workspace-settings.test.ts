// Jotbury — Stream S3: workspace rename + emoji icon (owner/admin), member count and role
// in the workspace list. Integration tests against the real database.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import type { Role } from '../src/permissions.ts';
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
  const email = `s3ws-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `S3W ${label}` },
  });
  assert.equal(reg.statusCode, 200, `register ${label}: ${reg.body}`);
  const body = JSON.parse(reg.body) as {
    accessToken: string;
    refreshToken: string;
    user: { id: string };
  };
  const wsRes = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) });
  assert.equal(wsRes.statusCode, 200, wsRes.body);
  const workspaces = JSON.parse(wsRes.body) as { id: string }[];
  return {
    userId: body.user.id,
    email,
    token: body.accessToken,
    workspaceId: workspaces[0].id,
  };
}

async function inviteAndAccept(
  app: App,
  inviter: Actor,
  workspaceId: string,
  invitee: Actor,
  role: Role,
): Promise<void> {
  const inv = await app.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/invites`,
    headers: auth(inviter.token),
    payload: { email: invitee.email, name: 'S3W Invited', role },
  });
  assert.equal(inv.statusCode, 200, `invite ${role}: ${inv.body}`);
  const token = await mailedInviteToken(inv);
  const acc = await app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: auth(invitee.token),
    payload: { token },
  });
  assert.equal(acc.statusCode, 200, `accept ${role}: ${acc.body}`);
}

let app: App;
let superC: pg.Client;
let owner: Actor;
let admin: Actor;
let editor: Actor;
let viewer: Actor;
let outsider: Actor;

before(async () => {
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  await ensureRls(superC);

  app = buildApp();
  await app.ready();

  owner = await registerActor(app, 'owner');
  admin = await registerActor(app, 'admin');
  editor = await registerActor(app, 'editor');
  viewer = await registerActor(app, 'viewer');
  outsider = await registerActor(app, 'outsider');

  await inviteAndAccept(app, owner, owner.workspaceId, admin, 'admin');
  await inviteAndAccept(app, owner, owner.workspaceId, editor, 'editor');
  await inviteAndAccept(app, owner, owner.workspaceId, viewer, 'viewer');
});

after(async () => {
  await app?.close();
  await superC?.end();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
});

test('owner renames the workspace; the change persists and is audited', async () => {
  const tBefore = new Date();
  const newName = 'Renamed workspace for S3';
  const res = await app.inject({
    method: 'PATCH',
    url: `/workspaces/${owner.workspaceId}`,
    headers: auth(owner.token),
    payload: { name: newName },
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal((JSON.parse(res.body) as { name: string }).name, newName);

  const list = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(owner.token) });
  assert.equal(list.statusCode, 200, list.body);
  const rows = JSON.parse(list.body) as { id: string; name: string }[];
  const mine = rows.find((r) => r.id === owner.workspaceId);
  assert.equal(mine?.name, newName);

  const { rows: auditRows } = await superC.query<{ action: string; meta: Record<string, unknown> }>(
    `SELECT action, meta FROM audit_log
      WHERE workspace_id = $1 AND action = 'workspace.update' AND created_at >= $2
      ORDER BY created_at DESC LIMIT 1`,
    [owner.workspaceId, tBefore],
  );
  assert.equal(auditRows.length, 1, 'workspace.update audit row');
  assert.deepEqual(auditRows[0].meta.fields, ['name']);
});

test('workspace icon: emoji accepted, 1-8 chars enforced, null clears', async () => {
  let res = await app.inject({
    method: 'PATCH',
    url: `/workspaces/${owner.workspaceId}`,
    headers: auth(owner.token),
    payload: { icon: '🚀' },
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal((JSON.parse(res.body) as { icon: string | null }).icon, '🚀');

  // 2 graphemes is the max.
  res = await app.inject({
    method: 'PATCH',
    url: `/workspaces/${owner.workspaceId}`,
    headers: auth(owner.token),
    payload: { icon: '🚀🚀' },
  });
  assert.equal(res.statusCode, 200, `2 graphemes: ${res.body}`);

  // ZWJ family emoji is 1 grapheme cluster -> allowed.
  res = await app.inject({
    method: 'PATCH',
    url: `/workspaces/${owner.workspaceId}`,
    headers: auth(owner.token),
    payload: { icon: '👩‍👩‍👧‍👦' },
  });
  assert.equal(res.statusCode, 200, `1 ZWJ grapheme: ${res.body}`);

  // 3 graphemes refused.
  res = await app.inject({
    method: 'PATCH',
    url: `/workspaces/${owner.workspaceId}`,
    headers: auth(owner.token),
    payload: { icon: '🚀🚀🚀' },
  });
  assert.equal(res.statusCode, 400, `3 graphemes: ${res.body}`);

  // Bidi / invisible formatting characters refused.
  for (const bad of ['a\u200Bb', '\u202E🚀', '🚀\u2060', '\uFEFF🚀']) {
    res = await app.inject({
      method: 'PATCH',
      url: `/workspaces/${owner.workspaceId}`,
      headers: auth(owner.token),
      payload: { icon: bad },
    });
    assert.equal(res.statusCode, 400, `invisible/bidi char ${JSON.stringify(bad)}: ${res.body}`);
  }

  // Control characters refused.
  res = await app.inject({
    method: 'PATCH',
    url: `/workspaces/${owner.workspaceId}`,
    headers: auth(owner.token),
    payload: { icon: 'a\u0000b' },
  });
  assert.equal(res.statusCode, 400, `control char: ${res.body}`);

  // Clear the icon.
  res = await app.inject({
    method: 'PATCH',
    url: `/workspaces/${owner.workspaceId}`,
    headers: auth(owner.token),
    payload: { icon: null },
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal((JSON.parse(res.body) as { icon: string | null }).icon, null);
});

test('name validation: empty and over-100-char names are refused', async () => {
  const res = await app.inject({
    method: 'PATCH',
    url: `/workspaces/${owner.workspaceId}`,
    headers: auth(owner.token),
    payload: { name: '   ' },
  });
  assert.equal(res.statusCode, 400, `blank name: ${res.body}`);

  const longName = 'x'.repeat(101);
  const res2 = await app.inject({
    method: 'PATCH',
    url: `/workspaces/${owner.workspaceId}`,
    headers: auth(owner.token),
    payload: { name: longName },
  });
  assert.equal(res2.statusCode, 400, `101-char name: ${res2.body}`);
});

test('role matrix: admin may rename, editor/viewer refused, outsider 404, unauthenticated 401', async () => {
  const adminRes = await app.inject({
    method: 'PATCH',
    url: `/workspaces/${owner.workspaceId}`,
    headers: auth(admin.token),
    payload: { name: 'Admin renamed it' },
  });
  assert.equal(adminRes.statusCode, 200, adminRes.body);

  for (const actor of [editor, viewer]) {
    const res = await app.inject({
      method: 'PATCH',
      url: `/workspaces/${owner.workspaceId}`,
      headers: auth(actor.token),
      payload: { name: 'Nope' },
    });
    assert.equal(res.statusCode, 403, `${actor.email}: ${res.body}`);
  }

  const outsiderRes = await app.inject({
    method: 'PATCH',
    url: `/workspaces/${owner.workspaceId}`,
    headers: auth(outsider.token),
    payload: { name: 'Outsider' },
  });
  assert.equal(outsiderRes.statusCode, 404, outsiderRes.body);

  const anon = await app.inject({
    method: 'PATCH',
    url: `/workspaces/${owner.workspaceId}`,
    payload: { name: 'Anon' },
  });
  assert.equal(anon.statusCode, 401, anon.body);
});

test('workspace list carries icon, memberCount and role', async () => {
  await app.inject({
    method: 'PATCH',
    url: `/workspaces/${owner.workspaceId}`,
    headers: auth(owner.token),
    payload: { icon: '📌' },
  });
  const list = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(owner.token) });
  assert.equal(list.statusCode, 200, list.body);
  const rows = JSON.parse(list.body) as {
    id: string;
    icon: string | null;
    memberCount: number;
    role: string;
  }[];
  const mine = rows.find((r) => r.id === owner.workspaceId);
  assert.ok(mine, 'own workspace in list');
  assert.equal(mine.icon, '📌');
  assert.equal(mine.role, 'owner');
  // owner + admin + editor + viewer = 4 members.
  assert.equal(mine.memberCount, 4, `memberCount: ${JSON.stringify(mine)}`);
});

test('no-op rename does not add an audit row', async () => {
  const listRows = (JSON.parse(
    (await app.inject({ method: 'GET', url: '/workspaces', headers: auth(owner.token) })).body,
  ) as { id: string; name: string }[]);
  const current = listRows.find((r) => r.id === owner.workspaceId)?.name;
  assert.ok(current, 'current name');

  // Count before/after rather than comparing created_at to a JS Date: created_at is a
  // timestamp-without-tz stored in UTC, so a local-time Date skews the filter off-UTC.
  const countAudit = async (): Promise<number> =>
    (await superC.query(
      `SELECT 1 FROM audit_log WHERE workspace_id = $1 AND action = 'workspace.update'`,
      [owner.workspaceId],
    )).rows.length;
  const before = await countAudit();
  const res = await app.inject({
    method: 'PATCH',
    url: `/workspaces/${owner.workspaceId}`,
    headers: auth(owner.token),
    payload: { name: current },
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(await countAudit(), before, 'no audit row for a no-op');
});
