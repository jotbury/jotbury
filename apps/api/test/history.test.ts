// Jotbury — Stream S6: version history, trash & restore, orphan-image sweep, retention, and RLS tests.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import sharp from 'sharp';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import { signAccessToken, verifyAccessToken } from '../src/auth/tokens.ts';
import { diffDocuments, MAX_DIFF_TEXT } from '../src/history/diff.ts';
import { sweepOrphanImages, DEFAULT_MIN_AGE_MS } from '../scripts/sweep-orphan-images.ts';
import type { Role } from '../src/permissions.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

type App = ReturnType<typeof buildApp>;

interface Actor {
  userId: string;
  email: string;
  name: string;
  token: string;
  workspaceId: string;
}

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

const IMAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-history-images-'));
const prevImageDir = process.env.IMAGE_DIR;

const BOUNDARY = 'jotburyhistoryboundary77';
function multipartBody(filename: string, fileBytes: Buffer): Buffer {
  const head = Buffer.from(
    `--${BOUNDARY}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: application/octet-stream\r\n\r\n`,
  );
  const tail = Buffer.from(`\r\n--${BOUNDARY}--\r\n`);
  return Buffer.concat([head, fileBytes, tail]);
}

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

function makeDoc(paragraphs: string[]) {
  return {
    type: 'doc',
    content: paragraphs.map((text) => ({
      type: 'paragraph',
      content: text ? [{ type: 'text', text }] : [],
    })),
  };
}

async function registerActor(app: App, label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `hist-${label}-${uniq}@example.com`;
  const name = `Hist ${label}`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name },
  });
  assert.equal(reg.statusCode, 200, `register ${label}: ${reg.body}`);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const wsRes = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) });
  assert.equal(wsRes.statusCode, 200);
  const workspaces = JSON.parse(wsRes.body) as { id: string }[];
  return {
    userId: body.user.id,
    email,
    name,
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
    url: '/invites',
    headers: auth(inviter.token),
    payload: { workspaceId, email: invitee.email, role },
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
let PNG_BYTES: Buffer;

let owner: Actor;
let admin: Actor;
let editor: Actor;
let viewer: Actor;
let outsider: Actor;

before(async () => {
  process.env.IMAGE_DIR = IMAGE_DIR;
  PNG_BYTES = await sharp({
    create: { width: 4, height: 4, channels: 3, background: { r: 20, g: 40, b: 60 } },
  })
    .png({ compressionLevel: 9 })
    .toBuffer();

  superC = new pg.Client(SUPER_CFG);
  await superC.connect();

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
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
  fs.rmSync(IMAGE_DIR, { recursive: true, force: true });
  if (prevImageDir === undefined) delete process.env.IMAGE_DIR;
  else process.env.IMAGE_DIR = prevImageDir;
});

// --- 1. Diff unit tests -------------------------------------------------------

test('diffDocuments: identical docs return empty diff', () => {
  const doc = makeDoc(['Alpha', 'Beta']);
  assert.deepEqual(diffDocuments(doc, doc), []);
  assert.deepEqual(diffDocuments(null, null), []);
});

test('diffDocuments: detects added, removed, changed blocks and truncates to 200 chars', () => {
  const longText = 'A'.repeat(260);
  const oldDoc = makeDoc(['Keep me', 'Old paragraph', 'To be removed']);
  const newDoc = makeDoc(['Keep me', 'Updated paragraph', longText]);

  const diff = diffDocuments(oldDoc, newDoc);
  assert.equal(diff.length, 2);
  assert.equal(diff[0].type, 'changed');
  assert.equal(diff[0].text, 'Updated paragraph');
  assert.equal(diff[1].type, 'changed');
  assert.ok(diff[1].text.length <= MAX_DIFF_TEXT, `expected <= ${MAX_DIFF_TEXT}, got ${diff[1].text.length}`);

  const addedDiff = diffDocuments(makeDoc(['One']), makeDoc(['One', 'Two']));
  assert.deepEqual(addedDiff, [{ type: 'added', text: 'Two' }]);

  const removedDiff = diffDocuments(makeDoc(['One', 'Two']), makeDoc(['One']));
  assert.deepEqual(removedDiff, [{ type: 'removed', text: 'Two' }]);
});

// --- 2. Orphan-image sweep core unit tests ------------------------------------

test('sweepOrphanImages: keeps recent (<24h) and live files, dry-run deletes nothing, apply deletes older orphans', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-sweep-unit-'));
  try {
    const nowMs = Date.now();
    const liveId = crypto.randomUUID();
    const recentOrphanId = crypto.randomUUID();
    const oldOrphanId = crypto.randomUUID();
    const orphanRowId = crypto.randomUUID();

    const livePath = path.join(tmpDir, `${liveId}.png`);
    const recentPath = path.join(tmpDir, `${recentOrphanId}.png`);
    const oldPath = path.join(tmpDir, `${oldOrphanId}.jpg`);

    fs.writeFileSync(livePath, PNG_BYTES);
    fs.writeFileSync(recentPath, PNG_BYTES);
    fs.writeFileSync(oldPath, PNG_BYTES);

    const oldTime = new Date(nowMs - DEFAULT_MIN_AGE_MS - 3_600_000);
    const recentTime = new Date(nowMs - 60_000);
    fs.utimesSync(livePath, oldTime, oldTime);
    fs.utimesSync(oldPath, oldTime, oldTime);
    fs.utimesSync(recentPath, recentTime, recentTime);

    const liveSet = new Set([`${liveId}.png`]);
    let deletedRowArgs: string[] | null = null;

    // Dry run (default): lists old orphan, deletes nothing.
    const dry = await sweepOrphanImages({
      imageDir: tmpDir,
      liveImageFiles: liveSet,
      orphanRowIds: [orphanRowId],
      nowMs,
      deleteOrphanRows: async (ids) => {
        deletedRowArgs = ids;
        return ids.length;
      },
    });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.liveFiles, 1);
    assert.equal(dry.keptRecentFiles, 1);
    assert.deepEqual(dry.orphanFileIds, [oldOrphanId]);
    assert.deepEqual(dry.deletedFileIds, []);
    assert.equal(dry.deletedRowCount, 0);
    assert.equal(deletedRowArgs, null);
    assert.ok(fs.existsSync(oldPath), 'dry run must not delete orphan file');
    assert.ok(fs.existsSync(livePath), 'dry run must not delete live file');
    assert.ok(fs.existsSync(recentPath), 'dry run must not delete recent file');

    // Apply mode: deletes only older orphan file and orphan DB row; keeps live + recent.
    const applied = await sweepOrphanImages({
      imageDir: tmpDir,
      liveImageFiles: liveSet,
      orphanRowIds: [orphanRowId],
      nowMs,
      apply: true,
      deleteOrphanRows: async (ids) => {
        deletedRowArgs = ids;
        return ids.length;
      },
    });
    assert.equal(applied.dryRun, false);
    assert.deepEqual(applied.deletedFileIds, [oldOrphanId]);
    assert.equal(applied.deletedRowCount, 1);
    assert.deepEqual(deletedRowArgs, [orphanRowId]);
    assert.ok(!fs.existsSync(oldPath), 'apply must delete older orphan file');
    assert.ok(fs.existsSync(livePath), 'apply must never delete live file');
    assert.ok(fs.existsSync(recentPath), 'apply must never delete file younger than 24h');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// --- 3. Version history: recording, merge window, no-op, diff, restore, RBAC ---

test('version history: record on save, merge within 2m, split after 2m, identical no-op, title/icon versions', async () => {
  const pageRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(editor.token),
    payload: { workspaceId: owner.workspaceId, title: 'History Doc' },
  });
  assert.equal(pageRes.statusCode, 200);
  const page = JSON.parse(pageRes.body) as { id: string };

  // Save #1 (creates doc block -> records version 1)
  const doc1 = makeDoc(['First line']);
  const bRes = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(editor.token),
    payload: { pageId: page.id, type: 'doc', content: JSON.stringify(doc1) },
  });
  assert.equal(bRes.statusCode, 200);
  const block = JSON.parse(bRes.body) as { id: string; version: number };

  // Save #2 immediately by same user -> merges into version 1
  const doc2 = makeDoc(['First line', 'Second line']);
  const u1 = await app.inject({
    method: 'PATCH',
    url: `/blocks/${block.id}`,
    headers: auth(editor.token),
    payload: { content: JSON.stringify(doc2) },
  });
  assert.equal(u1.statusCode, 200);

  let listRes = await app.inject({
    method: 'GET',
    url: `/pages/${page.id}/versions`,
    headers: auth(editor.token),
  });
  assert.equal(listRes.statusCode, 200);
  let list = JSON.parse(listRes.body) as {
    items: Array<{ id: string; reason: string; titleSnapshot: string; sizeBytes: number; content?: unknown; author: { id: string; name: string; kind: string } }>;
    canWrite: boolean;
  };
  assert.equal(list.items.length, 1, 'rapid saves within 2m must merge into one version');
  assert.equal(list.items[0].reason, 'edit');
  assert.equal(list.items[0].author.id, editor.userId);
  assert.equal(list.items[0].author.name, editor.name);
  assert.equal(list.items[0].content, undefined, 'list must never return document content');
  assert.ok(list.items[0].sizeBytes > 0);
  assert.equal(list.canWrite, true);

  const v1Id = list.items[0].id;

  // Identical content save -> no-op even after moving timestamps back
  await superC.query(
    `UPDATE page_versions SET created_at = now() - interval '5 minutes', merged_at = now() - interval '5 minutes' WHERE id = $1`,
    [v1Id],
  );
  const uSame = await app.inject({
    method: 'PATCH',
    url: `/blocks/${block.id}`,
    headers: auth(editor.token),
    payload: { content: JSON.stringify(doc2) },
  });
  assert.equal(uSame.statusCode, 200);

  listRes = await app.inject({
    method: 'GET',
    url: `/pages/${page.id}/versions`,
    headers: auth(editor.token),
  });
  list = JSON.parse(listRes.body);
  assert.equal(list.items.length, 1, 'identical content_hash must be a no-op');

  // Save #3 after >2 minutes with new content -> creates version 2
  const doc3 = makeDoc(['First line', 'Second line', 'Third line']);
  const u2 = await app.inject({
    method: 'PATCH',
    url: `/blocks/${block.id}`,
    headers: auth(editor.token),
    payload: { content: JSON.stringify(doc3) },
  });
  assert.equal(u2.statusCode, 200);

  // Title change -> always creates its own version
  const tRes = await app.inject({
    method: 'PATCH',
    url: `/pages/${page.id}`,
    headers: auth(editor.token),
    payload: { title: 'Renamed History Doc' },
  });
  assert.equal(tRes.statusCode, 200);

  listRes = await app.inject({
    method: 'GET',
    url: `/pages/${page.id}/versions`,
    headers: auth(editor.token),
  });
  list = JSON.parse(listRes.body);
  assert.equal(list.items.length, 3);
  assert.equal(list.items[0].reason, 'title');
  assert.equal(list.items[0].titleSnapshot, 'Renamed History Doc');
  assert.equal(list.items[1].reason, 'edit');
  assert.equal(list.items[2].id, v1Id);

  // Preview v1 with ?compare=current
  const detailRes = await app.inject({
    method: 'GET',
    url: `/pages/${page.id}/versions/${v1Id}?compare=current`,
    headers: auth(viewer.token),
  });
  assert.equal(detailRes.statusCode, 200);
  const detail = JSON.parse(detailRes.body) as {
    id: string;
    content: unknown;
    diff: Array<{ type: string; text: string }>;
  };
  assert.equal(detail.id, v1Id);
  assert.deepEqual(detail.content, doc2);
  assert.deepEqual(detail.diff, [{ type: 'added', text: 'Third line' }]);

  // Viewer sees list (canWrite=false) but cannot restore or restore-as-copy (403)
  const viewerListRes = await app.inject({
    method: 'GET',
    url: `/pages/${page.id}/versions`,
    headers: auth(viewer.token),
  });
  assert.equal(viewerListRes.statusCode, 200);
  assert.equal((JSON.parse(viewerListRes.body) as { canWrite: boolean }).canWrite, false);

  const viewerRestore = await app.inject({
    method: 'POST',
    url: `/pages/${page.id}/versions/${v1Id}/restore`,
    headers: auth(viewer.token),
  });
  assert.equal(viewerRestore.statusCode, 403);

  const viewerCopy = await app.inject({
    method: 'POST',
    url: `/pages/${page.id}/versions/${v1Id}/restore-as-copy`,
    headers: auth(viewer.token),
  });
  assert.equal(viewerCopy.statusCode, 403);

  // Outsider gets 404 on list, get, restore, restore-as-copy
  for (const reqOpts of [
    { method: 'GET' as const, url: `/pages/${page.id}/versions` },
    { method: 'GET' as const, url: `/pages/${page.id}/versions/${v1Id}` },
    { method: 'POST' as const, url: `/pages/${page.id}/versions/${v1Id}/restore` },
    { method: 'POST' as const, url: `/pages/${page.id}/versions/${v1Id}/restore-as-copy` },
  ]) {
    const res = await app.inject({ ...reqOpts, headers: auth(outsider.token) });
    assert.equal(res.statusCode, 404, `outsider ${reqOpts.method} ${reqOpts.url}`);
  }

  // Editor restores v1 -> creates new version with reason 'restore', bumps block version, restores content
  const beforeBlocksRes = await app.inject({
    method: 'GET',
    url: `/pages/${page.id}/blocks`,
    headers: auth(editor.token),
  });
  const beforeVersion = (JSON.parse(beforeBlocksRes.body) as Array<{ version: number }>)[0].version;

  const restoreRes = await app.inject({
    method: 'POST',
    url: `/pages/${page.id}/versions/${v1Id}/restore`,
    headers: auth(editor.token),
  });
  assert.equal(restoreRes.statusCode, 200, restoreRes.body);
  const restored = JSON.parse(restoreRes.body) as {
    page: { title: string };
    block: { content: string; version: number };
    version: { id: string; reason: string };
  };
  assert.equal(restored.version.reason, 'restore');
  assert.equal(restored.page.title, 'History Doc');
  assert.deepEqual(JSON.parse(restored.block.content), doc2);
  assert.equal(restored.block.version, beforeVersion + 1);

  // Editor restores v1 as copy -> creates a separate page with "(restored copy)"
  const copyRes = await app.inject({
    method: 'POST',
    url: `/pages/${page.id}/versions/${v1Id}/restore-as-copy`,
    headers: auth(editor.token),
  });
  assert.equal(copyRes.statusCode, 200, copyRes.body);
  const copyPage = JSON.parse(copyRes.body) as { id: string; title: string };
  assert.notEqual(copyPage.id, page.id);
  assert.equal(copyPage.title, 'History Doc (restored copy)');

  const copyBlocksRes = await app.inject({
    method: 'GET',
    url: `/pages/${copyPage.id}/blocks`,
    headers: auth(editor.token),
  });
  assert.equal(copyBlocksRes.statusCode, 200);
  const copyBlocks = JSON.parse(copyBlocksRes.body) as Array<{ content: string }>;
  assert.deepEqual(JSON.parse(copyBlocks[0].content), doc2);
});

// --- 4. Trash, restore from trash, share hiding, permanent delete + image cleanup ---

test('trash: hides page and children from list/get/search/share, restores together, permanent delete needs admin and removes images', async () => {
  const uniqueToken = `zephyrtrash${Date.now().toString(36)}`;
  const parentRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(editor.token),
    payload: { workspaceId: owner.workspaceId, title: `Parent ${uniqueToken}` },
  });
  assert.equal(parentRes.statusCode, 200);
  const parent = JSON.parse(parentRes.body) as { id: string };

  const childRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(editor.token),
    payload: { workspaceId: owner.workspaceId, parentId: parent.id, title: `Child ${uniqueToken}` },
  });
  assert.equal(childRes.statusCode, 200);
  const child = JSON.parse(childRes.body) as { id: string };

  // Upload an image on parent
  const upRes = await app.inject({
    method: 'POST',
    url: `/pages/${parent.id}/images`,
    headers: {
      ...auth(editor.token),
      'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
    },
    payload: multipartBody('pic.png', PNG_BYTES),
  });
  assert.equal(upRes.statusCode, 200, upRes.body);
  const img = JSON.parse(upRes.body) as { id: string };
  const imgFilePath = path.join(IMAGE_DIR, `${img.id}.png`);
  assert.ok(fs.existsSync(imgFilePath), 'uploaded image must exist on disk');

  // Create a public share link on parent
  const shareRes = await app.inject({
    method: 'POST',
    url: `/pages/${parent.id}/share`,
    headers: auth(editor.token),
    payload: { permission: 'view' },
  });
  assert.equal(shareRes.statusCode, 200);
  const { token: shareToken } = JSON.parse(shareRes.body) as { token: string };

  // Verify share works before trash
  const pubBefore = await app.inject({ method: 'GET', url: `/share/${shareToken}` });
  assert.equal(pubBefore.statusCode, 200);

  // Permanent delete of a LIVE (non-trashed) page must be refused (409)
  const permLive = await app.inject({
    method: 'DELETE',
    url: `/pages/${parent.id}/permanent`,
    headers: auth(admin.token),
  });
  assert.equal(permLive.statusCode, 409);

  // Soft delete (move to trash)
  const delRes = await app.inject({
    method: 'DELETE',
    url: `/pages/${parent.id}`,
    headers: auth(editor.token),
  });
  assert.equal(delRes.statusCode, 200, delRes.body);
  const delBody = JSON.parse(delRes.body) as { ok: boolean; deleted: number; deletedIds: string[] };
  assert.equal(delBody.ok, true);
  assert.equal(delBody.deleted, 2);
  assert.ok(fs.existsSync(imgFilePath), 'soft delete must NOT remove image file');

  // Hidden from get, list, search, and public share
  assert.equal((await app.inject({ method: 'GET', url: `/pages/${parent.id}`, headers: auth(editor.token) })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: `/pages/${child.id}`, headers: auth(editor.token) })).statusCode, 404);

  const listAll = await app.inject({
    method: 'GET',
    url: `/pages?workspaceId=${owner.workspaceId}&all=1`,
    headers: auth(editor.token),
  });
  const listedIds = (JSON.parse(listAll.body) as Array<{ id: string }>).map((p) => p.id);
  assert.ok(!listedIds.includes(parent.id), 'trashed parent must not appear in list');
  assert.ok(!listedIds.includes(child.id), 'trashed child must not appear in list');

  const searchRes = await app.inject({
    method: 'GET',
    url: `/search?workspaceId=${owner.workspaceId}&q=${encodeURIComponent(uniqueToken)}`,
    headers: auth(editor.token),
  });
  assert.equal(searchRes.statusCode, 200);
  assert.equal((JSON.parse(searchRes.body) as { items: unknown[] }).items.length, 0, 'trashed pages must not appear in search');

  const pubTrashed = await app.inject({ method: 'GET', url: `/share/${shareToken}` });
  assert.equal(pubTrashed.statusCode, 404, 'public share link of trashed page must return 404');

  // Trash list shows top-most page with descendantCount=1
  const trashRes = await app.inject({
    method: 'GET',
    url: `/workspaces/${owner.workspaceId}/trash`,
    headers: auth(editor.token),
  });
  assert.equal(trashRes.statusCode, 200);
  const trash = JSON.parse(trashRes.body) as {
    items: Array<{ id: string; deletedByName: string; descendantCount: number }>;
    canRestore: boolean;
    canDeletePermanent: boolean;
  };
  const entry = trash.items.find((t) => t.id === parent.id);
  assert.ok(entry, 'trashed parent must appear in trash list');
  assert.equal(entry.descendantCount, 1);
  assert.equal(entry.deletedByName, editor.name);
  assert.ok(!trash.items.some((t) => t.id === child.id), 'child must not appear separately in top-level trash');
  assert.equal(trash.canRestore, true);
  assert.equal(trash.canDeletePermanent, false);

  // Outsider gets 404; viewer gets 403 on restore
  assert.equal(
    (await app.inject({ method: 'GET', url: `/workspaces/${owner.workspaceId}/trash`, headers: auth(outsider.token) })).statusCode,
    404,
  );
  assert.equal(
    (await app.inject({ method: 'POST', url: `/pages/${parent.id}/restore-from-trash`, headers: auth(outsider.token) })).statusCode,
    404,
  );
  assert.equal(
    (await app.inject({ method: 'POST', url: `/pages/${parent.id}/restore-from-trash`, headers: auth(viewer.token) })).statusCode,
    403,
  );

  // Editor restores from trash -> parent and child both return
  const restoreRes = await app.inject({
    method: 'POST',
    url: `/pages/${parent.id}/restore-from-trash`,
    headers: auth(editor.token),
  });
  assert.equal(restoreRes.statusCode, 200, restoreRes.body);
  assert.equal((JSON.parse(restoreRes.body) as { restored: number }).restored, 2);

  assert.equal((await app.inject({ method: 'GET', url: `/pages/${parent.id}`, headers: auth(editor.token) })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: `/pages/${child.id}`, headers: auth(editor.token) })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: `/share/${shareToken}` })).statusCode, 200);

  // Trash again, then test permanent delete RBAC (editor -> 403, admin -> 200 + removes image file)
  assert.equal((await app.inject({ method: 'DELETE', url: `/pages/${parent.id}`, headers: auth(editor.token) })).statusCode, 200);

  assert.equal(
    (await app.inject({ method: 'DELETE', url: `/pages/${parent.id}/permanent`, headers: auth(editor.token) })).statusCode,
    403,
    'editor must not be allowed to permanently delete',
  );
  assert.equal(
    (await app.inject({ method: 'DELETE', url: `/pages/${parent.id}/permanent`, headers: auth(outsider.token) })).statusCode,
    404,
  );

  const permRes = await app.inject({
    method: 'DELETE',
    url: `/pages/${parent.id}/permanent`,
    headers: auth(admin.token),
  });
  assert.equal(permRes.statusCode, 200, permRes.body);
  assert.equal((JSON.parse(permRes.body) as { deleted: number }).deleted, 2);
  assert.ok(!fs.existsSync(imgFilePath), 'permanent delete must remove image file from disk');
});

// --- 5. Direct RLS & immutability tests ---------------------------------------

test('RLS: app role cannot DELETE or UPDATE page_versions directly, and cross-tenant SELECT returns 0 rows', async () => {
  const pageRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(owner.token),
    payload: { workspaceId: owner.workspaceId, title: 'RLS History Page' },
  });
  const page = JSON.parse(pageRes.body) as { id: string };
  await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(owner.token),
    payload: { pageId: page.id, type: 'doc', content: JSON.stringify(makeDoc(['Immutable'])) },
  });

  const listRes = await app.inject({
    method: 'GET',
    url: `/pages/${page.id}/versions`,
    headers: auth(owner.token),
  });
  const versionId = (JSON.parse(listRes.body) as { items: Array<{ id: string }> }).items[0].id;

  // Direct UPDATE via app role must fail with permission denied
  await assert.rejects(
    withIdentity(owner.userId, (tx) =>
      tx.$executeRawUnsafe(`UPDATE page_versions SET title = 'tampered' WHERE id = $1`, versionId),
    ),
    /permission denied/i,
  );

  // Direct DELETE via app role must fail with permission denied
  await assert.rejects(
    withIdentity(owner.userId, (tx) =>
      tx.$executeRawUnsafe(`DELETE FROM page_versions WHERE id = $1`, versionId),
    ),
    /permission denied/i,
  );

  // Cross-tenant SELECT via app role returns 0 rows
  const foreignRows = await withIdentity(outsider.userId, (tx) =>
    tx.pageVersion.findMany({ where: { pageId: page.id } }),
  );
  assert.equal(foreignRows.length, 0);
});

// --- 6. Retention function prune_page_versions() ------------------------------

test('prune_page_versions: keeps all <=30d, 1 per page per UTC day for 31-365d, drops >365d', async () => {
  const pageRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(owner.token),
    payload: { workspaceId: owner.workspaceId, title: 'Retention Test Page' },
  });
  const page = JSON.parse(pageRes.body) as { id: string };

  const idRecent1 = crypto.randomUUID();
  const idRecent2 = crypto.randomUUID();
  const idDay45Early = crypto.randomUUID();
  const idDay45Mid = crypto.randomUUID();
  const idDay45Late = crypto.randomUUID();
  const idDay46 = crypto.randomUUID();
  const idOld400a = crypto.randomUUID();
  const idOld400b = crypto.randomUUID();

  // Anchor day 45 & 46 to fixed UTC timestamps so day boundaries never flake near midnight
  const day45Base = new Date(Date.now() - 45 * 86_400_000);
  day45Base.setUTCHours(10, 0, 0, 0);
  const day45Mid = new Date(day45Base.getTime() + 2 * 3_600_000);
  const day45Late = new Date(day45Base.getTime() + 4 * 3_600_000);
  const day46 = new Date(day45Base.getTime() - 86_400_000);

  const insertRow = (id: string, createdAtIso: string) =>
    superC.query(
      `INSERT INTO page_versions (id, workspace_id, page_id, author_user_id, author_kind, reason, title, content_hash, created_at)
       VALUES ($1, $2, $3, $4, 'user', 'edit', 'Retention', $5, $6::timestamptz)`,
      [id, owner.workspaceId, page.id, owner.userId, id, createdAtIso],
    );

  await insertRow(idRecent1, new Date(Date.now() - 5 * 86_400_000).toISOString());
  await insertRow(idRecent2, new Date(Date.now() - 10 * 86_400_000).toISOString());
  await insertRow(idDay45Early, day45Base.toISOString());
  await insertRow(idDay45Mid, day45Mid.toISOString());
  await insertRow(idDay45Late, day45Late.toISOString());
  await insertRow(idDay46, day46.toISOString());
  await insertRow(idOld400a, new Date(Date.now() - 400 * 86_400_000).toISOString());
  await insertRow(idOld400b, new Date(Date.now() - 401 * 86_400_000).toISOString());

  const res = await superC.query<{ prune_page_versions: number }>(`SELECT public.prune_page_versions()`);
  const prunedCount = Number(res.rows[0].prune_page_versions);
  assert.ok(prunedCount >= 4, `expected at least 4 pruned rows, got ${prunedCount}`);

  const remaining = await superC.query<{ id: string }>(
    `SELECT id FROM page_versions WHERE page_id = $1`,
    [page.id],
  );
  const remainingIds = new Set(remaining.rows.map((r) => r.id));

  assert.ok(remainingIds.has(idRecent1), '5d version must be kept');
  assert.ok(remainingIds.has(idRecent2), '10d version must be kept');
  assert.ok(remainingIds.has(idDay45Late), 'latest version on day 45 must be kept');
  assert.ok(!remainingIds.has(idDay45Early), 'earlier version on day 45 must be pruned');
  assert.ok(!remainingIds.has(idDay45Mid), 'middle version on day 45 must be pruned');
  assert.ok(remainingIds.has(idDay46), 'day 46 version must be kept');
  assert.ok(!remainingIds.has(idOld400a), '>365d version must be pruned');
  assert.ok(!remainingIds.has(idOld400b), '>365d version must be pruned');
});

// Production bug 2026-12-17: Trash showed "unauthorized" once the 15-minute access token had expired, because the web
// app never renewed it. The contract the web client now relies on: an expired token is refused with 401
// `unauthorized` (never a trash answer), and the token renewed through /auth/refresh lists the deleted page and
// restores it. Renewal widens nothing: the outsider's renewed token still gets 404.
test('trash after access-token expiry: 401 unauthorized, then the refreshed token lists and restores the page', async () => {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  async function session(label: string) {
    const reg = await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: { email: `hist-exp-${label}-${uniq}@example.com`, password: 'password123', name: `Exp ${label}` },
    });
    assert.equal(reg.statusCode, 200, reg.body);
    return JSON.parse(reg.body) as { accessToken: string; refreshToken: string };
  }
  const user = await session('user');
  const stranger = await session('stranger');
  const ws = JSON.parse(
    (await app.inject({ method: 'GET', url: '/workspaces', headers: auth(user.accessToken) })).body,
  ) as { id: string }[];
  const workspaceId = ws[0].id;

  const created = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(user.accessToken),
    payload: { workspaceId, title: `Expiry ${uniq}` },
  });
  assert.equal(created.statusCode, 200, created.body);
  const pageId = (JSON.parse(created.body) as { id: string }).id;
  assert.equal(
    (await app.inject({ method: 'DELETE', url: `/pages/${pageId}`, headers: auth(user.accessToken) })).statusCode,
    200,
  );

  // The same claims and session, already expired: what the browser holds 15 minutes after sign-in.
  const expired = signAccessToken(verifyAccessToken(user.accessToken), -60);
  const refused = await app.inject({ method: 'GET', url: `/workspaces/${workspaceId}/trash`, headers: auth(expired) });
  assert.equal(refused.statusCode, 401);
  assert.deepEqual(JSON.parse(refused.body), { error: 'unauthorized' });

  const renewed = await app.inject({
    method: 'POST',
    url: '/auth/refresh',
    payload: { refreshToken: user.refreshToken },
  });
  assert.equal(renewed.statusCode, 200, renewed.body);
  const fresh = (JSON.parse(renewed.body) as { accessToken: string }).accessToken;

  const listed = await app.inject({ method: 'GET', url: `/workspaces/${workspaceId}/trash`, headers: auth(fresh) });
  assert.equal(listed.statusCode, 200, listed.body);
  assert.ok((JSON.parse(listed.body) as { items: { id: string }[] }).items.some((t) => t.id === pageId));

  const strangerFresh = JSON.parse(
    (await app.inject({ method: 'POST', url: '/auth/refresh', payload: { refreshToken: stranger.refreshToken } })).body,
  ) as { accessToken: string };
  assert.equal(
    (await app.inject({ method: 'GET', url: `/workspaces/${workspaceId}/trash`, headers: auth(strangerFresh.accessToken) }))
      .statusCode,
    404,
  );

  const restored = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/restore-from-trash`,
    headers: auth(fresh),
  });
  assert.equal(restored.statusCode, 200, restored.body);
});
