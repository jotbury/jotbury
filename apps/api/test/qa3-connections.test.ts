// Jotbury — Stream QA3 adversarial integration tests for Connections & Page Suggestions.
//
// Probes:
//   - Dynamic route discovery via Fastify onRoute hook: read/comment/suggest/edit levels
//     get exact allowed methods on every /v1/* route; non-/v1 routes reject connection tokens
//   - Subtree scope escape via page move (out of / into scope) and parentId tricks
//   - Creator removal and demotion => connection / write access dead immediately
//   - Rotate and revoke immediately invalidate old token and old signing secret
//   - reads_untrusted_content cannot be switched off via PATCH (BUG)
//   - Suggestion accept respects accepter's page write access and re-sanitises hostile content (BUG)
//   - Connection listing never leaks secrets or other workspaces (HTTP + raw RLS)

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import { signWebhookPayload } from '../src/webhooks/crypto.ts';
import { resetHookRateLimiter } from '../src/routes/hooks.ts';
import { resetBadTokenLimiter } from '../src/tokens/auth.ts';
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

interface Actor {
  userId: string;
  email: string;
  jwt: string;
  workspaceId: string;
}

interface CreatedConn {
  id: string;
  name: string;
  kind: string;
  level: string;
  effectiveLevel: string;
  scope: string;
  pageIds: string[];
  readsUntrustedContent: boolean;
  token: string;
  signingSecret: string;
  tokenPrefix: string;
  hookPath: string;
}

interface DiscoveredRoute {
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  url: string;
}

let superC: pg.Client;
let app: App;
let savedSecretKey: string | undefined;

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

function makeDoc(text: string) {
  return {
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
  };
}

function signedHookHeaders(
  secret: string,
  rawBody: string,
  opts: { timestamp?: string; deliveryId?: string } = {},
) {
  const ts = opts.timestamp ?? String(Math.floor(Date.now() / 1000));
  const deliveryId = opts.deliveryId ?? `qa3-${crypto.randomUUID()}`;
  const sig = signWebhookPayload(secret, ts, rawBody);
  return {
    'content-type': 'application/json',
    'x-jotbury-signature': sig,
    'x-jotbury-timestamp': ts,
    'x-jotbury-delivery': deliveryId,
  };
}

async function registerActor(label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `qa3conn-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `QA3Conn ${label}` },
  });
  assert.equal(reg.statusCode, 200, `register ${label}: ${reg.body}`);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const wsRes = await app.inject({
    method: 'GET',
    url: '/workspaces',
    headers: auth(body.accessToken),
  });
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

async function createPage(
  actor: Actor,
  workspaceId: string,
  opts: {
    title?: string;
    parentId?: string;
    visibility?: 'workspace' | 'teamspace' | 'private';
    teamspaceId?: string;
  } = {},
): Promise<{ id: string; title: string }> {
  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/pages`,
    headers: auth(actor.jwt),
    payload: {
      title: opts.title ?? 'QA3 Conn Page',
      ...(opts.parentId ? { parentId: opts.parentId } : {}),
      ...(opts.visibility ? { visibility: opts.visibility } : {}),
      ...(opts.teamspaceId ? { teamspaceId: opts.teamspaceId } : {}),
    },
  });
  assert.equal(res.statusCode, 200, `createPage: ${res.body}`);
  return JSON.parse(res.body) as { id: string; title: string };
}

async function createConn(
  actor: Actor,
  workspaceId: string,
  payload: Record<string, unknown>,
): Promise<CreatedConn> {
  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/connections`,
    headers: auth(actor.jwt),
    payload,
  });
  assert.equal(res.statusCode, 201, `createConn: ${res.body}`);
  return JSON.parse(res.body) as CreatedConn;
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

function materializeV1Route(
  route: DiscoveredRoute,
  pageId: string,
  db: { id: string; rowId: string; propId: string },
): { url: string; payload?: Record<string, unknown> } {
  const target = route.url.startsWith('/v1/databases/')
    ? db.id
    : route.url.startsWith('/v1/rows/')
      ? db.rowId
      : pageId;
  let url = route.url.replace(':id', target).replace(':propId', db.propId);
  if (route.method === 'POST' && route.url === '/v1/databases') return { url, payload: { name: 'Matrix DB' } };
  if (route.method === 'PATCH' && route.url === '/v1/databases/:id/properties/:propId') {
    return { url, payload: { name: `Matrix renamed ${Math.random().toString(36).slice(2, 8)}` } };
  }
  if (route.method === 'PATCH' && route.url === '/v1/pages/:id/content') {
    return { url, payload: { op: 'insert_after', content: [{ type: 'paragraph' }] } };
  }
  if (route.method === 'POST' && route.url === '/v1/databases/:id/query') return { url, payload: {} };
  if (route.method === 'POST' && route.url === '/v1/databases/:id/rows') {
    return { url, payload: { title: 'Matrix row' } };
  }
  if (route.method === 'POST' && route.url === '/v1/databases/:id/properties') {
    return { url, payload: { name: 'Matrix property', type: 'text' } };
  }
  if (route.method === 'PATCH' && route.url === '/v1/rows/:id') {
    return { url, payload: { title: 'Matrix row patched' } };
  }
  if (url === '/v1/search') url = '/v1/search?q=RouteMatrix';
  if (route.method === 'POST' && route.url === '/v1/pages') {
    return { url, payload: { title: 'Matrix Created Page' } };
  }
  if (route.method === 'PATCH' && route.url === '/v1/pages/:id') {
    return { url, payload: { title: 'RouteMatrix Patched' } };
  }
  if (route.method === 'PUT' && route.url === '/v1/pages/:id/content') {
    return { url, payload: { document: makeDoc('Matrix edit content') } };
  }
  if (route.method === 'POST' && route.url === '/v1/pages/:id/comments') {
    return { url, payload: { body: 'Matrix comment' } };
  }
  if (route.method === 'POST' && route.url === '/v1/pages/:id/suggestions') {
    return { url, payload: { document: makeDoc('Matrix suggestion'), summary: 'Suggest' } };
  }
  return { url };
}

function isAllowedForLevel(
  level: 'read' | 'comment' | 'suggest' | 'edit',
  route: DiscoveredRoute,
): boolean {
  if (route.method === 'GET') return true;
  if (route.method === 'POST' && route.url === '/v1/databases/:id/query') return true;
  if (level === 'edit') return true;
  if (level === 'comment') return route.method === 'POST' && route.url === '/v1/pages/:id/comments';
  if (level === 'suggest') return route.method === 'POST' && route.url === '/v1/pages/:id/suggestions';
  return false;
}

before(async () => {
  savedSecretKey = process.env.WEBHOOK_SECRET_KEY;
  process.env.WEBHOOK_SECRET_KEY = TEST_SECRET_KEY;
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
  await app.ready();
});

after(async () => {
  if (savedSecretKey === undefined) delete process.env.WEBHOOK_SECRET_KEY;
  else process.env.WEBHOOK_SECRET_KEY = savedSecretKey;
  resetHookRateLimiter();
  resetBadTokenLimiter();
  await app?.close();
  await superC?.end();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

test('onRoute discovery: every /v1 route enforces exact read/comment/suggest/edit level matrix and non-/v1 routes reject connection tokens', async () => {
  const routes = await discoverV1Routes();
  assert.ok(routes.length >= 11, `expected >= 11 /v1 routes (including comments & suggestions), found ${routes.length}`);

  const owner = await registerActor('onroute');
  const page = await createPage(owner, owner.workspaceId, { title: 'RouteMatrix Target' });

  const dbRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/databases`,
    headers: auth(owner.jwt),
    payload: { name: 'RouteMatrix DB' },
  });
  assert.equal(dbRes.statusCode, 200, dbRes.body);
  const dbId = (JSON.parse(dbRes.body) as { id: string }).id;
  const rowRes = await app.inject({
    method: 'POST',
    url: `/databases/${dbId}/rows`,
    headers: auth(owner.jwt),
    payload: { title: 'RouteMatrix row' },
  });
  assert.ok(rowRes.statusCode === 200 || rowRes.statusCode === 201, rowRes.body);
  const propRes = await app.inject({
    method: 'POST',
    url: `/databases/${dbId}/properties`,
    headers: auth(owner.jwt),
    payload: { name: 'Matrix prop', type: 'text' },
  });
  assert.equal(propRes.statusCode, 200, propRes.body);
  const database = {
    id: dbId,
    rowId: (JSON.parse(rowRes.body) as { id: string }).id,
    propId: (JSON.parse(propRes.body) as { id: string }).id,
  };

  const levels = ['read', 'comment', 'suggest', 'edit'] as const;
  const conns = new Map<(typeof levels)[number], CreatedConn>();
  for (const level of levels) {
    conns.set(
      level,
      await createConn(owner, owner.workspaceId, {
        name: `Level ${level}`,
        kind: 'custom',
        level,
      }),
    );
  }

  for (const level of levels) {
    const conn = conns.get(level)!;
    for (const route of routes) {
      const req = materializeV1Route(route, page.id, database);
      const res = await app.inject({
        method: route.method,
        url: req.url,
        headers: auth(conn.token),
        ...(req.payload ? { payload: req.payload } : {}),
      });
      const expectedAllowed = isAllowedForLevel(level, route);
      if (expectedAllowed) {
        assert.ok(
          res.statusCode === 200 || res.statusCode === 201,
          `level=${level} on ${route.method} ${route.url} should succeed, got ${res.statusCode}: ${res.body}`,
        );
      } else {
        assert.equal(
          res.statusCode,
          403,
          `level=${level} on ${route.method} ${route.url} must return 403, got ${res.statusCode}: ${res.body}`,
        );
      }
    }
  }

  // Connection token (even edit) must never reach management or non-v1 routes.
  const editConn = conns.get('edit')!;
  const forbiddenNonV1: Array<{ method: 'GET' | 'POST' | 'PATCH' | 'DELETE'; url: string; payload?: Record<string, unknown> }> = [
    { method: 'GET', url: '/workspaces' },
    { method: 'GET', url: `/workspaces/${owner.workspaceId}/connections` },
    { method: 'POST', url: `/workspaces/${owner.workspaceId}/connections`, payload: { name: 'Esc', kind: 'custom', level: 'edit' } },
    { method: 'PATCH', url: `/connections/${editConn.id}`, payload: { enabled: false } },
    { method: 'POST', url: `/connections/${editConn.id}/rotate` },
    { method: 'DELETE', url: `/connections/${editConn.id}` },
    { method: 'GET', url: `/pages?workspaceId=${owner.workspaceId}` },
    { method: 'GET', url: `/pages/${page.id}/suggestions` },
  ];
  for (const call of forbiddenNonV1) {
    const res = await app.inject({
      method: call.method,
      url: call.url,
      headers: auth(editConn.token),
      ...(call.payload ? { payload: call.payload } : {}),
    });
    assert.equal(
      res.statusCode,
      403,
      `edit connection token on ${call.method} ${call.url} must 403, got ${res.statusCode}: ${res.body}`,
    );
  }
});

test('subtree scope escape: moving pages out of / into scope and parentId tricks are strictly enforced', async () => {
  const owner = await registerActor('scope-escape');
  const otherTenant = await registerActor('scope-other');
  const foreignPage = await createPage(otherTenant, otherTenant.workspaceId, { title: 'Foreign Page' });

  const rootIn = await createPage(owner, owner.workspaceId, { title: 'InScopeRoot UniqueTokenIn' });
  const child = await createPage(owner, owner.workspaceId, {
    title: 'MovableChild UniqueTokenChild',
    parentId: rootIn.id,
  });
  const rootOut = await createPage(owner, owner.workspaceId, { title: 'OutScopeRoot UniqueTokenOut' });

  const scoped = await createConn(owner, owner.workspaceId, {
    name: 'Scoped Edit',
    kind: 'n8n',
    level: 'edit',
    scope: 'pages',
    pageIds: [rootIn.id],
  });

  // 1. Before move: child is in scope.
  assert.equal(
    (await app.inject({ method: 'GET', url: `/v1/pages/${child.id}`, headers: auth(scoped.token) })).statusCode,
    200,
  );

  // 2. Move child OUT of scope (under rootOut) -> immediately 403 on every v1 route and hook.
  const moveOut = await app.inject({
    method: 'PATCH',
    url: `/pages/${child.id}`,
    headers: auth(owner.jwt),
    payload: { parentId: rootOut.id },
  });
  assert.equal(moveOut.statusCode, 200, moveOut.body);

  for (const req of [
    { method: 'GET' as const, url: `/v1/pages/${child.id}` },
    { method: 'GET' as const, url: `/v1/pages/${child.id}/blocks` },
    { method: 'GET' as const, url: `/v1/pages/${child.id}/comments` },
    { method: 'GET' as const, url: `/v1/pages/${child.id}/suggestions` },
    { method: 'PATCH' as const, url: `/v1/pages/${child.id}`, payload: { title: 'Escaped' } },
    { method: 'PUT' as const, url: `/v1/pages/${child.id}/content`, payload: { document: makeDoc('Escaped') } },
    { method: 'POST' as const, url: `/v1/pages/${child.id}/comments`, payload: { body: 'Escaped' } },
    { method: 'POST' as const, url: `/v1/pages/${child.id}/suggestions`, payload: { document: makeDoc('Escaped') } },
  ]) {
    const res = await app.inject({
      method: req.method,
      url: req.url,
      headers: auth(scoped.token),
      ...(req.payload ? { payload: req.payload } : {}),
    });
    assert.equal(res.statusCode, 403, `moved-out child ${req.method} ${req.url} must 403, got ${res.statusCode}`);
  }

  const hookOutBody = JSON.stringify({ action: 'append', pageId: child.id, document: makeDoc('Escaped hook') });
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: `/hooks/${scoped.id}`,
        headers: signedHookHeaders(scoped.signingSecret, hookOutBody),
        payload: hookOutBody,
      })
    ).statusCode,
    403,
  );

  // 3. Move child BACK INTO scope (under rootIn) -> immediately reachable again.
  const moveBack = await app.inject({
    method: 'PATCH',
    url: `/pages/${child.id}`,
    headers: auth(owner.jwt),
    payload: { parentId: rootIn.id },
  });
  assert.equal(moveBack.statusCode, 200, moveBack.body);
  assert.equal(
    (await app.inject({ method: 'GET', url: `/v1/pages/${child.id}`, headers: auth(scoped.token) })).statusCode,
    200,
  );

  // 4. parentId tricks on POST /v1/pages, GET /v1/pages?parentId, PATCH /v1/pages/:id, and POST /hooks/:id.
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/v1/pages',
        headers: auth(scoped.token),
        payload: { title: 'Under OutOfScope', parentId: rootOut.id },
      })
    ).statusCode,
    403,
  );
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/v1/pages',
        headers: auth(scoped.token),
        payload: { title: 'Null Parent', parentId: null },
      })
    ).statusCode,
    403,
  );
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/v1/pages',
        headers: auth(scoped.token),
        payload: { title: 'Cross Tenant Parent', parentId: foreignPage.id },
      })
    ).statusCode,
    404,
  );
  assert.equal(
    (
      await app.inject({
        method: 'GET',
        url: `/v1/pages?parentId=${rootOut.id}`,
        headers: auth(scoped.token),
      })
    ).statusCode,
    403,
  );

  // PATCH /v1/pages/:id trying to smuggle parentId must not re-parent the page.
  const patchSmuggle = await app.inject({
    method: 'PATCH',
    url: `/v1/pages/${child.id}`,
    headers: auth(scoped.token),
    payload: { title: 'Still In Scope', parentId: rootOut.id },
  });
  assert.equal(patchSmuggle.statusCode, 200);
  assert.equal((JSON.parse(patchSmuggle.body) as { page: { parentId: string } }).page.parentId, rootIn.id);

  // /v1/search must filter out out-of-scope pages.
  const searchRes = await app.inject({
    method: 'GET',
    url: '/v1/search?q=UniqueTokenOut',
    headers: auth(scoped.token),
  });
  assert.equal(searchRes.statusCode, 200);
  const searchItems = (JSON.parse(searchRes.body) as { items: Array<{ id?: string; pageId?: string }> }).items;
  assert.equal(searchItems.length, 0, 'search must not leak out-of-scope pages');

  // Inbound hook create with out-of-scope or null parentId must 403.
  for (const parentId of [rootOut.id, null]) {
    const createBody = JSON.stringify({ action: 'create', title: 'Hook Escape', parentId });
    const res = await app.inject({
      method: 'POST',
      url: `/hooks/${scoped.id}`,
      headers: signedHookHeaders(scoped.signingSecret, createBody),
      payload: createBody,
    });
    assert.equal(res.statusCode, 403, `hook create with parentId=${String(parentId)} must 403, got ${res.statusCode}`);
  }
});

test('creator removed from workspace kills connection immediately across /v1 and /hooks; demotion to viewer kills writes', async () => {
  const owner = await registerActor('kill-owner');
  const admin = await registerActor('kill-admin');
  await inviteAndAccept(owner, owner.workspaceId, admin, 'admin');

  const page = await createPage(owner, owner.workspaceId, { title: 'Creator Lifecycle Target' });
  const conn = await createConn(admin, owner.workspaceId, {
    name: 'Admin Bot',
    kind: 'n8n',
    level: 'edit',
  });

  // Demote admin -> viewer: direct writes, comments, and edit hooks fail immediately (403).
  const demote = await app.inject({
    method: 'PATCH',
    url: `/workspaces/${owner.workspaceId}/members/${admin.userId}`,
    headers: auth(owner.jwt),
    payload: { role: 'viewer' },
  });
  assert.equal(demote.statusCode, 200, demote.body);

  assert.equal(
    (
      await app.inject({
        method: 'PUT',
        url: `/v1/pages/${page.id}/content`,
        headers: auth(conn.token),
        payload: { document: makeDoc('Blocked after demote') },
      })
    ).statusCode,
    403,
  );
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: `/v1/pages/${page.id}/comments`,
        headers: auth(conn.token),
        payload: { body: 'Blocked comment after demote' },
      })
    ).statusCode,
    403,
  );
  const hookAfterDemote = JSON.stringify({ action: 'append', pageId: page.id, document: makeDoc('Blocked hook') });
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: `/hooks/${conn.id}`,
        headers: signedHookHeaders(conn.signingSecret, hookAfterDemote),
        payload: hookAfterDemote,
      })
    ).statusCode,
    403,
  );

  // Remove creator from workspace completely: every /v1 route returns 401 and /hooks returns 403.
  const remove = await app.inject({
    method: 'DELETE',
    url: `/workspaces/${owner.workspaceId}/members/${admin.userId}`,
    headers: auth(owner.jwt),
  });
  assert.equal(remove.statusCode, 200, remove.body);

  assert.equal(
    (await app.inject({ method: 'GET', url: '/v1/me', headers: auth(conn.token) })).statusCode,
    401,
  );
  assert.equal(
    (await app.inject({ method: 'GET', url: `/v1/pages/${page.id}`, headers: auth(conn.token) })).statusCode,
    401,
  );
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: `/v1/pages/${page.id}/suggestions`,
        headers: auth(conn.token),
        payload: { document: makeDoc('After removal') },
      })
    ).statusCode,
    401,
  );

  const hookAfterRemove = JSON.stringify({ action: 'append', pageId: page.id, document: makeDoc('After removal') });
  const hookRemoveRes = await app.inject({
    method: 'POST',
    url: `/hooks/${conn.id}`,
    headers: signedHookHeaders(conn.signingSecret, hookAfterRemove),
    payload: hookAfterRemove,
  });
  assert.ok(
    hookRemoveRes.statusCode === 401 || hookRemoveRes.statusCode === 403,
    `hook after creator removal must fail 401/403, got ${hookRemoveRes.statusCode}`,
  );
});

test('BUG: demoting connection creator from admin to viewer should immediately disable the connection (including reads and suggestions)', async () => {
  const owner = await registerActor('demote-dead-owner');
  const admin = await registerActor('demote-dead-admin');
  await inviteAndAccept(owner, owner.workspaceId, admin, 'admin');

  const page = await createPage(owner, owner.workspaceId, { title: 'Demoted Creator Page' });
  const suggestConn = await createConn(admin, owner.workspaceId, {
    name: 'Admin Suggest Bot',
    kind: 'ai_agent',
    level: 'suggest',
  });

  // Demote admin to viewer: creator no longer has admin (members.manage) privileges.
  const demote = await app.inject({
    method: 'PATCH',
    url: `/workspaces/${owner.workspaceId}/members/${admin.userId}`,
    headers: auth(owner.jwt),
    payload: { role: 'viewer' },
  });
  assert.equal(demote.statusCode, 200, demote.body);

  // A connection created by a demoted admin should be dead immediately (401/403 on read & suggest).
  const readRes = await app.inject({
    method: 'GET',
    url: `/v1/pages/${page.id}`,
    headers: auth(suggestConn.token),
  });
  assert.ok(
    readRes.statusCode === 401 || readRes.statusCode === 403,
    `demoted creator's connection must be dead on GET /v1/pages/:id, got ${readRes.statusCode}`,
  );

  const sugRes = await app.inject({
    method: 'POST',
    url: `/v1/pages/${page.id}/suggestions`,
    headers: auth(suggestConn.token),
    payload: { document: makeDoc('Should be dead') },
  });
  assert.ok(
    sugRes.statusCode === 401 || sugRes.statusCode === 403,
    `demoted creator's connection must be dead on POST /v1/pages/:id/suggestions, got ${sugRes.statusCode}`,
  );
});

test('rotate and revoke invalidate old token and old signing secret immediately', async () => {
  const owner = await registerActor('rot-rev');
  const page = await createPage(owner, owner.workspaceId, { title: 'Rotate Revoke Page' });

  const conn = await createConn(owner, owner.workspaceId, {
    name: 'RotRev Bot',
    kind: 'n8n',
    level: 'edit',
  });

  // Rotate credentials.
  const rotRes = await app.inject({
    method: 'POST',
    url: `/connections/${conn.id}/rotate`,
    headers: auth(owner.jwt),
  });
  assert.equal(rotRes.statusCode, 200, rotRes.body);
  const rotated = JSON.parse(rotRes.body) as CreatedConn;

  // Old token fails immediately; new token works.
  assert.equal(
    (await app.inject({ method: 'GET', url: `/v1/pages/${page.id}`, headers: auth(conn.token) })).statusCode,
    401,
  );
  assert.equal(
    (await app.inject({ method: 'GET', url: `/v1/pages/${page.id}`, headers: auth(rotated.token) })).statusCode,
    200,
  );

  // Old signing secret fails immediately; new signing secret works.
  const body = JSON.stringify({ action: 'append', pageId: page.id, document: makeDoc('Rotated ok') });
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: `/hooks/${conn.id}`,
        headers: signedHookHeaders(conn.signingSecret, body),
        payload: body,
      })
    ).statusCode,
    401,
  );
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: `/hooks/${conn.id}`,
        headers: signedHookHeaders(rotated.signingSecret, body),
        payload: body,
      })
    ).statusCode,
    200,
  );

  // Revoke connection: new token and new signing secret both fail immediately.
  const revRes = await app.inject({
    method: 'DELETE',
    url: `/connections/${conn.id}`,
    headers: auth(owner.jwt),
  });
  assert.equal(revRes.statusCode, 200, revRes.body);

  assert.equal(
    (await app.inject({ method: 'GET', url: `/v1/pages/${page.id}`, headers: auth(rotated.token) })).statusCode,
    401,
  );
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: `/hooks/${conn.id}`,
        headers: signedHookHeaders(rotated.signingSecret, body),
        payload: body,
      })
    ).statusCode,
    401,
  );
});

test('BUG: reads_untrusted_content cannot be switched off via PATCH to escalate to edit', async () => {
  const owner = await registerActor('untrusted-latch');
  const page = await createPage(owner, owner.workspaceId, { title: 'L18 Latch Target' });

  const conn = await createConn(owner, owner.workspaceId, {
    name: 'Untrusted Agent',
    kind: 'ai_agent',
    level: 'suggest',
    readsUntrustedContent: true,
  });
  assert.equal(conn.readsUntrustedContent, true);
  assert.equal(conn.effectiveLevel, 'suggest');

  // Attempt to switch readsUntrustedContent off and escalate level to edit via PATCH.
  const patchRes = await app.inject({
    method: 'PATCH',
    url: `/connections/${conn.id}`,
    headers: auth(owner.jwt),
    payload: { readsUntrustedContent: false, level: 'edit' },
  });
  assert.ok(
    patchRes.statusCode === 400 || patchRes.statusCode === 403,
    `PATCH must refuse switching readsUntrustedContent from true to false, got ${patchRes.statusCode}: ${patchRes.body}`,
  );

  // Direct content write must remain forbidden.
  const putRes = await app.inject({
    method: 'PUT',
    url: `/v1/pages/${page.id}/content`,
    headers: auth(conn.token),
    payload: { document: makeDoc('Escalated silent write') },
  });
  assert.equal(putRes.statusCode, 403, 'untrusted connection must never gain direct write');
});

test('suggestion accept respects accepter page write access (viewer, teamspace viewer, private page)', async () => {
  const owner = await registerActor('sug-acc-owner');
  const wsViewer = await registerActor('sug-acc-viewer');
  const tsViewerWsEditor = await registerActor('sug-acc-tsviewer');
  const tsEditor = await registerActor('sug-acc-tseditor');

  await inviteAndAccept(owner, owner.workspaceId, wsViewer, 'viewer');
  await inviteAndAccept(owner, owner.workspaceId, tsViewerWsEditor, 'editor');
  await inviteAndAccept(owner, owner.workspaceId, tsEditor, 'editor');

  // Create a teamspace where tsViewerWsEditor is viewer and tsEditor is editor.
  const tsRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/teamspaces`,
    headers: auth(owner.jwt),
    payload: { name: 'Review Space' },
  });
  assert.equal(tsRes.statusCode, 200, tsRes.body);
  const ts = JSON.parse(tsRes.body) as { id: string };

  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: `/teamspaces/${ts.id}/members`,
        headers: auth(owner.jwt),
        payload: { userId: tsViewerWsEditor.userId, role: 'viewer' },
      })
    ).statusCode,
    200,
  );
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: `/teamspaces/${ts.id}/members`,
        headers: auth(owner.jwt),
        payload: { userId: tsEditor.userId, role: 'editor' },
      })
    ).statusCode,
    200,
  );

  const tsPage = await createPage(owner, owner.workspaceId, {
    title: 'Teamspace Review Page',
    visibility: 'teamspace',
    teamspaceId: ts.id,
  });

  const suggestConn = await createConn(owner, owner.workspaceId, {
    name: 'Reviewer Bot',
    kind: 'ai_agent',
    level: 'suggest',
  });

  const sugRes = await app.inject({
    method: 'POST',
    url: `/v1/pages/${tsPage.id}/suggestions`,
    headers: auth(suggestConn.token),
    payload: { document: makeDoc('Proposed update'), summary: 'Polish' },
  });
  assert.equal(sugRes.statusCode, 201, sugRes.body);
  const sugId = (JSON.parse(sugRes.body) as { suggestion: { id: string } }).suggestion.id;

  // Workspace viewer (not in teamspace) -> 404.
  assert.equal(
    (await app.inject({ method: 'POST', url: `/suggestions/${sugId}/accept`, headers: auth(wsViewer.jwt) })).statusCode,
    404,
  );

  // Teamspace viewer (even though workspace editor!) -> 403.
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: `/suggestions/${sugId}/accept`,
        headers: auth(tsViewerWsEditor.jwt),
      })
    ).statusCode,
    403,
  );

  // Teamspace editor -> 200.
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: `/suggestions/${sugId}/accept`,
        headers: auth(tsEditor.jwt),
      })
    ).statusCode,
    200,
  );

  // Private page owned by owner: suggestion accepted by owner succeeds, but tsEditor cannot see or accept it (404).
  const privPage = await createPage(owner, owner.workspaceId, {
    title: 'Owner Private Page',
    visibility: 'private',
  });
  const privSugRes = await app.inject({
    method: 'POST',
    url: `/v1/pages/${privPage.id}/suggestions`,
    headers: auth(suggestConn.token),
    payload: { document: makeDoc('Private proposal') },
  });
  assert.equal(privSugRes.statusCode, 201, privSugRes.body);
  const privSugId = (JSON.parse(privSugRes.body) as { suggestion: { id: string } }).suggestion.id;

  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: `/suggestions/${privSugId}/accept`,
        headers: auth(tsEditor.jwt),
      })
    ).statusCode,
    404,
  );
});

test('BUG: suggestion accept re-sanitises hostile content (script node, javascript: links, onerror attrs)', async () => {
  const owner = await registerActor('sug-xss');
  const page = await createPage(owner, owner.workspaceId, { title: 'Sanitise Accept Page' });
  const conn = await createConn(owner, owner.workspaceId, {
    name: 'Hostile Suggest Bot',
    kind: 'ai_agent',
    level: 'suggest',
  });

  const sugRes = await app.inject({
    method: 'POST',
    url: `/v1/pages/${page.id}/suggestions`,
    headers: auth(conn.token),
    payload: { document: makeDoc('Initial safe text') },
  });
  assert.equal(sugRes.statusCode, 201, sugRes.body);
  const sugId = (JSON.parse(sugRes.body) as { suggestion: { id: string } }).suggestion.id;

  // Simulate hostile content stored in proposed_content before accept runs.
  const hostileDoc = {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        attrs: { onerror: 'alert(1)' },
        content: [
          {
            type: 'text',
            text: 'Click me',
            marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }],
          },
        ],
      },
      {
        type: 'script',
        content: [{ type: 'text', text: 'alert(document.cookie)' }],
      },
      {
        type: 'image',
        attrs: { src: 'javascript:alert(2)', onerror: 'alert(3)' },
      },
    ],
  };

  await superC.query(`UPDATE page_suggestions SET proposed_content = $1::jsonb WHERE id = $2`, [
    JSON.stringify(hostileDoc),
    sugId,
  ]);

  const acceptRes = await app.inject({
    method: 'POST',
    url: `/suggestions/${sugId}/accept`,
    headers: auth(owner.jwt),
  });
  assert.equal(acceptRes.statusCode, 200, acceptRes.body);
  const savedContent = (JSON.parse(acceptRes.body) as { block: { content: string } }).block.content;

  assert.equal(savedContent.includes('javascript:'), false, `javascript: link must be stripped: ${savedContent}`);
  assert.equal(savedContent.includes('onerror'), false, `onerror attr must be stripped: ${savedContent}`);
  assert.equal(savedContent.includes('"type":"script"'), false, `script node must be stripped: ${savedContent}`);
});

test('connection listing never leaks secrets or other workspaces (HTTP and raw RLS)', async () => {
  const ownerA = await registerActor('list-a');
  const ownerB = await registerActor('list-b');

  const connA = await createConn(ownerA, ownerA.workspaceId, {
    name: 'Workspace A Secret Bot',
    kind: 'n8n',
    level: 'edit',
  });
  const connB = await createConn(ownerB, ownerB.workspaceId, {
    name: 'Workspace B Secret Bot',
    kind: 'custom',
    level: 'read',
  });

  const listA = await app.inject({
    method: 'GET',
    url: `/workspaces/${ownerA.workspaceId}/connections`,
    headers: auth(ownerA.jwt),
  });
  assert.equal(listA.statusCode, 200, listA.body);
  const itemsA = (JSON.parse(listA.body) as { items: Array<{ id: string }> }).items;

  assert.ok(itemsA.some((c) => c.id === connA.id));
  assert.ok(!itemsA.some((c) => c.id === connB.id), 'must not include other workspace connections');
  assert.equal(listA.body.includes(connA.token), false, 'must not leak plaintext token');
  assert.equal(listA.body.includes(connA.signingSecret), false, 'must not leak signingSecret');
  assert.equal(listA.body.includes('signingSecretEncrypted'), false, 'must not leak encrypted secret');
  assert.equal(listA.body.includes(connB.name), false, 'must not leak other workspace connection name');

  // Cross-tenant GET returns 404.
  assert.equal(
    (
      await app.inject({
        method: 'GET',
        url: `/workspaces/${ownerB.workspaceId}/connections`,
        headers: auth(ownerA.jwt),
      })
    ).statusCode,
    404,
  );

  // Direct RLS check under withIdentity.
  const rlsRows = await withIdentity(ownerA.userId, (tx) =>
    tx.connection.findMany({ where: { workspaceId: ownerB.workspaceId } }),
  );
  assert.equal(rlsRows.length, 0, 'RLS must hide other workspace connections');
});
