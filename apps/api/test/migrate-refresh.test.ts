// "Refresh during the move" (owner decision 2026-12-17): Notion changes are copied into Jotbury on request, but anything edited
// in Jotbury after the last copy is Jotbury-newer, counts as cut over, and is never overwritten. Fake data only.

import { listBlocks, updateBlock } from '../src/blocks/service.ts';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { createProperty, getDatabase, getRow, updateDatabase, updateRow } from '../src/databases/service.ts';
import { getPage, updatePage } from '../src/pages/service.ts';
import { cliErrorCode, parseMigrateArgs } from '../src/migrate/cli.ts';
import { databaseFingerprint, formatRefreshSummary, readJotburyStates } from '../src/migrate/import.ts';
import type { IdMapFile, MigrationReport } from '../src/migrate/types.ts';
import { importNotionBundle, runCli } from './helpers/whole-bundle.ts';

type App = ReturnType<typeof buildApp>;

let app: App;
let tmpRoot: string;
let ownerId: string;
let workspaceId: string;
let seq = 0;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-refresh-'));
  app = buildApp();
  await app.ready();
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: {
      email: `refresh-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}@example.com`,
      password: 'password123',
      name: 'Refresh Owner',
    },
  });
  assert.equal(reg.statusCode, 200);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  ownerId = body.user.id;
  const ws = await app.inject({
    method: 'GET',
    url: '/workspaces',
    headers: { authorization: `Bearer ${body.accessToken}` },
  });
  workspaceId = (JSON.parse(ws.body) as Array<{ id: string }>)[0].id;
});

after(async () => {
  await app.close();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

interface Ids {
  dir: string;
  db: string;
  target: string;
  row: string;
  rowB: string;
  targetRow: string;
  page: string;
}

interface Version {
  dbEdited: string;
  dbName: string;
  titleProp: string;
  rowEdited: string;
  rowTitle: string;
  rowNote: string;
  rowRel: boolean;
  pageEdited: string;
  pageTitle: string;
}

const V1: Version = {
  dbEdited: '2026-12-01T10:00:00.000Z',
  dbName: 'Fake Tracker',
  titleProp: 'Name',
  rowEdited: '2026-12-01T10:00:00.000Z',
  rowTitle: 'Row One',
  rowNote: 'first',
  rowRel: true,
  pageEdited: '2026-12-01T10:00:00.000Z',
  pageTitle: 'Fake Page',
};
const V2: Version = {
  ...V1,
  dbEdited: '2026-12-02T10:00:00.000Z',
  dbName: 'Fake Tracker Renamed',
  rowEdited: '2026-12-02T10:00:00.000Z',
  rowTitle: 'Row One Notion',
  rowNote: 'second',
  rowRel: false,
  pageEdited: '2026-12-02T10:00:00.000Z',
  pageTitle: 'Fake Page Notion',
};

function newBundle(): Ids {
  const dir = path.join(tmpRoot, `b${seq++}`);
  for (const d of ['databases', 'pages', 'rows', 'files', 'synced']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  return {
    dir,
    db: crypto.randomUUID(),
    target: crypto.randomUUID(),
    row: crypto.randomUUID(),
    rowB: crypto.randomUUID(),
    targetRow: crypto.randomUUID(),
    page: crypto.randomUUID(),
  };
}

const rt = (text: string) => [{ type: 'text', plain_text: text }];

/** Writes the bundle exactly as an export of the fake Notion workspace would at this version. */
function writeBundle(ids: Ids, v: Version) {
  const w = (sub: string, id: string, data: unknown) =>
    fs.writeFileSync(path.join(ids.dir, sub, `${id}.json`), JSON.stringify(data));
  fs.writeFileSync(
    path.join(ids.dir, 'manifest.json'),
    JSON.stringify({
      version: 1,
      exportedAt: '2026-12-01T00:00:00.000Z',
      databaseIds: [ids.db, ids.target],
      pageIds: [ids.page],
      rowIds: [ids.row, ids.rowB, ids.targetRow],
      lastEdited: {},
      files: {},
    }),
  );
  w('databases', ids.target, {
    database: {
      object: 'database',
      id: ids.target,
      created_time: '2026-12-01T00:00:00.000Z',
      last_edited_time: '2026-12-01T00:00:00.000Z',
      title: rt('Fake Target'),
      parent: { type: 'workspace', workspace: true },
      properties: { Name: { id: 'title', name: 'Name', type: 'title', title: {} } },
    },
    rowIds: [ids.targetRow],
  });
  w('databases', ids.db, {
    database: {
      object: 'database',
      id: ids.db,
      created_time: '2026-12-01T00:00:00.000Z',
      last_edited_time: v.dbEdited,
      title: rt(v.dbName),
      parent: { type: 'workspace', workspace: true },
      properties: {
        [v.titleProp]: { id: 'title', name: v.titleProp, type: 'title', title: {} },
        Note: { id: 'p_note', name: 'Note', type: 'rich_text', rich_text: {} },
        Rel: { id: 'p_rel', name: 'Rel', type: 'relation', relation: { database_id: ids.target, type: 'single_property' } },
        FStr: { id: 'p_fstr', name: 'FStr', type: 'formula', formula: { expression: 'style("x", "bold")' } },
      },
    },
    rowIds: [ids.row, ids.rowB],
  });
  const rowPage = (id: string, title: string, edited: string, note: string, rel: boolean) => ({
    page: {
      object: 'page',
      id,
      created_time: '2026-12-01T00:00:00.000Z',
      last_edited_time: edited,
      parent: { type: 'database_id', database_id: ids.db },
      properties: {
        [v.titleProp]: { id: 'title', type: 'title', title: rt(title) },
        Note: { id: 'p_note', type: 'rich_text', rich_text: rt(note) },
        Rel: { id: 'p_rel', type: 'relation', relation: rel ? [{ id: ids.targetRow }] : [] },
        FStr: { id: 'p_fstr', type: 'formula', formula: { type: 'string', string: `f-${note}` } },
      },
    },
    blocks: [
      { object: 'block', id: `b-${id}`, type: 'paragraph', paragraph: { rich_text: rt(`body ${note}`) } },
    ],
  });
  w('rows', ids.row, rowPage(ids.row, v.rowTitle, v.rowEdited, v.rowNote, v.rowRel));
  // A second row that nobody ever edits: proves untouched siblings keep flowing.
  w('rows', ids.rowB, rowPage(ids.rowB, 'Quiet Row', V1.rowEdited, 'quiet', false));
  w('rows', ids.targetRow, {
    page: {
      object: 'page',
      id: ids.targetRow,
      created_time: '2026-12-01T00:00:00.000Z',
      last_edited_time: '2026-12-01T00:00:00.000Z',
      parent: { type: 'database_id', database_id: ids.target },
      properties: { Name: { id: 'title', type: 'title', title: rt('Target Row') } },
    },
    blocks: [],
  });
  w('pages', ids.page, {
    page: {
      object: 'page',
      id: ids.page,
      created_time: '2026-12-01T00:00:00.000Z',
      last_edited_time: v.pageEdited,
      parent: { type: 'workspace', workspace: true },
      properties: { title: { id: 'title', type: 'title', title: rt(v.pageTitle) } },
    },
    blocks: [{ object: 'block', id: `b-${ids.page}`, type: 'paragraph', paragraph: { rich_text: rt(`page ${v.pageTitle}`) } }],
  });
}

const run = (ids: Ids, dryRun = false) =>
  importNotionBundle({ bundleDir: ids.dir, workspaceId, asUserId: ownerId, dryRun });

function idMapOf(ids: Ids): IdMapFile {
  return JSON.parse(fs.readFileSync(path.join(ids.dir, 'idmap.json'), 'utf8')) as IdMapFile;
}
const jotburyOf = (ids: Ids, notionId: string) => idMapOf(ids).entries[notionId].jotburyId;

async function seeded(): Promise<Ids> {
  const ids = newBundle();
  writeBundle(ids, V1);
  const first = await run(ids);
  assert.equal(first.failures.length, 0, JSON.stringify(first.failures));
  return ids;
}

const rowTitle = async (jotburyId: string) => (await getRow(ownerId, jotburyId)).title;
const pageTitle = async (jotburyId: string) => (await getPage(ownerId, jotburyId)).title;
const noteOf = async (ids: Ids, jotburyId: string) => {
  const db = await getDatabase(ownerId, jotburyOf(ids, ids.db));
  const prop = db.properties.find((p) => p.name === 'Note')!;
  return (await getRow(ownerId, jotburyId)).values[prop.id];
};
const formulaFallback = async (ids: Ids, jotburyId: string) => {
  const db = await getDatabase(ownerId, jotburyOf(ids, ids.db));
  const prop = db.properties.find((p) => p.name === 'FStr')!;
  return (await getRow(ownerId, jotburyId)).values[prop.id];
};
const relationOf = async (ids: Ids, jotburyId: string) => {
  const db = await getDatabase(ownerId, jotburyOf(ids, ids.db));
  const prop = db.properties.find((p) => p.name === 'Rel')!;
  return (await getRow(ownerId, jotburyId)).values[prop.id];
};

test('first import records a Jotbury baseline for every page, row and database', async () => {
  const ids = await seeded();
  const map = idMapOf(ids);
  for (const id of [ids.page, ids.row, ids.rowB, ids.targetRow, ids.db, ids.target]) {
    const e = map.entries[id];
    assert.ok(e.jotburyStamp && !Number.isNaN(Date.parse(e.jotburyStamp)), `stamp for ${e.kind}`);
    assert.ok(e.importedAt);
  }
  assert.match(map.entries[ids.db].jotburySchemaHash ?? '', /^[0-9a-f]{64}$/);
  assert.equal(map.entries[ids.row].jotburySchemaHash, undefined);
  // The stamp is what Jotbury reports after the write, not an earlier read.
  const states = await readJotburyStates(ownerId, [
    { jotburyId: jotburyOf(ids, ids.row), kind: 'page' },
    { jotburyId: jotburyOf(ids, ids.db), kind: 'database' },
    { jotburyId: 'dry-x', kind: 'page' },
  ]);
  assert.equal(new Date(states.get(jotburyOf(ids, ids.row))!.stamp).toISOString(), map.entries[ids.row].jotburyStamp);
  assert.equal(states.size, 2);
});

test('Notion-only change copies into Jotbury and the next run is idempotent', async () => {
  const ids = await seeded();
  writeBundle(ids, V2);
  const r = await run(ids);
  assert.equal(r.failures.length, 0);
  assert.equal(r.refresh!.pages.copied, 1);
  const dbc = r.refresh!.databases[ids.db];
  // database object + changed row copied; quiet row unchanged
  assert.deepEqual(dbc, { copied: 2, unchanged: 1, jotbury_newer: 0, conflict: 0, unknown_baseline: 0 });
  assert.deepEqual(r.refresh!.databases[ids.target], { copied: 0, unchanged: 2, jotbury_newer: 0, conflict: 0, unknown_baseline: 0 });
  assert.equal(await rowTitle(jotburyOf(ids, ids.row)), 'Row One Notion');
  assert.equal(await pageTitle(jotburyOf(ids, ids.page)), 'Fake Page Notion');
  assert.equal(await noteOf(ids, jotburyOf(ids, ids.row)), 'second');
  assert.equal((await getDatabase(ownerId, jotburyOf(ids, ids.db))).name, 'Fake Tracker Renamed');

  // Idempotent: a second refresh with nothing new changes nothing and writes nothing to Jotbury.
  const before = await readJotburyStates(ownerId, [
    { jotburyId: jotburyOf(ids, ids.row), kind: 'page' },
    { jotburyId: jotburyOf(ids, ids.page), kind: 'page' },
    { jotburyId: jotburyOf(ids, ids.db), kind: 'database' },
  ]);
  await sleep(15);
  const again = await run(ids);
  assert.equal(again.failures.length, 0);
  assert.equal(again.refresh!.pages.copied, 0);
  assert.equal(again.refresh!.pages.unchanged, 1);
  assert.deepEqual(again.refresh!.databases[ids.db], { copied: 0, unchanged: 3, jotbury_newer: 0, conflict: 0, unknown_baseline: 0 });
  assert.equal(again.refresh!.conflictJotburyIds.length, 0);
  assert.equal(again.rows.updated + again.pages.updated, 0);
  const after = await readJotburyStates(ownerId, [
    { jotburyId: jotburyOf(ids, ids.row), kind: 'page' },
    { jotburyId: jotburyOf(ids, ids.page), kind: 'page' },
    { jotburyId: jotburyOf(ids, ids.db), kind: 'database' },
  ]);
  for (const [k, v] of before) assert.equal(after.get(k)!.stamp, v.stamp);
});

test('Jotbury-only change is kept, reported as jotbury_newer, and stays kept on later runs', async () => {
  const ids = await seeded();
  await sleep(15);
  await updateRow(ownerId, jotburyOf(ids, ids.row), { title: 'Edited In Jotbury' });
  await updatePage(ownerId, jotburyOf(ids, ids.page), { title: 'Page Edited In Jotbury' });
  await updateDatabase(ownerId, jotburyOf(ids, ids.db), { name: 'Tracker Edited In Jotbury' });

  for (let i = 0; i < 2; i++) {
    const r = await run(ids);
    assert.equal(r.failures.length, 0);
    assert.equal(r.refresh!.pages.jotbury_newer, 1);
    assert.deepEqual(r.refresh!.databases[ids.db], { copied: 0, unchanged: 1, jotbury_newer: 2, conflict: 0, unknown_baseline: 0 });
    assert.equal(r.refresh!.conflictJotburyIds.length, 0);
    assert.equal(r.rows.skipped, 3);
    assert.equal(hasNoFailure(r), true);
  }
  assert.equal(await rowTitle(jotburyOf(ids, ids.row)), 'Edited In Jotbury');
  assert.equal(await pageTitle(jotburyOf(ids, ids.page)), 'Page Edited In Jotbury');
  assert.equal((await getDatabase(ownerId, jotburyOf(ids, ids.db))).name, 'Tracker Edited In Jotbury');
});

function hasNoFailure(r: MigrationReport) {
  return r.failures.length === 0 && r.databases.every((d) => d.match);
}

test('both changed keeps Jotbury, counts a conflict and lists only Jotbury ids', async () => {
  const ids = await seeded();
  await sleep(15);
  await updateRow(ownerId, jotburyOf(ids, ids.row), { title: 'Edited In Jotbury' });
  await updatePage(ownerId, jotburyOf(ids, ids.page), { title: 'Page Edited In Jotbury' });
  await updateDatabase(ownerId, jotburyOf(ids, ids.db), { name: 'Tracker Edited In Jotbury' });
  writeBundle(ids, V2);

  const r = await run(ids);
  assert.equal(r.failures.length, 0);
  assert.equal(r.refresh!.pages.conflict, 1);
  assert.deepEqual(r.refresh!.databases[ids.db], { copied: 0, unchanged: 1, jotbury_newer: 0, conflict: 2, unknown_baseline: 0 });
  assert.deepEqual(
    [...r.refresh!.conflictJotburyIds].sort(),
    [jotburyOf(ids, ids.page), jotburyOf(ids, ids.row), jotburyOf(ids, ids.db)].sort(),
  );
  // Jotbury kept: titles, cell values, body, relation and formula-fallback text were not overwritten.
  assert.equal(await rowTitle(jotburyOf(ids, ids.row)), 'Edited In Jotbury');
  assert.equal(await pageTitle(jotburyOf(ids, ids.page)), 'Page Edited In Jotbury');
  assert.equal(await noteOf(ids, jotburyOf(ids, ids.row)), 'first');
  assert.equal(await formulaFallback(ids, jotburyOf(ids, ids.row)), 'f-first');
  assert.deepEqual(await relationOf(ids, jotburyOf(ids, ids.row)), [jotburyOf(ids, ids.targetRow)]);
  // The untouched row keeps flowing.
  assert.equal(await rowTitle(jotburyOf(ids, ids.rowB)), 'Quiet Row');
  // Counts only: no titles or note text anywhere in the report or its summary.
  const text = JSON.stringify(r) + formatRefreshSummary(r).join('\n');
  for (const secret of ['Fake Tracker', 'Row One', 'Fake Page', 'Edited In Jotbury', 'second']) {
    assert.ok(!text.includes(secret), secret);
  }
  assert.ok(formatRefreshSummary(r).some((l) => l.startsWith('conflicts (jotbury ids): ')));
  assert.ok(fs.readFileSync(path.join(ids.dir, 'report.json'), 'utf8').includes('conflictJotburyIds'));
});

test('dry run writes nothing to Jotbury, the id map or the report', async () => {
  const ids = await seeded();
  const idmapBefore = fs.readFileSync(path.join(ids.dir, 'idmap.json'), 'utf8');
  const reportBefore = fs.readFileSync(path.join(ids.dir, 'report.json'), 'utf8');
  await sleep(15);
  await updateRow(ownerId, jotburyOf(ids, ids.rowB), { title: 'Quiet Row Jotbury' });
  const stamps = () =>
    readJotburyStates(ownerId, [
      { jotburyId: jotburyOf(ids, ids.row), kind: 'page' },
      { jotburyId: jotburyOf(ids, ids.page), kind: 'page' },
      { jotburyId: jotburyOf(ids, ids.db), kind: 'database' },
    ]);
  const s1 = await stamps();
  writeBundle(ids, V2);

  const r = await run(ids, true);
  assert.equal(r.dryRun, true);
  assert.equal(r.failures.length, 0);
  assert.equal(r.refresh!.pages.copied, 1);
  assert.deepEqual(r.refresh!.databases[ids.db], { copied: 2, unchanged: 0, jotbury_newer: 1, conflict: 0, unknown_baseline: 0 });
  assert.equal(fs.readFileSync(path.join(ids.dir, 'idmap.json'), 'utf8'), idmapBefore);
  assert.equal(fs.readFileSync(path.join(ids.dir, 'report.json'), 'utf8'), reportBefore);
  assert.equal(await rowTitle(jotburyOf(ids, ids.row)), 'Row One');
  assert.equal(await pageTitle(jotburyOf(ids, ids.page)), 'Fake Page');
  for (const [k, v] of await stamps()) assert.equal(v.stamp, s1.get(k)!.stamp);
});

test('database schema changes follow the same rule', async () => {
  // Notion-only schema change: the title column is renamed in Jotbury along with the database name.
  const a = await seeded();
  writeBundle(a, { ...V2, titleProp: 'Task' });
  const ra = await run(a);
  assert.equal(ra.failures.length, 0);
  const dbA = await getDatabase(ownerId, jotburyOf(a, a.db));
  assert.equal(dbA.name, 'Fake Tracker Renamed');
  assert.ok(dbA.properties.some((p) => p.name === 'Task' && p.type === 'title'));

  // Jotbury-only schema change (a new column; no timestamp moves, the fingerprint does): kept, jotbury_newer.
  const b = await seeded();
  await sleep(15);
  await createProperty(ownerId, jotburyOf(b, b.db), { name: 'Jotbury Column', type: 'text', config: {} });
  const rb = await run(b);
  assert.equal(rb.refresh!.databases[b.db].jotbury_newer, 1);
  assert.equal(rb.refresh!.databases[b.db].copied, 0);

  // Both changed: Jotbury keeps its column set and the title column keeps its Jotbury name.
  const c = await seeded();
  await createProperty(ownerId, jotburyOf(c, c.db), { name: 'Jotbury Column', type: 'text', config: {} });
  writeBundle(c, { ...V2, titleProp: 'Task' });
  const rc = await run(c);
  assert.equal(rc.refresh!.databases[c.db].conflict, 1);
  assert.deepEqual(rc.refresh!.conflictJotburyIds.includes(jotburyOf(c, c.db)), true);
  const dbC = await getDatabase(ownerId, jotburyOf(c, c.db));
  assert.equal(dbC.name, 'Fake Tracker');
  assert.ok(dbC.properties.some((p) => p.name === 'Name' && p.type === 'title'));
  assert.ok(dbC.properties.some((p) => p.name === 'Jotbury Column'));
  assert.ok(!dbC.properties.some((p) => p.name === 'Task'));
});

test('fingerprint ignores property order in the list and reacts to any definition change', () => {
  const base = {
    name: 'n',
    icon: null,
    description: null,
    page: { title: 'n', icon: null },
    properties: [
      { name: 'b', type: 'text', config: {}, position: 'V' },
      { name: 'a', type: 'text', config: {}, position: 'W' },
    ],
  };
  const reversed = { ...base, properties: [...base.properties].reverse() };
  assert.equal(databaseFingerprint(base), databaseFingerprint(reversed));
  assert.notEqual(databaseFingerprint(base), databaseFingerprint({ ...base, name: 'm' }));
  assert.notEqual(databaseFingerprint(base), databaseFingerprint({ ...base, page: null }));
  assert.notEqual(
    databaseFingerprint(base),
    databaseFingerprint({ ...base, properties: [{ name: 'a', type: 'number', config: {}, position: 'W' }] }),
  );
});

test('old id map entries without a baseline: untouched since the last import proceeds, touched is skipped as unknown_baseline', async () => {
  const ids = await seeded();
  const mapPath = path.join(ids.dir, 'idmap.json');
  const map = idMapOf(ids);
  for (const e of Object.values(map.entries)) {
    delete e.jotburyStamp;
    delete e.jotburyWords;
    delete e.jotburySchemaHash;
    delete e.importedAt;
  }
  fs.writeFileSync(mapPath, JSON.stringify(map), { mode: 0o600 });
  // "Import time" for legacy entries is the id map file's own modification time: put it in the recent past.
  const importTime = new Date(Date.now() + 5);
  fs.utimesSync(mapPath, importTime, importTime);
  await sleep(40);
  await updateRow(ownerId, jotburyOf(ids, ids.row), { title: 'Edited In Jotbury' });
  writeBundle(ids, V2);

  const r = await run(ids);
  assert.equal(r.failures.length, 0);
  // The row touched after the import time is not overwritten and is listed by Jotbury id.
  assert.equal(await rowTitle(jotburyOf(ids, ids.row)), 'Edited In Jotbury');
  assert.equal(r.refresh!.databases[ids.db].unknown_baseline, 1);
  assert.deepEqual(r.refresh!.unknownBaselineJotburyIds, [jotburyOf(ids, ids.row)]);
  assert.ok(formatRefreshSummary(r).some((l) => l.startsWith('unknown_baseline (jotbury ids): ')));
  // The page was not touched since the import time: it copied, and now has a real baseline.
  assert.equal(await pageTitle(jotburyOf(ids, ids.page)), 'Fake Page Notion');
  const after = idMapOf(ids);
  assert.ok(after.entries[ids.page].jotburyStamp);
  assert.equal(after.entries[ids.row].jotburyStamp, undefined);
});

test('baseline edge cases: an id that no import gives is refused, stamp without hash checks only the timestamp', async () => {
  const ids = await seeded();
  // Database entry with a stamp but no fingerprint: only the timestamp is compared (still clean here).
  const map = idMapOf(ids);
  delete map.entries[ids.db].jotburySchemaHash;
  fs.writeFileSync(path.join(ids.dir, 'idmap.json'), JSON.stringify(map), { mode: 0o600 });
  const clean = await run(ids, true);
  assert.equal(clean.refresh!.databases[ids.db].jotbury_newer, 0);

  // An entry with an id that no import gives is refused, with a baseline and without one, and a dry run says so as well.
  for (const withBaseline of [true, false]) {
    const map2 = idMapOf(ids);
    map2.entries[ids.rowB].jotburyId = crypto.randomUUID();
    if (!withBaseline) {
      delete map2.entries[ids.rowB].jotburyStamp;
      delete map2.entries[ids.rowB].jotburyWords;
    }
    fs.writeFileSync(path.join(ids.dir, 'idmap.json'), JSON.stringify(map2), { mode: 0o600 });
    for (const dryRun of [true, false]) {
      const gone = await run(ids, dryRun);
      assert.deepEqual(gone.failures.map((f) => [f.id, f.kind]), [[ids.rowB, 'row']]);
      assert.deepEqual([gone.refresh!.databases[ids.db].jotbury_newer, gone.refresh!.databases[ids.db].unknown_baseline], [0, 0]);
    }
  }
});

// ---- CLI -------------------------------------------------------------------------------------------------------

test('CLI parses refresh flags', () => {
  const base = ['refresh', '--bundle', '/tmp/b', '--workspace', 'w', '--as-user', 'u'];
  const ok = parseMigrateArgs([...base, '--dry-run', '--only', 'x', '--only=y']);
  assert.deepEqual(ok, {
    ok: true,
    command: 'refresh',
    bundleDir: '/tmp/b',
    workspaceId: 'w',
    asUserId: 'u',
    dryRun: true,
    addHeldBackRows: false,
    openToWorkspace: false,
    only: ['x', 'y'],
  });
  assert.equal(parseMigrateArgs([...base, '--only']).ok, false);
  assert.equal(parseMigrateArgs(['refresh', '--bundle', '/tmp/b']).ok, false);
  // --only belongs to export and refresh, not import.
  assert.equal(parseMigrateArgs(['import', '--bundle', 'b', '--workspace', 'w', '--as-user', 'u', '--only', 'x']).ok, false);
});

const FAKE_TOKEN = 'secret_fake_refresh_token_never_leak';
let notionEdited = '2026-12-01T10:00:00.000Z';
let notionSays = '';
/** More columns of the database, and what stands in them. */
let notionColumns: Record<string, unknown> = {};
let notionCells: Record<string, unknown> = {};
const asked: string[] = [];
/** What stands in a page, row or block; null: Notion does not give it (any more). */
let notionBlocks: Record<string, Array<Record<string, unknown>> | null> = {};
let notionMode: 'ok' | 'fail' | 'partial' = 'ok';
let NDB = '11111111-1111-4111-8111-aaaaaaaaaaaa';
let NROW = '22222222-2222-4222-8222-aaaaaaaaaaaa';
let NPAGE = '33333333-3333-4333-8333-aaaaaaaaaaaa';

function notionServer(): Promise<{ server: http.Server; url: string }> {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    asked.push(url.pathname);
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (notionMode === 'fail') return json(401, { code: 'unauthorized', message: 'no' });
    const db = {
      object: 'database',
      id: NDB,
      created_time: '2026-12-01T00:00:00.000Z',
      last_edited_time: '2026-12-01T00:00:00.000Z',
      title: rt('Cli Db'),
      parent: { type: 'workspace', workspace: true },
      properties: { Name: { id: 'title', name: 'Name', type: 'title', title: {} }, ...notionColumns },
    };
    const row = {
      object: 'page',
      id: NROW,
      created_time: '2026-12-01T00:00:00.000Z',
      last_edited_time: notionEdited,
      parent: { type: 'database_id', database_id: NDB },
      properties: { Name: { id: 'title', type: 'title', title: rt(`Cli Row ${notionEdited}${notionSays}`) }, ...notionCells },
    };
    const page = {
      object: 'page',
      id: NPAGE,
      created_time: '2026-12-01T00:00:00.000Z',
      last_edited_time: notionEdited,
      parent: { type: 'workspace', workspace: true },
      properties: { title: { id: 'title', type: 'title', title: rt(`Cli Page ${notionEdited}${notionSays}`) } },
    };
    if (req.method === 'POST' && url.pathname === '/v1/search') {
      return json(200, { results: [db, page], has_more: false, next_cursor: null });
    }
    if (url.pathname === `/v1/databases/${NDB}` && req.method === 'GET') return json(200, db);
    if (url.pathname === `/v1/databases/${NDB}/query`) return json(200, { results: [row], has_more: false, next_cursor: null });
    if (notionMode === 'partial' && url.pathname === `/v1/blocks/${NPAGE}/children`) {
      return json(404, { code: 'object_not_found', message: 'nf' });
    }
    const parent = url.pathname.split('/')[3];
    if (url.pathname.endsWith('/children') && notionBlocks[parent] !== null) return json(200, { results: notionBlocks[parent] ?? [], has_more: false, next_cursor: null });
    return json(404, { code: 'object_not_found', message: 'nf' });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${(server.address() as { port: number }).port}` })),
  );
}

test('refresh command: exports then imports, prints counts per database, exits 0 even with jotbury_newer, never leaks', async () => {
  const { server, url } = await notionServer();
  try {
    const dir = path.join(tmpRoot, `cli${seq++}`);
    const logs: string[] = [];
    const errs: string[] = [];
    const last = () => errs.filter((l) => l.startsWith('failed: ')).at(-1)!; // the lines after it say why
    const cli = (extra: string[] = [], env: Record<string, string | undefined> = { NOTION_TOKEN: FAKE_TOKEN, NOTION_API_URL: url }) =>
      runCli(['refresh', '--bundle', dir, '--workspace', workspaceId, '--as-user', ownerId, ...extra], env, {
        log: (s) => logs.push(s),
        error: (s) => errs.push(s),
      });

    assert.equal(await cli(), 0, errs.join('\n'));
    assert.ok(logs[0].startsWith('ok: refresh '));
    assert.ok(logs.some((l) => l === 'pages: copied=1 unchanged=0 jotbury_newer=0 conflict=0 unknown_baseline=0'));
    assert.ok(logs.some((l) => l === `database ${NDB}: copied=2 unchanged=0 jotbury_newer=0 conflict=0 unknown_baseline=0`));

    // Edit the row in Jotbury, change Notion, refresh: Jotbury kept, exit 0.
    const rowJotbury = (JSON.parse(fs.readFileSync(path.join(dir, 'idmap.json'), 'utf8')) as IdMapFile).entries[NROW].jotburyId;
    await sleep(15);
    await updateRow(ownerId, rowJotbury, { title: 'Cli Edited In Jotbury' });
    notionEdited = '2026-12-05T10:00:00.000Z';
    logs.length = 0;
    assert.equal(await cli(), 0, errs.join('\n'));
    assert.ok(logs.some((l) => l === `database ${NDB}: copied=0 unchanged=1 jotbury_newer=0 conflict=1 unknown_baseline=0`));
    assert.ok(logs.some((l) => l === 'pages: copied=1 unchanged=0 jotbury_newer=0 conflict=0 unknown_baseline=0'));
    assert.ok(logs.some((l) => l === `conflicts (jotbury ids): ${rowJotbury}`));
    assert.equal(await rowTitle(rowJotbury), 'Cli Edited In Jotbury');

    // Dry run through the CLI, with --only.
    logs.length = 0;
    notionEdited = '2026-12-06T10:00:00.000Z';
    assert.equal(await cli(['--dry-run', '--only', NDB]), 0, errs.join('\n'));
    assert.ok(logs[0].includes('mode=dry-run'));

    const everything = logs.join('\n') + errs.join('\n');
    assert.ok(!everything.includes(FAKE_TOKEN));
    assert.ok(!everything.includes('Cli Row'));
    assert.ok(!everything.includes('Cli Edited'));

    // Failures exit non-zero: no token, a failing Notion, a failing import.
    errs.length = 0;
    assert.equal(await cli([], { NOTION_API_URL: url }), 1);
    assert.match(errs[0], /NOTION_TOKEN/);
    // Part of Notion cannot be read: the export reports failures and nothing is imported.
    notionMode = 'partial';
    notionEdited = '2026-12-07T10:00:00.000Z';
    assert.equal(await cli(), 1);
    assert.match(last(), /^failed: refresh export failures=(\d+) \(\w+=\1\)$/); // how many of which kind, and then why
    assert.match(errs.at(-1)!, /^Not found: not shared with the connection, or a linked view/);
    assert.match(errs.at(-2)!, /^failed \d+ x object_not_found, NotionApiError: nf \(migrate\/notion-client\.ts:\d+\): [0-9a-f-]{36}/);
    assert.equal(await runCli(['export', '--out', dir], { NOTION_TOKEN: FAKE_TOKEN, NOTION_API_URL: url }, { log: (s) => logs.push(s), error: (s) => errs.push(s) }), 1);
    assert.match(last(), /^failed: export .* failures=(\d+) \(\w+=\1\)$/);
    // A bundle file that no longer matches its id makes the import fail: exit non-zero.
    notionMode = 'ok';
    const rowFile = path.join(dir, 'rows', `${NROW}.json`);
    const rowJson = fs.readFileSync(rowFile, 'utf8');
    const mismatched = JSON.parse(rowJson) as { page: { id: string } };
    mismatched.page.id = '00000000-0000-4000-8000-000000000000';
    fs.writeFileSync(rowFile, JSON.stringify(mismatched));
    assert.equal(await cli(), 1);
    assert.equal(last(), 'failed: refresh export error=export_not_whole');
    fs.writeFileSync(rowFile, rowJson);
    notionMode = 'fail';
    assert.equal(await cli(), 1);
    assert.match(last(), /^failed: refresh /);
    notionMode = 'ok';
    const bad = await runCli(
      ['refresh', '--bundle', dir, '--workspace', workspaceId, '--as-user', crypto.randomUUID()],
      { NOTION_TOKEN: FAKE_TOKEN, NOTION_API_URL: url },
      { log: (s) => logs.push(s), error: (s) => errs.push(s) },
    );
    assert.equal(bad, 1);
    assert.match(last(), /^failed: refresh error=/);
    assert.match(errs.at(-1)!, /^\w*Error: .+ \([\w/.-]+\.ts:\d+\)$/);
    // Unreachable Notion makes the export itself throw.
    const down = await runCli(
      ['refresh', '--bundle', dir, '--workspace', workspaceId, '--as-user', ownerId],
      { NOTION_TOKEN: FAKE_TOKEN, NOTION_API_URL: 'http://127.0.0.1:1' },
      { log: () => {}, error: (s) => errs.push(s) },
    );
    assert.equal(down, 1);
    assert.match(last(), /^failed: refresh export/);
    assert.match(errs.at(-1)!, /^\w*Error: /);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('refresh: what is changed in Notion again within the minute it was read in is copied by the next run', async () => {
  const { server, url } = await notionServer();
  try {
    const dir = path.join(tmpRoot, `minute${seq++}`);
    const logs: string[] = [];
    const cli = async () => {
      logs.length = 0;
      const env = { NOTION_TOKEN: FAKE_TOKEN, NOTION_API_URL: url };
      const out = { log: (s: string) => logs.push(s), error: (s: string) => logs.push(s) };
      assert.equal(await runCli(['refresh', '--bundle', dir, '--workspace', workspaceId, '--as-user', ownerId], env, out), 0, logs.join('\n'));
      const { entries } = JSON.parse(fs.readFileSync(path.join(dir, 'idmap.json'), 'utf8')) as IdMapFile;
      return [await rowTitle(entries[NROW].jotburyId), (await getPage(ownerId, entries[NPAGE].jotburyId)).title];
    };
    const at = (ms: number) => `${new Date(ms).toISOString().slice(0, 16)}:00.000Z`; // Notion tells whole minutes only
    [NDB, NROW, NPAGE] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()]; // the ones above are in Jotbury, and this folder has no id map
    notionEdited = at(Date.now());
    notionSays = ' first';
    await cli();
    notionSays = ' second';
    assert.deepEqual(await cli(), [`Cli Row ${notionEdited} second`, `Cli Page ${notionEdited} second`]);

    notionEdited = at(Date.now() - 600_000);
    await cli();
    await cli();
    assert.ok(logs.includes('pages: copied=0 unchanged=1 jotbury_newer=0 conflict=0 unknown_baseline=0'), logs.join('\n'));
  } finally {
    notionSays = '';
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('refresh: a column that got another name in Notion, in rows that were not edited, keeps what stands in it', async () => {
  const { server, url } = await notionServer();
  try {
    const dir = path.join(tmpRoot, `names${seq++}`);
    const styled = { id: 'sty', type: 'formula', formula: { expression: 'style("x", "bold")' } };
    const refresh = async () => {
      const out = { log: () => {}, error: () => {} };
      assert.equal(await runCli(['refresh', '--bundle', dir, '--workspace', workspaceId, '--as-user', ownerId], { NOTION_TOKEN: FAKE_TOKEN, NOTION_API_URL: url }, out), 0);
      const { entries } = JSON.parse(fs.readFileSync(path.join(dir, 'idmap.json'), 'utf8')) as IdMapFile;
      const { properties } = await getDatabase(ownerId, entries[NDB].jotburyId);
      const { values } = await getRow(ownerId, entries[NROW].jotburyId);
      return Object.fromEntries(properties.filter((p) => p.type !== 'title').map((p) => [p.name, values[p.id]]));
    };
    [NDB, NROW, NPAGE] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()]; // not what the tests above have edited in Jotbury
    notionEdited = '2026-12-01T10:00:00.000Z';
    notionColumns = { Styled: styled };
    notionCells = { Styled: { id: 'sty', type: 'formula', formula: { type: 'string', string: 'bold x' } } };
    assert.deepEqual(await refresh(), { Styled: 'bold x' });
    notionColumns = { Shown: styled };
    notionCells = { Shown: notionCells.Styled };
    asked.length = 0;
    assert.deepEqual(await refresh(), { Shown: 'bold x' });
    // Read again are the cells, which came with the list of rows, and not the text of the row.
    assert.ok(!asked.includes(`/v1/blocks/${NROW}/children`), asked.join('\n'));
    const row = JSON.parse(fs.readFileSync(path.join(dir, 'rows', `${NROW}.json`), 'utf8')) as { page: { properties: object } };
    assert.deepEqual(Object.keys(row.page.properties), ['Name', 'Shown']);
  } finally {
    notionColumns = {};
    notionCells = {};
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('refresh: a synced block that changed is read again and copied to every page that shows it, though those pages did not change', async () => {
  const { server, url } = await notionServer();
  try {
    const dir = path.join(tmpRoot, `synced${seq++}`);
    const logs: string[] = [];
    const cli = async (exit: number, ...command: string[]) => {
      logs.length = 0;
      const out = { log: (s: string) => logs.push(s), error: (s: string) => logs.push(s) };
      const who = command[0] === 'export' ? ['--out', dir] : ['--bundle', dir, '--workspace', workspaceId, '--as-user', ownerId];
      assert.equal(await runCli([...command, ...who], { NOTION_TOKEN: FAKE_TOKEN, NOTION_API_URL: url }, out), exit, logs.join('\n'));
    };
    [NDB, NROW, NPAGE] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    notionEdited = '2026-12-01T10:00:00.000Z';
    const [outer, inner, picture] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    const ids = new Map<string, string>(); // a block keeps its id
    const block = (type: string, content: object, key = type) => ({ object: 'block', id: ids.get(key) ?? ids.set(key, crypto.randomUUID()).get(key), type, has_children: false, [type]: content });
    const copyOf = (block_id: string) => block('synced_block', { synced_from: { type: 'block_id', block_id } }, block_id);
    const says = (text: string) => block('paragraph', { rich_text: rt(text) });
    // The address of a file in Notion is another one each time it is asked for. That is no change.
    let asks = 0;
    const link = () => block('bookmark', { url: 'https://example.com/a', caption: [], file: { url: `https://files.example.com/${picture}?signature=${asks++}`, expiry_time: `${asks}` } });
    const show = (text: string) => { notionBlocks = { [NPAGE]: [says('own'), copyOf(outer)], [NROW]: [copyOf(outer)], [outer]: [says('outer'), copyOf(inner), copyOf(outer)].slice(0, 2), [inner]: [says(text), link()] }; };
    const inJotbury = async () => {
      const { entries } = JSON.parse(fs.readFileSync(path.join(dir, 'idmap.json'), 'utf8')) as IdMapFile;
      return Promise.all([NPAGE, NROW].map(async (id) => /first|second|third|mine/.exec((await listBlocks(ownerId, entries[id].jotburyId)).find((b) => b.type === 'doc')!.content!)![0]));
    };
    show('first');
    await cli(0, 'refresh');
    assert.deepEqual(await inJotbury(), ['first', 'first']);
    show('first');
    asked.length = 0;
    await cli(0, 'refresh');
    assert.deepEqual(asked.filter((a) => a.includes(inner)), [`/v1/blocks/${inner}/children`], 'read again, once');
    assert.ok(logs.includes('pages: copied=0 unchanged=1 jotbury_newer=0 conflict=0 unknown_baseline=0'), logs.join('\n'));
    show('second');
    await cli(0, 'refresh');
    assert.deepEqual(await inJotbury(), ['second', 'second']);

    // Somebody has written on the page: that stays, as with any other change in Notion. The row goes on.
    const { entries } = JSON.parse(fs.readFileSync(path.join(dir, 'idmap.json'), 'utf8')) as IdMapFile;
    const mine = JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'mine' }] }] });
    await updateBlock(ownerId, (await listBlocks(ownerId, entries[NPAGE].jotburyId)).find((b) => b.type === 'doc')!.id, { content: mine });
    show('third');
    await cli(0, 'refresh');
    assert.deepEqual(await inJotbury(), ['mine', 'third']);
    assert.ok(logs.includes('pages: copied=0 unchanged=0 jotbury_newer=0 conflict=1 unknown_baseline=0'), logs.join('\n'));

    // Notion does not give it any more: named, and what was read last time stays.
    notionBlocks[inner] = null;
    await cli(1, 'export');
    assert.ok(logs.some((l) => l.startsWith('failed 1 x') && l.includes(inner)), logs.join('\n'));
    await cli(3, 'import');
    assert.match(logs[0], /not_given_by_notion=1/);
    assert.deepEqual(await inJotbury(), ['mine', 'third']);
    // Never read at all: the pages that show it are there with all else, and the block is named.
    fs.rmSync(dir, { recursive: true });
    [NPAGE, NROW, NDB] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    show('first');
    notionBlocks[outer] = null;
    await cli(1, 'export');
    assert.ok(logs.some((l) => l.startsWith('failed 1 x') && l.includes(outer)), logs.join('\n'));
    await cli(3, 'import');
    assert.match(logs[0], /pages=1\/1 .* rows=1\/1 .*not_given_by_notion=1/);
    assert.ok(logs.some((l) => l.includes(outer)), logs.join('\n'));
  } finally {
    notionBlocks = {};
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('export: an option that got another name in Notion, or is gone there, is read again in rows that were not edited', async () => {
  const { server, url } = await notionServer();
  try {
    const dir = path.join(tmpRoot, `options${seq++}`);
    const options = (...names: string[]) => names.map((name, i) => ({ id: `o${i}`, name }));
    const exported = async (names: string[], [one, two, three]: Array<{ id: string; name: string } | null>) => {
      notionColumns = Object.fromEntries((['select', 'status', 'multi_select'] as const).map((type) => [type, { id: type, type, [type]: { options: options(...names) } }]));
      notionCells = { select: { id: 'select', type: 'select', select: one }, status: { id: 'status', type: 'status', status: two }, multi_select: { id: 'multi_select', type: 'multi_select', multi_select: three ? [three] : [] } };
      asked.length = 0;
      assert.equal(await runCli(['export', '--out', dir], { NOTION_TOKEN: FAKE_TOKEN, NOTION_API_URL: url }, { log: () => {}, error: () => {} }), 0);
      const { page } = JSON.parse(fs.readFileSync(path.join(dir, 'rows', `${NROW}.json`), 'utf8')) as { page: { properties: Record<string, Record<string, unknown>> } };
      return [page.properties.select.select, page.properties.status.status, page.properties.multi_select.multi_select];
    };
    [NDB, NROW, NPAGE] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    notionEdited = '2026-12-01T10:00:00.000Z';
    const [open, opened] = [{ id: 'o0', name: 'Open' }, { id: 'o0', name: 'Opened' }];
    assert.deepEqual(await exported(['Open'], [open, open, open]), [open, open, [open]]);
    assert.deepEqual(await exported(['Opened'], [opened, opened, opened]), [opened, opened, [opened]]);
    assert.ok(!asked.includes(`/v1/blocks/${NROW}/children`), 'the text of the row is not read again');
    assert.deepEqual(await exported([], [null, null, null]), [null, null, []]);
  } finally {
    notionColumns = {};
    notionCells = {};
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('cliErrorCode prefers code, then name, then UNKNOWN', () => {
  assert.equal(cliErrorCode({ code: 'E1', name: 'N' }), 'E1');
  assert.equal(cliErrorCode({ name: 'N' }), 'N');
  assert.equal(cliErrorCode({}), 'UNKNOWN');
  assert.equal(cliErrorCode(null), 'UNKNOWN');
});

test('a row missing from the bundle fails alone: the others still refresh and nothing is written for it', async () => {
  const ids = await seeded();
  const dbFile = path.join(ids.dir, 'databases', `${ids.db}.json`);
  writeBundle(ids, V2);
  const dbJson = JSON.parse(fs.readFileSync(dbFile, 'utf8')) as { rowIds: string[] };
  dbJson.rowIds.push(crypto.randomUUID());
  fs.writeFileSync(dbFile, JSON.stringify(dbJson));
  const r = await run(ids);
  assert.equal(r.failures.length, 1);
  assert.equal(r.failures[0].kind, 'row');
  assert.equal(await rowTitle(jotburyOf(ids, ids.row)), 'Row One Notion');
  assert.equal(hasNoFailure(r), false);
});

test('formatRefreshSummary tolerates a report without refresh data', () => {
  const lines = formatRefreshSummary({
    dryRun: true,
    databases: [],
    databasesListed: 0,
    pages: { notionCount: 0, jotburyCount: 0, created: 0, updated: 0, skipped: 0 },
    rows: { notionCount: 0, jotburyCount: 0, created: 0, updated: 0, skipped: 0 },
    files: { total: 0, uploaded: 0, failed: 0 },
    warningsByKind: {},
    failures: [],
  });
  assert.deepEqual(lines, ['pages: copied=0 unchanged=0 jotbury_newer=0 conflict=0 unknown_baseline=0']);
});
