// A write must never hand back more than the key may read (tier 2 pen test 2026-12-18, F1 and F2).
// F1: a databases:write key without databases:read got whole rows back from row create and update (REST and MCP), so an
//     empty update read every cell of any row it could write. Without databases:read only { id, databaseId, version,
//     updatedAt } returns; MCP always returns that shape (an MCP key never holds read and write together, L18).
// F2: a blocks:write key without blocks:read could probe whether a heading exists, and the block count, from the status
//     codes of an empty insert, and each probe wrote an unchanged document and a version. Empty content or text is now
//     refused before any anchor is looked at. (Since the oracle round, writeonly-oracles.test.ts, such a key may only
//     insert at the start or the end of a page: every other anchor is refused before the page is read.)

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { resetBadTokenLimiter } from '../src/tokens/auth.ts';
import { ensureRls } from './helpers/rls.ts';

type App = ReturnType<typeof buildApp>;
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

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

let superC: pg.Client;
let app: App;
let savedSecretKey: string | undefined;

interface Actor {
  jwt: string;
  workspaceId: string;
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` });
const parse = (body: string): Json => JSON.parse(body) as Json;

async function registerActor(label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email: `wo-${label}-${uniq}@example.com`, password: 'password123', name: `WO ${label}` },
  });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = parse(reg.body);
  const wsRes = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) });
  return { jwt: body.accessToken, workspaceId: parse(wsRes.body)[0].id };
}

async function mint(actor: Actor, scopes: string[]): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${actor.workspaceId}/tokens`,
    headers: auth(actor.jwt),
    payload: { name: 'write-only test', scopes },
  });
  assert.equal(res.statusCode, 201, res.body);
  return parse(res.body).token as string;
}

const ALL = ['pages:read', 'pages:write', 'blocks:read', 'blocks:write', 'databases:read', 'databases:write'];
const MINIMAL_ROW_KEYS = ['databaseId', 'id', 'updatedAt', 'version'];
const READ_EDIT = { code: 'read_scope_required', message: 'This edit needs blocks:read.' };

async function v1(method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, token: string, payload?: unknown, headers: Json = {}) {
  const res = await app.inject({
    method,
    url,
    headers: { ...auth(token), ...headers },
    ...(payload === undefined ? {} : { payload: payload as Json }),
  });
  return { status: res.statusCode, body: res.body ? parse(res.body) : ({} as Json) };
}

interface ToolResult {
  isError: boolean;
  text: string;
}

async function call(token: string, name: string, args: Json): Promise<ToolResult> {
  const res = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: { ...auth(token), accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  });
  assert.equal(res.statusCode, 200, res.body);
  const trimmed = res.body.trim();
  const raw = trimmed.startsWith('{')
    ? trimmed
    : trimmed
        .split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice('data:'.length).trim())
        .filter(Boolean)
        .pop()!;
  const rpc = parse(raw);
  return { isError: rpc.result?.isError === true, text: String(rpc.result?.content?.[0]?.text ?? '') };
}

const okTool = (r: ToolResult): Json => {
  assert.equal(r.isError, false, r.text);
  return parse(r.text);
};
const errTool = (r: ToolResult): Json => {
  assert.equal(r.isError, true, r.text);
  return parse(r.text).error as Json;
};

type Node = { type: string; attrs?: Json; content?: Node[]; text?: string };
const doc = (...content: Node[]): Node => ({ type: 'doc', content });
const para = (text: string): Node => ({ type: 'paragraph', content: [{ type: 'text', text }] });
const head = (text: string, level = 2): Node => ({ type: 'heading', attrs: { level }, content: [{ type: 'text', text }] });

async function docVersion(full: string, pageId: string): Promise<number> {
  const r = await v1('GET', `/v1/pages/${pageId}/blocks`, full);
  assert.equal(r.status, 200);
  return ((r.body.items as Json[]).find((b) => b.type === 'doc')?.version as number) ?? 0;
}

/** A database with a text cell holding a secret, and one row. */
async function secretRow(full: string): Promise<{ dbId: string; propId: string; row: Json }> {
  const db = (await v1('POST', '/v1/databases', full, { name: 'Secrets' })).body.database as Json;
  const prop = (await v1('POST', `/v1/databases/${db.id}/properties`, full, { name: 'Salary', type: 'text' })).body.property as Json;
  const created = await v1('POST', `/v1/databases/${db.id}/rows`, full, { title: 'Alice', values: { [prop.id]: 'SECRET-123' } });
  assert.equal(created.status, 201);
  return { dbId: db.id as string, propId: prop.id as string, row: created.body.row as Json };
}

async function pageWithBody(full: string, d: Node): Promise<string> {
  const page = (await v1('POST', '/v1/pages', full, { title: 'P' })).body.page as Json;
  assert.equal((await v1('PUT', `/v1/pages/${page.id}/content`, full, { document: d })).status, 200);
  return page.id as string;
}

before(async () => {
  savedSecretKey = process.env.WEBHOOK_SECRET_KEY;
  process.env.WEBHOOK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  await ensureRls(superC);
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

// ---------------------------------------------------------------------------------------------------------------- F1

test('F1 REST: a write-only databases key gets row metadata only from update, never a cell', async () => {
  const owner = await registerActor('f1u');
  const full = await mint(owner, ALL);
  const { row, propId } = await secretRow(full);
  const wo = await mint(owner, ['databases:write']);
  assert.equal((await v1('GET', `/v1/rows/${row.id}`, wo)).status, 403, 'the key may not read the row');

  const empty = await v1('PATCH', `/v1/rows/${row.id}`, wo, {});
  assert.equal(empty.status, 200);
  assert.deepEqual(Object.keys(empty.body.row).sort(), MINIMAL_ROW_KEYS);
  assert.equal(empty.body.row.id, row.id);
  assert.equal(empty.body.row.databaseId, row.databaseId);
  assert.ok(!JSON.stringify(empty.body).includes('SECRET-123'));

  const titled = await v1('PATCH', `/v1/rows/${row.id}`, wo, { title: 'Renamed', expectedVersion: empty.body.row.version });
  assert.equal(titled.status, 200);
  assert.deepEqual(Object.keys(titled.body.row).sort(), MINIMAL_ROW_KEYS);
  assert.ok(titled.body.row.version > empty.body.row.version, 'the version still moves, so expectedVersion keeps working');
  assert.equal((await v1('GET', `/v1/rows/${row.id}`, full)).body.row.title, 'Renamed', 'the write happened');

  // A version conflict tells the write-only key the current version (to retry) and nothing about the content.
  const stale = await v1('PATCH', `/v1/rows/${row.id}`, wo, { values: { [propId]: 'x' }, expectedVersion: 0 });
  assert.equal(stale.status, 409);
  assert.deepEqual(Object.keys(stale.body.error).sort(), ['code', 'currentUpdatedAt', 'currentVersion', 'message', 'requestId']);
  assert.equal(stale.body.error.currentVersion, titled.body.row.version);
  assert.ok(!JSON.stringify(stale.body).includes('SECRET-123'));
});

test('F1 REST: a write-only databases key gets row metadata only from create, and the idempotent replay matches', async () => {
  const owner = await registerActor('f1c');
  const full = await mint(owner, ALL);
  const { dbId, propId } = await secretRow(full);
  const wo = await mint(owner, ['databases:write']);
  const payload = { title: 'Bob', values: { [propId]: 'NEW-SECRET' } };

  const first = await v1('POST', `/v1/databases/${dbId}/rows`, wo, payload, { 'idempotency-key': 'wo-create-1' });
  assert.equal(first.status, 201);
  assert.deepEqual(Object.keys(first.body.row).sort(), MINIMAL_ROW_KEYS);
  assert.equal(first.body.row.databaseId, dbId);
  const replay = await v1('POST', `/v1/databases/${dbId}/rows`, wo, payload, { 'idempotency-key': 'wo-create-1' });
  assert.equal(replay.status, 201);
  assert.deepEqual(replay.body, first.body, 'the replay returns the same minimal shape');
  const stored = await v1('GET', `/v1/rows/${first.body.row.id}`, full);
  assert.equal(stored.body.row.values[propId], 'NEW-SECRET', 'the row was written');
});

test('F1 REST: a key holding databases:read keeps the full row from create and update', async () => {
  const owner = await registerActor('f1r');
  const full = await mint(owner, ALL);
  const { dbId, row, propId } = await secretRow(full);
  assert.equal(row.values[propId], 'SECRET-123');
  assert.equal(row.properties.Salary, 'SECRET-123');
  assert.equal(row.title, 'Alice');
  const updated = await v1('PATCH', `/v1/rows/${row.id}`, full, {});
  assert.equal(updated.status, 200);
  assert.equal(updated.body.row.values[propId], 'SECRET-123');
  const rw = await mint(owner, ['databases:read', 'databases:write']);
  const created = await v1('POST', `/v1/databases/${dbId}/rows`, rw, { title: 'Carol' });
  assert.equal(created.body.row.title, 'Carol');
  assert.ok('values' in created.body.row);
});

test('F1 MCP: create_row and update_row return row metadata only', async () => {
  const owner = await registerActor('f1m');
  const full = await mint(owner, ALL);
  const { dbId, row, propId } = await secretRow(full);
  const mcp = await mint(owner, ['databases:write']);

  const updated = okTool(await call(mcp, 'update_row', { rowId: row.id }));
  assert.deepEqual(Object.keys(updated.row).sort(), MINIMAL_ROW_KEYS);
  assert.equal(updated.row.id, row.id);
  assert.ok(!JSON.stringify(updated).includes('SECRET-123'));

  const args = { databaseId: dbId, title: 'Dave', values: { [propId]: 'MCP-SECRET' }, idempotencyKey: 'mcp-wo-1' };
  const created = okTool(await call(mcp, 'create_row', args));
  assert.deepEqual(Object.keys(created.row).sort(), MINIMAL_ROW_KEYS);
  assert.equal(created.row.databaseId, dbId);
  assert.deepEqual(okTool(await call(mcp, 'create_row', args)), created, 'the replay returns the same minimal shape');
  assert.equal((await v1('GET', `/v1/rows/${created.row.id}`, full)).body.row.values[propId], 'MCP-SECRET');
});

// ---------------------------------------------------------------------------------------------------------------- F2

test('F2 REST: empty content is refused for every key and every op before any anchor is looked at, and writes nothing', async () => {
  const owner = await registerActor('f2e');
  const full = await mint(owner, ALL);
  const wo = await mint(owner, ['blocks:write']);
  const pageId = await pageWithBody(full, doc(head('Layoffs Q1'), para('a')));
  const v0 = await docVersion(full, pageId);
  const bodies = [
    { op: 'insert_after', afterHeading: { text: 'Layoffs Q1' }, content: [] },
    { op: 'insert_after', afterHeading: { text: 'Bonuses' }, content: [] },
    { op: 'insert_after', afterIndex: 99, content: [] },
    { op: 'insert_after', content: [] },
    { op: 'replace_section', heading: { text: 'Layoffs Q1' }, content: [] },
    { op: 'replace_section', heading: { text: 'Bonuses' }, content: [] },
  ];
  for (const key of [full, wo]) {
    for (const body of bodies) {
      const r = await v1('PATCH', `/v1/pages/${pageId}/content`, key, body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.equal(r.body.error.code, 'invalid_input');
      assert.equal(r.body.error.message, 'content must hold at least one block.');
    }
  }
  assert.equal(await docVersion(full, pageId), v0, 'no probe wrote a version');
});

test('F2 REST: a key without blocks:read gets one answer for every anchor; a reading key keeps the detail', async () => {
  const owner = await registerActor('f2a');
  const full = await mint(owner, ALL);
  const wo = await mint(owner, ['blocks:write']);
  const pageId = await pageWithBody(full, doc(head('Dup'), para('a'), head('Dup'), para('b')));
  const one = [para('x')];
  const cases = [
    { body: { op: 'insert_after', afterHeading: { text: 'Missing' }, content: one }, status: 404, code: 'heading_not_found' },
    { body: { op: 'insert_after', afterHeading: { text: 'Dup' }, content: one }, status: 400, code: 'ambiguous_heading' },
    { body: { op: 'insert_after', afterHeading: { text: 'Dup', occurrence: 5 }, content: one }, status: 404, code: 'heading_not_found' },
    { body: { op: 'insert_after', afterIndex: 4, content: one }, status: 400, code: 'anchor_out_of_range' },
    { body: { op: 'replace_section', heading: { text: 'Missing' }, content: one }, status: 404, code: 'heading_not_found' },
  ];
  const v0 = await docVersion(full, pageId);
  for (const c of cases) {
    const blind = await v1('PATCH', `/v1/pages/${pageId}/content`, wo, c.body);
    assert.equal(blind.status, 403, JSON.stringify(c.body));
    assert.deepEqual([blind.body.error.code, blind.body.error.message], [READ_EDIT.code, READ_EDIT.message]);
    const seen = await v1('PATCH', `/v1/pages/${pageId}/content`, full, c.body);
    assert.equal(seen.status, c.status, JSON.stringify(c.body));
    assert.equal(seen.body.error.code, c.code);
  }
  assert.equal(await docVersion(full, pageId), v0, 'no failed anchor wrote a version');
});

test('F2 REST: an edit that leaves the document unchanged writes no version', async () => {
  const owner = await registerActor('f2n');
  const full = await mint(owner, ALL);
  const pageId = await pageWithBody(full, doc(head('Notes'), para('same'), head('Other')));
  const v0 = await docVersion(full, pageId);
  const r = await v1('PATCH', `/v1/pages/${pageId}/content`, full, { op: 'replace_section', heading: { text: 'Notes' }, content: [para('same')] });
  assert.equal(r.status, 200);
  assert.equal(r.body.block.version, v0);
  assert.equal(await docVersion(full, pageId), v0);
  const changed = await v1('PATCH', `/v1/pages/${pageId}/content`, full, { op: 'replace_section', heading: { text: 'Notes' }, content: [para('new')] });
  assert.equal(changed.body.block.version, v0 + 1, 'a real change still writes');
});

test('F2 MCP: edit_page_section refuses empty content and text, and answers one code for every anchor', async () => {
  const owner = await registerActor('f2m');
  const full = await mint(owner, ALL);
  const mcp = await mint(owner, ['blocks:write']);
  const pageId = await pageWithBody(full, doc(head('Dup'), para('a'), head('Dup')));
  const v0 = await docVersion(full, pageId);
  for (const args of [
    { op: 'insert_after', afterHeading: { text: 'Dup', occurrence: 0 }, content: [] },
    { op: 'insert_after', afterHeading: { text: 'Missing' }, text: '' },
    { op: 'replace_section', heading: { text: 'Missing' }, content: [] },
  ]) {
    const e = errTool(await call(mcp, 'edit_page_section', { pageId, ...args }));
    assert.equal(e.code, 'invalid_input', JSON.stringify(args));
  }
  for (const args of [
    { op: 'insert_after', afterHeading: { text: 'Missing' }, text: 'x' },
    { op: 'insert_after', afterHeading: { text: 'Dup' }, text: 'x' },
    { op: 'insert_after', afterIndex: 9, text: 'x' },
  ]) {
    const e = errTool(await call(mcp, 'edit_page_section', { pageId, ...args }));
    assert.deepEqual(e, READ_EDIT, JSON.stringify(args));
  }
  assert.equal(await docVersion(full, pageId), v0);
});

// ------------------------------------------------------------------------------------------------- sweep (review)
// Every other token write route, checked the same way: a key without the matching read scope gets identity and version
// metadata back, never a title, a body, a cell or the schema it may not read. Keys holding the read scope are unchanged.

test('sweep REST: PUT /v1/pages/:id/content returns metadata only without blocks:read; blocks:read keeps the block', async () => {
  const owner = await registerActor('swput');
  const full = await mint(owner, ALL);
  const pageId = await pageWithBody(full, doc(para('SECRET-BODY')));
  const wo = await mint(owner, ['blocks:write']);
  const r = await v1('PUT', `/v1/pages/${pageId}/content`, wo, { document: doc(para('mine')) });
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.body.block).sort(), ['id', 'pageId', 'updatedAt', 'version']);
  assert.equal(r.body.block.pageId, pageId);
  assert.equal(r.body.block.version, await docVersion(full, pageId));
  // A page with no document yet: the created block comes back as metadata too.
  const bare = (await v1('POST', '/v1/pages', full, { title: 'Bare' })).body.page as Json;
  const created = await v1('PUT', `/v1/pages/${bare.id}/content`, wo, { document: doc(para('first')) });
  assert.deepEqual(Object.keys(created.body.block).sort(), ['id', 'pageId', 'updatedAt', 'version']);
  const rw = await mint(owner, ['blocks:read', 'blocks:write']);
  const seen = await v1('PUT', `/v1/pages/${pageId}/content`, rw, { document: doc(para('again')) });
  assert.ok(String(seen.body.block.content).includes('again'), 'with blocks:read the block comes back whole');
});

test('sweep REST: page create and update return metadata only without pages:read, also on an idempotent replay', async () => {
  const owner = await registerActor('swpage');
  const full = await mint(owner, ALL);
  const pageId = await pageWithBody(full, doc(para('SECRET-BODY')));
  assert.equal((await v1('PATCH', `/v1/pages/${pageId}`, full, { title: 'SECRET-TITLE', icon: 'S' })).status, 200);
  const wo = await mint(owner, ['pages:write']);

  const patched = await v1('PATCH', `/v1/pages/${pageId}`, wo, {});
  assert.equal(patched.status, 200);
  assert.deepEqual(Object.keys(patched.body.page).sort(), ['id', 'updatedAt']);
  assert.ok(!JSON.stringify(patched.body).includes('SECRET'));

  const key = { 'idempotency-key': 'sw-page-1' };
  const created = await v1('POST', '/v1/pages', wo, { title: 'Mine', parentId: pageId }, key);
  assert.equal(created.status, 201);
  assert.deepEqual(Object.keys(created.body.page).sort(), ['id', 'parentId', 'updatedAt']);
  assert.equal(created.body.page.parentId, pageId);
  // Someone else edits the page later; the replay must not hand the new title or body back.
  await v1('PATCH', `/v1/pages/${created.body.page.id}`, full, { title: 'SECRET-LATER' });
  await v1('PUT', `/v1/pages/${created.body.page.id}/content`, full, { document: doc(para('SECRET-LATER-BODY')) });
  const replay = await v1('POST', '/v1/pages', wo, { title: 'Mine', parentId: pageId }, key);
  assert.equal(replay.status, 201);
  assert.deepEqual(Object.keys(replay.body.page).sort(), ['id', 'parentId', 'updatedAt']);
  assert.ok(!JSON.stringify(replay.body).includes('SECRET'));

  const rw = await mint(owner, ['pages:read', 'pages:write']);
  assert.equal((await v1('PATCH', `/v1/pages/${pageId}`, rw, {})).body.page.title, 'SECRET-TITLE');
  assert.equal((await v1('POST', '/v1/pages', rw, { title: 'Seen' })).body.page.title, 'Seen');
});

test('sweep REST: database and property create return no schema without databases:read; cell errors name no property', async () => {
  const owner = await registerActor('swdb');
  const full = await mint(owner, ALL);
  const { dbId, propId, row } = await secretRow(full);
  const wo = await mint(owner, ['databases:write']);

  const key = { 'idempotency-key': 'sw-db-1' };
  const db = await v1('POST', '/v1/databases', wo, { name: 'Mine' }, key);
  assert.equal(db.status, 201);
  assert.deepEqual(Object.keys(db.body.database).sort(), ['id', 'pageId']);
  // Someone with read access adds a property; the replay does not reveal it.
  await v1('POST', `/v1/databases/${db.body.database.id}/properties`, full, { name: 'SECRET-PROP', type: 'text' });
  const replay = await v1('POST', '/v1/databases', wo, { name: 'Mine' }, key);
  assert.deepEqual(replay.body, db.body);

  const prop = await v1('POST', `/v1/databases/${dbId}/properties`, wo, { name: 'Notes', type: 'text' });
  assert.equal(prop.status, 201);
  assert.deepEqual(Object.keys(prop.body.property).sort(), ['databaseId', 'id', 'type']);

  // A wrong value sent by property id: the message must not turn the id into its name.
  for (const r of [
    await v1('PATCH', `/v1/rows/${row.id}`, wo, { values: { [propId]: 5 } }),
    await v1('POST', `/v1/databases/${dbId}/rows`, wo, { values: { [propId]: 5 } }),
  ]) {
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'invalid_input');
    assert.equal(r.body.error.message, 'a value does not fit its property');
    assert.ok(!JSON.stringify(r.body).includes('Salary'));
  }

  const rw = await mint(owner, ['databases:read', 'databases:write']);
  assert.ok('properties' in (await v1('POST', '/v1/databases', rw, { name: 'Seen' })).body.database);
  assert.ok('position' in (await v1('POST', `/v1/databases/${dbId}/properties`, rw, { name: 'Seen', type: 'text' })).body.property);
  assert.match((await v1('PATCH', `/v1/rows/${row.id}`, rw, { values: { [propId]: 5 } })).body.error.message, /^Salary: /);
});

test('sweep MCP: create_database returns { id, pageId } only (replay too); row value errors name no property', async () => {
  const owner = await registerActor('swmcp');
  const full = await mint(owner, ALL);
  const { dbId, propId, row } = await secretRow(full);
  const mcp = await mint(owner, ['databases:write']);
  const args = { name: 'MCP db', idempotencyKey: 'sw-mcp-db' };
  const first = okTool(await call(mcp, 'create_database', args));
  assert.deepEqual(Object.keys(first.database).sort(), ['id', 'pageId']);
  await v1('POST', `/v1/databases/${first.database.id}/properties`, full, { name: 'SECRET-PROP', type: 'text' });
  assert.deepEqual(okTool(await call(mcp, 'create_database', args)), first);
  for (const r of [
    await call(mcp, 'update_row', { rowId: row.id, values: { [propId]: 5 } }),
    await call(mcp, 'create_row', { databaseId: dbId, values: { [propId]: 5 } }),
  ]) {
    assert.equal(r.isError, true);
    assert.equal(r.text, 'a value does not fit its property');
  }
});

test('sweep MCP: create_page returns { id, parentId, updatedAt } only, never the stored title', async () => {
  const owner = await registerActor('swcp');
  const full = await mint(owner, ALL);
  const parentId = await pageWithBody(full, doc(para('p')));
  const mcp = await mint(owner, ['pages:write', 'blocks:write']);
  const created = okTool(await call(mcp, 'create_page', { title: '  Mine  ', text: 'hello', parentId }));
  assert.deepEqual(Object.keys(created.page).sort(), ['id', 'parentId', 'updatedAt']);
  assert.equal(created.page.parentId, parentId);
  const stored = await v1('GET', `/v1/pages/${created.page.id}`, full);
  assert.equal(stored.status, 200, 'the page was created');
});
