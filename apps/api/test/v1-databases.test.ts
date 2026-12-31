// Jotbury — Public REST API (/v1) and MCP database access, connection scoping, and security guard tests.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { softDeleteRow } from '../src/databases/service.ts';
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

let superC: pg.Client;
let app: App;
let savedSecretKey: string | undefined;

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
  const email = `v1db-${label}-${uniq}@example.com`;
  const reg = await targetApp.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `V1DB ${label}` },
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
  return JSON.parse(res.body) as { id: string; token: string };
}

async function createPage(
  targetApp: App,
  actor: Actor,
  workspaceId: string,
  title: string,
  parentId?: string,
): Promise<{ id: string; title: string }> {
  const res = await targetApp.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/pages`,
    headers: auth(actor.jwt),
    payload: { title, ...(parentId ? { parentId } : {}) },
  });
  assert.equal(res.statusCode, 200, `createPage: ${res.body}`);
  return JSON.parse(res.body) as { id: string; title: string };
}

async function createDatabase(
  targetApp: App,
  actor: Actor,
  workspaceId: string,
  name: string,
  parentId?: string,
): Promise<{ id: string; pageId: string; name: string; properties: Array<{ id: string; name: string; type: string }> }> {
  const res = await targetApp.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/databases`,
    headers: auth(actor.jwt),
    payload: { name, ...(parentId ? { parentId } : {}) },
  });
  assert.equal(res.statusCode, 200, `createDatabase: ${res.body}`);
  return JSON.parse(res.body) as {
    id: string;
    pageId: string;
    name: string;
    properties: Array<{ id: string; name: string; type: string }>;
  };
}

async function createConnection(
  targetApp: App,
  actor: Actor,
  workspaceId: string,
  input: {
    name: string;
    level: 'read' | 'comment' | 'suggest' | 'edit';
    scope: 'workspace' | 'pages';
    pageIds?: string[];
    readsUntrustedContent?: boolean;
  },
): Promise<{ id: string; token: string }> {
  const res = await targetApp.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/connections`,
    headers: auth(actor.jwt),
    payload: {
      kind: 'custom',
      ...input,
    },
  });
  assert.equal(res.statusCode, 201, `createConnection: ${res.body}`);
  return JSON.parse(res.body) as { id: string; token: string };
}

function parseMcpResponse(body: string): Record<string, unknown> {
  const trimmed = body.trim();
  if (trimmed.startsWith('{')) {
    return JSON.parse(trimmed) as Record<string, unknown>;
  }
  const dataLines = trimmed
    .split('\n')
    .filter((l) => l.startsWith('data:'))
    .map((l) => l.slice('data:'.length).trim())
    .filter(Boolean);
  assert.ok(dataLines.length > 0, `unexpected MCP response body: ${body}`);
  return JSON.parse(dataLines[dataLines.length - 1]) as Record<string, unknown>;
}

async function callMcpTool(
  targetApp: App,
  token: string,
  toolName: string,
  args: Record<string, unknown> = {},
): Promise<{ statusCode: number; isError?: boolean; text?: string; raw: unknown }> {
  const res = await targetApp.inject({
    method: 'POST',
    url: '/mcp',
    headers: {
      ...auth(token),
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    },
    payload: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: toolName, arguments: args },
    },
  });
  if (res.statusCode !== 200) {
    return { statusCode: res.statusCode, raw: res.body };
  }
  const rpc = parseMcpResponse(res.body) as {
    result?: { isError?: boolean; content?: Array<{ type: string; text?: string }> };
    error?: { message?: string };
  };
  if (rpc.error) {
    return { statusCode: res.statusCode, isError: true, text: rpc.error.message, raw: rpc };
  }
  return {
    statusCode: res.statusCode,
    isError: rpc.result?.isError,
    text: rpc.result?.content?.[0]?.text,
    raw: rpc,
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

test('v1 databases: CRUD, name resolution, query filter/sort/pagination, idempotency, soft delete, row page body', async () => {
  const owner = await registerActor(app, 'crud');
  const db = await createDatabase(app, owner, owner.workspaceId, 'Tasks');

  const readTok = await mintToken(app, owner, owner.workspaceId, ['databases:read', 'pages:read', 'blocks:read']);
  const writeTok = await mintToken(app, owner, owner.workspaceId, ['databases:read', 'databases:write', 'blocks:read', 'blocks:write']);

  // 1. GET /v1/databases
  const listRes = await app.inject({ method: 'GET', url: '/v1/databases', headers: auth(readTok.token) });
  assert.equal(listRes.statusCode, 200);
  const listBody = JSON.parse(listRes.body) as { items: Array<{ id: string; pageId: string; name: string; icon: string | null }> };
  assert.equal(listBody.items.length, 1);
  assert.equal(listBody.items[0].id, db.id);
  assert.equal(listBody.items[0].pageId, db.pageId);
  assert.equal(listBody.items[0].name, 'Tasks');

  // 2. POST /v1/databases/:id/properties
  const optTodo = crypto.randomUUID();
  const optDone = crypto.randomUUID();
  const addStatus = await app.inject({
    method: 'POST',
    url: `/v1/databases/${db.id}/properties`,
    headers: auth(writeTok.token),
    payload: {
      name: 'Status',
      type: 'select',
      config: { options: [{ id: optTodo, name: 'Todo', color: 'gray' }, { id: optDone, name: 'Done', color: 'green' }] },
    },
  });
  assert.equal(addStatus.statusCode, 201, addStatus.body);

  const addScore = await app.inject({
    method: 'POST',
    url: `/v1/databases/${db.id}/properties`,
    headers: auth(writeTok.token),
    payload: { name: 'Score', type: 'number' },
  });
  assert.equal(addScore.statusCode, 201, addScore.body);
  const scoreProp = (JSON.parse(addScore.body) as { property: { id: string } }).property;

  const addEdited = await app.inject({
    method: 'POST',
    url: `/v1/databases/${db.id}/properties`,
    headers: auth(writeTok.token),
    payload: { name: 'UpdatedAt', type: 'last_edited_time' },
  });
  assert.equal(addEdited.statusCode, 201, addEdited.body);

  const addCreated = await app.inject({
    method: 'POST',
    url: `/v1/databases/${db.id}/properties`,
    headers: auth(writeTok.token),
    payload: { name: 'CreatedAt', type: 'created_time' },
  });
  assert.equal(addCreated.statusCode, 201, addCreated.body);

  // 3. GET /v1/databases/:id returns schema with select options
  const schemaRes = await app.inject({ method: 'GET', url: `/v1/databases/${db.id}`, headers: auth(readTok.token) });
  assert.equal(schemaRes.statusCode, 200);
  const schemaBody = JSON.parse(schemaRes.body) as { database: { properties: Array<{ name: string; type: string; config: unknown }> } };
  const statusSchema = schemaBody.database.properties.find((p) => p.name === 'Status');
  assert.ok(statusSchema);
  assert.equal(statusSchema.type, 'select');

  // 4. POST /v1/databases/:id/rows with values keyed by name and id + Idempotency-Key
  const beforeCreate = new Date(Date.now() - 1000).toISOString();
  const row1Res = await app.inject({
    method: 'POST',
    url: `/v1/databases/${db.id}/rows`,
    headers: { ...auth(writeTok.token), 'Idempotency-Key': 'row-create-1' },
    payload: {
      title: 'Alpha',
      values: {
        Status: optTodo,
        [scoreProp.id]: 10,
      },
    },
  });
  assert.equal(row1Res.statusCode, 201, row1Res.body);
  const row1 = (JSON.parse(row1Res.body) as { row: { id: string; values: Record<string, unknown>; properties: Record<string, unknown> } }).row;
  assert.equal(row1.properties.Status, optTodo);
  assert.equal(row1.properties.Score, 10);
  assert.equal(row1.values[scoreProp.id], 10);

  // Idempotency replay returns same row id
  const row1Replay = await app.inject({
    method: 'POST',
    url: `/v1/databases/${db.id}/rows`,
    headers: { ...auth(writeTok.token), 'Idempotency-Key': 'row-create-1' },
    payload: {
      title: 'Alpha',
      values: {
        Status: optTodo,
        [scoreProp.id]: 10,
      },
    },
  });
  assert.equal(row1Replay.statusCode, 201);
  assert.equal((JSON.parse(row1Replay.body) as { row: { id: string } }).row.id, row1.id);

  // Create two more rows for pagination and filtering
  const row2Res = await app.inject({
    method: 'POST',
    url: `/v1/databases/${db.id}/rows`,
    headers: auth(writeTok.token),
    payload: { title: 'Beta', values: { Status: optDone, Score: 20 } },
  });
  assert.equal(row2Res.statusCode, 201);
  const row2 = (JSON.parse(row2Res.body) as { row: { id: string } }).row;

  const row3Res = await app.inject({
    method: 'POST',
    url: `/v1/databases/${db.id}/rows`,
    headers: auth(writeTok.token),
    payload: { title: 'Gamma', values: { Status: optDone, Score: 30 } },
  });
  assert.equal(row3Res.statusCode, 201);
  const row3 = (JSON.parse(row3Res.body) as { row: { id: string } }).row;

  // 5. GET /v1/rows/:id
  const getRowRes = await app.inject({ method: 'GET', url: `/v1/rows/${row1.id}`, headers: auth(readTok.token) });
  assert.equal(getRowRes.statusCode, 200);
  assert.equal((JSON.parse(getRowRes.body) as { row: { properties: Record<string, unknown> } }).row.properties.Score, 10);

  // 6. PATCH /v1/rows/:id by property name
  const patchRes = await app.inject({
    method: 'PATCH',
    url: `/v1/rows/${row1.id}`,
    headers: auth(writeTok.token),
    payload: { values: { Score: 15 } },
  });
  assert.equal(patchRes.statusCode, 200);
  assert.equal((JSON.parse(patchRes.body) as { row: { properties: Record<string, unknown> } }).row.properties.Score, 15);

  // 7. POST /v1/databases/:id/query: filter by name, created/last-edited time, sort by name, pagination
  const queryRes = await app.inject({
    method: 'POST',
    url: `/v1/databases/${db.id}/query`,
    headers: auth(readTok.token),
    payload: {
      filter: {
        and: [
          { property: 'Status', op: 'eq', value: optDone },
          { property: 'UpdatedAt', op: 'after', value: beforeCreate },
          { property: 'CreatedAt', op: 'on_or_after', value: beforeCreate },
        ],
      },
      sorts: [{ property: 'Score', direction: 'desc' }],
      limit: 1,
    },
  });
  assert.equal(queryRes.statusCode, 200, queryRes.body);
  const q1 = JSON.parse(queryRes.body) as { items: Array<{ id: string; properties: Record<string, unknown> }>; nextCursor: string | null };
  assert.equal(q1.items.length, 1);
  assert.equal(q1.items[0].id, row3.id);
  assert.ok(q1.nextCursor);

  const queryRes2 = await app.inject({
    method: 'POST',
    url: `/v1/databases/${db.id}/query`,
    headers: auth(readTok.token),
    payload: {
      filter: { property: 'Status', op: 'eq', value: optDone },
      sorts: [{ property: 'Score', direction: 'desc' }],
      limit: 1,
      cursor: q1.nextCursor,
    },
  });
  assert.equal(queryRes2.statusCode, 200);
  const q2 = JSON.parse(queryRes2.body) as { items: Array<{ id: string }>; nextCursor: string | null };
  assert.equal(q2.items.length, 1);
  assert.equal(q2.items[0].id, row2.id);
  assert.equal(q2.nextCursor, null);

  // Unknown property in filter or sort -> 400
  const badFilter = await app.inject({
    method: 'POST',
    url: `/v1/databases/${db.id}/query`,
    headers: auth(readTok.token),
    payload: { filter: { property: 'DoesNotExist', op: 'eq', value: 'x' } },
  });
  assert.equal(badFilter.statusCode, 400);

  const badSort = await app.inject({
    method: 'POST',
    url: `/v1/databases/${db.id}/query`,
    headers: auth(readTok.token),
    payload: { sorts: [{ property: 'DoesNotExist', direction: 'asc' }] },
  });
  assert.equal(badSort.statusCode, 400);

  // 8. Row page bodies work through /v1/pages/:id/content and /blocks
  const putBodyRes = await app.inject({
    method: 'PUT',
    url: `/v1/pages/${row1.id}/content`,
    headers: auth(writeTok.token),
    payload: {
      document: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Row body text' }] }],
      },
    },
  });
  assert.equal(putBodyRes.statusCode, 200, putBodyRes.body);

  const getBlocksRes = await app.inject({
    method: 'GET',
    url: `/v1/pages/${row1.id}/blocks`,
    headers: auth(readTok.token),
  });
  assert.equal(getBlocksRes.statusCode, 200);
  const blocksBody = JSON.parse(getBlocksRes.body) as { items: Array<{ type: string; content: string }> };
  assert.ok(blocksBody.items.some((b) => b.type === 'doc' && b.content.includes('Row body text')));

  // 9. DELETE /v1/rows/:id is soft delete (trash), never hard delete
  const delRes = await app.inject({
    method: 'DELETE',
    url: `/v1/rows/${row1.id}`,
    headers: auth(writeTok.token),
  });
  assert.equal(delRes.statusCode, 200);
  const pgRow = await superC.query<{ deleted_at: Date | null }>('SELECT deleted_at FROM pages WHERE id = $1', [row1.id]);
  assert.equal(pgRow.rows.length, 1);
  assert.notEqual(pgRow.rows[0].deleted_at, null);

  const afterDelGet = await app.inject({ method: 'GET', url: `/v1/rows/${row1.id}`, headers: auth(readTok.token) });
  assert.equal(afterDelGet.statusCode, 404);
});

test('v1 databases: cross-workspace 404, missing scope 403, viewer-role token cannot write', async () => {
  const ownerA = await registerActor(app, 'wsA');
  const ownerB = await registerActor(app, 'wsB');
  const viewer = await registerActor(app, 'viewer');

  const dbA = await createDatabase(app, ownerA, ownerA.workspaceId, 'DB A');
  const signedInRowRes = await app.inject({
    method: 'POST',
    url: `/databases/${dbA.id}/rows`,
    headers: auth(ownerA.jwt),
    payload: { title: 'Row A' },
  });
  assert.equal(signedInRowRes.statusCode, 200);
  const rowA = JSON.parse(signedInRowRes.body) as { id: string };

  const tokB = await mintToken(app, ownerB, ownerB.workspaceId, ['databases:read', 'databases:write']);

  // Cross-workspace 404 on every route (never 403)
  assert.equal((await app.inject({ method: 'GET', url: `/v1/databases/${dbA.id}`, headers: auth(tokB.token) })).statusCode, 404);
  assert.equal((await app.inject({ method: 'POST', url: `/v1/databases/${dbA.id}/query`, headers: auth(tokB.token), payload: {} })).statusCode, 404);
  assert.equal((await app.inject({ method: 'POST', url: `/v1/databases/${dbA.id}/rows`, headers: auth(tokB.token), payload: { title: 'X' } })).statusCode, 404);
  assert.equal((await app.inject({ method: 'POST', url: `/v1/databases/${dbA.id}/properties`, headers: auth(tokB.token), payload: { name: 'P', type: 'text' } })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: `/v1/rows/${rowA.id}`, headers: auth(tokB.token) })).statusCode, 404);
  assert.equal((await app.inject({ method: 'PATCH', url: `/v1/rows/${rowA.id}`, headers: auth(tokB.token), payload: { title: 'X' } })).statusCode, 404);
  assert.equal((await app.inject({ method: 'DELETE', url: `/v1/rows/${rowA.id}`, headers: auth(tokB.token) })).statusCode, 404);

  // Missing scope 403
  const pagesOnlyTok = await mintToken(app, ownerA, ownerA.workspaceId, ['pages:read', 'pages:write']);
  assert.equal((await app.inject({ method: 'GET', url: '/v1/databases', headers: auth(pagesOnlyTok.token) })).statusCode, 403);
  assert.equal((await app.inject({ method: 'GET', url: `/v1/databases/${dbA.id}`, headers: auth(pagesOnlyTok.token) })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: `/v1/databases/${dbA.id}/query`, headers: auth(pagesOnlyTok.token), payload: {} })).statusCode, 403);
  assert.equal((await app.inject({ method: 'GET', url: `/v1/rows/${rowA.id}`, headers: auth(pagesOnlyTok.token) })).statusCode, 403);

  const readOnlyDbTok = await mintToken(app, ownerA, ownerA.workspaceId, ['databases:read']);
  assert.equal((await app.inject({ method: 'POST', url: `/v1/databases/${dbA.id}/rows`, headers: auth(readOnlyDbTok.token), payload: { title: 'X' } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: `/v1/databases/${dbA.id}/properties`, headers: auth(readOnlyDbTok.token), payload: { name: 'P', type: 'text' } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'PATCH', url: `/v1/rows/${rowA.id}`, headers: auth(readOnlyDbTok.token), payload: { title: 'X' } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'DELETE', url: `/v1/rows/${rowA.id}`, headers: auth(readOnlyDbTok.token) })).statusCode, 403);

  // Demoted-to-viewer personal token is immediately invalidated (401; tokens belong to owners/admins only)
  await inviteAndAccept(app, ownerA, ownerA.workspaceId, viewer, 'admin');
  const demotedTok = await mintToken(app, viewer, ownerA.workspaceId, ['databases:read', 'databases:write']);
  const demoteRes = await app.inject({
    method: 'PATCH',
    url: `/workspaces/${ownerA.workspaceId}/members/${viewer.userId}`,
    headers: auth(ownerA.jwt),
    payload: { role: 'viewer' },
  });
  assert.equal(demoteRes.statusCode, 200);

  assert.equal((await app.inject({ method: 'POST', url: `/v1/databases/${dbA.id}/rows`, headers: auth(demotedTok.token), payload: { title: 'X' } })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: `/v1/databases/${dbA.id}/properties`, headers: auth(demotedTok.token), payload: { name: 'P', type: 'text' } })).statusCode, 401);
  assert.equal((await app.inject({ method: 'PATCH', url: `/v1/rows/${rowA.id}`, headers: auth(demotedTok.token), payload: { title: 'X' } })).statusCode, 401);
  assert.equal((await app.inject({ method: 'DELETE', url: `/v1/rows/${rowA.id}`, headers: auth(demotedTok.token) })).statusCode, 401);
});

test('v1 databases & MCP: page-scoped connections, deny-by-default, percent-encoding, untrusted content, relation/rollup isolation', async () => {
  const owner = await registerActor(app, 'scope');
  const rootIn = await createPage(app, owner, owner.workspaceId, 'Allowed Root');
  const rootOut = await createPage(app, owner, owner.workspaceId, 'Secret Root');

  const dbIn = await createDatabase(app, owner, owner.workspaceId, 'Allowed DB', rootIn.id);
  const dbOut = await createDatabase(app, owner, owner.workspaceId, 'Secret DB', rootOut.id);

  // Create a row in dbOut, then link it from dbIn via relation + rollup
  const rowOutRes = await app.inject({
    method: 'POST',
    url: `/databases/${dbOut.id}/rows`,
    headers: auth(owner.jwt),
    payload: { title: 'Secret Row' },
  });
  assert.equal(rowOutRes.statusCode, 200);
  const rowOut = JSON.parse(rowOutRes.body) as { id: string };

  const relPropRes = await app.inject({
    method: 'POST',
    url: `/databases/${dbIn.id}/properties`,
    headers: auth(owner.jwt),
    payload: { name: 'SecretRel', type: 'relation', config: { targetDatabaseId: dbOut.id, limit: 'many' } },
  });
  assert.equal(relPropRes.statusCode, 200);
  const relProp = JSON.parse(relPropRes.body) as { id: string };

  const rollupPropRes = await app.inject({
    method: 'POST',
    url: `/databases/${dbIn.id}/properties`,
    headers: auth(owner.jwt),
    payload: { name: 'SecretCount', type: 'rollup', config: { relationPropertyId: relProp.id, fn: 'count' } },
  });
  assert.equal(rollupPropRes.statusCode, 200);
  const rollupProp = JSON.parse(rollupPropRes.body) as { id: string };

  const rowInRes = await app.inject({
    method: 'POST',
    url: `/databases/${dbIn.id}/rows`,
    headers: auth(owner.jwt),
    payload: { title: 'Allowed Row', values: { [relProp.id]: [rowOut.id] } },
  });
  assert.equal(rowInRes.statusCode, 200);
  const rowIn = JSON.parse(rowInRes.body) as { id: string };

  const scopedEdit = await createConnection(app, owner, owner.workspaceId, {
    name: 'Scoped Edit',
    level: 'edit',
    scope: 'pages',
    pageIds: [rootIn.id],
  });

  const untrustedConn = await createConnection(app, owner, owner.workspaceId, {
    name: 'Untrusted',
    level: 'edit',
    scope: 'pages',
    pageIds: [rootIn.id],
    readsUntrustedContent: true,
  });

  // 1. Deny-by-default on unknown /v1 route for page-scoped connection; /v1/me & /v1/openapi.json allowed
  assert.equal((await app.inject({ method: 'GET', url: '/v1/me', headers: auth(scopedEdit.token) })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: '/v1/openapi.json', headers: auth(scopedEdit.token) })).statusCode, 200);
  const unknownRes = await app.inject({ method: 'GET', url: '/v1/nonexistent-endpoint', headers: auth(scopedEdit.token) });
  assert.equal(unknownRes.statusCode, 403);
  assert.equal((JSON.parse(unknownRes.body) as { error: { code: string } }).error.code, 'out_of_scope');

  // 2. GET /v1/databases filters to allowed page subtree
  const listRes = await app.inject({ method: 'GET', url: '/v1/databases', headers: auth(scopedEdit.token) });
  assert.equal(listRes.statusCode, 200);
  const listItems = (JSON.parse(listRes.body) as { items: Array<{ id: string }> }).items;
  assert.deepEqual(listItems.map((d) => d.id), [dbIn.id]);

  // 3. In-scope DB & row allowed; out-of-scope DB & row -> 403 out_of_scope
  assert.equal((await app.inject({ method: 'GET', url: `/v1/databases/${dbIn.id}`, headers: auth(scopedEdit.token) })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: `/v1/databases/${dbOut.id}`, headers: auth(scopedEdit.token) })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: `/v1/databases/${dbOut.id}/query`, headers: auth(scopedEdit.token), payload: {} })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: `/v1/databases/${dbOut.id}/rows`, headers: auth(scopedEdit.token), payload: { title: 'X' } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: `/v1/databases/${dbOut.id}/properties`, headers: auth(scopedEdit.token), payload: { name: 'P', type: 'text' } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'GET', url: `/v1/rows/${rowOut.id}`, headers: auth(scopedEdit.token) })).statusCode, 403);
  assert.equal((await app.inject({ method: 'PATCH', url: `/v1/rows/${rowOut.id}`, headers: auth(scopedEdit.token), payload: { title: 'X' } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'DELETE', url: `/v1/rows/${rowOut.id}`, headers: auth(scopedEdit.token) })).statusCode, 403);

  // 4. Percent-encoded path cannot bypass the guard
  const encodedDb = await app.inject({ method: 'GET', url: `/v1/%64atabases/${dbOut.id}`, headers: auth(scopedEdit.token) });
  assert.equal(encodedDb.statusCode, 403);
  const encodedRow = await app.inject({ method: 'GET', url: `/v1/%72ows/${rowOut.id}`, headers: auth(scopedEdit.token) });
  assert.equal(encodedRow.statusCode, 403);

  // 5. Relation & rollup values pointing to out-of-scope dbOut are omitted
  const queryInRes = await app.inject({
    method: 'POST',
    url: `/v1/databases/${dbIn.id}/query`,
    headers: auth(scopedEdit.token),
    payload: {},
  });
  assert.equal(queryInRes.statusCode, 200);
  const queryItem = (JSON.parse(queryInRes.body) as { items: Array<{ values: Record<string, unknown>; properties: Record<string, unknown> }> }).items[0];
  assert.equal(relProp.id in queryItem.values, false);
  assert.equal(rollupProp.id in queryItem.values, false);
  assert.equal('SecretRel' in queryItem.properties, false);
  assert.equal('SecretCount' in queryItem.properties, false);

  // Filtering on out-of-scope relation -> 403 out_of_scope
  const leakFilter = await app.inject({
    method: 'POST',
    url: `/v1/databases/${dbIn.id}/query`,
    headers: auth(scopedEdit.token),
    payload: { filter: { property: 'SecretRel', op: 'has_any', value: [rowOut.id] } },
  });
  assert.equal(leakFilter.statusCode, 403);

  // 6. Row page body works for page-scoped connection on in-scope row
  const rowContentRes = await app.inject({
    method: 'PUT',
    url: `/v1/pages/${rowIn.id}/content`,
    headers: auth(scopedEdit.token),
    payload: { document: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Scoped row body' }] }] } },
  });
  assert.equal(rowContentRes.statusCode, 200);

  // 7. reads_untrusted_content cannot write, but can read/query
  assert.equal((await app.inject({ method: 'POST', url: `/v1/databases/${dbIn.id}/query`, headers: auth(untrustedConn.token), payload: {} })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: `/v1/databases/${dbIn.id}/rows`, headers: auth(untrustedConn.token), payload: { title: 'No' } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'PATCH', url: `/v1/rows/${rowIn.id}`, headers: auth(untrustedConn.token), payload: { title: 'No' } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'DELETE', url: `/v1/rows/${rowIn.id}`, headers: auth(untrustedConn.token) })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: `/v1/databases/${dbIn.id}/properties`, headers: auth(untrustedConn.token), payload: { name: 'No', type: 'text' } })).statusCode, 403);

  // 8. Connection audit rows written for property.create, row.create, row.update, row.delete
  const propCreate = await app.inject({
    method: 'POST',
    url: `/v1/databases/${dbIn.id}/properties`,
    headers: auth(scopedEdit.token),
    payload: { name: 'Note', type: 'text' },
  });
  assert.equal(propCreate.statusCode, 201);

  const rowCreate = await app.inject({
    method: 'POST',
    url: `/v1/databases/${dbIn.id}/rows`,
    headers: auth(scopedEdit.token),
    payload: { title: 'Conn Row', values: { Note: 'hello' } },
  });
  assert.equal(rowCreate.statusCode, 201);
  const connRowId = (JSON.parse(rowCreate.body) as { row: { id: string } }).row.id;

  const rowPatch = await app.inject({
    method: 'PATCH',
    url: `/v1/rows/${connRowId}`,
    headers: auth(scopedEdit.token),
    payload: { values: { Note: 'updated' } },
  });
  assert.equal(rowPatch.statusCode, 200);

  const rowDel = await app.inject({
    method: 'DELETE',
    url: `/v1/rows/${connRowId}`,
    headers: auth(scopedEdit.token),
  });
  assert.equal(rowDel.statusCode, 200);

  const auditRes = await superC.query<{ action: string }>(
    `SELECT action FROM audit_log WHERE actor_kind = 'connection' AND actor_user_id = $1 ORDER BY created_at ASC`,
    [scopedEdit.id],
  );
  const actions = auditRes.rows.map((r) => r.action);
  assert.ok(actions.includes('property.create'));
  assert.ok(actions.includes('row.create'));
  assert.ok(actions.includes('row.update'));
  assert.ok(actions.includes('row.delete'));

  // 9. MCP tools: list_databases, get_database, query_database, create_row, update_row
  const mcpReadTok = await mintToken(app, owner, owner.workspaceId, ['databases:read']);
  const mcpWriteTok = await mintToken(app, owner, owner.workspaceId, ['databases:write']);

  const mcpList = await callMcpTool(app, mcpReadTok.token, 'list_databases');
  assert.equal(mcpList.statusCode, 200);
  assert.equal(mcpList.isError, undefined);
  assert.equal((JSON.parse(mcpList.text!) as { items: unknown[] }).items.length, 2);

  const mcpGet = await callMcpTool(app, mcpReadTok.token, 'get_database', { databaseId: dbIn.id });
  assert.equal(mcpGet.statusCode, 200);
  assert.equal((JSON.parse(mcpGet.text!) as { database: { id: string } }).database.id, dbIn.id);

  const mcpQuery = await callMcpTool(app, mcpReadTok.token, 'query_database', { databaseId: dbIn.id });
  assert.equal(mcpQuery.statusCode, 200);
  assert.equal((JSON.parse(mcpQuery.text!) as { items: unknown[] }).items.length, 1);

  const mcpCreate = await callMcpTool(app, mcpWriteTok.token, 'create_row', {
    databaseId: dbIn.id,
    title: 'MCP Row',
    values: { Note: 'via mcp' },
  });
  assert.equal(mcpCreate.statusCode, 200);
  const mcpRowId = (JSON.parse(mcpCreate.text!) as { row: { id: string } }).row.id;

  const mcpUpdate = await callMcpTool(app, mcpWriteTok.token, 'update_row', {
    rowId: mcpRowId,
    values: { Note: 'updated via mcp' },
  });
  assert.equal(mcpUpdate.statusCode, 200);
  // A write hands back metadata only (an MCP write key never reads); the read key sees the new value.
  assert.deepEqual(Object.keys((JSON.parse(mcpUpdate.text!) as { row: object }).row).sort(), ['databaseId', 'id', 'updatedAt', 'version']);
  const mcpReread = await callMcpTool(app, mcpReadTok.token, 'query_database', { databaseId: dbIn.id });
  const reread = (JSON.parse(mcpReread.text!) as { items: Array<{ id: string; properties: Record<string, unknown> }> }).items;
  assert.equal(reread.find((r) => r.id === mcpRowId)?.properties.Note, 'updated via mcp');

  // Page-scoped connection on MCP: out-of-scope denied, relation/rollup omitted, untrusted cannot write
  const mcpScopedList = await callMcpTool(app, untrustedConn.token, 'list_databases');
  assert.equal(mcpScopedList.statusCode, 200);
  assert.deepEqual((JSON.parse(mcpScopedList.text!) as { items: Array<{ id: string }> }).items.map((d) => d.id), [dbIn.id]);

  const mcpScopedOut = await callMcpTool(app, untrustedConn.token, 'get_database', { databaseId: dbOut.id });
  assert.equal(mcpScopedOut.isError, true);

  const mcpScopedQuery = await callMcpTool(app, untrustedConn.token, 'query_database', { databaseId: dbIn.id });
  const mcpScopedRow = (JSON.parse(mcpScopedQuery.text!) as { items: Array<{ values: Record<string, unknown> }> }).items[0];
  assert.equal(relProp.id in mcpScopedRow.values, false);
  assert.equal(rollupProp.id in mcpScopedRow.values, false);

  const mcpUntrustedCreate = await callMcpTool(app, untrustedConn.token, 'create_row', {
    databaseId: dbIn.id,
    title: 'Blocked',
  });
  assert.equal(mcpUntrustedCreate.isError, true);
});

test('v1 databases & MCP: page-scoped connections reject out-of-scope/computed writes, relation/rollup/formula property creation, and formula leaks', async () => {
  const owner = await registerActor(app, 'secfixes');
  const rootIn = await createPage(app, owner, owner.workspaceId, 'In Scope');
  const rootOut = await createPage(app, owner, owner.workspaceId, 'Out of Scope');

  const dbIn = await createDatabase(app, owner, owner.workspaceId, 'In DB', rootIn.id);
  const dbClean = await createDatabase(app, owner, owner.workspaceId, 'Clean In DB', rootIn.id);
  const dbOut = await createDatabase(app, owner, owner.workspaceId, 'Out DB', rootOut.id);

  // Create a row in dbOut, then link it from dbIn via two-way relation, rollup, and formula.
  const rowOutRes = await app.inject({
    method: 'POST',
    url: `/databases/${dbOut.id}/rows`,
    headers: auth(owner.jwt),
    payload: { title: 'Secret Target' },
  });
  assert.equal(rowOutRes.statusCode, 200);
  const rowOut = JSON.parse(rowOutRes.body) as { id: string };

  const relPropRes = await app.inject({
    method: 'POST',
    url: `/databases/${dbIn.id}/properties`,
    headers: auth(owner.jwt),
    payload: {
      name: 'SecretRel',
      type: 'relation',
      config: { targetDatabaseId: dbOut.id, limit: 'many' },
      createBack: true,
      backName: 'BackFromIn',
    },
  });
  assert.equal(relPropRes.statusCode, 200, relPropRes.body);
  const relProp = JSON.parse(relPropRes.body) as { id: string; backProperty: { id: string } };

  const rollupPropRes = await app.inject({
    method: 'POST',
    url: `/databases/${dbIn.id}/properties`,
    headers: auth(owner.jwt),
    payload: { name: 'SecretCount', type: 'rollup', config: { relationPropertyId: relProp.id, fn: 'count' } },
  });
  assert.equal(rollupPropRes.statusCode, 200, rollupPropRes.body);
  const rollupProp = JSON.parse(rollupPropRes.body) as { id: string };

  const formulaPropRes = await app.inject({
    method: 'POST',
    url: `/databases/${dbIn.id}/properties`,
    headers: auth(owner.jwt),
    payload: { name: 'SecretFormula', type: 'formula', config: { expression: 'prop("SecretCount") * 2' } },
  });
  assert.equal(formulaPropRes.statusCode, 200, formulaPropRes.body);
  const formulaProp = JSON.parse(formulaPropRes.body) as { id: string };

  // Clean DB has a formula and NO omitted properties.
  const cleanFormulaRes = await app.inject({
    method: 'POST',
    url: `/databases/${dbClean.id}/properties`,
    headers: auth(owner.jwt),
    payload: { name: 'Doubled', type: 'formula', config: { expression: '1 + 1' } },
  });
  assert.equal(cleanFormulaRes.statusCode, 200, cleanFormulaRes.body);
  const cleanFormula = JSON.parse(cleanFormulaRes.body) as { id: string };

  const rowInRes = await app.inject({
    method: 'POST',
    url: `/databases/${dbIn.id}/rows`,
    headers: auth(owner.jwt),
    payload: { title: 'In Row', values: { [relProp.id]: [rowOut.id] } },
  });
  assert.equal(rowInRes.statusCode, 200, rowInRes.body);
  const rowIn = JSON.parse(rowInRes.body) as { id: string };

  const cleanRowRes = await app.inject({
    method: 'POST',
    url: `/databases/${dbClean.id}/rows`,
    headers: auth(owner.jwt),
    payload: { title: 'Clean Row' },
  });
  assert.equal(cleanRowRes.statusCode, 200);
  const cleanRow = JSON.parse(cleanRowRes.body) as { id: string };

  const scopedEdit = await createConnection(app, owner, owner.workspaceId, {
    name: 'Scoped Edit Sec',
    level: 'edit',
    scope: 'pages',
    pageIds: [rootIn.id],
  });
  // MCP refuses a token that can both read and write, so MCP checks use a read-level connection.
  const scopedRead = await createConnection(app, owner, owner.workspaceId, {
    name: 'Scoped Edit Sec (read)',
    level: 'read',
    scope: 'pages',
    pageIds: [rootIn.id],
  });

  // Fix 1: REST & MCP writes reject values keyed to omitted relation, rollup, or formula properties (403 out_of_scope).
  for (const badValues of [
    { [relProp.id]: [rowOut.id] },
    { SecretRel: [rowOut.id] },
    { [rollupProp.id]: 1 },
    { SecretCount: 1 },
    { [formulaProp.id]: 2 },
    { SecretFormula: 2 },
    { [cleanFormula.id]: 2 },
  ]) {
    const targetDbId = cleanFormula.id in badValues ? dbClean.id : dbIn.id;
    const targetRowId = cleanFormula.id in badValues ? cleanRow.id : rowIn.id;

    const postRes = await app.inject({
      method: 'POST',
      url: `/v1/databases/${targetDbId}/rows`,
      headers: auth(scopedEdit.token),
      payload: { title: 'Attempt', values: badValues },
    });
    assert.equal(postRes.statusCode, 403, `POST rows ${JSON.stringify(badValues)}: ${postRes.body}`);
    assert.equal((JSON.parse(postRes.body) as { error: { code: string } }).error.code, 'out_of_scope');

    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/v1/rows/${targetRowId}`,
      headers: auth(scopedEdit.token),
      payload: { values: badValues },
    });
    assert.equal(patchRes.statusCode, 403, `PATCH rows ${JSON.stringify(badValues)}: ${patchRes.body}`);
    assert.equal((JSON.parse(patchRes.body) as { error: { code: string } }).error.code, 'out_of_scope');

    // An edit connection holds read and write scopes, so MCP refuses it outright.
    const mcpCreate = await callMcpTool(app, scopedEdit.token, 'create_row', {
      databaseId: targetDbId,
      title: 'Attempt MCP',
      values: badValues,
    });
    assert.equal(mcpCreate.statusCode, 403, `MCP create_row ${JSON.stringify(badValues)}`);
  }

  // Verify out-of-scope rowOut back-relation still only has rowIn.id (no new rows leaked into dbOut).
  const checkOutRow = await app.inject({
    method: 'GET',
    url: `/rows/${rowOut.id}`,
    headers: auth(owner.jwt),
  });
  assert.equal(checkOutRow.statusCode, 200);
  const outValues = (JSON.parse(checkOutRow.body) as { values: Record<string, unknown> }).values;
  assert.deepEqual(outValues[relProp.backProperty.id], [rowIn.id]);

  // Fix 2: page-scoped connections cannot create relation, rollup, or formula properties (403 out_of_scope).
  for (const propPayload of [
    { name: 'BadRel', type: 'relation', config: { targetDatabaseId: dbOut.id, limit: 'many' }, createBack: true },
    { name: 'BadRollup', type: 'rollup', config: { relationPropertyId: relProp.id, fn: 'count' } },
    { name: 'BadFormula', type: 'formula', config: { expression: '1 + 1' } },
  ]) {
    const propRes = await app.inject({
      method: 'POST',
      url: `/v1/databases/${dbIn.id}/properties`,
      headers: auth(scopedEdit.token),
      payload: propPayload,
    });
    assert.equal(propRes.statusCode, 403, `POST properties ${propPayload.type}: ${propRes.body}`);
    assert.equal((JSON.parse(propRes.body) as { error: { code: string } }).error.code, 'out_of_scope');
  }

  // Fix 3: when a database has any omitted property, formula properties are omitted from rows and refused in filter/sort.
  const qInRes = await app.inject({
    method: 'POST',
    url: `/v1/databases/${dbIn.id}/query`,
    headers: auth(scopedEdit.token),
    payload: {},
  });
  assert.equal(qInRes.statusCode, 200);
  const qInRow = (JSON.parse(qInRes.body) as { items: Array<{ values: Record<string, unknown>; properties: Record<string, unknown> }> }).items[0];
  assert.equal(formulaProp.id in qInRow.values, false);
  assert.equal('SecretFormula' in qInRow.properties, false);

  const getInRowRes = await app.inject({
    method: 'GET',
    url: `/v1/rows/${rowIn.id}`,
    headers: auth(scopedEdit.token),
  });
  assert.equal(getInRowRes.statusCode, 200);
  const getInRow = (JSON.parse(getInRowRes.body) as { row: { values: Record<string, unknown>; properties: Record<string, unknown> } }).row;
  assert.equal(formulaProp.id in getInRow.values, false);
  assert.equal('SecretFormula' in getInRow.properties, false);

  const mcpQIn = await callMcpTool(app, scopedRead.token, 'query_database', { databaseId: dbIn.id });
  const mcpQInRow = (JSON.parse(mcpQIn.text!) as { items: Array<{ values: Record<string, unknown>; properties: Record<string, unknown> }> }).items[0];
  assert.equal(formulaProp.id in mcpQInRow.values, false);
  assert.equal('SecretFormula' in mcpQInRow.properties, false);

  const formulaFilterRes = await app.inject({
    method: 'POST',
    url: `/v1/databases/${dbIn.id}/query`,
    headers: auth(scopedEdit.token),
    payload: { filter: { property: 'SecretFormula', op: 'eq', value: 2 } },
  });
  assert.equal(formulaFilterRes.statusCode, 403);
  assert.equal((JSON.parse(formulaFilterRes.body) as { error: { code: string } }).error.code, 'out_of_scope');

  const formulaSortRes = await app.inject({
    method: 'POST',
    url: `/v1/databases/${dbIn.id}/query`,
    headers: auth(scopedEdit.token),
    payload: { sorts: [{ property: 'SecretFormula', direction: 'asc' }] },
  });
  assert.equal(formulaSortRes.statusCode, 403);
  assert.equal((JSON.parse(formulaSortRes.body) as { error: { code: string } }).error.code, 'out_of_scope');

  const mcpFormulaFilter = await callMcpTool(app, scopedRead.token, 'query_database', {
    databaseId: dbIn.id,
    filter: { property: 'SecretFormula', op: 'eq', value: 2 },
  });
  assert.equal(mcpFormulaFilter.statusCode, 200);
  assert.equal(mcpFormulaFilter.isError, true);

  const mcpFormulaSort = await callMcpTool(app, scopedRead.token, 'query_database', {
    databaseId: dbIn.id,
    sorts: [{ property: 'SecretFormula', direction: 'asc' }],
  });
  assert.equal(mcpFormulaSort.isError, true);

  // A database with NO omitted properties still exposes its formula values to the scoped connection.
  const qCleanRes = await app.inject({
    method: 'POST',
    url: `/v1/databases/${dbClean.id}/query`,
    headers: auth(scopedEdit.token),
    payload: {},
  });
  assert.equal(qCleanRes.statusCode, 200);
  const qCleanRow = (JSON.parse(qCleanRes.body) as { items: Array<{ values: Record<string, unknown>; properties: Record<string, unknown> }> }).items[0];
  assert.equal(qCleanRow.values[cleanFormula.id], 2);
  assert.equal(qCleanRow.properties.Doubled, 2);
});

test('v1 databases: DELETE /v1/rows/:id cleans two-way relation links while keeping restorable soft delete', async () => {
  const owner = await registerActor(app, 'delrel');
  const writeTok = await mintToken(app, owner, owner.workspaceId, ['databases:read', 'databases:write']);

  const dbProjects = await createDatabase(app, owner, owner.workspaceId, 'Projects');
  const dbTasks = await createDatabase(app, owner, owner.workspaceId, 'Tasks');

  const relRes = await app.inject({
    method: 'POST',
    url: `/databases/${dbTasks.id}/properties`,
    headers: auth(owner.jwt),
    payload: {
      name: 'Project',
      type: 'relation',
      config: { targetDatabaseId: dbProjects.id, limit: 'many' },
      createBack: true,
      backName: 'Tasks',
    },
  });
  assert.equal(relRes.statusCode, 200, relRes.body);
  assert.ok((JSON.parse(relRes.body) as { backProperty: { id: string } }).backProperty.id);

  const projCreate = await app.inject({
    method: 'POST',
    url: `/v1/databases/${dbProjects.id}/rows`,
    headers: auth(writeTok.token),
    payload: { title: 'Launch' },
  });
  assert.equal(projCreate.statusCode, 201);
  const projRow = (JSON.parse(projCreate.body) as { row: { id: string } }).row;

  const taskCreate = await app.inject({
    method: 'POST',
    url: `/v1/databases/${dbTasks.id}/rows`,
    headers: auth(writeTok.token),
    payload: { title: 'Write tests', values: { Project: [projRow.id] } },
  });
  assert.equal(taskCreate.statusCode, 201);
  const taskRow = (JSON.parse(taskCreate.body) as { row: { id: string } }).row;

  // Confirm two-way back-relation is populated on projRow.
  const beforeDel = await app.inject({ method: 'GET', url: `/v1/rows/${projRow.id}`, headers: auth(writeTok.token) });
  assert.equal(beforeDel.statusCode, 200);
  assert.deepEqual((JSON.parse(beforeDel.body) as { row: { properties: Record<string, unknown> } }).row.properties.Tasks, [taskRow.id]);

  // DELETE /v1/rows/:id soft-deletes taskRow and cleans up projRow's back-relation.
  const delRes = await app.inject({ method: 'DELETE', url: `/v1/rows/${taskRow.id}`, headers: auth(writeTok.token) });
  assert.equal(delRes.statusCode, 200);

  const afterDelProj = await app.inject({ method: 'GET', url: `/v1/rows/${projRow.id}`, headers: auth(writeTok.token) });
  assert.equal(afterDelProj.statusCode, 200);
  assert.deepEqual((JSON.parse(afterDelProj.body) as { row: { properties: Record<string, unknown> } }).row.properties.Tasks, []);

  // Soft delete: row still exists in pages with deleted_at set and can be restored from trash.
  const pgRow = await superC.query<{ deleted_at: Date | null }>('SELECT deleted_at FROM pages WHERE id = $1', [taskRow.id]);
  assert.equal(pgRow.rows.length, 1);
  assert.notEqual(pgRow.rows[0].deleted_at, null);

  const restoreRes = await app.inject({
    method: 'POST',
    url: `/pages/${taskRow.id}/restore-from-trash`,
    headers: auth(owner.jwt),
  });
  assert.equal(restoreRes.statusCode, 200, restoreRes.body);
});

test('v1 & MCP: page-scoped connection schema omits out-of-scope relations, rollups, and formulas', async () => {
  const owner = await registerActor(app, 'schemaomit');
  const rootIn = await createPage(app, owner, owner.workspaceId, 'Allowed Root');
  const dbIn = await createDatabase(app, owner, owner.workspaceId, 'InScope DB', rootIn.id);
  const dbOut = await createDatabase(app, owner, owner.workspaceId, 'OutScope DB');

  const numRes = await app.inject({
    method: 'POST',
    url: `/databases/${dbIn.id}/properties`,
    headers: auth(owner.jwt),
    payload: { name: 'Num', type: 'number', config: { format: 'number' } },
  });
  assert.equal(numRes.statusCode, 200);

  const relRes = await app.inject({
    method: 'POST',
    url: `/databases/${dbIn.id}/properties`,
    headers: auth(owner.jwt),
    payload: { name: 'RelOut', type: 'relation', config: { targetDatabaseId: dbOut.id, limit: 'many' } },
  });
  assert.equal(relRes.statusCode, 200);
  const relProp = JSON.parse(relRes.body) as { id: string };

  const rollRes = await app.inject({
    method: 'POST',
    url: `/databases/${dbIn.id}/properties`,
    headers: auth(owner.jwt),
    payload: {
      name: 'RollOut',
      type: 'rollup',
      config: { relationPropertyId: relProp.id, targetPropertyId: null, fn: 'count' },
    },
  });
  assert.equal(rollRes.statusCode, 200);
  const rollProp = JSON.parse(rollRes.body) as { id: string };

  const formulaRes = await app.inject({
    method: 'POST',
    url: `/databases/${dbIn.id}/properties`,
    headers: auth(owner.jwt),
    payload: { name: 'SecretFormula', type: 'formula', config: { expression: 'prop("Num") * 2' } },
  });
  assert.equal(formulaRes.statusCode, 200);
  const formulaProp = JSON.parse(formulaRes.body) as { id: string };

  const scopedRead = await createConnection(app, owner, owner.workspaceId, {
    name: 'Scoped Schema Read',
    level: 'read',
    scope: 'pages',
    pageIds: [rootIn.id],
  });

  const v1Get = await app.inject({
    method: 'GET',
    url: `/v1/databases/${dbIn.id}`,
    headers: auth(scopedRead.token),
  });
  assert.equal(v1Get.statusCode, 200, v1Get.body);
  const v1Props = (JSON.parse(v1Get.body) as { database: { properties: Array<{ id: string; name: string }> } }).database.properties;
  assert.ok(v1Props.some((p) => p.name === 'Num'));
  assert.equal(v1Props.some((p) => p.id === relProp.id), false);
  assert.equal(v1Props.some((p) => p.id === rollProp.id), false);
  assert.equal(v1Props.some((p) => p.id === formulaProp.id), false);

  const mcpGet = await callMcpTool(app, scopedRead.token, 'get_database', { databaseId: dbIn.id });
  assert.equal(mcpGet.statusCode, 200);
  const mcpProps = (JSON.parse(mcpGet.text!) as { database: { properties: Array<{ id: string; name: string }> } }).database.properties;
  assert.ok(mcpProps.some((p) => p.name === 'Num'));
  assert.equal(mcpProps.some((p) => p.id === relProp.id), false);
  assert.equal(mcpProps.some((p) => p.id === rollProp.id), false);
  assert.equal(mcpProps.some((p) => p.id === formulaProp.id), false);
});

test('databases: soft and hard row delete clean one-way incoming relations and recompute rollups/formulas', async () => {
  const owner = await registerActor(app, 'onewaydel');
  const writeTok = await mintToken(app, owner, owner.workspaceId, ['databases:read', 'databases:write']);

  const dbTargets = await createDatabase(app, owner, owner.workspaceId, 'Targets');
  const dbRefs = await createDatabase(app, owner, owner.workspaceId, 'Refs');

  // One-way relation (createBack omitted/false): Refs.Target -> Targets
  const relRes = await app.inject({
    method: 'POST',
    url: `/databases/${dbRefs.id}/properties`,
    headers: auth(owner.jwt),
    payload: {
      name: 'Target',
      type: 'relation',
      config: { targetDatabaseId: dbTargets.id, limit: 'many' },
      createBack: false,
    },
  });
  assert.equal(relRes.statusCode, 200, relRes.body);
  const relProp = JSON.parse(relRes.body) as { id: string };

  const rollRes = await app.inject({
    method: 'POST',
    url: `/databases/${dbRefs.id}/properties`,
    headers: auth(owner.jwt),
    payload: {
      name: 'TargetCount',
      type: 'rollup',
      config: { relationPropertyId: relProp.id, targetPropertyId: null, fn: 'count' },
    },
  });
  assert.equal(rollRes.statusCode, 200, rollRes.body);

  const formulaRes = await app.inject({
    method: 'POST',
    url: `/databases/${dbRefs.id}/properties`,
    headers: auth(owner.jwt),
    payload: {
      name: 'DoubleCount',
      type: 'formula',
      config: { expression: 'prop("TargetCount") * 2' },
    },
  });
  assert.equal(formulaRes.statusCode, 200, formulaRes.body);

  const t1Res = await app.inject({
    method: 'POST',
    url: `/v1/databases/${dbTargets.id}/rows`,
    headers: auth(writeTok.token),
    payload: { title: 'T1' },
  });
  const t1Id = (JSON.parse(t1Res.body) as { row: { id: string } }).row.id;

  const t2Res = await app.inject({
    method: 'POST',
    url: `/v1/databases/${dbTargets.id}/rows`,
    headers: auth(writeTok.token),
    payload: { title: 'T2' },
  });
  const t2Id = (JSON.parse(t2Res.body) as { row: { id: string } }).row.id;

  const refRes = await app.inject({
    method: 'POST',
    url: `/v1/databases/${dbRefs.id}/rows`,
    headers: auth(writeTok.token),
    payload: { title: 'Ref1', values: { Target: [t1Id, t2Id] } },
  });
  assert.equal(refRes.statusCode, 201, refRes.body);
  const refRow = (JSON.parse(refRes.body) as { row: { id: string; properties: Record<string, unknown> } }).row;
  assert.equal(refRow.properties.DoubleCount, 4);

  // Soft-delete t1: one-way relation on Ref1 is cleaned and DoubleCount recomputes to 2.
  const softDel = await app.inject({
    method: 'DELETE',
    url: `/v1/rows/${t1Id}`,
    headers: auth(writeTok.token),
  });
  assert.equal(softDel.statusCode, 200);

  const afterSoft = await app.inject({
    method: 'GET',
    url: `/v1/rows/${refRow.id}`,
    headers: auth(writeTok.token),
  });
  assert.equal(afterSoft.statusCode, 200);
  const afterSoftProps = (JSON.parse(afterSoft.body) as { row: { properties: Record<string, unknown> } }).row.properties;
  assert.deepEqual(afterSoftProps.Target, [t2Id]);
  assert.equal(afterSoftProps.DoubleCount, 2);

  // Trash t2 through the service the REST route uses (rows are only trashed since audit run-7): one-way relation
  // on Ref1 becomes [] and DoubleCount recomputes to 0.
  await softDeleteRow(owner.userId, t2Id);

  const afterHard = await app.inject({
    method: 'GET',
    url: `/v1/rows/${refRow.id}`,
    headers: auth(writeTok.token),
  });
  assert.equal(afterHard.statusCode, 200);
  const afterHardProps = (JSON.parse(afterHard.body) as { row: { properties: Record<string, unknown> } }).row.properties;
  assert.deepEqual(afterHardProps.Target, []);
  assert.equal(afterHardProps.DoubleCount, 0);
});

test('MCP: calls with a connection token are attributed to the connection (MCP connections are read-only, L18)', async () => {
  const owner = await registerActor(app, 'mcpaudit');
  const root = await createPage(app, owner, owner.workspaceId, 'MCP Root');
  const db = await createDatabase(app, owner, owner.workspaceId, 'MCP DB', root.id);

  const conn = await createConnection(app, owner, owner.workspaceId, {
    name: 'MCP Audited Conn',
    level: 'read',
    scope: 'pages',
    pageIds: [root.id],
  });

  const getRes = await callMcpTool(app, conn.token, 'get_database', { databaseId: db.id });
  assert.equal(getRes.statusCode, 200);
  assert.equal(getRes.isError, undefined);

  const auditRes = await superC.query<{ action: string; target_id: string | null; meta: { tool?: string } }>(
    `SELECT action, target_id, meta
       FROM audit_log
      WHERE actor_kind = 'connection' AND actor_user_id = $1
      ORDER BY created_at ASC`,
    [conn.id],
  );
  const tools = auditRes.rows.map((r) => `${r.action}:${r.target_id}`);
  assert.ok(tools.includes('mcp.call:get_database'), `got: ${JSON.stringify(tools)}`);
});
