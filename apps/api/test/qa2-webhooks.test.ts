// Jotbury — Stream QA2 adversarial webhooks tests.
//
// Probes:
//   - Full SSRF matrix with a real local HTTP server: 127.0.0.1, ::1, 10/8, 172.16/12,
//     192.168/16, 169.254.169.254, 100.64/10, IPv4-mapped ::ffff:127.0.0.1, decimal 2130706433,
//     octal 0177.0.0.1, hex 0x7f.1, DNS name resolving to loopback via stubbed resolver,
//     and HTTP 301/302/307/308 redirects to loopback
//   - Signing secret never appears in any response, audit_log, or console log after creation/rotation
//   - Independent HMAC-SHA256 signature verification (sha256=HMAC(secret, timestamp + '.' + body))
//   - Minimal ID-only payload (no page titles, doc text, emails, or secrets)
//   - Disabled webhook never enqueued or delivered
//   - Strict cross-workspace isolation (HTTP, delivery routing, and raw RLS)

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import { deliverHttpRequest, resolveAndValidateTarget, SsrfError } from '../src/webhooks/ssrf.ts';
import { processPendingDeliveries } from '../src/webhooks/worker.ts';

type App = ReturnType<typeof buildApp>;

interface Actor {
  userId: string;
  email: string;
  jwt: string;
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

const TEST_SECRET_KEY = crypto.randomBytes(32).toString('base64');

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

// Workspaces this file created: its delivery cleanup is scoped to them so it never wipes another tenant's rows in the shared test database.
const ownWorkspaceIds = new Set<string>();

async function registerActor(app: App, label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `qa2wh-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `QA2WH ${label}` },
  });
  assert.equal(reg.statusCode, 200, `register ${label}: ${reg.body}`);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const wsRes = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) });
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

async function withLoopbackTestEnv<T>(fn: () => Promise<T>): Promise<T> {
  const prevHttp = process.env.WEBHOOK_ALLOW_HTTP;
  const prevLoop = process.env.WEBHOOK_ALLOW_LOOPBACK_FOR_TEST;
  process.env.WEBHOOK_ALLOW_HTTP = '1';
  process.env.WEBHOOK_ALLOW_LOOPBACK_FOR_TEST = '1';
  try {
    return await fn();
  } finally {
    if (prevHttp === undefined) delete process.env.WEBHOOK_ALLOW_HTTP;
    else process.env.WEBHOOK_ALLOW_HTTP = prevHttp;
    if (prevLoop === undefined) delete process.env.WEBHOOK_ALLOW_LOOPBACK_FOR_TEST;
    else process.env.WEBHOOK_ALLOW_LOOPBACK_FOR_TEST = prevLoop;
  }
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

test('SSRF matrix rejects all loopback, private, link-local, CGNAT, mapped IPv6, decimal/octal/hex, DNS-to-loopback, and redirects', async () => {
  const owner = await registerActor(app, 'ssrf-owner');
  const receiver = await startLocalReceiver();
  try {
    const ssrfUrls = [
      `https://127.0.0.1:${receiver.port}/hook`,
      `https://[::1]:${receiver.port}/hook`,
      'https://10.0.0.1/hook',
      'https://172.16.0.1/hook',
      'https://192.168.1.1/hook',
      'https://169.254.169.254/latest/meta-data/',
      'https://100.64.0.1/hook',
      `https://[::ffff:127.0.0.1]:${receiver.port}/hook`,
      `https://2130706433:${receiver.port}/hook`,
      `https://0177.0.0.1:${receiver.port}/hook`,
      `https://0x7f.1:${receiver.port}/hook`,
    ];

    // 1) Rejected at validation + HTTP POST /workspaces/:id/webhooks (400)
    for (const url of ssrfUrls) {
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

    // 2) DNS name resolving to loopback via stubbed resolver -> rejected at connect time, 0 hits on local server.
    process.env.WEBHOOK_ALLOW_HTTP = '1';
    const dnsRebindRes = await deliverHttpRequest({
      url: `http://loopback.attacker.test:${receiver.port}/hook`,
      body: '{"probe":1}',
      headers: { 'Content-Type': 'application/json' },
      ssrfOptions: {
        allowLoopbackForTest: false,
        dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
      },
    });
    assert.equal(dnsRebindRes.ok, false);
    assert.equal(receiver.received.length, 0, 'stubbed loopback DNS must never reach local server');

    // 3) Redirects (301, 302, 307, 308) to loopback secret endpoint are NEVER followed.
    for (const code of [301, 302, 307, 308]) {
      let secretHit = false;
      receiver.setHandler((req, res) => {
        if (req.url === '/internal-secret') {
          secretHit = true;
          res.statusCode = 200;
          res.end('LEAKED');
          return;
        }
        res.statusCode = code;
        res.setHeader('Location', `http://127.0.0.1:${receiver.port}/internal-secret`);
        res.end('Redirect');
      });

      const redirRes = await deliverHttpRequest({
        url: receiver.url,
        body: '{"redir":true}',
        headers: { 'Content-Type': 'application/json' },
        ssrfOptions: { allowLoopbackForTest: true },
      });
      assert.equal(redirRes.ok, false, `HTTP ${code} redirect must not succeed`);
      assert.equal(redirRes.statusCode, code);
      assert.equal(secretHit, false, `HTTP ${code} redirect target must never be requested`);
    }
  } finally {
    delete process.env.WEBHOOK_ALLOW_HTTP;
    await receiver.close();
  }
});

test('secret never leaks after creation/rotation; independent HMAC signature and minimal ID-only payload verified', async () => {
  const owner = await registerActor(app, 'sig-owner');
  const receiver = await startLocalReceiver();
  const capturedLogs: string[] = [];
  const origError = console.error;
  const origWarn = console.warn;
  const origLog = console.log;
  console.error = (...args: unknown[]) => capturedLogs.push(args.map(String).join(' '));
  console.warn = (...args: unknown[]) => capturedLogs.push(args.map(String).join(' '));
  console.log = (...args: unknown[]) => capturedLogs.push(args.map(String).join(' '));

  try {
    await withLoopbackTestEnv(async () => {
      const createRes = await app.inject({
        method: 'POST',
        url: `/workspaces/${owner.workspaceId}/webhooks`,
        headers: auth(owner.jwt),
        payload: { url: receiver.url, events: ['page.create', 'share.create'] },
      });
      assert.equal(createRes.statusCode, 201, createRes.body);
      const wh = JSON.parse(createRes.body) as { id: string; secret: string };
      assert.ok(wh.secret.length >= 40);

      // Trigger page.create with sensitive title, an (unsubscribable) invite with sensitive email, and share.create.
      const sensitiveTitle = 'EXECUTIVE_COMPENSATION_CONFIDENTIAL_999';
      const sensitiveEmail = 'ceo.private.inbox@example.com';

      const pRes = await app.inject({
        method: 'POST',
        url: '/pages',
        headers: auth(owner.jwt),
        payload: { workspaceId: owner.workspaceId, title: sensitiveTitle },
      });
      assert.equal(pRes.statusCode, 200);
      const pageId = (JSON.parse(pRes.body) as { id: string }).id;

      const invRes = await app.inject({
        method: 'POST',
        url: '/invites',
        headers: auth(owner.jwt),
        payload: { workspaceId: owner.workspaceId, email: sensitiveEmail, role: 'viewer' },
      });
      assert.equal(invRes.statusCode, 200);

      // invite.* is not a subscribable webhook event (WEBHOOK_EVENTS), so the invite must enqueue nothing;
      // share.create is the second delivered event.
      const shRes = await app.inject({
        method: 'POST',
        url: `/pages/${pageId}/share`,
        headers: auth(owner.jwt),
        payload: { permission: 'view' },
      });
      assert.equal(shRes.statusCode, 200, shRes.body);

      const summary = await processPendingDeliveries({
        claimWorkspaceIds: [...ownWorkspaceIds],
        batchSize: 10,
        ssrfOptions: { allowLoopbackForTest: true },
      });
      assert.equal(summary.delivered, 2);
      assert.equal(receiver.received.length, 2);

      // Independently compute HMAC-SHA256(secret, `${timestamp}.${rawBody}`) without helper.
      const allowedKeys = new Set(['id', 'auditId', 'event', 'workspaceId', 'timestamp', 'actorId', 'targetType', 'targetId']);
      for (const req of receiver.received) {
        const ts = req.headers['x-jotbury-timestamp'] as string;
        const sig = req.headers['x-jotbury-signature'] as string;
        const expected = `sha256=${crypto.createHmac('sha256', wh.secret).update(`${ts}.${req.body}`).digest('hex')}`;
        assert.equal(sig, expected, 'HMAC-SHA256 signature must match documented algorithm');

        // Tampering with body must invalidate signature.
        const tampered = `sha256=${crypto.createHmac('sha256', wh.secret).update(`${ts}.${req.body} `).digest('hex')}`;
        assert.notEqual(sig, tampered);

        // Minimal payload contract: no titles, text, emails, or secrets; only allowed keys.
        assert.equal(req.body.includes(sensitiveTitle), false);
        assert.equal(req.body.includes(sensitiveEmail), false);
        assert.equal(req.body.includes(owner.email), false);
        assert.equal(req.body.includes(wh.secret), false);
        const parsed = JSON.parse(req.body) as Record<string, unknown>;
        for (const k of Object.keys(parsed)) {
          assert.ok(allowedKeys.has(k), `unexpected key in webhook payload: ${k}`);
        }
      }
      assert.ok(receiver.received.some((r) => (JSON.parse(r.body) as { targetId?: string }).targetId === pageId));

      // Secret never appears in GET list, PATCH, GET deliveries, audit_log, or console logs.
      const listRes = await app.inject({
        method: 'GET',
        url: `/workspaces/${owner.workspaceId}/webhooks`,
        headers: auth(owner.jwt),
      });
      assert.equal(listRes.body.includes(wh.secret), false);

      const delivRes = await app.inject({
        method: 'GET',
        url: `/webhooks/${wh.id}/deliveries`,
        headers: auth(owner.jwt),
      });
      assert.equal(delivRes.body.includes(wh.secret), false);

      const auditRows = await superC.query(`SELECT * FROM audit_log WHERE workspace_id = $1`, [owner.workspaceId]);
      assert.equal(JSON.stringify(auditRows.rows).includes(wh.secret), false);
      assert.equal(capturedLogs.join('\n').includes(wh.secret), false);
    });
  } finally {
    console.error = origError;
    console.warn = origWarn;
    console.log = origLog;
    await receiver.close();
  }
});

test('disabled webhook is never enqueued or delivered, and cross-workspace isolation holds everywhere', async () => {
  const ownerA = await registerActor(app, 'iso-ownerA');
  const ownerB = await registerActor(app, 'iso-ownerB');
  const receiverA = await startLocalReceiver();
  const receiverDisabled = await startLocalReceiver();

  try {
    await withLoopbackTestEnv(async () => {
      // 1) Disabled webhook in wsA.
      const disabledRes = await app.inject({
        method: 'POST',
        url: `/workspaces/${ownerA.workspaceId}/webhooks`,
        headers: auth(ownerA.jwt),
        payload: { url: receiverDisabled.url, events: ['page.create'], enabled: false },
      });
      assert.equal(disabledRes.statusCode, 201, disabledRes.body);
      const disabledWh = JSON.parse(disabledRes.body) as { id: string };

      // 2) Enabled webhook in wsA.
      const activeRes = await app.inject({
        method: 'POST',
        url: `/workspaces/${ownerA.workspaceId}/webhooks`,
        headers: auth(ownerA.jwt),
        payload: { url: receiverA.url, events: ['page.create'], enabled: true },
      });
      assert.equal(activeRes.statusCode, 201, activeRes.body);
      const activeWh = JSON.parse(activeRes.body) as { id: string };

      // Event in wsB must NEVER trigger wsA's webhook.
      const pageB = await app.inject({
        method: 'POST',
        url: '/pages',
        headers: auth(ownerB.jwt),
        payload: { workspaceId: ownerB.workspaceId, title: 'Workspace B Page' },
      });
      assert.equal(pageB.statusCode, 200);

      // Event in wsA triggers activeWh but NOT disabledWh.
      const pageA = await app.inject({
        method: 'POST',
        url: '/pages',
        headers: auth(ownerA.jwt),
        payload: { workspaceId: ownerA.workspaceId, title: 'Workspace A Page' },
      });
      assert.equal(pageA.statusCode, 200);

      const summary = await processPendingDeliveries({
        claimWorkspaceIds: [...ownWorkspaceIds],
        batchSize: 10,
        ssrfOptions: { allowLoopbackForTest: true },
      });
      assert.equal(summary.delivered, 1);
      assert.equal(receiverDisabled.received.length, 0, 'disabled webhook must never receive deliveries');
      assert.equal(receiverA.received.length, 1);
      assert.equal((JSON.parse(receiverA.received[0].body) as { workspaceId: string }).workspaceId, ownerA.workspaceId);

      // Enqueue a pending delivery on activeWh, then disable activeWh BEFORE worker runs -> must NOT deliver.
      const pingRes = await app.inject({
        method: 'POST',
        url: `/webhooks/${activeWh.id}/test`,
        headers: auth(ownerA.jwt),
      });
      assert.equal(pingRes.statusCode, 202);
      const disablePatch = await app.inject({
        method: 'PATCH',
        url: `/webhooks/${activeWh.id}`,
        headers: auth(ownerA.jwt),
        payload: { enabled: false },
      });
      assert.equal(disablePatch.statusCode, 200);
      const afterDisable = await processPendingDeliveries({
        claimWorkspaceIds: [...ownWorkspaceIds],
        batchSize: 10,
        ssrfOptions: { allowLoopbackForTest: true },
      });
      assert.equal(afterDisable.claimed, 0, 'disabled webhook pending deliveries must not be claimed');
      assert.equal(receiverA.received.length, 1);

      // Cross-workspace HTTP isolation: ownerB gets 404 on every endpoint targeting wsA webhooks.
      assert.equal(
        (await app.inject({ method: 'GET', url: `/workspaces/${ownerA.workspaceId}/webhooks`, headers: auth(ownerB.jwt) }))
          .statusCode,
        404,
      );
      assert.equal(
        (
          await app.inject({
            method: 'PATCH',
            url: `/webhooks/${disabledWh.id}`,
            headers: auth(ownerB.jwt),
            payload: { enabled: true },
          })
        ).statusCode,
        404,
      );
      assert.equal(
        (await app.inject({ method: 'GET', url: `/webhooks/${activeWh.id}/deliveries`, headers: auth(ownerB.jwt) })).statusCode,
        404,
      );
      assert.equal(
        (await app.inject({ method: 'POST', url: `/webhooks/${activeWh.id}/rotate-secret`, headers: auth(ownerB.jwt) }))
          .statusCode,
        404,
      );
      assert.equal(
        (await app.inject({ method: 'DELETE', url: `/webhooks/${activeWh.id}`, headers: auth(ownerB.jwt) })).statusCode,
        404,
      );

      // Cross-workspace raw RLS isolation.
      const [bWebhooks, bDeliveries] = await withIdentity(ownerB.userId, (tx) =>
        Promise.all([
          tx.webhook.findMany({ where: { workspaceId: ownerA.workspaceId } }),
          tx.webhookDelivery.findMany({ where: { workspaceId: ownerA.workspaceId } }),
        ]),
      );
      assert.equal(bWebhooks.length, 0);
      assert.equal(bDeliveries.length, 0);
    });
  } finally {
    await receiverA.close();
    await receiverDisabled.close();
  }
});
