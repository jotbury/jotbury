// Jotbury — Stream QA3 adversarial integration tests for Outbound Webhook SSRF, Caps, Timeouts & Log Redaction.
//
// Probes:
//   - Full SSRF matrix: 127.0.0.1, ::1, 0.0.0.0, 10/8, 172.16/12, 192.168/16, 169.254.169.254,
//     fd00::/8, fe80::/10, 100.64/10, ::ffff:127.0.0.1, ::ffff:7f00:1, decimal 2130706433,
//     octal 0177.0.0.1, hex 0x7f.0.0.1, short 127.1, userinfo trick http://a@127.0.0.1,
//     IDN/punycode lookalikes
//   - Dangerous non-HTTP(S) port targets: 22, 25, 6379 (BUG)
//   - Redirect 301 to loopback, stubbed DNS resolving to private IP, DNS rebinding
//     (public first then private on re-resolve) & IP pinning
//   - 64 KB response body cap and 5 s delivery timeout
//   - Zero secret leakage in any captured log line or webhook_deliveries.last_error

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import {
  deliverHttpRequest,
  DELIVERY_TIMEOUT_MS,
  isBlockedIp,
  MAX_RESPONSE_BYTES,
  resolveAndValidateTarget,
  SsrfError,
} from '../src/webhooks/ssrf.ts';
import { processPendingDeliveries } from '../src/webhooks/worker.ts';

type App = ReturnType<typeof buildApp>;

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

const TEST_SECRET_KEY = crypto.randomBytes(32).toString('base64');

interface Actor {
  userId: string;
  email: string;
  jwt: string;
  workspaceId: string;
}

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

// Workspaces this file created: its delivery cleanup is scoped to them so it never wipes another tenant's rows in the shared test database.
const ownWorkspaceIds = new Set<string>();

async function registerActor(targetApp: App, label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `qa3ssrf-${label}-${uniq}@example.com`;
  const reg = await targetApp.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `QA3SSRF ${label}` },
  });
  assert.equal(reg.statusCode, 200, `register ${label}: ${reg.body}`);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const wsRes = await targetApp.inject({
    method: 'GET',
    url: '/workspaces',
    headers: auth(body.accessToken),
  });
  assert.equal(wsRes.statusCode, 200);
  const workspaces = JSON.parse(wsRes.body) as Array<{ id: string }>;
  for (const w of workspaces) ownWorkspaceIds.add(w.id);
  return {
    userId: body.user.id,
    email,
    jwt: body.accessToken,
    workspaceId: workspaces[0].id,
  };
}

interface LocalReceiver {
  port: number;
  url: string;
  received: Array<{ path: string; headers: http.IncomingHttpHeaders; body: string }>;
  setHandler: (fn: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void) => void;
  close: () => Promise<void>;
}

async function startLocalReceiver(): Promise<LocalReceiver> {
  const received: LocalReceiver['received'] = [];
  let customHandler: ((req: http.IncomingMessage, res: http.ServerResponse, body: string) => void) | null = null;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      received.push({ path: req.url ?? '/', headers: req.headers, body });
      if (customHandler) {
        customHandler(req, res, body);
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end('{"ok":true}');
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr !== null ? addr.port : 0;

  return {
    port,
    url: `http://127.0.0.1:${port}/hook`,
    received,
    setHandler: (fn) => {
      customHandler = fn;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

let app: App;
let superC: pg.Client;
let savedSecretKey: string | undefined;
let savedAllowHttp: string | undefined;
let savedAllowLoopback: string | undefined;
let savedAllowHosts: string | undefined;

before(async () => {
  savedSecretKey = process.env.WEBHOOK_SECRET_KEY;
  savedAllowHttp = process.env.WEBHOOK_ALLOW_HTTP;
  savedAllowLoopback = process.env.WEBHOOK_ALLOW_LOOPBACK_FOR_TEST;
  savedAllowHosts = process.env.WEBHOOK_ALLOW_HOSTS;

  process.env.WEBHOOK_SECRET_KEY = TEST_SECRET_KEY;
  delete process.env.WEBHOOK_ALLOW_HTTP;
  delete process.env.WEBHOOK_ALLOW_LOOPBACK_FOR_TEST;
  delete process.env.WEBHOOK_ALLOW_HOSTS;

  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
  await app.ready();
});

// The delivery claim is global across workspaces (batch of 10), so leftovers from earlier tests
// (or earlier test files) would be claimed first and starve this test's own deliveries.
beforeEach(async () => {
  await superC.query('DELETE FROM webhook_deliveries WHERE workspace_id = ANY($1::text[])', [[...ownWorkspaceIds]]);
});

after(async () => {
  if (savedSecretKey === undefined) delete process.env.WEBHOOK_SECRET_KEY;
  else process.env.WEBHOOK_SECRET_KEY = savedSecretKey;
  if (savedAllowHttp === undefined) delete process.env.WEBHOOK_ALLOW_HTTP;
  else process.env.WEBHOOK_ALLOW_HTTP = savedAllowHttp;
  if (savedAllowLoopback === undefined) delete process.env.WEBHOOK_ALLOW_LOOPBACK_FOR_TEST;
  else process.env.WEBHOOK_ALLOW_LOOPBACK_FOR_TEST = savedAllowLoopback;
  if (savedAllowHosts === undefined) delete process.env.WEBHOOK_ALLOW_HOSTS;
  else process.env.WEBHOOK_ALLOW_HOSTS = savedAllowHosts;

  await superC?.query('DELETE FROM webhook_deliveries WHERE workspace_id = ANY($1::text[])', [[...ownWorkspaceIds]]);
  await app?.close();
  await superC?.end();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

test('SSRF matrix rejects all reserved/private IPv4/IPv6, mapped, decimal/octal/hex/short literals, userinfo tricks, and IDN/punycode lookalikes', async () => {
  const owner = await registerActor(app, 'matrix');

  // Direct IP literal matrix via isBlockedIp.
  const blockedLiterals = [
    '127.0.0.1',
    '::1',
    '0.0.0.0',
    '10.0.0.1',
    '10.255.255.254',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.0.1',
    '192.168.255.254',
    '169.254.169.254',
    'fd00::1',
    'fd12:3456::1',
    'fe80::1',
    'fe80::1%lo0',
    '100.64.0.1',
    '100.127.255.254',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '2130706433',
    '0177.0.0.1',
    '0x7f.0.0.1',
    '127.1',
  ];
  for (const ip of blockedLiterals) {
    assert.equal(isBlockedIp(ip, false), true, `isBlockedIp must reject ${ip}`);
  }

  // Full URL matrix via resolveAndValidateTarget and POST /workspaces/:id/webhooks.
  const blockedUrls = [
    'https://127.0.0.1/hook',
    'https://[::1]/hook',
    'https://0.0.0.0/hook',
    'https://10.0.0.1/hook',
    'https://172.16.0.1/hook',
    'https://192.168.1.1/hook',
    'https://169.254.169.254/latest/meta-data/',
    'https://[fd00::1]/hook',
    'https://[fe80::1]/hook',
    'https://100.64.0.1/hook',
    'https://[::ffff:127.0.0.1]/hook',
    'https://[::ffff:7f00:1]/hook',
    'https://2130706433/hook',
    'https://0177.0.0.1/hook',
    'https://0x7f.0.0.1/hook',
    'https://127.1/hook',
    // Userinfo tricks (both http and https, private and public)
    'http://a@127.0.0.1/hook',
    'https://a@127.0.0.1/hook',
    'https://allowed.example.com@127.0.0.1/hook',
    'https://a:b@93.184.216.34/hook',
    // IDN / full-width / ideographic dot / percent-encoded dot lookalikes
    'https://127\u30020\u30020\u30021/hook',
    'https://\uff11\uff12\uff17.\uff10.\uff10.\uff11/hook',
    'https://127%2e0%2e0%2e1/hook',
    'https://\u24d0\u24d0.localhost/hook',
  ];

  for (const url of blockedUrls) {
    await assert.rejects(
      () => resolveAndValidateTarget(url, { allowLoopbackForTest: false }),
      SsrfError,
      `resolveAndValidateTarget must reject ${url}`,
    );

    const postRes = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/webhooks`,
      headers: auth(owner.jwt),
      payload: { url, events: ['page.create'] },
    });
    assert.equal(postRes.statusCode, 400, `POST webhook with ${url} must 400, got ${postRes.statusCode}: ${postRes.body}`);
  }

  // Punycode lookalike hostname resolving to loopback via stubbed DNS is also rejected.
  await assert.rejects(
    () =>
      resolveAndValidateTarget('https://localh\u043est.example/hook', {
        allowLoopbackForTest: false,
        dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
      }),
    SsrfError,
    'IDN/punycode lookalike resolving to loopback must be rejected',
  );
});

test('BUG: SSRF guard should reject dangerous non-HTTP(S) port targets (22, 25, 6379)', async () => {
  const publicDns = async () => [{ address: '93.184.216.34', family: 4 as const }];

  for (const port of [22, 25, 6379]) {
    const url = `https://hooks.example.com:${port}/hook`;
    await assert.rejects(
      () => resolveAndValidateTarget(url, { allowLoopbackForTest: false, dnsLookup: publicDns }),
      SsrfError,
      `resolveAndValidateTarget must reject dangerous port ${port} (${url})`,
    );
  }
});

test('redirect 301 to loopback, DNS-to-private, and DNS rebinding (public first then private on re-resolve) are blocked', async () => {
  const receiver = await startLocalReceiver();
  const prevHttp = process.env.WEBHOOK_ALLOW_HTTP;
  process.env.WEBHOOK_ALLOW_HTTP = '1';
  try {
    // 1. 301 redirect to loopback secret endpoint is never followed.
    let secretHit = false;
    receiver.setHandler((req, res) => {
      if (req.url === '/secret-target') {
        secretHit = true;
        res.statusCode = 200;
        res.end('SECRET_DATA');
        return;
      }
      res.statusCode = 301;
      res.setHeader('Location', `http://127.0.0.1:${receiver.port}/secret-target`);
      res.end('Moved Permanently');
    });

    const redir = await deliverHttpRequest({
      url: receiver.url,
      body: '{"test":"redir301"}',
      headers: { 'Content-Type': 'application/json' },
      ssrfOptions: { allowLoopbackForTest: true },
    });
    assert.equal(redir.ok, false);
    assert.equal(redir.statusCode, 301);
    assert.equal(secretHit, false, '301 redirect to loopback must never be followed');

    // 2. DNS name resolving to a private IP (10.0.0.5) via stubbed resolver -> rejected, never connects.
    const hitsBefore = receiver.received.length;
    const privDns = await deliverHttpRequest({
      url: `http://private.attacker.test:${receiver.port}/hook`,
      body: '{"test":"priv-dns"}',
      headers: { 'Content-Type': 'application/json' },
      ssrfOptions: {
        allowLoopbackForTest: false,
        dnsLookup: async () => [{ address: '10.0.0.5', family: 4 }],
      },
    });
    assert.equal(privDns.ok, false);
    assert.equal(receiver.received.length, hitsBefore);

    // 3. DNS rebinding: resolver answers public IP first (e.g. at registration validation),
    //    then private IP 127.0.0.1 on re-resolve (at delivery time) -> delivery MUST fail and never connect.
    let callCount = 0;
    const rebindingResolver = async () => {
      callCount++;
      if (callCount === 1) return [{ address: '93.184.216.34', family: 4 as const }];
      return [{ address: '127.0.0.1', family: 4 as const }];
    };

    const firstValidation = await resolveAndValidateTarget(`http://rebind.attacker.test:${receiver.port}/hook`, {
      allowLoopbackForTest: false,
      dnsLookup: rebindingResolver,
    });
    assert.equal(firstValidation.pinnedAddress, '93.184.216.34');

    const secondDelivery = await deliverHttpRequest({
      url: `http://rebind.attacker.test:${receiver.port}/hook`,
      body: '{"test":"rebind"}',
      headers: { 'Content-Type': 'application/json' },
      ssrfOptions: {
        allowLoopbackForTest: false,
        dnsLookup: rebindingResolver,
      },
    });
    assert.equal(secondDelivery.ok, false, 'rebound private IP at connect time must be rejected');
    assert.equal(receiver.received.length, hitsBefore, 'rebound delivery must never hit local server');

    // 4. Within a single delivery, IP pinning ensures dnsLookup is called exactly once.
    receiver.setHandler((_req, res) => {
      res.statusCode = 200;
      res.end('ok');
    });
    let pinCalls = 0;
    const pinnedRes = await deliverHttpRequest({
      url: `http://pinned.attacker.test:${receiver.port}/hook`,
      body: '{"test":"pin"}',
      headers: { 'Content-Type': 'application/json' },
      ssrfOptions: {
        allowLoopbackForTest: true,
        dnsLookup: async () => {
          pinCalls++;
          if (pinCalls > 1) return [{ address: '169.254.169.254', family: 4 }];
          return [{ address: '127.0.0.1', family: 4 }];
        },
      },
    });
    assert.equal(pinnedRes.ok, true, pinnedRes.error ?? '');
    assert.equal(pinCalls, 1, 'socket must use pinned IP without re-resolving DNS');
  } finally {
    if (prevHttp === undefined) delete process.env.WEBHOOK_ALLOW_HTTP;
    else process.env.WEBHOOK_ALLOW_HTTP = prevHttp;
    await receiver.close();
  }
});

test('response body cap is 64 KB and delivery timeout defaults to 5 s and aborts tarpit servers', async () => {
  assert.equal(MAX_RESPONSE_BYTES, 64 * 1024, 'MAX_RESPONSE_BYTES must be 64 KB');
  assert.equal(DELIVERY_TIMEOUT_MS, 5_000, 'DELIVERY_TIMEOUT_MS must be 5 seconds');

  const receiver = await startLocalReceiver();
  const prevHttp = process.env.WEBHOOK_ALLOW_HTTP;
  process.env.WEBHOOK_ALLOW_HTTP = '1';
  try {
    // 1. Oversized 256 KB streaming response is destroyed at 64 KB and scrubbed.
    receiver.setHandler((_req, res) => {
      res.statusCode = 502;
      const chunk = 'X'.repeat(16 * 1024);
      for (let i = 0; i < 16; i++) {
        res.write(chunk);
      }
      res.end();
    });

    const capRes = await deliverHttpRequest({
      url: receiver.url,
      body: '{"cap":true}',
      headers: { 'Content-Type': 'application/json' },
      ssrfOptions: { allowLoopbackForTest: true },
    });
    assert.equal(capRes.ok, false);
    assert.equal(capRes.statusCode, 502);
    assert.ok(capRes.error && capRes.error.length <= 220, 'error must be capped and scrubbed');

    // 2. Tarpit server that never replies is aborted cleanly at timeout.
    const openSockets: Array<{ destroy: () => void }> = [];
    receiver.setHandler((_req, res) => {
      if (res.socket) openSockets.push(res.socket);
      // Intentionally never call res.end()
    });

    const t0 = Date.now();
    const timeoutRes = await deliverHttpRequest({
      url: receiver.url,
      body: '{"slow":true}',
      headers: { 'Content-Type': 'application/json' },
      timeoutMs: 150,
      ssrfOptions: { allowLoopbackForTest: true },
    });
    const elapsed = Date.now() - t0;
    for (const s of openSockets) s.destroy();

    assert.equal(timeoutRes.ok, false);
    assert.equal(timeoutRes.statusCode, null);
    assert.equal(timeoutRes.error, 'request timed out');
    assert.ok(elapsed < 2000, `timeout should abort promptly, took ${elapsed}ms`);
  } finally {
    if (prevHttp === undefined) delete process.env.WEBHOOK_ALLOW_HTTP;
    else process.env.WEBHOOK_ALLOW_HTTP = prevHttp;
    await receiver.close();
  }
});

test('no webhook signing secrets or WEBHOOK_SECRET_KEY appear in any captured log line or stored last_error', async () => {
  const owner = await registerActor(app, 'nologs');
  const receiver = await startLocalReceiver();
  const capturedLogs: string[] = [];

  const origLog = console.log;
  const origWarn = console.warn;
  const origError = console.error;
  console.log = (...args: unknown[]) => capturedLogs.push(args.map(String).join(' '));
  console.warn = (...args: unknown[]) => capturedLogs.push(args.map(String).join(' '));
  console.error = (...args: unknown[]) => capturedLogs.push(args.map(String).join(' '));

  const prevHttp = process.env.WEBHOOK_ALLOW_HTTP;
  const prevLoop = process.env.WEBHOOK_ALLOW_LOOPBACK_FOR_TEST;
  process.env.WEBHOOK_ALLOW_HTTP = '1';
  process.env.WEBHOOK_ALLOW_LOOPBACK_FOR_TEST = '1';

  try {
    const createRes = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/webhooks`,
      headers: auth(owner.jwt),
      payload: { url: receiver.url, events: ['page.create'] },
    });
    assert.equal(createRes.statusCode, 201, createRes.body);
    const created = JSON.parse(createRes.body) as { id: string; secret: string };

    const rotRes = await app.inject({
      method: 'POST',
      url: `/webhooks/${created.id}/rotate-secret`,
      headers: auth(owner.jwt),
    });
    assert.equal(rotRes.statusCode, 200, rotRes.body);
    const rotated = JSON.parse(rotRes.body) as { secret: string };

    // Receiver intentionally echoes the signing secret and master key in a 500 error body.
    receiver.setHandler((_req, res) => {
      res.statusCode = 500;
      res.end(`FAIL secret=${rotated.secret} key=${TEST_SECRET_KEY}`);
    });

    // Enqueue a test ping and force permanent failure (attempts=5 -> attempt 6 fails permanently & calls logWarn).
    const ping = await app.inject({
      method: 'POST',
      url: `/webhooks/${created.id}/test`,
      headers: auth(owner.jwt),
    });
    assert.equal(ping.statusCode, 202, ping.body);

    await superC.query(`UPDATE webhook_deliveries SET attempts = 5 WHERE webhook_id = $1`, [created.id]);

    const summary = await processPendingDeliveries({
        claimWorkspaceIds: [...ownWorkspaceIds],
      batchSize: 10,
      ssrfOptions: { allowLoopbackForTest: true },
    });
    assert.equal(summary.failed, 1);

    // Check stored last_error and all captured log lines.
    const dbDeliv = await superC.query<{ last_error: string | null }>(
      `SELECT last_error FROM webhook_deliveries WHERE webhook_id = $1`,
      [created.id],
    );
    const allOutput = [
      ...capturedLogs,
      ...dbDeliv.rows.map((r) => r.last_error ?? ''),
    ].join('\n');

    assert.equal(allOutput.includes(created.secret), false, 'initial webhook secret leaked to logs/errors');
    assert.equal(allOutput.includes(rotated.secret), false, 'rotated webhook secret leaked to logs/errors');
    assert.equal(allOutput.includes(TEST_SECRET_KEY), false, 'WEBHOOK_SECRET_KEY leaked to logs/errors');
  } finally {
    console.log = origLog;
    console.warn = origWarn;
    console.error = origError;
    if (prevHttp === undefined) delete process.env.WEBHOOK_ALLOW_HTTP;
    else process.env.WEBHOOK_ALLOW_HTTP = prevHttp;
    if (prevLoop === undefined) delete process.env.WEBHOOK_ALLOW_LOOPBACK_FOR_TEST;
    else process.env.WEBHOOK_ALLOW_LOOPBACK_FOR_TEST = prevLoop;
    await receiver.close();
  }
});
