// Coverage tests for MCP database tools (write-only tokens, read-only tokens, page-scoped connections, error paths).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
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
  const email = `v1covm-${label}-${uniq}@example.com`;
  const reg = await targetApp.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `V1CovM ${label}` },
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

async function createPage(targetApp: App, actor: Actor, workspaceId: string, title: string) {
  const res = await targetApp.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/pages`,
    headers: auth(actor.jwt),
    payload: { title },
  });
  assert.equal(res.statusCode, 200, `createPage: ${res.body}`);
  return JSON.parse(res.body) as { id: string; title: string };
}

async function createDatabase(targetApp: App, actor: Actor, workspaceId: string, name: string, parentId?: string) {
  const res = await targetApp.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/databases`,
    headers: auth(actor.jwt),
    payload: { name, ...(parentId ? { parentId } : {}) },
  });
  assert.equal(res.statusCode, 200, `createDatabase: ${res.body}`);
  return JSON.parse(res.body) as { id: string; pageId: string; name: string };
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

test('MCP database tools: write-only token create_row/update_row, read-only/connection error paths, and demoted role', async () => {
  const ownerA = await registerActor(app, 'ownerA');
  const ownerB = await registerActor(app, 'ownerB');
  const member = await registerActor(app, 'member');

  await inviteAndAccept(app, ownerA, ownerA.workspaceId, member, 'admin');
  await inviteAndAccept(app, ownerB, ownerB.workspaceId, member, 'admin');

  const rootA = await createPage(app, ownerA, ownerA.workspaceId, 'MCP Root');
  const outsideA = await createPage(app, ownerA, ownerA.workspaceId, 'MCP Outside');
  const dbA = await createDatabase(app, ownerA, ownerA.workspaceId, 'DB A', rootA.id);
  const dbOutsideA = await createDatabase(app, ownerA, ownerA.workspaceId, 'DB Outside', outsideA.id);
  const dbB = await createDatabase(app, ownerB, ownerB.workspaceId, 'DB B');

  // Add a text property to DB A
  const propRes = await app.inject({
    method: 'POST',
    url: `/databases/${dbA.id}/properties`,
    headers: auth(ownerA.jwt),
    payload: { name: 'Notes', type: 'text' },
  });
  assert.equal(propRes.statusCode, 200);

  // Create a row in DB B
  const tokWriteB = await mintToken(app, ownerB, ownerB.workspaceId, ['databases:write']);
  const createBRes = await callMcpTool(app, tokWriteB.token, 'create_row', {
    databaseId: dbB.id,
    title: 'Row B',
  });
  assert.equal(createBRes.statusCode, 200);
  assert.equal(createBRes.isError, undefined);
  const rowB = (JSON.parse(createBRes.text!) as { row: { id: string } }).row;

  // Read-only token and read-level page-scoped connection in workspace A
  const readTokA = await mintToken(app, member, ownerA.workspaceId, ['databases:read']);
  const writeTokA = await mintToken(app, member, ownerA.workspaceId, ['databases:write']);

  const connRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${ownerA.workspaceId}/connections`,
    headers: auth(ownerA.jwt),
    payload: { kind: 'custom', name: 'MCP Scoped', level: 'read', scope: 'pages', pageIds: [rootA.id] },
  });
  assert.equal(connRes.statusCode, 201);
  const conn = JSON.parse(connRes.body) as { id: string; token: string };

  // get_database error paths
  const getNotFoundConn = await callMcpTool(app, conn.token, 'get_database', { databaseId: crypto.randomUUID() });
  assert.equal(getNotFoundConn.isError, true);
  assert.equal(getNotFoundConn.text, 'Database not found.');

  const getCrossWs = await callMcpTool(app, readTokA.token, 'get_database', { databaseId: dbB.id });
  assert.equal(getCrossWs.isError, true);
  assert.equal(getCrossWs.text, 'Database not found.');

  const getNotFoundPlain = await callMcpTool(app, readTokA.token, 'get_database', { databaseId: crypto.randomUUID() });
  assert.equal(getNotFoundPlain.isError, true);
  assert.equal(getNotFoundPlain.text, 'Database not found.');

  // query_database error paths
  const queryNotFoundConn = await callMcpTool(app, conn.token, 'query_database', { databaseId: crypto.randomUUID() });
  assert.equal(queryNotFoundConn.isError, true);
  assert.equal(queryNotFoundConn.text, 'Database not found.');

  const queryOutConn = await callMcpTool(app, conn.token, 'query_database', { databaseId: dbOutsideA.id });
  assert.equal(queryOutConn.isError, true);
  assert.equal(queryOutConn.text, 'Database is outside connection scope.');

  const queryCrossWs = await callMcpTool(app, readTokA.token, 'query_database', { databaseId: dbB.id });
  assert.equal(queryCrossWs.isError, true);
  assert.equal(queryCrossWs.text, 'Database not found.');

  const queryBadFilter = await callMcpTool(app, readTokA.token, 'query_database', {
    databaseId: dbA.id,
    filter: { property: 'NoSuchProp', op: 'eq', value: 'x' },
  });
  assert.equal(queryBadFilter.isError, true);

  const queryNotFoundPlain = await callMcpTool(app, readTokA.token, 'query_database', { databaseId: crypto.randomUUID() });
  assert.equal(queryNotFoundPlain.isError, true);
  assert.equal(queryNotFoundPlain.text, 'Database not found.');

  // create_row with all optional fields, and with none
  const createFull = await callMcpTool(app, writeTokA.token, 'create_row', {
    databaseId: dbA.id,
    title: 'Full Row',
    icon: '🚀',
    values: { Notes: 'hello' },
  });
  assert.equal(createFull.isError, undefined, createFull.text);
  const rowA = (JSON.parse(createFull.text!) as { row: { id: string } }).row;

  const createMinimal = await callMcpTool(app, writeTokA.token, 'create_row', {
    databaseId: dbA.id,
  });
  assert.equal(createMinimal.isError, undefined, createMinimal.text);

  // create_row error paths
  const createNotFound = await callMcpTool(app, writeTokA.token, 'create_row', {
    databaseId: crypto.randomUUID(),
    title: 'Missing',
  });
  assert.equal(createNotFound.isError, true);
  assert.equal(createNotFound.text, 'Database not found.');

  const createCrossWs = await callMcpTool(app, writeTokA.token, 'create_row', {
    databaseId: dbB.id,
    title: 'Cross',
  });
  assert.equal(createCrossWs.isError, true);
  assert.equal(createCrossWs.text, 'Database not found.');

  const createBadVal = await callMcpTool(app, writeTokA.token, 'create_row', {
    databaseId: dbA.id,
    values: { MissingProp: 'x' },
  });
  // An unknown NAME is skipped silently for an MCP write key (writeonly-oracles.test.ts); a bad value by id is refused.
  assert.equal(createBadVal.isError, undefined, createBadVal.text);
  const notesId = (JSON.parse(propRes.body) as { id: string }).id;
  const createBadById = await callMcpTool(app, writeTokA.token, 'create_row', {
    databaseId: dbA.id,
    values: { [notesId]: 42 },
  });
  assert.equal(createBadById.isError, true);

  // update_row with all optional fields, and with none
  const updateFull = await callMcpTool(app, writeTokA.token, 'update_row', {
    rowId: rowA.id,
    title: 'Updated Row',
    icon: null,
    values: { Notes: 'updated' },
  });
  assert.equal(updateFull.isError, undefined, updateFull.text);

  const updateMinimal = await callMcpTool(app, writeTokA.token, 'update_row', {
    rowId: rowA.id,
  });
  assert.equal(updateMinimal.isError, undefined, updateMinimal.text);

  // update_row error paths
  const updateNotFound = await callMcpTool(app, writeTokA.token, 'update_row', {
    rowId: crypto.randomUUID(),
    title: 'Missing',
  });
  assert.equal(updateNotFound.isError, true);
  assert.equal(updateNotFound.text, 'Row not found.');

  const updateCrossWs = await callMcpTool(app, writeTokA.token, 'update_row', {
    rowId: rowB.id,
    title: 'Cross',
  });
  assert.equal(updateCrossWs.isError, true);
  assert.equal(updateCrossWs.text, 'Row not found.');

  const updateBadVal = await callMcpTool(app, writeTokA.token, 'update_row', {
    rowId: rowA.id,
    values: { MissingProp: 'x' },
  });
  assert.equal(updateBadVal.isError, undefined, updateBadVal.text);
  const updateBadById = await callMcpTool(app, writeTokA.token, 'update_row', {
    rowId: rowA.id,
    values: { [notesId]: 42 },
  });
  assert.equal(updateBadById.isError, true);

  // Demote member to viewer -> create_row & update_row refuse based on role
  const demote = await app.inject({
    method: 'PATCH',
    url: `/workspaces/${ownerA.workspaceId}/members/${member.userId}`,
    headers: auth(ownerA.jwt),
    payload: { role: 'viewer' },
  });
  assert.equal(demote.statusCode, 200);

  // Tokens belong to owners and admins only, so demotion kills the token outright (401, no tool ever runs).
  const createDemoted = await callMcpTool(app, writeTokA.token, 'create_row', {
    databaseId: dbA.id,
    title: 'Denied',
  });
  assert.equal(createDemoted.statusCode, 401);

  const updateDemoted = await callMcpTool(app, writeTokA.token, 'update_row', {
    rowId: rowA.id,
    title: 'Denied',
  });
  assert.equal(updateDemoted.statusCode, 401);
});
