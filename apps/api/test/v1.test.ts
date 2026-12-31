// Jotbury — Stream S14 Public REST API v1, security guards, rate limits, and OpenAPI drift tests.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { resetBadTokenLimiter } from '../src/tokens/auth.ts';
import { TOKEN_PREFIX } from '../src/tokens/service.ts';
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

let superC: pg.Client;
let app: App;

interface Actor {
  userId: string;
  email: string;
  jwt: string;
  workspaceId: string;
}

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function registerActor(targetApp: App, label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `v1-${label}-${uniq}@example.com`;
  const reg = await targetApp.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `V1 ${label}` },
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
  assert.equal(inv.statusCode, 200, `invite ${role}: ${inv.body}`);
  const token = await mailedInviteToken(inv);
  const acc = await targetApp.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: auth(invitee.jwt),
    payload: { token },
  });
  assert.equal(acc.statusCode, 200, `accept ${role}: ${acc.body}`);
}

async function mintToken(
  targetApp: App,
  actor: Actor,
  workspaceId: string,
  scopes: string[],
  name = 'Test token',
): Promise<{ id: string; token: string }> {
  const res = await targetApp.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/tokens`,
    headers: auth(actor.jwt),
    payload: { name, scopes },
  });
  assert.equal(res.statusCode, 201, `mint token: ${res.body}`);
  const body = JSON.parse(res.body) as { id: string; token: string };
  return body;
}

before(async () => {
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
});

after(async () => {
  resetBadTokenLimiter();
  await app?.close();
  await superC?.end();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

test('GET /v1/me succeeds with valid token and rejects expired, revoked, wrong prefix, tampered, and deleted user with 401 invalid_token', async () => {
  resetBadTokenLimiter();
  const owner = await registerActor(app, 'auth-states');
  const { id: tokId, token } = await mintToken(app, owner, owner.workspaceId, ['workspace:read']);

  // Valid token
  const ok = await app.inject({ method: 'GET', url: '/v1/me', headers: auth(token) });
  assert.equal(ok.statusCode, 200, ok.body);
  const meBody = JSON.parse(ok.body) as {
    token: { id: string; scopes: string[] };
    workspace: { id: string };
    user: { id: string; role: string };
  };
  assert.equal(meBody.token.id, tokId);
  assert.equal(meBody.workspace.id, owner.workspaceId);
  assert.equal(meBody.user.id, owner.userId);
  assert.equal(meBody.user.role, 'owner');

  // Tampered token
  const lastChar = token[token.length - 1];
  const tampered = token.slice(0, -1) + (lastChar === 'a' ? 'b' : 'a');
  const tamperedRes = await app.inject({ method: 'GET', url: '/v1/me', headers: auth(tampered) });
  assert.equal(tamperedRes.statusCode, 401);
  assert.equal((JSON.parse(tamperedRes.body) as { error: { code: string } }).error.code, 'invalid_token');

  // Wrong prefix
  const wrongPrefixRes = await app.inject({
    method: 'GET',
    url: '/v1/me',
    headers: auth('wrong_prefix_' + token.slice(TOKEN_PREFIX.length)),
  });
  assert.equal(wrongPrefixRes.statusCode, 401);
  assert.equal((JSON.parse(wrongPrefixRes.body) as { error: { code: string } }).error.code, 'invalid_token');

  // Unknown token
  const unknownRes = await app.inject({
    method: 'GET',
    url: '/v1/me',
    headers: auth(`${TOKEN_PREFIX}${crypto.randomBytes(32).toString('base64url')}`),
  });
  assert.equal(unknownRes.statusCode, 401);
  assert.equal((JSON.parse(unknownRes.body) as { error: { code: string } }).error.code, 'invalid_token');

  // Expired token
  const expired = await mintToken(app, owner, owner.workspaceId, ['workspace:read'], 'Expiring');
  await superC.query(`UPDATE api_tokens SET expires_at = now() - interval '1 hour' WHERE id = $1`, [expired.id]);
  const expRes = await app.inject({ method: 'GET', url: '/v1/me', headers: auth(expired.token) });
  assert.equal(expRes.statusCode, 401);
  assert.equal((JSON.parse(expRes.body) as { error: { code: string } }).error.code, 'invalid_token');

  // Revoked token
  const rev = await app.inject({ method: 'DELETE', url: `/tokens/${tokId}`, headers: auth(owner.jwt) });
  assert.equal(rev.statusCode, 200);
  const revRes = await app.inject({ method: 'GET', url: '/v1/me', headers: auth(token) });
  assert.equal(revRes.statusCode, 401);
  assert.equal((JSON.parse(revRes.body) as { error: { code: string } }).error.code, 'invalid_token');

  // Deleted user -> 401 invalid_token
  const doomed = await registerActor(app, 'doomed-user');
  const doomedTok = await mintToken(app, doomed, doomed.workspaceId, ['workspace:read'], 'Doomed');
  const beforeDel = await app.inject({ method: 'GET', url: '/v1/me', headers: auth(doomedTok.token) });
  assert.equal(beforeDel.statusCode, 200);
  await superC.query(`DELETE FROM users WHERE id = $1`, [doomed.userId]);
  const afterDel = await app.inject({ method: 'GET', url: '/v1/me', headers: auth(doomedTok.token) });
  assert.equal(afterDel.statusCode, 401);
  assert.equal((JSON.parse(afterDel.body) as { error: { code: string } }).error.code, 'invalid_token');

  resetBadTokenLimiter();
});

test('demoting an admin below admin kills the token at once; removing the member returns 401', async () => {
  resetBadTokenLimiter();
  const owner = await registerActor(app, 'demote-owner');
  const member = await registerActor(app, 'demote-member');
  await inviteAndAccept(app, owner, owner.workspaceId, member, 'admin');

  const { token } = await mintToken(
    app,
    member,
    owner.workspaceId,
    ['workspace:read', 'pages:read', 'pages:write', 'blocks:read', 'blocks:write'],
    'Admin full token',
  );

  // While admin: can create a page
  const p1 = await app.inject({
    method: 'POST',
    url: '/v1/pages',
    headers: auth(token),
    payload: { title: 'Created as admin' },
  });
  assert.equal(p1.statusCode, 201, p1.body);

  // Demote to editor: tokens are an owner/admin feature, so every call now answers 401 (reads included)
  const demote = await app.inject({
    method: 'PUT',
    url: `/workspaces/${owner.workspaceId}/members/${member.userId}/role`,
    headers: auth(owner.jwt),
    payload: { role: 'editor' },
  });
  assert.equal(demote.statusCode, 200, demote.body);
  for (const req of [
    { method: 'GET' as const, url: '/v1/me' },
    { method: 'POST' as const, url: '/v1/pages', payload: { title: 'Should fail' } },
  ]) {
    const res = await app.inject({ ...req, headers: auth(token) });
    assert.equal(res.statusCode, 401, res.body);
    assert.equal((JSON.parse(res.body) as { error: { code: string } }).error.code, 'invalid_token');
  }

  // The token works again while its holder is an admin (it is checked live); removal kills it for good.
  const promote = await app.inject({
    method: 'PUT',
    url: `/workspaces/${owner.workspaceId}/members/${member.userId}/role`,
    headers: auth(owner.jwt),
    payload: { role: 'admin' },
  });
  assert.equal(promote.statusCode, 200, promote.body);
  const removeRes = await app.inject({
    method: 'DELETE',
    url: `/workspaces/${owner.workspaceId}/members/${member.userId}`,
    headers: auth(owner.jwt),
  });
  assert.equal(removeRes.statusCode, 200, removeRes.body);
  const afterRemove = await app.inject({ method: 'GET', url: '/v1/me', headers: auth(token) });
  assert.equal(afterRemove.statusCode, 401);
  assert.equal((JSON.parse(afterRemove.body) as { error: { code: string } }).error.code, 'invalid_token');

  resetBadTokenLimiter();
});

test('missing scope returns 403 insufficient_scope even when user is owner', async () => {
  const owner = await registerActor(app, 'scope-check');
  const { token: readOnlyToken } = await mintToken(app, owner, owner.workspaceId, ['pages:read']);

  const createPage = await app.inject({
    method: 'POST',
    url: '/v1/pages',
    headers: auth(readOnlyToken),
    payload: { title: 'Forbidden write' },
  });
  assert.equal(createPage.statusCode, 403);
  const body = JSON.parse(createPage.body) as { error: { code: string; requestId: string } };
  assert.equal(body.error.code, 'insufficient_scope');
  assert.ok(body.error.requestId);

  const searchDenied = await app.inject({
    method: 'GET',
    url: '/v1/search?q=test',
    headers: auth(readOnlyToken),
  });
  assert.equal(searchDenied.statusCode, 403);
  assert.equal((JSON.parse(searchDenied.body) as { error: { code: string } }).error.code, 'insufficient_scope');
});

test('token is strictly bound to one workspace and 404s cross-workspace resources even for shared member', async () => {
  const alice = await registerActor(app, 'ws-bind-alice');
  const bob = await registerActor(app, 'ws-bind-bob');
  // Alice is ALSO an editor in Bob's workspace (wsB), so RLS alone would let Alice see wsB.
  await inviteAndAccept(app, bob, bob.workspaceId, alice, 'editor');

  // Create a page in Bob's workspace (wsB).
  const pageInBRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(bob.jwt),
    payload: { workspaceId: bob.workspaceId, title: 'Secret in wsB' },
  });
  assert.equal(pageInBRes.statusCode, 200);
  const pageInB = (JSON.parse(pageInBRes.body) as { id: string }).id;

  // Mint a full-scope token for Alice bound ONLY to Alice's workspace (wsA).
  const { token: tokenA } = await mintToken(
    app,
    alice,
    alice.workspaceId,
    ['pages:read', 'pages:write', 'blocks:read', 'blocks:write', 'search:read'],
  );

  // Every v1 route targeting pageInB must return 404.
  const getB = await app.inject({ method: 'GET', url: `/v1/pages/${pageInB}`, headers: auth(tokenA) });
  assert.equal(getB.statusCode, 404, getB.body);

  const patchB = await app.inject({
    method: 'PATCH',
    url: `/v1/pages/${pageInB}`,
    headers: auth(tokenA),
    payload: { title: 'Tampered' },
  });
  assert.equal(patchB.statusCode, 404, patchB.body);

  const blocksB = await app.inject({ method: 'GET', url: `/v1/pages/${pageInB}/blocks`, headers: auth(tokenA) });
  assert.equal(blocksB.statusCode, 404, blocksB.body);

  const contentB = await app.inject({
    method: 'PUT',
    url: `/v1/pages/${pageInB}/content`,
    headers: auth(tokenA),
    payload: { document: { type: 'doc', content: [] } },
  });
  assert.equal(contentB.statusCode, 404, contentB.body);

  const childUnderB = await app.inject({
    method: 'POST',
    url: '/v1/pages',
    headers: auth(tokenA),
    payload: { title: 'Cross-ws child', parentId: pageInB },
  });
  assert.equal(childUnderB.statusCode, 404, childUnderB.body);
});

test('PUT /v1/pages/:id/content sanitises hostile docs, enforces optimistic baseVersion 409, and writes token-attributed audit', async () => {
  const owner = await registerActor(app, 'content-write');
  const { id: tokenId, token } = await mintToken(
    app,
    owner,
    owner.workspaceId,
    ['pages:read', 'pages:write', 'blocks:read', 'blocks:write', 'search:read'],
  );

  const createRes = await app.inject({
    method: 'POST',
    url: '/v1/pages',
    headers: auth(token),
    payload: { title: 'Automation Doc' },
  });
  assert.equal(createRes.statusCode, 201, createRes.body);
  const pageId = (JSON.parse(createRes.body) as { page: { id: string } }).page.id;

  const validImageId = crypto.randomUUID();
  const hostileDoc = {
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Nebula integration note' }] },
      { type: 'image', attrs: { src: 'javascript:alert(1)', alt: 'xss' } },
      {
        type: 'image',
        attrs: {
          imageId: validImageId,
          alt: 'safe',
          src: 'data:text/html,<script>alert(1)</script>',
          onerror: 'alert(1)',
          style: 'position:fixed',
          width: 75,
          layout: 'center',
        },
      },
    ],
  };

  const put1 = await app.inject({
    method: 'PUT',
    url: `/v1/pages/${pageId}/content`,
    headers: auth(token),
    payload: { document: hostileDoc },
  });
  assert.equal(put1.statusCode, 200, put1.body);
  const saved1 = JSON.parse(put1.body) as { block: { id: string; version: number; content: string } };
  assert.equal(saved1.block.version, 1);

  const parsedDoc = JSON.parse(saved1.block.content) as {
    content: Array<{ type: string; attrs?: Record<string, unknown> }>;
  };
  // Invalid image node (no UUID imageId) was dropped; valid image node kept ONLY allowed attrs.
  const images = parsedDoc.content.filter((n) => n.type === 'image');
  assert.equal(images.length, 1);
  assert.deepEqual(Object.keys(images[0].attrs ?? {}).sort(), ['alt', 'imageId', 'layout', 'width']);
  assert.equal(images[0].attrs?.imageId, validImageId);
  assert.equal(saved1.block.content.includes('javascript:'), false);
  assert.equal(saved1.block.content.includes('onerror'), false);

  // Optimistic version check: matching baseVersion=1 succeeds and increments to 2.
  const put2 = await app.inject({
    method: 'PUT',
    url: `/v1/pages/${pageId}/content`,
    headers: auth(token),
    payload: {
      baseVersion: 1,
      document: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Nebula v2' }] }],
      },
    },
  });
  assert.equal(put2.statusCode, 200, put2.body);
  assert.equal((JSON.parse(put2.body) as { block: { version: number } }).block.version, 2);

  // Stale baseVersion=1 returns 409 conflict with currentVersion=2.
  const conflictRes = await app.inject({
    method: 'PUT',
    url: `/v1/pages/${pageId}/content`,
    headers: auth(token),
    payload: {
      baseVersion: 1,
      document: { type: 'doc', content: [] },
    },
  });
  assert.equal(conflictRes.statusCode, 409, conflictRes.body);
  const conflictBody = JSON.parse(conflictRes.body) as {
    error: { code: string; currentVersion: number; requestId: string };
  };
  assert.equal(conflictBody.error.code, 'conflict');
  assert.equal(conflictBody.error.currentVersion, 2);
  assert.ok(conflictBody.error.requestId);

  // Deeply nested doc (> 64 levels) is refused with 400 invalid_document.
  let deep: Record<string, unknown> = { type: 'text', text: 'leaf' };
  for (let i = 0; i < 70; i++) {
    deep = { type: 'blockquote', content: [deep] };
  }
  const deepRes = await app.inject({
    method: 'PUT',
    url: `/v1/pages/${pageId}/content`,
    headers: auth(token),
    payload: { document: { type: 'doc', content: [deep] } },
  });
  assert.equal(deepRes.statusCode, 400, deepRes.body);
  assert.equal((JSON.parse(deepRes.body) as { error: { code: string } }).error.code, 'invalid_document');

  // Search via v1 finds the updated content.
  const searchRes = await app.inject({
    method: 'GET',
    url: '/v1/search?q=Nebula',
    headers: auth(token),
  });
  assert.equal(searchRes.statusCode, 200, searchRes.body);
  const hits = (JSON.parse(searchRes.body) as { items: Array<{ id: string }> }).items;
  assert.ok(hits.some((h) => h.id === pageId));

  // Verify token-attributed audit rows were recorded with actor_kind='token' and actor_user_id=tokenId.
  const auditRows = await superC.query<{ actor_kind: string; actor_user_id: string; action: string }>(
    `SELECT actor_kind, actor_user_id, action FROM audit_log
      WHERE workspace_id = $1 AND actor_kind = 'token' AND actor_user_id = $2
      ORDER BY created_at ASC`,
    [owner.workspaceId, tokenId],
  );
  const actions = auditRows.rows.map((r) => r.action);
  assert.ok(actions.includes('page.create'), 'page.create should be audited as token');
  assert.ok(actions.includes('block.write'), 'block.write should be audited as token');
});

test('cursor pagination on GET /v1/pages traverses all pages without duplicates or gaps', async () => {
  const owner = await registerActor(app, 'paginate');
  const { token } = await mintToken(app, owner, owner.workspaceId, ['pages:read', 'pages:write']);

  const createdIds: string[] = [];
  for (let i = 1; i <= 5; i++) {
    const r = await app.inject({
      method: 'POST',
      url: '/v1/pages',
      headers: auth(token),
      payload: { title: `Page ${i}` },
    });
    assert.equal(r.statusCode, 201);
    createdIds.push((JSON.parse(r.body) as { page: { id: string } }).page.id);
  }

  const seen: string[] = [];
  let cursor: string | null = null;
  let rounds = 0;
  do {
    const url: string = cursor
      ? `/v1/pages?limit=2&cursor=${encodeURIComponent(cursor)}`
      : '/v1/pages?limit=2';
    const res: Awaited<ReturnType<typeof app.inject>> = await app.inject({ method: 'GET', url, headers: auth(token) });
    assert.equal(res.statusCode, 200, res.body);
    const body = JSON.parse(res.body) as { items: Array<{ id: string }>; nextCursor: string | null };
    assert.ok(body.items.length <= 2);
    for (const item of body.items) seen.push(item.id);
    cursor = body.nextCursor;
    rounds++;
    assert.ok(rounds <= 10, 'pagination loop must terminate');
  } while (cursor !== null);

  // The workspace also holds its seeded "Getting started" page: 5 created + 1 onboarding.
  assert.equal(seen.length, 6, 'every page seen exactly once');
  assert.equal(new Set(seen).size, seen.length, 'no duplicates');
  assert.deepEqual(
    createdIds.filter((id) => !seen.includes(id)),
    [],
    'no created page missing (no gaps)',
  );

  // Limit > 100 is rejected with 400.
  const tooMany = await app.inject({ method: 'GET', url: '/v1/pages?limit=101', headers: auth(token) });
  assert.equal(tooMany.statusCode, 400);

  // Invalid cursor is rejected with 400.
  const badCursor = await app.inject({ method: 'GET', url: '/v1/pages?cursor=!!!not-valid!!!', headers: auth(token) });
  assert.equal(badCursor.statusCode, 400);
});

test('cursor pagination traverses pages that share one identical position, at every page size', async () => {
  const owner = await registerActor(app, 'paginate-ties');
  const { token } = await mintToken(app, owner, owner.workspaceId, ['pages:read', 'pages:write']);
  const createdIds: string[] = [];
  for (let i = 1; i <= 7; i++) {
    const r = await app.inject({ method: 'POST', url: '/v1/pages', headers: auth(token), payload: { title: `Tie ${i}` } });
    assert.equal(r.statusCode, 201);
    createdIds.push((JSON.parse(r.body) as { page: { id: string } }).page.id);
  }
  // Force every created page onto the SAME position so only the id tiebreak can order them.
  await superC.query(`UPDATE pages SET position = 'V' WHERE workspace_id = $1 AND title LIKE 'Tie %'`, [owner.workspaceId]);

  for (const limit of [1, 2, 3, 7, 8]) {
    const seen: string[] = [];
    let cursor: string | null = null;
    let rounds = 0;
    do {
      const url: string = `/v1/pages?limit=${limit}` + (cursor ? `&cursor=${encodeURIComponent(cursor)}` : '');
      const res: Awaited<ReturnType<typeof app.inject>> = await app.inject({ method: 'GET', url, headers: auth(token) });
      assert.equal(res.statusCode, 200, res.body);
      const body = JSON.parse(res.body) as { items: Array<{ id: string }>; nextCursor: string | null };
      for (const item of body.items) seen.push(item.id);
      cursor = body.nextCursor;
      assert.ok(++rounds <= 20, 'pagination loop must terminate');
    } while (cursor !== null);
    assert.equal(seen.length, 8, `limit ${limit}: every page (7 tied + onboarding) seen exactly once`);
    assert.equal(new Set(seen).size, 8, `limit ${limit}: no duplicates`);
    assert.deepEqual(createdIds.filter((id) => !seen.includes(id)), [], `limit ${limit}: no gaps`);
  }
});

test('per-token rate limit returns 429 with Retry-After and isolates separate tokens', async () => {
  resetBadTokenLimiter();
  const limitedApp = buildApp({ rateLimitMax: 3 });
  try {
    const owner = await registerActor(limitedApp, 'ratelimit');
    const tokA = await mintToken(limitedApp, owner, owner.workspaceId, ['workspace:read'], 'RL A');
    const tokB = await mintToken(limitedApp, owner, owner.workspaceId, ['workspace:read'], 'RL B');

    for (let i = 0; i < 3; i++) {
      const ok = await limitedApp.inject({ method: 'GET', url: '/v1/me', headers: auth(tokA.token) });
      assert.equal(ok.statusCode, 200, `call ${i + 1}: ${ok.body}`);
    }

    const hit = await limitedApp.inject({ method: 'GET', url: '/v1/me', headers: auth(tokA.token) });
    assert.equal(hit.statusCode, 429, hit.body);
    assert.ok(hit.headers['retry-after'], '429 response must include Retry-After header');
    const hitBody = JSON.parse(hit.body) as { error: { code: string; requestId: string } };
    assert.equal(hitBody.error.code, 'rate_limited');
    assert.ok(hitBody.error.requestId);

    // Token B has its own bucket and still succeeds.
    const bOk = await limitedApp.inject({ method: 'GET', url: '/v1/me', headers: auth(tokB.token) });
    assert.equal(bOk.statusCode, 200, bOk.body);
  } finally {
    await limitedApp.close();
  }
});

test('bad token brute-force attempts trip stricter per-IP limiter with 429 and Retry-After', async () => {
  resetBadTokenLimiter();
  const fakeIp = '203.0.113.42';
  for (let i = 0; i < 20; i++) {
    const res = await app.inject({
      method: 'GET',
      url: '/v1/me',
      remoteAddress: fakeIp,
      headers: auth(`${TOKEN_PREFIX}${crypto.randomBytes(32).toString('base64url')}`),
    });
    assert.equal(res.statusCode, 401, `attempt ${i + 1} should be 401`);
  }

  const blocked = await app.inject({
    method: 'GET',
    url: '/v1/me',
    remoteAddress: fakeIp,
    headers: auth(`${TOKEN_PREFIX}${crypto.randomBytes(32).toString('base64url')}`),
  });
  assert.equal(blocked.statusCode, 429, blocked.body);
  assert.ok(blocked.headers['retry-after']);
  assert.equal((JSON.parse(blocked.body) as { error: { code: string } }).error.code, 'rate_limited');
  resetBadTokenLimiter();
});

test('GET /v1/openapi.json is valid OpenAPI 3.1 and has zero drift against Fastify /v1 route table', async () => {
  await app.ready();
  const res = await app.inject({ method: 'GET', url: '/v1/openapi.json' });
  assert.equal(res.statusCode, 200, res.body);
  const doc = JSON.parse(res.body) as {
    openapi: string;
    info: { title: string; version: string };
    paths: Record<string, Record<string, unknown>>;
    components: {
      securitySchemes: Record<string, { type: string; scheme: string }>;
      schemas: Record<string, unknown>;
    };
  };

  assert.equal(doc.openapi, '3.1.0');
  assert.ok(doc.info.title);
  assert.ok(doc.info.version);
  assert.equal(doc.components.securitySchemes.bearerAuth.type, 'http');
  assert.equal(doc.components.securitySchemes.bearerAuth.scheme, 'bearer');
  assert.ok(doc.components.schemas.ErrorResponse);
  assert.ok(doc.components.schemas.Scope);

  // Collect every /v1/* route through Fastify's onRoute hook on a fresh instance (printRoutes nests
  // parametric routes, which a text parse misses).
  const registered = new Set<string>();
  const probe = buildApp();
  probe.addHook('onRoute', (route) => {
    if (!route.url.startsWith('/v1')) return;
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const m of methods) {
      if (['HEAD', 'OPTIONS'].includes(m)) continue;
      registered.add(`${m} ${route.url.replace(/:([A-Za-z0-9_]+)/g, '{$1}')}`);
    }
  });
  await probe.ready();
  await probe.close();
  assert.ok(registered.size > 0, 'must discover /v1 routes from Fastify route table');

  const documented = new Set<string>();
  for (const [p, ops] of Object.entries(doc.paths)) {
    for (const method of Object.keys(ops)) {
      if (['get', 'post', 'put', 'patch', 'delete'].includes(method.toLowerCase())) {
        documented.add(`${method.toUpperCase()} ${p}`);
      }
    }
  }

  for (const route of registered) {
    assert.ok(documented.has(route), `OpenAPI doc is missing registered route: ${route}`);
  }
  for (const route of documented) {
    assert.ok(registered.has(route), `OpenAPI doc contains unregistered route: ${route}`);
  }
});

test('a pages:read key without blocks:read gets no searchText (page body text) from any /v1 page response (audit run-6)', async () => {
  const owner = await registerActor(app, 'searchtext');
  const { token: full } = await mintToken(app, owner, owner.workspaceId, [
    'pages:read',
    'pages:write',
    'blocks:read',
    'blocks:write',
  ]);
  const { token: meta } = await mintToken(app, owner, owner.workspaceId, ['pages:read', 'pages:write']);
  const created = await app.inject({ method: 'POST', url: '/v1/pages', headers: auth(full), payload: { title: 'Body page' } });
  assert.equal(created.statusCode, 201, created.body);
  const pageId = (JSON.parse(created.body) as { page: { id: string } }).page.id;
  const put = await app.inject({
    method: 'PUT',
    url: `/v1/pages/${pageId}/content`,
    headers: auth(full),
    payload: { document: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'dummy-body-marker' }] }] } },
  });
  assert.equal(put.statusCode, 200, put.body);

  // The full key still reads the body text, so the marker is really in searchText.
  const fullGet = await app.inject({ method: 'GET', url: `/v1/pages/${pageId}`, headers: auth(full) });
  assert.match(fullGet.body, /dummy-body-marker/);
  const fullList = await app.inject({ method: 'GET', url: '/v1/pages', headers: auth(full) });
  assert.match(fullList.body, /dummy-body-marker/);

  const responses = [
    await app.inject({ method: 'GET', url: `/v1/pages/${pageId}`, headers: auth(meta) }),
    await app.inject({ method: 'GET', url: '/v1/pages', headers: auth(meta) }),
    await app.inject({ method: 'PATCH', url: `/v1/pages/${pageId}`, headers: auth(meta), payload: { title: 'Body page 2' } }),
  ];
  for (const res of responses) {
    assert.ok(res.statusCode === 200, `${res.statusCode} ${res.body}`);
    assert.doesNotMatch(res.body, /dummy-body-marker/);
    assert.doesNotMatch(res.body, /searchText/);
  }
  const single = JSON.parse(responses[0].body) as { page: { id: string; title: string } };
  assert.equal(single.page.id, pageId);
  assert.equal(single.page.title, 'Body page');
  const created2 = await app.inject({ method: 'POST', url: '/v1/pages', headers: auth(meta), payload: { title: 'Meta page' } });
  assert.equal(created2.statusCode, 201, created2.body);
  assert.doesNotMatch(created2.body, /searchText/);
  assert.equal((JSON.parse(created2.body) as { page: { title: string } }).page.title, 'Meta page');
});
