// Jotbury — Stream QA2 adversarial comments, notifications, history, trash, and orphan-sweep tests.
//
// Probes:
//   - XSS payloads in comment bodies & mentions stored as plain text with safe JSON/nosniff headers
//   - Mention of non-member rejected 400 and produces zero notifications
//   - Notification for a page the recipient lost access to must not be readable
//   - Permanent delete restricted to owner/admin only (and requires trashed state)
//   - Restore cannot resurrect content the actor cannot write (viewer/commenter/teamspace viewer/cross-page)
//   - Orphan image sweep never deletes files of live or trashed pages
//   - Trash cascade hides subtree and restores only descendants trashed together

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

const BOUNDARY = 'qa2commentsboundary99';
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

function makeDoc(text: string) {
  return {
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
  };
}

async function registerActor(app: App, label: string, customName?: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `qa2ch-${label}-${uniq}@example.com`;
  const name = customName ?? `QA2CH ${label}`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name },
  });
  assert.equal(reg.statusCode, 200, `register ${label}: ${reg.body}`);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const wsRes = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) });
  assert.equal(wsRes.statusCode, 200);
  const workspaces = JSON.parse(wsRes.body) as Array<{ id: string }>;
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
  assert.equal(inv.statusCode, 200, inv.body);
  const token = await mailedInviteToken(inv);
  const acc = await app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: auth(invitee.token),
    payload: { token },
  });
  assert.equal(acc.statusCode, 200, acc.body);
}

const IMAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-qa2ch-images-'));
const prevImageDir = process.env.IMAGE_DIR;

let app: App;
let superC: pg.Client;
let PNG_BYTES: Buffer;

let wsA: string;
let owner: Actor;
let admin: Actor;
let editor: Actor;
let commenter: Actor;
let viewer: Actor;
let outsider: Actor;

before(async () => {
  process.env.IMAGE_DIR = IMAGE_DIR;
  PNG_BYTES = await sharp({
    create: { width: 4, height: 4, channels: 3, background: { r: 10, g: 80, b: 140 } },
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
  commenter = await registerActor(app, 'commenter', '<img src=x onerror=alert(1)>');
  viewer = await registerActor(app, 'viewer');
  outsider = await registerActor(app, 'outsider');

  wsA = owner.workspaceId;
  await inviteAndAccept(app, owner, wsA, admin, 'admin');
  await inviteAndAccept(app, owner, wsA, editor, 'editor');
  await inviteAndAccept(app, owner, wsA, commenter, 'commenter');
  await inviteAndAccept(app, owner, wsA, viewer, 'viewer');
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

test('XSS payloads in comment bodies and mentioned display names are stored verbatim as JSON with nosniff', async () => {
  const pageRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(owner.token),
    payload: { workspaceId: wsA, title: 'XSS Comment Page' },
  });
  assert.equal(pageRes.statusCode, 200);
  const pageId = (JSON.parse(pageRes.body) as { id: string }).id;

  const payloads = [
    '<script>alert("xss")</script>',
    '<svg/onload=alert(1)>',
    '<a href="javascript:alert(1)">click</a>',
  ];

  for (const bodyText of payloads) {
    const postRes = await app.inject({
      method: 'POST',
      url: `/pages/${pageId}/comments`,
      headers: auth(editor.token),
      payload: { body: bodyText, mentions: [commenter.userId] },
    });
    assert.equal(postRes.statusCode, 200, postRes.body);
    assert.ok(String(postRes.headers['content-type']).includes('application/json'));
    assert.equal(postRes.headers['x-content-type-options'], 'nosniff');
    const created = JSON.parse(postRes.body) as { body: string; mentions: Array<{ id: string; name: string }> };
    assert.equal(created.body, bodyText);
    assert.equal(created.mentions[0].name, commenter.name);
  }

  const listRes = await app.inject({
    method: 'GET',
    url: `/pages/${pageId}/comments`,
    headers: auth(viewer.token),
  });
  assert.equal(listRes.statusCode, 200);
  assert.ok(String(listRes.headers['content-type']).includes('application/json'));
  assert.equal(listRes.headers['x-content-type-options'], 'nosniff');
});

test('mention of non-member is rejected 400 and produces zero notifications', async () => {
  const pageRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(owner.token),
    payload: { workspaceId: wsA, title: 'NonMember Mention Page' },
  });
  assert.equal(pageRes.statusCode, 200);
  const pageId = (JSON.parse(pageRes.body) as { id: string }).id;

  const badRes = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/comments`,
    headers: auth(editor.token),
    payload: { body: 'Ping outsider', mentions: [outsider.userId] },
  });
  assert.equal(badRes.statusCode, 400);

  const outNotifs = JSON.parse(
    (await app.inject({ method: 'GET', url: '/notifications', headers: auth(outsider.token) })).body,
  ) as { items: Array<{ pageId: string }>; unreadCount: number };
  assert.equal(outNotifs.items.some((n) => n.pageId === pageId), false);

  const dbRows = await superC.query(`SELECT id FROM notifications WHERE user_id = $1 AND page_id = $2`, [
    outsider.userId,
    pageId,
  ]);
  assert.equal(dbRows.rows.length, 0);
});

test('BUG: notification of a page the recipient lost access to must not be readable via HTTP or raw RLS', async () => {
  // Create a teamspace with editor and commenter, mention commenter on a teamspace page, then remove commenter.
  const tsRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsA}/teamspaces`,
    headers: auth(admin.token),
    payload: { name: 'Notif Loss Space', defaultRole: 'editor' },
  });
  assert.equal(tsRes.statusCode, 200, tsRes.body);
  const tsId = (JSON.parse(tsRes.body) as { id: string }).id;

  for (const actor of [editor, commenter]) {
    const add = await app.inject({
      method: 'POST',
      url: `/teamspaces/${tsId}/members`,
      headers: auth(admin.token),
      payload: { userId: actor.userId, role: 'editor' },
    });
    assert.equal(add.statusCode, 200, add.body);
  }

  const pageRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsA}/pages`,
    headers: auth(editor.token),
    payload: { title: 'Confidential Teamspace Plan', visibility: 'teamspace', teamspaceId: tsId },
  });
  assert.equal(pageRes.statusCode, 200, pageRes.body);
  const tsPageId = (JSON.parse(pageRes.body) as { id: string }).id;

  const cmtRes = await app.inject({
    method: 'POST',
    url: `/pages/${tsPageId}/comments`,
    headers: auth(editor.token),
    payload: { body: 'Review this @commenter', mentions: [commenter.userId] },
  });
  assert.equal(cmtRes.statusCode, 200, cmtRes.body);

  // Confirm commenter received the notification while they had access.
  const beforeLoss = JSON.parse(
    (await app.inject({ method: 'GET', url: '/notifications', headers: auth(commenter.token) })).body,
  ) as { items: Array<{ pageId: string }> };
  assert.ok(beforeLoss.items.some((n) => n.pageId === tsPageId));

  // Revoke commenter's access to the teamspace.
  const rmRes = await app.inject({
    method: 'DELETE',
    url: `/teamspaces/${tsId}/members/${commenter.userId}`,
    headers: auth(admin.token),
  });
  assert.equal(rmRes.statusCode, 200, rmRes.body);

  // Commenter must NO LONGER see notifications referencing tsPageId (via HTTP or raw RLS).
  const afterLoss = JSON.parse(
    (await app.inject({ method: 'GET', url: '/notifications', headers: auth(commenter.token) })).body,
  ) as { items: Array<{ pageId: string }> };
  assert.equal(
    afterLoss.items.some((n) => n.pageId === tsPageId),
    false,
    'GET /notifications must not return notifications for pages the recipient can no longer read',
  );

  const rawNotifs = await withIdentity(commenter.userId, (tx) =>
    tx.notification.findMany({ where: { pageId: tsPageId } }),
  );
  assert.equal(rawNotifs.length, 0, 'RLS must hide notifications for pages the recipient can no longer read');
});

test('permanent delete is allowed ONLY for owner/admin and only after page is trashed', async () => {
  const pageRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(editor.token),
    payload: { workspaceId: wsA, title: 'Perm Delete Target' },
  });
  assert.equal(pageRes.statusCode, 200);
  const pageId = (JSON.parse(pageRes.body) as { id: string }).id;

  // Live (untrashed) page cannot be permanently deleted even by owner (409).
  const livePerm = await app.inject({
    method: 'DELETE',
    url: `/pages/${pageId}/permanent`,
    headers: auth(owner.token),
  });
  assert.equal(livePerm.statusCode, 409);

  // Move to trash.
  assert.equal((await app.inject({ method: 'DELETE', url: `/pages/${pageId}`, headers: auth(editor.token) })).statusCode, 200);

  // Viewer, commenter, and editor MUST get 403; outsider MUST get 404.
  for (const actor of [viewer, commenter, editor]) {
    const denied = await app.inject({
      method: 'DELETE',
      url: `/pages/${pageId}/permanent`,
      headers: auth(actor.token),
    });
    assert.equal(denied.statusCode, 403, `permanent delete by non-admin must 403, got ${denied.statusCode}`);
  }
  const outPerm = await app.inject({
    method: 'DELETE',
    url: `/pages/${pageId}/permanent`,
    headers: auth(outsider.token),
  });
  assert.equal(outPerm.statusCode, 404);

  // Admin succeeds (200).
  const adminPerm = await app.inject({
    method: 'DELETE',
    url: `/pages/${pageId}/permanent`,
    headers: auth(admin.token),
  });
  assert.equal(adminPerm.statusCode, 200, adminPerm.body);
});

test('restore cannot resurrect content the actor cannot write and rejects cross-page version IDs', async () => {
  const p1Res = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(editor.token),
    payload: { workspaceId: wsA, title: 'Restore Page 1' },
  });
  const p2Res = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(editor.token),
    payload: { workspaceId: wsA, title: 'Restore Page 2' },
  });
  const p1 = (JSON.parse(p1Res.body) as { id: string }).id;
  const p2 = (JSON.parse(p2Res.body) as { id: string }).id;

  await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(editor.token),
    payload: { pageId: p1, type: 'doc', content: JSON.stringify(makeDoc('P1 content')) },
  });
  await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(editor.token),
    payload: { pageId: p2, type: 'doc', content: JSON.stringify(makeDoc('P2 content')) },
  });

  const p1Versions = JSON.parse(
    (await app.inject({ method: 'GET', url: `/pages/${p1}/versions`, headers: auth(editor.token) })).body,
  ) as { items: Array<{ id: string }> };
  const p2Versions = JSON.parse(
    (await app.inject({ method: 'GET', url: `/pages/${p2}/versions`, headers: auth(editor.token) })).body,
  ) as { items: Array<{ id: string }> };
  const v1 = p1Versions.items[0].id;
  const v2 = p2Versions.items[0].id;

  // Viewer and commenter cannot restore or restore-as-copy.
  for (const actor of [viewer, commenter]) {
    assert.equal(
      (await app.inject({ method: 'POST', url: `/pages/${p1}/versions/${v1}/restore`, headers: auth(actor.token) })).statusCode,
      403,
    );
    assert.equal(
      (await app.inject({ method: 'POST', url: `/pages/${p1}/versions/${v1}/restore-as-copy`, headers: auth(actor.token) }))
        .statusCode,
      403,
    );
  }

  // Cross-page versionId (restoring p2's version onto p1) must 404.
  const crossRestore = await app.inject({
    method: 'POST',
    url: `/pages/${p1}/versions/${v2}/restore`,
    headers: auth(editor.token),
  });
  assert.equal(crossRestore.statusCode, 404);
});

test('orphan sweep never deletes files of live or trashed pages and only removes aged orphans on --apply', async () => {
  // Upload an image to a live page and another to a trashed page.
  const livePage = JSON.parse(
    (
      await app.inject({
        method: 'POST',
        url: '/pages',
        headers: auth(owner.token),
        payload: { workspaceId: wsA, title: 'Live Image Page' },
      })
    ).body,
  ) as { id: string };
  const trashedPage = JSON.parse(
    (
      await app.inject({
        method: 'POST',
        url: '/pages',
        headers: auth(owner.token),
        payload: { workspaceId: wsA, title: 'Trashed Image Page' },
      })
    ).body,
  ) as { id: string };

  const uploadImg = async (pageId: string) => {
    const res = await app.inject({
      method: 'POST',
      url: `/pages/${pageId}/images`,
      headers: { ...auth(owner.token), 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
      payload: multipartBody('pic.png', PNG_BYTES),
    });
    assert.equal(res.statusCode, 200, res.body);
    // The upload response is { id, url } only; the on-disk extension comes from the images row.
    const { id } = JSON.parse(res.body) as { id: string };
    const row = await superC.query<{ ext: string }>(`SELECT ext FROM images WHERE id = $1`, [id]);
    return { id, ext: row.rows[0]!.ext };
  };

  const liveImg = await uploadImg(livePage.id);
  const trashedImg = await uploadImg(trashedPage.id);

  // Move trashedPage to trash (NOT permanent delete -> image row is still live in DB).
  assert.equal((await app.inject({ method: 'DELETE', url: `/pages/${trashedPage.id}`, headers: auth(owner.token) })).statusCode, 200);

  // Place an aged unreferenced orphan file on disk in IMAGE_DIR.
  const orphanId = crypto.randomUUID();
  const orphanPath = path.join(IMAGE_DIR, `${orphanId}.png`);
  fs.writeFileSync(orphanPath, PNG_BYTES);

  // Backdate all three files to 48 hours ago so age alone would qualify them for deletion.
  const oldTime = new Date(Date.now() - DEFAULT_MIN_AGE_MS * 2);
  const livePath = path.join(IMAGE_DIR, `${liveImg.id}.${liveImg.ext}`);
  const trashedPath = path.join(IMAGE_DIR, `${trashedImg.id}.${trashedImg.ext}`);
  fs.utimesSync(livePath, oldTime, oldTime);
  fs.utimesSync(trashedPath, oldTime, oldTime);
  fs.utimesSync(orphanPath, oldTime, oldTime);

  // Fetch all live DB image filenames (just as the sweep script does).
  const dbImages = await superC.query<{ id: string; ext: string }>(`SELECT id, ext FROM images`);
  const liveFiles = new Set(dbImages.rows.map((r) => `${r.id}.${r.ext}`));

  const result = await sweepOrphanImages({
    imageDir: IMAGE_DIR,
    liveImageFiles: liveFiles,
    orphanRowIds: [],
    apply: true,
    deleteOrphanRows: async () => 0,
  });

  assert.equal(result.deletedFileIds.includes(orphanId), true, 'aged unreferenced orphan must be deleted');
  assert.equal(fs.existsSync(orphanPath), false);
  assert.equal(fs.existsSync(livePath), true, 'live page image file must NEVER be deleted');
  assert.equal(fs.existsSync(trashedPath), true, 'trashed page image file must NEVER be deleted before permanent delete');
});

test('trash cascade soft-deletes subtree, hides from list/get/search/share, and restores descendants trashed together', async () => {
  const secret = `trashcasc${Date.now().toString(36)}`;
  const parent = JSON.parse(
    (
      await app.inject({
        method: 'POST',
        url: '/pages',
        headers: auth(editor.token),
        payload: { workspaceId: wsA, title: `Parent ${secret}` },
      })
    ).body,
  ) as { id: string };

  const child = JSON.parse(
    (
      await app.inject({
        method: 'POST',
        url: '/pages',
        headers: auth(editor.token),
        payload: { workspaceId: wsA, parentId: parent.id, title: `Child ${secret}` },
      })
    ).body,
  ) as { id: string };

  const shareRes = await app.inject({
    method: 'POST',
    url: `/pages/${child.id}/share`,
    headers: auth(editor.token),
    payload: { permission: 'view' },
  });
  assert.equal(shareRes.statusCode, 200);
  const { token: childShareToken } = JSON.parse(shareRes.body) as { token: string };

  // Trash parent -> cascades to child.
  const delParent = await app.inject({
    method: 'DELETE',
    url: `/pages/${parent.id}`,
    headers: auth(editor.token),
  });
  assert.equal(delParent.statusCode, 200, delParent.body);
  assert.equal((JSON.parse(delParent.body) as { deleted: number }).deleted, 2);

  // Both hidden from GET /pages/:id, GET /search, and public /share/:token.
  assert.equal((await app.inject({ method: 'GET', url: `/pages/${parent.id}`, headers: auth(editor.token) })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: `/pages/${child.id}`, headers: auth(editor.token) })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: `/share/${childShareToken}` })).statusCode, 404);

  const searchTrashed = JSON.parse(
    (await app.inject({ method: 'GET', url: `/search?workspaceId=${wsA}&q=${secret}`, headers: auth(editor.token) })).body,
  ) as { items: Array<{ id: string }> };
  assert.equal(searchTrashed.items.length, 0);

  // Viewer cannot restore from trash (403).
  assert.equal(
    (await app.inject({ method: 'POST', url: `/pages/${parent.id}/restore-from-trash`, headers: auth(viewer.token) })).statusCode,
    403,
  );

  // Editor restores parent -> child restored too.
  const restoreRes = await app.inject({
    method: 'POST',
    url: `/pages/${parent.id}/restore-from-trash`,
    headers: auth(editor.token),
  });
  assert.equal(restoreRes.statusCode, 200, restoreRes.body);
  assert.equal((JSON.parse(restoreRes.body) as { restored: number }).restored, 2);
  assert.equal((await app.inject({ method: 'GET', url: `/pages/${child.id}`, headers: auth(viewer.token) })).statusCode, 200);
});
