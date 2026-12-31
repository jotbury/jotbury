// Security audit run-6 lead `jotbury.databases.stored-formula-cross-db-rollup`: a formula over a rollup was stored with the
// value the WRITER could see, then served to every reader of the row. A reader who cannot read the rollup's target
// database must not learn anything from the formula (read, filter, sort), on REST, /v1 and MCP alike.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';
import pg from 'pg';
import { SUPER_CFG } from './guests-helpers.ts';
import { hydratePageValues, liveFormulaState, planLiveFormulas } from '../src/databases/values.ts';

type App = ReturnType<typeof buildApp>;
type Json = Record<string, any>;
interface Actor { userId: string; email: string; jwt: string; ws: string }

let app: App;
const auth = (t: string) => ({ authorization: `Bearer ${t}` });

async function call(token: string, method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: Json) {
  const res = await app.inject({ method, url, headers: auth(token), ...(payload ? { payload } : {}) });
  return { status: res.statusCode, body: res.body ? (JSON.parse(res.body) as any) : null };
}
async function ok(token: string, method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: Json) {
  const r = await call(token, method, url, payload);
  assert.ok(r.status === 200 || r.status === 201, `${method} ${url}: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}

async function register(label: string): Promise<Actor> {
  const email = `t5-${label}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}@example.com`;
  const reg = await app.inject({ method: 'POST', url: '/auth/register', payload: { email, password: 'password7391.5', name: `T5 ${label}` } });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const ws = (await ok(body.accessToken, 'GET', '/workspaces'))[0].id as string;
  return { userId: body.user.id, email, jwt: body.accessToken, ws };
}

async function join(owner: Actor, invitee: Actor, role: string) {
  const inv = await app.inject({ method: 'POST', url: '/invites', headers: auth(owner.jwt), payload: { workspaceId: owner.ws, email: invitee.email, role } });
  assert.equal(inv.statusCode, 200, inv.body);
  const token = await mailedInviteToken(inv);
  await ok(invitee.jwt, 'POST', '/invites/accept', { token });
}

async function mint(actor: Actor, ws: string, scopes: string[]) {
  const res = await app.inject({ method: 'POST', url: `/workspaces/${ws}/tokens`, headers: auth(actor.jwt), payload: { name: 't5', scopes } });
  assert.equal(res.statusCode, 201, res.body);
  return (JSON.parse(res.body) as { token: string }).token;
}

async function mcp(token: string, name: string, args: Json) {
  const res = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: { ...auth(token), accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  });
  assert.equal(res.statusCode, 200, res.body);
  const t = res.body.trim();
  const line = t.startsWith('{') ? t : t.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).pop()!;
  const rpc = JSON.parse(line) as { result?: { content?: Array<{ text?: string }> } };
  return JSON.parse(rpc.result!.content![0].text!) as Json;
}

before(async () => { app = buildApp(); await app.ready(); });
after(async () => { await app.close(); await appUserPrisma.$disconnect(); await appAuthPrisma.$disconnect(); });

/** W (editor) owns private database B (Salary 7391.5, plus a second row 7); workspace-visible A links to B with rollup + formulas. */
async function fixture() {
  const owner = await register('owner');
  const w = await register('writer');
  const r = await register('reader');
  await join(owner, w, 'editor');
  await join(owner, r, 'admin');
  const priv = await ok(w.jwt, 'POST', `/workspaces/${owner.ws}/pages`, { title: 'W private', visibility: 'private' });
  const dbB = await ok(w.jwt, 'POST', `/workspaces/${owner.ws}/databases`, { name: 'B private', parentId: priv.id });
  const dbA = await ok(w.jwt, 'POST', `/workspaces/${owner.ws}/databases`, { name: 'A shared' });
  const salary = await ok(w.jwt, 'POST', `/databases/${dbB.id}/properties`, { name: 'Salary', type: 'number' });
  const b1 = await ok(w.jwt, 'POST', `/databases/${dbB.id}/rows`, { title: 'b1', values: { [salary.id]: 7391.5 } });
  const rel = await ok(w.jwt, 'POST', `/databases/${dbA.id}/properties`, { name: 'Rel', type: 'relation', config: { targetDatabaseId: dbB.id, limit: 'many' } });
  const roll = await ok(w.jwt, 'POST', `/databases/${dbA.id}/properties`, { name: 'Roll', type: 'rollup', config: { relationPropertyId: rel.id, targetPropertyId: salary.id, fn: 'sum' } });
  const f = await ok(w.jwt, 'POST', `/databases/${dbA.id}/properties`, { name: 'F', type: 'formula', config: { expression: 'prop("Roll")', resultType: 'number' } });
  // a formula over that formula, and one that mixes in own data, to cover chains
  const g = await ok(w.jwt, 'POST', `/databases/${dbA.id}/properties`, { name: 'G', type: 'formula', config: { expression: 'prop("F") + 1', resultType: 'number' } });
  const plain = await ok(w.jwt, 'POST', `/databases/${dbA.id}/properties`, { name: 'Plain', type: 'number' });
  const h = await ok(w.jwt, 'POST', `/databases/${dbA.id}/properties`, { name: 'H', type: 'formula', config: { expression: 'prop("Plain") * 2', resultType: 'number' } });
  const a1 = await ok(w.jwt, 'POST', `/databases/${dbA.id}/rows`, { title: 'a1', values: { [rel.id]: [b1.id], [plain.id]: 5 } });
  return { owner, w, r, dbA, dbB, salary, b1, rel, roll, f, g, h, plain, a1 };
}

test('formula over a rollup of a database the reader cannot read: not served, not filterable, not sortable (REST, /v1, MCP)', async () => {
  const x = await fixture();
  // the reader really cannot read B, and sees A
  assert.notEqual((await call(x.r.jwt, 'GET', `/databases/${x.dbB.id}`)).status, 200);
  const rowsR = (await ok(x.r.jwt, 'GET', `/databases/${x.dbA.id}/rows`)).items as Json[];
  assert.equal(rowsR.length, 1);
  assert.equal(rowsR[0].values[x.roll.id], 0, 'rollup counts only readable targets');
  // the writer, who can read B, sees the real value
  const rowsW = (await ok(x.w.jwt, 'GET', `/databases/${x.dbA.id}/rows`)).items as Json[];
  assert.equal(rowsW[0].values[x.f.id], 7391.5);
  assert.equal(rowsW[0].values[x.g.id], 7392.5);

  // the leak: the reader gets the writer's value through the formula
  assert.notEqual(rowsR[0].values[x.f.id], 7391.5, 'formula value leaked from B');
  assert.notEqual(rowsR[0].values[x.g.id], 7392.5, 'chained formula value leaked from B');
  // a formula that does not touch the rollup is unchanged
  assert.equal(rowsR[0].values[x.h.id], 10);
  // single row read
  const one = await ok(x.r.jwt, 'GET', `/rows/${x.a1.id}`);
  assert.notEqual(one.values[x.f.id], 7391.5);

  // oracle through filter
  const flt = JSON.stringify({ propertyId: x.f.id, op: 'eq', value: 7391.5 });
  const hit = (await ok(x.r.jwt, 'GET', `/databases/${x.dbA.id}/rows?filter=${encodeURIComponent(flt)}`)).items as Json[];
  assert.equal(hit.length, 0, 'filter on the formula must not match the hidden value');
  // /v1 and MCP
  const tok = await mint(x.r, x.owner.ws, ['databases:read']);
  const v1 = await app.inject({ method: 'POST', url: `/v1/databases/${x.dbA.id}/query`, headers: auth(tok), payload: {} });
  assert.equal(v1.statusCode, 200, v1.body);
  assert.doesNotMatch(v1.body, /7391.5/);
  const v1f = await app.inject({ method: 'POST', url: `/v1/databases/${x.dbA.id}/query`, headers: auth(tok), payload: { filter: { property: 'F', op: 'eq', value: 7391.5 } } });
  assert.equal(v1f.statusCode, 200, v1f.body);
  assert.equal((JSON.parse(v1f.body) as { items: unknown[] }).items.length, 0);
  const m = await mcp(tok, 'query_database', { databaseId: x.dbA.id });
  assert.doesNotMatch(JSON.stringify(m), /7391.5/);
});

test('the writer and a reader who can read the target still see the real formula values, and can filter, sort and sum on them', async () => {
  const x = await fixture();
  const flt = JSON.stringify({ propertyId: x.f.id, op: 'eq', value: 7391.5 });
  for (const who of [x.w.jwt]) {
    const rows = (await ok(who, 'GET', `/databases/${x.dbA.id}/rows?filter=${encodeURIComponent(flt)}`)).items as Json[];
    assert.equal(rows.length, 1);
    assert.equal(rows[0].values[x.f.id], 7391.5);
  }
  // a reader granted the private page that holds B sees them too
  const q = await register('granted');
  await join(x.owner, q, 'editor');
  assert.notEqual((await call(q.jwt, 'GET', `/databases/${x.dbB.id}`)).status, 200);
  await ok(x.w.jwt, 'PUT', `/pages/${x.dbB.pageId}/access/grants`, { userId: q.userId, role: 'viewer' });
  await ok(x.w.jwt, 'PUT', `/pages/${x.b1.id}/access/grants`, { userId: q.userId, role: 'viewer' });
  const rows = (await ok(q.jwt, 'GET', `/databases/${x.dbA.id}/rows?filter=${encodeURIComponent(flt)}`)).items as Json[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0].values[x.f.id], 7391.5);
  assert.equal(rows[0].values[x.g.id], 7392.5);
  const sum = await ok(q.jwt, 'POST', `/databases/${x.dbA.id}/footers`, { footers: { [x.f.id]: 'sum' } });
  assert.equal(sum.values[x.f.id], 7391.5);
});

test('a reader cannot probe the hidden value through sort order, a footer, a view filter, CSV export or the formula preview', async () => {
  const x = await fixture();
  const a2 = await ok(x.w.jwt, 'POST', `/databases/${x.dbA.id}/rows`, { title: 'a2', values: { [x.plain.id]: 1 } });
  const order = async () => {
    const sort = JSON.stringify([{ propertyId: x.f.id, direction: 'desc' }]);
    const items = (await ok(x.r.jwt, 'GET', `/databases/${x.dbA.id}/rows?sort=${encodeURIComponent(sort)}`)).items as Json[];
    return items.map((i) => i.title).join(',');
  };
  const high = await order();
  await ok(x.w.jwt, 'PATCH', `/rows/${x.b1.id}`, { values: { [x.salary.id]: -500 } });
  assert.equal(await order(), high, 'sort order must not depend on the hidden value');
  await ok(x.w.jwt, 'PATCH', `/rows/${x.b1.id}`, { values: { [x.salary.id]: 7391.5 } });
  assert.equal(a2.title, 'a2');

  const sum = await ok(x.r.jwt, 'POST', `/databases/${x.dbA.id}/footers`, { footers: { [x.f.id]: 'sum', [x.h.id]: 'sum' } });
  assert.notEqual(sum.values[x.f.id], 7391.5);
  assert.equal(sum.values[x.h.id], 12, 'a formula that reads no rollup still sums');
  const wsum = await ok(x.w.jwt, 'POST', `/databases/${x.dbA.id}/footers`, { footers: { [x.f.id]: 'sum' } });
  assert.equal(wsum.values[x.f.id], 7391.5);

  // a saved view's filter and groups
  const pick = await ok(x.w.jwt, 'POST', `/databases/${x.dbA.id}/properties`, {
    name: 'Pick',
    type: 'select',
    config: { options: [{ id: '11111111-1111-4111-8111-111111111111', name: 'one', color: 'gray' }] },
  });
  const view = await ok(x.w.jwt, 'POST', `/databases/${x.dbA.id}/views`, {
    name: 'V',
    type: 'table',
    config: { v: 1, filter: { propertyId: x.f.id, op: 'eq', value: 7391.5 }, groupBy: { propertyId: pick.id } },
  });
  const asW = await ok(x.w.jwt, 'GET', `/views/${view.id}/rows`);
  assert.equal(asW.items.length, 1);
  const asR = await ok(x.r.jwt, 'GET', `/views/${view.id}/rows`);
  assert.equal(asR.items.length, 0);
  assert.equal(((asR.groups ?? []) as Json[]).reduce((n, g) => n + (g.count ?? 0), 0), 0);

  // CSV export
  const csv = await app.inject({ method: 'GET', url: `/databases/${x.dbA.id}/export.csv`, headers: auth(x.r.jwt) });
  assert.equal(csv.statusCode, 200, csv.body);
  assert.doesNotMatch(csv.body, /7391.5/);
  const csvW = await app.inject({ method: 'GET', url: `/databases/${x.dbA.id}/export.csv`, headers: auth(x.w.jwt) });
  assert.match(csvW.body, /7391.5/);

  // the formula preview reads the row's other formulas
  const prev = await ok(x.r.jwt, 'POST', `/databases/${x.dbA.id}/formula/validate`, { expression: 'prop("F") + 0', rowId: x.a1.id });
  assert.notEqual(prev.preview, 7391.5);
  const prevW = await ok(x.w.jwt, 'POST', `/databases/${x.dbA.id}/formula/validate`, { expression: 'prop("F") + 0', rowId: x.a1.id });
  assert.equal(prevW.preview, 7391.5);
  // and a formula that reads no live formula is previewed from storage as before
  const prevH = await ok(x.r.jwt, 'POST', `/databases/${x.dbA.id}/formula/validate`, { expression: 'prop("H") + 1', rowId: x.a1.id });
  assert.equal(prevH.preview, 11);
});

test('planLiveFormulas: which formulas are evaluated for the reader, in dependency order', () => {
  const mk = (id: string, name: string, type: string, config: unknown = {}) =>
    ({ id, name, type, config, databaseId: 'd', workspaceId: 'w', position: id, createdAt: new Date(0) }) as any;
  const props = [
    mk('rel', 'Rel', 'relation', { targetDatabaseId: 'x' }),
    mk('roll', 'Roll', 'rollup', { relationPropertyId: 'rel', targetPropertyId: 't', fn: 'sum' }),
    mk('lonely', 'Lonely', 'rollup', { fn: 'count' }),
    mk('num', 'Num', 'number'),
    mk('f2', 'F2', 'formula', { expression: 'prop("F1") + 1' }), // listed before its dependency
    mk('f1', 'F1', 'formula', { expression: 'prop("Roll")' }),
    mk('plain', 'Plain', 'formula', { expression: 'prop("Num") * 2' }),
    mk('overPlain', 'OverPlain', 'formula', { expression: 'prop("Plain") + 1' }),
    mk('overLonely', 'OverLonely', 'formula', { expression: 'prop("Lonely")' }),
    mk('stale', 'Stale', 'formula', { expression: 'prop("Num")', stale: true }),
    mk('missing', 'Missing', 'formula', { expression: 'prop("Nope")' }),
    mk('overMissing', 'OverMissing', 'formula', { expression: 'prop("Missing") + 1' }),
    mk('broken', 'Broken', 'formula', { expression: '((' }),
    mk('noexpr', 'NoExpr', 'formula', {}),
    mk('c1', 'C1', 'formula', { expression: 'prop("C2") + prop("Roll")' }),
    mk('c2', 'C2', 'formula', { expression: 'prop("C1")' }),
  ];
  const plan = planLiveFormulas(props);
  const ids = plan.map((f) => f.prop.id);
  assert.ok(ids.indexOf('f1') < ids.indexOf('f2'), 'a formula comes after the formulas it reads');
  for (const id of ['f1', 'f2', 'overLonely', 'stale', 'c1']) assert.ok(ids.includes(id), id);
  for (const id of ['plain', 'overPlain', 'broken', 'noexpr']) assert.ok(!ids.includes(id), id);
  // review 2026-12-21: a formula over a property that no longer exists (a delete that raced a formula create) fails
  // closed: it is evaluated for the reader and its stored value is never used, directly or through another formula.
  for (const id of ['missing', 'overMissing']) assert.ok(ids.includes(id), id);
});

test('hydratePageValues evaluates live formulas of every result type for the reader', () => {
  const mk = (id: string, name: string, type: string, config: unknown = {}) =>
    ({ id, name, type, config, databaseId: 'd', workspaceId: 'w', position: id, createdAt: new Date(0) }) as any;
  const props = [
    mk('rel', 'Rel', 'relation', {}),
    mk('roll', 'Roll', 'rollup', { relationPropertyId: 'rel', targetPropertyId: 't', fn: 'count' }),
    mk('num', 'Num', 'number'),
    mk('due', 'Due', 'date'),
    mk('files', 'Files', 'files'),
    mk('notfiles', 'NotFiles', 'files'),
    mk('n', 'N', 'formula', { expression: 'prop("Roll") + 1', resultType: 'number' }),
    mk('nul', 'Nul', 'formula', { expression: 'if(prop("Roll") > 5, 1, prop("Num"))', resultType: 'number' }),
    mk('d', 'D', 'formula', { expression: 'dateAdd(prop("Due"), prop("Roll"), "days")', resultType: 'date' }),
    mk('err', 'Err', 'formula', { expression: 'prop("Roll") / 0', resultType: 'number' }),
    mk('sel', 'Sel', 'select', { options: [{ id: 'o1', name: 'One' }] }),
    mk('sel2', 'Sel2', 'select', {}),
    mk('sel3', 'Sel3', 'select', { options: [] }),
    mk('multi', 'Multi', 'multi_select', { options: [{ id: 'm1', name: 'M one' }] }),
    mk('multi2', 'Multi2', 'multi_select', {}),
    mk('multi3', 'Multi3', 'multi_select', {}),
    mk('pick', 'Pick', 'formula', { expression: 'if(prop("Roll") < 5, prop("Sel") + "/" + prop("Sel2") + "/" + prop("Sel3"), "")', resultType: 'string' }),
    mk('mlist', 'MList', 'formula', { expression: 'if(prop("Roll") < 5, prop("Multi") + prop("Multi2") + prop("Multi3"), prop("Multi"))', resultType: 'list' }),
    mk('lst', 'Lst', 'formula', { expression: 'if(prop("Roll") < 5, prop("Files"), prop("NotFiles"))', resultType: 'list' }),
    mk('lst2', 'Lst2', 'formula', { expression: 'if(prop("Roll") < 5, prop("NotFiles"), prop("Files"))', resultType: 'list' }),
  ];
  const page = { id: 'p', workspaceId: 'w', databaseId: 'd', title: 't', icon: null, position: 'a', createdBy: null, createdAt: new Date(0), updatedBy: null, updatedAt: new Date(0) } as any;
  const ctx = { targetPagesById: new Map(), targetPropsById: new Map(), targetValuesByKey: new Map(), shownNames: new Map() };
  const stored = new Map<string, unknown>([
    ['p:files', [{ name: 'a.txt' }, { nope: 1 }, null, 'x']],
    ['p:notfiles', 'bad'],
    ['p:sel', 'o1'],
    ['p:sel2', 'zz'],
    ['p:sel3', 7],
    ['p:multi', ['m1', 5]],
    ['p:multi2', ['raw']],
    ['p:multi3', 'bad'],
    ['p:due', { start: '2026-01-01' }],
  ]);
  const values = hydratePageValues(props, page, stored, ctx, liveFormulaState(props));
  assert.equal(values.n, 1);
  assert.equal(values.nul, null);
  assert.equal(typeof values.d, 'string');
  assert.equal(values.d, '2026-01-01T00:00:00.000Z');
  assert.equal(typeof (values.err as { error: unknown }).error, 'string');
  assert.deepEqual(values.lst, ['a.txt']);
  assert.deepEqual(values.lst2, []);
  assert.ok(typeof values.pick === 'string' || values.pick === null || typeof (values.pick as any).error === 'string');
  assert.ok(Array.isArray(values.mlist) || typeof (values.mlist as any).error === 'string');
  assert.equal(liveFormulaState([props[0]]), null);
});

// ---- round 2: a hidden target database reached through a granted row page, and rollups over formula targets ----

test('a reader granted only a ROW page of the hidden database still gets no formula value from it (filter, sort, footer)', async () => {
  const x = await fixture();
  const q = await register('rowgrant');
  await join(x.owner, q, 'editor');
  await ok(x.w.jwt, 'PUT', `/pages/${x.b1.id}/access/grants`, { userId: q.userId, role: 'viewer' });
  // the database itself (host page, schema) is still hidden from q
  assert.notEqual((await call(q.jwt, 'GET', `/databases/${x.dbB.id}`)).status, 200);
  const flt = JSON.stringify({ propertyId: x.f.id, op: 'eq', value: 7391.5 });
  const hit = (await ok(q.jwt, 'GET', `/databases/${x.dbA.id}/rows?filter=${encodeURIComponent(flt)}`)).items as Json[];
  assert.equal(hit.length, 0, 'filter must not match through a granted row page');
  const sum = await ok(q.jwt, 'POST', `/databases/${x.dbA.id}/footers`, { footers: { [x.f.id]: 'sum' } });
  assert.notEqual(sum.values[x.f.id], 7391.5);
  const rows = (await ok(q.jwt, 'GET', `/databases/${x.dbA.id}/rows`)).items as Json[];
  assert.notEqual(rows[0].values[x.f.id], 7391.5);
});

/** C (private to W, Salary 7391.5) <- B (workspace-visible: relation, rollup, formula T) <- A (relation to B, rollup over T, formulas). */
async function chainFixture() {
  const owner = await register('owner2');
  const w = await register('writer2');
  const r = await register('reader2');
  await join(owner, w, 'editor');
  await join(owner, r, 'admin');
  const priv = await ok(w.jwt, 'POST', `/workspaces/${owner.ws}/pages`, { title: 'W private', visibility: 'private' });
  const dbC = await ok(w.jwt, 'POST', `/workspaces/${owner.ws}/databases`, { name: 'C private', parentId: priv.id });
  const dbB = await ok(w.jwt, 'POST', `/workspaces/${owner.ws}/databases`, { name: 'B shared' });
  const dbA = await ok(w.jwt, 'POST', `/workspaces/${owner.ws}/databases`, { name: 'A shared' });
  const addP = (db: string, payload: Json) => ok(w.jwt, 'POST', `/databases/${db}/properties`, payload);
  const salary = await addP(dbC.id, { name: 'Salary', type: 'number' });
  const c1 = await ok(w.jwt, 'POST', `/databases/${dbC.id}/rows`, { title: 'c1', values: { [salary.id]: 7391.5 } });
  const relBC = await addP(dbB.id, { name: 'RelC', type: 'relation', config: { targetDatabaseId: dbC.id, limit: 'many' } });
  await addP(dbB.id, { name: 'RollC', type: 'rollup', config: { relationPropertyId: relBC.id, targetPropertyId: salary.id, fn: 'sum' } });
  const t = await addP(dbB.id, { name: 'T', type: 'formula', config: { expression: 'prop("RollC")', resultType: 'number' } });
  const b1 = await ok(w.jwt, 'POST', `/databases/${dbB.id}/rows`, { title: 'b1', values: { [relBC.id]: [c1.id] } });
  const relAB = await addP(dbA.id, { name: 'RelB', type: 'relation', config: { targetDatabaseId: dbB.id, limit: 'many' } });
  const rollAB = await addP(dbA.id, { name: 'RollB', type: 'rollup', config: { relationPropertyId: relAB.id, targetPropertyId: t.id, fn: 'sum' } });
  const f = await addP(dbA.id, { name: 'F', type: 'formula', config: { expression: 'prop("RollB")', resultType: 'number' } });
  const a1 = await ok(w.jwt, 'POST', `/databases/${dbA.id}/rows`, { title: 'a1', values: { [relAB.id]: [b1.id] } });
  return { owner, w, r, dbA, dbB, dbC, salary, c1, t, f, rollAB, a1, b1 };
}

test('two-level chain: a rollup over a formula that reads a hidden database leaks nothing on any read path', async () => {
  const x = await chainFixture();
  const SECRET = /7391\.5/;
  // the writer sees the real value everywhere
  const wRows = (await ok(x.w.jwt, 'GET', `/databases/${x.dbA.id}/rows`)).items as Json[];
  assert.equal(wRows[0].values[x.f.id], 7391.5);
  assert.equal(wRows[0].values[x.rollAB.id], 7391.5);
  // reader can read A and B, not C
  assert.notEqual((await call(x.r.jwt, 'GET', `/databases/${x.dbC.id}`)).status, 200);
  assert.equal((await call(x.r.jwt, 'GET', `/databases/${x.dbB.id}`)).status, 200);
  const rRows = (await ok(x.r.jwt, 'GET', `/databases/${x.dbA.id}/rows`)).items as Json[];
  assert.doesNotMatch(JSON.stringify(rRows), SECRET, 'list');
  assert.doesNotMatch(JSON.stringify(await ok(x.r.jwt, 'GET', `/rows/${x.a1.id}`)), SECRET, 'single row');
  // the intermediate database too
  assert.doesNotMatch(JSON.stringify((await ok(x.r.jwt, 'GET', `/databases/${x.dbB.id}/rows`)).items), SECRET, 'B rows');
  // filter / sort / footer / saved view
  const flt = JSON.stringify({ propertyId: x.f.id, op: 'eq', value: 7391.5 });
  assert.equal(((await ok(x.r.jwt, 'GET', `/databases/${x.dbA.id}/rows?filter=${encodeURIComponent(flt)}`)).items as Json[]).length, 0);
  const sum = await ok(x.r.jwt, 'POST', `/databases/${x.dbA.id}/footers`, { footers: { [x.f.id]: 'sum', [x.rollAB.id]: 'sum' } });
  assert.doesNotMatch(JSON.stringify(sum), SECRET, 'footer');
  const view = await ok(x.w.jwt, 'POST', `/databases/${x.dbA.id}/views`, { name: 'V', type: 'table', config: { v: 1, filter: { propertyId: x.f.id, op: 'eq', value: 7391.5 } } });
  assert.equal((await ok(x.w.jwt, 'GET', `/views/${view.id}/rows`)).items.length, 1);
  assert.equal((await ok(x.r.jwt, 'GET', `/views/${view.id}/rows`)).items.length, 0);
  const sorted = async () => {
    const sort = JSON.stringify([{ propertyId: x.f.id, direction: 'desc' }]);
    return ((await ok(x.r.jwt, 'GET', `/databases/${x.dbA.id}/rows?sort=${encodeURIComponent(sort)}`)).items as Json[]).map((i) => i.title).join(',');
  };
  await ok(x.w.jwt, 'POST', `/databases/${x.dbA.id}/rows`, { title: 'a2' });
  const order1 = await sorted();
  await ok(x.w.jwt, 'PATCH', `/rows/${x.c1.id}`, { values: { [x.salary.id]: -9 } });
  assert.equal(await sorted(), order1);
  await ok(x.w.jwt, 'PATCH', `/rows/${x.c1.id}`, { values: { [x.salary.id]: 7391.5 } });
  // CSV and preview
  const csv = await app.inject({ method: 'GET', url: `/databases/${x.dbA.id}/export.csv`, headers: auth(x.r.jwt) });
  assert.doesNotMatch(csv.body, SECRET, 'csv');
  assert.match((await app.inject({ method: 'GET', url: `/databases/${x.dbA.id}/export.csv`, headers: auth(x.w.jwt) })).body, SECRET);
  const prev = await ok(x.r.jwt, 'POST', `/databases/${x.dbA.id}/formula/validate`, { expression: 'prop("RollB") + 0', rowId: x.a1.id });
  assert.notEqual(prev.preview, 7391.5);
  assert.equal((await ok(x.w.jwt, 'POST', `/databases/${x.dbA.id}/formula/validate`, { expression: 'prop("RollB") + 0', rowId: x.a1.id })).preview, 7391.5);
  // /v1 and MCP
  const tok = await mint(x.r, x.owner.ws, ['databases:read']);
  const v1 = await app.inject({ method: 'POST', url: `/v1/databases/${x.dbA.id}/query`, headers: auth(tok), payload: {} });
  assert.doesNotMatch(v1.body, SECRET, 'v1');
  const v1f = await app.inject({ method: 'POST', url: `/v1/databases/${x.dbA.id}/query`, headers: auth(tok), payload: { filter: { property: 'F', op: 'eq', value: 7391.5 } } });
  assert.equal((JSON.parse(v1f.body) as { items: unknown[] }).items.length, 0);
  assert.doesNotMatch(JSON.stringify(await mcp(tok, 'query_database', { databaseId: x.dbA.id })), SECRET, 'mcp');
  // a reader who can read C gets the real value through the whole chain, filter included
  const q = await register('chainreader');
  await join(x.owner, q, 'editor');
  await ok(x.w.jwt, 'PUT', `/pages/${x.dbC.pageId}/access/grants`, { userId: q.userId, role: 'viewer' });
  await ok(x.w.jwt, 'PUT', `/pages/${x.c1.id}/access/grants`, { userId: q.userId, role: 'viewer' });
  const qRows = (await ok(q.jwt, 'GET', `/databases/${x.dbA.id}/rows?filter=${encodeURIComponent(flt)}`)).items as Json[];
  assert.equal(qRows.length, 1);
  assert.equal(qRows[0].values[x.f.id], 7391.5);
});

test('a rollup/formula cycle across databases ends at the depth limit: no error, nothing leaked, stored value refused', async () => {
  const owner = await register('owner3');
  const w = await register('writer3');
  const r = await register('reader3');
  await join(owner, w, 'editor');
  await join(owner, r, 'admin');
  const mk = (name: string) => ok(w.jwt, 'POST', `/workspaces/${owner.ws}/databases`, { name });
  const [dbA, dbB] = [await mk('cycA'), await mk('cycB')];
  const add = (db: string, payload: Json) => ok(w.jwt, 'POST', `/databases/${db}/properties`, payload);
  const num = await add(dbA.id, { name: 'N', type: 'number' });
  const relAB = await add(dbA.id, { name: 'RelB', type: 'relation', config: { targetDatabaseId: dbB.id, limit: 'many' } });
  const relBA = await add(dbB.id, { name: 'RelA', type: 'relation', config: { targetDatabaseId: dbA.id, limit: 'many' } });
  const fa = await add(dbA.id, { name: 'FA', type: 'formula', config: { expression: 'prop("N")', resultType: 'number' } });
  const rollBA = await add(dbB.id, { name: 'RollA', type: 'rollup', config: { relationPropertyId: relBA.id, targetPropertyId: fa.id, fn: 'sum' } });
  const t = await add(dbB.id, { name: 'T', type: 'formula', config: { expression: 'prop("RollA") + 1', resultType: 'number' } });
  const rollAB = await add(dbA.id, { name: 'RollB', type: 'rollup', config: { relationPropertyId: relAB.id, targetPropertyId: t.id, fn: 'sum' } });
  await ok(w.jwt, 'PATCH', `/databases/${dbA.id}/properties/${fa.id}`, { config: { expression: 'prop("N") + prop("RollB")', resultType: 'number' } });
  const a1 = await ok(w.jwt, 'POST', `/databases/${dbA.id}/rows`, { title: 'a1', values: { [num.id]: 5 } });
  const b1 = await ok(w.jwt, 'POST', `/databases/${dbB.id}/rows`, { title: 'b1', values: { [relBA.id]: [a1.id] } });
  await ok(w.jwt, 'PATCH', `/rows/${a1.id}`, { values: { [relAB.id]: [b1.id] } });
  for (const who of [w.jwt, r.jwt]) {
    const flt = JSON.stringify({ propertyId: fa.id, op: 'gt', value: 0 });
    const sort = JSON.stringify([{ propertyId: fa.id, direction: 'asc' }]);
    const rows = (await ok(who, 'GET', `/databases/${dbA.id}/rows?filter=${encodeURIComponent(flt)}&sort=${encodeURIComponent(sort)}`)).items as Json[];
    assert.ok(rows.length <= 1);
    await ok(who, 'POST', `/databases/${dbA.id}/footers`, { footers: { [fa.id]: 'sum', [rollAB.id]: 'sum' } });
    await ok(who, 'GET', `/databases/${dbB.id}/rows`);
  }
  void rollBA;
});

// Pen test 2026-12-21 (risk batch, tier 2): the stored-value guard follows the rollup's current settings, so changing
// the settings of a rollup that a formula reads would leave the writer's hidden value stored behind a guard that no
// longer names its source. A reader who could edit A recovered B's 7391.5 from a footer and a filter that way.
test('a rollup that a formula reads cannot be repointed, so its hidden source value stays unreachable', async () => {
  const x = await fixture();
  const self = await ok(x.r.jwt, 'POST', `/databases/${x.dbA.id}/properties`, { name: 'Self', type: 'relation', config: { targetDatabaseId: x.dbA.id, limit: 'many' } });
  const patch = await call(x.r.jwt, 'PATCH', `/databases/${x.dbA.id}/properties/${x.roll.id}`, { config: { relationPropertyId: self.id, targetPropertyId: null, fn: 'count' } });
  assert.equal(patch.status, 400, JSON.stringify(patch.body));
  assert.match(String(patch.body.error), /referenced by formula/);
  // the fn alone is a change too
  const fnOnly = await call(x.w.jwt, 'PATCH', `/databases/${x.dbA.id}/properties/${x.roll.id}`, { config: { relationPropertyId: x.rel.id, targetPropertyId: x.salary.id, fn: 'max' } });
  assert.equal(fnOnly.status, 400, JSON.stringify(fnOnly.body));
  // the same settings again are not a change
  const same = await call(x.w.jwt, 'PATCH', `/databases/${x.dbA.id}/properties/${x.roll.id}`, { config: { relationPropertyId: x.rel.id, targetPropertyId: x.salary.id, fn: 'sum' } });
  assert.equal(same.status, 200, JSON.stringify(same.body));

  const flt = JSON.stringify({ propertyId: x.f.id, op: 'gt', value: 7000 });
  const hit = (await ok(x.r.jwt, 'GET', `/databases/${x.dbA.id}/rows?filter=${encodeURIComponent(flt)}`)).items as Json[];
  assert.equal(hit.length, 0);
  const sum = await ok(x.r.jwt, 'POST', `/databases/${x.dbA.id}/footers`, { footers: { [x.f.id]: 'sum', [x.g.id]: 'max' } });
  assert.notEqual(sum.values[x.f.id], 7391.5);
  assert.notEqual(sum.values[x.g.id], 7392.5);
});

test('rollup settings are checked on change as on create; an unreferenced rollup can still be repointed', async () => {
  const x = await fixture();
  const roll2 = await ok(x.w.jwt, 'POST', `/databases/${x.dbA.id}/properties`, { name: 'Roll2', type: 'rollup', config: { relationPropertyId: x.rel.id, targetPropertyId: x.salary.id, fn: 'sum' } });
  const badRel = await call(x.w.jwt, 'PATCH', `/databases/${x.dbA.id}/properties/${roll2.id}`, { config: { relationPropertyId: '00000000-0000-4000-8000-000000000000', targetPropertyId: null, fn: 'count' } });
  assert.equal(badRel.status, 400);
  assert.match(String(badRel.body.error), /relationPropertyId/);
  const badTarget = await call(x.w.jwt, 'PATCH', `/databases/${x.dbA.id}/properties/${roll2.id}`, { config: { relationPropertyId: x.rel.id, targetPropertyId: x.plain.id, fn: 'sum' } });
  assert.equal(badTarget.status, 400);
  assert.match(String(badTarget.body.error), /targetPropertyId/);
  const fine = await call(x.w.jwt, 'PATCH', `/databases/${x.dbA.id}/properties/${roll2.id}`, { config: { relationPropertyId: x.rel.id, targetPropertyId: null, fn: 'count' } });
  assert.equal(fine.status, 200, JSON.stringify(fine.body));
});

// review of the pen-test fix (2026-12-21): a property change checked formula references BEFORE it took the database
// page lock, so a formula create queued ahead of it could commit in between and leave a formula over a property that
// was then deleted or changed. These tests queue the two writes behind a lock held by a superuser transaction, in a
// known order (each waits until the previous one is seen waiting), then release it.

/** Waits until `n` other backends of this database wait for a lock (bounded; fails the test when never reached). */
async function lockWaiters(n: number): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const c = new pg.Client(SUPER_CFG);
    await c.connect();
    try {
      const r = await c.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`,
      );
      if ((r.rows[0] as { n: number }).n >= n) return;
    } finally {
      await c.end();
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`never saw ${n} lock waiters`);
}

/** Holds the row lock on `pageId` (the database page every property write locks) until `release` is called. */
async function holdPage(pageId: string) {
  const c = new pg.Client(SUPER_CFG);
  await c.connect();
  await c.query('BEGIN');
  await c.query('SELECT id FROM pages WHERE id = $1 FOR UPDATE', [pageId]);
  return { release: async () => { await c.query('COMMIT'); await c.end(); } };
}

test('a property delete re-checks formula references after the lock: a formula create that committed first wins, the delete is refused', async () => {
  const x = await fixture();
  const roll2 = await ok(x.w.jwt, 'POST', `/databases/${x.dbA.id}/properties`, { name: 'Roll2', type: 'rollup', config: { relationPropertyId: x.rel.id, targetPropertyId: x.salary.id, fn: 'sum' } });
  const held = await holdPage(x.dbA.pageId);
  const create = call(x.w.jwt, 'POST', `/databases/${x.dbA.id}/properties`, { name: 'K', type: 'formula', config: { expression: 'prop("Roll2")', resultType: 'number' } });
  await lockWaiters(1);
  const del = call(x.r.jwt, 'DELETE', `/databases/${x.dbA.id}/properties/${roll2.id}`);
  await lockWaiters(2);
  await held.release();
  const [c, d] = await Promise.all([create, del]);
  assert.ok(c.status === 200 || c.status === 201, JSON.stringify(c.body));
  assert.equal(d.status, 400, JSON.stringify(d.body));
  assert.match(String(d.body.error), /referenced by formula K/);
  const props = (await ok(x.w.jwt, 'GET', `/databases/${x.dbA.id}`)).properties as Json[];
  assert.ok(props.some((p) => p.id === roll2.id), 'the rollup the formula reads is still there');
});

test('a rollup settings change re-reads the property after the lock: a rename and a formula create that committed first make it refused', async () => {
  const x = await fixture();
  const roll2 = await ok(x.w.jwt, 'POST', `/databases/${x.dbA.id}/properties`, { name: 'Roll2', type: 'rollup', config: { relationPropertyId: x.rel.id, targetPropertyId: x.salary.id, fn: 'sum' } });
  const held = await holdPage(x.dbA.pageId);
  const rename = call(x.w.jwt, 'PATCH', `/databases/${x.dbA.id}/properties/${roll2.id}`, { name: 'S' });
  await lockWaiters(1);
  const create = call(x.w.jwt, 'POST', `/databases/${x.dbA.id}/properties`, { name: 'K', type: 'formula', config: { expression: 'prop("S")', resultType: 'number' } });
  await lockWaiters(2);
  const repoint = call(x.r.jwt, 'PATCH', `/databases/${x.dbA.id}/properties/${roll2.id}`, { config: { relationPropertyId: x.rel.id, targetPropertyId: null, fn: 'count' } });
  await lockWaiters(3);
  await held.release();
  const [rn, c, rp] = await Promise.all([rename, create, repoint]);
  assert.equal(rn.status, 200, JSON.stringify(rn.body));
  assert.ok(c.status === 200 || c.status === 201, JSON.stringify(c.body));
  assert.equal(rp.status, 400, JSON.stringify(rp.body));
  assert.match(String(rp.body.error), /referenced by formula K/);
});

test('fail closed: a formula over a property that is gone (rollup row deleted underneath it) never serves its stored value', async () => {
  const x = await fixture();
  const c = new pg.Client(SUPER_CFG);
  await c.connect();
  try {
    await c.query('DELETE FROM database_properties WHERE id = $1', [x.roll.id]); // the state the old race could leave
  } finally {
    await c.end();
  }
  const flt = JSON.stringify({ propertyId: x.f.id, op: 'gt', value: 7000 });
  const hit = (await ok(x.r.jwt, 'GET', `/databases/${x.dbA.id}/rows?filter=${encodeURIComponent(flt)}`)).items as Json[];
  assert.equal(hit.length, 0, 'the filter does not match the stored hidden value');
  const sum = await ok(x.r.jwt, 'POST', `/databases/${x.dbA.id}/footers`, { footers: { [x.f.id]: 'sum', [x.g.id]: 'max' } });
  assert.notEqual(sum.values[x.f.id], 7391.5);
  assert.notEqual(sum.values[x.g.id], 7392.5);
  const rows = (await ok(x.r.jwt, 'GET', `/databases/${x.dbA.id}/rows`)).items as Json[];
  assert.notEqual(rows[0].values[x.f.id], 7391.5, 'nor the row read');
});

test('fail closed: a count rollup whose relation was deleted guards the formula over it (stored count of hidden links not used)', async () => {
  const x = await fixture();
  await ok(x.w.jwt, 'POST', `/databases/${x.dbA.id}/properties`, { name: 'Cnt', type: 'rollup', config: { relationPropertyId: x.rel.id, targetPropertyId: null, fn: 'count' } });
  const k = await ok(x.w.jwt, 'POST', `/databases/${x.dbA.id}/properties`, { name: 'K', type: 'formula', config: { expression: 'prop("Cnt") * 1000', resultType: 'number' } });
  const before = (await ok(x.w.jwt, 'GET', `/databases/${x.dbA.id}/rows`)).items as Json[];
  assert.equal(before[0].values[k.id], 1000, 'the writer stored 1 hidden link');
  // Rel is read by rollups, not by name in a formula, so deleting it is allowed; the rollup's relation is then gone.
  await ok(x.w.jwt, 'DELETE', `/databases/${x.dbA.id}/properties/${x.rel.id}`);
  const flt = JSON.stringify({ propertyId: k.id, op: 'eq', value: 1000 });
  const hit = (await ok(x.r.jwt, 'GET', `/databases/${x.dbA.id}/rows?filter=${encodeURIComponent(flt)}`)).items as Json[];
  assert.equal(hit.length, 0, 'the stored count is not filterable');
  const sum = await ok(x.r.jwt, 'POST', `/databases/${x.dbA.id}/footers`, { footers: { [k.id]: 'sum' } });
  assert.notEqual(sum.values[k.id], 1000);
});
