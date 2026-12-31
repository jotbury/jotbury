import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { parseHeadMetadata } from '../src/linkpreview/html.ts';
import {
  PreviewTimeoutError,
  isBlockedIp,
  setTestAllowedPreviewOrigin,
  withDeadline,
} from '../src/linkpreview/ssrf.ts';
import {
  getLinkPreviewBucketCountForTest,
  resetLinkPreviewWorkspaceLimitsForTest,
} from '../src/routes/link-preview.ts';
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

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

type App = ReturnType<typeof buildApp>;

async function setupUser(app: App, label: string) {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `s4lp-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `LP ${label}` },
  });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const wsRes = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) });
  const ws = JSON.parse(wsRes.body) as { id: string }[];
  return { userId: body.user.id, token: body.accessToken, workspaceId: ws[0].id };
}

let app: App;
let superC: pg.Client;
let server: http.Server;
let baseUrl: string;
let hitCount = 0;
let tempDir: string;
let savedFileDir: string | undefined;

before(async () => {
  savedFileDir = process.env.FILE_DIR;
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-s4-lp-'));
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

  server = http.createServer((req, res) => {
    if (req.url?.startsWith('/ok-with-private-img')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        '<!doctype html><html><head>' +
          '<title>Private Img</title>' +
          '<meta property="og:image" content="http://169.254.169.254/latest/meta-data/">' +
          '</head></html>',
      );
      return;
    }
    if (req.url?.startsWith('/ok-with-bad-img')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        `<!doctype html><html><head><title>Bad Img</title><meta property="og:image" content="${baseUrl}/non-html"></head></html>`,
      );
      return;
    }
    if (req.url?.startsWith('/ok-with-big-img')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        `<!doctype html><html><head><title>Big Img</title><meta property="og:image" content="${baseUrl}/oversize-img.png"></head></html>`,
      );
      return;
    }
    if (req.url?.startsWith('/ok')) {
      hitCount++;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        '<!doctype html><html><head>' +
          '<title>Fallback Title</title>' +
          '<meta property="og:title" content="Jotbury &amp; Co">' +
          '<meta property="og:description" content="Self-hosted notes">' +
          `<meta property="og:image" content="${baseUrl}/thumb.png">` +
          '<meta property="og:site_name" content="JotburySite">' +
          '<link rel="icon" href="/favicon.ico">' +
          '</head><body><p>Hello</p></body></html>',
      );
      return;
    }
    if (req.url === '/thumb.png') {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(PNG_1X1);
      return;
    }
    if (req.url === '/oversize-img.png') {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(Buffer.concat([PNG_1X1, Buffer.alloc(1_100_000, 0x00)]));
      return;
    }
    if (req.url === '/redirect-private') {
      res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
      return;
    }
    if (req.url === '/non-html') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    if (req.url === '/oversize') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('a'.repeat(1_100_000));
      return;
    }
    if (req.url === '/slow') {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end('<html><head><title>Late</title></head></html>');
        }
      }, 6000);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;

  app = buildApp();
  await app.ready();
});

after(async () => {
  setTestAllowedPreviewOrigin(null);
  if (savedFileDir === undefined) delete process.env.FILE_DIR;
  else process.env.FILE_DIR = savedFileDir;
  fs.rmSync(tempDir, { recursive: true, force: true });
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await app?.close();
  await superC?.end();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
});

test('parseHeadMetadata is linear-time on pathological script, style, and unclosed meta inputs', () => {
  const scriptsHtml = `<html><head>${'<script></script>'.repeat(50_000)}<title>Ok</title></head></html>`;
  const stylesHtml = `<html><head>${'<style></style>'.repeat(50_000)}<title>Ok2</title></head></html>`;
  const unclosedMetaHtml = `<html><head>${'<meta '.repeat(5_000)}<meta property="og:title" content="Found"></head></html>`;

  for (const html of [scriptsHtml, stylesHtml, unclosedMetaHtml]) {
    const start = performance.now();
    parseHeadMetadata(html, 'https://example.com');
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 500, `parseHeadMetadata took ${elapsed.toFixed(1)} ms (must be < 500 ms)`);
  }

  const normal = parseHeadMetadata(
    '<html><head><SCRIPT>var x=1;</SCRIPT><TITLE>Hello &amp; World</TITLE><meta property="og:description" content="Desc"></head></html>',
    'https://example.com/page',
  );
  assert.equal(normal.title, 'Hello & World');
  assert.equal(normal.description, 'Desc');
});

test('isBlockedIp allowlist blocks all non-global/excluded IPv6 and reserved IPv4 ranges', () => {
  const blocked = [
    '0.0.0.0',
    '10.0.0.1',
    '100.64.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '192.0.0.1',
    '192.0.2.1',
    '192.88.99.1',
    '192.168.1.1',
    '198.18.0.1',
    '198.51.100.1',
    '203.0.113.1',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
    '::ffff:10.0.0.1',
    '::ffff:0:127.0.0.1',
    '0:0:0:0:0:ffff:7f00:1',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'fec0::1',
    'ff02::1',
    '64:ff9b::7f00:1',
    '64:ff9b:1::1',
    '100::1',
    '2001::1',
    '2001:20::1',
    '2001:db8::1',
    '2002:7f00:1::1',
    '2002:c0a8:1::1',
    '3fff::1',
    '3fff:fff::1',
  ];
  for (const ip of blocked) {
    assert.equal(isBlockedIp(ip), true, `${ip} must be blocked`);
  }

  const allowed = [
    '93.184.216.34',
    '2606:2800:220:1:248:1893:25c8:1946',
    '2001:4860:4860::8888',
    '2002:5db8:d822::1',
    '::ffff:93.184.216.34',
  ];
  for (const ip of allowed) {
    assert.equal(isBlockedIp(ip), false, `${ip} must be allowed`);
  }
});

test('withDeadline rejects with PreviewTimeoutError on a never-resolving promise', async () => {
  const never = new Promise<string>(() => {});
  await assert.rejects(
    () => withDeadline(never, 20),
    (err: unknown) => err instanceof PreviewTimeoutError,
  );
});

test('SSRF guard, auth/role guards, and bounded workspace buckets enforce authorization before rate limiting', async () => {
  resetLinkPreviewWorkspaceLimitsForTest();
  const owner = await setupUser(app, 'ssrf');
  const viewer = await setupUser(app, 'viewer');
  const outsider = await setupUser(app, 'outsider');
  await superC.query(
    `INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES ($1, $2, 'viewer', now())`,
    [owner.workspaceId, viewer.userId],
  );

  // Unauthenticated
  const u = await app.inject({
    method: 'POST',
    url: '/link-preview',
    payload: { workspaceId: owner.workspaceId, url: `${baseUrl}/ok` },
  });
  assert.equal(u.statusCode, 401);
  assert.equal(getLinkPreviewBucketCountForTest(), 0);

  // Viewer refused without touching buckets
  const v = await app.inject({
    method: 'POST',
    url: '/link-preview',
    headers: auth(viewer.token),
    payload: { workspaceId: owner.workspaceId, url: `${baseUrl}/ok` },
  });
  assert.equal(v.statusCode, 403);
  assert.equal(getLinkPreviewBucketCountForTest(), 0);

  // Non-member refused without touching buckets or exhausting quota
  const savedLimit = process.env.LINK_PREVIEW_WS_RATE_MAX;
  process.env.LINK_PREVIEW_WS_RATE_MAX = '1';
  try {
    const out = await app.inject({
      method: 'POST',
      url: '/link-preview',
      headers: auth(outsider.token),
      payload: { workspaceId: owner.workspaceId, url: `${baseUrl}/ok` },
    });
    assert.equal(out.statusCode, 404);
    assert.equal(getLinkPreviewBucketCountForTest(), 0);

    // Loopback refused with generic 422 when test override is not active
    setTestAllowedPreviewOrigin(null);
    const blocked = await app.inject({
      method: 'POST',
      url: '/link-preview',
      headers: auth(owner.token),
      payload: { workspaceId: owner.workspaceId, url: `${baseUrl}/ok` },
    });
    assert.equal(blocked.statusCode, 422, blocked.body);
    assert.deepEqual(JSON.parse(blocked.body), { error: 'could not fetch a preview for this link' });
  } finally {
    if (savedLimit === undefined) delete process.env.LINK_PREVIEW_WS_RATE_MAX;
    else process.env.LINK_PREVIEW_WS_RATE_MAX = savedLimit;
  }
});

test('link-preview caches thumbnail locally, serves same-origin image route, and returns identical 422 for all fetch failures', async () => {
  resetLinkPreviewWorkspaceLimitsForTest();
  const owner = await setupUser(app, 'fetch');
  setTestAllowedPreviewOrigin(baseUrl);
  try {
    hitCount = 0;
    const url = `${baseUrl}/ok?q=${Date.now()}`;
    const res1 = await app.inject({
      method: 'POST',
      url: '/link-preview',
      headers: auth(owner.token),
      payload: { workspaceId: owner.workspaceId, url },
    });
    assert.equal(res1.statusCode, 200, res1.body);
    const p1 = JSON.parse(res1.body) as {
      title: string;
      description: string;
      image: string;
      siteName: string;
      cached: boolean;
    };
    assert.equal(p1.title, 'Jotbury & Co');
    assert.equal(p1.description, 'Self-hosted notes');
    assert.match(p1.image, /^\/api\/link-preview\/image\/[0-9a-f]{64}$/);
    assert.equal(p1.siteName, 'JotburySite');
    assert.equal(p1.cached, false);
    assert.equal(hitCount, 1);

    // Stored image route enforces auth & hash format and serves verified image
    const imgUnauth = await app.inject({ method: 'GET', url: p1.image });
    assert.equal(imgUnauth.statusCode, 401);

    const imgBadHash = await app.inject({
      method: 'GET',
      url: '/link-preview/image/not-a-hash',
      headers: auth(owner.token),
    });
    assert.equal(imgBadHash.statusCode, 400);

    const imgOk = await app.inject({
      method: 'GET',
      url: p1.image,
      headers: auth(owner.token),
    });
    assert.equal(imgOk.statusCode, 200);
    assert.equal(imgOk.headers['content-type'], 'image/png');
    assert.equal(imgOk.headers['x-content-type-options'], 'nosniff');
    assert.deepEqual(imgOk.rawPayload, PNG_1X1);

    // Cache hit preserves same-origin image path
    const res2 = await app.inject({
      method: 'POST',
      url: '/link-preview',
      headers: auth(owner.token),
      payload: { workspaceId: owner.workspaceId, url },
    });
    assert.equal(res2.statusCode, 200);
    const p2 = JSON.parse(res2.body) as { cached: boolean; image: string };
    assert.equal(p2.cached, true);
    assert.equal(p2.image, p1.image);
    assert.equal(hitCount, 1);

    // Private, wrong-type, and oversize og:image yield no image (but preview still succeeds)
    for (const pathSuffix of ['/ok-with-private-img', '/ok-with-bad-img', '/ok-with-big-img']) {
      const r = await app.inject({
        method: 'POST',
        url: '/link-preview',
        headers: auth(owner.token),
        payload: { workspaceId: owner.workspaceId, url: `${baseUrl}${pathSuffix}?t=${Date.now()}` },
      });
      assert.equal(r.statusCode, 200, r.body);
      assert.equal((JSON.parse(r.body) as { image: string }).image, '');
    }

    // All fetch failures return identical 422 status and body (no network oracle)
    const failurePaths = ['/redirect-private', '/non-html', '/oversize', '/slow', '/does-not-exist'];
    const bodies = new Set<string>();
    for (const fp of failurePaths) {
      const r = await app.inject({
        method: 'POST',
        url: '/link-preview',
        headers: auth(owner.token),
        payload: { workspaceId: owner.workspaceId, url: `${baseUrl}${fp}` },
      });
      assert.equal(r.statusCode, 422, `${fp} must return 422, got ${r.statusCode}`);
      assert.deepEqual(JSON.parse(r.body), { error: 'could not fetch a preview for this link' });
      bodies.add(r.body);
    }
    assert.equal(bodies.size, 1);

    // Malformed input still returns 400
    const badInput = await app.inject({
      method: 'POST',
      url: '/link-preview',
      headers: auth(owner.token),
      payload: { workspaceId: owner.workspaceId, url: 'ftp://example.com/file' },
    });
    assert.equal(badInput.statusCode, 400);

    // Per-workspace rate limit
    resetLinkPreviewWorkspaceLimitsForTest();
    const savedLimit = process.env.LINK_PREVIEW_WS_RATE_MAX;
    process.env.LINK_PREVIEW_WS_RATE_MAX = '1';
    try {
      await app.inject({
        method: 'POST',
        url: '/link-preview',
        headers: auth(owner.token),
        payload: { workspaceId: owner.workspaceId, url },
      });
      const rl = await app.inject({
        method: 'POST',
        url: '/link-preview',
        headers: auth(owner.token),
        payload: { workspaceId: owner.workspaceId, url },
      });
      assert.equal(rl.statusCode, 429);
    } finally {
      if (savedLimit === undefined) delete process.env.LINK_PREVIEW_WS_RATE_MAX;
      else process.env.LINK_PREVIEW_WS_RATE_MAX = savedLimit;
    }
  } finally {
    setTestAllowedPreviewOrigin(null);
  }
});
