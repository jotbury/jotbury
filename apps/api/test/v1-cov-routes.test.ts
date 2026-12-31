// Coverage tests for /v1 database and row routes (error paths, cross-workspace isolation, role demotion).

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
  const email = `v1covr-${label}-${uniq}@example.com`;
  const reg = await targetApp.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `V1CovR ${label}` },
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

async function createDatabase(targetApp: App, actor: Actor, workspaceId: string, name: string) {
  const res = await targetApp.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/databases`,
    headers: auth(actor.jwt),
    payload: { name },
  });
  assert.equal(res.statusCode, 200, `createDatabase: ${res.body}`);
  return JSON.parse(res.body) as { id: string; pageId: string; name: string };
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

test('v1 routes: validation errors, idempotency errors, not_found, cross-workspace isolation, and role demotion', async () => {
  const ownerA = await registerActor(app, 'ownerA');
  const ownerB = await registerActor(app, 'ownerB');
  const member = await registerActor(app, 'member');

  await inviteAndAccept(app, ownerA, ownerA.workspaceId, member, 'admin');
  await inviteAndAccept(app, ownerB, ownerB.workspaceId, member, 'admin');

  const dbA = await createDatabase(app, ownerA, ownerA.workspaceId, 'DB A');
  const dbB = await createDatabase(app, ownerB, ownerB.workspaceId, 'DB B');

  const tokA = await mintToken(app, member, ownerA.workspaceId, ['databases:read', 'databases:write']);
  const tokB = await mintToken(app, ownerB, ownerB.workspaceId, ['databases:read', 'databases:write']);

  // Create a row in DB B
  const rowBRes = await app.inject({
    method: 'POST',
    url: `/v1/databases/${dbB.id}/rows`,
    headers: auth(tokB.token),
    payload: { title: 'Row B' },
  });
  assert.equal(rowBRes.statusCode, 201);
  const rowB = (JSON.parse(rowBRes.body) as { row: { id: string } }).row;

  // Create a row in DB A
  const rowARes = await app.inject({
    method: 'POST',
    url: `/v1/databases/${dbA.id}/rows`,
    headers: auth(tokA.token),
    payload: { title: 'Row A' },
  });
  assert.equal(rowARes.statusCode, 201);
  const rowA = (JSON.parse(rowARes.body) as { row: { id: string } }).row;

  // Cross-workspace isolation: token for A accessing DB B / Row B (member has access to both)
  const crossGetDb = await app.inject({ method: 'GET', url: `/v1/databases/${dbB.id}`, headers: auth(tokA.token) });
  assert.equal(crossGetDb.statusCode, 404);

  const crossQuery = await app.inject({
    method: 'POST',
    url: `/v1/databases/${dbB.id}/query`,
    headers: auth(tokA.token),
    payload: {},
  });
  assert.equal(crossQuery.statusCode, 404);

  const crossCreateRow = await app.inject({
    method: 'POST',
    url: `/v1/databases/${dbB.id}/rows`,
    headers: auth(tokA.token),
    payload: { title: 'Cross' },
  });
  assert.equal(crossCreateRow.statusCode, 404);

  const crossCreateProp = await app.inject({
    method: 'POST',
    url: `/v1/databases/${dbB.id}/properties`,
    headers: auth(tokA.token),
    payload: { name: 'P', type: 'text' },
  });
  assert.equal(crossCreateProp.statusCode, 404);

  const crossGetRow = await app.inject({ method: 'GET', url: `/v1/rows/${rowB.id}`, headers: auth(tokA.token) });
  assert.equal(crossGetRow.statusCode, 404);

  const crossPatchRow = await app.inject({
    method: 'PATCH',
    url: `/v1/rows/${rowB.id}`,
    headers: auth(tokA.token),
    payload: { title: 'Cross' },
  });
  assert.equal(crossPatchRow.statusCode, 404);

  const crossDeleteRow = await app.inject({ method: 'DELETE', url: `/v1/rows/${rowB.id}`, headers: auth(tokA.token) });
  assert.equal(crossDeleteRow.statusCode, 404);

  // Validation, BadRequest, DbConflict, NotFound
  const missingDb = await app.inject({
    method: 'GET',
    url: `/v1/databases/${crypto.randomUUID()}`,
    headers: auth(tokA.token),
  });
  assert.equal(missingDb.statusCode, 404);

  const badQuery = await app.inject({
    method: 'POST',
    url: `/v1/databases/${dbA.id}/query`,
    headers: auth(tokA.token),
    payload: { unknownField: 1 },
  });
  assert.equal(badQuery.statusCode, 400);

  // Node joins a repeated custom header into one string, which is then an ordinary key.
  const dupIdem = await app.inject({
    method: 'POST',
    url: `/v1/databases/${dbA.id}/rows`,
    headers: { ...auth(tokA.token), 'idempotency-key': ['k1', 'k2'] as unknown as string },
    payload: { title: 'X' },
  });
  assert.equal(dupIdem.statusCode, 201);

  const longIdem = await app.inject({
    method: 'POST',
    url: `/v1/databases/${dbA.id}/rows`,
    headers: { ...auth(tokA.token), 'idempotency-key': 'k'.repeat(65) },
    payload: { title: 'X' },
  });
  assert.equal(longIdem.statusCode, 400);

  const emptyIdem = await app.inject({
    method: 'POST',
    url: `/v1/databases/${dbA.id}/rows`,
    headers: { ...auth(tokA.token), 'idempotency-key': '' },
    payload: { title: 'X' },
  });
  assert.equal(emptyIdem.statusCode, 400);

  const badRowBody = await app.inject({
    method: 'POST',
    url: `/v1/databases/${dbA.id}/rows`,
    headers: auth(tokA.token),
    payload: { unknownField: 1 },
  });
  assert.equal(badRowBody.statusCode, 400);

  const badRowVal = await app.inject({
    method: 'POST',
    url: `/v1/databases/${dbA.id}/rows`,
    headers: auth(tokA.token),
    payload: { title: 'X', values: { NonExistent: 'v' } },
  });
  assert.equal(badRowVal.statusCode, 400);

  // Idempotency conflict: same key, different payload
  const idemKey = `idem-${crypto.randomUUID()}`;
  const firstIdem = await app.inject({
    method: 'POST',
    url: `/v1/databases/${dbA.id}/rows`,
    headers: { ...auth(tokA.token), 'idempotency-key': idemKey },
    payload: { title: 'First' },
  });
  assert.equal(firstIdem.statusCode, 201);

  const conflictIdem = await app.inject({
    method: 'POST',
    url: `/v1/databases/${dbA.id}/rows`,
    headers: { ...auth(tokA.token), 'idempotency-key': idemKey },
    payload: { title: 'Second' },
  });
  assert.equal(conflictIdem.statusCode, 409);

  // Property creation: invalid body, BadRequestError (bad formula), DbConflictError (duplicate name)
  const badPropBody = await app.inject({
    method: 'POST',
    url: `/v1/databases/${dbA.id}/properties`,
    headers: auth(tokA.token),
    payload: { name: '' },
  });
  assert.equal(badPropBody.statusCode, 400);

  const badFormulaProp = await app.inject({
    method: 'POST',
    url: `/v1/databases/${dbA.id}/properties`,
    headers: auth(tokA.token),
    payload: { name: 'BadFormula', type: 'formula', config: { expression: '1 +' } },
  });
  assert.equal(badFormulaProp.statusCode, 400);

  const dupProp = await app.inject({
    method: 'POST',
    url: `/v1/databases/${dbA.id}/properties`,
    headers: auth(tokA.token),
    payload: { name: 'Name', type: 'text' },
  });
  assert.equal(dupProp.statusCode, 409);

  // GET / PATCH / DELETE row errors
  const missingRow = await app.inject({
    method: 'GET',
    url: `/v1/rows/${crypto.randomUUID()}`,
    headers: auth(tokA.token),
  });
  assert.equal(missingRow.statusCode, 404);

  const badPatchBody = await app.inject({
    method: 'PATCH',
    url: `/v1/rows/${rowA.id}`,
    headers: auth(tokA.token),
    payload: { unknownField: 1 },
  });
  assert.equal(badPatchBody.statusCode, 400);

  const badPatchVal = await app.inject({
    method: 'PATCH',
    url: `/v1/rows/${rowA.id}`,
    headers: auth(tokA.token),
    payload: { values: { NonExistent: 'v' } },
  });
  assert.equal(badPatchVal.statusCode, 400);

  const missingDelete = await app.inject({
    method: 'DELETE',
    url: `/v1/rows/${crypto.randomUUID()}`,
    headers: auth(tokA.token),
  });
  assert.equal(missingDelete.statusCode, 404);

  // Demote member to viewer -> the token stops working
  const demote = await app.inject({
    method: 'PATCH',
    url: `/workspaces/${ownerA.workspaceId}/members/${member.userId}`,
    headers: auth(ownerA.jwt),
    payload: { role: 'viewer' },
  });
  assert.equal(demote.statusCode, 200);

  // Demotion below admin kills the token itself.
  const forbCreateRow = await app.inject({
    method: 'POST',
    url: `/v1/databases/${dbA.id}/rows`,
    headers: auth(tokA.token),
    payload: { title: 'Forb' },
  });
  assert.equal(forbCreateRow.statusCode, 401);

  const forbCreateProp = await app.inject({
    method: 'POST',
    url: `/v1/databases/${dbA.id}/properties`,
    headers: auth(tokA.token),
    payload: { name: 'ForbProp', type: 'text' },
  });
  assert.equal(forbCreateProp.statusCode, 401);

  const forbPatchRow = await app.inject({
    method: 'PATCH',
    url: `/v1/rows/${rowA.id}`,
    headers: auth(tokA.token),
    payload: { title: 'Forb' },
  });
  assert.equal(forbPatchRow.statusCode, 401);

  const forbDeleteRow = await app.inject({
    method: 'DELETE',
    url: `/v1/rows/${rowA.id}`,
    headers: auth(tokA.token),
  });
  assert.equal(forbDeleteRow.statusCode, 401);
});
