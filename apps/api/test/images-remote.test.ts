import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma } from '../src/db.ts';
import { MAX_UPLOAD_BYTES } from '../src/images/service.ts';
import {
  buildRequestOptions,
  DEFAULT_MAX_REMOTE_FETCHES_IN_FLIGHT,
  fetchRemoteImage,
  RemoteImageError,
  setAllowedTestImageOrigin,
  setRemoteFetcherForTest,
  setRemoteDnsLookupForTest,
  setRemoteFetchTimeoutForTest,
  setRemoteMaxInFlightForTest,
} from '../src/images/remote-fetch.ts';
import pg from 'pg';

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

const IMAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-images-remote-'));
process.env.IMAGE_DIR = IMAGE_DIR;

let PNG_BYTES: Buffer;

interface Actor {
  userId: string;
  token: string;
  workspaceId: string;
  pageId: string;
}

async function makeActor(app: ReturnType<typeof buildApp>, name: string): Promise<Actor> {
  const email = `imgrem${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}@example.com`;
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
  const page = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth,
    payload: { workspaceId: workspaces[0].id, title: `${name} page` },
  });
  assert.equal(page.statusCode, 200, `create page ${name}: ${page.body}`);
  return {
    userId: regBody.user.id,
    token,
    workspaceId: workspaces[0].id,
    pageId: (JSON.parse(page.body) as { id: string }).id,
  };
}

function postFromUrl(app: ReturnType<typeof buildApp>, pageId: string, token: string | null, payload: unknown) {
  return app.inject({
    method: 'POST',
    url: `/api/pages/${pageId}/images/from-url`,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      'content-type': 'application/json',
    },
    payload: JSON.stringify(payload),
  });
}

let app: ReturnType<typeof buildApp>;
let alice: Actor;
let bob: Actor;
let viewer: Actor;

let server: http.Server;
let serverOrigin: string;
let serverHandler: (req: http.IncomingMessage, res: http.ServerResponse) => void = (_req, res) => {
  res.statusCode = 404;
  res.end();
};

before(async () => {
  PNG_BYTES = await sharp({
    create: { width: 4, height: 4, channels: 3, background: { r: 10, g: 20, b: 30 } },
  })
    .png({ compressionLevel: 9 })
    .toBuffer();

  app = buildApp();
  alice = await makeActor(app, 'Remote Alice');
  bob = await makeActor(app, 'Remote Bob');
  viewer = await makeActor(app, 'Remote Viewer');

  const superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  try {
    await superC.query(
      `INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
       VALUES ($1, $2, 'viewer', (now() AT TIME ZONE 'UTC'))`,
      [alice.workspaceId, viewer.userId],
    );
  } finally {
    await superC.end();
  }

  server = http.createServer((req, res) => serverHandler(req, res));
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  serverOrigin = `http://127.0.0.1:${addr.port}`;
});

afterEach(() => {
  setRemoteFetcherForTest(null);
  setAllowedTestImageOrigin(null);
  setRemoteFetchTimeoutForTest(null);
  setRemoteDnsLookupForTest(null);
  setRemoteMaxInFlightForTest(DEFAULT_MAX_REMOTE_FETCHES_IN_FLIGHT);
  serverHandler = (_req, res) => {
    res.statusCode = 404;
    res.end();
  };
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await app?.close();
  await appAuthPrisma.$disconnect();
  fs.rmSync(IMAGE_DIR, { recursive: true, force: true });
});

test('1. unauthenticated request returns 401 and makes no fetch', async () => {
  let called = false;
  setRemoteFetcherForTest(async () => {
    called = true;
    return PNG_BYTES;
  });
  const res = await postFromUrl(app, alice.pageId, null, { url: 'https://example.com/a.png' });
  assert.equal(res.statusCode, 401);
  assert.equal(called, false);
});

test('2. user without write access returns 403 and makes no fetch; foreign tenant returns 404', async () => {
  let called = false;
  setRemoteFetcherForTest(async () => {
    called = true;
    return PNG_BYTES;
  });

  const viewerRes = await postFromUrl(app, alice.pageId, viewer.token, { url: 'https://example.com/a.png' });
  assert.equal(viewerRes.statusCode, 403);
  assert.equal(called, false);

  const foreignRes = await postFromUrl(app, alice.pageId, bob.token, { url: 'https://example.com/a.png' });
  assert.equal(foreignRes.statusCode, 404);
  assert.equal(called, false);
});

test('3. invalid request bodies return 400', async () => {
  for (const bad of [{}, { url: 123 }, [], null]) {
    const res = await postFromUrl(app, alice.pageId, alice.token, bad);
    assert.equal(res.statusCode, 400);
  }
  for (const badUrl of ['', 'not-a-url', 'https://example.com/a b.png', 'https://example.com/' + 'a'.repeat(2040)]) {
    const res = await postFromUrl(app, alice.pageId, alice.token, { url: badUrl });
    assert.equal(res.statusCode, 400);
  }
});

test('4. SSRF guard blocks private IPs, localhost, http, and credentials without making any request', async () => {
  const blockedUrls = [
    'https://127.0.0.1/a.png',
    'https://localhost/a.png',
    'https://10.0.0.1/a.png',
    'https://169.254.169.254/latest/meta-data/',
    'https://[::1]/a.png',
    'http://example.com/a.png',
    'https://user:pass@example.com/a.png',
    'https://example.com:8080/a.png',
    'https://example.com:22/a.png',
  ];
  for (const url of blockedUrls) {
    const res = await postFromUrl(app, alice.pageId, alice.token, { url });
    assert.equal(res.statusCode, 400, `expected 400 for ${url}, got ${res.statusCode}: ${res.body}`);
    assert.deepEqual(JSON.parse(res.body), { error: 'url not allowed' });
  }
});

test('5. redirect to a private address is blocked', async () => {
  setAllowedTestImageOrigin(serverOrigin);
  serverHandler = (_req, res) => {
    res.writeHead(302, { Location: 'https://10.0.0.1/secret.png' });
    res.end();
  };
  const res = await postFromUrl(app, alice.pageId, alice.token, { url: `${serverOrigin}/redir.png` });
  assert.equal(res.statusCode, 400);
  assert.deepEqual(JSON.parse(res.body), { error: 'url not allowed' });
});

test('6. redirect edge cases: missing Location (502), invalid Location (400), >3 redirects (502), 1 valid redirect (200)', async () => {
  setAllowedTestImageOrigin(serverOrigin);

  // Missing Location
  serverHandler = (_req, res) => {
    res.writeHead(302);
    res.end();
  };
  const missingLoc = await postFromUrl(app, alice.pageId, alice.token, { url: `${serverOrigin}/missing` });
  assert.equal(missingLoc.statusCode, 502);

  // Invalid Location
  serverHandler = (_req, res) => {
    res.writeHead(302, { Location: 'http://[::1' });
    res.end();
  };
  const invalidLoc = await postFromUrl(app, alice.pageId, alice.token, { url: `${serverOrigin}/badloc` });
  assert.equal(invalidLoc.statusCode, 400);

  // >3 redirects
  serverHandler = (_req, res) => {
    res.writeHead(302, { Location: '/loop' });
    res.end();
  };
  const tooMany = await postFromUrl(app, alice.pageId, alice.token, { url: `${serverOrigin}/loop` });
  assert.equal(tooMany.statusCode, 502);

  // 1 valid redirect -> 200
  serverHandler = (req, res) => {
    if (req.url === '/start') {
      res.writeHead(302, { Location: '/final.png' });
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'image/png' });
    res.end(PNG_BYTES);
  };
  const ok = await postFromUrl(app, alice.pageId, alice.token, { url: `${serverOrigin}/start` });
  assert.equal(ok.statusCode, 200, ok.body);
  const parsed = JSON.parse(ok.body) as { id: string; url: string };
  assert.equal(parsed.url, `/api/images/${parsed.id}`);
});

test('7. too large by Content-Length header and by streamed bytes return 413', async () => {
  setAllowedTestImageOrigin(serverOrigin);

  serverHandler = (_req, res) => {
    res.writeHead(200, { 'Content-Length': String(MAX_UPLOAD_BYTES + 1) });
    res.end();
  };
  const byHeader = await postFromUrl(app, alice.pageId, alice.token, { url: `${serverOrigin}/big-header.png` });
  assert.equal(byHeader.statusCode, 413);

  serverHandler = (_req, res) => {
    res.writeHead(200);
    const chunk = Buffer.alloc(1024 * 1024, 0x41);
    const totalChunks = Math.ceil((MAX_UPLOAD_BYTES + 1) / chunk.length);
    for (let i = 0; i < totalChunks; i++) {
      res.write(chunk);
    }
    res.end();
  };
  const byStream = await postFromUrl(app, alice.pageId, alice.token, { url: `${serverOrigin}/big-stream.png` });
  assert.equal(byStream.statusCode, 413);
});

test('8. timeout returns 504', async () => {
  setAllowedTestImageOrigin(serverOrigin);
  setRemoteFetchTimeoutForTest(60);

  serverHandler = (_req, res) => {
    const t = setTimeout(() => {
      if (!res.writableEnded) res.end();
    }, 500);
    t.unref();
  };
  const res = await postFromUrl(app, alice.pageId, alice.token, { url: `${serverOrigin}/slow.png` });
  assert.equal(res.statusCode, 504);
});

test('9. bad upstream status and connection drop return 502', async () => {
  setAllowedTestImageOrigin(serverOrigin);

  serverHandler = (_req, res) => {
    res.writeHead(404);
    res.end('not found');
  };
  const badStatus = await postFromUrl(app, alice.pageId, alice.token, { url: `${serverOrigin}/404.png` });
  assert.equal(badStatus.statusCode, 502);

  serverHandler = (req) => {
    req.socket.destroy();
  };
  const dropped = await postFromUrl(app, alice.pageId, alice.token, { url: `${serverOrigin}/drop.png` });
  assert.equal(dropped.statusCode, 502);
});

test('10. non-image bytes return 415; valid PNG via test fetcher returns 200 and serves image', async () => {
  setRemoteFetcherForTest(async () => Buffer.from('<html>not an image</html>'));
  const badBytes = await postFromUrl(app, alice.pageId, alice.token, { url: 'https://example.com/fake.png' });
  assert.equal(badBytes.statusCode, 415);

  setRemoteFetcherForTest(async () => PNG_BYTES);
  const ok = await postFromUrl(app, alice.pageId, alice.token, { url: 'https://example.com/real.png' });
  assert.equal(ok.statusCode, 200, ok.body);
  const { id, url } = JSON.parse(ok.body) as { id: string; url: string };
  assert.equal(url, `/api/images/${id}`);

  const fetched = await app.inject({
    method: 'GET',
    url,
    headers: { authorization: `Bearer ${alice.token}` },
  });
  assert.equal(fetched.statusCode, 200);
  assert.equal(fetched.headers['content-type'], 'image/png');
});

test('11. buildRequestOptions handles https hostname, https IP-literal, and http targets', async () => {
  const httpsHostTarget = {
    url: new URL('https://example.com/img.png?v=1'),
    pinnedAddress: '93.184.216.34',
    pinnedFamily: 4 as const,
  };
  const httpsHostOpts = buildRequestOptions(httpsHostTarget, 5000);
  assert.equal(httpsHostOpts.protocol, 'https:');
  assert.equal(httpsHostOpts.hostname, 'example.com');
  assert.equal(httpsHostOpts.port, undefined);
  assert.equal(httpsHostOpts.path, '/img.png?v=1');
  assert.equal(httpsHostOpts.method, 'GET');
  assert.deepEqual(httpsHostOpts.headers, { Host: 'example.com' });
  assert.equal(httpsHostOpts.timeout, 5000);
  assert.equal(httpsHostOpts.autoSelectFamily, false);
  assert.equal(httpsHostOpts.servername, 'example.com');
  const answer = await new Promise((resolve) => httpsHostOpts.lookup!('another.example', {}, (...got) => resolve(got)));
  assert.deepEqual(answer, [null, '93.184.216.34', 4]);

  const httpsIpOpts = buildRequestOptions(
    {
      url: new URL('https://[2001:db8::1]:8443/a.png'),
      pinnedAddress: '2001:db8::1',
      pinnedFamily: 6,
    },
    3000,
  );
  assert.equal(httpsIpOpts.hostname, '2001:db8::1');
  assert.equal(httpsIpOpts.port, '8443');
  assert.equal('servername' in httpsIpOpts, false);

  const httpHostOpts = buildRequestOptions(
    {
      url: new URL('http://example.com/a.png'),
      pinnedAddress: '93.184.216.34',
      pinnedFamily: 4,
    },
    1000,
  );
  assert.equal(httpHostOpts.protocol, 'http:');
  assert.equal('servername' in httpHostOpts, false);
});

test('12. https transport error, mid-body response error, and trickling hard-timer timeout', async () => {
  const httpsOrigin = serverOrigin.replace(/^http:/, 'https:');
  setAllowedTestImageOrigin(httpsOrigin);
  await assert.rejects(
    () => fetchRemoteImage(`${httpsOrigin}/tls-fail.png`),
    (err: unknown) => err instanceof RemoteImageError && err.code === 'fetch_failed',
  );

  setAllowedTestImageOrigin(serverOrigin);
  serverHandler = (req, res) => {
    res.writeHead(200, { 'Content-Type': 'image/png' });
    res.write(Buffer.from([0x89, 0x50]), () => {
      req.socket.destroy();
    });
  };
  const midDrop = await postFromUrl(app, alice.pageId, alice.token, { url: `${serverOrigin}/mid-drop.png` });
  assert.equal(midDrop.statusCode, 502);

  setRemoteFetchTimeoutForTest(60);
  serverHandler = (req, res) => {
    res.writeHead(200, { 'Content-Type': 'image/png' });
    const iv = setInterval(() => {
      if (!res.writableEnded) res.write(Buffer.from([0x89]));
    }, 20);
    iv.unref();
    const stop = () => clearInterval(iv);
    req.on('close', stop);
    res.on('close', stop);
  };
  const trickleRes = await postFromUrl(app, alice.pageId, alice.token, { url: `${serverOrigin}/trickle.png` });
  assert.equal(trickleRes.statusCode, 504);
});

test('13. remainingMs <= 0 timeout and remaining validateTarget edge cases', async () => {
  setAllowedTestImageOrigin('https://127.0.0.1');
  setRemoteFetchTimeoutForTest(0);
  await assert.rejects(
    () => fetchRemoteImage('https://127.0.0.1/a.png'),
    (err: unknown) => err instanceof RemoteImageError && err.code === 'timeout',
  );

  setRemoteFetchTimeoutForTest(-10);
  await assert.rejects(
    () => fetchRemoteImage('https://127.0.0.1/a.png'),
    (err: unknown) => err instanceof RemoteImageError && err.code === 'timeout',
  );

  await assert.rejects(
    () => fetchRemoteImage(123 as unknown as string),
    (err: unknown) => err instanceof RemoteImageError && err.code === 'invalid_url',
  );

  setAllowedTestImageOrigin('https://localhost');
  await assert.rejects(
    () => fetchRemoteImage('https://localhost/a.png'),
    (err: unknown) => err instanceof RemoteImageError && err.code === 'blocked',
  );

  await assert.rejects(
    () => fetchRemoteImage('https://:pass@example.com/a.png'),
    (err: unknown) => err instanceof RemoteImageError && err.code === 'blocked',
  );
});

test('14. missing Content-Length (chunked) and redirect without string Location', async () => {
  setAllowedTestImageOrigin(serverOrigin);

  serverHandler = (_req, res) => {
    // No Content-Length (chunked): Number(undefined) is NaN, so the size pre-check is skipped
    // and the byte cap is enforced while streaming.
    res.writeHead(200, { 'Content-Type': 'image/png' });
    res.write(PNG_BYTES.subarray(0, 4));
    res.end(PNG_BYTES.subarray(4));
  };
  const nonNumericCl = await postFromUrl(app, alice.pageId, alice.token, {
    url: `${serverOrigin}/non-numeric-cl.png`,
  });
  assert.equal(nonNumericCl.statusCode, 200, nonNumericCl.body);

  serverHandler = (_req, res) => {
    res.writeHead(302);
    res.end();
  };
  const noLocRedirect = await postFromUrl(app, alice.pageId, alice.token, {
    url: `${serverOrigin}/no-location-redir.png`,
  });
  assert.equal(noLocRedirect.statusCode, 502);
});

test('15. a stalled DNS lookup counts against the total deadline and times out', async () => {
  setRemoteDnsLookupForTest(() => new Promise(() => {}));
  setRemoteFetchTimeoutForTest(50);
  await assert.rejects(
    () => fetchRemoteImage('https://example.com/a.png'),
    (err: unknown) => err instanceof RemoteImageError && err.code === 'timeout',
  );
});

test('16. downloads over the global in-flight cap are refused with 503', async () => {
  setRemoteMaxInFlightForTest(0);
  await assert.rejects(
    () => fetchRemoteImage('https://example.com/a.png'),
    (err: unknown) => err instanceof RemoteImageError && err.code === 'busy',
  );
  const res = await postFromUrl(app, alice.pageId, alice.token, { url: 'https://example.com/a.png' });
  assert.equal(res.statusCode, 503, res.body);
});
