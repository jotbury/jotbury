// Audit run-7 (jotbury.images.shared-id-deleted-by-source-page-purge): a duplicate of a page or database row used to
// reuse the source's image ids. An image is owned by exactly one page and cascades away with it, so deleting or
// purging the source destroyed the duplicate's pictures. A duplicate now owns its own copy of every image it shows
// (new row, new file, same bytes), so deleting either side leaves the other intact.

import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import { copyImagesToPages } from '../src/images/service.ts';
import { docImageIds, swapDocImages } from '../src/images/doc-images.ts';

const IMAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-dupimg-'));
process.env.IMAGE_DIR = IMAGE_DIR;

const BOUNDARY = 'jotburydupimgboundary';
function multipartBody(fileBytes: Buffer): Buffer {
  const head = Buffer.from(
    `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="pic.png"\r\nContent-Type: application/octet-stream\r\n\r\n`,
  );
  return Buffer.concat([head, fileBytes, Buffer.from(`\r\n--${BOUNDARY}--\r\n`)]);
}

type App = ReturnType<typeof buildApp>;
interface Actor {
  userId: string;
  token: string;
  workspaceId: string;
}
let app: App;
let owner: Actor;
let png: Buffer;
const auth = (a: Actor) => ({ authorization: `Bearer ${a.token}` });

before(async () => {
  png = await sharp({ create: { width: 4, height: 4, channels: 3, background: { r: 1, g: 2, b: 3 } } })
    .png()
    .toBuffer();
  app = buildApp();
  await app.ready();
  owner = await register('Owner');
});

after(async () => {
  await app?.close();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
  fs.rmSync(IMAGE_DIR, { recursive: true, force: true });
});

async function register(name: string): Promise<Actor> {
  const email = `dupimg${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}@example.com`;
  const reg = await app.inject({ method: 'POST', url: '/auth/register', payload: { email, password: 'password123', name } });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const ws = await app.inject({ method: 'GET', url: '/workspaces', headers: { authorization: `Bearer ${body.accessToken}` } });
  return { userId: body.user.id, token: body.accessToken, workspaceId: (JSON.parse(ws.body) as { id: string }[])[0].id };
}

async function json<T>(res: { statusCode: number; body: string }, want = 200): Promise<T> {
  assert.equal(res.statusCode, want, res.body);
  return JSON.parse(res.body) as T;
}

const newPage = async (a: Actor, title: string, parentId?: string) =>
  (await json<{ id: string }>(await app.inject({ method: 'POST', url: '/pages', headers: auth(a), payload: { workspaceId: a.workspaceId, title, ...(parentId ? { parentId } : {}) } }))).id;

async function upload(a: Actor, pageId: string): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/images`,
    headers: { ...auth(a), 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
    payload: multipartBody(png),
  });
  return (await json<{ id: string }>(res)).id;
}

const imageDoc = (...ids: string[]) =>
  JSON.stringify({ type: 'doc', content: ids.map((imageId) => ({ type: 'image', attrs: { imageId, alt: 'pic' } })) });

async function setDoc(a: Actor, pageId: string, ...ids: string[]) {
  await json(await app.inject({ method: 'POST', url: '/blocks', headers: auth(a), payload: { pageId, type: 'doc', content: imageDoc(...ids) } }));
}

async function docIds(a: Actor, pageId: string): Promise<string[]> {
  const blocks = await json<{ type: string; content: string | null }[]>(
    await app.inject({ method: 'GET', url: `/pages/${pageId}/blocks`, headers: auth(a) }),
  );
  return blocks.filter((b) => b.type === 'doc' && b.content).flatMap((b) => docImageIds(JSON.parse(b.content!)));
}

const getImage = (a: Actor, id: string) => app.inject({ method: 'GET', url: `/images/${id}`, headers: auth(a) });
const filesNow = () => fs.readdirSync(IMAGE_DIR).sort();
const imageRow = (id: string) => withIdentity(owner.userId, (tx) => tx.image.findUnique({ where: { id } }));

async function duplicatePage(a: Actor, id: string) {
  return json<{ page: { id: string } }>(await app.inject({ method: 'POST', url: `/pages/${id}/duplicate`, headers: auth(a) }));
}

async function trashAndPurge(a: Actor, pageId: string) {
  await json(await app.inject({ method: 'DELETE', url: `/pages/${pageId}`, headers: auth(a) }));
  await json(await app.inject({ method: 'DELETE', url: `/pages/${pageId}/permanent`, headers: auth(a) }));
}

test('page duplicate: the copy owns its own images, so permanently deleting the source leaves them intact', async () => {
  const src = await newPage(owner, 'Dup src');
  const child = await newPage(owner, 'Dup child', src);
  const a = await upload(owner, src);
  const b = await upload(owner, child);
  await setDoc(owner, src, a, a); // the same image twice on one page
  await setDoc(owner, child, b, a); // and an image owned by ANOTHER page of the tree

  const stored = fs.readFileSync(path.join(IMAGE_DIR, `${a}.png`)); // the stored (re-encoded) bytes of the source image
  const copy = (await duplicatePage(owner, src)).page.id;
  const copyChild = (
    await json<{ id: string }[]>(await app.inject({ method: 'GET', url: `/pages?workspaceId=${owner.workspaceId}&parentId=${copy}`, headers: auth(owner) }))
  )[0].id;

  const copyIds = await docIds(owner, copy);
  assert.equal(copyIds.length, 2);
  assert.equal(copyIds[0], copyIds[1], 'the same image twice on a page is copied once for that page');
  assert.ok(!copyIds.includes(a), 'the copy does not point at the source image');
  const [copyChildB, copyChildA] = await docIds(owner, copyChild);
  assert.ok(copyChildB && copyChildA && ![a, b].includes(copyChildB) && ![a, b].includes(copyChildA));
  assert.notEqual(copyChildA, copyIds[0], 'each copied page owns its own copy, even of the same source image');
  for (const [id, page] of [[copyIds[0], copy], [copyChildB, copyChild], [copyChildA, copyChild]] as const) {
    const row = await imageRow(id);
    assert.equal(row?.pageId, page, 'one owner per image');
    assert.ok(fs.existsSync(path.join(IMAGE_DIR, `${id}.png`)));
    assert.ok(fs.readFileSync(path.join(IMAGE_DIR, `${id}.png`)).equals(stored), 'same bytes as the source image');
  }

  await trashAndPurge(owner, src); // the hard delete: rows cascade, files are unlinked
  assert.equal((await getImage(owner, a)).statusCode, 404, 'the source image is gone');
  for (const id of [copyIds[0], copyChildB, copyChildA]) {
    const res = await getImage(owner, id);
    assert.equal(res.statusCode, 200, 'the duplicate keeps its image');
    assert.ok(res.rawPayload.equals(stored));
  }
});

test('row duplicate: body images and an image cover are copied; a gradient cover is kept; the source can be purged', async () => {
  const db = await json<{ id: string }>(
    await app.inject({ method: 'POST', url: `/workspaces/${owner.workspaceId}/databases`, headers: auth(owner), payload: { name: 'Dup images db' } }),
  );
  const row = await json<{ id: string }>(
    await app.inject({ method: 'POST', url: `/databases/${db.id}/rows`, headers: auth(owner), payload: { title: 'Row' } }),
  );
  const body = await upload(owner, row.id);
  const cover = await upload(owner, row.id);
  await setDoc(owner, row.id, body);
  await json(await app.inject({ method: 'PATCH', url: `/pages/${row.id}`, headers: auth(owner), payload: { cover: `image:${cover}` } }));

  const dup = await json<{ id: string; cover?: string | null }>(
    await app.inject({ method: 'POST', url: `/rows/${row.id}/duplicate`, headers: auth(owner) }),
  );
  const [copiedBody] = await docIds(owner, dup.id);
  assert.ok(copiedBody && copiedBody !== body);
  const copiedPage = await withIdentity(owner.userId, (tx) => tx.page.findUnique({ where: { id: dup.id } }));
  assert.ok(copiedPage?.cover?.startsWith('image:'));
  const copiedCover = copiedPage!.cover!.slice('image:'.length);
  assert.ok(copiedCover !== cover);
  for (const id of [copiedBody, copiedCover]) assert.equal((await imageRow(id))?.pageId, dup.id);

  // The only remaining hard-delete path for a row is the trash's permanent delete.
  await trashAndPurge(owner, row.id);
  assert.equal((await getImage(owner, body)).statusCode, 404);
  assert.equal((await getImage(owner, cover)).statusCode, 404);
  assert.equal((await getImage(owner, copiedBody)).statusCode, 200);
  assert.equal((await getImage(owner, copiedCover)).statusCode, 200);

  // A gradient cover is a plain value and is carried over unchanged.
  const row2 = await json<{ id: string }>(
    await app.inject({ method: 'POST', url: `/databases/${db.id}/rows`, headers: auth(owner), payload: { title: 'Row2' } }),
  );
  const gradient = 'gradient-3';
  const patched = await app.inject({ method: 'PATCH', url: `/pages/${row2.id}`, headers: auth(owner), payload: { cover: gradient } });
  const coverValue = patched.statusCode === 200 ? (JSON.parse(patched.body) as { cover: string }).cover : null;
  assert.ok(coverValue, `a gradient cover can be set: ${patched.body}`);
  const dup2 = await json<{ id: string }>(await app.inject({ method: 'POST', url: `/rows/${row2.id}/duplicate`, headers: auth(owner) }));
  const dup2Page = await withIdentity(owner.userId, (tx) => tx.page.findUnique({ where: { id: dup2.id } }));
  assert.equal(dup2Page?.cover, coverValue);

  // An image cover whose file is gone leaves the copy without a cover (nothing to copy).
  const row3 = await json<{ id: string }>(
    await app.inject({ method: 'POST', url: `/databases/${db.id}/rows`, headers: auth(owner), payload: { title: 'Row3' } }),
  );
  const lost = await upload(owner, row3.id);
  await json(await app.inject({ method: 'PATCH', url: `/pages/${row3.id}`, headers: auth(owner), payload: { cover: `image:${lost}` } }));
  fs.unlinkSync(path.join(IMAGE_DIR, `${lost}.png`));
  const dup3 = await json<{ id: string }>(await app.inject({ method: 'POST', url: `/rows/${row3.id}/duplicate`, headers: auth(owner) }));
  const dup3Page = await withIdentity(owner.userId, (tx) => tx.page.findUnique({ where: { id: dup3.id } }));
  assert.equal(dup3Page?.cover, null);
});

test('an image whose file is gone, or that is not in this workspace, is dropped from the copy', async () => {
  const other = await register('Other');
  const foreignPage = await newPage(other, 'Foreign');
  const foreign = await upload(other, foreignPage);
  const src = await newPage(owner, 'Dup drop');
  const lost = await upload(owner, src);
  const kept = await upload(owner, src);
  await setDoc(owner, src, lost, foreign, kept);
  fs.unlinkSync(path.join(IMAGE_DIR, `${lost}.png`));
  const copy = (await duplicatePage(owner, src)).page.id;
  const ids = await docIds(owner, copy);
  assert.equal(ids.length, 1, 'only the image that exists here, with its file, is copied');
  assert.ok(!ids.includes(kept));
  assert.equal((await imageRow(ids[0]))?.pageId, copy);
});

test('a duplicate that would pass the workspace image quota is refused (507) and leaves no copy behind', async () => {
  const q = await register('Quota');
  const src = await newPage(q, 'Quota src');
  await setDoc(q, src, await upload(q, src));
  const db = await json<{ id: string }>(
    await app.inject({ method: 'POST', url: `/workspaces/${q.workspaceId}/databases`, headers: auth(q), payload: { name: 'Quota db' } }),
  );
  const row = await json<{ id: string }>(
    await app.inject({ method: 'POST', url: `/databases/${db.id}/rows`, headers: auth(q), payload: { title: 'R' } }),
  );
  await setDoc(q, row.id, await upload(q, row.id));
  const before = filesNow();
  const prev = process.env.IMAGE_QUOTA_BYTES;
  process.env.IMAGE_QUOTA_BYTES = String(2 * png.length); // exactly the two source images: no room for a copy
  try {
    const page = await app.inject({ method: 'POST', url: `/pages/${src}/duplicate`, headers: auth(q) });
    assert.equal(page.statusCode, 507, page.body);
    const dupRow = await app.inject({ method: 'POST', url: `/rows/${row.id}/duplicate`, headers: auth(q) });
    assert.equal(dupRow.statusCode, 507, dupRow.body);
  } finally {
    if (prev === undefined) delete process.env.IMAGE_QUOTA_BYTES;
    else process.env.IMAGE_QUOTA_BYTES = prev;
  }
  assert.deepEqual(filesNow(), before, 'a refused duplicate writes no file');
});

test('copy failures: a full disk answers 507, any other write error 500, and files already copied are removed', async () => {
  const src = await newPage(owner, 'Dup fail');
  const a = await upload(owner, src);
  const b = await upload(owner, src);
  await setDoc(owner, src, a, b);
  const before = filesNow();
  const real = fs.promises.copyFile.bind(fs.promises);

  for (const [code, status] of [['ENOSPC', 507], ['EIO', 500]] as const) {
    let calls = 0;
    const m = mock.method(fs.promises, 'copyFile', async (...args: Parameters<typeof fs.promises.copyFile>) => {
      calls++;
      if (calls === 1) return real(...args); // the first copy succeeds ...
      const err = new Error('disk') as NodeJS.ErrnoException; // ... the second fails
      err.code = code;
      throw err;
    });
    try {
      const res = await app.inject({ method: 'POST', url: `/pages/${src}/duplicate`, headers: auth(owner) });
      assert.equal(res.statusCode, status, res.body);
    } finally {
      m.mock.restore();
    }
    assert.deepEqual(filesNow(), before, `no copied file is left behind after ${code}`);
  }
});

test('row duplicate: a full disk while copying answers 507 and leaves no file', async () => {
  const db = await json<{ id: string }>(
    await app.inject({ method: 'POST', url: `/workspaces/${owner.workspaceId}/databases`, headers: auth(owner), payload: { name: 'Full disk db' } }),
  );
  const row = await json<{ id: string }>(
    await app.inject({ method: 'POST', url: `/databases/${db.id}/rows`, headers: auth(owner), payload: { title: 'R' } }),
  );
  await setDoc(owner, row.id, await upload(owner, row.id));
  const before = filesNow();
  const m = mock.method(fs.promises, 'copyFile', async () => {
    throw Object.assign(new Error('disk'), { code: 'ENOSPC' });
  });
  try {
    const res = await app.inject({ method: 'POST', url: `/rows/${row.id}/duplicate`, headers: auth(owner) });
    assert.equal(res.statusCode, 507, res.body);
  } finally {
    m.mock.restore();
  }
  assert.deepEqual(filesNow(), before);
});

test('helpers: copyImagesToPages with nothing to copy, and swapDocImages / docImageIds on odd nodes', async () => {
  assert.equal((await withIdentity(owner.userId, (tx) => copyImagesToPages(tx, owner.workspaceId, owner.userId, [], []))).size, 0);
  const unknown = await withIdentity(owner.userId, (tx) =>
    copyImagesToPages(tx, owner.workspaceId, owner.userId, [{ imageId: '00000000-0000-4000-8000-000000000000', pageId: 'p' }], []),
  );
  assert.equal(unknown.size, 0, 'an image id that is not a readable row of the workspace is not copied');
  assert.deepEqual(docImageIds(null), []);
  assert.deepEqual(docImageIds('text'), []);
  assert.deepEqual(docImageIds({ type: 'image', attrs: {} }), [], 'an image node without an id');
  assert.equal(swapDocImages(null, new Map(), 'p'), null);
  assert.deepEqual(swapDocImages({ type: 'image', attrs: {} }, new Map(), 'p'), null);
  assert.deepEqual(swapDocImages({ type: 'paragraph', content: [{ type: 'text' }] }, new Map(), 'p'), { type: 'paragraph', content: [{ type: 'text' }] });
  assert.deepEqual(swapDocImages({ type: 'paragraph' }, new Map(), 'p'), { type: 'paragraph' });
});
