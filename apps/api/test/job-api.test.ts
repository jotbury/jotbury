// Jotbury — public API gaps that blocked moving automation jobs off Notion.
// Each test names the gap it pins down. Gaps C, D, F, G and J were verified first, then fixed only where the test showed a hole.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { resetBadTokenLimiter } from '../src/tokens/auth.ts';
import { DocEditError, findHeading, insertAfter, replaceSection, type DocNode } from '../src/blocks/doc-edit.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

type App = ReturnType<typeof buildApp>;

function pgConfig(url: string): pg.ConnectionConfig {
  const u = new URL(url);
  const cfg: pg.ConnectionConfig = { user: u.username, database: u.pathname.replace(/^\//, ''), host: u.hostname };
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

const auth = (token: string) => ({ authorization: `Bearer ${token}` });
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const parse = (body: string): Json => JSON.parse(body) as Json;

async function registerActor(label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `jobapi-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `Job ${label}` },
  });
  assert.equal(reg.statusCode, 200, `register ${label}: ${reg.body}`);
  const body = parse(reg.body);
  const wsRes = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) });
  return { userId: body.user.id, email, jwt: body.accessToken, workspaceId: parse(wsRes.body)[0].id };
}

async function invite(inviter: Actor, invitee: Actor, role: 'admin' | 'editor' | 'viewer'): Promise<void> {
  const inv = await app.inject({
    method: 'POST',
    url: '/invites',
    headers: auth(inviter.jwt),
    payload: { workspaceId: inviter.workspaceId, email: invitee.email, role },
  });
  assert.equal(inv.statusCode, 200, inv.body);
  const acc = await app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: auth(invitee.jwt),
    payload: { token: await mailedInviteToken(inv) },
  });
  assert.equal(acc.statusCode, 200, acc.body);
}

async function mint(actor: Actor, scopes: string[], workspaceId = actor.workspaceId): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/tokens`,
    headers: auth(actor.jwt),
    payload: { name: 'job-api test', scopes },
  });
  assert.equal(res.statusCode, 201, res.body);
  return parse(res.body).token as string;
}

const ALL_WRITE = ['pages:read', 'pages:write', 'blocks:read', 'blocks:write', 'databases:read', 'databases:write'];

async function webPage(actor: Actor, title: string, extra: Json = {}): Promise<Json> {
  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${actor.workspaceId}/pages`,
    headers: auth(actor.jwt),
    payload: { title, ...extra },
  });
  assert.equal(res.statusCode, 200, res.body);
  return parse(res.body);
}

async function v1(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, token: string, payload?: unknown, headers: Json = {}) {
  const res = await app.inject({
    method,
    url,
    headers: { ...auth(token), ...headers },
    ...(payload === undefined ? {} : { payload: payload as Json }),
  });
  return { status: res.statusCode, body: res.body ? (parse(res.body) as Json) : ({} as Json) };
}

function doc(...blocks: DocNode[]): DocNode {
  return { type: 'doc', content: blocks };
}
const para = (text: string): DocNode => ({ type: 'paragraph', content: [{ type: 'text', text }] });
const head = (text: string, level = 2): DocNode => ({ type: 'heading', attrs: { level }, content: [{ type: 'text', text }] });

async function putBody(token: string, pageId: string, d: DocNode) {
  return v1('PUT', `/v1/pages/${pageId}/content`, token, { document: d });
}

async function readDoc(token: string, pageId: string): Promise<{ doc: DocNode; version: number }> {
  const r = await v1('GET', `/v1/pages/${pageId}/blocks`, token);
  assert.equal(r.status, 200);
  const block = (r.body.items as Json[]).find((b) => b.type === 'doc');
  assert.ok(block, 'page has a doc block');
  return { doc: JSON.parse(block.content as string) as DocNode, version: block.version as number };
}

const texts = (d: DocNode) => (d.content ?? []).map((n) => (n.content ?? []).map((c) => c.text).join(''));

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
  resetBadTokenLimiter();
  await app?.close();
  await superC?.end();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

// ---------------------------------------------------------------------------------------------------------------
// E: create a database and rename a property from a token
// ---------------------------------------------------------------------------------------------------------------

test('E: token creates a database (idempotent), adds and renames a property; lock database refuses with 423', async () => {
  const owner = await registerActor('e');
  const tok = await mint(owner, ALL_WRITE);

  const bad = await v1('POST', '/v1/databases', tok, { name: '' });
  assert.equal(bad.status, 400);
  const badKey = await v1('POST', '/v1/databases', tok, { name: 'X' }, { 'Idempotency-Key': '' });
  assert.equal(badKey.status, 400);

  const created = await v1('POST', '/v1/databases', tok, { name: 'Support Requests', icon: '📄' }, { 'Idempotency-Key': 'db-1' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const db = created.body.database;
  assert.equal(db.name, 'Support Requests');
  assert.equal(db.properties.length, 1);
  assert.equal(db.properties[0].type, 'title');

  const replay = await v1('POST', '/v1/databases', tok, { name: 'Support Requests', icon: '📄' }, { 'Idempotency-Key': 'db-1' });
  assert.equal(replay.status, 201);
  assert.equal(replay.body.database.id, db.id);
  const clash = await v1('POST', '/v1/databases', tok, { name: 'Other' }, { 'Idempotency-Key': 'db-1' });
  assert.equal(clash.status, 409);

  const listed = await v1('GET', '/v1/databases', tok);
  assert.equal((listed.body.items as Json[]).filter((d) => d.id === db.id).length, 1);

  // add, then rename
  const add = await v1('POST', `/v1/databases/${db.id}/properties`, tok, { name: 'Contact ID', type: 'text' });
  assert.equal(add.status, 201);
  const propId = add.body.property.id as string;
  const rename = await v1('PATCH', `/v1/databases/${db.id}/properties/${propId}`, tok, { name: 'Lead ID' });
  assert.equal(rename.status, 200, JSON.stringify(rename.body));
  assert.equal(rename.body.property.name, 'Lead ID');
  assert.equal(rename.body.property.type, 'text');
  const schema = await v1('GET', `/v1/databases/${db.id}`, tok);
  assert.ok((schema.body.database.properties as Json[]).some((p) => p.name === 'Lead ID'));
  assert.ok(!(schema.body.database.properties as Json[]).some((p) => p.name === 'Contact ID'));

  // rename rules
  const dup = await v1('PATCH', `/v1/databases/${db.id}/properties/${propId}`, tok, { name: 'Name' });
  assert.equal(dup.status, 409);
  const extraKey = await v1('PATCH', `/v1/databases/${db.id}/properties/${propId}`, tok, { name: 'Z', type: 'number' });
  assert.equal(extraKey.status, 400, 'rename takes only a name; no type changes through this route');
  const unknown = await v1('PATCH', `/v1/databases/${db.id}/properties/${crypto.randomUUID()}`, tok, { name: 'Z' });
  assert.equal(unknown.status, 404);
  const formula = await v1('POST', `/v1/databases/${db.id}/properties`, tok, {
    name: 'F',
    type: 'formula',
    config: { expression: 'prop("Lead ID")' },
  });
  assert.equal(formula.status, 201, JSON.stringify(formula.body));
  const refd = await v1('PATCH', `/v1/databases/${db.id}/properties/${propId}`, tok, { name: 'Renamed' });
  assert.equal(refd.status, 400, 'a property a formula reads cannot be renamed');

  // parent page: in another workspace is 404
  const other = await registerActor('e-other');
  const foreignPage = await webPage(other, 'Foreign');
  const foreignParent = await v1('POST', '/v1/databases', tok, { name: 'Child DB', parentId: foreignPage.id });
  assert.equal(foreignParent.status, 404);
  const ownPage = await webPage(owner, 'Mine');
  const childOk = await v1('POST', '/v1/databases', tok, { name: 'Child DB', parentId: ownPage.id });
  assert.equal(childOk.status, 201);
  const rowParent = await v1('POST', `/v1/databases/${db.id}/rows`, tok, { title: 'r' });
  const underRow = await v1('POST', '/v1/databases', tok, { name: 'Under row', parentId: rowParent.body.row.id });
  assert.equal(underRow.status, 404, 'a row page cannot host a database');

  // Lock database: structure refused for everyone, token included
  const lockRes = await app.inject({ method: 'PATCH', url: `/pages/${db.pageId}`, headers: auth(owner.jwt), payload: { locked: true } });
  assert.equal(lockRes.statusCode, 200, lockRes.body);
  const lockedAdd = await v1('POST', `/v1/databases/${db.id}/properties`, tok, { name: 'More', type: 'text' });
  assert.equal(lockedAdd.status, 423);
  const lockedRename = await v1('PATCH', `/v1/databases/${db.id}/properties/${propId}`, tok, { name: 'Locked rename' });
  assert.equal(lockedRename.status, 423);
  const rowsStillOpen = await v1('POST', `/v1/databases/${db.id}/rows`, tok, { title: 'rows are not frozen' });
  assert.equal(rowsStillOpen.status, 201);
  const audit = await superC.query(
    `SELECT action FROM audit_log WHERE workspace_id = $1 AND action IN ('database.create','property.change') AND actor_kind = 'token'`,
    [owner.workspaceId],
  );
  const actions = audit.rows.map((r: { action: string }) => r.action);
  assert.ok(actions.includes('database.create'), 'database create is audited against the token');
  assert.ok(actions.includes('property.change'), 'property rename is audited against the token');
});

test('E: scopes, workspace, demoted role and connections on the new database routes', async () => {
  const owner = await registerActor('e-sec');
  const other = await registerActor('e-sec-other');
  const admin = await registerActor('e-sec-admin');
  await invite(owner, admin, 'admin');
  const wtok = await mint(owner, ALL_WRITE);
  const otok = await mint(other, ALL_WRITE);
  const db = (await v1('POST', '/v1/databases', wtok, { name: 'Tenant DB' })).body.database;
  const prop = (await v1('POST', `/v1/databases/${db.id}/properties`, wtok, { name: 'P', type: 'text' })).body.property;

  // read-only keys never write
  const readTok = await mint(owner, ['databases:read', 'pages:read', 'blocks:read']);
  assert.equal((await v1('POST', '/v1/databases', readTok, { name: 'no' })).status, 403);
  assert.equal((await v1('PATCH', `/v1/databases/${db.id}/properties/${prop.id}`, readTok, { name: 'no' })).status, 403);
  // a write-only key does not read, but may write
  const writeOnly = await mint(owner, ['databases:write']);
  assert.equal((await v1('POST', '/v1/databases', writeOnly, { name: 'wo' })).status, 201);
  assert.equal((await v1('GET', '/v1/databases', writeOnly)).status, 403);
  // another workspace
  assert.equal((await v1('PATCH', `/v1/databases/${db.id}/properties/${prop.id}`, otok, { name: 'x' })).status, 404);
  // cross-tenant property id inside the caller's own database
  const mine = (await v1('POST', '/v1/databases', otok, { name: 'Other DB' })).body.database;
  assert.equal((await v1('PATCH', `/v1/databases/${mine.id}/properties/${prop.id}`, otok, { name: 'x' })).status, 404);
  // viewer: a token whose owner is demoted stops working
  const adminTok = await mint(admin, ALL_WRITE, owner.workspaceId);
  assert.equal((await v1('POST', '/v1/databases', adminTok, { name: 'by admin' })).status, 201);
  const demote = await app.inject({
    method: 'PATCH',
    url: `/workspaces/${owner.workspaceId}/members/${admin.userId}`,
    headers: auth(owner.jwt),
    payload: { role: 'viewer' },
  });
  assert.equal(demote.statusCode, 200);
  assert.equal((await v1('POST', '/v1/databases', adminTok, { name: 'late' })).status, 401);
  assert.equal((await v1('PATCH', `/v1/databases/${db.id}/properties/${prop.id}`, adminTok, { name: 'late' })).status, 401);

  // connections: edit-level, workspace-wide is allowed and audited as a connection; page-scoped is denied by default
  const mk = async (scope: 'workspace' | 'pages', level: 'edit' | 'read', pageIds?: string[]) => {
    const r = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/connections`,
      headers: auth(owner.jwt),
      payload: { kind: 'custom', name: `c-${scope}-${level}`, level, scope, ...(pageIds ? { pageIds } : {}) },
    });
    assert.equal(r.statusCode, 201, r.body);
    return parse(r.body).token as string;
  };
  const wsConn = await mk('workspace', 'edit');
  const cdb = await v1('POST', '/v1/databases', wsConn, { name: 'By connection' });
  assert.equal(cdb.status, 201, JSON.stringify(cdb.body));
  const cprop = await v1('POST', `/v1/databases/${cdb.body.database.id}/properties`, wsConn, { name: 'Q', type: 'text' });
  assert.equal(cprop.status, 201);
  const crename = await v1('PATCH', `/v1/databases/${cdb.body.database.id}/properties/${cprop.body.property.id}`, wsConn, { name: 'Q2' });
  assert.equal(crename.status, 200);
  const connAudit = await superC.query(
    `SELECT action FROM audit_log WHERE workspace_id = $1 AND actor_kind = 'connection' AND action IN ('database.create','property.change')`,
    [owner.workspaceId],
  );
  assert.deepEqual(connAudit.rows.map((r: { action: string }) => r.action).sort(), ['database.create', 'property.change']);
  const readConn = await mk('workspace', 'read');
  assert.equal((await v1('POST', '/v1/databases', readConn, { name: 'no' })).status, 403);
  const scopedPage = await webPage(owner, 'Scoped root');
  const scopedConn = await mk('pages', 'edit', [scopedPage.id]);
  assert.equal((await v1('POST', '/v1/databases', scopedConn, { name: 'no' })).status, 403);
  assert.equal((await v1('PATCH', `/v1/databases/${db.id}/properties/${prop.id}`, scopedConn, { name: 'no' })).status, 403);
});

// ---------------------------------------------------------------------------------------------------------------
// C and D: row bodies, child pages under a row, idempotent page create
// ---------------------------------------------------------------------------------------------------------------

test('C: a row is created with its page body in one call, all or nothing, idempotent; PUT writes a body on an existing row', async () => {
  const owner = await registerActor('c');
  const member = await registerActor('c-member');
  await invite(owner, member, 'editor');
  const tok = await mint(owner, ALL_WRITE);
  const db = (await v1('POST', '/v1/databases', tok, { name: 'Leads' })).body.database;

  const body = doc(head('Summary'), para('hello from one call'));
  const one = await v1('POST', `/v1/databases/${db.id}/rows`, tok, { title: 'Lead 1', document: body }, { 'Idempotency-Key': 'row-body-1' });
  assert.equal(one.status, 201, JSON.stringify(one.body));
  const rowId = one.body.row.id as string;
  assert.deepEqual(texts((await readDoc(tok, rowId)).doc), ['Summary', 'hello from one call']);

  // replay: same row, body not written twice
  const replay = await v1('POST', `/v1/databases/${db.id}/rows`, tok, { title: 'Lead 1', document: body }, { 'Idempotency-Key': 'row-body-1' });
  assert.equal(replay.body.row.id, rowId);
  const blocksAfter = await v1('GET', `/v1/pages/${rowId}/blocks`, tok);
  assert.equal((blocksAfter.body.items as Json[]).filter((b) => b.type === 'doc').length, 1);
  // same key, different body: refused
  const changed = await v1('POST', `/v1/databases/${db.id}/rows`, tok, { title: 'Lead 1', document: doc(para('different')) }, { 'Idempotency-Key': 'row-body-1' });
  assert.equal(changed.status, 409);

  // the body goes through the sanitiser: script nodes and image src are dropped
  const dirty = doc(para('safe'), { type: 'script', content: [{ type: 'text', text: 'alert(1)' }] }, { type: 'image', attrs: { src: 'javascript:alert(1)' } });
  const sanitised = await v1('POST', `/v1/databases/${db.id}/rows`, tok, { title: 'Dirty', document: dirty });
  assert.equal(sanitised.status, 201);
  assert.deepEqual(((await readDoc(tok, sanitised.body.row.id)).doc.content ?? []).map((n) => n.type), ['paragraph']);

  // a document as a JSON string is accepted like on PUT
  const asString = await v1('POST', `/v1/databases/${db.id}/rows`, tok, { title: 'String body', document: JSON.stringify(doc(para('as string'))) });
  assert.equal(asString.status, 201);

  // invalid document: 400 and the row is NOT left behind
  const before = await superC.query(`SELECT count(*)::int AS n FROM pages WHERE database_id = $1`, [db.id]);
  const invalid = await v1('POST', `/v1/databases/${db.id}/rows`, tok, { title: 'Broken', document: '{not json' });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.error.code, 'invalid_document');
  const after = await superC.query(`SELECT count(*)::int AS n FROM pages WHERE database_id = $1`, [db.id]);
  assert.equal(after.rows[0].n, before.rows[0].n, 'no half-created row');
  const wrongShape = await v1('POST', `/v1/databases/${db.id}/rows`, tok, { title: 'Broken', document: 5 });
  assert.equal(wrongShape.status, 400);

  // mention of another member in the body: notification path runs after commit
  const mention = doc({ type: 'paragraph', content: [{ type: 'mention', attrs: { kind: 'user', id: member.userId, label: 'M' } }] });
  const mentioned = await v1('POST', `/v1/databases/${db.id}/rows`, tok, { title: 'Mention', document: mention });
  assert.equal(mentioned.status, 201);
  const notif = await superC.query(`SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND kind = 'doc_mention'`, [member.userId]);
  assert.equal(notif.rows[0].n, 1);

  // body on an EXISTING row page: PUT content works and replaces
  const existing = await v1('POST', `/v1/databases/${db.id}/rows`, tok, { title: 'Bare' });
  const put = await putBody(tok, existing.body.row.id, doc(para('written later')));
  assert.equal(put.status, 200, JSON.stringify(put.body));
  assert.deepEqual(texts((await readDoc(tok, existing.body.row.id)).doc), ['written later']);
  // and when the database is locked the rows (and their bodies) stay writable
  await app.inject({ method: 'PATCH', url: `/pages/${db.pageId}`, headers: auth(owner.jwt), payload: { locked: true } });
  const lockedRow = await v1('POST', `/v1/databases/${db.id}/rows`, tok, { title: 'In locked db', document: doc(para('still ok')) });
  assert.equal(lockedRow.status, 201, JSON.stringify(lockedRow.body));
});

test('C: row-create body respects scopes, tenancy, read-only keys and connection levels', async () => {
  const owner = await registerActor('c-sec');
  const other = await registerActor('c-sec-other');
  const tok = await mint(owner, ALL_WRITE);
  const db = (await v1('POST', '/v1/databases', tok, { name: 'Leads' })).body.database;
  const otok = await mint(other, ALL_WRITE);
  const readTok = await mint(owner, ['databases:read', 'blocks:read']);
  const payload = { title: 'x', document: doc(para('x')) };
  assert.equal((await v1('POST', `/v1/databases/${db.id}/rows`, readTok, payload)).status, 403);
  assert.equal((await v1('POST', `/v1/databases/${db.id}/rows`, otok, payload)).status, 404);
  const dbOnly = await mint(owner, ['databases:write', 'databases:read']);
  assert.equal((await v1('POST', `/v1/databases/${db.id}/rows`, dbOnly, payload)).status, 201, 'a databases key writes the body with the row');
  // an unknown top-level key is still refused (strict)
  assert.equal((await v1('POST', `/v1/databases/${db.id}/rows`, tok, { title: 'x', bogus: 1 })).status, 400);
});

test('D: a child page under a row page, listed once, created once (Idempotency-Key)', async () => {
  const owner = await registerActor('d');
  const other = await registerActor('d-other');
  const tok = await mint(owner, ALL_WRITE);
  const otok = await mint(other, ALL_WRITE);
  const db = (await v1('POST', '/v1/databases', tok, { name: 'Calls' })).body.database;
  const row = (await v1('POST', `/v1/databases/${db.id}/rows`, tok, { title: 'Call 1' })).body.row;

  const child = await v1('POST', '/v1/pages', tok, { title: 'Transcript', parentId: row.id }, { 'Idempotency-Key': 'tr-1' });
  assert.equal(child.status, 201, JSON.stringify(child.body));
  assert.equal(child.body.page.parentId, row.id);
  const again = await v1('POST', '/v1/pages', tok, { title: 'Transcript', parentId: row.id }, { 'Idempotency-Key': 'tr-1' });
  assert.equal(again.status, 201);
  assert.equal(again.body.page.id, child.body.page.id, 'same key returns the page already created');
  const clash = await v1('POST', '/v1/pages', tok, { title: 'Another', parentId: row.id }, { 'Idempotency-Key': 'tr-1' });
  assert.equal(clash.status, 409);
  assert.equal((await v1('POST', '/v1/pages', tok, { title: 'x' }, { 'Idempotency-Key': '' })).status, 400);
  // without a key, behaviour is unchanged: each call creates a page
  const k1 = await v1('POST', '/v1/pages', tok, { title: 'Plain', parentId: row.id });
  const k2 = await v1('POST', '/v1/pages', tok, { title: 'Plain', parentId: row.id });
  assert.notEqual(k1.body.page.id, k2.body.page.id);

  const listed = await v1('GET', `/v1/pages?parentId=${row.id}`, tok);
  assert.equal(listed.status, 200);
  const titles = (listed.body.items as Json[]).map((p) => p.title).sort();
  assert.deepEqual(titles, ['Plain', 'Plain', 'Transcript']);
  // the row does not show up as a child of the workspace root
  const root = await v1('GET', '/v1/pages?limit=100', tok);
  assert.ok(!(root.body.items as Json[]).some((p) => p.id === row.id));
  // the child page also holds a body
  assert.equal((await putBody(tok, child.body.page.id, doc(para('transcript text')))).status, 200);

  // tenancy and scopes
  assert.equal((await v1('POST', '/v1/pages', otok, { title: 'x', parentId: row.id })).status, 404);
  assert.equal((await v1('GET', `/v1/pages?parentId=${row.id}`, otok)).body.items.length, 0, 'another workspace sees no children');
  const readTok = await mint(owner, ['pages:read']);
  assert.equal((await v1('POST', '/v1/pages', readTok, { title: 'x', parentId: row.id })).status, 403);
  // the same key from another workspace's token is a separate key space
  const foreign = await v1('POST', '/v1/pages', otok, { title: 'Transcript' }, { 'Idempotency-Key': 'tr-1' });
  assert.equal(foreign.status, 201);
  assert.notEqual(foreign.body.page.id, child.body.page.id);
});

// ---------------------------------------------------------------------------------------------------------------
// F: webhook payload
// ---------------------------------------------------------------------------------------------------------------

test('F: a row.updated webhook carries identifiers only: no changed property, no new value, no old value', async () => {
  const owner = await registerActor('f');
  const tok = await mint(owner, ALL_WRITE);
  const db = (await v1('POST', '/v1/databases', tok, { name: 'Mentees' })).body.database;
  await v1('POST', `/v1/databases/${db.id}/properties`, tok, { name: 'Status', type: 'text' });

  const prevHttp = process.env.WEBHOOK_ALLOW_HTTP;
  const prevLoop = process.env.WEBHOOK_ALLOW_LOOPBACK_FOR_TEST;
  process.env.WEBHOOK_ALLOW_HTTP = '1';
  process.env.WEBHOOK_ALLOW_LOOPBACK_FOR_TEST = '1';
  let hookId: string;
  const sink = http.createServer((_req, res) => res.end('{}'));
  await new Promise<void>((resolve) => sink.listen(0, '127.0.0.1', () => resolve()));
  const sinkPort = (sink.address() as { port: number }).port;
  try {
    const wh = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/webhooks`,
      headers: auth(owner.jwt),
      payload: { url: `http://127.0.0.1:${sinkPort}/hook`, events: ['row.created', 'row.updated', 'row.deleted'] },
    });
    assert.equal(wh.statusCode, 201, wh.body);
    hookId = parse(wh.body).id;
  } finally {
    await new Promise<void>((resolve) => sink.close(() => resolve()));
    if (prevHttp === undefined) delete process.env.WEBHOOK_ALLOW_HTTP;
    else process.env.WEBHOOK_ALLOW_HTTP = prevHttp;
    if (prevLoop === undefined) delete process.env.WEBHOOK_ALLOW_LOOPBACK_FOR_TEST;
    else process.env.WEBHOOK_ALLOW_LOOPBACK_FOR_TEST = prevLoop;
  }

  const row = (await v1('POST', `/v1/databases/${db.id}/rows`, tok, { title: 'Mentee', values: { Status: 'Active' } })).body.row;
  await v1('PATCH', `/v1/rows/${row.id}`, tok, { values: { Status: 'Paused-secret-value' } });

  const deliveries = await superC.query(`SELECT payload FROM webhook_deliveries WHERE webhook_id = $1`, [hookId]);
  const payloads = deliveries.rows.map((r: { payload: Json }) => r.payload);
  const updated = payloads.find((p) => p.event === 'row.updated');
  assert.ok(updated, 'row.updated is delivered for a token write');
  assert.deepEqual(Object.keys(updated).sort(), ['actorId', 'auditId', 'databaseId', 'event', 'targetId', 'targetType', 'timestamp', 'workspaceId']);
  assert.equal(updated.databaseId, db.id, 'the row event names its database (2026-12-18)');
  assert.equal(updated.targetType, 'row');
  assert.equal(updated.targetId, row.id);
  const raw = JSON.stringify(payloads);
  assert.ok(!raw.includes('Paused-secret-value') && !raw.includes('Active'), 'no property values in any payload');
  assert.ok(!raw.includes('Status'), 'not even the changed property name');
  assert.ok(payloads.some((p) => p.event === 'row.created'));
});

// ---------------------------------------------------------------------------------------------------------------
// G: two writers on one row
// ---------------------------------------------------------------------------------------------------------------

test('G: PATCH is last-write-wins by default; expectedUpdatedAt makes it a 409 on a stale write (opt-in, race-safe)', async () => {
  const owner = await registerActor('g');
  const other = await registerActor('g-other');
  const tok = await mint(owner, ALL_WRITE);
  const otok = await mint(other, ALL_WRITE);
  const db = (await v1('POST', '/v1/databases', tok, { name: 'Resumes' })).body.database;
  await v1('POST', `/v1/databases/${db.id}/properties`, tok, { name: 'Notes', type: 'text' });
  await v1('POST', `/v1/databases/${db.id}/properties`, tok, { name: 'Count', type: 'number' });
  const row = (await v1('POST', `/v1/databases/${db.id}/rows`, tok, { title: 'R', values: { Notes: 'start' } })).body.row;

  // Current behaviour, unchanged for callers that send no expectedUpdatedAt: the later writer silently overwrites.
  await v1('PATCH', `/v1/rows/${row.id}`, tok, { values: { Notes: 'writer A' } });
  const lww = await v1('PATCH', `/v1/rows/${row.id}`, tok, { values: { Notes: 'writer B' } });
  assert.equal(lww.status, 200);
  assert.equal(lww.body.row.properties.Notes, 'writer B', 'last write wins, no warning');

  const read = (await v1('GET', `/v1/rows/${row.id}`, tok)).body.row;
  const stamp = read.updatedAt as string;
  const fresh = await v1('PATCH', `/v1/rows/${row.id}`, tok, { values: { Notes: 'with check' }, expectedUpdatedAt: stamp });
  assert.equal(fresh.status, 200, JSON.stringify(fresh.body));
  assert.equal(fresh.body.row.properties.Notes, 'with check');
  assert.notEqual(fresh.body.row.updatedAt, stamp);

  const stale = await v1('PATCH', `/v1/rows/${row.id}`, tok, { values: { Notes: 'stale' }, expectedUpdatedAt: stamp });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.code, 'conflict');
  assert.equal(stale.body.error.currentUpdatedAt, fresh.body.row.updatedAt);
  assert.equal((await v1('GET', `/v1/rows/${row.id}`, tok)).body.row.properties.Notes, 'with check', 'a refused write changes nothing');
  assert.equal((await v1('PATCH', `/v1/rows/${row.id}`, tok, { expectedUpdatedAt: 'yesterday' })).status, 400);

  // Two writers holding the same stamp at the same moment: exactly one wins.
  const base = (await v1('GET', `/v1/rows/${row.id}`, tok)).body.row.updatedAt as string;
  const results = await Promise.all(
    [1, 2, 3].map((n) => v1('PATCH', `/v1/rows/${row.id}`, tok, { values: { Count: n }, expectedUpdatedAt: base })),
  );
  const statuses = results.map((r) => r.status).sort();
  assert.deepEqual(statuses, [200, 409, 409]);

  // tenancy: the check does not leak another workspace's row
  assert.equal((await v1('PATCH', `/v1/rows/${row.id}`, otok, { values: {}, expectedUpdatedAt: base })).status, 404);
});

// ---------------------------------------------------------------------------------------------------------------
// J: one round trip per property type
// ---------------------------------------------------------------------------------------------------------------

test('J: the value written equals the value read for every writable property type', async () => {
  const owner = await registerActor('j');
  const tok = await mint(owner, ALL_WRITE);
  const db = (await v1('POST', '/v1/databases', tok, { name: 'Types' })).body.database;
  const target = (await v1('POST', '/v1/databases', tok, { name: 'Target' })).body.database;
  const targetRow = (await v1('POST', `/v1/databases/${target.id}/rows`, tok, { title: 'T1' })).body.row;

  const opt = (name: string, extra: Json = {}) => ({ id: crypto.randomUUID(), name, color: 'blue', ...extra });
  const selA = opt('A');
  const selB = opt('B');
  const msA = opt('X');
  const msB = opt('Y');
  const stA = opt('Todo', { group: 'not_started' });
  const stB = opt('Done', { group: 'done' });
  const defs: Array<[string, string, Json | undefined]> = [
    ['text', 'text', undefined],
    ['select', 'select', { options: [selA, selB] }],
    ['multi', 'multi_select', { options: [msA, msB] }],
    ['status', 'status', { options: [stA, stB] }],
    ['date', 'date', { includeTime: false }],
    ['datetime', 'date', { includeTime: true }],
    ['number', 'number', undefined],
    ['checkbox', 'checkbox', undefined],
    ['url', 'url', undefined],
    ['email', 'email', undefined],
    ['phone', 'phone', undefined],
    ['relation', 'relation', { targetDatabaseId: target.id, limit: 'many' }],
    ['person', 'person', undefined],
  ];
  for (const [name, type, config] of defs) {
    const r = await v1('POST', `/v1/databases/${db.id}/properties`, tok, { name, type, ...(config ? { config } : {}) });
    assert.equal(r.status, 201, `${name}: ${JSON.stringify(r.body)}`);
  }

  const written: Json = {
    text: 'plain text',
    select: selB.id,
    multi: [msA.id, msB.id],
    status: stB.id,
    date: { start: '2026-12-17', end: '2026-12-19' },
    datetime: { start: '2026-12-17T09:30:00-05:00' },
    number: 12.5,
    checkbox: true,
    url: 'https://example.com/a?b=c',
    email: 'someone@example.com',
    phone: '+1 (555) 010-0199',
    relation: [targetRow.id],
    person: [owner.userId],
  };
  const created = await v1('POST', `/v1/databases/${db.id}/rows`, tok, { title: 'All types', values: written });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const got = (await v1('GET', `/v1/rows/${created.body.row.id}`, tok)).body.row;
  for (const [name, value] of Object.entries(written)) {
    assert.deepEqual(got.properties[name], value, `create then read: ${name}`);
    assert.deepEqual(created.body.row.properties[name], value, `create response: ${name}`);
  }
  assert.equal(got.title, 'All types');

  // update path, with the different/empty values
  const second: Json = {
    select: selA.id,
    multi: [msB.id],
    status: stA.id,
    date: { start: '2027-01-02' },
    datetime: { start: '2027-01-02T00:00:00Z', end: '2027-01-02T01:00:00Z' },
    number: 0,
    checkbox: false,
    url: 'https://example.org',
    text: '',
  };
  const patched = await v1('PATCH', `/v1/rows/${created.body.row.id}`, tok, { values: second });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  const got2 = (await v1('GET', `/v1/rows/${created.body.row.id}`, tok)).body.row;
  for (const [name, value] of Object.entries(second)) {
    assert.deepEqual(got2.properties[name], value, `patch then read: ${name}`);
  }
  // clearing with null reads back as the type's empty value
  const cleared = await v1('PATCH', `/v1/rows/${created.body.row.id}`, tok, {
    values: { select: null, multi: null, status: null, date: null, number: null, url: null, email: null, relation: null, person: null },
  });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  const got3 = (await v1('GET', `/v1/rows/${created.body.row.id}`, tok)).body.row;
  assert.equal(got3.properties.select, null);
  assert.deepEqual(got3.properties.multi, []);
  assert.equal(got3.properties.date, null);
  assert.equal(got3.properties.number, null);
  assert.deepEqual(got3.properties.relation, []);
  assert.deepEqual(got3.properties.person, []);

  // a row can be found again by what was written (query filter round trip)
  const found = await v1('POST', `/v1/databases/${db.id}/query`, tok, { filter: { property: 'text', op: 'eq', value: '' } });
  assert.equal(found.status, 200);
  // wrong encodings are refused, never stored
  assert.equal((await v1('PATCH', `/v1/rows/${created.body.row.id}`, tok, { values: { select: 'Done' } })).status, 400, 'select takes an option id, not a name');
  assert.equal((await v1('PATCH', `/v1/rows/${created.body.row.id}`, tok, { values: { date: '2026-12-17' } })).status, 400, 'date takes { start, end? }');
});

// ---------------------------------------------------------------------------------------------------------------
// B: partial page-body edits
// ---------------------------------------------------------------------------------------------------------------

async function bodyFixture(label: string) {
  const owner = await registerActor(label);
  const tok = await mint(owner, ALL_WRITE);
  const db = (await v1('POST', '/v1/databases', tok, { name: 'Intel' })).body.database;
  const row = (await v1('POST', `/v1/databases/${db.id}/rows`, tok, { title: 'Lead' })).body.row;
  const child = (await v1('POST', '/v1/pages', tok, { title: 'Transcript', parentId: row.id })).body.page;
  const start = doc(para('intro'), head('Notes', 2), para('n1'), para('n2'), head('Calls', 2), para('c1'), head('Detail', 3), para('d1'), head('Other', 1), para('o1'));
  assert.equal((await putBody(tok, row.id, start)).status, 200);
  return { owner, tok, db, row, child };
}

test('B: replace the content under a heading; headings, other blocks and child pages are untouched', async () => {
  const { tok, row, child } = await bodyFixture('b1');
  const v0 = (await readDoc(tok, row.id)).version;

  const r = await v1('PATCH', `/v1/pages/${row.id}/content`, tok, {
    op: 'replace_section',
    heading: { text: 'Notes' },
    content: [para('fresh 1'), para('fresh 2'), para('fresh 3')],
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const { doc: d, version } = await readDoc(tok, row.id);
  assert.equal(version, v0 + 1);
  assert.deepEqual(texts(d), ['intro', 'Notes', 'fresh 1', 'fresh 2', 'fresh 3', 'Calls', 'c1', 'Detail', 'd1', 'Other', 'o1']);
  const childAfter = await v1('GET', `/v1/pages/${child.id}`, tok);
  assert.equal(childAfter.status, 200, 'the child page row survives');
  const kids = await v1('GET', `/v1/pages?parentId=${row.id}`, tok);
  assert.deepEqual((kids.body.items as Json[]).map((p) => p.id), [child.id]);

  // a section includes its deeper sub-headings: Calls (h2) runs to Other (h1)
  const calls = await v1('PATCH', `/v1/pages/${row.id}/content`, tok, { op: 'replace_section', heading: { text: 'Calls', level: 2 }, content: [para('only')] });
  assert.equal(calls.status, 200);
  assert.deepEqual(texts((await readDoc(tok, row.id)).doc), ['intro', 'Notes', 'fresh 1', 'fresh 2', 'fresh 3', 'Calls', 'only', 'Other', 'o1']);

  // explicit end heading; a section is cleared down to one empty paragraph (empty content is refused)
  const until = await v1('PATCH', `/v1/pages/${row.id}/content`, tok, { op: 'replace_section', heading: { text: 'Notes' }, until: { text: 'Other' }, content: [{ type: 'paragraph' }] });
  assert.equal(until.status, 200);
  assert.deepEqual(texts((await readDoc(tok, row.id)).doc), ['intro', 'Notes', '', 'Other', 'o1']);
  // last section runs to the end of the page
  const last = await v1('PATCH', `/v1/pages/${row.id}/content`, tok, { op: 'replace_section', heading: { text: 'Other' }, content: [para('tail')] });
  assert.equal(last.status, 200);
  assert.deepEqual(texts((await readDoc(tok, row.id)).doc), ['intro', 'Notes', '', 'Other', 'tail']);

  // errors
  const missing = await v1('PATCH', `/v1/pages/${row.id}/content`, tok, { op: 'replace_section', heading: { text: 'Nope' }, content: [para('x')] });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, 'heading_not_found');
  await v1('PATCH', `/v1/pages/${row.id}/content`, tok, { op: 'insert_after', afterHeading: { text: 'Notes' }, content: [head('Notes', 2)] });
  const ambiguous = await v1('PATCH', `/v1/pages/${row.id}/content`, tok, { op: 'replace_section', heading: { text: 'Notes' }, content: [para('x')] });
  assert.equal(ambiguous.status, 400);
  assert.equal(ambiguous.body.error.code, 'ambiguous_heading');
  const pick = await v1('PATCH', `/v1/pages/${row.id}/content`, tok, { op: 'replace_section', heading: { text: 'Notes', occurrence: 1 }, content: [para('second')] });
  assert.equal(pick.status, 200);
  assert.deepEqual(texts((await readDoc(tok, row.id)).doc), ['intro', 'Notes', 'Notes', 'second', 'Other', 'tail']);
  assert.equal((await v1('PATCH', `/v1/pages/${row.id}/content`, tok, { op: 'replace_section', heading: { text: 'Notes', occurrence: 9 }, content: [para('x')] })).status, 404);
  assert.equal((await v1('PATCH', `/v1/pages/${row.id}/content`, tok, { op: 'bogus', content: [para('x')] })).status, 400);
  assert.equal((await v1('PATCH', `/v1/pages/${row.id}/content`, tok, { op: 'replace_section', heading: { text: 'Notes' }, content: [{ nope: 1 }] })).status, 400);
});

test('B: insert after a block (index or heading, or at the end); version check; sanitising; empty and unreadable pages', async () => {
  const { tok, row } = await bodyFixture('b2');
  const ins = (extra: Json) => v1('PATCH', `/v1/pages/${row.id}/content`, tok, { op: 'insert_after', content: [para('NEW')], ...extra });

  assert.equal((await ins({})).status, 200);
  assert.equal(texts((await readDoc(tok, row.id)).doc).at(-1), 'NEW', 'no anchor appends at the end');
  assert.equal((await ins({ afterIndex: 0 })).status, 200);
  assert.deepEqual(texts((await readDoc(tok, row.id)).doc).slice(0, 3), ['intro', 'NEW', 'Notes']);
  assert.equal((await ins({ afterIndex: -1 })).status, 200);
  assert.equal(texts((await readDoc(tok, row.id)).doc)[0], 'NEW');
  assert.equal((await ins({ afterHeading: { text: 'Calls' } })).status, 200);
  const t = texts((await readDoc(tok, row.id)).doc);
  assert.equal(t[t.indexOf('Calls') + 1], 'NEW');
  assert.equal((await ins({ afterIndex: 999 })).status, 400);
  assert.equal((await ins({ afterHeading: { text: 'Calls' }, afterIndex: 1 })).status, 400);
  assert.equal((await ins({ afterHeading: { text: 'Nope' } })).status, 404);

  // version check, opt-in
  const { version } = await readDoc(tok, row.id);
  const stale = await ins({ baseVersion: version - 1 });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.currentVersion, version);
  assert.equal((await readDoc(tok, row.id)).version, version, 'a refused edit changes nothing');
  assert.equal((await ins({ baseVersion: version })).status, 200);
  const staleReplace = await v1('PATCH', `/v1/pages/${row.id}/content`, tok, { op: 'replace_section', heading: { text: 'Notes' }, content: [para('x')], baseVersion: 1 });
  assert.equal(staleReplace.status, 409);

  // two edits racing on the same baseVersion: exactly one lands
  const cur = (await readDoc(tok, row.id)).version;
  const race = await Promise.all([1, 2].map((n) => v1('PATCH', `/v1/pages/${row.id}/content`, tok, { op: 'insert_after', content: [para(`race ${n}`)], baseVersion: cur })));
  assert.deepEqual(race.map((r) => r.status).sort(), [200, 409]);

  // sanitised exactly like the other write paths: unknown node dropped, image src stripped
  const dirty = await v1('PATCH', `/v1/pages/${row.id}/content`, tok, {
    op: 'insert_after',
    afterIndex: 0,
    content: [{ type: 'iframe', attrs: { src: 'https://evil.example' } }, { type: 'image', attrs: { src: 'data:text/html,x' } }, para('kept')],
  });
  assert.equal(dirty.status, 200);
  const stored = JSON.stringify((await readDoc(tok, row.id)).doc);
  assert.ok(!stored.includes('iframe') && !stored.includes('evil.example') && !stored.includes('data:text'));
  assert.ok(stored.includes('kept'));

  // a page with no document yet: insert creates it, version 0 matches baseVersion 0
  const empty = (await v1('POST', '/v1/pages', tok, { title: 'Empty' })).body.page;
  const first = await v1('PATCH', `/v1/pages/${empty.id}/content`, tok, { op: 'insert_after', content: [para('first')], baseVersion: 0 });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const empty2 = (await v1('POST', '/v1/pages', tok, { title: 'Empty 2' })).body.page;
  const conflictNoDoc = await v1('PATCH', `/v1/pages/${empty2.id}/content`, tok, { op: 'insert_after', content: [para('x')], baseVersion: 3 });
  assert.equal(conflictNoDoc.status, 409);
  assert.equal(conflictNoDoc.body.error.currentVersion, 0);
  // PUT answers the same, on every run (before, only a race between two writers came here)
  const putNoDoc = await v1('PUT', `/v1/pages/${empty2.id}/content`, tok, { document: { type: 'doc', content: [para('x')] }, baseVersion: 3 });
  assert.equal(putNoDoc.status, 409, JSON.stringify(putNoDoc.body));
  assert.deepEqual([putNoDoc.body.error.currentVersion, putNoDoc.body.error.updatedAt], [0, null]);
  // what is not a page change, a document or a list size is refused, and nothing is stored
  assert.equal((await v1('PATCH', `/v1/pages/${empty2.id}`, tok, { title: 5 })).status, 400);
  assert.equal((await v1('PUT', `/v1/pages/${empty2.id}/content`, tok, { document: 5 })).status, 400);
  assert.equal((await v1('GET', `/v1/pages/${empty2.id}/blocks?limit=none`, tok)).status, 400);
  assert.deepEqual((await v1('GET', `/v1/pages/${empty2.id}/blocks`, tok)).body.items, []);
  const noDocReplace = await v1('PATCH', `/v1/pages/${empty2.id}/content`, tok, { op: 'replace_section', heading: { text: 'H' }, content: [para('x')] });
  assert.equal(noDocReplace.status, 404);

  // stored document that cannot be read as a doc: the edit is refused (400) and the stored text is left exactly as it was
  const blk = await superC.query(`SELECT id FROM blocks WHERE page_id = $1 AND type = 'doc'`, [empty.id]);
  for (const bad of ['{not json', '[]', 'null', '"text"', '{"type":"paragraph"}']) {
    await superC.query(`UPDATE blocks SET content = $1 WHERE id = $2`, [bad, blk.rows[0].id]);
    for (const op of [
      { op: 'insert_after', content: [para('after bad')] },
      { op: 'replace_section', heading: { text: 'H' }, content: [para('x')] },
    ]) {
      const r = await v1('PATCH', `/v1/pages/${empty.id}/content`, tok, op);
      assert.equal(r.status, 400, `stored content ${JSON.stringify(bad)}: ${JSON.stringify(r.body)}`);
      assert.equal(r.body.error.code, 'invalid_document');
      const left = await superC.query(`SELECT content FROM blocks WHERE id = $1`, [blk.rows[0].id]);
      assert.equal(left.rows[0].content, bad, 'a refused edit leaves the stored content untouched');
    }
  }
  // an empty or missing stored document is a genuinely empty page, not a corrupt one
  await superC.query(`UPDATE blocks SET content = '' WHERE id = $1`, [blk.rows[0].id]);
  assert.equal((await v1('PATCH', `/v1/pages/${empty.id}/content`, tok, { op: 'insert_after', content: [para('after empty')] })).status, 200);
  assert.deepEqual(texts((await readDoc(tok, empty.id)).doc), ['after empty']);
  await superC.query(`UPDATE blocks SET content = NULL WHERE id = $1`, [blk.rows[0].id]);
  assert.equal((await v1('PATCH', `/v1/pages/${empty.id}/content`, tok, { op: 'insert_after', content: [para('null content')] })).status, 200);

});

test('B: scopes, tenancy, roles, locked pages and connections on partial body edits', async () => {
  const { owner, tok, row } = await bodyFixture('b4');
  const other = await registerActor('b4-other');
  const otok = await mint(other, ALL_WRITE);
  const admin = await registerActor('b4-admin');
  await invite(owner, admin, 'admin');
  const patch = (token: string, id = row.id) =>
    v1('PATCH', `/v1/pages/${id}/content`, token, { op: 'insert_after', content: [para('w')] });

  // read keys never write; blocks:write is the scope
  const readTok = await mint(owner, ['pages:read', 'blocks:read', 'databases:read']);
  assert.equal((await patch(readTok)).status, 403);
  const pagesWrite = await mint(owner, ['pages:write', 'databases:write']);
  assert.equal((await patch(pagesWrite)).status, 403, 'pages:write is not blocks:write');
  const blocksOnly = await mint(owner, ['blocks:write']);
  assert.equal((await patch(blocksOnly)).status, 200, 'a write-only blocks key edits without read scopes');
  // wrong workspace and unknown ids
  assert.equal((await patch(otok)).status, 404);
  assert.equal((await patch(tok, crypto.randomUUID())).status, 404);
  // another user's private page is invisible to an admin token
  const priv = await webPage(owner, 'Private', { visibility: 'private' });
  const adminTok = await mint(admin, ALL_WRITE, owner.workspaceId);
  assert.equal((await patch(adminTok, priv.id)).status, 404);
  // locked page: owner/admin tokens may still write (tokens belong to owners and admins only)
  const lockRes = await app.inject({ method: 'PATCH', url: `/pages/${row.id}`, headers: auth(owner.jwt), payload: { locked: true } });
  assert.equal(lockRes.statusCode, 200, lockRes.body);
  assert.equal((await patch(adminTok)).status, 200);
  // an editor (not a token holder) is refused on the locked page by the same service
  const editor = await registerActor('b4-editor');
  await invite(owner, editor, 'editor');
  const { editPageDoc } = await import('../src/blocks/service.ts');
  await assert.rejects(editPageDoc(editor.userId, row.id, (d) => d, {}), /Forbidden|forbidden/i);
  // a demoted token owner stops working
  await app.inject({ method: 'PATCH', url: `/workspaces/${owner.workspaceId}/members/${admin.userId}`, headers: auth(owner.jwt), payload: { role: 'viewer' } });
  assert.equal((await patch(adminTok)).status, 401);

  // connections: level and scope are enforced by the connection guard
  const mk = async (scope: 'workspace' | 'pages', level: 'edit' | 'read' | 'suggest', pageIds?: string[]) => {
    const r = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/connections`,
      headers: auth(owner.jwt),
      payload: { kind: 'custom', name: `b-${scope}-${level}`, level, scope, ...(pageIds ? { pageIds } : {}) },
    });
    assert.equal(r.statusCode, 201, r.body);
    return parse(r.body).token as string;
  };
  const inside = await webPage(owner, 'Inside');
  const outside = await webPage(owner, 'Outside');
  const scoped = await mk('pages', 'edit', [inside.id]);
  assert.equal((await patch(scoped, inside.id)).status, 200);
  assert.equal((await patch(scoped, outside.id)).status, 403);
  assert.equal((await patch(await mk('workspace', 'read'))).status, 403);
  assert.equal((await patch(await mk('workspace', 'suggest'))).status, 403);
  const audited = await superC.query(
    `SELECT count(*)::int AS n FROM audit_log WHERE workspace_id = $1 AND actor_kind = 'connection' AND action = 'page.content_update'`,
    [owner.workspaceId],
  );
  assert.ok(audited.rows[0].n >= 1, 'a connection PATCH on page content is audited as the connection');
});

// ---------------------------------------------------------------------------------------------------------------
// token scoped to workspace A used on workspace B's ids, and empty bodies
// ---------------------------------------------------------------------------------------------------------------

test('a member of two workspaces cannot reach the other workspace through a token; empty bodies are handled', async () => {
  const a = await registerActor('two-a');
  const b = await registerActor('two-b');
  await invite(a, b, 'admin'); // b is now an admin in a's workspace too, but holds a token for its own workspace only
  const ta = await mint(a, ALL_WRITE);
  const tb = await mint(b, ALL_WRITE); // workspace b
  const dbA = (await v1('POST', '/v1/databases', ta, { name: 'A db' })).body.database;
  const propA = (await v1('POST', `/v1/databases/${dbA.id}/properties`, ta, { name: 'P', type: 'text' })).body.property;
  const pageA = (await v1('POST', '/v1/pages', ta, { title: 'A page' })).body.page;
  assert.equal((await v1('PATCH', `/v1/pages/${pageA.id}/content`, tb, { op: 'insert_after', content: [para('x')] })).status, 404);
  assert.equal((await v1('PATCH', `/v1/databases/${dbA.id}/properties/${propA.id}`, tb, { name: 'x' })).status, 404);
  assert.equal((await v1('POST', `/v1/databases/${dbA.id}/rows`, tb, { title: 'x' })).status, 404);

  // no body at all
  const noBodyDb = await app.inject({ method: 'POST', url: '/v1/databases', headers: auth(ta) });
  assert.equal(noBodyDb.statusCode, 400);
  const noBodyRename = await app.inject({ method: 'PATCH', url: `/v1/databases/${dbA.id}/properties/${propA.id}`, headers: auth(ta) });
  assert.equal(noBodyRename.statusCode, 400);
  const noBodyRow = await app.inject({ method: 'POST', url: `/v1/databases/${dbA.id}/rows`, headers: auth(ta) });
  assert.equal(noBodyRow.statusCode, 201);
  const rowId = parse(noBodyRow.body).row.id as string;
  const noBodyPatch = await app.inject({ method: 'PATCH', url: `/v1/rows/${rowId}`, headers: auth(ta) });
  assert.equal(noBodyPatch.statusCode, 200);
  const noTitlePage = await v1('POST', '/v1/pages', ta, {}, { 'Idempotency-Key': 'untitled-1' });
  assert.equal(noTitlePage.status, 201);
  assert.equal(noTitlePage.body.page.title, '');
});

// ---------------------------------------------------------------------------------------------------------------
// unit: doc-edit
// ---------------------------------------------------------------------------------------------------------------

test('doc-edit: pure helpers', () => {
  const d = doc(head('A', 1), para('a'), { type: 'heading', content: [{ type: 'text', text: 'NoLevel' }] }, para('x'), { type: 'bulletList', content: [{ type: 'listItem', content: [para('deep')] }] });
  assert.equal(findHeading(d.content!, { text: ' A ' }), 0, 'text is trimmed');
  assert.equal(findHeading(d.content!, { text: 'NoLevel', level: 1 }), 2, 'a heading without a level counts as level 1');
  assert.throws(() => findHeading(d.content!, { text: 'NoLevel', level: 3 }), (e: unknown) => e instanceof DocEditError && e.code === 'heading_not_found');
  assert.throws(() => findHeading(d.content!, { text: 'A', occurrence: 1 }), DocEditError);
  // a heading with no children has empty text and never matches a non-empty reference
  const hollow = doc({ type: 'heading', attrs: { level: 2 } }, para('p'));
  assert.throws(() => findHeading(hollow.content!, { text: 'x' }), DocEditError);
  // a doc with no content array at all
  const bare: DocNode = { type: 'doc' };
  assert.deepEqual(insertAfter(bare, null, [para('z')]).content, [para('z')]);
  assert.throws(() => replaceSection(bare, { text: 'A' }, undefined, []), DocEditError);
  assert.deepEqual(insertAfter(d, { afterIndex: 4 }, [para('end')]).content!.at(-1), para('end'));
  // the end heading must come after the start heading
  assert.throws(() => replaceSection(d, { text: 'NoLevel' }, { text: 'A' }, []), DocEditError);
  // the input document is not mutated
  const before = JSON.stringify(d);
  replaceSection(d, { text: 'A' }, undefined, [para('q')]);
  assert.equal(JSON.stringify(d), before);
});

// ---------------------------------------------------------------------------------------------------------------
// Security review fixes (2026-12-17)
// ---------------------------------------------------------------------------------------------------------------

test('review 1: a write-only key never gets page text back from a write; blocks:read adds it', async () => {
  const { owner, tok, db, row } = await bodyFixture('r1');
  const writeOnly = await mint(owner, ['blocks:write']);
  // an insert must not hand back the whole resulting document
  const probe = await v1('PATCH', `/v1/pages/${row.id}/content`, writeOnly, { op: 'insert_after', content: [para('x')] });
  assert.equal(probe.status, 200, JSON.stringify(probe.body));
  assert.deepEqual(Object.keys(probe.body.block).sort(), ['id', 'pageId', 'updatedAt', 'version']);
  assert.ok(!JSON.stringify(probe.body).includes('intro'));
  const rep = await v1('PATCH', `/v1/pages/${row.id}/content`, writeOnly, { op: 'insert_after', afterIndex: -1, content: [para('x')] });
  assert.equal(rep.status, 200);
  assert.ok(!JSON.stringify(rep.body).includes('intro') && !JSON.stringify(rep.body).includes('Calls'));
  assert.equal(rep.body.block.version, (await readDoc(tok, row.id)).version, 'the metadata carries the new version');
  // A content-dependent anchor needs blocks:read (writeonly-oracles.test.ts), so it never reaches the page.
  const anchored = await v1('PATCH', `/v1/pages/${row.id}/content`, writeOnly, { op: 'replace_section', heading: { text: 'Notes' }, content: [para('x')] });
  assert.equal(anchored.status, 403);
  assert.equal(anchored.body.error.code, 'read_scope_required');

  const readWrite = await mint(owner, ['blocks:write', 'blocks:read']);
  const full = await v1('PATCH', `/v1/pages/${row.id}/content`, readWrite, { op: 'insert_after', content: [para('x')] });
  assert.equal(full.status, 200);
  assert.ok(String(full.body.block.content).includes('intro'), 'with blocks:read the document comes back');

  // the other write routes of this change return only what the caller wrote or created
  const secret = 'TOPSECRETBODY';
  assert.equal((await putBody(tok, row.id, doc(para(secret)))).status, 200);
  const pageOnly = await mint(owner, ['pages:write']);
  const created = await v1('POST', '/v1/pages', pageOnly, { title: 'Fresh', parentId: row.id });
  assert.ok(!JSON.stringify(created.body).includes(secret));
  const dbOnly = await mint(owner, ['databases:write']);
  const rowCreate = await v1('POST', `/v1/databases/${db.id}/rows`, dbOnly, { title: 'R', document: doc(para('mine')) });
  assert.equal(rowCreate.status, 201);
  assert.ok(!JSON.stringify(rowCreate.body).includes('mine'), 'the row body is not echoed');
  const newDb = await v1('POST', '/v1/databases', dbOnly, { name: 'Another' });
  assert.deepEqual(Object.keys(newDb.body.database).sort(), ['id', 'pageId']);
});

test('review 2: a write-only key may not rename a property (403, before anything is read); a reading key gets it all', async () => {
  const owner = await registerActor('r2');
  const tok = await mint(owner, ALL_WRITE);
  const db = (await v1('POST', '/v1/databases', tok, { name: 'Secrets' })).body.database;
  const prop = (await v1('POST', `/v1/databases/${db.id}/properties`, tok, { name: 'Calc', type: 'formula', config: { expression: '1 + 1' } })).body.property;
  const writeOnly = await mint(owner, ['databases:write']);
  const r = await v1('PATCH', `/v1/databases/${db.id}/properties/${prop.id}`, writeOnly, { name: 'Calc 2' });
  assert.equal(r.status, 403, JSON.stringify(r.body));
  assert.deepEqual([r.body.error.code, r.body.error.message], ['read_scope_required', 'Renaming a property needs databases:read.']);
  const readWrite = await mint(owner, ['databases:write', 'databases:read']);
  const full = await v1('PATCH', `/v1/databases/${db.id}/properties/${prop.id}`, readWrite, { name: 'Calc 3' });
  assert.equal(full.body.property.type, 'formula');
  assert.ok(full.body.property.config);
});

function nestedDocString(depth: number): string {
  return '{"type":"doc","content":[' + '{"type":"blockquote","content":['.repeat(depth) + ']}'.repeat(depth) + ']}';
}

test('review 4: a very deep or very wide document is a 400 invalid_document on every token write path, never a 500', async () => {
  const { tok, db, row } = await bodyFixture('r4');
  const deep = nestedDocString(15_000);
  const send = (method: 'PUT' | 'PATCH' | 'POST', url: string, body: string) =>
    app.inject({ method, url, headers: { ...auth(tok), 'content-type': 'application/json' }, payload: body });

  const put = await send('PUT', `/v1/pages/${row.id}/content`, `{"document":${deep}}`);
  assert.equal(put.statusCode, 400, put.body.slice(0, 200));
  assert.equal(parse(put.body).error.code, 'invalid_document');
  const rowCreate = await send('POST', `/v1/databases/${db.id}/rows`, `{"title":"Deep","document":${deep}}`);
  assert.equal(rowCreate.statusCode, 400, rowCreate.body.slice(0, 200));
  assert.equal(parse(rowCreate.body).error.code, 'invalid_document');
  const nodeDeep = '{"type":"blockquote","content":['.repeat(15_000) + ']}'.repeat(15_000);
  for (const op of [
    `{"op":"insert_after","content":[${nodeDeep}]}`,
    `{"op":"replace_section","heading":{"text":"Notes"},"content":[${nodeDeep}]}`,
  ]) {
    const r = await send('PATCH', `/v1/pages/${row.id}/content`, op);
    assert.equal(r.statusCode, 400, r.body.slice(0, 200));
    assert.equal(parse(r.body).error.code, 'invalid_document');
  }
  // attribute nesting counts too
  const attrDeep = `{"type":"paragraph","attrs":{"a":${'{"a":'.repeat(50_000)}1${'}'.repeat(50_000)}}}`;
  const a = await send('PATCH', `/v1/pages/${row.id}/content`, `{"op":"insert_after","content":[${attrDeep}]}`);
  assert.equal(a.statusCode, 400, a.body.slice(0, 200));
  // too many nodes, however shallow
  const wide = `{"document":{"type":"doc","content":[${Array.from({ length: 60_000 }, () => '{"type":"p"}').join(',')}]}}`;
  assert.ok(wide.length < 1_000_000);
  const w = await send('PUT', `/v1/pages/${row.id}/content`, wide);
  assert.equal(w.statusCode, 400, w.body.slice(0, 200));
  // the page is untouched by all of the refusals, and an ordinary nested document still saves
  assert.equal(texts((await readDoc(tok, row.id)).doc)[0], 'intro');
  assert.equal((await putBody(tok, row.id, doc({ type: 'blockquote', content: [para('ok')] }))).status, 200);
});

test('review 5: expectedVersion catches every row-value change, including reverse-relation writes and same-millisecond writes', async () => {
  const owner = await registerActor('r5');
  const tok = await mint(owner, ALL_WRITE);
  const a = (await v1('POST', '/v1/databases', tok, { name: 'Source' })).body.database;
  const b = (await v1('POST', '/v1/databases', tok, { name: 'Target' })).body.database;
  const rel = await v1('POST', `/v1/databases/${a.id}/properties`, tok, { name: 'Links', type: 'relation', config: { targetDatabaseId: b.id, limit: 'many' }, createBack: true });
  assert.equal(rel.status, 201, JSON.stringify(rel.body));
  await v1('POST', `/v1/databases/${b.id}/properties`, tok, { name: 'Note', type: 'text' });
  const srcRow = (await v1('POST', `/v1/databases/${a.id}/rows`, tok, { title: 'S' })).body.row;
  const tgt = (await v1('POST', `/v1/databases/${b.id}/rows`, tok, { title: 'T' })).body.row;
  assert.equal(typeof tgt.version, 'number');

  // our own write's response carries the version a later read shows, so a client can chain conditional writes
  const first = await v1('PATCH', `/v1/rows/${tgt.id}`, tok, { values: { Note: 'one' }, expectedVersion: tgt.version });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const readBack = (await v1('GET', `/v1/rows/${tgt.id}`, tok)).body.row;
  assert.equal(first.body.row.version, readBack.version);
  assert.ok(first.body.row.version > tgt.version);
  const chained = await v1('PATCH', `/v1/rows/${tgt.id}`, tok, { values: { Note: 'two' }, expectedVersion: first.body.row.version });
  assert.equal(chained.status, 200);

  // a reverse-relation write from the other database moves the target row's version
  const before = (await v1('GET', `/v1/rows/${tgt.id}`, tok)).body.row;
  assert.equal((await v1('PATCH', `/v1/rows/${srcRow.id}`, tok, { values: { Links: [tgt.id] } })).status, 200);
  const after = (await v1('GET', `/v1/rows/${tgt.id}`, tok)).body.row;
  assert.ok(after.version > before.version, 'reverse relation write moved the version');
  const stale = await v1('PATCH', `/v1/rows/${tgt.id}`, tok, { values: { Note: 'stale' }, expectedVersion: before.version });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.currentVersion, after.version);
  assert.equal((await v1('GET', `/v1/rows/${tgt.id}`, tok)).body.row.properties.Note, 'two', 'a refused write changes nothing');

  // the clock cannot hide a change: put the row's stamp in the future and write again; the version still moves
  await superC.query(`UPDATE pages SET updated_at = (now() AT TIME ZONE 'UTC') + interval '1 hour' WHERE id = $1`, [tgt.id]);
  const v0 = (await v1('GET', `/v1/rows/${tgt.id}`, tok)).body.row.version as number;
  assert.equal((await v1('PATCH', `/v1/rows/${srcRow.id}`, tok, { values: { Links: [] } })).status, 200);
  assert.ok(((await v1('GET', `/v1/rows/${tgt.id}`, tok)).body.row.version as number) > v0);

  // rapid writes each get their own version, and two writers on the same version: one wins
  const base = (await v1('GET', `/v1/rows/${tgt.id}`, tok)).body.row.version as number;
  const race = await Promise.all([1, 2, 3].map((n) => v1('PATCH', `/v1/rows/${tgt.id}`, tok, { values: { Note: `r${n}` }, expectedVersion: base })));
  assert.deepEqual(race.map((r) => r.status).sort(), [200, 409, 409]);
  assert.equal((await v1('PATCH', `/v1/rows/${tgt.id}`, tok, { expectedVersion: -1 })).status, 400);
  // the old check keeps working untouched, and both may be sent together
  const cur = (await v1('GET', `/v1/rows/${tgt.id}`, tok)).body.row;
  const both = await v1('PATCH', `/v1/rows/${tgt.id}`, tok, { values: { Note: 'both' }, expectedVersion: cur.version, expectedUpdatedAt: cur.updatedAt });
  assert.equal(both.status, 200, JSON.stringify(both.body));
  const staleBoth = await v1('PATCH', `/v1/rows/${tgt.id}`, tok, { values: { Note: 'x' }, expectedVersion: cur.version, expectedUpdatedAt: cur.updatedAt });
  assert.equal(staleBoth.status, 409);
});

test('review 6: an idempotent replay writes no second connection audit row', async () => {
  const owner = await registerActor('r6');
  const conn = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/connections`,
    headers: auth(owner.jwt),
    payload: { kind: 'custom', name: 'r6', level: 'edit', scope: 'workspace' },
  });
  assert.equal(conn.statusCode, 201, conn.body);
  const tok = parse(conn.body).token as string;
  const countFor = async (action: string, targetId: string) =>
    (await superC.query(`SELECT count(*)::int AS n FROM audit_log WHERE actor_kind = 'connection' AND action = $1 AND target_id = $2`, [action, targetId])).rows[0].n as number;

  const p1 = await v1('POST', '/v1/pages', tok, { title: 'Once' }, { 'Idempotency-Key': 'r6-page' });
  const p2 = await v1('POST', '/v1/pages', tok, { title: 'Once' }, { 'Idempotency-Key': 'r6-page' });
  assert.equal(p1.status, 201);
  assert.equal(p2.body.page.id, p1.body.page.id);
  assert.equal(await countFor('page.create', p1.body.page.id), 1);

  const d1 = await v1('POST', '/v1/databases', tok, { name: 'Once' }, { 'Idempotency-Key': 'r6-db' });
  const d2 = await v1('POST', '/v1/databases', tok, { name: 'Once' }, { 'Idempotency-Key': 'r6-db' });
  assert.equal(d2.body.database.id, d1.body.database.id);
  assert.equal(await countFor('database.create', d1.body.database.id), 1);

  const r1 = await v1('POST', `/v1/databases/${d1.body.database.id}/rows`, tok, { title: 'Once' }, { 'Idempotency-Key': 'r6-row' });
  const r2 = await v1('POST', `/v1/databases/${d1.body.database.id}/rows`, tok, { title: 'Once' }, { 'Idempotency-Key': 'r6-row' });
  assert.equal(r2.body.row.id, r1.body.row.id);
  assert.equal(await countFor('row.create', r1.body.row.id), 1);

  // a different key is a different mutation and is audited
  const p3 = await v1('POST', '/v1/pages', tok, { title: 'Once' }, { 'Idempotency-Key': 'r6-page-2' });
  assert.notEqual(p3.body.page.id, p1.body.page.id);
  assert.equal(await countFor('page.create', p3.body.page.id), 1);
});

test('review2 1: a title or icon change on a row moves its version', async () => {
  const owner = await registerActor('q1');
  const tok = await mint(owner, ALL_WRITE);
  const db = (await v1('POST', '/v1/databases', tok, { name: 'Titles' })).body.database;
  const row = (await v1('POST', `/v1/databases/${db.id}/rows`, tok, { title: 'A' })).body.row;
  for (const change of [{ title: 'B' }, { icon: '*' }]) {
    const before = (await v1('GET', `/v1/rows/${row.id}`, tok)).body.row;
    const done = await v1('PATCH', `/v1/rows/${row.id}`, tok, change);
    assert.equal(done.status, 200, JSON.stringify(done.body));
    const after = (await v1('GET', `/v1/rows/${row.id}`, tok)).body.row;
    assert.ok(after.version > before.version, `${JSON.stringify(change)} moved the version`);
    assert.equal(after.version, done.body.row.version);
    const stale = await v1('PATCH', `/v1/rows/${row.id}`, tok, { title: 'late', expectedVersion: before.version });
    assert.equal(stale.status, 409);
  }
  // the web route's rename too (no token involved)
  const before = (await v1('GET', `/v1/rows/${row.id}`, tok)).body.row;
  const web = await app.inject({ method: 'PATCH', url: `/pages/${row.id}`, headers: auth(owner.jwt), payload: { title: 'C' } });
  assert.equal(web.statusCode, 200, web.body);
  assert.ok((await v1('GET', `/v1/rows/${row.id}`, tok)).body.row.version > before.version);
});

test('review2 2: conditional and unconditional writers on the same row never deadlock', async () => {
  const owner = await registerActor('q2');
  const tok = await mint(owner, ALL_WRITE);
  const db = (await v1('POST', '/v1/databases', tok, { name: 'Locks' })).body.database;
  await v1('POST', `/v1/databases/${db.id}/properties`, tok, { name: 'N', type: 'number' });
  await v1('POST', `/v1/databases/${db.id}/properties`, tok, { name: 'M', type: 'number' });
  const row = (await v1('POST', `/v1/databases/${db.id}/rows`, tok, { title: 'R' })).body.row;
  const statuses: number[] = [];
  for (let round = 0; round < 80; round++) {
    const cur = (await v1('GET', `/v1/rows/${row.id}`, tok)).body.row;
    const batch = await Promise.all([
      v1('PATCH', `/v1/rows/${row.id}`, tok, { values: { N: round }, expectedVersion: cur.version }),
      v1('PATCH', `/v1/rows/${row.id}`, tok, { values: { M: round }, expectedVersion: cur.version }),
      v1('PATCH', `/v1/rows/${row.id}`, tok, { values: { N: round + 100 } }),
      v1('PATCH', `/v1/rows/${row.id}`, tok, { values: { M: round + 100 } }),
      v1('PATCH', `/v1/rows/${row.id}`, tok, { title: `t${round}` }),
    ]);
    statuses.push(...batch.map((b) => b.status));
  }
  assert.deepEqual([...new Set(statuses)].filter((s) => s !== 200 && s !== 409), [], `only 200 or 409, never a 500: ${statuses.join(',')}`);
});

test('review2 4: a stored document nested past the limits is refused before the edit walks it', async () => {
  const { tok, row } = await bodyFixture('q4');
  const blk = await superC.query(`SELECT id FROM blocks WHERE page_id = $1 AND type = 'doc'`, [row.id]);
  const deep = nestedDocString(15_000);
  // Postgres's own jsonb trigger cannot hold a document this deep, so write it with triggers off (superuser session).
  await superC.query(`SET session_replication_role = replica`);
  await superC.query(`UPDATE blocks SET content = $1 WHERE id = $2`, [deep, blk.rows[0].id]);
  await superC.query(`SET session_replication_role = DEFAULT`);
  for (const op of [
    { op: 'insert_after', content: [para('x')] },
    { op: 'replace_section', heading: { text: 'Notes' }, content: [para('x')] },
  ]) {
    const r = await v1('PATCH', `/v1/pages/${row.id}/content`, tok, op);
    assert.equal(r.status, 400, JSON.stringify(r.body).slice(0, 200));
    assert.equal(r.body.error.code, 'invalid_document');
  }
  assert.equal((await superC.query(`SELECT content FROM blocks WHERE id = $1`, [blk.rows[0].id])).rows[0].content, deep);
});

test('review3 3: a stored document with a malformed node or content shape is refused, not normalised away', async () => {
  const { tok, row } = await bodyFixture('r3s');
  const blk = await superC.query(`SELECT id FROM blocks WHERE page_id = $1 AND type = 'doc'`, [row.id]);
  const shapes = [
    '{"type":"doc","content":{}}',
    '{"type":"doc","content":[null]}',
    '{"type":"doc","content":[5]}',
    '{"type":"doc","content":[[]]}',
    '{"type":"doc","content":[{"content":[]}]}',
    '{"type":"doc","content":[{"type":7}]}',
    '{"type":"doc","content":[{"type":"paragraph","content":"x"}]}',
    '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"a"},null]}]}',
    // well-formed shape, but the sanitiser would change it (unknown node with its subtree; an attribute it strips)
    '{"type":"doc","content":[{"type":"mystery","content":[{"type":"paragraph","content":[{"type":"text","text":"deep"}]}]}]}',
    '{"type":"doc","content":[{"type":"paragraph","attrs":{"onclick":"x"},"content":[{"type":"text","text":"a"}]}]}',
  ];
  for (const bad of shapes) {
    await superC.query(`UPDATE blocks SET content = $1 WHERE id = $2`, [bad, blk.rows[0].id]);
    for (const op of [
      { op: 'insert_after', content: [para('x')] },
      { op: 'replace_section', heading: { text: 'Notes' }, content: [para('x')] },
    ]) {
      const r = await v1('PATCH', `/v1/pages/${row.id}/content`, tok, op);
      assert.equal(r.status, 400, `${bad}: ${JSON.stringify(r.body)}`);
      assert.equal(r.body.error.code, 'invalid_document');
    }
    assert.equal((await superC.query(`SELECT content FROM blocks WHERE id = $1`, [blk.rows[0].id])).rows[0].content, bad);
  }
  // a well-formed document with unusual but valid parts still edits
  await superC.query(`UPDATE blocks SET content = $1 WHERE id = $2`, [JSON.stringify(doc({ type: 'horizontalRule' }, para('keep'))), blk.rows[0].id]);
  assert.equal((await v1('PATCH', `/v1/pages/${row.id}/content`, tok, { op: 'insert_after', content: [para('x')] })).status, 200);
});

test('review3 4: duplicating a row while its position list is rebalanced does not deadlock with updates to related rows', async () => {
  const owner = await registerActor('q4d');
  const tok = await mint(owner, ALL_WRITE);
  const db = (await v1('POST', '/v1/databases', tok, { name: 'Dup' })).body.database;
  const rel = await v1('POST', `/v1/databases/${db.id}/properties`, tok, { name: 'Rel', type: 'relation', config: { targetDatabaseId: db.id, limit: 'many' }, createBack: true });
  assert.equal(rel.status, 201, JSON.stringify(rel.body));
  const mk = async (t: string) => (await v1('POST', `/v1/databases/${db.id}/rows`, tok, { title: t })).body.row.id as string;
  const [s, r] = [await mk('S'), await mk('R')];
  assert.equal((await v1('PATCH', `/v1/rows/${s}`, tok, { values: { Rel: [r] } })).status, 200);
  const props = (await v1('GET', `/v1/databases/${db.id}`, tok)).body.database.properties as Json[];
  const back = props.find((p) => p.name !== 'Rel' && p.type === 'relation')!.name as string;
  const statuses: number[] = [];
  for (let round = 0; round < 40; round++) {
    // equal positions force the rebalance path on every duplicate
    await superC.query(`UPDATE pages SET position = 'V' WHERE database_id = $1`, [db.id]);
    // The updater rewrites the back-relation cell of R that the duplicate also writes (S points at R), with the value it
    // already has: it holds that cell, then wants R's page; the duplicate used to hold R's page (rebalance), then want that cell.
    const same = (await v1('GET', `/v1/rows/${r}`, tok)).body.row.properties[back] as string[];
    const batch = await Promise.all([
      app.inject({ method: 'POST', url: `/rows/${s}/duplicate`, headers: auth(owner.jwt) }),
      v1('PATCH', `/v1/rows/${r}`, tok, { values: { [back]: same } }),
      v1('PATCH', `/v1/rows/${r}`, tok, { title: `r${round}` }),
    ]);
    statuses.push(...batch.map((b) => ('statusCode' in b ? b.statusCode : b.status)));
  }
  assert.deepEqual([...new Set(statuses)].filter((c) => c !== 200 && c !== 409), [], `no 500: ${statuses.join(',')}`);
});
