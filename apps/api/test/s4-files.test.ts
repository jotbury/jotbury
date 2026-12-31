import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { filePath, signFileStreamToken, sweepOrphanFiles } from '../src/files/service.ts';
import { imagePath } from '../src/images/service.ts';
import { ensureRls } from './helpers/rls.ts';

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

function buildMultipart(
  filename: string,
  content: Buffer,
  contentType = 'application/octet-stream',
  kind?: string,
): { body: Buffer; headers: Record<string, string> } {
  const boundary = '----JotburyS4Boundary12345';
  const parts: Buffer[] = [];
  if (kind) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="kind"\r\n\r\n${kind}\r\n`,
      ),
    );
  }
  parts.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`,
    ),
    content,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  );
  return {
    body: Buffer.concat(parts),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);
const MP4_SAMPLE = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypisom\x00\x00\x02\x00isomiso2mp41', 'ascii'),
  Buffer.from('0123456789abcdef', 'ascii'),
]);
const MP3_SAMPLE = Buffer.concat([Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00', 'ascii'), Buffer.alloc(16, 0xaa)]);
const PDF_SAMPLE = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'ascii');
const ZIP_SAMPLE = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x00, 0x00]);
const EXE_SAMPLE = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]);

type App = ReturnType<typeof buildApp>;

async function setupUser(app: App, label: string) {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `s4files-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `User ${label}` },
  });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const wsRes = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) });
  const ws = JSON.parse(wsRes.body) as { id: string }[];
  const pageRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(body.accessToken),
    payload: { workspaceId: ws[0].id, title: `Page ${label}` },
  });
  assert.equal(pageRes.statusCode, 200, pageRes.body);
  const page = JSON.parse(pageRes.body) as { id: string };
  return { userId: body.user.id, email, token: body.accessToken, workspaceId: ws[0].id, pageId: page.id };
}

let app: App;
let superC: pg.Client;
let tempDir: string;
let savedFileDir: string | undefined;

before(async () => {
  savedFileDir = process.env.FILE_DIR;
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-s4-files-'));
  process.env.FILE_DIR = tempDir;

  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  const mig = fs.readFileSync(
    new URL('../prisma/migrations/20261121030000_s4_files_and_link_previews/migration.sql', import.meta.url),
    'utf8',
  );
  const mig2 = fs.readFileSync(
    new URL('../prisma/migrations/20261121050000_link_preview_images/migration.sql', import.meta.url),
    'utf8',
  );
  await superC.query(mig);
  await superC.query(mig2);
  await ensureRls(superC);

  app = buildApp();
  await app.ready();
});

after(async () => {
  if (savedFileDir === undefined) delete process.env.FILE_DIR;
  else process.env.FILE_DIR = savedFileDir;
  fs.rmSync(tempDir, { recursive: true, force: true });
  await app?.close();
  await superC?.end();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
});

test('upload, meta, download with Range, and security headers for video/audio/file', async () => {
  const owner = await setupUser(app, 'ok');

  // 1) Video upload + Range request
  const mp4 = buildMultipart('../../evil/clip.mp4', MP4_SAMPLE, 'video/mp4');
  const upVid = await app.inject({
    method: 'POST',
    url: `/pages/${owner.pageId}/files`,
    headers: { ...auth(owner.token), ...mp4.headers },
    payload: mp4.body,
  });
  assert.equal(upVid.statusCode, 200, upVid.body);
  const vid = JSON.parse(upVid.body) as { id: string; kind: string; originalName: string; mime: string; ext: string };
  assert.equal(vid.kind, 'video');
  assert.equal(vid.mime, 'video/mp4');
  assert.equal(vid.ext, 'mp4');
  assert.equal(vid.originalName, 'clip.mp4');

  const metaRes = await app.inject({
    method: 'GET',
    url: `/files/${vid.id}/meta`,
    headers: auth(owner.token),
  });
  assert.equal(metaRes.statusCode, 200, metaRes.body);
  assert.equal((JSON.parse(metaRes.body) as { originalName: string }).originalName, 'clip.mp4');

  const rangeRes = await app.inject({
    method: 'GET',
    url: `/files/${vid.id}`,
    headers: { ...auth(owner.token), range: 'bytes=4-7' },
  });
  assert.equal(rangeRes.statusCode, 206);
  assert.equal(rangeRes.headers['content-type'], 'video/mp4');
  assert.equal(rangeRes.headers['x-content-type-options'], 'nosniff');
  assert.equal(rangeRes.headers['content-range'], `bytes 4-7/${MP4_SAMPLE.length}`);
  assert.match(String(rangeRes.headers['content-disposition']), /^inline;/);
  assert.equal(rangeRes.rawPayload.toString('ascii'), 'ftyp');

  // 2) Audio upload
  const mp3 = buildMultipart('song.mp3', MP3_SAMPLE, 'audio/mpeg');
  const upAud = await app.inject({
    method: 'POST',
    url: `/pages/${owner.pageId}/files`,
    headers: { ...auth(owner.token), ...mp3.headers },
    payload: mp3.body,
  });
  assert.equal(upAud.statusCode, 200, upAud.body);
  assert.equal((JSON.parse(upAud.body) as { kind: string }).kind, 'audio');

  // 3) Generic file (docx via zip signature + ext) -> attachment disposition
  const docx = buildMultipart('report.docx', ZIP_SAMPLE, 'application/octet-stream');
  const upDocx = await app.inject({
    method: 'POST',
    url: `/pages/${owner.pageId}/files`,
    headers: { ...auth(owner.token), ...docx.headers },
    payload: docx.body,
  });
  assert.equal(upDocx.statusCode, 200, upDocx.body);
  const docxMeta = JSON.parse(upDocx.body) as { id: string; ext: string; mime: string };
  assert.equal(docxMeta.ext, 'docx');

  const dlDocx = await app.inject({
    method: 'GET',
    url: `/files/${docxMeta.id}`,
    headers: auth(owner.token),
  });
  assert.equal(dlDocx.statusCode, 200);
  assert.match(String(dlDocx.headers['content-disposition']), /^attachment;/);
  assert.equal(dlDocx.headers['x-content-type-options'], 'nosniff');
});

test('rejects plain images, executables, SVG/HTML disguised as txt, and oversized files', async () => {
  const owner = await setupUser(app, 'reject');

  for (const [name, buf] of [
    ['photo.png', PNG_1X1],
    ['malware.exe', EXE_SAMPLE],
    ['xss.txt', Buffer.from('<svg onload=alert(1)>', 'utf8')],
    ['page.txt', Buffer.from('<!DOCTYPE html><html></html>', 'utf8')],
  ] as const) {
    const mp = buildMultipart(name, buf);
    const res = await app.inject({
      method: 'POST',
      url: `/pages/${owner.pageId}/files`,
      headers: { ...auth(owner.token), ...mp.headers },
      payload: mp.body,
    });
    assert.equal(res.statusCode, 415, `${name} should be 415, got ${res.statusCode}`);
  }

  const savedMax = process.env.FILE_MAX_BYTES;
  process.env.FILE_MAX_BYTES = '10';
  try {
    const big = buildMultipart('big.pdf', PDF_SAMPLE, 'application/pdf');
    const res = await app.inject({
      method: 'POST',
      url: `/pages/${owner.pageId}/files`,
      headers: { ...auth(owner.token), ...big.headers },
      payload: big.body,
    });
    assert.equal(res.statusCode, 413, res.body);
  } finally {
    if (savedMax === undefined) delete process.env.FILE_MAX_BYTES;
    else process.env.FILE_MAX_BYTES = savedMax;
  }
});

test('workspace storage quota, auth/roles/cross-tenant, and public share access', async () => {
  const owner = await setupUser(app, 'owner');
  const other = await setupUser(app, 'other');
  const viewer = await setupUser(app, 'viewer');

  await superC.query(
    `INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES ($1, $2, 'viewer', now())`,
    [owner.workspaceId, viewer.userId],
  );

  // Unauthenticated
  const unauth = await app.inject({
    method: 'POST',
    url: `/pages/${owner.pageId}/files`,
    ...buildMultipart('doc.pdf', PDF_SAMPLE),
  });
  assert.equal(unauth.statusCode, 401);

  // Viewer cannot upload
  const vUp = await app.inject({
    method: 'POST',
    url: `/pages/${owner.pageId}/files`,
    headers: { ...auth(viewer.token), ...buildMultipart('doc.pdf', PDF_SAMPLE).headers },
    payload: buildMultipart('doc.pdf', PDF_SAMPLE).body,
  });
  assert.equal(vUp.statusCode, 403);

  // Owner uploads
  const mp = buildMultipart('doc.pdf', PDF_SAMPLE);
  const up = await app.inject({
    method: 'POST',
    url: `/pages/${owner.pageId}/files`,
    headers: { ...auth(owner.token), ...mp.headers },
    payload: mp.body,
  });
  assert.equal(up.statusCode, 200);
  const fileId = (JSON.parse(up.body) as { id: string }).id;

  // Cross-tenant cannot read
  const cross = await app.inject({ method: 'GET', url: `/files/${fileId}`, headers: auth(other.token) });
  assert.equal(cross.statusCode, 404);

  // Share link serves file ONLY for that page
  const shareRes = await app.inject({
    method: 'POST',
    url: `/pages/${owner.pageId}/share`,
    headers: auth(owner.token),
    payload: { permission: 'view' },
  });
  assert.equal(shareRes.statusCode, 200);
  const shareToken = (JSON.parse(shareRes.body) as { token: string }).token;

  const pubOk = await app.inject({ method: 'GET', url: `/p/${shareToken}/files/${fileId}` });
  assert.equal(pubOk.statusCode, 200);

  // Share link for other page cannot reach owner's file
  const otherShare = await app.inject({
    method: 'POST',
    url: `/pages/${other.pageId}/share`,
    headers: auth(other.token),
    payload: { permission: 'view' },
  });
  const otherToken = (JSON.parse(otherShare.body) as { token: string }).token;
  const pubCross = await app.inject({ method: 'GET', url: `/p/${otherToken}/files/${fileId}` });
  assert.equal(pubCross.statusCode, 404);

  // Quota check
  const savedQuota = process.env.WORKSPACE_STORAGE_QUOTA_BYTES;
  process.env.WORKSPACE_STORAGE_QUOTA_BYTES = '10';
  try {
    const qMp = buildMultipart('q.pdf', PDF_SAMPLE);
    const qRes = await app.inject({
      method: 'POST',
      url: `/pages/${owner.pageId}/files`,
      headers: { ...auth(owner.token), ...qMp.headers },
      payload: qMp.body,
    });
    assert.equal(qRes.statusCode, 507);
  } finally {
    if (savedQuota === undefined) delete process.env.WORKSPACE_STORAGE_QUOTA_BYTES;
    else process.env.WORKSPACE_STORAGE_QUOTA_BYTES = savedQuota;
  }
});

test('admin_delete_account unlinks stored files from deleted solo workspace', async () => {
  const admin = await setupUser(app, 'adm');
  const victim = await setupUser(app, 'victim');
  const savedAdmins = process.env.JOTBURY_INSTANCE_ADMINS;
  process.env.JOTBURY_INSTANCE_ADMINS = admin.email;
  try {
    const mp = buildMultipart('secret.pdf', PDF_SAMPLE);
    const up = await app.inject({
      method: 'POST',
      url: `/pages/${victim.pageId}/files`,
      headers: { ...auth(victim.token), ...mp.headers },
      payload: mp.body,
    });
    assert.equal(up.statusCode, 200);
    const uploaded = JSON.parse(up.body) as { id: string; ext: string };
    const diskPath = filePath({ id: uploaded.id, ext: uploaded.ext });
    assert.equal(fs.existsSync(diskPath), true);

    const dis = await app.inject({
      method: 'POST',
      url: `/admin/accounts/${victim.userId}/disable`,
      headers: auth(admin.token),
    });
    assert.equal(dis.statusCode, 200);

    const del = await app.inject({
      method: 'DELETE',
      url: `/admin/accounts/${victim.userId}`,
      headers: auth(admin.token),
      payload: { confirmEmail: victim.email },
    });
    assert.equal(del.statusCode, 200, del.body);
    assert.equal(fs.existsSync(diskPath), false, 'deleted workspace file must be unlinked from disk');
  } finally {
    if (savedAdmins === undefined) delete process.env.JOTBURY_INSTANCE_ADMINS;
    else process.env.JOTBURY_INSTANCE_ADMINS = savedAdmins;
  }
});

test('onRequest rejects unauthenticated/unauthorized/oversize uploads early and enforces concurrency caps', async () => {
  const owner = await setupUser(app, 'early');
  const viewer = await setupUser(app, 'earlyview');
  await superC.query(
    `INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES ($1, $2, 'viewer', now())`,
    [owner.workspaceId, viewer.userId],
  );

  // Start a real HTTP listener so we can stream/abort bodies and verify onRequest fires before buffering.
  const liveApp = buildApp();
  const address = await liveApp.listen({ port: 0, host: '127.0.0.1' });
  const target = new URL(address);
  try {
    // 1) Unauthenticated 20 MB upload refused with 401 before buffering
    const heapBefore = process.memoryUsage().heapUsed;
    const unauthStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          hostname: target.hostname,
          port: Number(target.port),
          path: `/pages/${owner.pageId}/files`,
          method: 'POST',
          headers: {
            'content-type': 'multipart/form-data; boundary=----B',
            'content-length': String(20 * 1024 * 1024),
          },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        },
      );
      req.on('error', () => {
        // Server may close socket right after 401 before body finishes writing; that's expected.
      });
      req.write(Buffer.alloc(64 * 1024, 0x41));
      setTimeout(() => reject(new Error('timed out waiting for early 401')), 3000);
    }).catch((err) => {
      throw err;
    });
    assert.equal(unauthStatus, 401);
    const heapAfter = process.memoryUsage().heapUsed;
    assert.ok(heapAfter - heapBefore < 8 * 1024 * 1024, '20 MB unauthenticated body must not be buffered');

    // 2) Viewer rejected with 403 in onRequest
    const viewerStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          hostname: target.hostname,
          port: Number(target.port),
          path: `/pages/${owner.pageId}/files`,
          method: 'POST',
          headers: {
            ...auth(viewer.token),
            'content-type': 'multipart/form-data; boundary=----B',
            'content-length': String(20 * 1024 * 1024),
          },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        },
      );
      req.on('error', () => {});
      req.write(Buffer.alloc(1024, 0x41));
      setTimeout(() => reject(new Error('timed out waiting for early 403')), 3000);
    });
    assert.equal(viewerStatus, 403);

    // 3) Oversize Content-Length rejected with 413 before body is read
    const oversizeRes = await app.inject({
      method: 'POST',
      url: `/pages/${owner.pageId}/files`,
      headers: {
        ...auth(owner.token),
        'content-type': 'multipart/form-data; boundary=----B',
        'content-length': String(200 * 1024 * 1024),
      },
      payload: Buffer.alloc(16),
    });
    assert.equal(oversizeRes.statusCode, 413);

    // 4) Per-user concurrency cap (max 2 in-flight -> 3rd gets 429 with Retry-After)
    const openRequests: http.ClientRequest[] = [];
    const waitConnected = () =>
      new Promise<http.ClientRequest>((resolve) => {
        const req = http.request(
          {
            hostname: target.hostname,
            port: Number(target.port),
            path: `/pages/${owner.pageId}/files`,
            method: 'POST',
            headers: {
              ...auth(owner.token),
              'content-type': 'multipart/form-data; boundary=----B',
              'content-length': '1024',
            },
          },
          () => {},
        );
        req.on('error', () => {});
        req.write('----B');
        openRequests.push(req);
        setTimeout(() => resolve(req), 120);
      });

    await waitConnected();
    await waitConnected();

    const third = await new Promise<{ status: number; retryAfter: string | undefined }>((resolve, reject) => {
      const req = http.request(
        {
          hostname: target.hostname,
          port: Number(target.port),
          path: `/pages/${owner.pageId}/files`,
          method: 'POST',
          headers: {
            ...auth(owner.token),
            'content-type': 'multipart/form-data; boundary=----B',
            'content-length': '128',
          },
        },
        (res) => {
          res.resume();
          res.on('end', () =>
            resolve({ status: res.statusCode ?? 0, retryAfter: res.headers['retry-after'] as string | undefined }),
          );
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(third.status, 429);
    assert.ok(third.retryAfter, '429 must include Retry-After');

    for (const r of openRequests) r.destroy();
    await new Promise((r) => setTimeout(r, 80));

    // After slots are released on close, a new upload succeeds.
    const mp = buildMultipart('after.pdf', PDF_SAMPLE);
    const afterRes = await liveApp.inject({
      method: 'POST',
      url: `/pages/${owner.pageId}/files`,
      headers: { ...auth(owner.token), ...mp.headers },
      payload: mp.body,
    });
    assert.equal(afterRes.statusCode, 200, afterRes.body);
  } finally {
    await liveApp.close();
  }
});

test('signed stream URLs stream with Range without Authorization and reject expired/tampered/wrong-file/revoked tokens', async () => {
  const owner = await setupUser(app, 'streamowner');
  const member = await setupUser(app, 'streammember');
  await superC.query(
    `INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES ($1, $2, 'viewer', now())`,
    [owner.workspaceId, member.userId],
  );

  const mpA = buildMultipart('clipA.mp4', MP4_SAMPLE, 'video/mp4');
  const upA = await app.inject({
    method: 'POST',
    url: `/pages/${owner.pageId}/files`,
    headers: { ...auth(owner.token), ...mpA.headers },
    payload: mpA.body,
  });
  assert.equal(upA.statusCode, 200);
  const fileA = JSON.parse(upA.body) as { id: string };

  const mpB = buildMultipart('clipB.mp4', MP4_SAMPLE, 'video/mp4');
  const upB = await app.inject({
    method: 'POST',
    url: `/pages/${owner.pageId}/files`,
    headers: { ...auth(owner.token), ...mpB.headers },
    payload: mpB.body,
  });
  assert.equal(upB.statusCode, 200);
  const fileB = JSON.parse(upB.body) as { id: string };

  // Member gets signed stream URL
  const urlRes = await app.inject({
    method: 'POST',
    url: `/files/${fileA.id}/stream-url`,
    headers: auth(member.token),
  });
  assert.equal(urlRes.statusCode, 200, urlRes.body);
  const { url, expiresAt } = JSON.parse(urlRes.body) as { url: string; expiresAt: string };
  assert.ok(url.startsWith(`/api/files/${fileA.id}/stream?t=`));
  assert.ok(Date.parse(expiresAt) > Date.now());

  // Stream WITHOUT Authorization header, with Range
  const streamPath = url.replace(/^\/api/, '');
  const rangeRes = await app.inject({
    method: 'GET',
    url: streamPath,
    headers: { range: 'bytes=4-7' },
  });
  assert.equal(rangeRes.statusCode, 206);
  assert.equal(rangeRes.headers['content-type'], 'video/mp4');
  assert.equal(rangeRes.headers['x-content-type-options'], 'nosniff');
  assert.equal(rangeRes.headers['cache-control'], 'private, no-store');
  assert.equal(rangeRes.rawPayload.toString('ascii'), 'ftyp');

  // Token for file A cannot open file B
  const tokenParam = new URL(`http://localhost${streamPath}`).searchParams.get('t')!;
  const wrongFile = await app.inject({
    method: 'GET',
    url: `/files/${fileB.id}/stream?t=${encodeURIComponent(tokenParam)}`,
  });
  assert.equal(wrongFile.statusCode, 401);

  // Tampered token refused. The first character of the signature is changed: the last one carries two bits that mean nothing, so
  // another ending can spell the very same signature (one in 1,024 with 'aa'; red in the release check of 29 December).
  const signature = tokenParam.indexOf('.') + 1;
  const tampered = await app.inject({
    method: 'GET',
    url: `/files/${fileA.id}/stream?t=${encodeURIComponent(tokenParam.slice(0, signature) + (tokenParam[signature] === 'A' ? 'B' : 'A') + tokenParam.slice(signature + 1))}`,
  });
  assert.equal(tampered.statusCode, 401);

  // Expired token refused
  const expired = signFileStreamToken(member.userId, fileA.id, -1000);
  const expRes = await app.inject({
    method: 'GET',
    url: `/files/${fileA.id}/stream?t=${encodeURIComponent(expired.token)}`,
  });
  assert.equal(expRes.statusCode, 401);

  // User removed from workspace loses access even with unexpired token
  await superC.query(
    `DELETE FROM workspace_members WHERE workspace_id = $1 AND user_id = $2`,
    [owner.workspaceId, member.userId],
  );
  const revokedRes = await app.inject({
    method: 'GET',
    url: streamPath,
  });
  assert.equal(revokedRes.statusCode, 403);
});

test('permanent page deletion unlinks files & reclaims quota, and orphan sweeper removes only old unreferenced files', async () => {
  const owner = await setupUser(app, 'perm');
  const mp = buildMultipart('keep-and-delete.pdf', PDF_SAMPLE);
  const up = await app.inject({
    method: 'POST',
    url: `/pages/${owner.pageId}/files`,
    headers: { ...auth(owner.token), ...mp.headers },
    payload: mp.body,
  });
  assert.equal(up.statusCode, 200);
  const uploaded = JSON.parse(up.body) as { id: string; ext: string };
  const diskPath = filePath({ id: uploaded.id, ext: uploaded.ext });
  assert.equal(fs.existsSync(diskPath), true);

  // Trash then permanently delete page
  const trashRes = await app.inject({
    method: 'DELETE',
    url: `/pages/${owner.pageId}`,
    headers: auth(owner.token),
  });
  assert.equal(trashRes.statusCode, 200, trashRes.body);

  const permRes = await app.inject({
    method: 'DELETE',
    url: `/pages/${owner.pageId}/permanent`,
    headers: auth(owner.token),
  });
  assert.equal(permRes.statusCode, 200, permRes.body);
  assert.equal(fs.existsSync(diskPath), false, 'permanent page delete must unlink file bytes');
  const rowCount = await superC.query(`SELECT count(*)::int AS c FROM public.files WHERE id = $1`, [uploaded.id]);
  assert.equal(rowCount.rows[0].c, 0);

  // Orphan sweeper: referenced file (>1h old) kept, young orphan (<1h) kept, old orphan (>1h) removed
  const page2Res = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(owner.token),
    payload: { workspaceId: owner.workspaceId, title: 'Page 2' },
  });
  const page2 = JSON.parse(page2Res.body) as { id: string };
  const up2 = await app.inject({
    method: 'POST',
    url: `/pages/${page2.id}/files`,
    headers: { ...auth(owner.token), ...buildMultipart('ref.pdf', PDF_SAMPLE).headers },
    payload: buildMultipart('ref.pdf', PDF_SAMPLE).body,
  });
  assert.equal(up2.statusCode, 200);
  const refFile = JSON.parse(up2.body) as { id: string; ext: string };
  const refPath = filePath({ id: refFile.id, ext: refFile.ext });

  const oldOrphanPath = filePath({ id: crypto.randomUUID(), ext: 'pdf' });
  const youngOrphanPath = filePath({ id: crypto.randomUUID(), ext: 'pdf' });
  fs.writeFileSync(oldOrphanPath, PDF_SAMPLE);
  fs.writeFileSync(youngOrphanPath, PDF_SAMPLE);

  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  fs.utimesSync(refPath, twoHoursAgo, twoHoursAgo);
  fs.utimesSync(oldOrphanPath, twoHoursAgo, twoHoursAgo);

  const swept = await sweepOrphanFiles();
  assert.equal(fs.existsSync(oldOrphanPath), false, 'old orphan must be removed');
  assert.equal(fs.existsSync(youngOrphanPath), true, 'young orphan must not be removed');
  assert.equal(fs.existsSync(refPath), true, 'referenced file must not be removed');
  assert.ok(swept.removed >= 1);
});

test('a full disk and a disk that cannot be written are told apart, and leave neither a row nor a file behind', async () => {
  const owner = await setupUser(app, 'diskfull');
  const before = fs.readdirSync(tempDir).length;
  const upload = () => {
    const mp = buildMultipart('disk.pdf', PDF_SAMPLE);
    return app.inject({
      method: 'POST',
      url: `/pages/${owner.pageId}/files`,
      headers: { ...auth(owner.token), ...mp.headers },
      payload: mp.body,
    });
  };
  for (const [code, status, error] of [
    ['ENOSPC', 507, 'server storage full'],
    ['EIO', 500, 'file could not be stored'],
  ] as const) {
    const write = mock.method(fs.promises, 'writeFile', async () => {
      throw Object.assign(new Error('no'), { code });
    });
    try {
      const res = await upload();
      assert.equal(res.statusCode, status, res.body);
      assert.equal((JSON.parse(res.body) as { error: string }).error, error);
    } finally {
      write.mock.restore();
    }
  }
  assert.equal(fs.readdirSync(tempDir).length, before);
  const rows = await superC.query(`SELECT count(*)::int AS c FROM public.files WHERE page_id = $1`, [owner.pageId]);
  assert.equal(rows.rows[0].c, 0);

  // The file is written and then the database refuses its row (the id is taken): a plain 500, and the file is removed again.
  const first = await upload();
  assert.equal(first.statusCode, 200, first.body);
  const taken = JSON.parse(first.body) as { id: string; ext: string };
  fs.rmSync(filePath(taken));
  const id = mock.method(crypto, 'randomUUID', () => taken.id);
  const quiet = mock.method(console, 'error', () => {});
  try {
    const res = await upload();
    assert.equal(res.statusCode, 500, res.body);
    assert.ok(id.mock.callCount() > 0);
  } finally {
    id.mock.restore();
    quiet.mock.restore();
  }
  assert.equal(fs.existsSync(filePath(taken)), false);
});

for (const [what, table, folder, bytes, pathOf] of [
  ['files', 'files', 'FILE_DIR', PDF_SAMPLE, filePath],
  ['images', 'images', 'IMAGE_DIR', PNG_1X1, imagePath],
] as const) test(`deleting a page for good succeeds although one of its ${what} cannot be removed and another has an impossible name`, async (t) => {
  const savedDir = process.env[folder];
  process.env[folder] = tempDir;
  t.after(() => {
    if (savedDir === undefined) delete process.env[folder];
    else process.env[folder] = savedDir;
  });
  const owner = await setupUser(app, 'stuck');
  const stored: Array<{ id: string; ext: string }> = [];
  for (const name of ['stuck', 'odd', 'fine']) {
    const mp = buildMultipart(what === 'images' ? `${name}.png` : `${name}.pdf`, bytes);
    const res = await app.inject({
      method: 'POST',
      url: `/pages/${owner.pageId}/${what}`,
      headers: { ...auth(owner.token), ...mp.headers },
      payload: mp.body,
    });
    assert.equal(res.statusCode, 200, res.body);
    stored.push(JSON.parse(res.body) as { id: string; ext: string });
  }
  const [, odd, fine] = stored;
  for (const f of stored) f.ext ??= 'png';
  const paths = stored.map((f) => pathOf({ id: f.id, ext: f.ext }));
  for (const file of paths) assert.ok(fs.existsSync(file), file);
  await superC.query(`UPDATE public.${table} SET ext = '../x' WHERE id = $1`, [odd.id]);
  assert.equal((await app.inject({ method: 'DELETE', url: `/pages/${owner.pageId}`, headers: auth(owner.token) })).statusCode, 200);

  const remove = fs.promises.unlink.bind(fs.promises);
  const tried: string[] = [];
  const unlink = mock.method(fs.promises, 'unlink', async (target: fs.PathLike) => {
    tried.push(String(target));
    if (String(target) === paths[0]) throw Object.assign(new Error('no'), { code: 'EACCES' });
    return remove(target);
  });
  const errors: string[] = [];
  const log = mock.method(console, 'error', (line: string) => void errors.push(String(line)));
  try {
    const res = await app.inject({ method: 'DELETE', url: `/pages/${owner.pageId}/permanent`, headers: auth(owner.token) });
    assert.equal(res.statusCode, 200, res.body);
  } finally {
    unlink.mock.restore();
    log.mock.restore();
  }
  assert.deepEqual(tried.sort(), [paths[0], paths[2]].sort(), 'the impossible name is never turned into a path');
  assert.ok(errors.some((e) => e.includes(`${what.slice(0, -1)} unlink failed`) && e.includes('EACCES')), errors.join('\n'));
  assert.equal(fs.existsSync(paths[2]), false, `${fine.id} is removed`);
  const rows = await superC.query(`SELECT count(*)::int AS c FROM public.${table} WHERE id = ANY($1::text[])`, [stored.map((f) => f.id)]);
  assert.equal(rows.rows[0].c, 0);
});
