// Integration tests for new database formula functions:
// sqrt, sign, clamp, startsWith, endsWith, weekday, startOfMonth, endOfMonth.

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
  const email = `fn-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `FN ${label}` },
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

async function listRows(app: App, actor: Actor, dbId: string): Promise<RowResponse[]> {
  const res = await app.inject({
    method: 'GET',
    url: `/databases/${dbId}/rows?limit=100`,
    headers: auth(actor.token),
  });
  assert.equal(res.statusCode, 200, `listRows: ${res.body}`);
  return (JSON.parse(res.body) as { items: RowResponse[] }).items;
}

function expectedIsoWeekday(iso: string): number {
  const d = new Date(`${iso}T00:00:00Z`).getUTCDay();
  return d === 0 ? 7 : d;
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

test('formula new functions: sqrt, sign, clamp, startsWith, endsWith, weekday, startOfMonth, endOfMonth', async () => {
  const db = await createDb(app, editor, 'Formula New Functions');

  const nProp = await createProp(app, editor, db.id, { name: 'N', type: 'number' });
  const tProp = await createProp(app, editor, db.id, { name: 'T', type: 'text' });
  const dProp = await createProp(app, editor, db.id, { name: 'D', type: 'date' });
  assert.equal(nProp.status, 200, JSON.stringify(nProp.body));
  assert.equal(tProp.status, 200, JSON.stringify(tProp.body));
  assert.equal(dProp.status, 200, JSON.stringify(dProp.body));

  const nId = (nProp.body as { id: string }).id;
  const tId = (tProp.body as { id: string }).id;
  const dId = (dProp.body as { id: string }).id;

  const formulas: Record<string, string> = {
    SqrtN: 'sqrt(prop("N"))',
    SignN: 'sign(prop("N"))',
    ClampN: 'clamp(prop("N"), 0, 10)',
    ClampBad: 'clamp(prop("N"), 10, 0)',
    StartsAb: 'startsWith(prop("T"), "ab")',
    EndsYz: 'endsWith(prop("T"), "yz")',
    WeekdayD: 'weekday(prop("D"))',
    StartMonthD: 'startOfMonth(prop("D"))',
    EndMonthD: 'endOfMonth(prop("D"))',
  };

  const formulaIds: Record<string, string> = {};
  for (const [name, expression] of Object.entries(formulas)) {
    const res = await createProp(app, editor, db.id, {
      name,
      type: 'formula',
      config: { expression },
    });
    assert.equal(res.status, 200, `create formula ${name}: ${JSON.stringify(res.body)}`);
    formulaIds[name] = (res.body as { id: string }).id;
  }

  const seedRows = [
    { title: 'r9', n: 9, t: 'abcdef', d: '2026-02-15' },
    { title: 'r-4', n: -4, t: 'fooyz', d: '2028-02-29' },
    { title: 'r0', n: 0, t: 'abyz', d: '2026-12-31' },
    { title: 'r12', n: 12, t: 'middle', d: '2026-03-01' },
  ];

  for (const r of seedRows) {
    await createRow(app, editor, db.id, {
      title: r.title,
      values: {
        [nId]: r.n,
        [tId]: r.t,
        [dId]: { start: r.d },
      },
    });
  }

  const rows = await listRows(app, editor, db.id);
  const byTitle = new Map(rows.map((r) => [r.title, r]));
  assert.equal(byTitle.size, 4);

  // sqrt(prop("N"))
  assert.equal(byTitle.get('r9')!.values[formulaIds.SqrtN], 3);
  assert.equal(byTitle.get('r0')!.values[formulaIds.SqrtN], 0);
  const sqrtNeg = byTitle.get('r-4')!.values[formulaIds.SqrtN] as { error?: string };
  assert.ok(sqrtNeg && typeof sqrtNeg === 'object', `expected error marker, got ${JSON.stringify(sqrtNeg)}`);
  assert.ok(
    String(sqrtNeg.error).includes('sqrt() of a negative number'),
    `expected sqrt negative error, got ${JSON.stringify(sqrtNeg)}`,
  );

  // sign(prop("N"))
  assert.equal(byTitle.get('r9')!.values[formulaIds.SignN], 1);
  assert.equal(byTitle.get('r-4')!.values[formulaIds.SignN], -1);
  assert.equal(byTitle.get('r0')!.values[formulaIds.SignN], 0);
  assert.equal(byTitle.get('r12')!.values[formulaIds.SignN], 1);

  // clamp(prop("N"), 0, 10)
  assert.equal(byTitle.get('r9')!.values[formulaIds.ClampN], 9);
  assert.equal(byTitle.get('r-4')!.values[formulaIds.ClampN], 0);
  assert.equal(byTitle.get('r0')!.values[formulaIds.ClampN], 0);
  assert.equal(byTitle.get('r12')!.values[formulaIds.ClampN], 10);

  // clamp(prop("N"), 10, 0) -> error marker
  for (const r of seedRows) {
    const clampErr = byTitle.get(r.title)!.values[formulaIds.ClampBad] as { error?: string };
    assert.ok(clampErr && typeof clampErr === 'object', `expected error marker, got ${JSON.stringify(clampErr)}`);
    assert.ok(
      String(clampErr.error).includes('clamp() needs min to be at most max'),
      `expected clamp bounds error, got ${JSON.stringify(clampErr)}`,
    );
  }

  // startsWith(prop("T"), "ab") & endsWith(prop("T"), "yz")
  assert.equal(byTitle.get('r9')!.values[formulaIds.StartsAb], true);
  assert.equal(byTitle.get('r-4')!.values[formulaIds.StartsAb], false);
  assert.equal(byTitle.get('r0')!.values[formulaIds.StartsAb], true);
  assert.equal(byTitle.get('r12')!.values[formulaIds.StartsAb], false);

  assert.equal(byTitle.get('r9')!.values[formulaIds.EndsYz], false);
  assert.equal(byTitle.get('r-4')!.values[formulaIds.EndsYz], true);
  assert.equal(byTitle.get('r0')!.values[formulaIds.EndsYz], true);
  assert.equal(byTitle.get('r12')!.values[formulaIds.EndsYz], false);

  // weekday(prop("D"))
  for (const r of seedRows) {
    assert.equal(byTitle.get(r.title)!.values[formulaIds.WeekdayD], expectedIsoWeekday(r.d), `weekday for ${r.d}`);
  }

  // startOfMonth(prop("D")) & endOfMonth(prop("D"))
  const expectedMonths: Record<string, { start: string; end: string }> = {
    r9: { start: '2026-02-01', end: '2026-02-28' },
    'r-4': { start: '2028-02-01', end: '2028-02-29' },
    r0: { start: '2026-12-01', end: '2026-12-31' },
    r12: { start: '2026-03-01', end: '2026-03-31' },
  };
  for (const [title, exp] of Object.entries(expectedMonths)) {
    const startVal = byTitle.get(title)!.values[formulaIds.StartMonthD];
    const endVal = byTitle.get(title)!.values[formulaIds.EndMonthD];
    assert.equal(typeof startVal, 'string');
    assert.equal(typeof endVal, 'string');
    assert.ok(String(startVal).startsWith(exp.start), `startOfMonth(${title}): ${startVal}`);
    assert.ok(String(endVal).startsWith(exp.end), `endOfMonth(${title}): ${endVal}`);
  }

  // Validate endpoint: accepts new function and rejects sqrt("a") with type error.
  const okVal = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/formula/validate`,
    headers: auth(editor.token),
    payload: { expression: 'clamp(prop("N"), 0, 10)' },
  });
  assert.equal(okVal.statusCode, 200, okVal.body);
  const okBody = JSON.parse(okVal.body) as { ok: boolean; resultType: string; preview: unknown };
  assert.equal(okBody.ok, true);
  assert.equal(okBody.resultType, 'number');

  const badVal = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/formula/validate`,
    headers: auth(editor.token),
    payload: { expression: 'sqrt("a")' },
  });
  assert.equal(badVal.statusCode, 200, badVal.body);
  const badBody = JSON.parse(badVal.body) as { ok: boolean; error: string };
  assert.equal(badBody.ok, false);
  assert.ok(badBody.error.includes('number') && badBody.error.includes('string'), `unexpected error: ${badBody.error}`);
});
