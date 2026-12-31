// Jotbury — Notion `unique_id` (auto ID) imports as an autonumber property: imported numbers and prefix are kept, the
// per-database counter continues at max(imported) + 1, every row-create path continues the sequence, the cells stay
// read-only, and re-running the import neither renumbers rows nor moves the counter. Fake data only.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
  ForbiddenError,
  createProperty,
  createRow,
  getDatabase,
  listRows,
  readAutonumberCounter,
  setImportedAutonumbers,
} from '../src/databases/service.ts';
import { MAX_AUTONUMBER } from '../src/databases/formula.ts';
import { resetBadTokenLimiter } from '../src/tokens/auth.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';
import { importNotionBundle } from './helpers/whole-bundle.ts';

type App = ReturnType<typeof buildApp>;

// Connect with the whole URL, as the app and the other tests do: the staging box puts the SCRAM password in it.
const SUPER_CFG: pg.ConnectionConfig = process.env.DATABASE_URL
  ? { connectionString: process.env.DATABASE_URL }
  : { host: '/tmp', user: 'postgres', database: 'notion_test' };

interface Actor {
  userId: string;
  email: string;
  jwt: string;
  workspaceId: string;
}

let app: App;
let superC: pg.Client;
let tmpRoot: string;
let owner: Actor;
let viewer: Actor;

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function registerActor(label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `autonum-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `Autonum ${label}` },
  });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const wsRes = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) });
  const workspaces = JSON.parse(wsRes.body) as Array<{ id: string }>;
  return { userId: body.user.id, email, jwt: body.accessToken, workspaceId: workspaces[0].id };
}

interface FakeRow {
  id: string;
  title: string;
  n: number | null;
  edited?: string;
}

/** Write a one-database bundle whose `idName` property is a Notion unique_id (or `null` to leave it out). */
function writeBundle(
  dir: string,
  opts: { dbId: string; prefix: string | null; rows: FakeRow[]; idName?: string | null },
): void {
  fs.mkdirSync(path.join(dir, 'databases'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'rows'), { recursive: true });
  const idName = opts.idName === undefined ? 'ID' : opts.idName;
  const properties: Record<string, unknown> = { Name: { id: 'title', name: 'Name', type: 'title', title: {} } };
  if (idName) properties[idName] = { id: 'p_uid', name: idName, type: 'unique_id', unique_id: { prefix: opts.prefix } };
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      version: 1,
      exportedAt: '2026-12-01T00:00:00.000Z',
      databaseIds: [opts.dbId],
      pageIds: [],
      rowIds: opts.rows.map((r) => r.id),
      lastEdited: {},
      files: {},
    }),
  );
  fs.writeFileSync(
    path.join(dir, 'databases', `${opts.dbId}.json`),
    JSON.stringify({
      database: {
        object: 'database',
        id: opts.dbId,
        created_time: '2026-12-01T00:00:00.000Z',
        last_edited_time: '2026-12-01T00:00:00.000Z',
        title: [{ type: 'text', plain_text: 'Autonumber DB' }],
        parent: { type: 'workspace', workspace: true },
        properties,
      },
      rowIds: opts.rows.map((r) => r.id),
    }),
  );
  for (const r of opts.rows) {
    const rowProps: Record<string, unknown> = {
      Name: { id: 'title', type: 'title', title: [{ type: 'text', plain_text: r.title }] },
    };
    if (idName) rowProps[idName] = { id: 'p_uid', type: 'unique_id', unique_id: { number: r.n, prefix: opts.prefix } };
    fs.writeFileSync(
      path.join(dir, 'rows', `${r.id}.json`),
      JSON.stringify({
        page: {
          object: 'page',
          id: r.id,
          created_time: '2026-12-01T00:00:00.000Z',
          last_edited_time: r.edited ?? '2026-12-01T01:00:00.000Z',
          parent: { type: 'database_id', database_id: opts.dbId },
          properties: rowProps,
        },
        blocks: [],
      }),
    );
  }
}

function jotburyDbId(dir: string, notionDbId: string): string {
  const idMap = JSON.parse(fs.readFileSync(path.join(dir, 'idmap.json'), 'utf8')) as {
    entries: Record<string, { jotburyId: string }>;
  };
  return idMap.entries[notionDbId].jotburyId;
}

async function counterOf(databaseId: string): Promise<number | null> {
  const r = await superC.query('SELECT last_value FROM database_counters WHERE database_id = $1', [databaseId]);
  return r.rows.length ? Number(r.rows[0].last_value) : null;
}

async function valuesByTitle(databaseId: string, propId: string): Promise<Map<string, unknown>> {
  const rows = await listRows(owner.userId, databaseId, { limit: 200 });
  return new Map(rows.items.map((r) => [r.title, r.values[propId]]));
}

async function allNumbers(databaseId: string, propId: string): Promise<number[]> {
  const r = await superC.query(
    `SELECT (v.value #>> '{}')::int AS n FROM database_row_values v JOIN pages p ON p.id = v.page_id
      WHERE p.database_id = $1 AND v.property_id = $2 ORDER BY 1`,
    [databaseId, propId],
  );
  return r.rows.map((x) => Number(x.n));
}

async function mintToken(scopes: string[]): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/tokens`,
    headers: auth(owner.jwt),
    payload: { name: 'autonumber test', scopes },
  });
  assert.equal(res.statusCode, 201, res.body);
  return (JSON.parse(res.body) as { token: string }).token;
}

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-autonum-test-'));
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
  await app.ready();
  owner = await registerActor('owner');
  viewer = await registerActor('viewer');
  const inv = await app.inject({
    method: 'POST',
    url: '/invites',
    headers: auth(owner.jwt),
    payload: { workspaceId: owner.workspaceId, email: viewer.email, role: 'viewer' },
  });
  assert.equal(inv.statusCode, 200, inv.body);
  const acc = await app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: auth(viewer.jwt),
    payload: { token: await mailedInviteToken(inv) },
  });
  assert.equal(acc.statusCode, 200, acc.body);
});

after(async () => {
  resetBadTokenLimiter();
  await app.close();
  await superC.end();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('unique_id imports as autonumber: numbers and prefix kept, every create path continues at max+1, reruns change nothing', async () => {
  const dir = path.join(tmpRoot, 'main');
  const dbId = crypto.randomUUID();
  const rows: FakeRow[] = [
    { id: crypto.randomUUID(), title: 'Five', n: 5 },
    { id: crypto.randomUUID(), title: 'One', n: 1 },
    { id: crypto.randomUUID(), title: 'Nine', n: 9 },
  ];
  writeBundle(dir, { dbId, prefix: 'MJM', rows });

  // Dry run: reports the ID range and the next number, writes nothing.
  const dry = await importNotionBundle({ bundleDir: dir, workspaceId: owner.workspaceId, asUserId: owner.userId, dryRun: true });
  assert.deepEqual(dry.databases[0].autonumbers, [{ notionPropId: 'p_uid', rows: 3, min: 1, max: 9, next: 10, exhausted: false }]);
  assert.equal(fs.existsSync(path.join(dir, 'idmap.json')), false);

  const r1 = await importNotionBundle({ bundleDir: dir, workspaceId: owner.workspaceId, asUserId: owner.userId });
  assert.deepEqual(r1.failures, []);
  assert.deepEqual(r1.databases[0].autonumbers, [{ notionPropId: 'p_uid', rows: 3, min: 1, max: 9, next: 10, exhausted: false }]);
  const wdb = jotburyDbId(dir, dbId);
  const db = await getDatabase(owner.userId, wdb);
  const idProp = db.properties.find((p) => p.name === 'ID')!;
  assert.equal(idProp.type, 'autonumber');
  assert.deepEqual(idProp.config, { prefix: 'MJM-' });
  assert.deepEqual(Object.fromEntries(await valuesByTitle(wdb, idProp.id)), { Five: 5, One: 1, Nine: 9 });
  assert.equal(await counterOf(wdb), 9);

  // Every create path continues the sequence: app route, /v1, MCP, CSV import, duplicate row.
  const uiRes = await app.inject({
    method: 'POST',
    url: `/databases/${wdb}/rows`,
    headers: auth(owner.jwt),
    payload: { title: 'Via UI' },
  });
  assert.equal(uiRes.statusCode, 200, uiRes.body);
  const uiRow = JSON.parse(uiRes.body) as { id: string; values: Record<string, unknown> };
  assert.equal(uiRow.values[idProp.id], 10);

  const writeTok = await mintToken(['databases:write']);
  const v1Res = await app.inject({
    method: 'POST',
    url: `/v1/databases/${wdb}/rows`,
    headers: auth(writeTok),
    payload: { title: 'Via v1' },
  });
  assert.equal(v1Res.statusCode, 201, v1Res.body);

  const mcpRes = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: { ...auth(writeTok), accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
    payload: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'create_row', arguments: { databaseId: wdb, title: 'Via MCP' } },
    },
  });
  assert.equal(mcpRes.statusCode, 200, mcpRes.body);
  assert.ok(!mcpRes.body.includes('"isError":true'), mcpRes.body);

  const titleProp = db.properties.find((p) => p.type === 'title')!;
  const csvRes = await app.inject({
    method: 'POST',
    url: `/databases/${wdb}/import.csv`,
    headers: auth(owner.jwt),
    payload: { mapping: { Name: titleProp.id }, csv: 'Name\nVia CSV\n' },
  });
  assert.equal(csvRes.statusCode, 200, csvRes.body);

  const dupRes = await app.inject({ method: 'POST', url: `/rows/${uiRow.id}/duplicate`, headers: auth(owner.jwt) });
  assert.equal(dupRes.statusCode, 200, dupRes.body);

  const after = await valuesByTitle(wdb, idProp.id);
  assert.equal(after.get('Via v1'), 11);
  assert.equal(after.get('Via MCP'), 12);
  assert.equal(after.get('Via CSV'), 13);
  assert.deepEqual(await allNumbers(wdb, idProp.id), [1, 5, 9, 10, 11, 12, 13, 14]);
  assert.equal(await counterOf(wdb), 14);

  // Read-only on every update path, as for any autonumber column.
  const patch = await app.inject({
    method: 'PATCH',
    url: `/rows/${uiRow.id}`,
    headers: auth(owner.jwt),
    payload: { values: { [idProp.id]: 99 } },
  });
  assert.equal(patch.statusCode, 400, patch.body);
  const bulk = await app.inject({
    method: 'PATCH',
    url: `/databases/${wdb}/rows/bulk`,
    headers: auth(owner.jwt),
    payload: { pageIds: [uiRow.id], values: { [idProp.id]: 99 } },
  });
  assert.equal(bulk.statusCode, 400, bulk.body);
  const v1Patch = await app.inject({
    method: 'PATCH',
    url: `/v1/rows/${uiRow.id}`,
    headers: auth(writeTok),
    payload: { values: { [idProp.id]: 99 } },
  });
  assert.equal(v1Patch.statusCode, 400, v1Patch.body);
  // By name, a write-only key's value for a read-only property is skipped silently (writeonly-oracles.test.ts).
  const v1ByName = await app.inject({
    method: 'PATCH',
    url: `/v1/rows/${uiRow.id}`,
    headers: auth(writeTok),
    payload: { values: { ID: 99 } },
  });
  assert.equal(v1ByName.statusCode, 200, v1ByName.body);
  assert.equal((await valuesByTitle(wdb, idProp.id)).get('Via UI'), 10);

  // A dry run against the database already in Jotbury reports the capacity from its counter, not just the import.
  const dry2 = await importNotionBundle({ bundleDir: dir, workspaceId: owner.workspaceId, asUserId: owner.userId, dryRun: true });
  assert.deepEqual(dry2.databases[0].autonumbers, [{ notionPropId: 'p_uid', rows: 3, min: 1, max: 9, next: 15, exhausted: false }]);

  // Rerun, unchanged bundle: nothing renumbered, counter unchanged, Jotbury-made rows keep their numbers.
  const r2 = await importNotionBundle({ bundleDir: dir, workspaceId: owner.workspaceId, asUserId: owner.userId });
  assert.deepEqual(r2.failures, []);
  assert.equal(r2.rows.skipped, 3);
  assert.deepEqual(r2.databases[0].autonumbers, [{ notionPropId: 'p_uid', rows: 3, min: 1, max: 9, next: 15, exhausted: false }]);
  assert.deepEqual(await allNumbers(wdb, idProp.id), [1, 5, 9, 10, 11, 12, 13, 14]);
  assert.equal(await counterOf(wdb), 14);

  // Rerun with an edited Notion row (update path) and a new Notion row: the edit keeps its number, the new row gets
  // the number Notion gave it, the counter moves only past it.
  rows[0] = { ...rows[0], title: 'Five edited', edited: '2026-12-02T00:00:00.000Z' };
  rows.push({ id: crypto.randomUUID(), title: 'Twenty', n: 20 });
  writeBundle(dir, { dbId, prefix: 'MJM', rows });
  const addHeldBackRows = true; // the table has rows made in Jotbury, too
  const r3 = await importNotionBundle({ bundleDir: dir, workspaceId: owner.workspaceId, asUserId: owner.userId, addHeldBackRows });
  assert.deepEqual(r3.failures, []);
  assert.equal(r3.rows.updated, 1);
  assert.equal(r3.rows.created, 1);
  const v3 = await valuesByTitle(wdb, idProp.id);
  assert.equal(v3.get('Five edited'), 5);
  assert.equal(v3.get('Twenty'), 20);
  assert.equal(await counterOf(wdb), 20);
  assert.deepEqual(await allNumbers(wdb, idProp.id), [1, 5, 9, 10, 11, 12, 13, 14, 20]);

  // A new Notion row whose number a Jotbury-made row already holds fails loudly; no duplicate number is stored.
  rows.push({ id: crypto.randomUUID(), title: 'Clash', n: 11 });
  writeBundle(dir, { dbId, prefix: 'MJM', rows });
  const r4 = await importNotionBundle({ bundleDir: dir, workspaceId: owner.workspaceId, asUserId: owner.userId, addHeldBackRows });
  assert.ok(r4.failures.some((f) => f.id === `${dbId}:p_uid` && f.kind === 'property'), JSON.stringify(r4.failures));
  const nums = await allNumbers(wdb, idProp.id);
  assert.equal(new Set(nums).size, nums.length, `duplicate numbers: ${nums.join(',')}`);
});

test('20 concurrent row creates after an import get 20 distinct numbers continuing at max+1', async () => {
  const dir = path.join(tmpRoot, 'concurrent');
  const dbId = crypto.randomUUID();
  writeBundle(dir, {
    dbId,
    prefix: null,
    rows: [
      { id: crypto.randomUUID(), title: 'A', n: 2 },
      { id: crypto.randomUUID(), title: 'B', n: 162 },
      { id: crypto.randomUUID(), title: 'C', n: 40 },
    ],
  });
  const r = await importNotionBundle({ bundleDir: dir, workspaceId: owner.workspaceId, asUserId: owner.userId });
  assert.deepEqual(r.failures, []);
  const wdb = jotburyDbId(dir, dbId);
  const idProp = (await getDatabase(owner.userId, wdb)).properties.find((p) => p.name === 'ID')!;
  assert.equal(idProp.type, 'autonumber');
  assert.deepEqual(idProp.config, {});

  const created = await Promise.all(
    Array.from({ length: 20 }, (_, i) => createRow(owner.userId, wdb, { title: `Concurrent ${i}` })),
  );
  const got = created.map((row) => row.values[idProp.id] as number).sort((a, b) => a - b);
  assert.deepEqual(got, Array.from({ length: 20 }, (_, i) => 163 + i));
  assert.equal(await counterOf(wdb), 182);
});

test('legacy and edge mappings: an existing number column stays a number, other types are left alone, long prefixes fail, empty databases', async () => {
  // A database imported before this change has its unique_id as a plain number column: a rerun keeps writing numbers.
  const dir = path.join(tmpRoot, 'legacy');
  const dbId = crypto.randomUUID();
  const rows: FakeRow[] = [{ id: crypto.randomUUID(), title: 'Old', n: 7 }];
  writeBundle(dir, { dbId, prefix: null, rows, idName: null });
  assert.deepEqual(
    (await importNotionBundle({ bundleDir: dir, workspaceId: owner.workspaceId, asUserId: owner.userId })).failures,
    [],
  );
  const wdb = jotburyDbId(dir, dbId);
  const legacy = await createProperty(owner.userId, wdb, { name: 'ID', type: 'number', config: { format: 'number' } });
  rows[0] = { ...rows[0], edited: '2026-12-02T00:00:00.000Z' };
  writeBundle(dir, { dbId, prefix: null, rows });
  const r = await importNotionBundle({ bundleDir: dir, workspaceId: owner.workspaceId, asUserId: owner.userId });
  assert.deepEqual(r.failures, []);
  assert.equal(r.warningsByKind.unique_id_legacy_number, 1);
  assert.equal(r.databases[0].autonumbers, undefined);
  assert.equal((await valuesByTitle(wdb, legacy.id)).get('Old'), 7);

  // An existing same-named column of another type is left alone and named.
  const dir2 = path.join(tmpRoot, 'wrongtype');
  const dbId2 = crypto.randomUUID();
  writeBundle(dir2, { dbId: dbId2, prefix: null, rows: [], idName: null });
  await importNotionBundle({ bundleDir: dir2, workspaceId: owner.workspaceId, asUserId: owner.userId });
  const text = await createProperty(owner.userId, jotburyDbId(dir2, dbId2), { name: 'ID', type: 'text', config: {} });
  writeBundle(dir2, { dbId: dbId2, prefix: null, rows: [] });
  const r2 = await importNotionBundle({ bundleDir: dir2, workspaceId: owner.workspaceId, asUserId: owner.userId });
  assert.deepEqual([r2.failures, r2.refresh!.columnsLeft], [[], [{ databaseId: dbId2, jotburyId: text.id, inNotion: 'unique_id', inJotbury: 'text' }]]);

  // A prefix too long for Jotbury (12 characters including the dash) fails the column loudly instead of truncating it.
  const dir3 = path.join(tmpRoot, 'longprefix');
  const dbId3 = crypto.randomUUID();
  writeBundle(dir3, { dbId: dbId3, prefix: 'ABCDEFGHIJKL', rows: [{ id: crypto.randomUUID(), title: 'X', n: 1 }] });
  const r3 = await importNotionBundle({ bundleDir: dir3, workspaceId: owner.workspaceId, asUserId: owner.userId });
  assert.ok(r3.failures.some((f) => f.id === `${dbId3}:p_uid` && f.kind === 'property'));

  // No rows, and a row without a number: the column is created, the counter starts where Notion left it.
  const dir4 = path.join(tmpRoot, 'empty');
  const dbId4 = crypto.randomUUID();
  writeBundle(dir4, { dbId: dbId4, prefix: 'T', rows: [] });
  const dry4 = await importNotionBundle({ bundleDir: dir4, workspaceId: owner.workspaceId, asUserId: owner.userId, dryRun: true });
  assert.deepEqual(dry4.databases[0].autonumbers, [{ notionPropId: 'p_uid', rows: 0, min: null, max: null, next: 1, exhausted: false }]);
  const r4 = await importNotionBundle({ bundleDir: dir4, workspaceId: owner.workspaceId, asUserId: owner.userId });
  assert.deepEqual(r4.databases[0].autonumbers, [{ notionPropId: 'p_uid', rows: 0, min: null, max: null, next: 1, exhausted: false }]);
  writeBundle(dir4, {
    dbId: dbId4,
    prefix: 'T',
    rows: [
      { id: crypto.randomUUID(), title: 'Numbered', n: 4 },
      { id: crypto.randomUUID(), title: 'Unnumbered', n: null },
    ],
  });
  const r5 = await importNotionBundle({ bundleDir: dir4, workspaceId: owner.workspaceId, asUserId: owner.userId });
  assert.deepEqual(r5.failures, []);
  const wdb4 = jotburyDbId(dir4, dbId4);
  const idProp4 = (await getDatabase(owner.userId, wdb4)).properties.find((p) => p.name === 'ID')!;
  const v5 = await valuesByTitle(wdb4, idProp4.id);
  assert.equal(v5.get('Numbered'), 4);
  assert.equal(v5.get('Unnumbered'), 2); // allocated by row create (after Numbered took 1, then was set to 4)
  assert.equal(await counterOf(wdb4), 4);
});

test('setImportedAutonumbers refuses bad input and callers without write access', async () => {
  const dir = path.join(tmpRoot, 'svc');
  const dbId = crypto.randomUUID();
  const rowA = crypto.randomUUID();
  writeBundle(dir, { dbId, prefix: null, rows: [{ id: rowA, title: 'Row', n: 3 }] });
  await importNotionBundle({ bundleDir: dir, workspaceId: owner.workspaceId, asUserId: owner.userId, openToWorkspace: true });
  const wdb = jotburyDbId(dir, dbId);
  const db = await getDatabase(owner.userId, wdb);
  const idProp = db.properties.find((p) => p.name === 'ID')!;
  const titleProp = db.properties.find((p) => p.type === 'title')!;
  const row = (await listRows(owner.userId, wdb)).items[0];
  const other = await createRow(owner.userId, wdb, { title: 'Other' });

  await assert.rejects(() => setImportedAutonumbers(owner.userId, crypto.randomUUID(), idProp.id, []), NotFoundError);
  await assert.rejects(
    () => setImportedAutonumbers(viewer.userId, wdb, idProp.id, [{ rowId: row.id, value: 3 }]),
    ForbiddenError,
  );
  await assert.rejects(
    () => setImportedAutonumbers(owner.userId, wdb, titleProp.id, [{ rowId: row.id, value: 3 }]),
    BadRequestError,
  );
  for (const value of [0, -1, 1.5, MAX_AUTONUMBER + 1, Number.MAX_SAFE_INTEGER]) {
    await assert.rejects(
      () => setImportedAutonumbers(owner.userId, wdb, idProp.id, [{ rowId: row.id, value }]),
      BadRequestError,
    );
  }
  await assert.rejects(
    () =>
      setImportedAutonumbers(owner.userId, wdb, idProp.id, [
        { rowId: row.id, value: 3 },
        { rowId: other.id, value: 3 },
      ]),
    BadRequestError,
  );
  await assert.rejects(
    () => setImportedAutonumbers(owner.userId, wdb, idProp.id, [{ rowId: crypto.randomUUID(), value: 8 }]),
    BadRequestError,
  );
  await assert.rejects(
    () => setImportedAutonumbers(owner.userId, wdb, idProp.id, [{ rowId: other.id, value: 3 }]),
    ConflictError,
  );
  // Nothing above changed a value or the counter.
  assert.deepEqual(await allNumbers(wdb, idProp.id), [3, 4]);
  assert.equal(await counterOf(wdb), 4);

  // The happy path is idempotent and only ever raises the counter.
  assert.deepEqual(await setImportedAutonumbers(owner.userId, wdb, idProp.id, [{ rowId: other.id, value: 2 }]), {
    updated: 1,
    lastValue: 4,
  });
  assert.deepEqual(await setImportedAutonumbers(owner.userId, wdb, idProp.id, [{ rowId: other.id, value: 2 }]), {
    updated: 0,
    lastValue: 4,
  });
});

async function rowAuditCount(rowId: string): Promise<number> {
  const r = await superC.query(
    "SELECT count(*)::int AS n FROM audit_log WHERE action = 'row.update' AND target_type = 'row' AND target_id = $1",
    [rowId],
  );
  return Number(r.rows[0].n);
}

test('imported numbers are written to each row\'s own history, once, and never again on a re-run', async () => {
  const dir = path.join(tmpRoot, 'audit');
  const dbId = crypto.randomUUID();
  writeBundle(dir, {
    dbId,
    prefix: null,
    rows: [
      { id: crypto.randomUUID(), title: 'P', n: 7 },
      { id: crypto.randomUUID(), title: 'Q', n: 3 },
    ],
  });
  const r = await importNotionBundle({ bundleDir: dir, workspaceId: owner.workspaceId, asUserId: owner.userId });
  assert.deepEqual(r.failures, []);
  const wdb = jotburyDbId(dir, dbId);
  const idProp = (await getDatabase(owner.userId, wdb)).properties.find((p) => p.name === 'ID')!;
  const rows = (await listRows(owner.userId, wdb)).items;
  for (const row of rows) {
    assert.equal(await rowAuditCount(row.id), 1, row.title);
    const a = await superC.query(
      "SELECT actor_user_id, meta FROM audit_log WHERE action = 'row.update' AND target_type = 'row' AND target_id = $1",
      [row.id],
    );
    assert.equal(a.rows[0].actor_user_id, owner.userId);
    assert.deepEqual(a.rows[0].meta, { databaseId: wdb, propertyIds: [idProp.id] });
  }
  const dbLevel = await superC.query(
    "SELECT count(*)::int AS n FROM audit_log WHERE action = 'row.update' AND target_id = $1",
    [wdb],
  );
  assert.equal(Number(dbLevel.rows[0].n), 0);
  await importNotionBundle({ bundleDir: dir, workspaceId: owner.workspaceId, asUserId: owner.userId });
  for (const row of rows) assert.equal(await rowAuditCount(row.id), 1, `re-run audited ${row.title}`);
});

test('the counter stops with a conflict at MAX_AUTONUMBER instead of returning a rounded or repeated number', async () => {
  assert.equal(MAX_AUTONUMBER, 2 ** 31 - 1);
  const dir = path.join(tmpRoot, 'limit');
  const dbId = crypto.randomUUID();
  writeBundle(dir, { dbId, prefix: null, rows: [{ id: crypto.randomUUID(), title: 'Top', n: MAX_AUTONUMBER - 1 }] });
  const r = await importNotionBundle({ bundleDir: dir, workspaceId: owner.workspaceId, asUserId: owner.userId });
  assert.deepEqual(r.failures, []);
  const wdb = jotburyDbId(dir, dbId);
  const idProp = (await getDatabase(owner.userId, wdb)).properties.find((p) => p.name === 'ID')!;
  assert.equal(await counterOf(wdb), MAX_AUTONUMBER - 1);

  const last = await createRow(owner.userId, wdb, { title: 'Last' });
  assert.equal(last.values[idProp.id], MAX_AUTONUMBER);
  await assert.rejects(() => createRow(owner.userId, wdb, { title: 'Over' }), ConflictError);
  const ui = await app.inject({ method: 'POST', url: `/databases/${wdb}/rows`, headers: auth(owner.jwt), payload: { title: 'Over UI' } });
  assert.equal(ui.statusCode, 409, ui.body);
  assert.match(ui.body, /autonumber/);
  assert.equal(await counterOf(wdb), MAX_AUTONUMBER);
  const titles = (await listRows(owner.userId, wdb)).items.map((x) => x.title).sort();
  assert.deepEqual(titles, ['Last', 'Top']);

  // MCP create_row returns the limit message itself, not a generic failure.
  const tok = await mintToken(['databases:write']);
  const mcp = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: { ...auth(tok), accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'create_row', arguments: { databaseId: wdb, title: 'Over MCP' } } },
  });
  assert.equal(mcp.statusCode, 200, mcp.body);
  assert.match(mcp.body, /"isError":true/);
  assert.match(mcp.body, /autonumber limit reached for this database \(2147483647\)/);

  // A dry run reads the used-up counter even though the imported numbers stop below the limit.
  const dryFull = await importNotionBundle({ bundleDir: dir, workspaceId: owner.workspaceId, asUserId: owner.userId, dryRun: true });
  assert.deepEqual(dryFull.databases[0].autonumbers, [
    { notionPropId: 'p_uid', rows: 1, min: MAX_AUTONUMBER - 1, max: MAX_AUTONUMBER - 1, next: null, exhausted: true },
  ]);

  // A counter already past the limit (written outside Jotbury) is refused too, never converted or overflowed in SQL:
  // a 409, the counter unchanged, no row.
  for (const stored of ['9007199254740991', '9223372036854775807']) {
    await superC.query('UPDATE database_counters SET last_value = $2 WHERE database_id = $1', [wdb, stored]);
    await assert.rejects(() => createRow(owner.userId, wdb, { title: 'Way over' }), ConflictError);
    const res = await app.inject({ method: 'POST', url: `/databases/${wdb}/rows`, headers: auth(owner.jwt), payload: { title: 'Way over UI' } });
    assert.equal(res.statusCode, 409, `${stored}: ${res.body}`);
    const c = await superC.query('SELECT last_value::text AS v FROM database_counters WHERE database_id = $1', [wdb]);
    assert.equal(c.rows[0].v, stored);
  }
  assert.deepEqual((await listRows(owner.userId, wdb)).items.map((x) => x.title).sort(), ['Last', 'Top']);
});

test('an import that already used the last number reports the counter as exhausted, and creates get a 409', async () => {
  const dir = path.join(tmpRoot, 'exhausted');
  const dbId = crypto.randomUUID();
  writeBundle(dir, { dbId, prefix: null, rows: [{ id: crypto.randomUUID(), title: 'Max', n: MAX_AUTONUMBER }] });
  const want = [{ notionPropId: 'p_uid', rows: 1, min: MAX_AUTONUMBER, max: MAX_AUTONUMBER, next: null, exhausted: true }];
  const dry = await importNotionBundle({ bundleDir: dir, workspaceId: owner.workspaceId, asUserId: owner.userId, dryRun: true });
  assert.deepEqual(dry.databases[0].autonumbers, want);
  const r = await importNotionBundle({ bundleDir: dir, workspaceId: owner.workspaceId, asUserId: owner.userId });
  assert.deepEqual(r.failures, []);
  assert.deepEqual(r.databases[0].autonumbers, want);
  const wdb = jotburyDbId(dir, dbId);
  assert.equal(await counterOf(wdb), MAX_AUTONUMBER);
  const res = await app.inject({ method: 'POST', url: `/databases/${wdb}/rows`, headers: auth(owner.jwt), payload: { title: 'Over' } });
  assert.equal(res.statusCode, 409, res.body);
  assert.equal(await counterOf(wdb), MAX_AUTONUMBER);
  assert.deepEqual((await listRows(owner.userId, wdb)).items.map((x) => x.title), ['Max']);
});

test('readAutonumberCounter: 0 before any number was given, NotFound for an unknown database', async () => {
  const dir = path.join(tmpRoot, 'nocounter');
  const dbId = crypto.randomUUID();
  writeBundle(dir, { dbId, prefix: null, rows: [], idName: null });
  await importNotionBundle({ bundleDir: dir, workspaceId: owner.workspaceId, asUserId: owner.userId });
  assert.equal(await readAutonumberCounter(owner.userId, jotburyDbId(dir, dbId)), 0);
  await assert.rejects(() => readAutonumberCounter(owner.userId, crypto.randomUUID()), NotFoundError);
});
