// Integration tests for relative-date view filters ($today with offsetDays).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { ensureRls } from './helpers/rls.ts';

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
  const email = `vrd-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `VRD ${label}` },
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

async function createDb(app: App, actor: Actor, name: string): Promise<DbResponse> {
  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${actor.workspaceId}/databases`,
    headers: auth(actor.token),
    payload: { name },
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

function isoDateOffset(days: number): string {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + days))
    .toISOString()
    .slice(0, 10);
}

let app: App;
let superC: pg.Client;
let editor: Actor;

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

  editor = await registerActor(app, 'editor');
});

after(async () => {
  await app?.close();
  await superC?.end();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
});

test('relative date filters ($today with offsetDays) and validation', async () => {
  const db = await createDb(app, editor, 'Relative Dates DB');

  const dueProp = await createProp(app, editor, db.id, { name: 'Due', type: 'date' });
  const notesProp = await createProp(app, editor, db.id, { name: 'Notes', type: 'text' });
  assert.equal(dueProp.status, 200, JSON.stringify(dueProp.body));
  assert.equal(notesProp.status, 200, JSON.stringify(notesProp.body));
  const dueId = (dueProp.body as { id: string }).id;
  const notesId = (notesProp.body as { id: string }).id;

  const seedRows: Array<{ title: string; offset: number | null }> = [
    { title: 'minus-10', offset: -10 },
    { title: 'minus-3', offset: -3 },
    { title: 'today', offset: 0 },
    { title: 'plus-3', offset: 3 },
    { title: 'plus-10', offset: 10 },
    { title: 'no-date', offset: null },
  ];

  for (const r of seedRows) {
    await createRow(app, editor, db.id, {
      title: r.title,
      values: r.offset === null ? {} : { [dueId]: { start: isoDateOffset(r.offset) } },
    });
  }

  async function createFilteredView(name: string, filter: Record<string, unknown>): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: `/databases/${db.id}/views`,
      headers: auth(editor.token),
      payload: { name, type: 'table', config: { v: 1, filter } },
    });
    assert.equal(res.statusCode, 200, `create view ${name}: ${res.body}`);
    return (JSON.parse(res.body) as { id: string }).id;
  }

  async function fetchViewRowTitles(viewId: string): Promise<string[]> {
    const res = await app.inject({
      method: 'GET',
      url: `/views/${viewId}/rows?limit=100`,
      headers: auth(editor.token),
    });
    assert.equal(res.statusCode, 200, `fetch view rows: ${res.body}`);
    const body = JSON.parse(res.body) as { items: RowResponse[] };
    return body.items.map((r) => r.title).sort();
  }

  // Last 7 days through today: minus-3 and today.
  const pastWeekId = await createFilteredView('Past 7 days', {
    and: [
      { propertyId: dueId, op: 'on_or_after', value: { $today: true, offsetDays: -7 } },
      { propertyId: dueId, op: 'on_or_before', value: { $today: true } },
    ],
  });
  assert.deepEqual(await fetchViewRowTitles(pastWeekId), ['minus-3', 'today']);

  // Today through next 7 days: plus-3 and today.
  const nextWeekId = await createFilteredView('Next 7 days', {
    and: [
      { propertyId: dueId, op: 'on_or_after', value: { $today: true } },
      { propertyId: dueId, op: 'on_or_before', value: { $today: true, offsetDays: 7 } },
    ],
  });
  assert.deepEqual(await fetchViewRowTitles(nextWeekId), ['plus-3', 'today']);

  // Extreme offsets (-3650 / +3650): no rows (empty date row also excluded).
  const farPastId = await createFilteredView('Far past', {
    and: [{ propertyId: dueId, op: 'on_or_before', value: { $today: true, offsetDays: -3650 } }],
  });
  assert.deepEqual(await fetchViewRowTitles(farPastId), []);

  const farFutureId = await createFilteredView('Far future', {
    and: [{ propertyId: dueId, op: 'on_or_after', value: { $today: true, offsetDays: 3650 } }],
  });
  assert.deepEqual(await fetchViewRowTitles(farFutureId), []);

  // Validation: invalid offsetDays and extra keys rejected with 400 on create and update.
  const invalidTokenValues: Array<{ label: string; value: unknown }> = [
    { label: 'offsetDays 3651', value: { $today: true, offsetDays: 3651 } },
    { label: 'offsetDays 1.5', value: { $today: true, offsetDays: 1.5 } },
    { label: 'offsetDays "7"', value: { $today: true, offsetDays: '7' } },
    { label: 'extra key', value: { $today: true, offsetDays: 1, extra: true } },
  ];

  for (const c of invalidTokenValues) {
    const filter = { and: [{ propertyId: dueId, op: 'on_or_after', value: c.value }] };
    const createRes = await app.inject({
      method: 'POST',
      url: `/databases/${db.id}/views`,
      headers: auth(editor.token),
      payload: { name: `Bad ${c.label}`, type: 'table', config: { v: 1, filter } },
    });
    assert.equal(createRes.statusCode, 400, `POST expected 400 for ${c.label}, got ${createRes.statusCode}: ${createRes.body}`);

    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/views/${pastWeekId}`,
      headers: auth(editor.token),
      payload: { config: { v: 1, filter } },
    });
    assert.equal(patchRes.statusCode, 400, `PATCH expected 400 for ${c.label}, got ${patchRes.statusCode}: ${patchRes.body}`);
  }

  // Today token with offset on a non-date property rejected with 400 mentioning $today.
  const badPropFilter = { and: [{ propertyId: notesId, op: 'eq', value: { $today: true, offsetDays: -1 } }] };
  const badPropCreate = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/views`,
    headers: auth(editor.token),
    payload: { name: 'Bad text $today', type: 'table', config: { v: 1, filter: badPropFilter } },
  });
  assert.equal(badPropCreate.statusCode, 400, badPropCreate.body);
  assert.ok(badPropCreate.body.includes('$today'), `expected $today in error: ${badPropCreate.body}`);

  const badPropPatch = await app.inject({
    method: 'PATCH',
    url: `/views/${pastWeekId}`,
    headers: auth(editor.token),
    payload: { config: { v: 1, filter: badPropFilter } },
  });
  assert.equal(badPropPatch.statusCode, 400, badPropPatch.body);
  assert.ok(badPropPatch.body.includes('$today'), `expected $today in error: ${badPropPatch.body}`);
});
