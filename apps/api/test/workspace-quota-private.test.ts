// The storage limits are per WORKSPACE, but until 2026-12-22 the server added up only the images and files the person
// uploading could read (row-level security hides those on a colleague's private page). So a workspace could go over its
// limit by whatever its members kept on private pages. The total now comes from public.workspace_storage_used(), which
// counts everything, answers only a member of that workspace, and returns two numbers and nothing else.

import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import sharp from 'sharp';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import { ForbiddenError } from '../src/permissions.ts';
import { workspaceStorageUsed } from '../src/storage-used.ts';
import { ensureRls } from './helpers/rls.ts';
import { withoutFunction } from './helpers/without-function.ts';
import { addMember, auth, createPage, registerActor, sqlAs, SUPER_CFG, type Actor, type App } from './guests-helpers.ts';

const ENV = ['IMAGE_DIR', 'FILE_DIR', 'IMAGE_QUOTA_BYTES', 'WORKSPACE_STORAGE_QUOTA_BYTES'] as const;
const savedEnv = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-quota-'));
const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');

let app: App;
let superC: pg.Client;
let png: Buffer;
let owner: Actor;
let editor: Actor;
/** A page only the editor can read. */
let hiddenPage: string;
let ownersPage: string;

before(async () => {
  process.env.IMAGE_DIR = path.join(dir, 'images');
  process.env.FILE_DIR = path.join(dir, 'files');
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  await ensureRls(superC);
  png = await sharp({ create: { width: 4, height: 4, channels: 3, background: { r: 1, g: 2, b: 3 } } }).png().toBuffer();
  app = buildApp();
  await app.ready();
});

after(async () => {
  for (const k of ENV) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  await app?.close();
  await superC?.end();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
  fs.rmSync(dir, { recursive: true, force: true });
});

function upload(actor: Actor, pageId: string, what: 'images' | 'files', bytes: Buffer) {
  const boundary = 'jotburyquotaboundary';
  const name = what === 'images' ? 'a.png' : 'a.pdf';
  return app.inject({
    method: 'POST',
    url: `/pages/${pageId}/${what}`,
    headers: { ...auth(actor.token), 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload: Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
      bytes,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]),
  });
}

/** A fresh workspace of two, with one image and one file of the editor's on a page the owner cannot open. */
async function twoMembers(): Promise<{ imageBytes: number; fileBytes: number }> {
  delete process.env.IMAGE_QUOTA_BYTES;
  delete process.env.WORKSPACE_STORAGE_QUOTA_BYTES;
  owner = await registerActor(app, 'quota-owner');
  editor = await registerActor(app, 'quota-editor');
  await addMember(app, owner, editor, 'editor');
  hiddenPage = await createPage(app, { ...editor, workspaceId: owner.workspaceId }, 'Secret plans', { visibility: 'private' });
  ownersPage = await createPage(app, owner, 'Shared');
  for (const [what, bytes] of [['images', png], ['files', PDF]] as const) {
    const res = await upload(editor, hiddenPage, what, bytes);
    assert.equal(res.statusCode, 200, res.body);
  }
  const hidden = await app.inject({ method: 'GET', url: `/pages/${hiddenPage}`, headers: auth(owner.token) });
  assert.equal(hidden.statusCode, 404, 'the owner cannot open the page');
  const sizes = await superC.query(
    `SELECT (SELECT sum(size_bytes) FROM images WHERE workspace_id = $1)::int AS i, (SELECT sum(size_bytes) FROM files WHERE workspace_id = $1)::int AS f`,
    [owner.workspaceId],
  );
  return { imageBytes: sizes.rows[0].i, fileBytes: sizes.rows[0].f };
}

test('image upload: images on a page the uploader cannot read count towards the workspace limit', async () => {
  const { imageBytes } = await twoMembers();
  process.env.IMAGE_QUOTA_BYTES = String(2 * imageBytes - 1);
  const refused = await upload(owner, ownersPage, 'images', png);
  assert.equal(refused.statusCode, 507, refused.body);
  assert.ok(!refused.body.includes(hiddenPage) && !refused.body.includes('Secret') && !/\d{2,}/.test(refused.body), refused.body);
  process.env.IMAGE_QUOTA_BYTES = String(2 * imageBytes);
  const allowed = await upload(owner, ownersPage, 'images', png);
  assert.equal(allowed.statusCode, 200, 'exactly at the limit is allowed');
});

test('duplicating a page: its image copies count on top of images the caller cannot read', async () => {
  const { imageBytes } = await twoMembers();
  const image = JSON.parse((await upload(owner, ownersPage, 'images', png)).body) as { id: string };
  const doc = JSON.stringify({ type: 'doc', content: [{ type: 'image', attrs: { imageId: image.id } }] });
  const saved = await app.inject({ method: 'POST', url: '/blocks', headers: auth(owner.token), payload: { pageId: ownersPage, type: 'doc', content: doc } });
  assert.equal(saved.statusCode, 200, saved.body);
  const duplicate = () => app.inject({ method: 'POST', url: `/pages/${ownersPage}/duplicate`, headers: auth(owner.token) });
  process.env.IMAGE_QUOTA_BYTES = String(3 * imageBytes - 1);
  const refused = await duplicate();
  assert.equal(refused.statusCode, 507, refused.body);
  process.env.IMAGE_QUOTA_BYTES = String(3 * imageBytes);
  const allowed = await duplicate();
  assert.equal(allowed.statusCode, 200, allowed.body);
});

test('image upload and duplicate: images are also held to the limit for images and files together', async () => {
  const { imageBytes, fileBytes } = await twoMembers();
  const both = (images: number, files = 1) => String(images * imageBytes + files * fileBytes);

  const storedImages = fs.readdirSync(process.env.IMAGE_DIR!).length;
  process.env.WORKSPACE_STORAGE_QUOTA_BYTES = String(Number(both(2)) - 1);
  const refused = await upload(owner, ownersPage, 'images', png);
  assert.equal(refused.statusCode, 507, refused.body);
  assert.ok(!/\d{2,}/.test(refused.body), refused.body);
  assert.equal(fs.readdirSync(process.env.IMAGE_DIR!).length, storedImages, 'nothing was written');
  process.env.WORKSPACE_STORAGE_QUOTA_BYTES = both(2);
  const image = await upload(owner, ownersPage, 'images', png);
  assert.equal(image.statusCode, 200, 'exactly at the limit is allowed');

  const doc = JSON.stringify({ type: 'doc', content: [{ type: 'image', attrs: { imageId: JSON.parse(image.body).id } }] });
  const saved = await app.inject({ method: 'POST', url: '/blocks', headers: auth(owner.token), payload: { pageId: ownersPage, type: 'doc', content: doc } });
  assert.equal(saved.statusCode, 200, saved.body);
  const duplicate = () => app.inject({ method: 'POST', url: `/pages/${ownersPage}/duplicate`, headers: auth(owner.token) });
  process.env.WORKSPACE_STORAGE_QUOTA_BYTES = String(Number(both(3)) - 1);
  const noCopy = await duplicate();
  assert.equal(noCopy.statusCode, 507, noCopy.body);
  process.env.WORKSPACE_STORAGE_QUOTA_BYTES = both(3);
  const copied = await duplicate();
  assert.equal(copied.statusCode, 200, copied.body);
});

test('file upload: images and files on a page the uploader cannot read count towards the workspace limit', async () => {
  const { imageBytes, fileBytes } = await twoMembers();
  process.env.WORKSPACE_STORAGE_QUOTA_BYTES = String(imageBytes + 2 * fileBytes - 1);
  const refused = await upload(owner, ownersPage, 'files', PDF);
  assert.equal(refused.statusCode, 507, refused.body);
  assert.ok(!refused.body.includes(hiddenPage) && !refused.body.includes('Secret') && !/\d{2,}/.test(refused.body), refused.body);
  process.env.WORKSPACE_STORAGE_QUOTA_BYTES = String(imageBytes + 2 * fileBytes);
  const allowed = await upload(owner, ownersPage, 'files', PDF);
  assert.equal(allowed.statusCode, 200, 'exactly at the limit is allowed');
});

test('workspace_storage_used: two totals for a member of any role, nothing for anybody else', async () => {
  const { imageBytes, fileBytes } = await twoMembers();
  const viewer = await registerActor(app, 'quota-viewer');
  await addMember(app, owner, viewer, 'viewer');
  const outsider = await registerActor(app, 'quota-outsider');
  const call = (userId: string, workspaceId: string) =>
    sqlAs<Record<string, unknown>>(userId, 'SELECT * FROM public.workspace_storage_used($1)', workspaceId);

  for (const member of [owner, editor, viewer]) {
    assert.deepEqual(await call(member.userId, owner.workspaceId!), [{ image_bytes: BigInt(imageBytes), file_bytes: BigInt(fileBytes) }]);
  }
  assert.deepEqual(await call(outsider.userId, outsider.workspaceId!), [{ image_bytes: 0n, file_bytes: 0n }], 'an empty workspace of their own');
  assert.deepEqual(await call(outsider.userId, owner.workspaceId!), [], 'not a member');
  assert.deepEqual(await call(owner.userId, outsider.workspaceId!), [], 'not a member, the other way round');
  assert.deepEqual(await call(owner.userId, randomUUID()), [], 'no such workspace');
  assert.deepEqual(await appUserPrisma.$queryRaw`SELECT * FROM public.workspace_storage_used(${owner.workspaceId})`, [], 'nobody signed in');

  const may = await superC.query(
    `SELECT r AS role, has_function_privilege(r, 'public.workspace_storage_used(text)', 'EXECUTE') AS ok
       FROM unnest(ARRAY['notion_test_user', 'notion_auth_user', 'notion_worker_user', 'public']) AS r`,
  );
  assert.deepEqual(Object.fromEntries(may.rows.map((r) => [r.role, r.ok])), {
    notion_test_user: true,
    notion_auth_user: false,
    notion_worker_user: false,
    public: false,
  });
  await assert.rejects(withIdentity(outsider.userId, (tx) => workspaceStorageUsed(tx, owner.workspaceId!)), ForbiddenError);
});

test('before rls.sql is applied: uploads work and are held to what the uploader can see, as they were, and it is logged', async () => {
  const { imageBytes, fileBytes } = await twoMembers();
  const warnings: Array<Record<string, unknown>> = [];
  const warn = mock.method(console, 'warn', (line: string) => warnings.push(JSON.parse(line)));
  await withoutFunction('workspace_storage_used', 'missing', async () => {
    process.env.IMAGE_QUOTA_BYTES = String(imageBytes);
    assert.equal((await upload(owner, ownersPage, 'images', png)).statusCode, 200, 'the hidden image is not seen');
    assert.equal((await upload(owner, ownersPage, 'images', png)).statusCode, 507, 'the visible one is');
    process.env.WORKSPACE_STORAGE_QUOTA_BYTES = String(imageBytes + fileBytes);
    assert.equal((await upload(owner, ownersPage, 'files', PDF)).statusCode, 200);
    assert.equal((await upload(owner, ownersPage, 'files', PDF)).statusCode, 507);
  }).finally(() => warn.mock.restore());
  assert.deepEqual(new Set(warnings.map((w) => w.msg)), new Set(['workspace_storage_used is missing: apply prisma/rls.sql']));
});
