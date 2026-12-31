// Jotbury — regression tests for the link-preview findings of the 2026-11-24 security audit.
//
//  WH-11  the preview cache is per workspace, so one tenant cannot learn that another previewed a URL.
//  WH-05  stored preview images are bounded: a disk cap (old files are pruned first), and a daily budget of new
//         images per workspace, so an editor cannot fill the disk shared by every tenant.

import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { setTestAllowedPreviewOrigin } from '../src/linkpreview/ssrf.ts';
import { resetLinkPreviewImageStateForTest } from '../src/linkpreview/service.ts';
import { resetLinkPreviewWorkspaceLimitsForTest } from '../src/routes/link-preview.ts';

type App = ReturnType<typeof buildApp>;

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

let app: App;
let server: http.Server;
let baseUrl: string;
let pageHits = 0;
let tempDir: string;
const saved: Record<string, string | undefined> = {};

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

/** A valid PNG whose bytes (and so its hash) differ per n; trailing bytes after the image are ignored by decoders. */
function uniquePng(n: number, padding = 1000): Buffer {
  return Buffer.concat([PNG_1X1, Buffer.from(`pad-${n}-`.padEnd(padding, 'x'))]);
}

async function setupUser(label: string) {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email: `audit-lp-${label}-${uniq}@example.com`, password: 'password123', name: `LP ${label}` },
  });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = JSON.parse(reg.body) as { accessToken: string };
  const ws = JSON.parse((await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) })).body) as Array<{
    id: string;
  }>;
  return { token: body.accessToken, workspaceId: ws[0].id };
}

async function preview(user: { token: string; workspaceId: string }, url: string) {
  const res = await app.inject({
    method: 'POST',
    url: '/link-preview',
    headers: auth(user.token),
    payload: { workspaceId: user.workspaceId, url },
  });
  assert.equal(res.statusCode, 200, res.body);
  return JSON.parse(res.body) as { cached: boolean; image: string; title: string };
}

function previewFiles(): string[] {
  const dir = path.join(tempDir, 'previews');
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
}

before(async () => {
  for (const k of ['FILE_DIR', 'LINK_PREVIEW_CACHE_MAX_BYTES', 'LINK_PREVIEW_WS_IMAGES_PER_DAY', 'LINK_PREVIEW_WS_RATE_MAX']) {
    saved[k] = process.env[k];
  }
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-audit-lp-'));
  process.env.FILE_DIR = tempDir;
  process.env.LINK_PREVIEW_WS_RATE_MAX = '1000';
  server = http.createServer((req, res) => {
    const m = /^\/img\/(\d+)\.png$/.exec(req.url ?? '');
    if (m) {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(uniquePng(Number(m[1])));
      return;
    }
    const p = /^\/page\/(\d+)/.exec(req.url ?? '');
    if (p) {
      pageHits++;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        `<!doctype html><html><head><title>Page ${p[1]}</title><meta property="og:image" content="${baseUrl}/img/${p[1]}.png"></head></html>`,
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  app = buildApp();
  await app.ready();
});

after(async () => {
  setTestAllowedPreviewOrigin(null);
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await app?.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(tempDir, { recursive: true, force: true });
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

test('WH-11: a preview cached for one workspace is not reported as cached to another', async () => {
  resetLinkPreviewWorkspaceLimitsForTest();
  resetLinkPreviewImageStateForTest();
  setTestAllowedPreviewOrigin(baseUrl);
  const a = await setupUser('wh11-a');
  const b = await setupUser('wh11-b');
  const url = `${baseUrl}/page/${Date.now()}`;

  const first = await preview(a, url);
  assert.equal(first.cached, false);
  const again = await preview(a, url);
  assert.equal(again.cached, true, 'the same workspace still gets its cache');

  const hitsBefore = pageHits;
  const other = await preview(b, url);
  assert.equal(other.cached, false, 'another workspace learns nothing about the first preview');
  assert.equal(pageHits, hitsBefore + 1, 'the other workspace fetched the page itself');
});

test('WH-05: preview images stop at the disk cap, old ones are pruned first, and a workspace has a daily budget', async () => {
  resetLinkPreviewWorkspaceLimitsForTest();
  setTestAllowedPreviewOrigin(baseUrl);

  // Cap: room for two ~1.1 KB images.
  process.env.LINK_PREVIEW_CACHE_MAX_BYTES = '2500';
  process.env.LINK_PREVIEW_WS_IMAGES_PER_DAY = '1000';
  for (const f of previewFiles()) fs.rmSync(path.join(tempDir, 'previews', f));
  resetLinkPreviewImageStateForTest();
  const user = await setupUser('wh05');
  const stamp = Date.now();

  const one = await preview(user, `${baseUrl}/page/${stamp}1`);
  const two = await preview(user, `${baseUrl}/page/${stamp}2`);
  assert.match(one.image, /^\/api\/link-preview\/image\//);
  assert.match(two.image, /^\/api\/link-preview\/image\//);
  assert.equal(previewFiles().length, 2);

  const three = await preview(user, `${baseUrl}/page/${stamp}3`);
  assert.equal(three.title, `Page ${stamp}3`, 'the preview itself still works');
  assert.equal(three.image, '', 'the cap is full: no new image is stored');
  assert.equal(previewFiles().length, 2, 'nothing was written past the cap');

  // Old files are pruned to make room.
  const dir = path.join(tempDir, 'previews');
  const longAgo = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000);
  for (const f of previewFiles()) fs.utimesSync(path.join(dir, f), longAgo, longAgo);
  resetLinkPreviewImageStateForTest();
  const four = await preview(user, `${baseUrl}/page/${stamp}4`);
  assert.match(four.image, /^\/api\/link-preview\/image\//, 'room was made by pruning old files');
  assert.ok(previewFiles().length <= 2, 'the folder stayed within the cap');

  // Daily budget per workspace, whatever the disk cap.
  process.env.LINK_PREVIEW_CACHE_MAX_BYTES = String(10 * 1024 * 1024);
  process.env.LINK_PREVIEW_WS_IMAGES_PER_DAY = '2';
  resetLinkPreviewImageStateForTest();
  const busy = await setupUser('wh05-busy');
  const s2 = Date.now() + 1000;
  assert.match((await preview(busy, `${baseUrl}/page/${s2}1`)).image, /^\/api\/link-preview\/image\//);
  assert.match((await preview(busy, `${baseUrl}/page/${s2}2`)).image, /^\/api\/link-preview\/image\//);
  assert.equal((await preview(busy, `${baseUrl}/page/${s2}3`)).image, '', 'the workspace used up its daily images');
  const other = await setupUser('wh05-other');
  assert.match((await preview(other, `${baseUrl}/page/${s2}4`)).image, /^\/api\/link-preview\/image\//, 'another workspace is unaffected');
});

test('WH-05: a preview image that appears between the check and the write is fine; any other write error just drops the image', async () => {
  resetLinkPreviewWorkspaceLimitsForTest();
  resetLinkPreviewImageStateForTest();
  setTestAllowedPreviewOrigin(baseUrl);
  delete process.env.LINK_PREVIEW_CACHE_MAX_BYTES;
  delete process.env.LINK_PREVIEW_WS_IMAGES_PER_DAY;
  const user = await setupUser('wh05-race');
  const stamp = Date.now() + 5000;

  // Another request wrote the same image first: the write reports EEXIST, which is not an error.
  const exists = mock.method(fs.promises, 'writeFile', async () => {
    throw Object.assign(new Error('file exists'), { code: 'EEXIST' });
  });
  try {
    const raced = await preview(user, `${baseUrl}/page/${stamp}1`);
    assert.match(raced.image, /^\/api\/link-preview\/image\//, 'the image reference is still returned');
  } finally {
    exists.mock.restore();
  }

  // Any other failure to write: the preview still answers, without an image.
  const denied = mock.method(fs.promises, 'writeFile', async () => {
    throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
  });
  try {
    const failed = await preview(user, `${baseUrl}/page/${stamp}2`);
    assert.equal(failed.image, '');
    assert.equal(failed.title, `Page ${stamp}2`);
  } finally {
    denied.mock.restore();
  }
});
