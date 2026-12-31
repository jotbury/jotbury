// Write-only keys learn nothing from WHICH answer a write gets (2026-12-18, after writeonly-leaks.test.ts stopped the
// echoes). A "write-only key" holds a write scope without the matching read scope (blocks:write without blocks:read,
// databases:write without databases:read); every MCP write key is one (an MCP key never holds read and write together).
// Each test sends the two (or more) requests a prober would compare and asserts the SAME status and the SAME body after
// removing only what is per-request by nature: the id of something the request created, `updatedAt` timestamps and the
// error `requestId`. Each normalised field is named where it is removed. "Same timing class" is asserted structurally:
// both cases write (a version, a history entry, an audit row) or both are refused before anything is read or written.
//  (a) property names: an unknown name, a name whose value does not fit and a computed property are skipped alike; a
//      taken property name is stored numbered; a rename (and a formula create) needs databases:read.
//  (b) no-op detection: an unchanged document is written like a changed one.
//  (c) anchors: only the start or the end of a page; every content-dependent anchor is refused before the page is read.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { resetBadTokenLimiter } from '../src/tokens/auth.ts';
import * as blocks from '../src/blocks/service.ts';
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
  userId: string;
  workspaceId: string;
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` });
const parse = (body: string): Json => JSON.parse(body) as Json;

async function registerActor(label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email: `wor-${label}-${uniq}@example.com`, password: 'password123', name: `WOR ${label}` },
  });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = parse(reg.body);
  const wsRes = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) });
  return { jwt: body.accessToken, userId: body.user.id as string, workspaceId: parse(wsRes.body)[0].id };
}

async function mint(actor: Actor, scopes: string[]): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${actor.workspaceId}/tokens`,
    headers: auth(actor.jwt),
    payload: { name: 'oracle test', scopes },
  });
  assert.equal(res.statusCode, 201, res.body);
  return parse(res.body).token as string;
}

const ALL = ['pages:read', 'pages:write', 'blocks:read', 'blocks:write', 'databases:read', 'databases:write'];

async function v1(method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, token: string, payload?: unknown, headers: Json = {}) {
  const res = await app.inject({
    method,
    url,
    headers: { ...auth(token), ...headers },
    ...(payload === undefined ? {} : { payload: payload as Json }),
  });
  return { status: res.statusCode, body: res.body ? parse(res.body) : ({} as Json) };
}

async function rpc(token: string, method: string, params: Json): Promise<Json> {
  const res = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: { ...auth(token), accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
    payload: { jsonrpc: '2.0', id: 1, method, params },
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
  return parse(raw);
}

interface ToolResult {
  isError: boolean;
  text: string;
}

async function call(token: string, name: string, args: Json): Promise<ToolResult> {
  const r = await rpc(token, 'tools/call', { name, arguments: args });
  return { isError: r.result?.isError === true, text: String(r.result?.content?.[0]?.text ?? '') };
}

const okTool = (r: ToolResult): Json => {
  assert.equal(r.isError, false, r.text);
  return parse(r.text);
};

type Node = { type: string; attrs?: Json; content?: Node[]; text?: string };
const doc = (...content: Node[]): Node => ({ type: 'doc', content });
const para = (text: string): Node => ({ type: 'paragraph', content: [{ type: 'text', text }] });
const head = (text: string, level = 2): Node => ({ type: 'heading', attrs: { level }, content: [{ type: 'text', text }] });

/** Normalise an error body: `requestId` is unique per request by nature, nothing else is removed. */
const errBody = (b: Json): Json => {
  const { requestId, ...rest } = b.error as Json;
  assert.equal(typeof requestId, 'string');
  return rest;
};

/** Normalise a write result: `id` (only when the request created the thing) and `updatedAt` (a timestamp) are removed. */
function withoutPerRequest(obj: Json, created: boolean): Json {
  const { id, updatedAt, ...rest } = obj;
  if (created) assert.equal(typeof id, 'string');
  assert.ok(updatedAt === undefined || typeof updatedAt === 'string');
  return created ? rest : { id, ...rest };
}

async function docVersion(full: string, pageId: string): Promise<number> {
  const r = await v1('GET', `/v1/pages/${pageId}/blocks`, full);
  assert.equal(r.status, 200);
  return ((r.body.items as Json[]).find((b) => b.type === 'doc')?.version as number) ?? 0;
}

async function pageWithBody(full: string, d: Node): Promise<string> {
  const page = (await v1('POST', '/v1/pages', full, { title: 'P' })).body.page as Json;
  assert.equal((await v1('PUT', `/v1/pages/${page.id}/content`, full, { document: d })).status, 200);
  return page.id as string;
}

/** What a write leaves behind on a page: its document version, its token audit rows, and its newest history row. */
async function pageTrail(full: string, pageId: string): Promise<{ version: number; audits: number; history: number; lastHistory: number }> {
  const a = await superC.query(`SELECT count(*)::int AS n FROM audit_log WHERE target_id = $1 AND action = 'block.write'`, [pageId]);
  const h = await superC.query(
    `SELECT count(*)::int AS n, coalesce(max(greatest(created_at, coalesce(merged_at, created_at))), 'epoch') AS last
       FROM page_versions WHERE page_id = $1`,
    [pageId],
  );
  return {
    version: await docVersion(full, pageId),
    audits: a.rows[0].n as number,
    history: h.rows[0].n as number,
    lastHistory: new Date(h.rows[0].last as string).getTime(),
  };
}

async function rowTrail(rowId: string): Promise<{ version: number; audits: number }> {
  const v = await superC.query(`SELECT row_version AS v FROM pages WHERE id = $1`, [rowId]);
  const a = await superC.query(`SELECT count(*)::int AS n FROM audit_log WHERE target_id = $1 AND action = 'row.update'`, [rowId]);
  return { version: v.rows[0].v as number, audits: a.rows[0].n as number };
}

async function propNames(dbId: string): Promise<string[]> {
  const r = await superC.query(`SELECT name FROM database_properties WHERE database_id = $1 ORDER BY name`, [dbId]);
  return r.rows.map((x: Json) => x.name as string);
}

/** A database with title, text (Salary), person (Owner) and formula (Total) properties. */
async function schemaDb(full: string): Promise<{ dbId: string; salaryId: string }> {
  const db = (await v1('POST', '/v1/databases', full, { name: 'People' })).body.database as Json;
  const salary = (await v1('POST', `/v1/databases/${db.id}/properties`, full, { name: 'Salary', type: 'text' })).body.property as Json;
  assert.equal((await v1('POST', `/v1/databases/${db.id}/properties`, full, { name: 'Owner', type: 'person' })).status, 201);
  const total = await v1('POST', `/v1/databases/${db.id}/properties`, full, { name: 'Total', type: 'formula', config: { expression: 'prop("Salary")' } });
  assert.equal(total.status, 201, JSON.stringify(total.body));
  return { dbId: db.id as string, salaryId: salary.id as string };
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

// ------------------------------------------------------------------------------------------------ (b) no-op detection

test('oracle (b) REST PUT: an unchanged document writes like a changed one for a key without blocks:read', async () => {
  const owner = await registerActor('bput');
  const full = await mint(owner, ALL);
  const wo = await mint(owner, ['blocks:write']);
  const secret = doc(head('Plan'), para('SECRET-GUESS'));
  const same = await pageWithBody(full, secret);
  const other = await pageWithBody(full, secret);
  const before = { same: await pageTrail(full, same), other: await pageTrail(full, other) };
  await new Promise((r) => setTimeout(r, 5)); // history timestamps are compared below; keep them apart from the setup

  // The prober's guess matches the page (unchanged) on one page and does not (changed) on the other.
  const hit = await v1('PUT', `/v1/pages/${same}/content`, wo, { document: secret });
  const miss = await v1('PUT', `/v1/pages/${other}/content`, wo, { document: doc(head('Plan'), para('WRONG-GUESS')) });
  assert.equal(hit.status, 200);
  assert.equal(miss.status, hit.status);
  // Normalised: block.id and block.pageId (the two pages' own ids) and block.updatedAt (a timestamp). version stays.
  const strip = (b: Json) => {
    const { id, pageId, updatedAt, ...rest } = b.block as Json;
    assert.ok(id && pageId && updatedAt);
    return rest;
  };
  assert.deepEqual(strip(hit.body), strip(miss.body));

  const after = { same: await pageTrail(full, same), other: await pageTrail(full, other) };
  for (const k of ['same', 'other'] as const) {
    assert.equal(after[k].version, before[k].version + 1, `${k}: a new version`);
    assert.equal(after[k].audits, before[k].audits + 1, `${k}: an audit row`);
    assert.ok(after[k].lastHistory > before[k].lastHistory, `${k}: a history entry (new or coalesced)`);
  }
  assert.equal(after.same.history - before.same.history, after.other.history - before.other.history, 'the same history rows');

  // A key that may read the page keeps today's behaviour: the same document again adds no audit row and no history.
  const readBefore = await pageTrail(full, same);
  assert.equal((await v1('PUT', `/v1/pages/${same}/content`, full, { document: secret })).status, 200);
  const readAfter = await pageTrail(full, same);
  assert.equal(readAfter.audits, readBefore.audits);
  assert.equal(readAfter.lastHistory, readBefore.lastHistory);
});

test('oracle (b) service: editPageDoc with alwaysWrite writes an unchanged document; without it writes nothing', async () => {
  const owner = await registerActor('bsvc');
  const full = await mint(owner, ALL);
  const pageId = await pageWithBody(full, doc(para('same')));
  const t0 = await pageTrail(full, pageId);
  await new Promise((r) => setTimeout(r, 5));
  const audit = { ip: null, requestId: null, tokenId: null };
  const quiet = await blocks.editPageDoc(owner.userId, pageId, (d) => d, {}, audit);
  assert.equal(quiet.version, t0.version, 'the web and read-scope path: an unchanged edit writes nothing');
  const t1 = await pageTrail(full, pageId);
  assert.deepEqual(t1, t0);
  const written = await blocks.editPageDoc(owner.userId, pageId, (d) => d, { alwaysWrite: true }, audit);
  assert.equal(written.version, t0.version + 1);
  const t2 = await pageTrail(full, pageId);
  assert.equal(t2.version, t0.version + 1);
  assert.ok(t2.lastHistory > t0.lastHistory, 'a history entry');
});

// -------------------------------------------------------------------------------------------------------- (c) anchors

const READ_EDIT = { code: 'read_scope_required', message: 'This edit needs blocks:read.' };

test('oracle (c) REST PATCH: every content-dependent anchor is refused alike before the page is read', async () => {
  const owner = await registerActor('crest');
  const stranger = await registerActor('crest2');
  const full = await mint(owner, ALL);
  const wo = await mint(owner, ['blocks:write']);
  const pageId = await pageWithBody(full, doc(head('Layoffs'), para('a'), head('Dup'), head('Dup')));
  const foreign = await pageWithBody(await mint(stranger, ALL), doc(head('Layoffs')));
  const one = [para('x')];
  const bodies = [
    { op: 'insert_after', afterHeading: { text: 'Layoffs' }, content: one }, // heading present
    { op: 'insert_after', afterHeading: { text: 'Bonuses' }, content: one }, // heading absent
    { op: 'insert_after', afterHeading: { text: 'Dup' }, content: one }, // ambiguous
    { op: 'insert_after', afterIndex: 0, content: one }, // in range
    { op: 'insert_after', afterIndex: 99, content: one }, // out of range
    { op: 'replace_section', heading: { text: 'Layoffs' }, content: one },
    { op: 'replace_section', heading: { text: 'Bonuses' }, content: one },
    { op: 'replace_section', heading: { text: 'Layoffs' }, until: { text: 'Dup', occurrence: 0 }, content: one },
  ];
  const t0 = await pageTrail(full, pageId);
  // In-scope page, an id that is no page, and another workspace's page: one answer for all of them.
  for (const target of [pageId, crypto.randomUUID(), foreign]) {
    for (const body of bodies) {
      const r = await v1('PATCH', `/v1/pages/${target}/content`, wo, body);
      assert.equal(r.status, 403, JSON.stringify(body));
      assert.deepEqual(errBody(r.body), READ_EDIT, JSON.stringify(body));
    }
  }
  assert.deepEqual(await pageTrail(full, pageId), t0, 'refused before anything was written');

  // The start and the end of the body stay open to a write-only key, and both write.
  const end = await v1('PATCH', `/v1/pages/${pageId}/content`, wo, { op: 'insert_after', content: [para('last')] });
  assert.equal(end.status, 200);
  const start = await v1('PATCH', `/v1/pages/${pageId}/content`, wo, { op: 'insert_after', afterIndex: -1, content: [para('first')] });
  assert.equal(start.status, 200);
  assert.equal(start.body.block.version, t0.version + 2);
  const texts = ((parse((await v1('GET', `/v1/pages/${pageId}/blocks`, full)).body.items[0].content as string) as Node).content ?? []).map(
    (n) => n.content?.[0]?.text,
  );
  assert.equal(texts[0], 'first');
  assert.equal(texts[texts.length - 1], 'last');

  // A key that may read the page keeps every anchor and the detailed failures.
  assert.equal((await v1('PATCH', `/v1/pages/${pageId}/content`, full, bodies[0])).status, 200);
  const missing = await v1('PATCH', `/v1/pages/${pageId}/content`, full, bodies[1]);
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, 'heading_not_found');
});

test('oracle (c) MCP edit_page_section: content-dependent anchors get one fixed error; start and end still work', async () => {
  const owner = await registerActor('cmcp');
  const full = await mint(owner, ALL);
  const mcp = await mint(owner, ['blocks:write']);
  const pageId = await pageWithBody(full, doc(head('Layoffs'), para('a')));
  const t0 = await pageTrail(full, pageId);
  for (const target of [pageId, crypto.randomUUID()]) {
    for (const args of [
      { op: 'insert_after', afterHeading: { text: 'Layoffs' }, text: 'x' },
      { op: 'insert_after', afterHeading: { text: 'Bonuses' }, text: 'x' },
      { op: 'insert_after', afterIndex: 0, text: 'x' },
      { op: 'insert_after', afterIndex: 42, text: 'x' },
      { op: 'replace_section', heading: { text: 'Layoffs' }, text: 'x' },
      { op: 'replace_section', heading: { text: 'Bonuses' }, text: 'x' },
    ]) {
      const r = await call(mcp, 'edit_page_section', { pageId: target, ...args });
      assert.equal(r.isError, true, JSON.stringify(args));
      assert.deepEqual(parse(r.text).error, READ_EDIT, JSON.stringify(args));
    }
  }
  assert.deepEqual(await pageTrail(full, pageId), t0);
  const end = okTool(await call(mcp, 'edit_page_section', { pageId, op: 'insert_after', text: 'last' }));
  assert.equal(end.block.version, t0.version + 1);
  const start = okTool(await call(mcp, 'edit_page_section', { pageId, op: 'insert_after', afterIndex: -1, text: 'first' }));
  assert.equal(start.block.version, t0.version + 2);
});

// ---------------------------------------------------------------------------------------------- (a) property names

test('oracle (a) REST row update: a name that exists, is unknown, does not fit or is computed answers alike', async () => {
  const owner = await registerActor('arow');
  const full = await mint(owner, ALL);
  const wo = await mint(owner, ['databases:write']);
  const { dbId, salaryId } = await schemaDb(full);
  const stranger = crypto.randomUUID(); // a valid UUID that is not a member: the person check fails
  const probes: Array<{ label: string; values: Json }> = [
    { label: 'name exists, value fits', values: { Salary: 'x' } },
    { label: 'unknown name', values: { Bonus: 'x' } },
    { label: 'name exists, wrong type', values: { Salary: 5 } },
    { label: 'computed property', values: { Total: 'x' } },
    { label: 'person not a member', values: { Owner: [stranger] } },
    { label: 'unknown name, person shape', values: { Approver: [stranger] } },
    { label: 'same property by id and by name', values: { [salaryId]: 'by-id', Salary: 'by-name' } },
    { label: 'id and an unknown name', values: { [salaryId]: 'by-id', Bonus: 'by-name' } },
  ];
  const answers: Json[] = [];
  for (const p of probes) {
    const row = (await v1('POST', `/v1/databases/${dbId}/rows`, full, { title: 'r', values: { [salaryId]: 'orig' } })).body.row as Json;
    const t0 = await rowTrail(row.id as string);
    const r = await v1('PATCH', `/v1/rows/${row.id}`, wo, { values: p.values });
    assert.equal(r.status, 200, `${p.label}: ${JSON.stringify(r.body)}`);
    // Normalised: updatedAt (a timestamp). id is the row's own (different row per probe), so it is removed too.
    const { id, ...rest } = withoutPerRequest(r.body.row as Json, false);
    assert.equal(id, row.id);
    answers.push(rest);
    const t1 = await rowTrail(row.id as string);
    assert.deepEqual([t1.version - t0.version, t1.audits - t0.audits], [1, 1], `${p.label}: one write`);
    const stored = (await v1('GET', `/v1/rows/${row.id}`, full)).body.row.values[salaryId];
    const expected = p.label === 'name exists, value fits' ? 'x' : p.values[salaryId] ?? 'orig';
    assert.equal(stored, expected, p.label);
  }
  for (const a of answers.slice(1)) assert.deepEqual(a, answers[0]);

  // Values keyed by property id keep their errors; a key that may read the schema keeps every error.
  const row = (await v1('POST', `/v1/databases/${dbId}/rows`, full, { title: 'r' })).body.row as Json;
  assert.equal((await v1('PATCH', `/v1/rows/${row.id}`, wo, { values: { [salaryId]: 5 } })).status, 400);
  const unknown = await v1('PATCH', `/v1/rows/${row.id}`, full, { values: { Bonus: 'x' } });
  assert.deepEqual([unknown.status, unknown.body.error.message], [400, 'unknown property "Bonus"']);
  assert.match((await v1('PATCH', `/v1/rows/${row.id}`, full, { values: { Salary: 5 } })).body.error.message, /^Salary: /);
  assert.match((await v1('PATCH', `/v1/rows/${row.id}`, full, { values: { Owner: [stranger] } })).body.error.message, /person/);
});

test('oracle (a) REST row create and replay: an unknown and an existing name answer alike, and the key is fingerprinted as sent', async () => {
  const owner = await registerActor('acreate');
  const full = await mint(owner, ALL);
  const wo = await mint(owner, ['databases:write']);
  const { dbId } = await schemaDb(full);
  const answers: Json[] = [];
  for (const values of [{ Salary: 'x' }, { Bonus: 'x' }, { Salary: 5 }, { Total: 1 }]) {
    const key = { 'idempotency-key': `ac-${crypto.randomUUID().slice(0, 8)}` };
    const r = await v1('POST', `/v1/databases/${dbId}/rows`, wo, { title: 't', values }, key);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const replay = await v1('POST', `/v1/databases/${dbId}/rows`, wo, { title: 't', values }, key);
    assert.deepEqual(replay.body, r.body, 'the replay answers the same');
    // The same key with other values: refused whether or not the names exist (the fingerprint is the body as sent).
    const reused = await v1('POST', `/v1/databases/${dbId}/rows`, wo, { title: 't', values: {} }, key);
    assert.equal(reused.status, 409, JSON.stringify(values));
    // Normalised: id (the new row's id) and updatedAt (a timestamp).
    answers.push(withoutPerRequest(r.body.row as Json, true));
  }
  for (const a of answers.slice(1)) assert.deepEqual(a, answers[0]);
  const refused = await v1('POST', `/v1/databases/${dbId}/rows`, full, { title: 't', values: { Bonus: 'x' } });
  assert.deepEqual([refused.status, refused.body.error.message], [400, 'unknown property "Bonus"']);
});

test('oracle (a) MCP create_row and update_row: unknown, wrong-type and computed names answer like a real one', async () => {
  const owner = await registerActor('amcp');
  const full = await mint(owner, ALL);
  const mcp = await mint(owner, ['databases:write']);
  const { dbId, salaryId } = await schemaDb(full);
  const created: Json[] = [];
  const updated: Json[] = [];
  for (const values of [{ Salary: 'x' }, { Bonus: 'x' }, { Salary: 5 }, { Total: 1 }, { Owner: [crypto.randomUUID()] }]) {
    const c = okTool(await call(mcp, 'create_row', { databaseId: dbId, title: 't', values }));
    created.push(withoutPerRequest(c.row as Json, true)); // Normalised: the new row id and updatedAt.
    const row = (await v1('POST', `/v1/databases/${dbId}/rows`, full, { title: 'r' })).body.row as Json;
    const u = okTool(await call(mcp, 'update_row', { rowId: row.id, values }));
    const { id, ...rest } = withoutPerRequest(u.row as Json, false); // Normalised: updatedAt, and the row's own id.
    assert.equal(id, row.id);
    updated.push(rest);
  }
  for (const a of created.slice(1)) assert.deepEqual(a, created[0]);
  for (const a of updated.slice(1)) assert.deepEqual(a, updated[0]);
  // By id the error stays (ids are not guessable).
  const byId = await call(mcp, 'create_row', { databaseId: dbId, values: { [salaryId]: 5 } });
  assert.equal(byId.isError, true);
});

test('oracle (a) property create: a taken and a free name answer alike; the taken one is stored numbered under the lock', async () => {
  const owner = await registerActor('aprop');
  const full = await mint(owner, ALL);
  const wo = await mint(owner, ['databases:write']);
  const { dbId } = await schemaDb(full);
  const taken = await v1('POST', `/v1/databases/${dbId}/properties`, wo, { name: 'Salary', type: 'text' });
  const free = await v1('POST', `/v1/databases/${dbId}/properties`, wo, { name: 'Fresh', type: 'text' });
  assert.equal(taken.status, 201, JSON.stringify(taken.body));
  assert.equal(free.status, 201);
  // Normalised: id (the new property's id). No name is echoed, so a numbered name cannot be seen.
  assert.deepEqual(withoutPerRequest(taken.body.property as Json, true), withoutPerRequest(free.body.property as Json, true));
  assert.deepEqual(Object.keys(taken.body.property).sort(), ['databaseId', 'id', 'type']);
  // Two at once on a taken name: the database lock gives each its own number.
  const both = await Promise.all([
    v1('POST', `/v1/databases/${dbId}/properties`, wo, { name: 'Salary', type: 'number' }),
    v1('POST', `/v1/databases/${dbId}/properties`, wo, { name: 'Salary', type: 'number' }),
  ]);
  assert.deepEqual(both.map((b) => b.status), [201, 201]);
  assert.deepEqual(await propNames(dbId), ['Fresh', 'Name', 'Owner', 'Salary', 'Salary 2', 'Salary 3', 'Salary 4', 'Total']);

  // A two-way relation whose back name is taken on the target: numbered too, the same answer as a free back name.
  const target = (await v1('POST', '/v1/databases', full, { name: 'Target' })).body.database as Json;
  assert.equal((await v1('POST', `/v1/databases/${target.id}/properties`, full, { name: 'Taken', type: 'text' })).status, 201);
  const rel = (backName: string) =>
    v1('POST', `/v1/databases/${dbId}/properties`, wo, {
      name: `Link ${backName}`,
      type: 'relation',
      config: { targetDatabaseId: target.id },
      createBack: true,
      backName,
    });
  const relTaken = await rel('Taken');
  const relFree = await rel('Free');
  assert.equal(relTaken.status, 201, JSON.stringify(relTaken.body));
  assert.deepEqual(withoutPerRequest(relTaken.body.property as Json, true), withoutPerRequest(relFree.body.property as Json, true));
  assert.deepEqual((await propNames(target.id as string)).filter((n) => n !== 'Name'), ['Free', 'Taken', 'Taken 2']);

  // A key that may read the schema keeps the conflict.
  const conflict = await v1('POST', `/v1/databases/${dbId}/properties`, full, { name: 'Salary', type: 'text' });
  assert.deepEqual([conflict.status, conflict.body.error.message], [409, 'property name already exists']);
  const backConflict = await v1('POST', `/v1/databases/${dbId}/properties`, full, {
    name: 'Link again',
    type: 'relation',
    config: { targetDatabaseId: target.id },
    createBack: true,
    backName: 'Taken',
  });
  assert.equal(backConflict.status, 409);
});

const READ_RENAME = { code: 'read_scope_required', message: 'Renaming a property needs databases:read.' };
const READ_FORMULA = { code: 'read_scope_required', message: 'A formula property needs databases:read.' };

test('oracle (a) property rename and formula create: refused alike for a key without databases:read, before anything is read', async () => {
  const owner = await registerActor('aren');
  const full = await mint(owner, ALL);
  const wo = await mint(owner, ['databases:write']);
  const { dbId, salaryId } = await schemaDb(full);
  const notes = (await v1('POST', `/v1/databases/${dbId}/properties`, full, { name: 'Notes', type: 'text' })).body.property as Json;
  const before = await propNames(dbId);
  for (const [db, prop, name] of [
    [dbId, salaryId, 'Renamed'], // a formula reads Salary
    [dbId, notes.id, 'Owner'], // the new name is taken
    [dbId, notes.id, 'Brand new'], // would succeed for a reading key
    [crypto.randomUUID(), crypto.randomUUID(), 'x'], // no such database
  ]) {
    const r = await v1('PATCH', `/v1/databases/${db}/properties/${prop}`, wo, { name });
    assert.equal(r.status, 403, `${name}: ${JSON.stringify(r.body)}`);
    assert.deepEqual(errBody(r.body), READ_RENAME);
  }
  for (const expression of ['prop("Salary")', 'prop("Bonus")', '1 +']) {
    const r = await v1('POST', `/v1/databases/${dbId}/properties`, wo, { name: 'F', type: 'formula', config: { expression } });
    assert.equal(r.status, 403, expression);
    assert.deepEqual(errBody(r.body), READ_FORMULA);
  }
  const elsewhere = await v1('POST', `/v1/databases/${crypto.randomUUID()}/properties`, wo, { name: 'F', type: 'formula', config: { expression: '1' } });
  assert.deepEqual([elsewhere.status, errBody(elsewhere.body)], [403, READ_FORMULA]);
  assert.deepEqual(await propNames(dbId), before, 'nothing was written');

  // A reading key keeps rename, its conflict and the formula detail.
  assert.equal((await v1('PATCH', `/v1/databases/${dbId}/properties/${notes.id}`, full, { name: 'Owner' })).status, 409);
  assert.match((await v1('PATCH', `/v1/databases/${dbId}/properties/${salaryId}`, full, { name: 'Pay' })).body.error.message, /formula Total/);
  assert.equal((await v1('PATCH', `/v1/databases/${dbId}/properties/${notes.id}`, full, { name: 'Remarks' })).status, 200);

  // MCP write keys never hold databases:read, so the rename tool is not offered at all.
  const mcp = await mint(owner, ['databases:write']);
  const tools = ((await rpc(mcp, 'tools/list', {})).result.tools as Json[]).map((t) => t.name as string);
  assert.ok(tools.includes('create_row'));
  assert.ok(!tools.includes('rename_property'));
});

test('oracle (a) REST row update: a name-keyed file or relation that is not there is dropped; by id, or to a reading key, refused', async () => {
  const owner = await registerActor('afiles');
  const full = await mint(owner, ALL);
  const wo = await mint(owner, ['databases:write']);
  const { dbId, salaryId } = await schemaDb(full);
  const other = (await v1('POST', '/v1/databases', full, { name: 'Other' })).body.database as Json;
  const files = (await v1('POST', `/v1/databases/${dbId}/properties`, full, { name: 'Attachments', type: 'files' })).body.property as Json;
  const link = (await v1('POST', `/v1/databases/${dbId}/properties`, full, { name: 'Link', type: 'relation', config: { targetDatabaseId: other.id } }))
    .body.property as Json;
  const fileRef = [{ fileId: crypto.randomUUID(), name: 'a.pdf' }];
  const rowRef = [crypto.randomUUID()];
  const answers: Json[] = [];
  for (const values of [{ Attachments: fileRef, Link: rowRef, Salary: 'x' }, { Bonus: 'x', Salary: 'x' }]) {
    const row = (await v1('POST', `/v1/databases/${dbId}/rows`, full, { title: 'r' })).body.row as Json;
    const r = await v1('PATCH', `/v1/rows/${row.id}`, wo, { values });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const { id, ...rest } = withoutPerRequest(r.body.row as Json, false); // Normalised: updatedAt and the row's own id.
    assert.equal(id, row.id);
    answers.push(rest);
    const stored = (await v1('GET', `/v1/rows/${row.id}`, full)).body.row.values as Json;
    assert.equal(stored[salaryId], 'x', 'the value that fits is written');
    assert.deepEqual([stored[files.id] ?? [], stored[link.id] ?? []], [[], []], 'the ones that are not there are dropped');
  }
  assert.deepEqual(answers[0], answers[1]);
  const row = (await v1('POST', `/v1/databases/${dbId}/rows`, full, { title: 'r' })).body.row as Json;
  for (const [token, values] of [
    [wo, { [files.id]: fileRef }],
    [wo, { [link.id]: rowRef }],
    [full, { Attachments: fileRef }],
    [full, { Link: rowRef }],
  ] as const) {
    const r = await v1('PATCH', `/v1/rows/${row.id}`, token, { values });
    assert.equal(r.status, 400, JSON.stringify(values));
    assert.match(r.body.error.message, /^(files values|relation targets)/);
  }
});

test('oracle (b) sweep REST PATCH /v1/pages/:id: a title equal to the stored one is recorded like a new one without pages:read', async () => {
  const owner = await registerActor('btitle');
  const full = await mint(owner, ALL);
  const wo = await mint(owner, ['pages:write']);
  const make = async () => {
    const p = (await v1('POST', '/v1/pages', full, { title: 'SECRET-TITLE', icon: 'S' })).body.page as Json;
    return p.id as string;
  };
  const trail = async (pageId: string) => {
    const a = await superC.query(`SELECT count(*)::int AS n FROM audit_log WHERE target_id = $1 AND action = 'page.update'`, [pageId]);
    const h = await superC.query(`SELECT count(*)::int AS n FROM page_versions WHERE page_id = $1`, [pageId]);
    return [a.rows[0].n as number, h.rows[0].n as number];
  };
  const same = await make();
  const other = await make();
  const t0 = { same: await trail(same), other: await trail(other) };
  const hit = await v1('PATCH', `/v1/pages/${same}`, wo, { title: 'SECRET-TITLE', icon: 'S' });
  const miss = await v1('PATCH', `/v1/pages/${other}`, wo, { title: 'WRONG', icon: 'W' });
  assert.deepEqual([hit.status, miss.status], [200, 200]);
  // Normalised: page.id (the two pages' own ids) and page.updatedAt (a timestamp).
  assert.deepEqual(Object.keys(hit.body.page).sort(), ['id', 'updatedAt']);
  assert.deepEqual(Object.keys(miss.body.page).sort(), ['id', 'updatedAt']);
  const t1 = { same: await trail(same), other: await trail(other) };
  assert.deepEqual([t1.same[0] - t0.same[0], t1.same[1] - t0.same[1]], [1, 1], 'the matching guess writes an audit row and a history entry');
  assert.deepEqual([t1.other[0] - t0.other[0], t1.other[1] - t0.other[1]], [1, 1]);
  // A key that may read the page keeps the no-op: the same title again records nothing.
  assert.equal((await v1('PATCH', `/v1/pages/${same}`, full, { title: 'SECRET-TITLE' })).status, 200);
  assert.deepEqual(await trail(same), t1.same);
});

// ------------------------------------------------------------------- (b) mention notifications (review 2026-12-18)

test('oracle (b) mentions: a write-only key notifies every mention it sends, whether or not the page already had it', async () => {
  const owner = await registerActor('bmen');
  const u = await registerActor('bmen-u');
  await superC.query(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'editor')`, [owner.workspaceId, u.userId]);
  const full = await mint(owner, ALL);
  const wo = await mint(owner, ['blocks:write']);
  const mcp = await mint(owner, ['blocks:write']);
  const mention: Node = { type: 'mention', attrs: { kind: 'user', id: u.userId, label: 'U' } };
  const mentionPara: Node = { type: 'paragraph', content: [mention] };
  const notified = async (pageId: string): Promise<number> =>
    (
      await superC.query(`SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND page_id = $2 AND kind = 'doc_mention'`, [
        u.userId,
        pageId,
      ])
    ).rows[0].n as number;
  /** Two pages, one already mentioning U and one not, with the setup notifications cleared. */
  const pair = async (): Promise<{ had: string; fresh: string }> => {
    const had = await pageWithBody(full, doc(para('a'), mentionPara));
    const fresh = await pageWithBody(full, doc(para('a')));
    await superC.query(`DELETE FROM notifications WHERE user_id = $1`, [u.userId]);
    return { had, fresh };
  };

  // REST PUT of a document mentioning U.
  const put = await pair();
  for (const p of [put.had, put.fresh]) {
    assert.equal((await v1('PUT', `/v1/pages/${p}/content`, wo, { document: doc(para('a'), mentionPara) })).status, 200);
  }
  assert.equal(await notified(put.had), 1, 'PUT: the page that already mentioned U');
  assert.equal(await notified(put.fresh), 1, 'PUT: the page that did not');

  // REST PATCH inserting a mention of U.
  const patch = await pair();
  for (const p of [patch.had, patch.fresh]) {
    assert.equal((await v1('PATCH', `/v1/pages/${p}/content`, wo, { op: 'insert_after', content: [mentionPara] })).status, 200);
  }
  assert.equal(await notified(patch.had), 1, 'PATCH: the page that already mentioned U');
  assert.equal(await notified(patch.fresh), 1, 'PATCH: the page that did not');

  // MCP edit_page_section inserting a mention of U.
  const tool = await pair();
  for (const p of [tool.had, tool.fresh]) {
    okTool(await call(mcp, 'edit_page_section', { pageId: p, op: 'insert_after', afterIndex: -1, content: [mentionPara] }));
  }
  assert.equal(await notified(tool.had), 1, 'MCP: the page that already mentioned U');
  assert.equal(await notified(tool.fresh), 1, 'MCP: the page that did not');

  // An insert that mentions nobody notifies nobody, even on a page that mentions U.
  const quiet = await pair();
  assert.equal((await v1('PATCH', `/v1/pages/${quiet.had}/content`, wo, { op: 'insert_after', content: [para('b')] })).status, 200);
  assert.equal(await notified(quiet.had), 0);

  // A key that may read the page keeps the diff: re-sending a mention the page already has notifies nobody.
  const read = await pair();
  assert.equal((await v1('PUT', `/v1/pages/${read.had}/content`, full, { document: doc(para('b'), mentionPara) })).status, 200);
  assert.equal(await notified(read.had), 0);
  assert.equal((await v1('PUT', `/v1/pages/${read.fresh}/content`, full, { document: doc(para('b'), mentionPara) })).status, 200);
  assert.equal(await notified(read.fresh), 1);
});

test('review 2: a write-only key repeating a no-op write with mentions stays under the per-recipient and hourly caps', async () => {
  const owner = await registerActor('bcap');
  const full = await mint(owner, ALL);
  const wo = await mint(owner, ['blocks:write']);
  const mcp = await mint(owner, ['blocks:write']);
  // 60 members (more than the 50-per-hour cap), inserted directly: only membership and page access matter here.
  const ids = Array.from({ length: 60 }, () => crypto.randomUUID());
  await superC.query(
    `INSERT INTO users (id, email, password_hash, name) SELECT u, 'bcap-' || u || '@example.com', 'x', 'M' FROM unnest($1::text[]) u`,
    [ids],
  );
  await superC.query(`INSERT INTO workspace_members (workspace_id, user_id, role) SELECT $1, u, 'editor' FROM unnest($2::text[]) u`, [
    owner.workspaceId,
    ids,
  ]);
  const mentions = (who: string[]): Node => ({
    type: 'paragraph',
    content: who.map((id) => ({ type: 'mention', attrs: { kind: 'user', id, label: 'M' } })),
  });
  const count = async (pageId: string, who?: string): Promise<number> =>
    (
      await superC.query(
        `SELECT count(*)::int AS n FROM notifications WHERE page_id = $1 AND kind = 'doc_mention' AND ($2::text IS NULL OR user_id = $2)`,
        [pageId, who ?? null],
      )
    ).rows[0].n as number;
  /** Moves this page's notifications 11 minutes back: past the 10-minute per-recipient window, inside the hour. */
  const age = (pageId: string) =>
    superC.query(`UPDATE notifications SET created_at = created_at - interval '11 minutes' WHERE page_id = $1`, [pageId]);

  // One recipient: the same no-op write, repeated, notifies once (REST PUT, REST PATCH and MCP alike).
  const one = doc(para('a'), mentions([ids[0]]));
  const single = await pageWithBody(full, one);
  await superC.query(`DELETE FROM notifications WHERE page_id = $1`, [single]);
  for (let i = 0; i < 4; i++) {
    assert.equal((await v1('PUT', `/v1/pages/${single}/content`, wo, { document: one })).status, 200);
    assert.equal((await v1('PATCH', `/v1/pages/${single}/content`, wo, { op: 'insert_after', content: [mentions([ids[0]])] })).status, 200);
    okTool(await call(mcp, 'edit_page_section', { pageId: single, op: 'insert_after', afterIndex: -1, content: [mentions([ids[0]])] }));
  }
  assert.equal(await count(single, ids[0]), 1, 'one notification per recipient per 10 minutes');

  // Many recipients: repeated no-op writes never pass 50 notifications per actor and page per hour.
  const many = doc(para('a'), mentions(ids));
  const page = await pageWithBody(full, many);
  await superC.query(`DELETE FROM notifications WHERE page_id = $1`, [page]);
  const seen: number[] = [];
  for (let i = 0; i < 4; i++) {
    assert.equal((await v1('PUT', `/v1/pages/${page}/content`, wo, { document: many })).status, 200);
    seen.push(await count(page));
    await age(page);
  }
  okTool(await call(mcp, 'edit_page_section', { pageId: page, op: 'insert_after', afterIndex: -1, content: [mentions(ids)] }));
  seen.push(await count(page));
  assert.deepEqual(seen, [20, 40, 50, 50, 50], '20 per save, 50 per actor and page per hour');
});
