// Stream S6 — database formulas, phone/autonumber properties, CSV import/export,
// and the inline `databaseView` block. Integration tests against the real test DB.
//
// Covers:
//   - phone property (validation, roles, cross-tenant, unauthenticated)
//   - autonumber (atomic per-database counter, backfill, no reuse, read-only cells)
//   - formula (create/update, recompute on dependency change, per-cell errors,
//     division by zero, cycles, hostile input, length/depth limits, sort/filter
//     on a formula column, the validate endpoint)
//   - CSV export (RFC 4180 quoting, formula-injection guard, headers, roles)
//   - CSV import (dryRun, mapping to existing/new properties, new select options,
//     row-level validation errors, all-or-nothing, size cap, roles)
//   - databaseView block sanitiser (UUID attrs only) and create-database-as-child-page

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import type { Role } from '../src/permissions.ts';
import { ensureRls } from './helpers/rls.ts';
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

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

interface Actor {
  userId: string;
  email: string;
  token: string;
  workspaceId: string;
}

async function registerActor(app: App, label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `s6-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `S6 ${label}` },
  });
  assert.equal(reg.statusCode, 200, `register ${label}: ${reg.body}`);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const wsRes = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) });
  assert.equal(wsRes.statusCode, 200);
  const workspaces = JSON.parse(wsRes.body) as Array<{ id: string }>;
  return {
    userId: body.user.id,
    email,
    token: body.accessToken,
    workspaceId: workspaces[0].id,
  };
}

async function inviteAndAccept(app: App, inviter: Actor, workspaceId: string, invitee: Actor, role: Role): Promise<void> {
  const inv = await app.inject({
    method: 'POST',
    url: '/invites',
    headers: auth(inviter.token),
    payload: { workspaceId, email: invitee.email, role },
  });
  assert.equal(inv.statusCode, 200, `invite ${role}: ${inv.body}`);
  const token = await mailedInviteToken(inv);
  const acc = await app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: auth(invitee.token),
    payload: { token },
  });
  assert.equal(acc.statusCode, 200, `accept ${role}: ${acc.body}`);
}

interface DbResponse {
  id: string;
  pageId: string;
  properties: Array<{ id: string; name: string; type: string; config: Record<string, unknown> }>;
}
interface RowResponse {
  id: string;
  title: string;
  values: Record<string, unknown>;
}

async function createDb(app: App, actor: Actor, name: string, parentId?: string): Promise<DbResponse> {
  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${actor.workspaceId}/databases`,
    headers: auth(actor.token),
    payload: { name, ...(parentId ? { parentId } : {}) },
  });
  assert.equal(res.statusCode, 200, `createDb ${name}: ${res.body}`);
  return JSON.parse(res.body) as DbResponse;
}

async function createProp(app: App, actor: Actor, dbId: string, payload: Record<string, unknown>) {
  const res = await app.inject({
    method: 'POST',
    url: `/databases/${dbId}/properties`,
    headers: auth(actor.token),
    payload,
  });
  return { status: res.statusCode, body: JSON.parse(res.body) as Record<string, unknown> };
}

async function createRow(app: App, actor: Actor, dbId: string, payload: Record<string, unknown>): Promise<RowResponse> {
  const res = await app.inject({
    method: 'POST',
    url: `/databases/${dbId}/rows`,
    headers: auth(actor.token),
    payload,
  });
  assert.equal(res.statusCode, 200, `createRow: ${res.body}`);
  return JSON.parse(res.body) as RowResponse;
}

async function updateRow(app: App, actor: Actor, rowId: string, payload: Record<string, unknown>) {
  const res = await app.inject({
    method: 'PATCH',
    url: `/rows/${rowId}`,
    headers: auth(actor.token),
    payload,
  });
  return { status: res.statusCode, body: JSON.parse(res.body) as Record<string, unknown> };
}

async function listRows(app: App, actor: Actor, dbId: string, qs = ''): Promise<RowResponse[]> {
  const res = await app.inject({
    method: 'GET',
    url: `/databases/${dbId}/rows?limit=100${qs}`,
    headers: auth(actor.token),
  });
  assert.equal(res.statusCode, 200, `listRows: ${res.body}`);
  return (JSON.parse(res.body) as { items: RowResponse[] }).items;
}

async function createPage(app: App, actor: Actor, title: string): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(actor.token),
    payload: { workspaceId: actor.workspaceId, title },
  });
  assert.equal(res.statusCode, 200, `createPage: ${res.body}`);
  return (JSON.parse(res.body) as { id: string }).id;
}

let app: App;
let superC: pg.Client;
let owner: Actor;
let editor: Actor;
let viewer: Actor;
let commenter: Actor;
let outsider: Actor;

before(async () => {
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  const migrationSql = fs.readFileSync(
    new URL('../prisma/migrations/20261121040000_database_s6/migration.sql', import.meta.url),
    'utf8',
  );
  const fixMigrationSql = fs.readFileSync(
    new URL('../prisma/migrations/20261121060000_import_idempotency/migration.sql', import.meta.url),
    'utf8',
  );
  await superC.query(migrationSql);
  await superC.query(fixMigrationSql);
  await ensureRls(superC);

  app = buildApp();
  await app.ready();

  owner = await registerActor(app, 'owner');
  editor = await registerActor(app, 'editor');
  viewer = await registerActor(app, 'viewer');
  commenter = await registerActor(app, 'commenter');
  outsider = await registerActor(app, 'outsider');

  await inviteAndAccept(app, owner, owner.workspaceId, editor, 'editor');
  await inviteAndAccept(app, owner, owner.workspaceId, viewer, 'viewer');
  await inviteAndAccept(app, owner, owner.workspaceId, commenter, 'commenter');
  // Invitees act inside the owner's workspace, so the role checks below see shared content.
  for (const a of [editor, viewer, commenter]) a.workspaceId = owner.workspaceId;
});

after(async () => {
  await app?.close();
  await superC?.end();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
});

// ---------------------------------------------------------------------------
// phone
// ---------------------------------------------------------------------------

test('phone property: create, validate, store, roles, cross-tenant', async () => {
  const db = await createDb(app, editor, 'S6 Phones');
  const created = await createProp(app, editor, db.id, { name: 'Phone', type: 'phone' });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const phoneId = (created.body as { id: string }).id;

  // Valid values (loose international format).
  for (const v of ['+1 (415) 555-0132', '4155550132', '+44 20 7946 0958', '00-31-555-0100']) {
    const row = await createRow(app, editor, db.id, { title: `p ${v}`, values: { [phoneId]: v } });
    assert.equal(row.values[phoneId], v, `stored ${v}`);
  }

  // Invalid values are rejected with 400.
  const bad = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/rows`,
    headers: auth(editor.token),
    payload: { title: 'bad', values: { [phoneId]: 'not a phone!!' } },
  });
  assert.equal(bad.statusCode, 400, bad.body);

  const tooLong = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/rows`,
    headers: auth(editor.token),
    payload: { title: 'long', values: { [phoneId]: `1${'2'.repeat(49)}` } },
  });
  assert.equal(tooLong.statusCode, 400, tooLong.body);

  // One digit only is rejected.
  const oneDigit = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/rows`,
    headers: auth(editor.token),
    payload: { title: 'one', values: { [phoneId]: '5' } },
  });
  assert.equal(oneDigit.statusCode, 400, oneDigit.body);

  // Non-string is rejected.
  const num = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/rows`,
    headers: auth(editor.token),
    payload: { title: 'num', values: { [phoneId]: 4155550132 } },
  });
  assert.equal(num.statusCode, 400, num.body);

  // viewer cannot create a property; commenter cannot write rows.
  const vCreate = await createProp(app, viewer, db.id, { name: 'P2', type: 'phone' });
  assert.equal(vCreate.status, 403, JSON.stringify(vCreate.body));
  const cRow = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/rows`,
    headers: auth(commenter.token),
    payload: { title: 'c', values: {} },
  });
  assert.equal(cRow.statusCode, 403, cRow.body);

  // Cross-tenant: outsider cannot read the database at all.
  const cross = await app.inject({ method: 'GET', url: `/databases/${db.id}`, headers: auth(outsider.token) });
  assert.equal(cross.statusCode, 404, cross.body);

  // Unauthenticated.
  const anon = await app.inject({ method: 'GET', url: `/databases/${db.id}/rows` });
  assert.equal(anon.statusCode, 401, anon.body);
});

// ---------------------------------------------------------------------------
// autonumber
// ---------------------------------------------------------------------------

test('autonumber: sequential ids, backfill in creation order, no reuse, read-only', async () => {
  const db = await createDb(app, editor, 'S6 Autos');
  const prop = await createProp(app, editor, db.id, { name: 'ID', type: 'autonumber', config: { prefix: 'T-' } });
  assert.equal(prop.status, 200, JSON.stringify(prop.body));
  const autoId = (prop.body as { id: string }).id;

  const r1 = await createRow(app, editor, db.id, { title: 'first' });
  const r2 = await createRow(app, editor, db.id, { title: 'second' });
  assert.equal(r1.values[autoId], 1);
  assert.equal(r2.values[autoId], 2);

  // Values are never reused after a delete.
  const del = await app.inject({ method: 'DELETE', url: `/rows/${r2.id}`, headers: auth(editor.token) });
  assert.equal(del.statusCode, 200, del.body);
  const r3 = await createRow(app, editor, db.id, { title: 'third' });
  assert.equal(r3.values[autoId], 3, 'counter must not reuse 2');

  // Read-only: a cell write to an autonumber property is refused.
  const patch = await updateRow(app, editor, r1.id, { values: { [autoId]: 99 } });
  assert.equal(patch.status, 400, JSON.stringify(patch.body));

  // Backfill: rows created BEFORE the property get numbers in creation order.
  const db2 = await createDb(app, editor, 'S6 Auto Backfill');
  const b1 = await createRow(app, editor, db2.id, { title: 'b1' });
  const b2 = await createRow(app, editor, db2.id, { title: 'b2' });
  const b3 = await createRow(app, editor, db2.id, { title: 'b3' });
  const p2 = await createProp(app, editor, db2.id, { name: 'ID', type: 'autonumber', config: {} });
  assert.equal(p2.status, 200, JSON.stringify(p2.body));
  const autoId2 = (p2.body as { id: string }).id;
  const rows = await listRows(app, editor, db2.id);
  const byTitle = new Map(rows.map((r) => [r.title, r.values[autoId2]]));
  assert.equal(byTitle.get('b1'), 1);
  assert.equal(byTitle.get('b2'), 2);
  assert.equal(byTitle.get('b3'), 3);
  // New rows continue after the backfilled counter.
  const b4 = await createRow(app, editor, db2.id, { title: 'b4' });
  assert.equal(b4.values[autoId2], 4);
  void b1;
  void b2;
  void b3;
});

test('autonumber: config validation and roles', async () => {
  const db = await createDb(app, editor, 'S6 Auto Config');
  // Prefix over 12 chars is rejected.
  const badPrefix = await createProp(app, editor, db.id, {
    name: 'ID',
    type: 'autonumber',
    config: { prefix: 'way-too-long-prefix' },
  });
  assert.equal(badPrefix.status, 400, JSON.stringify(badPrefix.body));

  // viewer cannot create.
  const v = await createProp(app, viewer, db.id, { name: 'ID', type: 'autonumber', config: {} });
  assert.equal(v.status, 403, JSON.stringify(v.body));
});

// ---------------------------------------------------------------------------
// formula
// ---------------------------------------------------------------------------

test('formula: number arithmetic, recompute on dependency change, sort and filter', async () => {
  const db = await createDb(app, editor, 'S6 Formula Math');
  const price = await createProp(app, editor, db.id, { name: 'Price', type: 'number' });
  const qty = await createProp(app, editor, db.id, { name: 'Qty', type: 'number' });
  assert.equal(price.status, 200, JSON.stringify(price.body));
  assert.equal(qty.status, 200, JSON.stringify(qty.body));
  const priceId = (price.body as { id: string }).id;
  const qtyId = (qty.body as { id: string }).id;

  const f = await createProp(app, editor, db.id, {
    name: 'Total',
    type: 'formula',
    config: { expression: 'prop("Price") * prop("Qty")' },
  });
  assert.equal(f.status, 200, JSON.stringify(f.body));
  const fId = (f.body as { id: string }).id;
  assert.equal((f.body as { config: { resultType: string } }).config.resultType, 'number');

  const r1 = await createRow(app, editor, db.id, { title: 'a', values: { [priceId]: 2, [qtyId]: 3 } });
  assert.equal(r1.values[fId], 6);
  const r2 = await createRow(app, editor, db.id, { title: 'b', values: { [priceId]: 10, [qtyId]: 4 } });
  assert.equal(r2.values[fId], 40);

  // Recompute when a dependency changes.
  const up = await updateRow(app, editor, r1.id, { values: { [qtyId]: 5 } });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  assert.equal((up.body as unknown as RowResponse).values[fId], 10);

  // Sorting on the stored formula column.
  const sorted = await listRows(app, editor, db.id, `&sort=${encodeURIComponent(JSON.stringify([{ propertyId: fId, direction: 'asc' }]))}`);
  assert.deepEqual(
    sorted.map((r) => r.title),
    ['a', 'b'],
  );
  const sortedDesc = await listRows(app, editor, db.id, `&sort=${encodeURIComponent(JSON.stringify([{ propertyId: fId, direction: 'desc' }]))}`);
  assert.deepEqual(
    sortedDesc.map((r) => r.title),
    ['b', 'a'],
  );

  // Filtering on the formula column.
  const filtered = await listRows(
    app,
    editor,
    db.id,
    `&filter=${encodeURIComponent(JSON.stringify({ propertyId: fId, op: 'gt', value: 5 }))}`,
  );
  assert.deepEqual(
    filtered.map((r) => r.title),
    ['a', 'b'],
  );
  const filteredStrict = await listRows(
    app,
    editor,
    db.id,
    `&filter=${encodeURIComponent(JSON.stringify({ propertyId: fId, op: 'gt', value: 10 }))}`,
  );
  assert.deepEqual(
    filteredStrict.map((r) => r.title),
    ['b'],
  );
});

test('formula: string, boolean, date and list result types', async () => {
  const db = await createDb(app, editor, 'S6 Formula Types');
  // 'Name' is the database's default title property, so the text property gets its own name.
  const name = await createProp(app, editor, db.id, { name: 'Label', type: 'text' });
  const done = await createProp(app, editor, db.id, { name: 'Done', type: 'checkbox' });
  const tags = await createProp(app, editor, db.id, {
    name: 'Tags',
    type: 'multi_select',
    config: { options: [{ id: crypto.randomUUID(), name: 'x', color: 'blue' }] },
  });
  const due = await createProp(app, editor, db.id, { name: 'Due', type: 'date' });
  assert.equal(name.status, 200);
  assert.equal(done.status, 200);
  assert.equal(tags.status, 200);
  assert.equal(due.status, 200);
  const nameId = (name.body as { id: string }).id;
  const doneId = (done.body as { id: string }).id;
  const dueId = (due.body as { id: string }).id;

  const upper = await createProp(app, editor, db.id, {
    name: 'Upper',
    type: 'formula',
    config: { expression: 'upper(prop("Label"))' },
  });
  assert.equal(upper.status, 200, JSON.stringify(upper.body));
  assert.equal((upper.body as { config: { resultType: string } }).config.resultType, 'string');

  const flag = await createProp(app, editor, db.id, {
    name: 'Flag',
    type: 'formula',
    config: { expression: 'if(prop("Done"), 1, 0) + 1' },
  });
  assert.equal(flag.status, 200, JSON.stringify(flag.body));

  const dueNextMonth = await createProp(app, editor, db.id, {
    name: 'DueNext',
    type: 'formula',
    config: { expression: 'dateAdd(prop("Due"), 1, "months")' },
  });
  assert.equal(dueNextMonth.status, 200, JSON.stringify(dueNextMonth.body));
  assert.equal((dueNextMonth.body as { config: { resultType: string } }).config.resultType, 'date');

  const tagCount = await createProp(app, editor, db.id, {
    name: 'TagCount',
    type: 'formula',
    config: { expression: 'length(prop("Tags"))' },
  });
  assert.equal(tagCount.status, 200, JSON.stringify(tagCount.body));
  assert.equal((tagCount.body as { config: { resultType: string } }).config.resultType, 'number');

  const tagList = await createProp(app, editor, db.id, {
    name: 'TagList',
    type: 'formula',
    config: { expression: 'prop("Tags")' },
  });
  assert.equal(tagList.status, 200, JSON.stringify(tagList.body));
  assert.equal((tagList.body as { config: { resultType: string } }).config.resultType, 'list');

  const row = await createRow(app, editor, db.id, {
    title: 'r',
    values: { [nameId]: 'hello', [doneId]: true, [dueId]: { start: '2026-01-15' } },
  });
  assert.equal(row.values[(upper.body as { id: string }).id], 'HELLO');
  assert.equal(row.values[(flag.body as { id: string }).id], 2);
  const dueNextVal = row.values[(dueNextMonth.body as { id: string }).id];
  assert.equal(typeof dueNextVal, 'string');
  assert.ok(String(dueNextVal).startsWith('2026-02-15'), `dateAdd months: ${dueNextVal}`);
  assert.deepEqual(row.values[(tagList.body as { id: string }).id], []);
  assert.equal(row.values[(tagCount.body as { id: string }).id], 0);

  // A list has no order: sorting by it is refused, sorting by the text beside it works.
  for (const [prop, status] of [[tagList, 400], [upper, 200]] as const) {
    const sort = encodeURIComponent(JSON.stringify([{ propertyId: (prop.body as { id: string }).id, direction: 'asc' }]));
    const res = await app.inject({ method: 'GET', url: `/databases/${db.id}/rows?sort=${sort}`, headers: auth(editor.token) });
    assert.equal(res.statusCode, status, res.body);
    if (status === 400) assert.match(res.body, /cannot sort on a formula with a list result/);
  }
});

test('formula: per-cell errors (division by zero, type misuse) survive as markers', async () => {
  const db = await createDb(app, editor, 'S6 Formula Errors');
  const a = await createProp(app, editor, db.id, { name: 'A', type: 'number' });
  const b = await createProp(app, editor, db.id, { name: 'B', type: 'number' });
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  const aId = (a.body as { id: string }).id;
  const bId = (b.body as { id: string }).id;

  const div = await createProp(app, editor, db.id, {
    name: 'Div',
    type: 'formula',
    config: { expression: 'prop("A") / prop("B")' },
  });
  assert.equal(div.status, 200, JSON.stringify(div.body));
  const divId = (div.body as { id: string }).id;

  // B = 0 → per-cell error, stored as { error } and visible in the row payload.
  const r = await createRow(app, editor, db.id, { title: 'zero', values: { [aId]: 5, [bId]: 0 } });
  const errVal = r.values[divId] as { error?: string };
  assert.ok(errVal && typeof errVal === 'object', `expected error marker, got ${JSON.stringify(errVal)}`);
  assert.equal(errVal.error, 'Division by zero');

  // Fixing the dependency clears the error.
  const up = await updateRow(app, editor, r.id, { values: { [bId]: 2 } });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  assert.equal((up.body as unknown as RowResponse).values[divId], 2.5);
});

test('formula: validation failures, cycles, hostile input and limits', async () => {
  const db = await createDb(app, editor, 'S6 Formula Guard');
  const n = await createProp(app, editor, db.id, { name: 'N', type: 'number' });
  assert.equal(n.status, 200);
  const nId = (n.body as { id: string }).id;

  const cases: Array<{ name: string; type: string; config: Record<string, unknown>; msg?: string }> = [
    { name: 'Unknown', type: 'formula', config: { expression: 'prop("Missing") + 1' }, msg: 'Unknown property' },
    { name: 'TypeErr', type: 'formula', config: { expression: 'prop("N") + "text"' }, msg: '' },
    { name: 'SelfRef', type: 'formula', config: { expression: 'prop("SelfRef") + 1' } },
    { name: 'NoExpr', type: 'formula', config: {} },
    { name: 'Long', type: 'formula', config: { expression: `1 + ${'1 + '.repeat(700)}` }, msg: '' },
    { name: 'Deep', type: 'formula', config: { expression: 'if'.concat('(').repeat(40) + '1' + ')'.repeat(40) }, msg: '' },
    { name: 'Proto', type: 'formula', config: { expression: 'prop("__proto__")' }, msg: 'Unknown property' },
    { name: 'Ctor', type: 'formula', config: { expression: 'prop("constructor")' }, msg: 'Unknown property' },
    { name: 'HugeNum', type: 'formula', config: { expression: '1e999' }, msg: '' },
    { name: 'Unicode', type: 'formula', config: { expression: 'prop("N") + "üñïçødé"' }, msg: '' },
    { name: 'BadFn', type: 'formula', config: { expression: 'noSuchFn(1)' }, msg: 'Unknown function' },
    { name: 'BadUnit', type: 'formula', config: { expression: 'dateAdd(today(), 1, "fortnights")' }, msg: '' },
  ];

  for (const c of cases) {
    const res = await createProp(app, editor, db.id, { name: c.name, type: c.type, config: c.config });
    assert.equal(res.status, 400, `${c.name} should be rejected: ${JSON.stringify(res.body)}`);
    if (c.msg) {
      assert.ok(String(res.body.error).includes(c.msg), `${c.name}: ${res.body.error} should include "${c.msg}"`);
    }
  }

  // Cycle between two formulas: A = B + 1, then B = A + 1.
  const fa = await createProp(app, editor, db.id, {
    name: 'FA',
    type: 'formula',
    config: { expression: 'prop("N") + 1' },
  });
  assert.equal(fa.status, 200, JSON.stringify(fa.body));
  const fb = await createProp(app, editor, db.id, {
    name: 'FB',
    type: 'formula',
    config: { expression: 'prop("FA") + 1' },
  });
  assert.equal(fb.status, 200, JSON.stringify(fb.body));
  const fbId = (fb.body as { id: string }).id;
  const cycle = await app.inject({
    method: 'PATCH',
    url: `/databases/${db.id}/properties/${(fa.body as { id: string }).id}`,
    headers: auth(editor.token),
    payload: { config: { expression: 'prop("FB") + 1' } },
  });
  assert.equal(cycle.statusCode, 400, cycle.body);
  assert.ok(String((JSON.parse(cycle.body) as { error?: string }).error).includes('cycle'), cycle.body);

  // Renaming and deleting a property referenced by a formula is refused.
  const rename = await app.inject({
    method: 'PATCH',
    url: `/databases/${db.id}/properties/${nId}`,
    headers: auth(editor.token),
    payload: { name: 'N2' },
  });
  assert.equal(rename.statusCode, 400, rename.body);
  const delRef = await app.inject({
    method: 'DELETE',
    url: `/databases/${db.id}/properties/${nId}`,
    headers: auth(editor.token),
  });
  assert.equal(delRef.statusCode, 400, delRef.body);
  void fbId;
});

test('formula: validate endpoint (ok, error with position, preview, 404, 400)', async () => {
  const db = await createDb(app, editor, 'S6 Formula Validate');
  const n = await createProp(app, editor, db.id, { name: 'N', type: 'number' });
  assert.equal(n.status, 200);
  const nId = (n.body as { id: string }).id;
  const row = await createRow(app, editor, db.id, { title: 'r', values: { [nId]: 7 } });

  // Valid expression → ok with resultType and a preview against the first row.
  const ok = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/formula/validate`,
    headers: auth(editor.token),
    payload: { expression: 'prop("N") * 2' },
  });
  assert.equal(ok.statusCode, 200, ok.body);
  const okBody = JSON.parse(ok.body) as { ok: boolean; resultType: string; preview: unknown };
  assert.equal(okBody.ok, true);
  assert.equal(okBody.resultType, 'number');
  assert.equal(okBody.preview, 14);

  // Preview against a specific row.
  const okRow = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/formula/validate`,
    headers: auth(editor.token),
    payload: { expression: 'prop("N") + 1', rowId: row.id },
  });
  assert.equal(okRow.statusCode, 200, okRow.body);
  assert.equal((JSON.parse(okRow.body) as { preview: unknown }).preview, 8);

  // Invalid expression → 200 with ok:false, error and position.
  const bad = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/formula/validate`,
    headers: auth(editor.token),
    payload: { expression: 'prop("N") +' },
  });
  assert.equal(bad.statusCode, 200, bad.body);
  const badBody = JSON.parse(bad.body) as { ok: boolean; error: string; position?: number };
  assert.equal(badBody.ok, false);
  assert.ok(badBody.error.length > 0);
  assert.equal(typeof badBody.position, 'number');

  // Unknown property → 200 ok:false.
  const unknown = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/formula/validate`,
    headers: auth(editor.token),
    payload: { expression: 'prop("Nope")' },
  });
  assert.equal(unknown.statusCode, 200, unknown.body);
  assert.equal((JSON.parse(unknown.body) as { ok: boolean }).ok, false);

  // Unknown database → 404.
  const nf = await app.inject({
    method: 'POST',
    url: `/databases/${crypto.randomUUID()}/formula/validate`,
    headers: auth(editor.token),
    payload: { expression: '1' },
  });
  assert.equal(nf.statusCode, 404, nf.body);

  // Malformed body → 400.
  const mal = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/formula/validate`,
    headers: auth(editor.token),
    payload: { expression: '' },
  });
  assert.equal(mal.statusCode, 400, mal.body);

  // viewer cannot use the endpoint.
  const v = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/formula/validate`,
    headers: auth(viewer.token),
    payload: { expression: '1' },
  });
  assert.equal(v.statusCode, 403, v.body);
});

test('formula: update expression recomputes all rows', async () => {
  const db = await createDb(app, editor, 'S6 Formula Update');
  const n = await createProp(app, editor, db.id, { name: 'N', type: 'number' });
  assert.equal(n.status, 200);
  const nId = (n.body as { id: string }).id;
  const f = await createProp(app, editor, db.id, {
    name: 'Doubled',
    type: 'formula',
    config: { expression: 'prop("N") * 2' },
  });
  assert.equal(f.status, 200, JSON.stringify(f.body));
  const fId = (f.body as { id: string }).id;

  await createRow(app, editor, db.id, { title: 'a', values: { [nId]: 1 } });
  await createRow(app, editor, db.id, { title: 'b', values: { [nId]: 2 } });

  const up = await app.inject({
    method: 'PATCH',
    url: `/databases/${db.id}/properties/${fId}`,
    headers: auth(editor.token),
    payload: { config: { expression: 'prop("N") * 10' } },
  });
  assert.equal(up.statusCode, 200, up.body);
  assert.equal((JSON.parse(up.body) as { config: { resultType: string } }).config.resultType, 'number');

  const rows = await listRows(app, editor, db.id);
  const byTitle = new Map(rows.map((r) => [r.title, r.values[fId]]));
  assert.equal(byTitle.get('a'), 10);
  assert.equal(byTitle.get('b'), 20);
});

// ---------------------------------------------------------------------------
// CSV export
// ---------------------------------------------------------------------------

const OPT_RED = crypto.randomUUID();
const OPT_A = crypto.randomUUID();
const OPT_B = crypto.randomUUID();

test('CSV export: columns, RFC 4180 quoting, injection guard, relations as titles, roles', async () => {
  const db = await createDb(app, editor, 'S6 CSV Export');
  const text = await createProp(app, editor, db.id, { name: 'Notes', type: 'text' });
  const sel = await createProp(app, editor, db.id, {
    name: 'Color',
    type: 'select',
    config: { options: [{ id: OPT_RED, name: 'Red', color: 'red' }] },
  });
  const multi = await createProp(app, editor, db.id, {
    name: 'Tags',
    type: 'multi_select',
    config: { options: [
      { id: OPT_A, name: 'alpha', color: 'blue' },
      { id: OPT_B, name: 'beta', color: 'green' },
    ] },
  });
  assert.equal(text.status, 200);
  assert.equal(sel.status, 200);
  assert.equal(multi.status, 200);
  const textId = (text.body as { id: string }).id;
  const selId = (sel.body as { id: string }).id;
  const multiId = (multi.body as { id: string }).id;

  // Relation to a second database.
  const db2 = await createDb(app, editor, 'S6 CSV Targets');
  const rel = await createProp(app, editor, db.id, {
    name: 'Target',
    type: 'relation',
    config: { targetDatabaseId: db2.id, limit: 'many' },
  });
  assert.equal(rel.status, 200, JSON.stringify(rel.body));
  const relId = (rel.body as { id: string }).id;
  const t1 = await createRow(app, editor, db2.id, { title: 'Target One' });
  const t2 = await createRow(app, editor, db2.id, { title: 'Target Two' });

  await createRow(app, editor, db.id, {
    title: 'row one',
    values: {
      [textId]: 'has, comma and "quotes" and\nnewline',
      [selId]: OPT_RED,
      [multiId]: [OPT_A, OPT_B],
      [relId]: [t1.id, t2.id],
    },
  });
  await createRow(app, editor, db.id, {
    title: 'row two',
    values: { [textId]: '=SUM(A1)', [selId]: null, [multiId]: [], [relId]: [] },
  });

  const res = await app.inject({ method: 'GET', url: `/databases/${db.id}/export.csv`, headers: auth(viewer.token) });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.headers['content-type'], 'text/csv; charset=utf-8');
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.match(String(res.headers['content-disposition']), /attachment; filename="jotbury-s6-csv-export\.csv"/);

  const csv = Buffer.from(res.payload).toString('utf8');
  const lines = csv.split('\r\n');
  // Header: Name,Notes,Color,Tags,Target (property order).
  assert.equal(lines[0], 'Name,Notes,Color,Tags,Target');
  // Row one: quoting for comma/quotes/newline; multi-select comma-joined; relation titles.
  assert.ok(lines[1].includes('"has, comma and ""quotes"" and'), `quoting: ${lines[1]}`);
  assert.ok(lines[1].includes('\nnewline'), `embedded newline kept inside quotes: ${JSON.stringify(lines[1])}`);
  assert.ok(lines[1].includes('alpha, beta'), `multi-select joined: ${lines[1]}`);
  assert.ok(lines[1].includes('Target One, Target Two'), `relation titles: ${lines[1]}`);
  // Formula-injection guard: "=SUM(A1)" becomes "'=SUM(A1)".
  const rowTwo = lines.slice(2).find((l) => l.startsWith('row two'));
  assert.ok(rowTwo, `row two present: ${csv}`);
  assert.ok(rowTwo.includes("'=SUM(A1)"), `injection guard: ${rowTwo}`);

  // Cross-tenant and unauthenticated.
  const cross = await app.inject({ method: 'GET', url: `/databases/${db.id}/export.csv`, headers: auth(outsider.token) });
  assert.equal(cross.statusCode, 404, cross.body);
  const anon = await app.inject({ method: 'GET', url: `/databases/${db.id}/export.csv` });
  assert.equal(anon.statusCode, 401, anon.body);
});

// ---------------------------------------------------------------------------
// CSV import
// ---------------------------------------------------------------------------

const CSV_SAMPLE = [
  'Name,Qty,Label,Extra,IgnoreMe',
  'alpha,3,first,hello,zzz',
  'beta,7,second,world,yyy',
  'gamma,-1,first,bad,xxx',
].join('\n');

test('CSV import: dryRun returns columns, suggestions, preview rows', async () => {
  const db = await createDb(app, editor, 'S6 CSV DryRun');
  const qty = await createProp(app, editor, db.id, { name: 'Qty', type: 'number' });
  assert.equal(qty.status, 200);

  const res = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/import.csv?dryRun=1`,
    headers: { ...auth(editor.token), 'content-type': 'text/csv' },
    body: CSV_SAMPLE,
  });
  assert.equal(res.statusCode, 200, res.body);
  const body = JSON.parse(res.body) as {
    dryRun: boolean;
    columns: string[];
    suggestions: Array<{ column: string; suggestedType: string }>;
    rows: string[][];
    totalRows: number;
  };
  assert.equal(body.dryRun, true);
  assert.deepEqual(body.columns, ['Name', 'Qty', 'Label', 'Extra', 'IgnoreMe']);
  assert.equal(body.totalRows, 3);
  assert.equal(body.rows.length, 3);
  const qtyGuess = body.suggestions.find((s) => s.column === 'Qty');
  assert.equal(qtyGuess?.suggestedType, 'number');
});

test('CSV import: mapping to existing + new properties, new select options, counts', async () => {
  const db = await createDb(app, editor, 'S6 CSV Import');
  const qty = await createProp(app, editor, db.id, { name: 'Qty', type: 'number' });
  assert.equal(qty.status, 200);
  const qtyId = (qty.body as { id: string }).id;
  const titleId = db.properties.find((p) => p.type === 'title')!.id;

  const res = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/import.csv`,
    headers: auth(editor.token),
    payload: {
      mapping: {
        Name: titleId, // the database's title property
        Qty: qtyId,
        Label: 'new:select:Label',
        Extra: 'new:text:Extra',
        IgnoreMe: null,
      },
      csv: CSV_SAMPLE,
    },
  });
  assert.equal(res.statusCode, 200, res.body);
  const body = JSON.parse(res.body) as {
    dryRun: boolean;
    imported: number;
    newProperties: number;
    newOptions: number;
    errors: Array<{ line: number; error: string }>;
  };
  assert.equal(body.dryRun, false);
  assert.equal(body.imported, 3);
  assert.equal(body.newProperties, 2, `Label + Extra: ${res.body}`);
  assert.equal(body.newOptions, 2, `first + second: ${res.body}`);
  assert.deepEqual(body.errors, []);

  const rows = await listRows(app, editor, db.id);
  assert.equal(rows.length, 3);
  const labelProp = rows[0].values;
  const props = (await app.inject({ method: 'GET', url: `/databases/${db.id}`, headers: auth(editor.token) }))
    .json() as { properties: Array<{ id: string; name: string; type: string; config: { options?: Array<{ id: string; name: string }> } }> };
  const label = props.properties.find((p) => p.name === 'Label');
  assert.equal(label?.type, 'select');
  assert.deepEqual(
    (label?.config.options ?? []).map((o) => o.name).sort(),
    ['first', 'second'],
  );
  const extra = props.properties.find((p) => p.name === 'Extra');
  assert.equal(extra?.type, 'text');
  const alpha = rows.find((r) => r.title === 'alpha');
  assert.ok(alpha);
  assert.equal(alpha.values[qtyId], 3);
  const labelVal = Object.values(labelProp).find((v) => typeof v === 'string' && (v === 'opt-a' || v === 'opt-b' || v.startsWith('opt-')));
  void labelVal;
  // The select cell holds an option id that exists in the property config.
  const labelId = label?.id;
  const alphaLabel = alpha.values[labelId!];
  assert.ok(typeof alphaLabel === 'string');
  assert.ok((label?.config.options ?? []).some((o) => o.id === alphaLabel));
});

test('CSV import: row errors reported by line, all-or-nothing', async () => {
  const db = await createDb(app, editor, 'S6 CSV Errors');
  const qty = await createProp(app, editor, db.id, { name: 'Qty', type: 'number' });
  assert.equal(qty.status, 200);
  const qtyId = (qty.body as { id: string }).id;

  const badCsv = ['Name,Qty', 'ok,1', 'bad,notanumber', 'ok2,2'].join('\n');
  const res = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/import.csv`,
    headers: auth(editor.token),
    payload: { mapping: { Name: null, Qty: qtyId }, csv: badCsv },
  });
  assert.equal(res.statusCode, 400, res.body);
  const body = JSON.parse(res.body) as {
    imported: number;
    errors: Array<{ line: number; column?: string; error: string }>;
  };
  assert.equal(body.imported, 0);
  assert.equal(body.errors.length, 1, res.body);
  assert.equal(body.errors[0].line, 3, 'header is line 1');
  assert.equal(body.errors[0].column, 'Qty');

  // Nothing was written (all-or-nothing).
  const rows = await listRows(app, editor, db.id);
  assert.equal(rows.length, 0);
});

test('CSV import: mapping rules, size cap, roles', async () => {
  const db = await createDb(app, editor, 'S6 CSV Rules');

  // Mapping an unknown column → 400.
  const unknownCol = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/import.csv`,
    headers: auth(editor.token),
    payload: { mapping: { NoSuch: null }, csv: 'a,b\n1,2' },
  });
  assert.equal(unknownCol.statusCode, 400, unknownCol.body);

  // Missing mapping on a real import → 400.
  const noMapping = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/import.csv`,
    headers: auth(editor.token),
    payload: { csv: 'a,b\n1,2' },
  });
  assert.equal(noMapping.statusCode, 400, noMapping.body);

  // Over 5 MB → 413.
  const big = 'a\n' + 'x'.repeat(5 * 1024 * 1024);
  const oversize = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/import.csv`,
    headers: auth(editor.token),
    payload: { mapping: {}, csv: big },
  });
  assert.equal(oversize.statusCode, 413, `oversize: ${oversize.statusCode}`);

  // viewer cannot import.
  const v = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/import.csv?dryRun=1`,
    headers: { ...auth(viewer.token), 'content-type': 'text/csv' },
    body: 'a\n1',
  });
  assert.equal(v.statusCode, 403, v.body);

  // Unauthenticated.
  const anon = await app.inject({ method: 'POST', url: `/databases/${db.id}/import.csv?dryRun=1`, headers: { 'content-type': 'text/csv' }, body: 'a\n1' });
  assert.equal(anon.statusCode, 401, anon.body);
});

// ---------------------------------------------------------------------------
// Inline databaseView block + create database as child page
// ---------------------------------------------------------------------------

test('databaseView block: sanitiser keeps UUID attrs, drops the rest', async () => {
  const pageId = await createPage(app, owner, 'S6 Inline DB page');
  const db = await createDb(app, owner, 'S6 Inline Target');

  const goodAttrs = { databaseId: db.id, viewId: null };
  const res = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(owner.token),
    payload: {
      pageId,
      type: 'doc',
      content: JSON.stringify({
        type: 'doc',
        content: [
          { type: 'paragraph' },
          { type: 'databaseView', attrs: goodAttrs },
          { type: 'paragraph' },
        ],
      }),
    },
  });
  assert.equal(res.statusCode, 200, res.body);
  const block = (JSON.parse(res.body) as { content: string }).content;
  const doc = JSON.parse(block) as { content: Array<{ type: string; attrs?: Record<string, unknown> }> };
  const node = doc.content.find((n) => n.type === 'databaseView');
  assert.ok(node, `databaseView kept: ${block}`);
  assert.deepEqual(node.attrs, { databaseId: db.id, viewId: null });

  // Bad databaseId (not a UUID) → node dropped with its subtree.
  const res2 = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(owner.token),
    payload: {
      pageId: await createPage(app, owner, 'S6 Inline DB page: Bad id'),
      type: 'doc',
      content: JSON.stringify({
        type: 'doc',
        content: [
          { type: 'paragraph' },
          { type: 'databaseView', attrs: { databaseId: 'not-a-uuid', viewId: db.id } },
          { type: 'paragraph' },
        ],
      }),
    },
  });
  assert.equal(res2.statusCode, 200, res2.body);
  const doc2 = JSON.parse((JSON.parse(res2.body) as { content: string }).content) as {
    content: Array<{ type: string }>;
  };
  assert.ok(!doc2.content.some((n) => n.type === 'databaseView'), res2.body);

  // Non-UUID viewId is normalised to null; unknown attrs are stripped.
  const res3 = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(owner.token),
    payload: {
      pageId: await createPage(app, owner, 'S6 Inline DB page: Bad view'),
      type: 'doc',
      content: JSON.stringify({
        type: 'doc',
        content: [
          { type: 'paragraph' },
          {
            type: 'databaseView',
            attrs: { databaseId: db.id, viewId: 'zzz', style: 'position:fixed', onclick: 'alert(1)' },
          },
        ],
      }),
    },
  });
  assert.equal(res3.statusCode, 200, res3.body);
  const doc3 = JSON.parse((JSON.parse(res3.body) as { content: string }).content) as {
    content: Array<{ type: string; attrs?: Record<string, unknown> }>;
  };
  const node3 = doc3.content.find((n) => n.type === 'databaseView');
  assert.deepEqual(node3?.attrs, { databaseId: db.id, viewId: null }, res3.body);
});

test('create database as a child of a page (slash-menu flow)', async () => {
  const pageId = await createPage(app, owner, 'S6 Parent page');
  const db = await createDb(app, owner, 'S6 Child DB', pageId);
  assert.ok(db.pageId, 'database has its own page');

  const pages = await app.inject({
    method: 'GET',
    url: `/pages?workspaceId=${owner.workspaceId}&parentId=${pageId}`,
    headers: auth(owner.token),
  });
  assert.equal(pages.statusCode, 200, pages.body);
  const children = JSON.parse(pages.body) as Array<{ id: string }>;
  assert.ok(children.some((p) => p.id === db.pageId), `child page listed: ${pages.body}`);
});

// ---------------------------------------------------------------------------
// review fixes (Stream S6-fix)
// ---------------------------------------------------------------------------

test('Sol fixes: volatile functions rejected in stored formulas, allowed in preview', async () => {
  const db = await createDb(app, owner, 'S6 Volatile');
  for (const expr of ['now()', 'dateAdd(today(), 1, "days")']) {
    const createRes = await createProp(app, owner, db.id, {
      name: `V_${Math.random().toString(36).slice(2, 6)}`,
      type: 'formula',
      config: { expression: expr },
    });
    assert.equal(createRes.status, 400, JSON.stringify(createRes.body));
    assert.match(String(createRes.body.error), /volatile functions are not allowed in stored formulas/);

    const valRes = await app.inject({
      method: 'POST',
      url: `/databases/${db.id}/formula/validate`,
      headers: auth(owner.token),
      payload: { expression: expr },
    });
    assert.equal(valRes.statusCode, 200, valRes.body);
    const valBody = JSON.parse(valRes.body) as { ok: boolean; resultType: string };
    assert.equal(valBody.ok, true);
    assert.equal(valBody.resultType, 'date');
  }
});

test('Sol fixes: formula cycle rejected on empty database & title update recomputes formulas', async () => {
  const db = await createDb(app, owner, 'S6 Cycle & Title');
  const a = await createProp(app, owner, db.id, {
    name: 'A',
    type: 'formula',
    config: { expression: '1' },
  });
  assert.equal(a.status, 200);
  const b = await createProp(app, owner, db.id, {
    name: 'B',
    type: 'formula',
    config: { expression: 'prop("A") + 1' },
  });
  assert.equal(b.status, 200);

  // Update A to reference B on an empty database (0 rows) -> 400 cycle.
  const patchA = await app.inject({
    method: 'PATCH',
    url: `/databases/${db.id}/properties/${String(a.body.id)}`,
    headers: auth(owner.token),
    payload: { config: { expression: 'prop("B") + 1' } },
  });
  assert.equal(patchA.statusCode, 400, patchA.body);
  assert.match(patchA.body, /cycle/i);

  // Title update recomputes formula referencing title ("Name").
  const upperProp = await createProp(app, owner, db.id, {
    name: 'UpperName',
    type: 'formula',
    config: { expression: 'upper(prop("Name"))' },
  });
  assert.equal(upperProp.status, 200);
  const upId = String(upperProp.body.id);

  const row = await createRow(app, owner, db.id, { title: 'alpha' });
  assert.equal(row.values[upId], 'ALPHA');

  const renamed = await updateRow(app, owner, row.id, { title: 'beta' });
  assert.equal(renamed.status, 200);
  assert.equal((renamed.body as unknown as RowResponse).values[upId], 'BETA');
});

test('Sol fixes: formula ne filter (number & string), preview deps, unset list length', async () => {
  const db = await createDb(app, owner, 'S6 Filter & Preview');
  const qty = await createProp(app, owner, db.id, { name: 'Qty', type: 'number' });
  const tags = await createProp(app, owner, db.id, { name: 'Tags', type: 'multi_select', config: { options: [] } });
  const dbl = await createProp(app, owner, db.id, {
    name: 'Double',
    type: 'formula',
    config: { expression: 'prop("Qty") * 2' },
  });
  const tagCount = await createProp(app, owner, db.id, {
    name: 'TagCount',
    type: 'formula',
    config: { expression: 'length(prop("Tags"))' },
  });
  const label = await createProp(app, owner, db.id, {
    name: 'Label',
    type: 'formula',
    config: { expression: 'if(prop("Qty") > 2, "big", "small")' },
  });
  assert.equal(qty.status, 200);
  assert.equal(tags.status, 200);
  assert.equal(dbl.status, 200);
  assert.equal(tagCount.status, 200);
  assert.equal(label.status, 200);

  const qtyId = String(qty.body.id);
  const dblId = String(dbl.body.id);
  const tcId = String(tagCount.body.id);
  const lblId = String(label.body.id);

  const r1 = await createRow(app, owner, db.id, { title: 'One', values: { [qtyId]: 1 } });
  const r2 = await createRow(app, owner, db.id, { title: 'Three', values: { [qtyId]: 3 } });
  // Unset multi_select resolves to [] so length(prop("Tags")) == 0.
  assert.equal(r1.values[tcId], 0);
  assert.equal(r1.values[dblId], 2);
  assert.equal(r2.values[dblId], 6);

  // Preview resolves formula dependency prop("Double").
  const prevRes = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/formula/validate`,
    headers: auth(owner.token),
    payload: { expression: 'prop("Double") + 10', rowId: r2.id },
  });
  assert.equal(prevRes.statusCode, 200, prevRes.body);
  assert.equal((JSON.parse(prevRes.body) as { preview: unknown }).preview, 16);

  // Formula ne filter for number (must keep r2 where Double=6 != 2, and exclude r1 where Double=2).
  const neNum = await listRows(
    app,
    owner,
    db.id,
    `&filter=${encodeURIComponent(JSON.stringify({ propertyId: dblId, op: 'ne', value: 2 }))}`,
  );
  assert.deepEqual(
    neNum.map((r) => r.id),
    [r2.id],
  );

  // Formula ne filter for string.
  const neStr = await listRows(
    app,
    owner,
    db.id,
    `&filter=${encodeURIComponent(JSON.stringify({ propertyId: lblId, op: 'ne', value: 'small' }))}`,
  );
  assert.deepEqual(
    neStr.map((r) => r.id),
    [r2.id],
  );

  // Also verify via saved view (views.ts compiler).
  const viewRes = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/views`,
    headers: auth(owner.token),
    payload: {
      name: 'NE View',
      type: 'table',
      config: { filter: { propertyId: dblId, op: 'ne', value: 2 } },
    },
  });
  assert.equal(viewRes.statusCode, 200, viewRes.body);
  const viewId = (JSON.parse(viewRes.body) as { id: string }).id;
  const viewRowsRes = await app.inject({
    method: 'GET',
    url: `/views/${viewId}/rows`,
    headers: auth(owner.token),
  });
  assert.equal(viewRowsRes.statusCode, 200, viewRowsRes.body);
  const viewItems = (JSON.parse(viewRowsRes.body) as { items: RowResponse[] }).items;
  assert.deepEqual(
    viewItems.map((r) => r.id),
    [r2.id],
  );
});

test('Sol fixes: rollup-backed formula recomputes on target row update and delete', async () => {
  const targetDb = await createDb(app, owner, 'S6 Rollup Target');
  const amtProp = await createProp(app, owner, targetDb.id, { name: 'Amount', type: 'number' });
  assert.equal(amtProp.status, 200);
  const amtId = String(amtProp.body.id);
  const t1 = await createRow(app, owner, targetDb.id, { title: 'Item 1', values: { [amtId]: 10 } });

  const sourceDb = await createDb(app, owner, 'S6 Rollup Source');
  const relProp = await createProp(app, owner, sourceDb.id, {
    name: 'Items',
    type: 'relation',
    config: { targetDatabaseId: targetDb.id, limit: 'many' },
  });
  assert.equal(relProp.status, 200);
  const relId = String(relProp.body.id);

  const rollProp = await createProp(app, owner, sourceDb.id, {
    name: 'SumAmt',
    type: 'rollup',
    config: { relationPropertyId: relId, targetPropertyId: amtId, fn: 'sum' },
  });
  assert.equal(rollProp.status, 200);

  const fProp = await createProp(app, owner, sourceDb.id, {
    name: 'WithTax',
    type: 'formula',
    config: { expression: 'prop("SumAmt") * 2' },
  });
  assert.equal(fProp.status, 200);
  const fId = String(fProp.body.id);

  const s1 = await createRow(app, owner, sourceDb.id, {
    title: 'Order 1',
    values: { [relId]: [t1.id] },
  });
  assert.equal(s1.values[fId], 20);

  // Update target row -> source formula recomputes in same transaction.
  const upd = await updateRow(app, owner, t1.id, { values: { [amtId]: 25 } });
  assert.equal(upd.status, 200);
  const rowsAfterUpd = await listRows(app, owner, sourceDb.id);
  assert.equal(rowsAfterUpd[0].values[fId], 50);

  // Delete target row -> source formula recomputes to 0.
  const del = await app.inject({
    method: 'DELETE',
    url: `/rows/${t1.id}`,
    headers: auth(owner.token),
  });
  assert.equal(del.statusCode, 200);
  const rowsAfterDel = await listRows(app, owner, sourceDb.id);
  assert.equal(rowsAfterDel[0].values[fId], 0);
});

test('Sol fixes: CSV export guards whitespace-prefixed & header injection, streams cleanly', async () => {
  const db = await createDb(app, owner, 'S6 Export Guard');
  const p = await createProp(app, owner, db.id, { name: '=CMD()', type: 'text' });
  assert.equal(p.status, 200);
  await createRow(app, owner, db.id, {
    title: '  =WEBSERVICE("http://evil")',
    values: { [String(p.body.id)]: '\t+1+1' },
  });

  const exp = await app.inject({
    method: 'GET',
    url: `/databases/${db.id}/export.csv`,
    headers: auth(owner.token),
  });
  assert.equal(exp.statusCode, 200);
  const lines = exp.body.split('\r\n');
  assert.match(lines[0], /'=CMD\(\)/);
  assert.match(lines[1], /'  =WEBSERVICE/);
  assert.match(lines[1], /'\t\+1\+1/);
});

test('Sol fixes: CSV import rollback, page-write ACL, private scope, formula recompute, idempotency', async () => {
  // 1) Private database: editor has workspace content.write but NO write access to owner's private page.
  const privPageRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/pages`,
    headers: auth(owner.token),
    payload: { title: 'Private Host', visibility: 'private' },
  });
  assert.equal(privPageRes.statusCode, 200, privPageRes.body);
  const privPageId = (JSON.parse(privPageRes.body) as { id: string }).id;
  const privDb = await createDb(app, owner, 'Private DB', privPageId);

  const editorDry = await app.inject({
    method: 'POST',
    url: `/databases/${privDb.id}/import.csv?dryRun=1`,
    headers: { ...auth(editor.token), 'content-type': 'text/csv' },
    body: 'Name\nSecretRow\n',
  });
  assert.ok(editorDry.statusCode === 403 || editorDry.statusCode === 404, `expected 403/404, got ${editorDry.statusCode}`);

  // 2) Owner imports into private DB: rows inherit private visibility (not visible to editor).
  const titleProp = privDb.properties.find((p) => p.type === 'title')!;
  const fProp = await createProp(app, owner, privDb.id, {
    name: 'Upper',
    type: 'formula',
    config: { expression: 'upper(prop("Name"))' },
  });
  assert.equal(fProp.status, 200);
  const fId = String(fProp.body.id);

  // Validation failure with new:<type>:<name> must roll back the new property!
  const badImport = await app.inject({
    method: 'POST',
    url: `/databases/${privDb.id}/import.csv`,
    headers: auth(owner.token),
    payload: {
      mapping: { Name: titleProp.id, Score: 'new:number:Score' },
      csv: 'Name,Score\nGood,10\nBad,not-a-number\n',
    },
  });
  assert.equal(badImport.statusCode, 400);
  const dbAfterBad = await app.inject({
    method: 'GET',
    url: `/databases/${privDb.id}`,
    headers: auth(owner.token),
  });
  const propsAfterBad = (JSON.parse(dbAfterBad.body) as DbResponse).properties;
  assert.ok(!propsAfterBad.some((p) => p.name === 'Score'), 'rolled-back import must not persist Score property');

  // Idempotent import with Idempotency-Key + formula recompute on imported rows.
  const idemKey = `s6-import-${Date.now()}`;
  const goodPayload = {
    mapping: { Name: titleProp.id },
    csv: 'Name\nPrivOne\nPrivTwo\n',
  };
  const imp1 = await app.inject({
    method: 'POST',
    url: `/databases/${privDb.id}/import.csv`,
    headers: { ...auth(owner.token), 'idempotency-key': idemKey },
    payload: goodPayload,
  });
  assert.equal(imp1.statusCode, 200, imp1.body);
  assert.equal((JSON.parse(imp1.body) as { imported: number }).imported, 2);

  // Retry with same key + same payload replays result without duplicating rows.
  const imp2 = await app.inject({
    method: 'POST',
    url: `/databases/${privDb.id}/import.csv`,
    headers: { ...auth(owner.token), 'idempotency-key': idemKey },
    payload: goodPayload,
  });
  assert.equal(imp2.statusCode, 200, imp2.body);
  assert.deepEqual(JSON.parse(imp2.body), JSON.parse(imp1.body));

  // Reuse same key with different payload -> 409 Conflict.
  const impConflict = await app.inject({
    method: 'POST',
    url: `/databases/${privDb.id}/import.csv`,
    headers: { ...auth(owner.token), 'idempotency-key': idemKey },
    payload: { mapping: { Name: titleProp.id }, csv: 'Name\nDifferent\n' },
  });
  assert.equal(impConflict.statusCode, 409, impConflict.body);

  // Verify only 2 rows exist, formulas were recomputed, and editor cannot see them.
  const privRows = await listRows(app, owner, privDb.id);
  assert.equal(privRows.length, 2);
  assert.equal(privRows[0].values[fId], 'PRIVONE');
  assert.equal(privRows[1].values[fId], 'PRIVTWO');

  const editorRows = await app.inject({
    method: 'GET',
    url: `/databases/${privDb.id}/rows`,
    headers: auth(editor.token),
  });
  assert.equal(editorRows.statusCode, 404);
});

test('Sol fixes: database_counters cascades on database delete', async () => {
  const db = await createDb(app, owner, 'S6 Counter Cascade');
  const auto = await createProp(app, owner, db.id, { name: 'Num', type: 'autonumber', config: {} });
  assert.equal(auto.status, 200);
  await createRow(app, owner, db.id, { title: 'Row 1' });

  const del = await app.inject({
    method: 'DELETE',
    url: `/databases/${db.id}`,
    headers: auth(owner.token),
  });
  assert.equal(del.statusCode, 200);

  const remaining = await superC.query(
    'SELECT count(*)::int AS c FROM database_counters WHERE database_id = $1',
    [db.id],
  );
  assert.equal(remaining.rows[0].c, 0);
});

test('date filter: is_empty, is_not_empty, invalid value and ne on a date property (deterministic coverage)', async () => {
  const db = await createDb(app, editor, 'S6 Date Filter Ops');
  const due = await createProp(app, editor, db.id, { name: 'Due', type: 'date' });
  assert.equal(due.status, 200, JSON.stringify(due.body));
  const dueId = (due.body as { id: string }).id;
  await createRow(app, editor, db.id, { title: 'has-date', values: { [dueId]: { start: '2026-01-15' } } });
  await createRow(app, editor, db.id, { title: 'no-date', values: {} });
  const q = (filter: unknown) => `&filter=${encodeURIComponent(JSON.stringify(filter))}`;

  const empty = await listRows(app, editor, db.id, q({ propertyId: dueId, op: 'is_empty' }));
  assert.deepEqual(empty.map((r) => r.title).sort(), ['no-date']);
  const notEmpty = await listRows(app, editor, db.id, q({ propertyId: dueId, op: 'is_not_empty' }));
  assert.deepEqual(notEmpty.map((r) => r.title).sort(), ['has-date']);
  const ne = await listRows(app, editor, db.id, q({ propertyId: dueId, op: 'ne', value: '2026-01-15' }));
  assert.deepEqual(ne.map((r) => r.title).sort(), ['no-date']);

  const bad = await app.inject({
    method: 'GET',
    url: `/databases/${db.id}/rows?limit=100${q({ propertyId: dueId, op: 'eq', value: 'not-a-date' })}`,
    headers: auth(editor.token),
  });
  assert.equal(bad.statusCode, 400, bad.body);
});
