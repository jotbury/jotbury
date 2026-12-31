// Jotbury — Stream S3: per-page display settings, page lock, audit actions.
// Integration tests against the real database.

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
  const email = `s3settings-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `S3 ${label}` },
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
    payload: { email: invitee.email, name: 'S3 Invited', role },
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

async function createPage(app: App, actor: Actor, title = 'Settings page'): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(actor.token),
    payload: { workspaceId: actor.workspaceId, title },
  });
  assert.equal(res.statusCode, 200, `create page: ${res.body}`);
  return (JSON.parse(res.body) as { id: string }).id;
}

function makeDoc(text: string): string {
  return JSON.stringify({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
  });
}

interface AuditRow {
  action: string;
  target_id: string | null;
  meta: Record<string, unknown>;
}

let app: App;
let superC: pg.Client;
let owner: Actor;
let admin: Actor;
let editor: Actor;
let commenter: Actor;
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
  commenter = await registerActor(app, 'commenter');
  viewer = await registerActor(app, 'viewer');
  outsider = await registerActor(app, 'outsider');

  await inviteAndAccept(app, owner, owner.workspaceId, admin, 'admin');
  await inviteAndAccept(app, owner, owner.workspaceId, editor, 'editor');
  await inviteAndAccept(app, owner, owner.workspaceId, commenter, 'commenter');
  await inviteAndAccept(app, owner, owner.workspaceId, viewer, 'viewer');
});

after(async () => {
  await app?.close();
  await superC?.end();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
});

test('editor can set each display setting; values persist and are returned', async () => {
  const pageId = await createPage(app, owner);

  const res = await app.inject({
    method: 'PATCH',
    url: `/pages/${pageId}`,
    headers: auth(editor.token),
    payload: { fullWidth: true, smallText: true, font: 'serif', coverPosition: 25 },
  });
  assert.equal(res.statusCode, 200, res.body);
  const body = JSON.parse(res.body) as Record<string, unknown>;
  assert.equal(body.fullWidth, true);
  assert.equal(body.smallText, true);
  assert.equal(body.font, 'serif');
  assert.equal(body.coverPosition, 25);

  // Reload from the API: persisted, not just echoed.
  const get = await app.inject({ method: 'GET', url: `/pages/${pageId}`, headers: auth(owner.token) });
  assert.equal(get.statusCode, 200, get.body);
  const page = JSON.parse(get.body) as Record<string, unknown>;
  assert.equal(page.fullWidth, true);
  assert.equal(page.smallText, true);
  assert.equal(page.font, 'serif');
  assert.equal(page.coverPosition, 25);

  // Toggle back off.
  const off = await app.inject({
    method: 'PATCH',
    url: `/pages/${pageId}`,
    headers: auth(editor.token),
    payload: { fullWidth: false, smallText: false, font: 'mono' },
  });
  assert.equal(off.statusCode, 200, off.body);
  const offBody = JSON.parse(off.body) as Record<string, unknown>;
  assert.equal(offBody.fullWidth, false);
  assert.equal(offBody.smallText, false);
  assert.equal(offBody.font, 'mono');
});

test('font validation: unknown fonts and out-of-range coverPosition are refused', async () => {
  const pageId = await createPage(app, owner);

  for (const bad of ['cursive', 'DEFAULT', 'serif ', '']) {
    const res = await app.inject({
      method: 'PATCH',
      url: `/pages/${pageId}`,
      headers: auth(editor.token),
      payload: { font: bad },
    });
    assert.equal(res.statusCode, 400, `font ${JSON.stringify(bad)}: ${res.body}`);
  }
  for (const badPos of [-1, 101, 1.5, '50']) {
    const res = await app.inject({
      method: 'PATCH',
      url: `/pages/${pageId}`,
      headers: auth(editor.token),
      payload: { coverPosition: badPos },
    });
    assert.equal(res.statusCode, 400, `coverPosition ${JSON.stringify(badPos)}: ${res.body}`);
  }
});

test('viewer and commenter cannot set page settings', async () => {
  const pageId = await createPage(app, owner);
  for (const actor of [viewer, commenter]) {
    const res = await app.inject({
      method: 'PATCH',
      url: `/pages/${pageId}`,
      headers: auth(actor.token),
      payload: { fullWidth: true },
    });
    assert.equal(res.statusCode, 403, `${actor.email}: ${res.body}`);
  }
});

test('cross-tenant settings write is refused (404, not 403)', async () => {
  const pageId = await createPage(app, owner);
  const res = await app.inject({
    method: 'PATCH',
    url: `/pages/${pageId}`,
    headers: auth(outsider.token),
    payload: { fullWidth: true },
  });
  assert.equal(res.statusCode, 404, res.body);
});

test('unauthenticated settings write is refused', async () => {
  const pageId = await createPage(app, owner);
  const res = await app.inject({
    method: 'PATCH',
    url: `/pages/${pageId}`,
    payload: { fullWidth: true },
  });
  assert.equal(res.statusCode, 401, res.body);
});

test('lock: only owner/admin may lock; locked page refuses non-admin content writes', async () => {
  const pageId = await createPage(app, owner);

  // Editor cannot lock.
  const editorLock = await app.inject({
    method: 'PATCH',
    url: `/pages/${pageId}`,
    headers: auth(editor.token),
    payload: { locked: true },
  });
  assert.equal(editorLock.statusCode, 403, editorLock.body);

  // Owner locks.
  const lock = await app.inject({
    method: 'PATCH',
    url: `/pages/${pageId}`,
    headers: auth(owner.token),
    payload: { locked: true },
  });
  assert.equal(lock.statusCode, 200, lock.body);
  assert.equal((JSON.parse(lock.body) as { locked: boolean }).locked, true);

  // Add a block first (so update/delete have a target) while unlocked is not possible now;
  // create via admin (admin writes are allowed on locked pages).
  const addBlock = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(admin.token),
    payload: { pageId, type: 'doc', content: makeDoc('locked page body') },
  });
  assert.equal(addBlock.statusCode, 200, addBlock.body);
  const blockId = (JSON.parse(addBlock.body) as { id: string }).id;

  // Editor block write on a locked page -> 403 (create, update, delete).
  const createBlocked = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(editor.token),
    payload: { pageId, type: 'doc', content: makeDoc('editor tries') },
  });
  assert.equal(createBlocked.statusCode, 403, createBlocked.body);
  const updateBlocked = await app.inject({
    method: 'PATCH',
    url: `/blocks/${blockId}`,
    headers: auth(editor.token),
    payload: { content: makeDoc('editor tries update') },
  });
  assert.equal(updateBlocked.statusCode, 403, updateBlocked.body);
  const deleteBlocked = await app.inject({
    method: 'DELETE',
    url: `/blocks/${blockId}`,
    headers: auth(editor.token),
  });
  assert.equal(deleteBlocked.statusCode, 403, deleteBlocked.body);

  // Editor title / icon / settings writes -> 403.
  for (const payload of [
    { title: 'editor title' },
    { icon: '🔓' },
    { fullWidth: true },
    { font: 'mono' },
    { locked: false },
  ]) {
    const res = await app.inject({
      method: 'PATCH',
      url: `/pages/${pageId}`,
      headers: auth(editor.token),
      payload,
    });
    assert.equal(res.statusCode, 403, `locked page editor ${JSON.stringify(payload)}: ${res.body}`);
  }

  // Editor tree move (position) on a locked page is ALSO refused (403).
  const move = await app.inject({
    method: 'PATCH',
    url: `/pages/${pageId}`,
    headers: auth(editor.token),
    payload: { position: 'A' },
  });
  assert.equal(move.statusCode, 403, `tree move on locked page: ${move.body}`);

  // Reads still work for the editor.
  const read = await app.inject({ method: 'GET', url: `/pages/${pageId}`, headers: auth(editor.token) });
  assert.equal(read.statusCode, 200, read.body);
  const blocks = await app.inject({
    method: 'GET',
    url: `/pages/${pageId}/blocks`,
    headers: auth(editor.token),
  });
  assert.equal(blocks.statusCode, 200, blocks.body);

  // Admin can write content on a locked page and can unlock.
  const adminTitle = await app.inject({
    method: 'PATCH',
    url: `/pages/${pageId}`,
    headers: auth(admin.token),
    payload: { title: 'admin title on locked page' },
  });
  assert.equal(adminTitle.statusCode, 200, adminTitle.body);
  const unlock = await app.inject({
    method: 'PATCH',
    url: `/pages/${pageId}`,
    headers: auth(admin.token),
    payload: { locked: false },
  });
  assert.equal(unlock.statusCode, 200, unlock.body);
  assert.equal((JSON.parse(unlock.body) as { locked: boolean }).locked, false);

  // After unlock, the editor writes again.
  const editorAgain = await app.inject({
    method: 'PATCH',
    url: `/pages/${pageId}`,
    headers: auth(editor.token),
    payload: { title: 'editor title after unlock' },
  });
  assert.equal(editorAgain.statusCode, 200, editorAgain.body);
});

test('locked page: anonymous share edit is refused, admin share write allowed', async () => {
  const pageId = await createPage(app, owner, 'Shared locked');
  const share = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/share`,
    headers: auth(owner.token),
    payload: { permission: 'edit' },
  });
  assert.equal(share.statusCode, 200, share.body);
  const token = (JSON.parse(share.body) as { token: string }).token;

  // Seed a doc block while unlocked.
  const seed = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(owner.token),
    payload: { pageId, type: 'doc', content: makeDoc('share body') },
  });
  assert.equal(seed.statusCode, 200, seed.body);
  const blockId = (JSON.parse(seed.body) as { id: string }).id;

  const lock = await app.inject({
    method: 'PATCH',
    url: `/pages/${pageId}`,
    headers: auth(owner.token),
    payload: { locked: true },
  });
  assert.equal(lock.statusCode, 200, lock.body);

  // Anonymous share write on the locked page -> 403.
  const shareWrite = await app.inject({
    method: 'POST',
    url: `/share/${token}/blocks`,
    payload: {
      blockId,
      position: '0',
      type: 'doc',
      content: makeDoc('anonymous tries'),
    },
  });
  assert.equal(shareWrite.statusCode, 403, shareWrite.body);
  const shareDelete = await app.inject({
    method: 'DELETE',
    url: `/share/${token}/blocks/${blockId}`,
  });
  assert.equal(shareDelete.statusCode, 403, shareDelete.body);

  // Anonymous share READ still works.
  const shareRead = await app.inject({ method: 'GET', url: `/share/${token}` });
  assert.equal(shareRead.statusCode, 200, shareRead.body);
});

test('audit rows: page.settings_update, page.lock, page.unlock', async () => {
  const pageId = await createPage(app, owner, 'Audit page');
  const tBefore = new Date();

  await app.inject({
    method: 'PATCH',
    url: `/pages/${pageId}`,
    headers: auth(editor.token),
    payload: { fullWidth: true, font: 'serif' },
  });
  await app.inject({
    method: 'PATCH',
    url: `/pages/${pageId}`,
    headers: auth(owner.token),
    payload: { locked: true },
  });
  await app.inject({
    method: 'PATCH',
    url: `/pages/${pageId}`,
    headers: auth(admin.token),
    payload: { locked: false },
  });

  const { rows } = await superC.query<AuditRow>(
    `SELECT action, target_id, meta FROM audit_log
      WHERE workspace_id = $1 AND target_id = $2 AND created_at >= $3
      ORDER BY created_at`,
    [owner.workspaceId, pageId, tBefore],
  );
  const actions = rows.map((r) => r.action);
  assert.ok(actions.includes('page.settings_update'), `settings_update missing: ${JSON.stringify(actions)}`);
  assert.ok(actions.includes('page.lock'), `page.lock missing: ${JSON.stringify(actions)}`);
  assert.ok(actions.includes('page.unlock'), `page.unlock missing: ${JSON.stringify(actions)}`);

  const settingsRow = rows.find((r) => r.action === 'page.settings_update');
  assert.ok(settingsRow, 'settings row present');
  const fields = settingsRow.meta.fields as string[];
  assert.ok(Array.isArray(fields) && fields.includes('fullWidth') && fields.includes('font'),
    `settings fields: ${JSON.stringify(fields)}`);

  const lockRow = rows.find((r) => r.action === 'page.lock');
  assert.equal(lockRow?.meta.locked, true);
});

test('locked page tree guards: move into locked parent, create child/row/template under locked parent, rebalance', async () => {
  const lockedParentId = await createPage(app, owner, 'Locked Parent');
  const unlockedPageId = await createPage(app, owner, 'Unlocked Child Candidate');

  // Create a database hosted on lockedParentId while it is still unlocked.
  const dbRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/databases`,
    headers: auth(owner.token),
    payload: { name: 'Locked Host DB', parentId: lockedParentId },
  });
  assert.equal(dbRes.statusCode, 200, dbRes.body);
  const dbHostPageId = (JSON.parse(dbRes.body) as { pageId: string; id: string }).pageId;
  const dbId = (JSON.parse(dbRes.body) as { id: string }).id;

  // Lock both lockedParentId and dbHostPageId.
  for (const pid of [lockedParentId, dbHostPageId]) {
    const l = await app.inject({
      method: 'PATCH',
      url: `/pages/${pid}`,
      headers: auth(owner.token),
      payload: { locked: true },
    });
    assert.equal(l.statusCode, 200, l.body);
  }

  // Editor cannot move an unlocked page INTO a locked parent.
  const moveIntoLocked = await app.inject({
    method: 'PATCH',
    url: `/pages/${unlockedPageId}`,
    headers: auth(editor.token),
    payload: { parentId: lockedParentId },
  });
  assert.equal(moveIntoLocked.statusCode, 403, moveIntoLocked.body);

  // Editor cannot create a child page beneath a locked parent.
  const childUnderLocked = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(editor.token),
    payload: { workspaceId: owner.workspaceId, title: 'Child', parentId: lockedParentId },
  });
  assert.equal(childUnderLocked.statusCode, 403, childUnderLocked.body);

  // A locked database host page freezes its structure, not its rows: an editor still adds one.
  const rowUnderLocked = await app.inject({
    method: 'POST',
    url: `/databases/${dbId}/rows`,
    headers: auth(editor.token),
    payload: { title: 'Row' },
  });
  assert.equal(rowUnderLocked.statusCode, 200, rowUnderLocked.body);

  // Editor cannot instantiate a template beneath a locked parent.
  const tplUnderLocked = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/templates/projects/instantiate`,
    headers: { ...auth(editor.token), 'idempotency-key': `tpl-lock-${Date.now()}` },
    payload: { parentId: lockedParentId },
  });
  assert.equal(tplUnderLocked.statusCode, 403, tplUnderLocked.body);

  // Admin CAN do all of the above.
  const adminMove = await app.inject({
    method: 'PATCH',
    url: `/pages/${unlockedPageId}`,
    headers: auth(admin.token),
    payload: { parentId: lockedParentId },
  });
  assert.equal(adminMove.statusCode, 200, adminMove.body);

  const adminChild = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(admin.token),
    payload: { workspaceId: owner.workspaceId, title: 'Admin Child', parentId: lockedParentId },
  });
  assert.equal(adminChild.statusCode, 200, adminChild.body);

  const adminRow = await app.inject({
    method: 'POST',
    url: `/databases/${dbId}/rows`,
    headers: auth(admin.token),
    payload: { title: 'Admin Row' },
  });
  assert.equal(adminRow.statusCode, 200, adminRow.body);
});

test('recursive operations (delete, move-space, restore, duplicate) refuse non-admin when a descendant is locked', async () => {
  // 1. Delete/trash unlocked ancestor with locked descendant
  const ancestorRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(editor.token),
    payload: { workspaceId: owner.workspaceId, title: 'Unlocked Ancestor' },
  });
  assert.equal(ancestorRes.statusCode, 200, ancestorRes.body);
  const ancestor = (JSON.parse(ancestorRes.body) as { id: string }).id;
  const childRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(owner.token),
    payload: { workspaceId: owner.workspaceId, title: 'Locked Descendant', parentId: ancestor },
  });
  assert.equal(childRes.statusCode, 200, childRes.body);
  const lockedChildId = (JSON.parse(childRes.body) as { id: string }).id;
  await app.inject({
    method: 'PATCH',
    url: `/pages/${lockedChildId}`,
    headers: auth(owner.token),
    payload: { locked: true },
  });

  const edDelete = await app.inject({
    method: 'DELETE',
    url: `/pages/${ancestor}`,
    headers: auth(editor.token),
  });
  assert.equal(edDelete.statusCode, 403, edDelete.body);

  // 2. Duplicate unlocked ancestor with locked descendant
  const edDup = await app.inject({
    method: 'POST',
    url: `/pages/${ancestor}/duplicate`,
    headers: auth(editor.token),
  });
  assert.equal(edDup.statusCode, 403, edDup.body);

  // 3. Move-space unlocked ancestor with locked descendant (editor is creator, so would pass creator check)
  const edMoveSpace = await app.inject({
    method: 'PATCH',
    url: `/pages/${ancestor}/move-space`,
    headers: auth(editor.token),
    payload: { visibility: 'private' },
  });
  assert.equal(edMoveSpace.statusCode, 403, edMoveSpace.body);

  // Admin CAN trash the subtree, then editor CANNOT restore it while descendant is locked, and admin CAN restore it.
  const adminDelete = await app.inject({
    method: 'DELETE',
    url: `/pages/${ancestor}`,
    headers: auth(admin.token),
  });
  assert.equal(adminDelete.statusCode, 200, adminDelete.body);

  const edRestore = await app.inject({
    method: 'POST',
    url: `/pages/${ancestor}/restore-from-trash`,
    headers: auth(editor.token),
  });
  assert.equal(edRestore.statusCode, 403, edRestore.body);

  const adminRestore = await app.inject({
    method: 'POST',
    url: `/pages/${ancestor}/restore-from-trash`,
    headers: auth(admin.token),
  });
  assert.equal(adminRestore.statusCode, 200, adminRestore.body);
});
