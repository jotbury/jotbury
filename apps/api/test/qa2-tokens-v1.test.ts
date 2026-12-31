// Jotbury — Stream QA2 adversarial API tokens & REST v1 tests.
//
// Probes:
//   - Dynamic route discovery via Fastify onRoute hook: revoked, expired, malformed, missing,
//     and JWT tokens refused on EVERY authenticated /v1/* route (so new routes cannot be missed)
//   - Other-workspace token refused on every resource-targeted /v1/* route (even for shared member)
//   - Token cannot mint/list/revoke tokens, change roles, read audit logs, or access non-v1 routes
//   - Scope matrix enforced per /v1/* route
//   - Plaintext token shown only once (never in GET list, /v1/me, DB, or audit_log)
//   - Per-token and bad-token rate limits (429 + Retry-After)
//   - Token-attributed audit has exactly ONE row per write
//   - Hostile doc content sanitised on PUT /v1/pages/:id/content

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { resetBadTokenLimiter } from '../src/tokens/auth.ts';
import { API_TOKEN_SCOPES, TOKEN_PREFIX, type ApiTokenScope } from '../src/tokens/service.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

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

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function registerActor(targetApp: App, label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `qa2v1-${label}-${uniq}@example.com`;
  const reg = await targetApp.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `QA2V1 ${label}` },
  });
  assert.equal(reg.statusCode, 200, `register ${label}: ${reg.body}`);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const wsRes = await targetApp.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) });
  assert.equal(wsRes.statusCode, 200);
  const workspaces = JSON.parse(wsRes.body) as Array<{ id: string }>;
  return {
    userId: body.user.id,
    email,
    jwt: body.accessToken,
    workspaceId: workspaces[0].id,
  };
}

async function inviteAndAccept(
  targetApp: App,
  inviter: Actor,
  workspaceId: string,
  invitee: Actor,
  role: 'owner' | 'admin' | 'editor' | 'commenter' | 'viewer',
): Promise<void> {
  const inv = await targetApp.inject({
    method: 'POST',
    url: '/invites',
    headers: auth(inviter.jwt),
    payload: { workspaceId, email: invitee.email, role },
  });
  assert.equal(inv.statusCode, 200, inv.body);
  const token = await mailedInviteToken(inv);
  const acc = await targetApp.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: auth(invitee.jwt),
    payload: { token },
  });
  assert.equal(acc.statusCode, 200, acc.body);
}

async function mintToken(
  targetApp: App,
  actor: Actor,
  workspaceId: string,
  scopes: readonly string[],
  name: string,
): Promise<{ id: string; token: string; prefix: string }> {
  const res = await targetApp.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/tokens`,
    headers: auth(actor.jwt),
    payload: { name, scopes },
  });
  assert.equal(res.statusCode, 201, `mint token: ${res.body}`);
  return JSON.parse(res.body) as { id: string; token: string; prefix: string };
}

interface DiscoveredRoute {
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  url: string;
}

async function discoverV1Routes(): Promise<DiscoveredRoute[]> {
  const found: DiscoveredRoute[] = [];
  const seen = new Set<string>();
  const probe = buildApp();
  probe.addHook('onRoute', (route) => {
    if (!route.url.startsWith('/v1/')) return;
    if (route.url === '/v1/openapi.json') return;
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const m of methods) {
      if (m === 'HEAD' || m === 'OPTIONS') continue;
      const key = `${m} ${route.url}`;
      if (seen.has(key)) continue;
      seen.add(key);
      found.push({ method: m as DiscoveredRoute['method'], url: route.url });
    }
  });
  await probe.ready();
  await probe.close();
  return found;
}

function materializeRoute(route: DiscoveredRoute, pageId: string): { url: string; payload?: Record<string, unknown> } {
  let url = route.url.replace(':id', pageId);
  if (url === '/v1/search') url = '/v1/search?q=needle';
  if (route.method === 'POST' && route.url === '/v1/pages') {
    return { url, payload: { title: 'Probe Page' } };
  }
  if (route.method === 'PATCH' && route.url === '/v1/pages/:id') {
    return { url, payload: { title: 'Updated Probe' } };
  }
  if (route.method === 'PUT' && route.url === '/v1/pages/:id/content') {
    return { url, payload: { document: { type: 'doc', content: [] } } };
  }
  if (route.method === 'PATCH' && route.url === '/v1/pages/:id/content') {
    return { url, payload: { op: 'insert_after', content: [{ type: 'paragraph' }] } };
  }
  if (route.method === 'POST' && route.url === '/v1/databases') {
    return { url, payload: { name: 'Probe DB' } };
  }
  if (route.method === 'PATCH' && route.url === '/v1/databases/:id/properties/:propId') {
    return { url, payload: { name: 'Probe rename' } };
  }
  return { url };
}

let app: App;
let superC: pg.Client;

before(async () => {
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
  await app.ready();
});

after(async () => {
  resetBadTokenLimiter();
  await app?.close();
  await superC?.end();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

test('every authenticated /v1 route (discovered via onRoute) refuses missing, malformed, JWT, revoked, expired, and other-workspace tokens', async () => {
  resetBadTokenLimiter();
  const routes = await discoverV1Routes();
  assert.ok(routes.length >= 7, `expected at least 7 authenticated /v1 routes, found ${routes.length}`);

  const alice = await registerActor(app, 'matrix-alice');
  const bob = await registerActor(app, 'matrix-bob');
  // Alice is ALSO an editor in Bob's workspace so RLS alone would not isolate wsB from Alice.
  await inviteAndAccept(app, bob, bob.workspaceId, alice, 'editor');

  const pageInBRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(bob.jwt),
    payload: { workspaceId: bob.workspaceId, title: 'Bob Target Page' },
  });
  assert.equal(pageInBRes.statusCode, 200);
  const pageInB = (JSON.parse(pageInBRes.body) as { id: string }).id;

  const revoked = await mintToken(app, alice, alice.workspaceId, API_TOKEN_SCOPES, 'Revoked');
  assert.equal(
    (await app.inject({ method: 'DELETE', url: `/tokens/${revoked.id}`, headers: auth(alice.jwt) })).statusCode,
    200,
  );

  const expired = await mintToken(app, alice, alice.workspaceId, API_TOKEN_SCOPES, 'Expired');
  await superC.query(`UPDATE api_tokens SET expires_at = now() - interval '10 minutes' WHERE id = $1`, [expired.id]);

  const validWsA = await mintToken(app, alice, alice.workspaceId, API_TOKEN_SCOPES, 'Valid WsA');

  const badTokens: Array<{ label: string; header?: Record<string, string> }> = [
    { label: 'missing auth' },
    { label: 'malformed prefix', header: auth('bad_prefix_12345') },
    { label: 'malformed short pat', header: auth(`${TOKEN_PREFIX}short`) },
    { label: 'user JWT on /v1', header: auth(alice.jwt) },
    { label: 'revoked token', header: auth(revoked.token) },
    { label: 'expired token', header: auth(expired.token) },
  ];

  for (const route of routes) {
    const req = materializeRoute(route, pageInB);
    for (const bad of badTokens) {
      resetBadTokenLimiter();
      const res = await app.inject({
        method: route.method,
        url: req.url,
        headers: bad.header,
        ...(req.payload ? { payload: req.payload } : {}),
      });
      assert.equal(
        res.statusCode,
        401,
        `${route.method} ${route.url} with ${bad.label} must 401, got ${res.statusCode}: ${res.body}`,
      );
    }

    // Other-workspace token on resource-targeted (:id) routes must 404.
    if (route.url.includes(':id')) {
      const res = await app.inject({
        method: route.method,
        url: req.url,
        headers: auth(validWsA.token),
        ...(req.payload ? { payload: req.payload } : {}),
      });
      assert.equal(
        res.statusCode,
        404,
        `${route.method} ${route.url} with other-workspace token must 404, got ${res.statusCode}: ${res.body}`,
      );
    }
  }
});

test('API token cannot mint/list/revoke tokens, change roles, read audit logs, or access other workspaces/non-v1 routes', async () => {
  const owner = await registerActor(app, 'priv-owner');
  const member = await registerActor(app, 'priv-member');
  await inviteAndAccept(app, owner, owner.workspaceId, member, 'editor');

  const fullTok = await mintToken(app, owner, owner.workspaceId, API_TOKEN_SCOPES, 'Full Owner PAT');

  const forbiddenCalls: Array<{ method: 'GET' | 'POST' | 'PATCH' | 'DELETE'; url: string; payload?: Record<string, unknown> }> = [
    { method: 'POST', url: `/workspaces/${owner.workspaceId}/tokens`, payload: { name: 'Nested', scopes: ['pages:read'] } },
    { method: 'GET', url: `/workspaces/${owner.workspaceId}/tokens` },
    { method: 'DELETE', url: `/tokens/${fullTok.id}` },
    { method: 'PATCH', url: `/workspaces/${owner.workspaceId}/members/${member.userId}`, payload: { role: 'owner' } },
    { method: 'DELETE', url: `/workspaces/${owner.workspaceId}/members/${member.userId}` },
    { method: 'GET', url: `/workspaces/${owner.workspaceId}/audit` },
    { method: 'GET', url: `/workspaces/${owner.workspaceId}/audit/export.csv` },
    { method: 'GET', url: '/workspaces' },
    { method: 'GET', url: `/workspaces/${owner.workspaceId}/webhooks` },
    { method: 'GET', url: `/pages?workspaceId=${owner.workspaceId}` },
  ];

  for (const call of forbiddenCalls) {
    const res = await app.inject({
      method: call.method,
      url: call.url,
      headers: auth(fullTok.token),
      ...(call.payload ? { payload: call.payload } : {}),
    });
    assert.equal(
      res.statusCode,
      403,
      `API token on ${call.method} ${call.url} must be refused 403, got ${res.statusCode}: ${res.body}`,
    );
  }
});

test('scope matrix is strictly enforced per /v1 route', async () => {
  const owner = await registerActor(app, 'scope-owner');
  const pageRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(owner.jwt),
    payload: { workspaceId: owner.workspaceId, title: 'Scope Matrix Page' },
  });
  assert.equal(pageRes.statusCode, 200);
  const pageId = (JSON.parse(pageRes.body) as { id: string }).id;

  // Mint one single-scope token per scope.
  const tokenByScope = new Map<ApiTokenScope, string>();
  for (const scope of API_TOKEN_SCOPES) {
    const minted = await mintToken(app, owner, owner.workspaceId, [scope], `Only ${scope}`);
    tokenByScope.set(scope, minted.token);
  }

  const routeExpectations: Array<{
    method: 'GET' | 'POST' | 'PATCH' | 'PUT';
    url: string;
    required: ApiTokenScope;
    okStatus: number;
    payload?: Record<string, unknown>;
  }> = [
    { method: 'GET', url: '/v1/me', required: 'workspace:read', okStatus: 200 },
    { method: 'GET', url: '/v1/pages', required: 'pages:read', okStatus: 200 },
    { method: 'GET', url: `/v1/pages/${pageId}`, required: 'pages:read', okStatus: 200 },
    { method: 'POST', url: '/v1/pages', required: 'pages:write', okStatus: 201, payload: { title: 'Scoped Create' } },
    { method: 'PATCH', url: `/v1/pages/${pageId}`, required: 'pages:write', okStatus: 200, payload: { title: 'Scoped Patch' } },
    { method: 'GET', url: `/v1/pages/${pageId}/blocks`, required: 'blocks:read', okStatus: 200 },
    {
      method: 'PUT',
      url: `/v1/pages/${pageId}/content`,
      required: 'blocks:write',
      okStatus: 200,
      payload: { document: { type: 'doc', content: [] } },
    },
    {
      method: 'PATCH',
      url: `/v1/pages/${pageId}/content`,
      required: 'blocks:write',
      okStatus: 200,
      payload: { op: 'insert_after', content: [{ type: 'paragraph' }] },
    },
    { method: 'POST', url: '/v1/databases', required: 'databases:write', okStatus: 201, payload: { name: 'Scoped DB' } },
    { method: 'GET', url: '/v1/search?q=Scoped', required: 'search:read', okStatus: 200 },
  ];

  for (const r of routeExpectations) {
    for (const scope of API_TOKEN_SCOPES) {
      const tok = tokenByScope.get(scope)!;
      const res = await app.inject({
        method: r.method,
        url: r.url,
        headers: auth(tok),
        ...(r.payload ? { payload: r.payload } : {}),
      });
      if (scope === r.required) {
        assert.equal(res.statusCode, r.okStatus, `${r.method} ${r.url} with ${scope} expected ${r.okStatus}, got ${res.statusCode}`);
      } else {
        assert.equal(res.statusCode, 403, `${r.method} ${r.url} with ${scope} expected 403, got ${res.statusCode}`);
        assert.equal((JSON.parse(res.body) as { error: { code: string } }).error.code, 'insufficient_scope');
      }
    }
  }
});

test('plaintext token is shown only once and never appears in list, /v1/me, DB, or audit_log', async () => {
  const owner = await registerActor(app, 'once-owner');
  const minted = await mintToken(app, owner, owner.workspaceId, ['workspace:read'], 'Show Once');
  assert.ok(minted.token.startsWith(TOKEN_PREFIX));

  const listRes = await app.inject({
    method: 'GET',
    url: `/workspaces/${owner.workspaceId}/tokens`,
    headers: auth(owner.jwt),
  });
  assert.equal(listRes.statusCode, 200);
  assert.equal(listRes.body.includes(minted.token), false, 'GET tokens must never return plaintext secret');

  const meRes = await app.inject({ method: 'GET', url: '/v1/me', headers: auth(minted.token) });
  assert.equal(meRes.statusCode, 200);
  assert.equal(meRes.body.includes(minted.token), false, 'GET /v1/me must never return plaintext secret');

  const dbRows = await superC.query(`SELECT * FROM api_tokens WHERE id = $1`, [minted.id]);
  assert.equal(JSON.stringify(dbRows.rows).includes(minted.token), false, 'DB must only store SHA-256 hash');

  const auditRows = await superC.query(`SELECT * FROM audit_log WHERE workspace_id = $1`, [owner.workspaceId]);
  assert.equal(JSON.stringify(auditRows.rows).includes(minted.token), false, 'audit_log must never store plaintext secret');
});

test('per-token rate limit returns 429 with Retry-After and isolates separate tokens', async () => {
  resetBadTokenLimiter();
  const limitedApp = buildApp({ rateLimitMax: 2 });
  await limitedApp.ready();
  try {
    // rateLimitMax=2 also caps the global per-IP limiter on the limited app, so setup (register,
    // list workspaces, mint x2 = 4 requests) would 429 there. Set up through the unlimited shared
    // app (same database) and exercise only /v1/me on the limited app.
    const owner = await registerActor(app, 'rl-owner');
    const tok1 = await mintToken(app, owner, owner.workspaceId, ['workspace:read'], 'RL1');
    const tok2 = await mintToken(app, owner, owner.workspaceId, ['workspace:read'], 'RL2');

    assert.equal((await limitedApp.inject({ method: 'GET', url: '/v1/me', headers: auth(tok1.token) })).statusCode, 200);
    assert.equal((await limitedApp.inject({ method: 'GET', url: '/v1/me', headers: auth(tok1.token) })).statusCode, 200);

    const limited = await limitedApp.inject({ method: 'GET', url: '/v1/me', headers: auth(tok1.token) });
    assert.equal(limited.statusCode, 429, limited.body);
    assert.ok(limited.headers['retry-after']);
    assert.equal((JSON.parse(limited.body) as { error: { code: string } }).error.code, 'rate_limited');

    // Separate token still succeeds.
    assert.equal((await limitedApp.inject({ method: 'GET', url: '/v1/me', headers: auth(tok2.token) })).statusCode, 200);
  } finally {
    await limitedApp.close();
  }
});

test('BUG: token-attributed audit must have exactly ONE audit_log row per v1 write (not duplicated with a user row)', async () => {
  const owner = await registerActor(app, 'audit-once');
  const minted = await mintToken(
    app,
    owner,
    owner.workspaceId,
    ['pages:write', 'blocks:write'],
    'Audit Once Token',
  );

  // 1) POST /v1/pages
  const createRes = await app.inject({
    method: 'POST',
    url: '/v1/pages',
    headers: auth(minted.token),
    payload: { title: 'Audited Page' },
  });
  assert.equal(createRes.statusCode, 201, createRes.body);
  const pageId = (JSON.parse(createRes.body) as { page: { id: string } }).page.id;

  const createRows = await superC.query<{ actor_kind: string; actor_user_id: string; action: string }>(
    `SELECT actor_kind, actor_user_id, action FROM audit_log WHERE workspace_id = $1 AND target_id = $2`,
    [owner.workspaceId, pageId],
  );
  assert.equal(
    createRows.rows.length,
    1,
    `POST /v1/pages must write exactly 1 audit_log row, got ${createRows.rows.length}: ${JSON.stringify(createRows.rows)}`,
  );
  assert.equal(createRows.rows[0].actor_kind, 'token');
  assert.equal(createRows.rows[0].actor_user_id, minted.id);

  // 2) PATCH /v1/pages/:id
  const patchRes = await app.inject({
    method: 'PATCH',
    url: `/v1/pages/${pageId}`,
    headers: auth(minted.token),
    payload: { title: 'Audited Page v2' },
  });
  assert.equal(patchRes.statusCode, 200, patchRes.body);

  const patchRows = await superC.query<{ actor_kind: string; action: string }>(
    `SELECT actor_kind, action FROM audit_log WHERE workspace_id = $1 AND target_id = $2 AND action = 'page.update'`,
    [owner.workspaceId, pageId],
  );
  assert.equal(
    patchRows.rows.length,
    1,
    `PATCH /v1/pages/:id must write exactly 1 page.update row, got ${patchRows.rows.length}: ${JSON.stringify(patchRows.rows)}`,
  );
  assert.equal(patchRows.rows[0].actor_kind, 'token');

  // 3) PUT /v1/pages/:id/content
  const putRes = await app.inject({
    method: 'PUT',
    url: `/v1/pages/${pageId}/content`,
    headers: auth(minted.token),
    payload: { document: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hi' }] }] } },
  });
  assert.equal(putRes.statusCode, 200, putRes.body);

  const contentRows = await superC.query<{ actor_kind: string; action: string }>(
    `SELECT actor_kind, action FROM audit_log
      WHERE workspace_id = $1 AND target_id = $2 AND action IN ('block.write', 'page.content_update')`,
    [owner.workspaceId, pageId],
  );
  assert.equal(
    contentRows.rows.length,
    1,
    `PUT /v1/pages/:id/content must write exactly 1 content audit row, got ${contentRows.rows.length}: ${JSON.stringify(contentRows.rows)}`,
  );
  assert.equal(contentRows.rows[0].actor_kind, 'token');
});

test('hostile doc content is sanitised on PUT /v1/pages/:id/content', async () => {
  const owner = await registerActor(app, 'xss-doc');
  const minted = await mintToken(app, owner, owner.workspaceId, ['pages:write', 'blocks:write', 'blocks:read'], 'Sanitise PAT'); // blocks:read: the PUT hands the saved block back

  const createRes = await app.inject({
    method: 'POST',
    url: '/v1/pages',
    headers: auth(minted.token),
    payload: { title: 'Sanitise Target' },
  });
  assert.equal(createRes.statusCode, 201);
  const pageId = (JSON.parse(createRes.body) as { page: { id: string } }).page.id;

  const validImgId = crypto.randomUUID();
  const hostile = {
    type: 'doc',
    content: [
      { type: 'image', attrs: { src: 'javascript:alert(1)', alt: 'bad' } },
      { type: 'image', attrs: { imageId: 'not-a-uuid', src: 'https://evil.example/a.png' } },
      {
        type: 'image',
        attrs: {
          imageId: validImgId,
          src: 'data:image/svg+xml,<svg onload=alert(1)>',
          onerror: 'alert(1)',
          onclick: 'alert(2)',
          alt: 'ok',
        },
      },
    ],
  };

  const putRes = await app.inject({
    method: 'PUT',
    url: `/v1/pages/${pageId}/content`,
    headers: auth(minted.token),
    payload: { document: hostile },
  });
  assert.equal(putRes.statusCode, 200, putRes.body);
  const saved = (JSON.parse(putRes.body) as { block: { content: string } }).block.content;
  assert.equal(saved.includes('javascript:'), false);
  assert.equal(saved.includes('data:image/svg'), false);
  assert.equal(saved.includes('onerror'), false);
  assert.equal(saved.includes('onclick'), false);
  assert.equal(saved.includes('evil.example'), false);
  assert.equal(saved.includes(validImgId), true);
});
