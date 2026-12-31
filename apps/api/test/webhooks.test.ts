// Jotbury — Stream S15 outbound webhooks tests (API, RBAC, RLS, SSRF, signing, retries, auto-disable).

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma, appWorkerPrisma } from '../src/db.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import { audit } from '../src/audit.ts';
import { decryptWebhookSecret, encryptWebhookSecret, signWebhookPayload } from '../src/webhooks/crypto.ts';
import {
  deliverHttpRequest,
  isBlockedIp,
  MAX_RESPONSE_BYTES,
  resolveAndValidateTarget,
  SsrfError,
} from '../src/webhooks/ssrf.ts';
import { MAX_WEBHOOKS_PER_WORKSPACE } from '../src/webhooks/service.ts';
import {
  AUTO_DISABLE_FAILURES,
  computeNextRetryDelayMs,
  MAX_ATTEMPTS,
  processPendingDeliveries,
  RETRY_DELAYS_MS,
} from '../src/webhooks/worker.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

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

let superC: pg.Client;
let app: App;
let savedSecretKey: string | undefined;
let savedAllowHttp: string | undefined;
let savedAllowLoopback: string | undefined;
let savedAllowHosts: string | undefined;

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

async function registerActor(label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `wh-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `Wh ${label}` },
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

async function inviteAndAccept(
  inviter: Actor,
  workspaceId: string,
  invitee: Actor,
  role: 'owner' | 'admin' | 'editor' | 'commenter' | 'viewer',
): Promise<void> {
  const inv = await app.inject({
    method: 'POST',
    url: '/invites',
    headers: auth(inviter.jwt),
    payload: { workspaceId, email: invitee.email, role },
  });
  assert.equal(inv.statusCode, 200, `invite ${role}: ${inv.body}`);
  const token = await mailedInviteToken(inv);
  const acc = await app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: auth(invitee.jwt),
    payload: { token },
  });
  assert.equal(acc.statusCode, 200, `accept ${role}: ${acc.body}`);
}

interface LocalReceiver {
  port: number;
  url: string;
  received: Array<{
    path: string;
    headers: http.IncomingHttpHeaders;
    body: string;
  }>;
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

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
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
});

// The delivery claim is global across workspaces; leftovers from earlier tests or files would be claimed first.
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

test('missing or malformed WEBHOOK_SECRET_KEY disables webhook creation and rotation with 503', async () => {
  const owner = await registerActor('disabled-503');
  const receiver = await startLocalReceiver();
  try {
    await withLoopbackTestEnv(async () => {
      // Missing key -> 503 on create
      delete process.env.WEBHOOK_SECRET_KEY;
      const missingRes = await app.inject({
        method: 'POST',
        url: `/workspaces/${owner.workspaceId}/webhooks`,
        headers: auth(owner.jwt),
        payload: { url: receiver.url, events: ['page.create'] },
      });
      assert.equal(missingRes.statusCode, 503, missingRes.body);

      // Too-short key -> 503 (never a weak fallback)
      process.env.WEBHOOK_SECRET_KEY = Buffer.from('short-key').toString('base64');
      const shortRes = await app.inject({
        method: 'POST',
        url: `/workspaces/${owner.workspaceId}/webhooks`,
        headers: auth(owner.jwt),
        payload: { url: receiver.url, events: ['page.create'] },
      });
      assert.equal(shortRes.statusCode, 503, shortRes.body);

      // Valid key -> create succeeds, then removing key returns 503 on rotate-secret
      process.env.WEBHOOK_SECRET_KEY = TEST_SECRET_KEY;
      const createdRes = await app.inject({
        method: 'POST',
        url: `/workspaces/${owner.workspaceId}/webhooks`,
        headers: auth(owner.jwt),
        payload: { url: receiver.url, events: ['page.create'] },
      });
      assert.equal(createdRes.statusCode, 201, createdRes.body);
      const created = JSON.parse(createdRes.body) as { id: string };

      delete process.env.WEBHOOK_SECRET_KEY;
      const rotRes = await app.inject({
        method: 'POST',
        url: `/webhooks/${created.id}/rotate-secret`,
        headers: auth(owner.jwt),
      });
      assert.equal(rotRes.statusCode, 503, rotRes.body);
    });
  } finally {
    process.env.WEBHOOK_SECRET_KEY = TEST_SECRET_KEY;
    await receiver.close();
  }
});

test('SSRF guard blocks all reserved IPv4, alternative literals, IPv6, IPv4-mapped IPv6, and enforces WEBHOOK_ALLOW_HOSTS', async () => {
  const blockedIps = [
    // IPv4 reserved / private / loopback / link-local / CGNAT / multicast / metadata
    '0.0.0.0',
    '0.1.2.3',
    '10.0.0.1',
    '10.255.255.254',
    '100.64.0.1',
    '100.127.255.254',
    '127.0.0.1',
    '127.255.255.254',
    '169.254.169.254',
    '169.254.0.1',
    '172.16.0.1',
    '172.31.255.254',
    '192.0.0.1',
    '192.0.2.1',
    '192.168.0.1',
    '192.168.1.100',
    '198.18.0.1',
    '198.51.100.1',
    '203.0.113.1',
    '224.0.0.1',
    '239.255.255.255',
    '240.0.0.1',
    '255.255.255.255',
    // Decimal, octal, hex, shortened IPv4 literals
    '2130706433', // 127.0.0.1
    '2852039166', // 169.254.169.254
    '0x7f000001',
    '0x7f.0.0.1',
    '0177.0.0.1',
    '017700000001',
    '127.1',
    '10.1',
    // IPv6 loopback, unspecified, ULA/private, link-local, multicast, NAT64, documentation, 6to4
    '::',
    '::1',
    'fc00::1',
    'fd00:ec2::254',
    'fe80::1',
    'fe80::1%eth0',
    'fec0::1',
    'ff02::1',
    '64:ff9b::1',
    '2001:db8::1',
    '2001::1',
    '2002:7f00:1::1',
    // IPv4-mapped and IPv4-compatible IPv6
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:169.254.169.254',
    '::ffff:10.0.0.1',
    '::ffff:192.168.1.1',
    '::ffff:100.64.0.1',
    '::127.0.0.1',
  ];

  for (const ip of blockedIps) {
    assert.equal(isBlockedIp(ip), true, `expected ${ip} to be blocked`);
  }

  const allowedPublicIps = [
    '93.184.216.34',
    '1.1.1.1',
    '8.8.8.8',
    '2606:2800:220:1:248:1893:25c8:1946',
  ];
  for (const ip of allowedPublicIps) {
    assert.equal(isBlockedIp(ip), false, `expected public IP ${ip} to be allowed`);
  }

  // Protocol checks: http rejected unless WEBHOOK_ALLOW_HTTP=1
  await assert.rejects(
    resolveAndValidateTarget('http://93.184.216.34/hook'),
    SsrfError,
    'http must be rejected when WEBHOOK_ALLOW_HTTP is not set',
  );
  await assert.rejects(resolveAndValidateTarget('file:///etc/passwd'), SsrfError);
  await assert.rejects(resolveAndValidateTarget('https://user:pass@93.184.216.34/hook'), SsrfError);
  await assert.rejects(resolveAndValidateTarget('https://localhost/hook'), SsrfError);
  await assert.rejects(resolveAndValidateTarget('https://metadata.google.internal/computeMetadata/v1/'), SsrfError);
  await assert.rejects(resolveAndValidateTarget('https://2130706433/hook'), SsrfError);
  await assert.rejects(resolveAndValidateTarget('https://0177.0.0.1/hook'), SsrfError);
  await assert.rejects(resolveAndValidateTarget('https://0x7f000001/hook'), SsrfError);
  await assert.rejects(resolveAndValidateTarget('https://[::ffff:127.0.0.1]/hook'), SsrfError);

  // Public HTTPS URL with public DNS succeeds
  const ok = await resolveAndValidateTarget('https://hooks.example.com/jotbury', {
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  assert.equal(ok.pinnedAddress, '93.184.216.34');
  assert.equal(ok.pinnedFamily, 4);

  // Multi-record DNS where ANY address is private must be rejected
  await assert.rejects(
    resolveAndValidateTarget('https://dual.example.com/jotbury', {
      dnsLookup: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.5', family: 4 },
      ],
    }),
    SsrfError,
  );

  // WEBHOOK_ALLOW_HOSTS restricts targets to allow-listed hosts, and still blocks private IPs
  process.env.WEBHOOK_ALLOW_HOSTS = 'hooks.allowed.test,*.corp.test';
  try {
    await assert.rejects(
      resolveAndValidateTarget('https://hooks.other.test/jotbury', {
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      }),
      SsrfError,
    );
    const allowedExact = await resolveAndValidateTarget('https://hooks.allowed.test/jotbury', {
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    assert.equal(allowedExact.pinnedAddress, '93.184.216.34');

    const allowedWild = await resolveAndValidateTarget('https://sub.corp.test/jotbury', {
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    assert.equal(allowedWild.pinnedAddress, '93.184.216.34');

    // Allow-listed host resolving to metadata IP is STILL blocked
    await assert.rejects(
      resolveAndValidateTarget('https://hooks.allowed.test/jotbury', {
        dnsLookup: async () => [{ address: '169.254.169.254', family: 4 }],
      }),
      SsrfError,
    );
  } finally {
    delete process.env.WEBHOOK_ALLOW_HOSTS;
  }
});

test('SSRF connect-time rebinding guard, IP pinning, no redirects, and 64 KB response cap', async () => {
  const receiver = await startLocalReceiver();
  try {
    process.env.WEBHOOK_ALLOW_HTTP = '1';

    // 1. DNS rebinding: hostname resolves to private IP at connect time -> rejected, never connects
    const rebindRes = await deliverHttpRequest({
      url: `http://rebind.example.test:${receiver.port}/hook`,
      body: '{"test":true}',
      headers: { 'Content-Type': 'application/json' },
      ssrfOptions: {
        allowLoopbackForTest: false,
        dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
      },
    });
    assert.equal(rebindRes.ok, false);
    assert.equal(receiver.received.length, 0, 'blocked rebind must never reach local server');

    // 2. IP pinning: dnsLookup called once; socket connects to pinned IP without re-resolving
    let lookupCalls = 0;
    const pinnedRes = await deliverHttpRequest({
      url: `http://pinned.example.test:${receiver.port}/hook`,
      body: '{"pinned":true}',
      headers: { 'Content-Type': 'application/json' },
      ssrfOptions: {
        allowLoopbackForTest: true,
        dnsLookup: async () => {
          lookupCalls++;
          if (lookupCalls > 1) throw new Error('should not re-resolve DNS');
          return [{ address: '127.0.0.1', family: 4 }];
        },
      },
    });
    assert.equal(pinnedRes.ok, true, pinnedRes.error ?? '');
    assert.equal(lookupCalls, 1);
    assert.equal(receiver.received.length, 1);
    assert.equal(receiver.received[0].headers.host, `pinned.example.test:${receiver.port}`);

    // 3. Redirects are NEVER followed
    let secretEndpointHit = false;
    receiver.setHandler((req, res) => {
      if (req.url === '/secret') {
        secretEndpointHit = true;
        res.statusCode = 200;
        res.end('SECRET');
        return;
      }
      res.statusCode = 302;
      res.setHeader('Location', `http://127.0.0.1:${receiver.port}/secret`);
      res.end('Found');
    });

    const redirRes = await deliverHttpRequest({
      url: receiver.url,
      body: '{"redirect":true}',
      headers: { 'Content-Type': 'application/json' },
      ssrfOptions: { allowLoopbackForTest: true },
    });
    assert.equal(redirRes.ok, false);
    assert.equal(redirRes.statusCode, 302);
    assert.equal(secretEndpointHit, false, 'redirect target must never be requested');

    // 4. Response body capped at 64 KB and scrubbed to one line
    const hugeBody = 'line1 error for secret@example.com with Bearer supersecrettoken12345678901234567890\n' + 'A'.repeat(MAX_RESPONSE_BYTES * 2);
    receiver.setHandler((_req, res) => {
      res.statusCode = 500;
      res.end(hugeBody);
    });
    const capRes = await deliverHttpRequest({
      url: receiver.url,
      body: '{"cap":true}',
      headers: { 'Content-Type': 'application/json' },
      ssrfOptions: { allowLoopbackForTest: true },
    });
    assert.equal(capRes.ok, false);
    assert.equal(capRes.statusCode, 500);
    assert.ok(capRes.error);
    assert.equal(capRes.error!.includes('\n'), false, 'error must be single line');
    assert.equal(capRes.error!.includes('secret@example.com'), false, 'email must be scrubbed');
    assert.equal(capRes.error!.includes('supersecrettoken'), false, 'bearer token must be scrubbed');
    assert.ok(capRes.error!.length <= 220);
  } finally {
    delete process.env.WEBHOOK_ALLOW_HTTP;
    await receiver.close();
  }
});

test('RBAC, cross-tenant isolation, direct RLS, secret redaction, audit logs, and max-10 limit', async () => {
  const owner = await registerActor('rbac-owner');
  const admin = await registerActor('rbac-admin');
  const editor = await registerActor('rbac-editor');
  const viewer = await registerActor('rbac-viewer');
  const outsider = await registerActor('rbac-outsider');

  await inviteAndAccept(owner, owner.workspaceId, admin, 'admin');
  await inviteAndAccept(owner, owner.workspaceId, editor, 'editor');
  await inviteAndAccept(owner, owner.workspaceId, viewer, 'viewer');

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
      // Viewer and editor cannot create or list webhooks (403)
      for (const actor of [viewer, editor]) {
        const c = await app.inject({
          method: 'POST',
          url: `/workspaces/${owner.workspaceId}/webhooks`,
          headers: auth(actor.jwt),
          payload: { url: receiver.url, events: ['page.create'] },
        });
        assert.equal(c.statusCode, 403, `expected 403 on create, got ${c.statusCode}`);

        const l = await app.inject({
          method: 'GET',
          url: `/workspaces/${owner.workspaceId}/webhooks`,
          headers: auth(actor.jwt),
        });
        assert.equal(l.statusCode, 403, `expected 403 on list, got ${l.statusCode}`);
      }

      // Outsider gets 404 (never leaks workspace existence)
      const outCreate = await app.inject({
        method: 'POST',
        url: `/workspaces/${owner.workspaceId}/webhooks`,
        headers: auth(outsider.jwt),
        payload: { url: receiver.url, events: ['page.create'] },
      });
      assert.equal(outCreate.statusCode, 404);

      // Admin can create a webhook; secret returned once (32-byte base64url = 43 chars)
      const createRes = await app.inject({
        method: 'POST',
        url: `/workspaces/${owner.workspaceId}/webhooks`,
        headers: auth(admin.jwt),
        payload: { url: receiver.url, events: ['page.create', 'page.update'] },
      });
      assert.equal(createRes.statusCode, 201, createRes.body);
      const created = JSON.parse(createRes.body) as {
        id: string;
        secret: string;
        secretEncrypted?: string;
        secret_encrypted?: string;
        events: string[];
        enabled: boolean;
      };
      assert.equal(typeof created.secret, 'string');
      assert.equal(Buffer.from(created.secret, 'base64url').length, 32);
      assert.equal(created.secretEncrypted, undefined);
      assert.equal(created.secret_encrypted, undefined);

      // DB stores AES-GCM encrypted value, never plaintext
      const dbRow = await superC.query<{ secret_encrypted: string }>(
        `SELECT secret_encrypted FROM webhooks WHERE id = $1`,
        [created.id],
      );
      assert.equal(dbRow.rows.length, 1);
      assert.equal(dbRow.rows[0].secret_encrypted.includes(created.secret), false);
      assert.equal(decryptWebhookSecret(dbRow.rows[0].secret_encrypted), created.secret);

      // List, patch, deliveries, delete never expose secret
      const listRes = await app.inject({
        method: 'GET',
        url: `/workspaces/${owner.workspaceId}/webhooks`,
        headers: auth(owner.jwt),
      });
      assert.equal(listRes.statusCode, 200);
      assert.equal(listRes.body.includes(created.secret), false);
      assert.equal(listRes.body.includes(dbRow.rows[0].secret_encrypted), false);

      const patchRes = await app.inject({
        method: 'PATCH',
        url: `/webhooks/${created.id}`,
        headers: auth(owner.jwt),
        payload: { events: ['page.create'] },
      });
      assert.equal(patchRes.statusCode, 200, patchRes.body);
      assert.equal(patchRes.body.includes(created.secret), false);

      // Viewer, editor, and outsider cannot patch/delete/test/deliveries/rotate
      for (const actor of [viewer, editor, outsider]) {
        const p = await app.inject({
          method: 'PATCH',
          url: `/webhooks/${created.id}`,
          headers: auth(actor.jwt),
          payload: { enabled: false },
        });
        assert.equal(p.statusCode, 404);

        const d = await app.inject({
          method: 'GET',
          url: `/webhooks/${created.id}/deliveries`,
          headers: auth(actor.jwt),
        });
        assert.equal(d.statusCode, 404);

        const r = await app.inject({
          method: 'POST',
          url: `/webhooks/${created.id}/rotate-secret`,
          headers: auth(actor.jwt),
        });
        assert.equal(r.statusCode, 404);

        const t = await app.inject({
          method: 'POST',
          url: `/webhooks/${created.id}/test`,
          headers: auth(actor.jwt),
        });
        assert.equal(t.statusCode, 404);

        const del = await app.inject({
          method: 'DELETE',
          url: `/webhooks/${created.id}`,
          headers: auth(actor.jwt),
        });
        assert.equal(del.statusCode, 404);
      }

      // Direct RLS proof via withIdentity: viewer/editor/outsider see 0 rows and cannot insert
      for (const actor of [viewer, editor, outsider]) {
        const seen = await withIdentity(actor.userId, (tx) =>
          tx.webhook.findMany({ where: { workspaceId: owner.workspaceId } }),
        );
        assert.equal(seen.length, 0, 'RLS must hide webhooks from non-admin/outsider');

        await assert.rejects(
          withIdentity(actor.userId, (tx) =>
            tx.webhook.create({
              data: {
                workspaceId: owner.workspaceId,
                url: receiver.url,
                secretEncrypted: encryptWebhookSecret('test-secret'),
                events: ['page.create'],
                createdBy: actor.userId,
              },
            }),
          ),
          'RLS must reject direct webhook insert by non-admin/outsider',
        );
      }

      // Rotate secret returns new secret once and audits webhook.update without secret
      const rotRes = await app.inject({
        method: 'POST',
        url: `/webhooks/${created.id}/rotate-secret`,
        headers: auth(owner.jwt),
      });
      assert.equal(rotRes.statusCode, 200, rotRes.body);
      const rotated = JSON.parse(rotRes.body) as { secret: string };
      assert.notEqual(rotated.secret, created.secret);
      assert.equal(Buffer.from(rotated.secret, 'base64url').length, 32);

      // Audit logs recorded webhook.create and webhook.update, never containing either secret
      const audits = await superC.query<{ action: string; meta: Record<string, unknown> }>(
        `SELECT action, meta FROM audit_log WHERE target_id = $1 ORDER BY created_at ASC`,
        [created.id],
      );
      const actions = audits.rows.map((r) => r.action);
      assert.ok(actions.includes('webhook.create'));
      assert.ok(actions.includes('webhook.update'));
      const auditBlob = JSON.stringify(audits.rows);
      assert.equal(auditBlob.includes(created.secret), false);
      assert.equal(auditBlob.includes(rotated.secret), false);

      // Max 10 webhooks per workspace
      const extraIds: string[] = [];
      for (let i = 1; i < MAX_WEBHOOKS_PER_WORKSPACE; i++) {
        const res = await app.inject({
          method: 'POST',
          url: `/workspaces/${owner.workspaceId}/webhooks`,
          headers: auth(owner.jwt),
          payload: { url: `${receiver.url}?i=${i}`, events: ['page.create'] },
        });
        assert.equal(res.statusCode, 201, `webhook ${i + 1}: ${res.body}`);
        extraIds.push((JSON.parse(res.body) as { id: string }).id);
      }
      const eleventh = await app.inject({
        method: 'POST',
        url: `/workspaces/${owner.workspaceId}/webhooks`,
        headers: auth(owner.jwt),
        payload: { url: `${receiver.url}?i=11`, events: ['page.create'] },
      });
      assert.equal(eleventh.statusCode, 400, eleventh.body);

      // Delete webhook audits webhook.delete
      const delRes = await app.inject({
        method: 'DELETE',
        url: `/webhooks/${created.id}`,
        headers: auth(owner.jwt),
      });
      assert.equal(delRes.statusCode, 200, delRes.body);
      const delAudits = await superC.query(
        `SELECT id FROM audit_log WHERE target_id = $1 AND action = 'webhook.delete'`,
        [created.id],
      );
      assert.equal(delAudits.rows.length, 1);

      // Neither secret ever appeared in console logs
      const allLogs = capturedLogs.join('\n');
      assert.equal(allLogs.includes(created.secret), false);
      assert.equal(allLogs.includes(rotated.secret), false);
    });
  } finally {
    console.error = origError;
    console.warn = origWarn;
    console.log = origLog;
    await receiver.close();
  }
});

test('audit() enqueues deliveries in the same transaction with id-only payload (no page text/titles/emails) and worker signs correctly', async () => {
  const owner = await registerActor('payload-owner');
  const editor = await registerActor('payload-editor');
  await inviteAndAccept(owner, owner.workspaceId, editor, 'editor');

  const receiver = await startLocalReceiver();
  try {
    await withLoopbackTestEnv(async () => {
      const whRes = await app.inject({
        method: 'POST',
        url: `/workspaces/${owner.workspaceId}/webhooks`,
        headers: auth(owner.jwt),
        payload: { url: receiver.url, events: ['page.create'] },
      });
      assert.equal(whRes.statusCode, 201, whRes.body);
      const wh = JSON.parse(whRes.body) as { id: string; secret: string };

      // Editor creates a page with a sensitive title (proves non-admin triggers webhook via SECURITY DEFINER)
      const sensitiveTitle = 'TOP_SECRET_SALARY_PLAN_2027';
      const pageRes = await app.inject({
        method: 'POST',
        url: '/pages',
        headers: auth(editor.jwt),
        payload: { workspaceId: owner.workspaceId, title: sensitiveTitle },
      });
      assert.equal(pageRes.statusCode, 200, pageRes.body);
      const page = JSON.parse(pageRes.body) as { id: string };

      // Verify transaction rollback also rolls back webhook delivery enqueue
      await assert.rejects(
        withIdentity(editor.userId, async (tx) => {
          await audit(
            {
              workspaceId: owner.workspaceId,
              actorUserId: editor.userId,
              action: 'page.create',
              targetType: 'page',
              targetId: '00000000-0000-0000-0000-000000000099',
            },
            tx,
            { strict: true },
          );
          throw new Error('force rollback');
        }),
      );

      // Process deliveries via worker
      const summary = await processPendingDeliveries({
        claimWorkspaceIds: [...ownWorkspaceIds],
        batchSize: 10,
        ssrfOptions: { allowLoopbackForTest: true },
      });
      assert.equal(summary.claimed, 1, 'rolled-back delivery must not exist');
      assert.equal(summary.delivered, 1);
      assert.equal(receiver.received.length, 1);

      const req = receiver.received[0];
      assert.equal(req.headers['x-jotbury-event'], 'page.create');
      assert.ok(typeof req.headers['x-jotbury-delivery'] === 'string' && req.headers['x-jotbury-delivery'].length > 10);
      assert.ok(typeof req.headers['x-jotbury-timestamp'] === 'string' && /^\d+$/.test(req.headers['x-jotbury-timestamp']));

      // Verify HMAC-SHA256 signature matches documented algorithm: sha256=HMAC(secret, timestamp + '.' + body)
      const expectedSig = signWebhookPayload(
        wh.secret,
        req.headers['x-jotbury-timestamp'] as string,
        req.body,
      );
      assert.equal(req.headers['x-jotbury-signature'], expectedSig);

      // Payload contains ONLY ids, event, workspaceId, timestamp, actorId — NEVER page title/text/email/secret
      assert.equal(req.body.includes(sensitiveTitle), false, 'page title must never appear in webhook payload');
      assert.equal(req.body.includes(editor.email), false, 'email must never appear in webhook payload');
      assert.equal(req.body.includes(wh.secret), false, 'secret must never appear in webhook payload');

      const parsed = JSON.parse(req.body) as Record<string, unknown>;
      assert.equal(parsed.event, 'page.create');
      assert.equal(parsed.workspaceId, owner.workspaceId);
      assert.equal(parsed.actorId, editor.userId);
      assert.equal(parsed.targetType, 'page');
      assert.equal(parsed.targetId, page.id);
      assert.equal(typeof parsed.timestamp, 'string');

      // Test ping + cursor pagination on GET /webhooks/:id/deliveries
      const ping1 = await app.inject({
        method: 'POST',
        url: `/webhooks/${wh.id}/test`,
        headers: auth(owner.jwt),
      });
      assert.equal(ping1.statusCode, 202, ping1.body);
      const ping2 = await app.inject({
        method: 'POST',
        url: `/webhooks/${wh.id}/test`,
        headers: auth(owner.jwt),
      });
      assert.equal(ping2.statusCode, 202, ping2.body);

      const page1 = await app.inject({
        method: 'GET',
        url: `/webhooks/${wh.id}/deliveries?limit=2`,
        headers: auth(owner.jwt),
      });
      assert.equal(page1.statusCode, 200, page1.body);
      const p1 = JSON.parse(page1.body) as { items: Array<{ id: string }>; nextCursor: string | null };
      assert.equal(p1.items.length, 2);
      assert.ok(p1.nextCursor);

      const page2 = await app.inject({
        method: 'GET',
        url: `/webhooks/${wh.id}/deliveries?limit=2&cursor=${encodeURIComponent(p1.nextCursor!)}`,
        headers: auth(owner.jwt),
      });
      assert.equal(page2.statusCode, 200, page2.body);
      const p2 = JSON.parse(page2.body) as { items: Array<{ id: string }>; nextCursor: string | null };
      assert.equal(p2.items.length, 1);
      assert.equal(p2.nextCursor, null);
      const allIds = new Set([...p1.items.map((x) => x.id), ...p2.items.map((x) => x.id)]);
      assert.equal(allIds.size, 3);
    });
  } finally {
    await receiver.close();
  }
});

test('retry schedule (1m, 5m, 30m, 2h, 12h then give up), concurrent claim safety, and auto-disable after 10 consecutive failed deliveries', async () => {
  // Exact backoff schedule verification
  assert.deepEqual([...RETRY_DELAYS_MS], [60_000, 300_000, 1_800_000, 7_200_000, 43_200_000]);
  assert.equal(computeNextRetryDelayMs(1), 60_000);
  assert.equal(computeNextRetryDelayMs(2), 300_000);
  assert.equal(computeNextRetryDelayMs(3), 1_800_000);
  assert.equal(computeNextRetryDelayMs(4), 7_200_000);
  assert.equal(computeNextRetryDelayMs(5), 43_200_000);
  assert.equal(computeNextRetryDelayMs(6), null);
  assert.equal(MAX_ATTEMPTS, 6);

  const owner = await registerActor('retry-owner');
  const receiver = await startLocalReceiver();
  receiver.setHandler((_req, res) => {
    res.statusCode = 500;
    res.end('upstream error');
  });

  try {
    await withLoopbackTestEnv(async () => {
      const whRes = await app.inject({
        method: 'POST',
        url: `/workspaces/${owner.workspaceId}/webhooks`,
        headers: auth(owner.jwt),
        payload: { url: receiver.url, events: ['page.create'] },
      });
      assert.equal(whRes.statusCode, 201, whRes.body);
      const wh = JSON.parse(whRes.body) as { id: string };

      // Clear any unrelated pending deliveries from earlier tests so worker only processes ours
      await superC.query(`UPDATE webhook_deliveries SET status = 'failed' WHERE webhook_id <> $1 AND status = 'pending'`, [
        wh.id,
      ]);

      // Concurrency-safe claim: enqueue 1 delivery and run two concurrent claims
      const ping = await app.inject({
        method: 'POST',
        url: `/webhooks/${wh.id}/test`,
        headers: auth(owner.jwt),
      });
      assert.equal(ping.statusCode, 202);
      const pingDelivery = JSON.parse(ping.body) as { id: string };

      const [c1, c2] = await Promise.all([
        appWorkerPrisma.$queryRawUnsafe<Array<{ id: string }>>(`SELECT id FROM public.claim_webhook_deliveries(10, $1::text[])`, [...ownWorkspaceIds]),
        appWorkerPrisma.$queryRawUnsafe<Array<{ id: string }>>(`SELECT id FROM public.claim_webhook_deliveries(10, $1::text[])`, [...ownWorkspaceIds]),
      ]);
      assert.equal(c1.length + c2.length, 1, 'FOR UPDATE SKIP LOCKED must claim delivery exactly once');

      // Reset back to pending and step through all 6 attempts verifying next_attempt_at schedule
      await superC.query(
        `UPDATE webhook_deliveries SET status = 'pending', attempts = 0, next_attempt_at = now() WHERE id = $1`,
        [pingDelivery.id],
      );

      let simulatedNow = Date.now();
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        // Make delivery due at current DB time for claim
        await superC.query(
          `UPDATE webhook_deliveries SET next_attempt_at = now() - interval '1 second' WHERE id = $1`,
          [pingDelivery.id],
        );
        const nowCopy = simulatedNow;
        const sum = await processPendingDeliveries({
        claimWorkspaceIds: [...ownWorkspaceIds],
          batchSize: 10,
          ssrfOptions: { allowLoopbackForTest: true },
          now: () => new Date(nowCopy),
        });
        assert.equal(sum.claimed, 1);

        const row = await superC.query<{
          status: string;
          attempts: number;
          next_attempt_at: Date;
          response_status: number;
        }>(`SELECT status, attempts, next_attempt_at, response_status FROM webhook_deliveries WHERE id = $1`, [
          pingDelivery.id,
        ]);
        assert.equal(row.rows[0].attempts, attempt);
        assert.equal(row.rows[0].response_status, 500);

        const expectedDelay = computeNextRetryDelayMs(attempt);
        if (expectedDelay !== null) {
          assert.equal(row.rows[0].status, 'pending');
          const delta = row.rows[0].next_attempt_at.getTime() - nowCopy;
          assert.equal(delta, expectedDelay, `attempt ${attempt} backoff mismatch`);
          simulatedNow += expectedDelay;
        } else {
          assert.equal(row.rows[0].status, 'failed');
        }
      }

      // Now simulate 9 more permanently failed deliveries (total 10 consecutive failures) -> auto-disable
      for (let i = 2; i <= AUTO_DISABLE_FAILURES; i++) {
        const dRes = await app.inject({
          method: 'POST',
          url: `/webhooks/${wh.id}/test`,
          headers: auth(owner.jwt),
        });
        assert.equal(dRes.statusCode, 202);
        const d = JSON.parse(dRes.body) as { id: string };
        // Age the ping so the 5-per-hour test-ping cap does not interfere with this loop.
        await superC.query(`UPDATE webhook_deliveries SET created_at = now() - interval '2 hours' WHERE id = $1`, [d.id]);
        // Advance to final attempt (attempts = MAX_ATTEMPTS - 1) so next failure marks delivery 'failed'
        await superC.query(
          `UPDATE webhook_deliveries SET attempts = $1, next_attempt_at = now() - interval '1 second' WHERE id = $2`,
          [MAX_ATTEMPTS - 1, d.id],
        );
        const sum = await processPendingDeliveries({
        claimWorkspaceIds: [...ownWorkspaceIds],
          batchSize: 10,
          ssrfOptions: { allowLoopbackForTest: true },
        });
        assert.equal(sum.failed, 1);
        if (i === AUTO_DISABLE_FAILURES) {
          assert.equal(sum.autoDisabled, 1);
        }
      }

      // Verify webhook is auto-disabled with failureCount = 10 and a reason
      const listAfter = await app.inject({
        method: 'GET',
        url: `/workspaces/${owner.workspaceId}/webhooks`,
        headers: auth(owner.jwt),
      });
      assert.equal(listAfter.statusCode, 200);
      const hooks = (JSON.parse(listAfter.body) as {
        items: Array<{ id: string; enabled: boolean; failureCount: number; disabledReason: string | null }>;
      }).items;
      const hook = hooks.find((h) => h.id === wh.id);
      assert.ok(hook);
      assert.equal(hook!.enabled, false);
      assert.equal(hook!.failureCount, AUTO_DISABLE_FAILURES);
      assert.ok(hook!.disabledReason && hook!.disabledReason.includes('10'));

      // Re-enabling via PATCH resets failureCount and disabledReason
      const reEnable = await app.inject({
        method: 'PATCH',
        url: `/webhooks/${wh.id}`,
        headers: auth(owner.jwt),
        payload: { enabled: true },
      });
      assert.equal(reEnable.statusCode, 200, reEnable.body);
      const reEnabled = JSON.parse(reEnable.body) as {
        enabled: boolean;
        failureCount: number;
        disabledReason: string | null;
      };
      assert.equal(reEnabled.enabled, true);
      assert.equal(reEnabled.failureCount, 0);
      assert.equal(reEnabled.disabledReason, null);
    });
  } finally {
    await receiver.close();
  }
});
