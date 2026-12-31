// Jotbury — page images (v1): the five required behaviours.
//
// Precondition (like the rest of the suite): the DB is migrated and
// prisma/rls.sql has been applied (grants + RLS + the share functions).
// The image store is a per-run temp dir (IMAGE_DIR), so the suite never
// touches the repo's data/ and "no temp file left behind" is checkable.

import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma } from '../src/db.ts';
import { MAX_IMAGE_DIMENSION, imagePath } from '../src/images/service.ts';
import { withIdentity } from '../src/middleware/auth.ts';

const IMAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-images-'));
process.env.IMAGE_DIR = IMAGE_DIR;

// A corrupt buffer with a valid PNG magic-byte header (used for the 415 decode-failure test).
const FAKE_PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('fake-png-payload'),
]);
// Real tiny PNG generated in before() so sharp decodes it cleanly.
let PNG_BYTES: Buffer;
let PROCESSED_PNG_BYTES: Buffer;
// HTML/SVG bytes — must be rejected even with a .png extension (test 2).
const SVG_BYTES = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
);

const BOUNDARY = 'jotburytestboundary42';

function multipartBody(filename: string, fileBytes: Buffer): Buffer {
  const head = Buffer.from(
    `--${BOUNDARY}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: application/octet-stream\r\n\r\n`,
  );
  const tail = Buffer.from(`\r\n--${BOUNDARY}--\r\n`);
  return Buffer.concat([head, fileBytes, tail]);
}

interface Actor {
  userId: string;
  email: string;
  token: string;
  workspaceId: string;
  pageId: string;
}

async function makeActor(app: ReturnType<typeof buildApp>, name: string): Promise<Actor> {
  const email = `img${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name },
  });
  assert.equal(reg.statusCode, 200, `register ${name}: ${reg.body}`);
  const regBody = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const token = regBody.accessToken;
  const auth = { authorization: `Bearer ${token}` };
  const ws = await app.inject({ method: 'GET', url: '/workspaces', headers: auth });
  assert.equal(ws.statusCode, 200);
  const workspaces = JSON.parse(ws.body) as { id: string }[];
  assert.ok(workspaces.length >= 1, 'bootstrap workspace exists');
  const page = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth,
    payload: { workspaceId: workspaces[0].id, title: `${name} page` },
  });
  assert.equal(page.statusCode, 200, `create page ${name}: ${page.body}`);
  return {
    userId: regBody.user.id,
    email,
    token,
    workspaceId: workspaces[0].id,
    pageId: (JSON.parse(page.body) as { id: string }).id,
  };
}

function upload(
  app: ReturnType<typeof buildApp>,
  actor: Actor,
  filename: string,
  fileBytes: Buffer,
) {
  return app.inject({
    method: 'POST',
    url: `/api/pages/${actor.pageId}/images`,
    headers: {
      authorization: `Bearer ${actor.token}`,
      'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
    },
    payload: multipartBody(filename, fileBytes),
  });
}

function filesInImageDir(): string[] {
  return fs.readdirSync(IMAGE_DIR);
}

let app: ReturnType<typeof buildApp>;
let alice: Actor;
let bob: Actor;

before(async () => {
  PNG_BYTES = await sharp({
    create: { width: 4, height: 4, channels: 3, background: { r: 10, g: 20, b: 30 } },
  })
    .png({ compressionLevel: 9 })
    .toBuffer();
  PROCESSED_PNG_BYTES = await sharp(PNG_BYTES).rotate().png({ compressionLevel: 9 }).toBuffer();

  app = buildApp();
  alice = await makeActor(app, 'Image Alice');
  bob = await makeActor(app, 'Image Bob');
});

after(async () => {
  await app?.close();
  await appAuthPrisma.$disconnect();
});

test('1. wrong tenant: GET /api/images/:id -> 404 and upload to a foreign page -> 404', async () => {
  const up = await upload(app, alice, 'a.png', PNG_BYTES);
  assert.equal(up.statusCode, 200, `alice upload: ${up.body}`);
  const imageId = (JSON.parse(up.body) as { id: string }).id;

  // Bob (a different workspace) cannot fetch Alice's image by id.
  const get = await app.inject({
    method: 'GET',
    url: `/api/images/${imageId}`,
    headers: { authorization: `Bearer ${bob.token}` },
  });
  assert.equal(get.statusCode, 404, 'cross-tenant image read must 404');

  // Bob cannot upload to Alice's page.
  const foreign = await app.inject({
    method: 'POST',
    url: `/api/pages/${alice.pageId}/images`,
    headers: {
      authorization: `Bearer ${bob.token}`,
      'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
    },
    payload: multipartBody('b.png', PNG_BYTES),
  });
  assert.equal(foreign.statusCode, 404, 'cross-tenant upload must 404');

  // Control: Alice CAN fetch her own image.
  const own = await app.inject({
    method: 'GET',
    url: `/api/images/${imageId}`,
    headers: { authorization: `Bearer ${alice.token}` },
  });
  assert.equal(own.statusCode, 200, 'owner can fetch her image');
  assert.equal(own.headers['content-type'], 'image/png');
});

test('2. a .png file containing HTML/SVG bytes -> 415 (magic bytes, not extension)', async () => {
  const res = await upload(app, alice, 'evil.png', SVG_BYTES);
  assert.equal(res.statusCode, 415, `got ${res.statusCode}: ${res.body}`);
});

test('3. a file over the 25 MB upload cap -> 413, and no temp file is left on disk', async () => {
  const before = filesInImageDir();
  // PNG signature + enough filler to pass the 25 MB upload cap.
  const big = Buffer.concat([
    PNG_BYTES.subarray(0, 8),
    Buffer.alloc(25 * 1024 * 1024 + 1 - 8, 7),
  ]);
  const res = await upload(app, alice, 'big.png', big);
  assert.equal(res.statusCode, 413, `got ${res.statusCode}: ${res.body}`);
  assert.deepEqual(filesInImageDir(), before, 'no file may be left behind on a 413');
});

test('4. a share token for page A cannot fetch an image from page B', async () => {
  // Alice shares her page A.
  const share = await app.inject({
    method: 'POST',
    url: `/api/pages/${alice.pageId}/share`,
    headers: { authorization: `Bearer ${alice.token}` },
  });
  assert.equal(share.statusCode, 200, `share: ${share.body}`);
  const token = (JSON.parse(share.body) as { token: string }).token;

  const imgA = (JSON.parse((await upload(app, alice, 'a.png', PNG_BYTES)).body) as {
    id: string;
  }).id;

  // Bob uploads to his own page B and shares his page too (so the image id is
  // a REAL, existing id — the only thing that stops a leak is the token->page
  // scoping).
  const imgB = (JSON.parse((await upload(app, bob, 'b.png', PNG_BYTES)).body) as {
    id: string;
  }).id;

  // Alice's token (page A) must not reach Bob's page-B image.
  const cross = await app.inject({ method: 'GET', url: `/api/p/${token}/images/${imgB}` });
  assert.equal(cross.statusCode, 404, 'token for page A must not fetch page B image');

  // Control: the same token fetches page A's own image.
  const own = await app.inject({ method: 'GET', url: `/api/p/${token}/images/${imgA}` });
  assert.equal(own.statusCode, 200, 'token fetches its own page image');
  assert.equal(own.headers['content-type'], 'image/png');
  assert.equal(own.headers['x-content-type-options'], 'nosniff');
  assert.match(String(own.headers['content-security-policy']), /sandbox/);
  assert.match(String(own.headers['cache-control']), /immutable/);
});

test('5. path traversal in the uploaded filename has no effect on the stored path', async () => {
  const outside = path.resolve(IMAGE_DIR, '../../evil.png');
  assert.ok(!fs.existsSync(outside), 'precondition: no evil.png outside the store');

  const res = await upload(app, alice, '../../evil.png', PNG_BYTES);
  assert.equal(res.statusCode, 200, `traversal-name upload: ${res.body}`);
  const { id, url } = JSON.parse(res.body) as { id: string; url: string };
  assert.match(id, /^[0-9a-f-]{36}$/i, 'stored id is a random uuid');
  assert.equal(url, `/api/images/${id}`);

  // The file lives INSIDE the image dir under <uuid>.png.
  assert.ok(fs.existsSync(path.join(IMAGE_DIR, `${id}.png`)), 'file stored in the image dir');
  // ...and the traversal target was never written.
  assert.ok(!fs.existsSync(outside), 'traversal filename must not escape the image dir');
  assert.ok(
    filesInImageDir().every((f) => f.startsWith(id) || /^[0-9a-f-]{36}\.(png|jpg|gif|webp)$/.test(f)),
    'only <uuid>.<ext> names exist in the store',
  );
});

test('6. per-workspace quota: an upload that would exceed it -> 507', async () => {
  const carol = await makeActor(app, 'Quota Carol');
  const prev = process.env.IMAGE_QUOTA_BYTES;
  // Exactly one processed test image fits; a second would exceed the (tiny) quota.
  process.env.IMAGE_QUOTA_BYTES = String(PROCESSED_PNG_BYTES.length);
  try {
    const first = await upload(app, carol, 'q1.png', PNG_BYTES);
    assert.equal(first.statusCode, 200, `first within quota: ${first.body}`);
    const second = await upload(app, carol, 'q2.png', PNG_BYTES);
    assert.equal(second.statusCode, 507, `second exceeds quota: ${second.body}`);
  } finally {
    if (prev === undefined) delete process.env.IMAGE_QUOTA_BYTES;
    else process.env.IMAGE_QUOTA_BYTES = prev;
  }
});

test('7. API-boundary sanitisation: a doc image node with src/data: is stored with only imageId', async () => {
  const doc = JSON.stringify({
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          { type: 'image', attrs: { imageId: '11111111-1111-4111-8111-111111111111', src: 'data:text/html,<script>alert(1)</script>', alt: 'keep' } },
          { type: 'image', attrs: { imageId: 'not-a-uuid', src: 'https://tracking.example.com/pixel', alt: 'drop' } },
        ],
      },
    ],
  });
  const create = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: { authorization: `Bearer ${alice.token}` },
    payload: { pageId: alice.pageId, type: 'doc', content: doc },
  });
  assert.equal(create.statusCode, 200, `create doc block: ${create.body}`);
  const blockId = (JSON.parse(create.body) as { id: string }).id;

  const list = await app.inject({
    method: 'GET',
    url: `/pages/${alice.pageId}/blocks`,
    headers: { authorization: `Bearer ${alice.token}` },
  });
  assert.equal(list.statusCode, 200);
  const blocks = JSON.parse(list.body) as { id: string; content: string | null }[];
  const stored = blocks.find((b) => b.id === blockId)?.content;
  assert.ok(stored, 'the doc block was stored');
  const parsed = JSON.parse(stored!) as { content: { content: { type: string; attrs?: Record<string, unknown> }[] }[] };
  const images = parsed.content[0].content.filter((n) => n.type === 'image');
  assert.equal(images.length, 1, 'the invalid-imageId node is dropped');
  assert.equal(images[0].attrs?.imageId, '11111111-1111-4111-8111-111111111111');
  assert.ok(!('src' in (images[0].attrs ?? {})), 'src is stripped at the API boundary');
});

test('8. simulated ENOSPC on disk write -> 507, no file left in IMAGE_DIR, and no image row', async () => {
  const dave = await makeActor(app, 'Enospc Dave');
  const before = filesInImageDir();
  const writeMock = mock.method(
    fs.promises,
    'writeFile',
    async (targetPath: Parameters<typeof fs.promises.writeFile>[0]) => {
      fs.writeFileSync(targetPath as fs.PathLike, 'partial');
      const err = new Error('no space left on device') as NodeJS.ErrnoException;
      err.code = 'ENOSPC';
      throw err;
    },
  );
  try {
    const res = await upload(app, dave, 'nospace.png', PNG_BYTES);
    assert.equal(res.statusCode, 507, `got ${res.statusCode}: ${res.body}`);
    assert.deepEqual(filesInImageDir(), before, 'no file left in IMAGE_DIR on ENOSPC');
    const rows = await withIdentity(dave.userId, (tx) =>
      tx.image.findMany({ where: { pageId: dave.pageId } }),
    );
    assert.equal(rows.length, 0, 'no image row created on ENOSPC');
  } finally {
    writeMock.mock.restore();
  }
});

test('9. simulated EIO on disk write -> 500, no file left in IMAGE_DIR, and console.error omits email', async () => {
  const eve = await makeActor(app, 'Eio Eve');
  const before = filesInImageDir();
  const writeMock = mock.method(
    fs.promises,
    'writeFile',
    async (targetPath: Parameters<typeof fs.promises.writeFile>[0]) => {
      fs.writeFileSync(targetPath as fs.PathLike, 'partial');
      const err = new Error('i/o error') as NodeJS.ErrnoException;
      err.code = 'EIO';
      throw err;
    },
  );
  const errCalls: unknown[][] = [];
  const errMock = mock.method(console, 'error', (...args: unknown[]) => {
    errCalls.push(args);
  });
  try {
    const res = await upload(app, eve, 'ioerr.png', PNG_BYTES);
    assert.equal(res.statusCode, 500, `got ${res.statusCode}: ${res.body}`);
    assert.ok(!res.body.includes(IMAGE_DIR), '500 body must not contain IMAGE_DIR');
    assert.ok(!res.body.includes('EIO'), '500 body must not contain errno text');
    assert.deepEqual(JSON.parse(res.body), { error: 'image could not be stored' });
    assert.deepEqual(filesInImageDir(), before, 'no file left in IMAGE_DIR on EIO');
    assert.equal(errCalls.length, 1, 'one console.error line emitted');
    const line = errCalls[0].map(String).join(' ');
    assert.match(line, /EIO/, 'logged line includes error code');
    assert.ok(!line.includes(eve.email), 'logged line must not contain page owner email');
  } finally {
    errMock.mock.restore();
    writeMock.mock.restore();
  }
});

test('10. happy path -> 200 and stored sha256 matches expected SHA-256 of stored bytes', async () => {
  const res = await upload(app, alice, 'hash.png', PNG_BYTES);
  assert.equal(res.statusCode, 200, `got ${res.statusCode}: ${res.body}`);
  const { id } = JSON.parse(res.body) as { id: string };
  const diskBytes = fs.readFileSync(path.join(IMAGE_DIR, `${id}.png`));
  const expectedSha256 = crypto.createHash('sha256').update(diskBytes).digest('hex');
  const row = await withIdentity(alice.userId, (tx) =>
    tx.image.findUnique({ where: { id } }),
  );
  assert.ok(row, 'image row exists');
  assert.equal(row.sha256, expectedSha256, 'stored sha256 matches processed bytes on disk');
});

test('11. EEXIST safety: colliding uuid returns 500 without deleting pre-existing file', async () => {
  const fixedUuid = crypto.randomUUID();
  const sentinelPath = path.join(IMAGE_DIR, `${fixedUuid}.png`);
  const sentinel = Buffer.from('do-not-delete-sentinel');
  fs.writeFileSync(sentinelPath, sentinel);
  const uuidMock = mock.method(crypto, 'randomUUID', () => fixedUuid);
  try {
    const res = await upload(app, alice, 'collide.png', PNG_BYTES);
    assert.equal(res.statusCode, 500, `got ${res.statusCode}: ${res.body}`);
    assert.ok(fs.existsSync(sentinelPath), 'pre-existing sentinel file must still exist');
    assert.deepEqual(fs.readFileSync(sentinelPath), sentinel, 'sentinel bytes must be unchanged');
  } finally {
    uuidMock.mock.restore();
    fs.rmSync(sentinelPath, { force: true });
  }
});

test('12. outer cleanup: failure after writeFile (digest rejection) -> 500, no file left, no image row', async () => {
  const frank = await makeActor(app, 'Digest Frank');
  const before = filesInImageDir();
  const digestMock = mock.method(crypto.subtle, 'digest', async () => {
    throw new Error('digest failed');
  });
  try {
    const res = await upload(app, frank, 'digest-fail.png', PNG_BYTES);
    assert.equal(res.statusCode, 500, `got ${res.statusCode}: ${res.body}`);
    assert.deepEqual(filesInImageDir(), before, 'no file left in IMAGE_DIR on digest failure');
    const rows = await withIdentity(frank.userId, (tx) =>
      tx.image.findMany({ where: { pageId: frank.pageId } }),
    );
    assert.equal(rows.length, 0, 'no image row created on digest failure');
  } finally {
    digestMock.mock.restore();
  }
});

test('13. concurrent quota: two parallel uploads when quota fits only one -> one 200, one 507, one new file', async () => {
  const grace = await makeActor(app, 'Concurrent Grace');
  const before = filesInImageDir();
  const prev = process.env.IMAGE_QUOTA_BYTES;
  process.env.IMAGE_QUOTA_BYTES = String(PROCESSED_PNG_BYTES.length + 10);
  // Widen the race: delay the disk write so both requests have read the quota before either has
  // inserted its row. Without the per-workspace advisory lock both would pass the check (200, 200).
  const realWrite = fs.promises.writeFile.bind(fs.promises);
  const slowWrite = mock.method(fs.promises, 'writeFile', async (...args: Parameters<typeof fs.promises.writeFile>) => {
    await new Promise((r) => setTimeout(r, 200));
    return realWrite(...args);
  });
  try {
    const [r1, r2] = await Promise.all([
      upload(app, grace, 'c1.png', PNG_BYTES),
      upload(app, grace, 'c2.png', PNG_BYTES),
    ]);
    const statuses = [r1.statusCode, r2.statusCode].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 507], `expected [200, 507], got ${statuses.join(', ')}`);
    const after = filesInImageDir();
    assert.equal(after.length - before.length, 1, 'exactly one new file in IMAGE_DIR');
  } finally {
    slowWrite.mock.restore();
    if (prev === undefined) delete process.env.IMAGE_QUOTA_BYTES;
    else process.env.IMAGE_QUOTA_BYTES = prev;
  }
});

test('14. 4000x3000 JPEG with EXIF orientation 6 and EXIF metadata is downscaled, rotated, and stripped', async () => {
  const inputJpg = await sharp({
    create: { width: 4000, height: 3000, channels: 3, background: { r: 120, g: 40, b: 200 } },
  })
    .withMetadata({
      orientation: 6,
      exif: { IFD0: { ImageDescription: 'gps-secret', Software: 'test-cam' } },
    })
    .jpeg({ quality: 90 })
    .toBuffer();

  const res = await upload(app, alice, 'big.jpg', inputJpg);
  assert.equal(res.statusCode, 200, `got ${res.statusCode}: ${res.body}`);
  const { id } = JSON.parse(res.body) as { id: string };

  const stored = fs.readFileSync(path.join(IMAGE_DIR, `${id}.jpg`));
  const meta = await sharp(stored).metadata();
  assert.equal(meta.format, 'jpeg');
  assert.ok((meta.width ?? 0) <= MAX_IMAGE_DIMENSION && (meta.height ?? 0) <= MAX_IMAGE_DIMENSION);
  // Orientation 6 swaps 4000x3000 -> 3000x4000, downscaled inside 2048x2048 -> 1536x2048.
  assert.equal(meta.width, 1536);
  assert.equal(meta.height, MAX_IMAGE_DIMENSION);
  assert.equal(meta.exif, undefined, 'EXIF metadata must be stripped');
});

test('15. small 100x100 PNG is not enlarged and remains a valid PNG', async () => {
  const smallPng = await sharp({
    create: { width: 100, height: 100, channels: 3, background: { r: 10, g: 180, b: 90 } },
  })
    .png()
    .toBuffer();

  const res = await upload(app, alice, 'small.png', smallPng);
  assert.equal(res.statusCode, 200, `got ${res.statusCode}: ${res.body}`);
  const { id } = JSON.parse(res.body) as { id: string };

  const stored = fs.readFileSync(path.join(IMAGE_DIR, `${id}.png`));
  const meta = await sharp(stored).metadata();
  assert.equal(meta.format, 'png');
  assert.equal(meta.width, 100);
  assert.equal(meta.height, 100);
});

test('16. GIF and animated WebP are stored byte-identical', async () => {
  const gifBytes = await sharp({
    create: { width: 8, height: 8, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } },
  })
    .gif()
    .toBuffer();
  const gifRes = await upload(app, alice, 'anim.gif', gifBytes);
  assert.equal(gifRes.statusCode, 200, `gif upload: ${gifRes.body}`);
  const { id: gifId } = JSON.parse(gifRes.body) as { id: string };
  assert.deepEqual(fs.readFileSync(path.join(IMAGE_DIR, `${gifId}.gif`)), gifBytes);

  const frame = (c: string) =>
    sharp({ create: { width: 16, height: 16, channels: 4, background: c } })
      .png()
      .toBuffer();
  const animWebp = await sharp([await frame('#ff0000'), await frame('#0000ff')], {
    join: { animated: true },
  })
    .webp({ loop: 0, delay: [100, 100] })
    .toBuffer();
  const animMeta = await sharp(animWebp).metadata();
  assert.ok((animMeta.pages ?? 1) > 1, 'precondition: generated animated WebP has >1 pages');

  const webpRes = await upload(app, alice, 'anim.webp', animWebp);
  assert.equal(webpRes.statusCode, 200, `animated webp upload: ${webpRes.body}`);
  const { id: webpId } = JSON.parse(webpRes.body) as { id: string };
  assert.deepEqual(fs.readFileSync(path.join(IMAGE_DIR, `${webpId}.webp`)), animWebp);
});

test('17. valid PNG magic header followed by garbage -> 415, no file on disk, no row', async () => {
  const heidi = await makeActor(app, 'Corrupt Heidi');
  const before = filesInImageDir();
  const res = await upload(app, heidi, 'corrupt.png', FAKE_PNG_BYTES);
  assert.equal(res.statusCode, 415, `got ${res.statusCode}: ${res.body}`);
  assert.deepEqual(filesInImageDir(), before, 'no file left on disk');
  const rows = await withIdentity(heidi.userId, (tx) =>
    tx.image.findMany({ where: { pageId: heidi.pageId } }),
  );
  assert.equal(rows.length, 0, 'no image row created');
});

test('18. decompression bomb (>50M pixels PNG) -> 415, no file on disk, no row', async () => {
  const ivan = await makeActor(app, 'Bomb Ivan');
  const before = filesInImageDir();
  const bombPng = await sharp({
    create: { width: 7_200, height: 7_200, channels: 3, background: { r: 0, g: 0, b: 0 } },
  })
    .png({ compressionLevel: 9 })
    .toBuffer();
  const res = await upload(app, ivan, 'bomb.png', bombPng);
  assert.equal(res.statusCode, 415, `got ${res.statusCode}: ${res.body}`);
  assert.deepEqual(filesInImageDir(), before, 'no file left on disk');
  const rows = await withIdentity(ivan.userId, (tx) =>
    tx.image.findMany({ where: { pageId: ivan.pageId } }),
  );
  assert.equal(rows.length, 0, 'no image row created');
});

test('19. sha256 and sizeBytes in DB row equal hash and size of file actually on disk', async () => {
  const jpg = await sharp({
    create: { width: 2500, height: 1000, channels: 3, background: { r: 30, g: 60, b: 90 } },
  })
    .jpeg({ quality: 95 })
    .toBuffer();
  const res = await upload(app, alice, 'verify.jpg', jpg);
  assert.equal(res.statusCode, 200, `got ${res.statusCode}: ${res.body}`);
  const { id } = JSON.parse(res.body) as { id: string };

  const diskBytes = fs.readFileSync(path.join(IMAGE_DIR, `${id}.jpg`));
  const diskSha = crypto.createHash('sha256').update(diskBytes).digest('hex');
  const row = await withIdentity(alice.userId, (tx) =>
    tx.image.findUnique({ where: { id } }),
  );
  assert.ok(row, 'image row exists');
  assert.equal(row.sizeBytes, diskBytes.length);
  assert.equal(row.sha256, diskSha);
});

test('20. a burst of uploads beyond the processing queue is refused with 503, nothing leaks, and the queue recovers', async () => {
  const judy = await makeActor(app, 'Burst Judy');
  // Noisy photo: slow enough to decode/encode that the burst overlaps, small enough to stay under the 5 MB cap.
  const noisy = await sharp({
    create: { width: 3000, height: 2000, channels: 3, background: '#808080', noise: { type: 'gaussian', mean: 128, sigma: 60 } },
  })
    .jpeg({ quality: 50 })
    .toBuffer();
  assert.ok(noisy.length < 5 * 1024 * 1024, 'fixture stays under the size cap');
  const before = filesInImageDir().length;

  const results = await Promise.all(
    Array.from({ length: 16 }, (_, i) => upload(app, judy, `b${i}.jpg`, noisy)),
  );
  const ok = results.filter((r) => r.statusCode === 200).length;
  const busy = results.filter((r) => r.statusCode === 503);
  assert.ok(
    results.every((r) => r.statusCode === 200 || r.statusCode === 503),
    `only 200/503 expected, got ${results.map((r) => r.statusCode).join(',')}`,
  );
  assert.ok(busy.length >= 1, 'overflow is refused instead of queued without bound');
  assert.equal(busy[0].headers['retry-after'], '5');
  assert.deepEqual(JSON.parse(busy[0].body), { error: 'image processing busy, try again' });
  assert.equal(filesInImageDir().length - before, ok, 'one file per accepted upload, none for refused ones');

  const again = await upload(app, judy, 'after.jpg', noisy);
  assert.equal(again.statusCode, 200, 'the queue recovers after the burst');
});

test('21. a 12-25 MB photo is accepted, shrunk and stored well under 5 MB', async () => {
  const kim = await makeActor(app, 'Big Kim');
  const photo = await sharp({
    create: { width: 6000, height: 4000, channels: 3, background: '#808080', noise: { type: 'gaussian', mean: 128, sigma: 60 } },
  })
    .jpeg({ quality: 92 })
    .toBuffer();
  assert.ok(photo.length > 12 * 1024 * 1024 && photo.length < 25 * 1024 * 1024, `fixture is a 12-25 MB photo, got ${photo.length}`);
  const res = await upload(app, kim, 'big.jpg', photo);
  assert.equal(res.statusCode, 200, `got ${res.statusCode}: ${res.body}`);
  const { id } = JSON.parse(res.body) as { id: string };
  const stored = fs.readFileSync(path.join(IMAGE_DIR, `${id}.jpg`));
  const meta = await sharp(stored).metadata();
  assert.ok(stored.length <= 5 * 1024 * 1024, `stored ${stored.length} bytes`);
  assert.ok(Math.max(meta.width ?? 0, meta.height ?? 0) <= MAX_IMAGE_DIMENSION);
});

test('22. stored-size cap: a lossless PNG that is still over 10 MB after the downscale -> 413, no file, no row', async () => {
  const lou = await makeActor(app, 'Dense Lou');
  const before = filesInImageDir();
  const dense = await sharp({
    create: { width: 2048, height: 2048, channels: 3, background: '#808080', noise: { type: 'gaussian', mean: 128, sigma: 70 } },
  })
    .png({ compressionLevel: 0 })
    .toBuffer();
  assert.ok(dense.length > 10 * 1024 * 1024 && dense.length < 25 * 1024 * 1024, `fixture size ${dense.length}`);
  const res = await upload(app, lou, 'dense.png', dense);
  assert.equal(res.statusCode, 413, `got ${res.statusCode}: ${res.body}`);
  assert.deepEqual(filesInImageDir(), before, 'no file left on disk');
  const rows = await withIdentity(lou.userId, (tx) => tx.image.findMany({ where: { pageId: lou.pageId } }));
  assert.equal(rows.length, 0, 'no image row created');
});

test('23. a GIF over 5 MB is refused (stored untouched, so it keeps the stored-size limit)', async () => {
  const max = await makeActor(app, 'Gif Max');
  const before = filesInImageDir();
  const gif = Buffer.concat([Buffer.from('GIF89a', 'ascii'), Buffer.alloc(5 * 1024 * 1024 + 10, 1)]);
  const res = await upload(app, max, 'big.gif', gif);
  assert.equal(res.statusCode, 413, `got ${res.statusCode}: ${res.body}`);
  assert.deepEqual(filesInImageDir(), before, 'no file left on disk');
});

test('24. a lossless PNG photo that is 5-10 MB after the downscale is stored (not refused)', async () => {
  const ned = await makeActor(app, 'Png Ned');
  // Textured but compressible, like a screenshot or lossless photo: big enough that the 2048px PNG exceeds 5 MB.
  const png = await sharp({
    create: { width: 2800, height: 2800, channels: 3, background: '#808080', noise: { type: 'gaussian', mean: 128, sigma: 12 } },
  })
    .png({ compressionLevel: 9 })
    .toBuffer();
  assert.ok(png.length > 5 * 1024 * 1024 && png.length < 25 * 1024 * 1024, `fixture size ${png.length}`);
  const res = await upload(app, ned, 'photo.png', png);
  assert.equal(res.statusCode, 200, `got ${res.statusCode}: ${res.body}`);
  const { id } = JSON.parse(res.body) as { id: string };
  const stored = fs.readFileSync(path.join(IMAGE_DIR, `${id}.png`));
  assert.ok(stored.length <= 10 * 1024 * 1024);
  const meta = await sharp(stored).metadata();
  assert.ok(Math.max(meta.width ?? 0, meta.height ?? 0) <= MAX_IMAGE_DIMENSION);
});

test('25. imagePath rejects invalid id/ext and accepts valid rows inside IMAGE_DIR', () => {
  assert.throws(() => imagePath({ id: '../../etc/passwd', ext: 'jpg' }), /invalid image row/);
  assert.throws(() => imagePath({ id: crypto.randomUUID(), ext: '../x' }), /invalid image row/);
  const validId = crypto.randomUUID();
  const resolved = imagePath({ id: validId, ext: 'png' });
  assert.ok(
    path.resolve(resolved).startsWith(path.resolve(IMAGE_DIR) + path.sep),
    'valid image path is contained in IMAGE_DIR',
  );
});

test('26. deleting a page with a tampered image row does not unlink outside IMAGE_DIR and returns 200', async () => {
  const actor = await makeActor(app, 'Tamper Tim');
  const up = await upload(app, actor, 'tamper.png', PNG_BYTES);
  assert.equal(up.statusCode, 200);
  const { id: imgId } = JSON.parse(up.body) as { id: string };

  const outsideTarget = path.resolve(IMAGE_DIR, '..', 'jotbury-tamper-sentinel.png');
  fs.writeFileSync(outsideTarget, 'keep-me');
  try {
    await withIdentity(actor.userId, (tx) =>
      tx.image.update({
        where: { id: imgId },
        data: { ext: '../../jotbury-tamper-sentinel' },
      }),
    );

    const del = await app.inject({
      method: 'DELETE',
      url: `/pages/${actor.pageId}`,
      headers: { authorization: `Bearer ${actor.token}` },
    });
    assert.equal(del.statusCode, 200);
    assert.equal(fs.existsSync(outsideTarget), true, 'sentinel outside IMAGE_DIR must not be unlinked');
  } finally {
    fs.rmSync(outsideTarget, { force: true });
    fs.rmSync(path.join(IMAGE_DIR, `${imgId}.png`), { force: true });
  }
});
