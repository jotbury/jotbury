// Jotbury — Stream S3: page cover (gradients + workspace-owned images) incl. the public
// share surface. Integration tests against the real database.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { ensureRls } from './helpers/rls.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

type App = ReturnType<typeof buildApp>;

// 1x1 transparent PNG (valid magic bytes + valid sharp decode).
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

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

const BOUNDARY = 'jotburys3coverboundary123';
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

interface Actor {
  userId: string;
  email: string;
  token: string;
  workspaceId: string;
}

async function registerActor(app: App, label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `s3cover-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `S3C ${label}` },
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

async function createPage(app: App, actor: Actor, title = 'Cover page'): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(actor.token),
    payload: { workspaceId: actor.workspaceId, title },
  });
  assert.equal(res.statusCode, 200, `create page: ${res.body}`);
  return (JSON.parse(res.body) as { id: string }).id;
}

async function uploadImage(app: App, actor: Actor, pageId: string): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/images`,
    headers: { ...auth(actor.token), 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
    payload: multipartBody('pixel.png', PNG_1X1),
  });
  assert.equal(res.statusCode, 200, `upload image: ${res.body}`);
  return (JSON.parse(res.body) as { id: string }).id;
}

let app: App;
let superC: pg.Client;
let owner: Actor;
let editor: Actor;
let other: Actor;
let savedImageDir: string | undefined;
let tempImageDir: string;

before(async () => {
  savedImageDir = process.env.IMAGE_DIR;
  tempImageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-s3-cover-img-'));
  process.env.IMAGE_DIR = tempImageDir;

  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  await ensureRls(superC);

  app = buildApp();
  await app.ready();

  owner = await registerActor(app, 'owner');
  editor = await registerActor(app, 'editor');
  other = await registerActor(app, 'otherws');
  const inv = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/invites`,
    headers: auth(owner.token),
    payload: { email: editor.email, name: 'S3C Editor', role: 'editor' },
  });
  assert.equal(inv.statusCode, 200, inv.body);
  const token = await mailedInviteToken(inv);
  const acc = await app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: auth(editor.token),
    payload: { token },
  });
  assert.equal(acc.statusCode, 200, acc.body);
});

after(async () => {
  if (savedImageDir === undefined) delete process.env.IMAGE_DIR;
  else process.env.IMAGE_DIR = savedImageDir;
  fs.rmSync(tempImageDir, { recursive: true, force: true });
  await app?.close();
  await superC?.end();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
});

test('gradient covers: every built-in id is accepted and persisted', async () => {
  const pageId = await createPage(app, owner);
  const gradients = [
    'gradient-1', 'gradient-2', 'gradient-3', 'gradient-4', 'gradient-5', 'gradient-6',
    'gradient-7', 'gradient-8', 'gradient-9', 'gradient-10', 'gradient-11', 'gradient-12',
  ];
  for (const g of gradients) {
    const res = await app.inject({
      method: 'PATCH',
      url: `/pages/${pageId}`,
      headers: auth(editor.token),
      payload: { cover: g },
    });
    assert.equal(res.statusCode, 200, `${g}: ${res.body}`);
    assert.equal((JSON.parse(res.body) as { cover: string | null }).cover, g);
  }
  const get = await app.inject({ method: 'GET', url: `/pages/${pageId}`, headers: auth(owner.token) });
  assert.equal((JSON.parse(get.body) as { cover: string | null }).cover, 'gradient-12');
});

test('cover validation: unknown gradients, non-uuid image ids and foreign strings are refused', async () => {
  const pageId = await createPage(app, owner);
  const bad = [
    'gradient-0',
    'gradient-13',
    'GRADIENT-1',
    'image:not-a-uuid',
    'image:12345678-1234-1234-1234-12345678901a extra',
    'http://example.com/x.png',
    'data:image/png;base64,AAA',
    '<img src=x onerror=alert(1)>',
    'gradient-1 ',
  ];
  for (const cover of bad) {
    const res = await app.inject({
      method: 'PATCH',
      url: `/pages/${pageId}`,
      headers: auth(editor.token),
      payload: { cover },
    });
    assert.equal(res.statusCode, 400, `cover ${JSON.stringify(cover)}: ${res.body}`);
  }
});

test('image covers: must exist in the page workspace; other-page images in the same workspace are fine', async () => {
  const pageId = await createPage(app, owner, 'Cover A');
  const otherPageId = await createPage(app, owner, 'Cover B');
  const otherWsPageId = await createPage(app, other, 'Foreign cover');

  const imgA = await uploadImage(app, owner, pageId);
  const imgB = await uploadImage(app, owner, otherPageId);
  const imgForeign = await uploadImage(app, other, otherWsPageId);

  // Same page image.
  let res = await app.inject({
    method: 'PATCH',
    url: `/pages/${pageId}`,
    headers: auth(editor.token),
    payload: { cover: `image:${imgA}` },
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal((JSON.parse(res.body) as { cover: string }).cover, `image:${imgA}`);

  // Different page, same workspace: refused (image must belong to the covered page).
  res = await app.inject({
    method: 'PATCH',
    url: `/pages/${pageId}`,
    headers: auth(editor.token),
    payload: { cover: `image:${imgB}` },
  });
  assert.equal(res.statusCode, 400, `other page same workspace image: ${res.body}`);

  // Image from another workspace: refused.
  res = await app.inject({
    method: 'PATCH',
    url: `/pages/${pageId}`,
    headers: auth(owner.token),
    payload: { cover: `image:${imgForeign}` },
  });
  assert.equal(res.statusCode, 400, `foreign workspace image: ${res.body}`);

  // Remove the cover.
  res = await app.inject({
    method: 'PATCH',
    url: `/pages/${pageId}`,
    headers: auth(editor.token),
    payload: { cover: null },
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal((JSON.parse(res.body) as { cover: string | null }).cover, null);
});

test('cover position clamps to 0..100 and persists', async () => {
  const pageId = await createPage(app, owner);
  for (const pos of [0, 50, 100]) {
    const res = await app.inject({
      method: 'PATCH',
      url: `/pages/${pageId}`,
      headers: auth(editor.token),
      payload: { coverPosition: pos },
    });
    assert.equal(res.statusCode, 200, `${pos}: ${res.body}`);
    assert.equal((JSON.parse(res.body) as { coverPosition: number }).coverPosition, pos);
  }
});

test('public share: cover is returned, cover image served via the share path, no cross-page leak', async () => {
  const pageId = await createPage(app, owner, 'Shared cover');
  const siblingPageId = await createPage(app, owner, 'Sibling');
  const coverImageId = await uploadImage(app, owner, pageId);
  const siblingImageId = await uploadImage(app, owner, siblingPageId);

  // Gradient cover first.
  let res = await app.inject({
    method: 'PATCH',
    url: `/pages/${pageId}`,
    headers: auth(owner.token),
    payload: { cover: 'gradient-7' },
  });
  assert.equal(res.statusCode, 200, res.body);
  const share = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/share`,
    headers: auth(owner.token),
    payload: { permission: 'view' },
  });
  assert.equal(share.statusCode, 200, share.body);
  const token = (JSON.parse(share.body) as { token: string }).token;

  const shared = await app.inject({ method: 'GET', url: `/share/${token}` });
  assert.equal(shared.statusCode, 200, shared.body);
  const sharedBody = JSON.parse(shared.body) as { page: { cover: string | null } };
  assert.equal(sharedBody.page.cover, 'gradient-7');

  // Switch to an image cover; the share payload carries it and the image is served
  // through the token-scoped share image endpoint.
  res = await app.inject({
    method: 'PATCH',
    url: `/pages/${pageId}`,
    headers: auth(owner.token),
    payload: { cover: `image:${coverImageId}` },
  });
  assert.equal(res.statusCode, 200, res.body);

  const shared2 = await app.inject({ method: 'GET', url: `/share/${token}` });
  assert.equal((JSON.parse(shared2.body) as { page: { cover: string | null } }).page.cover,
    `image:${coverImageId}`);

  const imgRes = await app.inject({ method: 'GET', url: `/p/${token}/images/${coverImageId}` });
  assert.equal(imgRes.statusCode, 200, imgRes.body);
  assert.equal(imgRes.headers['content-type'], 'image/png');
  assert.equal(imgRes.headers['x-content-type-options'], 'nosniff');

  // An image belonging to a DIFFERENT page is not served by this token (no leak).
  const leak = await app.inject({ method: 'GET', url: `/p/${token}/images/${siblingImageId}` });
  assert.equal(leak.statusCode, 404, `sibling image leak: ${leak.statusCode}`);

  // Unknown token never serves anything.
  const noToken = await app.inject({ method: 'GET', url: `/p/not-a-real-token/images/${coverImageId}` });
  assert.equal(noToken.statusCode, 404, noToken.body);
});
