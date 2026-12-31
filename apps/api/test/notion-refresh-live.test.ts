// An import from Notion while people work in Jotbury, twice at once, and stopped in the middle. The importer is a program of
// its own beside the server: it sees what is in the database, not what a live session still holds. So the server runs in a
// process of its own here, and the importer in the test's, as in production.
import { test as nodeTest, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Prisma } from '@prisma/client';
import type pg from 'pg';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { deletePage, getPage, listPages, updatePage } from '../src/pages/service.ts';
import * as Y from 'yjs';
import { createDatabase, createProperty, getDatabase, listRows, updateDatabase, updateProperty, updateRow } from '../src/databases/service.ts';
import { permanentDeletePage } from '../src/history/service.ts';
import { createBlock, listBlocks, updateBlock } from '../src/blocks/service.ts';
import { hasImportFailures, isIncomplete, readJotburyStates } from '../src/migrate/import.ts';
import { jotburyIdFor } from '../src/migrate/jotbury-doc.ts';
import type { IdMapFile, MigrationReport } from '../src/migrate/types.ts';
import { column, id as newId, write } from './helpers/made-up-notion.ts';
import { addRowsInBulk } from './helpers/big-database.ts';
import { accountWithPage, editor, openSuper, savedText, startServer, storedYText, until, type Server } from './helpers/collab-server.ts';
import { importNotionBundle, listAsExported, runCli } from './helpers/whole-bundle.ts';

type Json = Record<string, unknown>;

/**
 * A test that leaves nothing running: an import that goes on after its test has run out of time would keep the lock on the
 * workspace, and what the test had put in the place of the disk and the database, and the tests after it would fail as well.
 */
const test = (name: string, fn: () => Promise<void>, timeout = 60_000) =>
  nodeTest(name, { timeout }, async (t) => {
    let body: Promise<void> | undefined;
    t.after(async () => {
      if (body) await endOf(body);
    });
    body = fn();
    await body;
  });
const MONDAY = '2026-12-01T10:00:00.000Z';
const TUESDAY = '2026-12-02T10:00:00.000Z';
const WEDNESDAY = '2026-12-03T10:00:00.000Z';

let tmp: string;
let superC: pg.Client;
let server: Server;
let owner: string;
let workspaceId: string;
let isOver = false; // the test is: the database takes nothing more from what it has started
const imports = new Set<Promise<unknown>>();
const programs = new Set<ChildProcess>();

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-refresh-live-'));
  superC = await openSuper();
  server = await startServer();
  const { actor, pageId } = await accountWithPage('refresh');
  owner = actor.userId;
  workspaceId = (await superC.query('SELECT workspace_id FROM pages WHERE id = $1', [pageId])).rows[0].workspace_id;
  const transaction = appUserPrisma.$transaction as (...a: unknown[]) => unknown;
  appUserPrisma.$transaction = ((...args: unknown[]) =>
    isOver ? Promise.reject(new Error('the test is over')) : transaction.apply(appUserPrisma, args)) as typeof appUserPrisma.$transaction;
});

/** Ends the test and its imports, wherever they are, and waits until they have ended. */
async function endOf(body: Promise<void>): Promise<void> {
  const all = async () => {
    await body.catch(() => undefined);
    while (imports.size) await Promise.allSettled(imports);
  };
  const done = all().then(() => true);
  if (await Promise.race([done, new Promise((resolve) => setImmediate(resolve, false))])) return;
  isOver = true;
  try {
    for (const program of programs) program.kill('SIGKILL');
    await superC.query('ROLLBACK'); // an import may be waiting for a page that the test holds
    await done;
  } finally {
    isOver = false;
  }
}

after(async () => {
  await server.kill();
  await superC.end();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
  fs.rmSync(tmp, { recursive: true, force: true });
});

// ---- a made-up Notion ------------------------------------------------------------------------------------------------

const text = (t: string) => [{ type: 'text', plain_text: t }];
const newDir = () => fs.mkdtempSync(path.join(tmp, 'bundle-'));
const line = (id: string, t: string): Json => ({ object: 'block', id: `${id}-1`, type: 'paragraph', paragraph: { rich_text: text(t) } });

function put(dir: string, name: string, data: unknown): void {
  fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  fs.writeFileSync(path.join(dir, name), JSON.stringify(data));
}
const notionPage = (id: string, edited: string, parent: Json, properties: Json): Json => ({
  object: 'page', id, created_time: MONDAY, last_edited_time: edited, parent, properties,
});
const manifest = (dir: string, databaseIds: string[], pageIds: string[], rowIds: string[]): void =>
  put(dir, 'manifest.json', { version: 1, exportedAt: MONDAY, lastEdited: {}, files: {}, databaseIds, pageIds, rowIds });

/** An export of pages with one line each, which says the same as the title. */
function writePages(dir: string, pages: Array<[id: string, says: string, edited: string]>): void {
  manifest(dir, [], pages.map(([id]) => id), []);
  for (const [id, says, edited] of pages) {
    const page = notionPage(id, edited, { type: 'workspace', workspace: true }, { title: { id: 'title', type: 'title', title: text(says) } });
    put(dir, `pages/${id}.json`, { page, blocks: [line(id, says)] });
  }
}

function load(bundleDir: string, dryRun = false): Promise<MigrationReport> {
  const running = importNotionBundle({ bundleDir, workspaceId, asUserId: owner, dryRun });
  const settled = running.catch(() => undefined).finally(() => imports.delete(settled));
  imports.add(settled);
  return running;
}
const conflicts = (r: MigrationReport) => [r.refresh!.pages.conflict, r.refresh!.conflictJotburyIds];
const docOf = async (jotburyId: string) => (await listBlocks(owner, jotburyId)).find((b) => b.type === 'doc');
/** Title and text of a page of Jotbury. */
const reads = async (jotburyId: string): Promise<[string, string]> => {
  const doc = JSON.parse((await docOf(jotburyId))?.content ?? '{}') as { content?: Array<{ content?: Array<{ text: string }> }> };
  return [(await getPage(owner, jotburyId)).title, (doc.content ?? []).map((p) => (p.content ?? []).map((t) => t.text).join('')).join('|')];
};
const saying = (...lines: string[]) =>
  JSON.stringify({ type: 'doc', content: lines.map((t) => ({ type: 'paragraph', ...(t ? { content: [{ type: 'text', text: t }] } : {}) })) });

/** Holds a page so that the importer has to wait when it writes that page's body; `meanwhile` happens while it waits. */
async function whileWaitingFor<T>(jotburyId: string, run: () => Promise<T>, meanwhile: () => Promise<void>): Promise<T> {
  await superC.query('BEGIN');
  await superC.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [jotburyId]);
  const running = run();
  try {
    const [{ pid }] = (await superC.query('SELECT pg_backend_pid() AS pid')).rows;
    await until('the importer waits for the page', async () =>
      (await superC.query('SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid])).rowCount! > 0);
    await meanwhile();
  } finally {
    await superC.query('COMMIT');
  }
  return running;
}

// ---- people at work --------------------------------------------------------------------------------------------------

test('words that are still being typed when Notion has a newer version of the page stay, and the page is named', async () => {
  const dir = newDir();
  const [typed, open] = [crypto.randomUUID(), crypto.randomUUID()];
  writePages(dir, [[typed, 'typed monday', MONDAY], [open, 'open monday', MONDAY]]);
  await load(dir);
  const [onTyped, onOpen] = [jotburyIdFor(workspaceId, typed), jotburyIdFor(workspaceId, open)];
  const ann = await editor(server, owner, onTyped);
  const ben = await editor(server, owner, onOpen);
  ann.type('words of Ann');
  await until('the server has taken them in', async () => (await storedYText(superC, onTyped)).includes('Ann'));
  assert.ok(!(await savedText(superC, onTyped)).includes('Ann'), 'not on the page yet: that is what this test is about');

  writePages(dir, [[typed, 'typed tuesday', TUESDAY], [open, 'open tuesday', TUESDAY]]);
  assert.deepEqual(conflicts(await load(dir)), [1, [onTyped]]);
  await until('Ann is on the page', async () => (await savedText(superC, onTyped)).includes('Ann'));
  assert.deepEqual(await reads(onTyped), ['typed monday', 'typed monday|words of Ann']);
  assert.equal(ann.isClosed(), false, 'she goes on typing');
  // Ben had only looked at the page. What he types on the old text does not get onto the new one: he is sent to read it.
  assert.deepEqual(await reads(onOpen), ['open tuesday', 'open tuesday']);
  ben.type('words of Ben');
  assert.deepEqual(await ben.closed, { code: 4009, reason: 'external_update' });
  assert.deepEqual(await reads(onOpen), ['open tuesday', 'open tuesday']);

  // The same export once more: still hers, still named.
  assert.deepEqual(conflicts(await load(dir)), [1, [onTyped]]);
  assert.deepEqual(await reads(onTyped), ['typed monday', 'typed monday|words of Ann']);
  ann.ws.close();
});

test('what somebody writes while the import runs is newer than the import, now and at the next one', async () => {
  const dir = newDir();
  const [first, written, renamed, still] = [0, 1, 2, 3].map(() => crypto.randomUUID());
  const at = (id: string) => jotburyIdFor(workspaceId, id);
  writePages(dir, [[first, 'a', MONDAY], [written, 'b', MONDAY], [renamed, 'c', MONDAY], [still, 'd', MONDAY]]);
  await load(dir);

  writePages(dir, [[first, 'a2', TUESDAY], [written, 'b2', TUESDAY], [renamed, 'c2', TUESDAY], [still, 'd', MONDAY]]);
  const report = await whileWaitingFor(at(first), () => load(dir), async () => {
    // In the page that is just being written, in one that comes later, in a title, and in a page that Notion did not change.
    await superC.query(`UPDATE blocks SET content = $2, version = version + 1, updated_at = now() WHERE page_id = $1 AND type = 'doc'`, [at(first), saying('mine')]);
    await updateBlock(owner, (await docOf(at(written)))!.id, { content: saying('b', 'mine') });
    await updatePage(owner, at(renamed), { title: 'my c' });
    await updateBlock(owner, (await docOf(at(still)))!.id, { content: saying('d', 'mine') });
  });
  assert.deepEqual([report.refresh!.pages, report.pages.updated, report.failures], [{ copied: 0, unchanged: 1, jotbury_newer: 0, conflict: 3, unknown_baseline: 0 }, 0, []]);
  const mine = [['a2', 'mine'], ['b', 'b|mine'], ['my c', 'c'], ['d', 'd|mine']]; // the first title had been written before
  for (const [i, id] of [first, written, renamed, still].entries()) assert.deepEqual(await reads(at(id)), mine[i]);

  writePages(dir, [[first, 'a3', WEDNESDAY], [written, 'b3', WEDNESDAY], [renamed, 'c3', WEDNESDAY], [still, 'd3', WEDNESDAY]]);
  assert.equal((await load(dir)).refresh!.pages.conflict, 4);
  for (const [i, id] of [first, written, renamed, still].entries()) assert.deepEqual(await reads(at(id)), mine[i]);
});

test('a page that is opened before its text has arrived gets the text, unless somebody has written on it', async () => {
  const dir = newDir();
  const [first, looked, written] = [0, 1, 2].map(() => crypto.randomUUID());
  const at = (id: string) => jotburyIdFor(workspaceId, id);
  writePages(dir, [[first, 'a', MONDAY], [looked, 'b', MONDAY], [written, 'c', MONDAY]]);
  const report = await whileWaitingFor(at(first), () => load(dir), async () => {
    await createBlock(owner, at(looked), { type: 'doc', content: saying('') }); // what the editor makes of an empty page
    await createBlock(owner, at(written), { type: 'doc', content: saying('mine') });
  });
  assert.deepEqual([conflicts(report), report.pages.created, report.failures], [[1, [at(written)]], 3, []]);
  assert.deepEqual([await reads(at(first)), await reads(at(looked)), await reads(at(written))], [['a', 'a'], ['b', 'b'], ['c', 'mine']]);
  assert.deepEqual(conflicts(await load(dir)), [1, [at(written)]]);
});

test('words that are still being typed on a page whose text has not arrived yet stay, and the page is named', async () => {
  const dir = newDir();
  const [first, typed] = [crypto.randomUUID(), crypto.randomUUID()];
  const at = (id: string) => jotburyIdFor(workspaceId, id);
  writePages(dir, [[first, 'a', MONDAY], [typed, 'b', MONDAY]]);
  const report = await whileWaitingFor(at(first), () => load(dir), async () => {
    const ann = await editor(server, owner, at(typed));
    ann.type('words of Ann');
    await until('the server has taken them in', async () => (await storedYText(superC, at(typed))).includes('Ann'));
    ann.ws.close();
  });
  assert.deepEqual([conflicts(report), report.failures], [[1, [at(typed)]], []]);
  await until('Ann is on the page', async () => (await savedText(superC, at(typed))).includes('Ann'));
  assert.deepEqual(conflicts(await load(dir)), [1, [at(typed)]]);
  assert.deepEqual([await reads(at(first)), (await reads(at(typed)))[1].includes('words of Ann')], [['a', 'a'], true]);
});

test('a page whose live state cannot be read is named and left alone, and the others are copied', async () => {
  const dir = newDir();
  const ids = [0, 1, 2].map(() => crypto.randomUUID());
  const [noState, refused, fine] = ids.map((id) => jotburyIdFor(workspaceId, id));
  writePages(dir, ids.map((id) => [id, 'monday', MONDAY]));
  await load(dir);
  const odd = new Y.Doc();
  odd.getXmlFragment('default').insert(0, [new Y.XmlElement('script')]);
  for (const [jotburyId, state] of [[noState, Buffer.from('no state at all')], [refused, Buffer.from(Y.encodeStateAsUpdate(odd))]] as const) {
    await superC.query('SELECT public.collab_system_upsert_ydoc($1, $2, $3, $4, $5)', [jotburyId, state, Buffer.alloc(0), (await docOf(jotburyId))!.version, state.byteLength]);
  }
  writePages(dir, ids.map((id) => [id, 'tuesday', TUESDAY]));
  for (let run = 1; run <= 2; run++) {
    const report = await load(dir);
    assert.deepEqual(report.failures, ids.slice(0, 2).map((id) => ({ id, kind: 'blocks', code: 'live_state_unreadable', reason: report.failures[0].reason })), `run ${run}`);
    assert.match(report.failures[0].reason!, /^Error: the live state of the page cannot be read \(migrate\/jotbury-doc\.ts:\d+\)$/);
    assert.deepEqual([report.refresh!.pages.copied, report.pages.updated, report.pages.jotburyCount], run === 1 ? [1, 1, 3] : [0, 0, 3]);
    assert.deepEqual([await reads(noState), await reads(refused), await reads(fine)], [['monday', 'monday'], ['monday', 'monday'], ['tuesday', 'tuesday']]);
  }
});

test('what was deleted for good in Jotbury does not come back, and is no failure and nothing missing', async () => {
  const [ids, dir] = [newIds(), newDir()];
  const at = (key: string) => jotburyIdFor(workspaceId, ids[key]);
  writeAll(dir, ids, MONDAY, 'monday');
  await load(dir);
  const deleteForGood = async (pageId: string) => {
    await deletePage(owner, pageId);
    await permanentDeletePage(owner, pageId);
  };
  await deleteForGood(at('one'));
  await deleteForGood(at('under'));
  await deleteForGood((await getDatabase(owner, at('people'))).pageId); // with Ann in it
  const says = { page_deleted_in_jotbury: 1, row_deleted_in_jotbury: 1, database_deleted_in_jotbury: 1 };
  for (const [day, say] of [[MONDAY, 'monday'], [TUESDAY, 'tuesday'], [WEDNESDAY, 'wednesday']]) {
    writeAll(dir, ids, day, say);
    for (const dryRun of [true, false]) {
      const report = await load(dir, dryRun);
      const { formula_fallback: _, rollup_unsupported: __, ...warnings } = report.warningsByKind;
      assert.deepEqual([hasImportFailures(report), isIncomplete(report), warnings, report.failures], [false, false, says, []], `${say} ${dryRun}`);
      assert.deepEqual([report.refresh!.conflictJotburyIds, report.pages.created, report.rows.created], [[], 0, 0]);
    }
    const there = await superC.query('SELECT id FROM pages WHERE id = ANY($1)', [['one', 'under', 'ann'].map(at)]);
    assert.equal(there.rowCount, 0);
    assert.deepEqual([(await reads(at('two')))[1], (await reads(at('home')))[1]], [`Task 1 ${say} ${say}`, `Home ${say} ${say}`]);
  }
});

test('an id map of which nothing is in the workspace stops the import: the database was put back to before it', async () => {
  const [dir, kept] = [newDir(), crypto.randomUUID()];
  writePages(dir, [[kept, 'once more', MONDAY]]);
  await load(dir);
  await superC.query('DELETE FROM pages WHERE id = $1', [jotburyIdFor(workspaceId, kept)]);
  await assert.rejects(load(dir), { code: 'idmap_of_another_database' });
  fs.rmSync(path.join(dir, 'idmap.json'));
  assert.equal((await load(dir)).pages.created, 1);
});

test('an id map and a database of different days are refused, dry and real, whichever of them is the older one, and a lost one as well', async () => {
  const [dir, kept, other] = [newDir(), crypto.randomUUID(), crypto.randomUUID()];
  const at = jotburyIdFor(workspaceId, kept);
  const file = path.join(dir, 'idmap.json');
  const markOf = () => (JSON.parse(fs.readFileSync(file, 'utf8')) as IdMapFile);
  const inDatabase = async () => (await superC.query('SELECT request_hash FROM import_idempotency_keys WHERE key = $1', [`notion-import:${markOf().importId}`])).rows[0]?.request_hash;
  const refused = async (code: string) => {
    const before = [fs.existsSync(file) && fs.readFileSync(file, 'utf8'), await reads(at)];
    for (const dryRun of [true, false]) await assert.rejects(load(dir, dryRun), { code });
    assert.deepEqual([fs.existsSync(file) && fs.readFileSync(file, 'utf8'), await reads(at)], before);
  };
  writePages(dir, [[kept, 'monday', MONDAY]]);
  await load(dir);
  const monday = fs.readFileSync(file, 'utf8');
  const markOnMonday = await inDatabase();
  assert.equal(markOnMonday, markOf().mark);
  await load(dir, true);
  assert.equal(fs.readFileSync(file, 'utf8'), monday, 'a dry run marks nothing');
  writePages(dir, [[kept, 'tuesday', TUESDAY], [other, 'new', TUESDAY]]);
  await load(dir);
  const tuesday = fs.readFileSync(file, 'utf8');
  const markOnTuesday = await inDatabase();
  assert.notEqual(markOnTuesday, markOnMonday);
  writePages(dir, [[kept, 'wednesday', WEDNESDAY], [other, 'new', TUESDAY]]);

  fs.writeFileSync(file, monday); // the id map is the older one
  await refused('idmap_of_another_database');
  fs.writeFileSync(file, tuesday);
  const setMark = (mark: string) => superC.query('UPDATE import_idempotency_keys SET request_hash = $1 WHERE key = $2', [mark, `notion-import:${markOf().importId}`]);
  await setMark(markOnMonday!); // the database is the older one
  await refused('idmap_of_another_database');
  await superC.query('DELETE FROM import_idempotency_keys WHERE key = $1', [`notion-import:${markOf().importId}`]); // from before the first import
  await refused('idmap_of_another_database');
  fs.rmSync(file);
  await refused('idmap_missing');

  // Stopped while the two were being marked: before the database had the new mark, and after. The next run goes on.
  const { mark: _, ...noMark } = JSON.parse(tuesday) as IdMapFile;
  await superC.query('INSERT INTO import_idempotency_keys (workspace_id, key, request_hash, result) VALUES ($1, $2, $3, $4)', [workspaceId, `notion-import:${noMark.importId}`, markOnTuesday, {}]);
  fs.writeFileSync(file, JSON.stringify({ ...noMark, mark: 'the new one', markBefore: markOnTuesday }));
  await load(dir, true);
  await setMark('the new one');
  await load(dir);
  assert.deepEqual(await reads(at), ['wednesday', 'wednesday']);
  assert.equal(await inDatabase(), markOf().mark);
  assert.equal(markOf().markBefore, undefined);

  // The same with the import itself: the connection breaks at that very step.
  const orig = appUserPrisma.$transaction;
  appUserPrisma.$transaction = ((...args: unknown[]) =>
    new Error().stack!.includes('at markRun (') ? Promise.reject(new Error('connection lost')) : (orig as (...a: unknown[]) => Promise<unknown>).apply(appUserPrisma, args)) as unknown as typeof orig;
  try {
    await assert.rejects(load(dir), /connection lost/);
  } finally {
    appUserPrisma.$transaction = orig;
  }
  assert.equal(markOf().markBefore, await inDatabase());
  await load(dir);
  assert.equal(await inDatabase(), markOf().mark);
});

test('a run without news writes nothing, also when something of Notion is still missing', async () => {
  const [ids, dir] = [newIds(), newDir()];
  writeAll(dir, ids, MONDAY, 'monday');
  // Both the page and a row hold a page that is not in the export: they are never done, and each run looks at them again.
  for (const [sub, id] of [['pages', ids.home], ['rows', ids.one]] as const) {
    const file = path.join(dir, sub, `${id}.json`);
    const bundle = JSON.parse(fs.readFileSync(file, 'utf8')) as { page: { properties: Json }; blocks: Json[] };
    bundle.blocks.push({ object: 'block', id: crypto.randomUUID(), type: 'child_page', child_page: { title: 'not shared' } });
    if (sub === 'rows') bundle.page.properties.When = { id: 'when', type: 'date', date: { start: '2026-12-01', end: '2026-12-03' } };
    fs.writeFileSync(file, JSON.stringify(bundle));
  }
  const tasks = path.join(dir, 'databases', `${ids.tasks}.json`);
  const db = JSON.parse(fs.readFileSync(tasks, 'utf8')) as { database: { properties: Json } };
  db.database.properties.When = { id: 'when', name: 'When', type: 'date' };
  fs.writeFileSync(tasks, JSON.stringify(db));
  const all = async () =>
    (await superC.query(
      `SELECT id, updated_at::text AS at FROM pages WHERE workspace_id = $1 UNION ALL SELECT id, updated_at || ' ' || version FROM blocks WHERE workspace_id = $1
       UNION ALL SELECT page_id || property_id, updated_at::text FROM database_row_values WHERE workspace_id = $1 UNION ALL SELECT id, updated_at::text FROM databases WHERE workspace_id = $1
       UNION ALL SELECT id, config::text FROM database_properties WHERE workspace_id = $1 ORDER BY 1, 2`, [workspaceId])).rows;
  await load(dir);
  const before = await all();
  const report = await load(dir);
  assert.deepEqual([report.pages.updated, report.rows.updated, isIncomplete(report), report.failures], [1, 1, true, []]);
  assert.deepEqual(await all(), before);
});

test('the look at pages in Jotbury finds their cells by page, never by reading all cells there are', async () => {
  // On the real import this took more than the 5 seconds of a transaction: the tables are new, and Postgres knows nothing of them yet.
  const db = (await createDatabase(owner, workspaceId, { name: 'Many cells' })) as { id: string };
  const column = await createProperty(owner, db.id, { name: 'Notes', type: 'text', config: {} });
  const rows = Array.from({ length: 6000 }, (_, i) => ({ title: `${i}`, values: { [column.id]: `${i}` } }));
  const ids = await addRowsInBulk(superC, { id: db.id, workspaceId, createdBy: owner }, rows);
  const orig = appUserPrisma.$transaction;
  let read = 0;
  appUserPrisma.$transaction = ((fn: (tx: Prisma.TransactionClient) => Promise<unknown>) =>
    orig.call(appUserPrisma, async (tx) => {
      const result = await fn(tx);
      const [{ n }] = await tx.$queryRaw<Array<{ n: number }>>`
        SELECT coalesce(sum(seq_tup_read), 0)::int AS n FROM pg_stat_xact_user_tables WHERE relname = 'database_row_values'`;
      read += n;
      return result;
    })) as unknown as typeof orig;
  try {
    const states = await readJotburyStates(owner, ids.slice(0, 250).map((jotburyId) => ({ jotburyId, kind: 'page' })));
    assert.equal(states.size, 250);
  } finally {
    appUserPrisma.$transaction = orig;
  }
  assert.equal(read, 0);
});

// ---- twice at once, and stopped --------------------------------------------------------------------------------------

test('a second import into the workspace while one is running is refused, and changes nothing', async () => {
  const dir = newDir();
  const id = crypto.randomUUID();
  writePages(dir, [[id, 'once', MONDAY]]);
  const other = newDir(); // the same export on another computer
  writePages(other, [[id, 'once', MONDAY]]);
  const said: string[] = [];
  await whileWaitingFor(jotburyIdFor(workspaceId, id), () => load(dir), async () => {
    const out = { log: (l: string) => void said.push(l), error: (l: string) => void said.push(l) };
    for (const bundle of [dir, other]) {
      assert.equal(await runCli(['import', '--bundle', bundle, '--workspace', workspaceId, '--as-user', owner], {}, out), 1);
    }
  });
  assert.deepEqual(said.map((l) => l.replace(/ts:\d+/, 'ts')), Array(2).fill(['failed: import error=import_already_running', 'Error: another import into this workspace is running (migrate/lock.ts)']).flat());
  assert.ok(!fs.existsSync(path.join(other, 'idmap.json')));
  // Afterwards the other one is told what is wrong: without the id map nobody knows what was copied from where.
  for (const dryRun of [true, false]) await assert.rejects(load(other, dryRun), { code: 'idmap_missing' });
  const pages = await listPages(owner, workspaceId, undefined, undefined, true);
  assert.equal(pages.filter((p) => p.title === 'once').length, 1);
});

test('an import that has lost its lock stops at the next page, and the next one goes on from there', async () => {
  const dir = newDir();
  const ids = ['locked first', 'locked second'].map((says) => [crypto.randomUUID(), says, MONDAY] as [string, string, string]);
  const [first, second] = ids.map(([id]) => jotburyIdFor(workspaceId, id));
  writePages(dir, ids);
  await assert.rejects(
    whileWaitingFor(first, () => load(dir), async () => {
      const { rowCount } = await superC.query(
        `SELECT pg_terminate_backend(pid, 5000) FROM pg_locks WHERE locktype = 'advisory' AND granted
            AND ((classid::bigint << 32) | objid::bigint) = hashtextextended($1, 0)`,
        [`notion-import:${workspaceId}`],
      );
      assert.equal(rowCount, 1);
    }),
    { code: 'import_lock_lost' },
  );
  assert.deepEqual([(await reads(first))[1], (await reads(second))[1]], ['locked first', ''], 'the page at hand, and no other');
  const report = await load(dir);
  assert.deepEqual([report.failures, report.pages.created, conflicts(report)], [[], 0, [0, []]]);
  assert.deepEqual([(await reads(first))[1], (await reads(second))[1]], ['locked first', 'locked second']);
});

/** Two databases linked both ways, with every kind of column that the importer makes in a step of its own, and two pages. */
function writeAll(dir: string, ids: Record<string, string>, day: string, say: string): void {
  const { people, tasks, ann, one, two, home, under } = ids;
  manifest(dir, [people, tasks], [home, under], [ann, one, two]);
  const db = (id: string, name: string, properties: Json, rowIds: string[]) =>
    put(dir, `databases/${id}.json`, {
      database: { object: 'database', id, created_time: MONDAY, last_edited_time: day, title: text(`${name} ${say}`), parent: { type: 'workspace', workspace: true }, properties },
      rowIds,
    });
  const link = (to: string, id: string, name: string) => ({
    type: 'relation', relation: { database_id: to, type: 'dual_property', dual_property: { synced_property_id: id, synced_property_name: name } },
  });
  const title = { id: 'title', name: 'Name', type: 'title' };
  db(people, `People ${people}`, { Name: title, Tasks: { id: 'back', name: 'Tasks', ...link(tasks, 'who', 'Who') } }, [ann]);
  db(tasks, `Tasks ${tasks}`, {
    Name: title,
    [say === 'monday' ? 'State' : 'Stage']: { id: 'state', type: 'select', select: { options: [{ id: 'o1', name: 'Open' }, { id: 'o2', name: 'Closed' }] } },
    Nr: { id: 'nr', name: 'Nr', type: 'unique_id', unique_id: { prefix: null } },
    Who: { id: 'who', name: 'Who', ...link(people, 'back', 'Tasks') },
    Many: { id: 'many', name: 'Many', type: 'rollup', rollup: { relation_property_id: 'who', function: 'count' } },
    Sum: { id: 'sum', name: 'Sum', type: 'formula', formula: { expression: '1 + 1' } },
    Styled: { id: 'styled', name: 'Styled', type: 'formula', formula: { expression: 'style("x", "bold")' } },
  }, [one, two]);
  const row = (id: string, of: string, name: string, cells: Json) =>
    put(dir, `rows/${id}.json`, {
      page: notionPage(id, day, { type: 'database_id', database_id: of }, { Name: { id: 'title', type: 'title', title: text(name) }, ...cells }),
      blocks: [line(id, `${name} ${say}`)],
    });
  row(ann, people, `Ann ${say}`, { Tasks: { id: 'back', type: 'relation', relation: [{ id: one }, { id: two }] } });
  for (const [i, id] of [one, two].entries()) {
    row(id, tasks, `Task ${i} ${say}`, {
      [say === 'monday' ? 'State' : 'Stage']: { id: 'state', type: 'select', select: { id: 'o1', name: say === 'monday' ? 'Open' : 'Closed' } },
      Nr: { id: 'nr', type: 'unique_id', unique_id: { prefix: null, number: 7 + i } },
      Who: { id: 'who', type: 'relation', relation: [{ id: ann }] },
      Styled: { id: 'styled', type: 'formula', formula: { type: 'string', string: `styled ${say}` } },
    });
  }
  const page = (id: string, parent: Json, name: string) =>
    put(dir, `pages/${id}.json`, { page: notionPage(id, day, parent, { title: { id: 'title', type: 'title', title: text(name) } }), blocks: [line(id, `${name} ${say}`)] });
  page(home, { type: 'workspace', workspace: true }, `Home ${say}`);
  page(under, { type: 'page_id', page_id: home }, `Under ${say}`);
}
const newIds = () => Object.fromEntries(['people', 'tasks', 'ann', 'one', 'two', 'home', 'under'].map((k) => [k, crypto.randomUUID()]));

/** Everything the import has put into Jotbury: each thing once, with what it says. */
async function whole(ids: Record<string, string>): Promise<unknown> {
  const at = (key: string) => jotburyIdFor(workspaceId, ids[key]);
  const named = Object.fromEntries(Object.keys(ids).map((k) => [at(k), k]));
  const databases = [];
  for (const key of ['people', 'tasks']) {
    const { properties, name } = await getDatabase(owner, at(key));
    const { items } = await listRows(owner, at(key), {});
    databases.push([
      name.replace(ids[key], key),
      properties.map((p) => `${p.type} ${p.name}`).sort(),
      items.map((r) => [
        named[r.id], r.title,
        properties.filter((p) => p.type !== 'title').map((p) => [p.name, p.type === 'relation' ? ((r.values[p.id] ?? []) as string[]).map((id) => named[id]).sort()
          : p.type === 'select' ? (p.config as unknown as { options: Array<{ id: string; name: string }> }).options.find((o) => o.id === r.values[p.id])?.name : r.values[p.id]]).sort(),
      ]).sort(),
    ]);
  }
  const all = await listPages(owner, workspaceId, undefined, undefined, true);
  const pages = all.filter((p) => named[p.id] || named[p.parentId ?? '']).map((p) => [named[p.id], p.title, named[p.parentId ?? '']]).sort();
  const hosts = (await superC.query('SELECT count(*)::int AS n FROM databases WHERE workspace_id = $1 AND name LIKE ANY($2)', [workspaceId, [`People ${ids.people}%`, `Tasks ${ids.tasks}%`]])).rows[0].n;
  const texts = [];
  for (const key of ['ann', 'one', 'two', 'home', 'under']) texts.push(await reads(at(key)));
  return { databases, hosts, pages, texts };
}

/**
 * An import that is stopped when it writes the id map for the n-th time: what it has just done in Jotbury is not in there. From
 * that moment on nothing gets through any more, neither to the disk nor to the database. False when it came to its end before.
 */
async function stoppedAt(dir: string, n: number): Promise<boolean> {
  let writes = 0;
  const stopped = () => new Error('stopped');
  const transaction = appUserPrisma.$transaction;
  const renameSync = fs.renameSync;
  const rename = mock.method(fs, 'renameSync', (from: string, to: string) => {
    if (path.basename(to) === 'idmap.json' && ++writes >= n) throw stopped();
    renameSync(from, to);
  });
  appUserPrisma.$transaction = ((...args: unknown[]) =>
    writes >= n ? Promise.reject(stopped()) : (transaction as (...a: unknown[]) => unknown).apply(appUserPrisma, args)) as typeof transaction;
  try {
    await load(dir);
  } catch (err) {
    assert.equal((err as Error).message, 'stopped');
  } finally {
    rename.mock.restore();
    appUserPrisma.$transaction = transaction;
  }
  return writes >= n;
}

// How often the import of writeAll() writes its id map: each time is a place to stop at, and has a test of its own. `last one`
// below fails when there are more of them, or fewer.
const FIRST_IMPORT = 24;
const REFRESH = 17;
const places = (last: number) => Array.from({ length: last }, (_, i) => i + 1);

/** What a first import and a newer one leave when nothing stops them. Worked out once, by the first test that asks. */
let unstopped: { monday: unknown; tuesday: unknown } | undefined;
async function expected(): Promise<{ monday: unknown; tuesday: unknown }> {
  if (unstopped) return unstopped;
  const [model, dir] = [newIds(), newDir()];
  writeAll(dir, model, MONDAY, 'monday');
  assert.deepEqual((await load(dir)).failures, []);
  const monday = await whole(model);
  writeAll(dir, model, TUESDAY, 'tuesday');
  assert.deepEqual((await load(dir)).refresh!.conflictJotburyIds, []);
  const tuesday = await whole(model);
  assert.notDeepEqual(monday, tuesday);
  return (unstopped = { monday, tuesday });
}

test('last one: an import of all kinds writes its id map as often as there are tests below that stop it, and so does the next one', async () => {
  const [ids, dir] = [newIds(), newDir()];
  writeAll(dir, ids, MONDAY, 'monday');
  assert.equal(await stoppedAt(dir, FIRST_IMPORT), true);
  const [others, otherDir] = [newIds(), newDir()];
  writeAll(otherDir, others, MONDAY, 'monday');
  assert.equal(await stoppedAt(otherDir, FIRST_IMPORT + 1), false);
  writeAll(otherDir, others, TUESDAY, 'tuesday');
  assert.equal(await stoppedAt(otherDir, REFRESH + 1), false);
  // Not stopped at all, and done once more: nothing changes.
  const again = await load(otherDir);
  assert.deepEqual([again.failures, again.refresh!.conflictJotburyIds], [[], []]);
  assert.deepEqual(await whole(others), (await expected()).tuesday);
});

for (const n of places(FIRST_IMPORT)) test(`an import that is stopped anywhere and started again has everything once: place ${n} of ${FIRST_IMPORT}`, async () => {
  const { monday, tuesday } = await expected();
  const [ids, dir] = [newIds(), newDir()];
  writeAll(dir, ids, MONDAY, 'monday');
  assert.equal(await stoppedAt(dir, n), true);
  const report = await load(dir);
  assert.deepEqual([report.failures, report.refresh!.conflictJotburyIds, report.refresh!.unknownBaselineJotburyIds], [[], [], []]);
  assert.deepEqual(await whole(ids), monday);
  // The next run, with a newer export, stopped at the same place if it has one: every page is the new one or the old one, never half.
  writeAll(dir, ids, TUESDAY, 'tuesday');
  if (n <= REFRESH) assert.equal(await stoppedAt(dir, n), true);
  const again = await load(dir);
  assert.deepEqual([again.failures, again.refresh!.conflictJotburyIds], [[], []], 'refresh');
  assert.deepEqual(await whole(ids), tuesday, 'refresh');
});

/** Until its last table is there, a first import that was stopped has left nothing to write on: not all five pages and rows. */
const WITHOUT_ALL_PAGES = 12;
const allPagesThere = async (ids: Record<string, string>) =>
  (await superC.query('SELECT 1 FROM pages WHERE id = ANY($1) HAVING count(*) = 5', [['ann', 'one', 'two', 'home', 'under'].map((key) => jotburyIdFor(workspaceId, ids[key]))])).rowCount === 1;

test(`an import that is stopped at one of its first ${WITHOUT_ALL_PAGES} places has not made all pages yet`, async () => {
  for (const n of places(WITHOUT_ALL_PAGES)) {
    const [ids, dir] = [newIds(), newDir()];
    writeAll(dir, ids, TUESDAY, 'tuesday');
    assert.deepEqual([await stoppedAt(dir, n), await allPagesThere(ids)], [true, false], `stopped at ${n}`);
  }
});

const afterwards = [
  ...places(FIRST_IMPORT + 1).slice(WITHOUT_ALL_PAGES).map((n) => ({ refresh: false, n, wasStopped: n <= FIRST_IMPORT })),
  ...places(REFRESH + 1).map((n) => ({ refresh: true, n, wasStopped: n <= REFRESH })),
];
for (const { refresh, n, wasStopped } of afterwards) {
  const where = `${refresh ? 'a newer import' : 'a first import'}, ${wasStopped ? `stopped at place ${n}` : 'not stopped'}`;
  test(`what somebody writes after an import was stopped stays, and the rest of Notion arrives: ${where}`, async () => {
    const [ids, dir] = [newIds(), newDir()];
    const at = (key: string) => jotburyIdFor(workspaceId, ids[key]);
    if (refresh) {
      writeAll(dir, ids, MONDAY, 'monday');
      await load(dir);
    }
    writeAll(dir, ids, TUESDAY, 'tuesday');
    assert.deepEqual([await stoppedAt(dir, n), await allPagesThere(ids)], [wasStopped, true]);
    await superC.query('SELECT pg_sleep(0.002)');
    // A column that the id map does not list yet is made again when it has another name: then there are two, and nothing is lost.
    const { entries } = JSON.parse(fs.readFileSync(path.join(dir, 'idmap.json'), 'utf8')) as IdMapFile;
    const known = Object.values(entries).map((e) => e.jotburyId);
    const waiting = ['ann', 'home', ...(wasStopped ? ['people'] : [])].filter((key) => key === 'people' || entries[ids[key]].lastEditedTime !== TUESDAY);
    const nr = (await getDatabase(owner, at('tasks'))).properties.find((p) => p.name === 'Styled' && known.includes(p.id))?.id;
    await updateRow(owner, at('ann'), { title: 'Ann by hand' });
    await updatePage(owner, at('home'), { icon: '🌵', cover: 'gradient-3' });
    if (nr) {
      await updateRow(owner, at('one'), { values: { [nr]: 'cell by hand' } });
      await updateProperty(owner, at('tasks'), nr, { name: 'Named by hand' });
    }
    await updateDatabase(owner, at('people'), { name: 'People by hand' });
    const dry = await load(dir, true);
    const report = await load(dir);
    assert.deepEqual([report.failures, report.refresh!.unknownBaselineJotburyIds], [[], []]);
    const { rows } = await superC.query('SELECT id, title, icon, cover FROM pages WHERE id = ANY($1)', [Object.keys(ids).map(at)]);
    const page = (key: string) => rows.find((r) => r.id === at(key));
    assert.deepEqual([page('ann').title, page('home').icon, page('home').cover, page('two').title], ['Ann by hand', '🌵', 'gradient-3', 'Task 1 tuesday']);
    const tasks = await getDatabase(owner, at('tasks'));
    const row = async (key: string) => (await listRows(owner, at('tasks'), {})).items.find((r) => r.id === at(key))!;
    if (nr) {
      assert.ok(tasks.properties.some((p) => p.id === nr && p.name === 'Named by hand'));
      assert.deepEqual([(await row('one')).values[nr], (await row('two')).values[nr]], ['cell by hand', 'styled tuesday']);
    }
    assert.equal((await getDatabase(owner, at('people'))).name, 'People by hand');
    // Where the copy was begun the text of Notion is there beside it, and each thing that is left as it is in Jotbury is named.
    for (const key of ['ann', 'one', 'home']) if (entries[ids[key]].unfinished !== undefined) assert.match(String((await reads(at(key)))[1]), /tuesday/, key);
    // (A dry run does not look at the cells of a formula that is kept as text.)
    if (nr && entries[ids.one].lastEditedTime !== TUESDAY) assert.ok(report.refresh!.conflictJotburyIds.includes(at('one')));
    for (const r of [report, dry]) assert.deepEqual(waiting.filter((k) => !r.refresh!.conflictJotburyIds.includes(at(k))), []);
    // And it stays so.
    assert.deepEqual([(await load(dir)).failures, (await superC.query('SELECT title FROM pages WHERE id = $1', [at('ann')])).rows[0].title], [[], 'Ann by hand']);
  });
}

test('a row at the other end of a link that a stopped run had only marked is nobody\'s half copy', async () => {
  for (let n = 1, more = true; more; n++) {
    const [ids, dir] = [newIds(), newDir()];
    const at = (key: string) => jotburyIdFor(workspaceId, ids[key]);
    writeAll(dir, ids, MONDAY, 'monday');
    const file = path.join(dir, `rows/${ids.ann}.json`);
    const bundle = JSON.parse(fs.readFileSync(file, 'utf8'));
    const links = (to: string[]) => (bundle.page.properties.Tasks.relation = to.map((id) => ({ id })));
    links([]);
    fs.writeFileSync(file, JSON.stringify(bundle));
    for (const key of ['one', 'two']) {
      const f = path.join(dir, `rows/${ids[key]}.json`);
      const b = JSON.parse(fs.readFileSync(f, 'utf8'));
      b.page.properties.Who.relation = [];
      fs.writeFileSync(f, JSON.stringify(b));
    }
    await load(dir);
    links([ids.one, ids.two]);
    bundle.page.last_edited_time = TUESDAY;
    fs.writeFileSync(file, JSON.stringify(bundle));
    more = await stoppedAt(dir, n);
    await updateRow(owner, at('one'), { title: 'By hand' });
    const report = await load(dir);
    const { items } = await listRows(owner, at('tasks'), {});
    assert.deepEqual([report.failures, report.refresh!.conflictJotburyIds, items.find((r) => r.id === at('one'))!.title], [[], [], 'By hand'], `stopped at ${n}`);
    const who = (await getDatabase(owner, at('people'))).properties.find((p) => p.name === 'Tasks')!.id;
    assert.deepEqual(((await listRows(owner, at('people'), {})).items[0].values[who] as string[]).sort(), [at('one'), at('two')].sort(), `stopped at ${n}`);
  }
});

test('links that somebody changes after an import was stopped stay, and the row is named', async () => {
  // Another link put in; and one taken out that was there before and still is in Notion.
  for (const [monday, tuesday, hand] of [[[], ['one'], ['two']], [['one'], ['one', 'two'], ['two']]]) for (let n = 1, more = true; more; n++) {
    const [ids, dir] = [newIds(), newDir()];
    const at = (key: string) => jotburyIdFor(workspaceId, ids[key]);
    const linked = (day: string, edited: string[], to: string[]) => {
      writeAll(dir, ids, day, 'monday');
      for (const [key, column, links] of [['ann', 'Tasks', to], ['one', 'Who', to.includes('one') ? ['ann'] : []], ['two', 'Who', to.includes('two') ? ['ann'] : []]] as const) {
        const file = path.join(dir, `rows/${ids[key]}.json`);
        const bundle = JSON.parse(fs.readFileSync(file, 'utf8'));
        bundle.page.last_edited_time = edited.includes(key) ? TUESDAY : MONDAY;
        bundle.page.properties[column].relation = links.map((k) => ({ id: ids[k] }));
        fs.writeFileSync(file, JSON.stringify(bundle));
      }
    };
    linked(MONDAY, [], monday);
    await load(dir);
    linked(MONDAY, ['ann'], tuesday);
    more = await stoppedAt(dir, n);
    const { entries } = JSON.parse(fs.readFileSync(path.join(dir, 'idmap.json'), 'utf8')) as IdMapFile;
    const tasks = (await getDatabase(owner, at('people'))).properties.find((p) => p.name === 'Tasks')!.id;
    await updateRow(owner, at('ann'), { values: { [tasks]: hand.map(at) } });
    const report = await load(dir);
    const links = (await listRows(owner, at('people'), {})).items[0].values[tasks];
    assert.deepEqual([report.failures, links], [[], hand.map(at)], `stopped at ${n}`);
    if (entries[ids.ann].lastEditedTime === MONDAY) assert.ok(report.refresh!.conflictJotburyIds.includes(at('ann')), `stopped at ${n}`);
  }
});

test('a file that somebody takes out of a cell after an import was stopped stays out, and the row is named', async () => {
  process.env.FILE_DIR = path.join(tmp, 'stored');
  const bytes = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');
  const url = (n: string) => `https://files.example.com/${n}`;
  for (let n = 1, more = true; more; n++) {
    const [dir, rowId, dbId] = [newDir(), newId(), newId()];
    const writePapers = (edited: string, names: string[]) => write(dir, {
      dbs: [{ id: dbId, name: 'Papers', columns: { Papers: column('files') }, rows: [{ id: rowId, edited, cells: { Papers: names.map((f) => ({ name: `${f}.pdf`, type: 'file', file: { url: url(f) } })) } }] }],
      files: Object.fromEntries(names.map((f) => [url(f), { name: `${f}.pdf`, mime: 'application/pdf', bytes }])),
    });
    writePapers(MONDAY, ['a', 'b']);
    await load(dir);
    const [table, row] = [jotburyIdFor(workspaceId, dbId), jotburyIdFor(workspaceId, rowId)];
    const papers = (await getDatabase(owner, table)).properties.find((p) => p.name === 'Papers')!.id;
    const inCell = async () => (await listRows(owner, table, {})).items[0].values[papers] as unknown[];
    writePapers(TUESDAY, ['a', 'b', 'c']);
    more = await stoppedAt(dir, n);
    const { entries } = JSON.parse(fs.readFileSync(path.join(dir, 'idmap.json'), 'utf8')) as IdMapFile;
    const byHand = (await inCell()).slice(0, 1);
    await updateRow(owner, row, { values: { [papers]: byHand } });
    const report = await load(dir);
    assert.deepEqual([report.failures, await inCell()], [[], byHand], `stopped at ${n}`);
    if (entries[rowId].lastEditedTime === MONDAY) assert.ok(report.refresh!.conflictJotburyIds.includes(row), `stopped at ${n}`);
  }
});

test('the command stopped the hard way, and started again', async () => {
  const [ids, dir] = [newIds(), newDir()];
  writeAll(dir, ids, MONDAY, 'monday');
  listAsExported(dir);
  const start = () => {
    const child = spawn(process.execPath, ['scripts/notion-migrate-cli.ts', 'import', '--bundle', dir, '--workspace', workspaceId, '--as-user', owner], {
      cwd: path.resolve(import.meta.dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'], env: process.env,
    });
    programs.add(child.once('close', () => programs.delete(child)));
    let out = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (d) => (out += d));
    return { child, ended: new Promise<[number | null, string]>((resolve) => child.on('close', (code) => resolve([code, out]))) };
  };
  const first = start();
  await until('it has made a row', () => {
    const file = path.join(dir, 'idmap.json');
    return fs.existsSync(file) && Object.values((JSON.parse(fs.readFileSync(file, 'utf8')) as IdMapFile).entries).some((e) => e.kind === 'row');
  });
  first.child.kill('SIGKILL');
  assert.deepEqual(await first.ended, [null, '']);
  const [code, out] = await start().ended;
  assert.equal(code, 0, out);
  assert.match(out, /^ok: import .*pages=2\/2 .*rows=3\/3 .*failures=0/);
  assert.equal((await listRows(owner, jotburyIdFor(workspaceId, ids.tasks), {})).items.length, 2);
});

test('a row whose links were changed from the other side is no conflict, and one that was edited is', async () => {
  const [ids, dir] = [newIds(), newDir()];
  writeAll(dir, ids, MONDAY, 'monday');
  await load(dir);
  const ann = jotburyIdFor(workspaceId, ids.ann);
  // A formula of Jotbury's own over all rows, and a new day in Notion: nobody has touched a row.
  writeAll(dir, ids, TUESDAY, 'tuesday');
  assert.equal((await load(dir)).refresh!.conflictJotburyIds.length, 0);
  await updateRow(owner, ann, { title: 'Ann of Jotbury' });
  writeAll(dir, ids, WEDNESDAY, 'wednesday');
  assert.deepEqual((await load(dir)).refresh!.conflictJotburyIds, [ann]);
  assert.equal((await getPage(owner, ann)).title, 'Ann of Jotbury');
});
