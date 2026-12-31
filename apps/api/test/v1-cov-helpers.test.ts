// Coverage tests for v1-helpers.ts and v1-guard.ts edge cases and branches.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import Fastify from 'fastify';
import pg from 'pg';
import { MAX_FILTER_DEPTH } from '@jotbury/shared';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import { resetBadTokenLimiter } from '../src/tokens/auth.ts';
import { registerConnectionV1Guard } from '../src/connections/v1-guard.ts';
import type { ConnectionRuntimeRecord } from '../src/connections/service.ts';
import {
  checkDatabaseConnectionScope,
  checkRowConnectionScope,
  getOutOfScopeRelationRollupIds,
  resolveFilterAndSorts,
  resolveValuesKeysToIds,
  type MinimalProperty,
} from '../src/databases/v1-helpers.ts';
import { BadRequestError } from '../src/databases/service.ts';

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

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function registerActor(targetApp: App, label: string) {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `v1covh-${label}-${uniq}@example.com`;
  const reg = await targetApp.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `V1CovH ${label}` },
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

before(async () => {
  savedSecretKey = process.env.WEBHOOK_SECRET_KEY;
  process.env.WEBHOOK_SECRET_KEY = TEST_SECRET_KEY;
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
});

after(async () => {
  if (savedSecretKey === undefined) delete process.env.WEBHOOK_SECRET_KEY;
  else process.env.WEBHOOK_SECRET_KEY = savedSecretKey;
  resetBadTokenLimiter();
  await app?.close();
  await superC?.end();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

test('v1-helpers pure: resolveValuesKeysToIds rejects unknown and duplicate properties', () => {
  const propId = crypto.randomUUID();
  const props: MinimalProperty[] = [{ id: propId, name: 'Score', type: 'number', config: {} }];

  assert.throws(
    () => resolveValuesKeysToIds({ Missing: 1 }, props),
    /unknown property "Missing"/,
  );

  assert.throws(
    () => resolveValuesKeysToIds({ [propId]: 1, Score: 2 }, props),
    /duplicate property "Score"/,
  );
});

test('v1-helpers pure: resolveFilterAndSorts validates depth, nodes, or/and, leaf keys, and sort items', () => {
  const propId = crypto.randomUUID();
  const props: MinimalProperty[] = [{ id: propId, name: 'Score', type: 'number', config: {} }];

  // Invalid filter node types
  assert.throws(() => resolveFilterAndSorts(null, undefined, props), /invalid filter node/);
  assert.throws(() => resolveFilterAndSorts('bad', undefined, props), /invalid filter node/);
  assert.throws(() => resolveFilterAndSorts([], undefined, props), /invalid filter node/);

  // Non-array and / or
  assert.throws(() => resolveFilterAndSorts({ and: 'nope' }, undefined, props), /filter "and" must be an array/);
  assert.throws(() => resolveFilterAndSorts({ or: 'nope' }, undefined, props), /filter "or" must be an array/);

  // Valid or branch
  const orRes = resolveFilterAndSorts(
    { or: [{ property: 'Score', op: 'eq', value: 1 }] },
    undefined,
    props,
  );
  assert.ok(orRes.filter && 'or' in orRes.filter);

  // A property that exists, with a comparison that does not
  assert.throws(() => resolveFilterAndSorts({ property: 'Score', op: 'nope', value: 1 }, undefined, props), BadRequestError);

  // Exceeds MAX_FILTER_DEPTH + 2
  let deep: Record<string, unknown> = { property: 'Score', op: 'eq', value: 1 };
  for (let i = 0; i < MAX_FILTER_DEPTH + 3; i += 1) {
    deep = { and: [deep] };
  }
  assert.throws(() => resolveFilterAndSorts(deep, undefined, props), /filter nesting depth exceeds maximum/);

  // Leaf specifying both propertyId and property
  assert.throws(
    () => resolveFilterAndSorts({ propertyId: propId, property: 'Score', op: 'eq', value: 1 }, undefined, props),
    /filter leaf must not specify both propertyId and property/,
  );

  // Leaf with missing / empty / non-string property ref
  assert.throws(
    () => resolveFilterAndSorts({ op: 'eq', value: 1 }, undefined, props),
    /invalid filter property reference/,
  );
  assert.throws(
    () => resolveFilterAndSorts({ property: '', op: 'eq', value: 1 }, undefined, props),
    /invalid filter property reference/,
  );
  assert.throws(
    () => resolveFilterAndSorts({ propertyId: 123, op: 'eq', value: 1 }, undefined, props),
    /invalid filter property reference/,
  );

  // Sort items: non-object / array, both propertyId and property, missing ref
  assert.throws(() => resolveFilterAndSorts(undefined, [null], props), /invalid sort item/);
  assert.throws(() => resolveFilterAndSorts(undefined, [[]], props), /invalid sort item/);
  assert.throws(
    () => resolveFilterAndSorts(undefined, [{ propertyId: propId, property: 'Score', direction: 'asc' }], props),
    /sort item must not specify both propertyId and property/,
  );
  assert.throws(
    () => resolveFilterAndSorts(undefined, [{ direction: 'asc' }], props),
    /invalid sort property reference/,
  );
});

test('v1-helpers DB: getOutOfScopeRelationRollupIds handles relation without targetDatabaseId and scope checks return not_found', async () => {
  const owner = await registerActor(app, 'dbhelpers');

  // Create a regular page (not a database row) and a database
  const pageRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/pages`,
    headers: auth(owner.jwt),
    payload: { title: 'Regular Page' },
  });
  assert.equal(pageRes.statusCode, 200);
  const regularPage = JSON.parse(pageRes.body) as { id: string };

  const dbRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/databases`,
    headers: auth(owner.jwt),
    payload: { name: 'Scoped DB', parentId: regularPage.id },
  });
  assert.equal(dbRes.statusCode, 200);
  const db = JSON.parse(dbRes.body) as { id: string; pageId: string };

  // Create a page-scoped connection
  const connRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/connections`,
    headers: auth(owner.jwt),
    payload: { kind: 'custom', name: 'Helper Conn', level: 'read', scope: 'pages', pageIds: [regularPage.id] },
  });
  assert.equal(connRes.statusCode, 201);
  const connRow = JSON.parse(connRes.body) as { id: string; token: string };

  const conn: ConnectionRuntimeRecord = {
    id: connRow.id,
    workspaceId: owner.workspaceId,
    name: 'Helper Conn',
    kind: 'custom',
    level: 'read',
    effectiveLevel: 'read',
    scope: 'pages',
    pageIds: [regularPage.id],
    readsUntrustedContent: false,
    createdBy: owner.userId,
    tokenId: crypto.randomUUID(),
    enabled: true,
    revokedAt: null,
  };

  // getOutOfScopeRelationRollupIds with a relation property missing targetDatabaseId
  const relPropId = crypto.randomUUID();
  const omitted = await withIdentity(owner.userId, (tx) =>
    getOutOfScopeRelationRollupIds(tx, owner.workspaceId, new Set([regularPage.id]), [
      { id: relPropId, name: 'BrokenRel', type: 'relation', config: {} },
    ]),
  );
  assert.equal(omitted.has(relPropId), true);

  // checkDatabaseConnectionScope: non-existent DB -> not_found
  assert.equal(await checkDatabaseConnectionScope(conn, crypto.randomUUID()), 'not_found');

  // checkRowConnectionScope: non-existent row -> not_found, regular page (databaseId null) -> not_found
  assert.equal(await checkRowConnectionScope(conn, crypto.randomUUID()), 'not_found');
  assert.equal(await checkRowConnectionScope(conn, regularPage.id), 'not_found');

  // Soft-delete database host page -> checkDatabaseConnectionScope returns not_found
  await superC.query('UPDATE pages SET deleted_at = NOW() WHERE id = $1', [db.pageId]);
  assert.equal(await checkDatabaseConnectionScope(conn, db.id), 'not_found');

  // v1-guard onSend fallback: item without `id` uses `item.pageId` on /v1/search
  const miniApp = Fastify({ logger: false });
  registerConnectionV1Guard(miniApp);
  miniApp.get('/v1/search', async () => ({
    items: [{ pageId: regularPage.id }, { pageId: crypto.randomUUID() }],
  }));
  const searchRes = await miniApp.inject({
    method: 'GET',
    url: '/v1/search',
    headers: auth(connRow.token),
  });
  assert.equal(searchRes.statusCode, 200);
  const parsed = JSON.parse(searchRes.body) as { items: Array<{ pageId?: string }> };
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0].pageId, regularPage.id);
  await miniApp.close();
});
