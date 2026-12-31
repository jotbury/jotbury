// Jotbury — content authored by a deleted account reads "Deleted user", never "Unknown".

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { DELETED_USER_NAME } from '@jotbury/shared';
import { ensureRls } from './helpers/rls.ts';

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

const auth = (t: string) => ({ authorization: `Bearer ${t}` });

interface Actor { userId: string; email: string; name: string; token: string; workspaceId: string }

async function registerActor(app: App, label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `deluser-${label}-${uniq}@example.com`;
  const name = `DelUser ${label}`;
  const reg = await app.inject({ method: 'POST', url: '/auth/register', payload: { email, password: 'password123', name } });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const ws = JSON.parse(
    (await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) })).body,
  ) as { id: string }[];
  return { userId: body.user.id, email, name, token: body.accessToken, workspaceId: ws[0].id };
}

let app: App;
let superC: pg.Client;
let savedAdmins: string | undefined;

before(async () => {
  savedAdmins = process.env.JOTBURY_INSTANCE_ADMINS;
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  await superC.query(
    fs.readFileSync(new URL('../prisma/migrations/20261121020000_user_disabled_at/migration.sql', import.meta.url), 'utf8'),
  );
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

test('comments, notifications, version history and trash show "Deleted user" once the author account is deleted', async () => {
  const admin = await registerActor(app, 'admin');
  const owner = await registerActor(app, 'owner');
  const target = await registerActor(app, 'target');
  process.env.JOTBURY_INSTANCE_ADMINS = admin.email;
  await superC.query(
    `INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES ($1, $2, 'editor', (now() AT TIME ZONE 'UTC'))`,
    [owner.workspaceId, target.userId],
  );

  // Target authors a page (doc version), a comment that mentions the owner, and trashes a second page.
  const page = JSON.parse(
    (await app.inject({ method: 'POST', url: '/pages', headers: auth(target.token), payload: { workspaceId: owner.workspaceId, title: 'P' } })).body,
  ) as { id: string };
  const doc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hello' }] }] };
  const blk = await app.inject({
    method: 'POST', url: '/blocks', headers: auth(target.token),
    payload: { pageId: page.id, type: 'doc', content: JSON.stringify(doc) },
  });
  assert.equal(blk.statusCode, 200, blk.body);
  const cmt = await app.inject({
    method: 'POST', url: `/pages/${page.id}/comments`, headers: auth(target.token),
    payload: { body: 'note for owner', mentions: [owner.userId] },
  });
  assert.equal(cmt.statusCode, 200, cmt.body);
  const trashed = JSON.parse(
    (await app.inject({ method: 'POST', url: '/pages', headers: auth(target.token), payload: { workspaceId: owner.workspaceId, title: 'T' } })).body,
  ) as { id: string };
  assert.equal((await app.inject({ method: 'DELETE', url: `/pages/${trashed.id}`, headers: auth(target.token) })).statusCode, 200);

  // Admin disables then deletes the target account.
  assert.equal((await app.inject({ method: 'POST', url: `/admin/accounts/${target.userId}/disable`, headers: auth(admin.token) })).statusCode, 200);
  const del = await app.inject({
    method: 'DELETE', url: `/admin/accounts/${target.userId}`, headers: auth(admin.token), payload: { confirmEmail: target.email },
  });
  assert.equal(del.statusCode, 200, del.body);

  assert.equal(DELETED_USER_NAME, 'Deleted user');

  const comments = JSON.parse(
    (await app.inject({ method: 'GET', url: `/pages/${page.id}/comments`, headers: auth(owner.token) })).body,
  ) as { threads: Array<{ author: { name: string } }> };
  assert.equal(comments.threads[0].author.name, DELETED_USER_NAME);

  const notifs = JSON.parse(
    (await app.inject({ method: 'GET', url: '/notifications', headers: auth(owner.token) })).body,
  ) as { items: Array<{ actor: { name: string } }> };
  assert.ok(notifs.items.length >= 1);
  assert.equal(notifs.items[0].actor.name, DELETED_USER_NAME);

  const versions = JSON.parse(
    (await app.inject({ method: 'GET', url: `/pages/${page.id}/versions`, headers: auth(owner.token) })).body,
  ) as { items: Array<{ author: { name: string } }> };
  assert.ok(versions.items.length >= 1);
  assert.equal(versions.items[0].author.name, DELETED_USER_NAME);

  const trash = JSON.parse(
    (await app.inject({ method: 'GET', url: `/workspaces/${owner.workspaceId}/trash`, headers: auth(owner.token) })).body,
  ) as { items: Array<{ id: string; deletedByName: string }> };
  assert.equal(trash.items.find((i) => i.id === trashed.id)?.deletedByName, DELETED_USER_NAME);

  // Nothing new is exposed: the deleted user's email never appears in these responses.
  for (const body of [JSON.stringify(comments), JSON.stringify(notifs), JSON.stringify(versions), JSON.stringify(trash)]) {
    assert.ok(!body.includes(target.email) && !body.includes(target.name));
  }
});
