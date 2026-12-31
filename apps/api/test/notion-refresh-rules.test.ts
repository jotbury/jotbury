// What a refresh from Notion does with what people and jobs have done in Jotbury since the last one: a page that was moved, rows
// that a job made, a column that is not what it was in Notion. And who sees what an import makes. On made-up data.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { createProperty, createRow, deleteProperty, getDatabase, getRow, listRows, updateProperty, updateRow } from '../src/databases/service.ts';
import { listBlocks } from '../src/blocks/service.ts';
import { deletePage, getPage, updatePage } from '../src/pages/service.ts';
import { searchWorkspace } from '../src/search/service.ts';
import { createTeamspace, movePageSpace, removeTeamspaceMember, upsertTeamspaceMember } from '../src/teamspaces/service.ts';
import { formatRefreshSummary, hasImportFailures, isIncomplete, type ImportOptions } from '../src/migrate/import.ts';
import type { IdMapFile, MigrationReport } from '../src/migrate/types.ts';
import { type Actor, addMember, auth, inviteNewGuest, registerActor, SUPER_CFG } from './guests-helpers.ts';
import { block, column, type Db, id, type Json, MONDAY, type Page, para, type Row, run, TUESDAY, WEDNESDAY, write } from './helpers/made-up-notion.ts';
import { importNotionBundle, runCli } from './helpers/whole-bundle.ts';

let app: ReturnType<typeof buildApp>;
let superC: pg.Client;
let tmp: string;
let actor: Actor;
let owner: string;
let workspaceId: string;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-rules-'));
  process.env.FILE_DIR = path.join(tmp, 'stored'); // never ./data/files: the staging gate runs in a checkout that nobody can write
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  process.env.JOTBURY_GUESTS = '1';
  app = buildApp();
  await app.ready();
  actor = await registerActor(app, 'rules');
  owner = actor.userId;
  workspaceId = actor.workspaceId!;
});

after(async () => {
  await app.close();
  await superC.end();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const bundleDir = () => fs.mkdtempSync(path.join(tmp, 'bundle-'));
const load = (dir: string, more: Partial<ImportOptions> = {}): Promise<MigrationReport> =>
  importNotionBundle({ bundleDir: dir, workspaceId, asUserId: owner, ...more });
const mapOf = (dir: string): IdMapFile => JSON.parse(fs.readFileSync(path.join(dir, 'idmap.json'), 'utf8')) as IdMapFile;
const jotburyId = (dir: string, notionId: string): string => mapOf(dir).entries[notionId].jotburyId;
const columnsOf = async (dir: string, db: Db) => (await getDatabase(owner, jotburyId(dir, db.id))).properties;
const cells = async (dir: string, db: Db, row: Row): Promise<Record<string, unknown>> => {
  const { values } = await getRow(owner, jotburyId(dir, row.id));
  return Object.fromEntries((await columnsOf(dir, db)).filter((p) => p.type !== 'title').map((p) => [p.name, values[p.id] ?? null]));
};
const text = (t: string): Json[] => [run(t)];
/** How the command ends, and what it says. */
const command = async (dir: string, ...flags: string[]): Promise<{ code: number; out: string }> => {
  const lines: string[] = [];
  const out = { log: (l: string) => void lines.push(l), error: (l: string) => void lines.push(l) };
  return { code: await runCli(['import', '--bundle', dir, '--workspace', workspaceId, '--as-user', owner, ...flags], {}, out), out: lines.join('\n') };
};
/** What a dry run says and the real one after it: the same. */
async function both(dir: string, more: Partial<ImportOptions> = {}): Promise<MigrationReport> {
  const said = ({ warningsByKind, failures, refresh, databases, pages, rows }: MigrationReport) =>
    ({ warningsByKind, failures, refresh: { ...refresh, cells: refresh!.cells.map((c) => ({ ...c, jotburyId: '' })) }, databases: databases.map((d) => ({ ...d, jotburyId: '' })), pages, rows });
  const dry = await load(dir, { dryRun: true, ...more });
  const real = await load(dir, more);
  assert.deepEqual(said(dry), said(real), 'the dry run says what the real one does');
  return real;
}

test('a dry run sees what is changed in Jotbury while it runs, and writes nothing down', async () => {
  const dir = bundleDir();
  const db = table(8);
  write(dir, { dbs: [db] });
  await load(dir);
  says(db, 'tuesday', TUESDAY);
  write(dir, { dbs: [db] });
  const before = fs.readFileSync(path.join(dir, 'idmap.json'), 'utf8');
  const last = jotburyId(dir, db.rows[7].id);
  let asked = 0; // the first questions are what is in Jotbury at all, then row by row
  const report = await loadWhile(dir, () => ++asked === 12, () => updatePage(owner, last, { title: 'Mine' }), { dryRun: true });
  assert.deepEqual([report.refresh!.databases[db.id].conflict, report.refresh!.conflictJotburyIds, report.rows.updated], [1, [last], 7]);
  assert.equal(fs.readFileSync(path.join(dir, 'idmap.json'), 'utf8'), before);
  assert.deepEqual((await load(dir)).refresh!.conflictJotburyIds, [last]);
});

// ---- where a page lies -------------------------------------------------------------------------------------------------

const table = (rows: number, more: Partial<Db> = {}): Db => ({
  id: id(), name: 'Tasks', columns: { Note: column('rich_text') },
  rows: Array.from({ length: rows }, (_, i) => ({ id: id(), cells: { Note: text(`note ${i}`) }, blocks: [para(`text ${i}`)] })), ...more,
});
const says = (db: Db, day: string, edited: string) => {
  for (const [i, row] of db.rows.entries()) Object.assign(row, { edited, cells: { Note: text(`${day} ${i}`) }, blocks: [para(`${day} ${i}`)] });
};
const placeOf = async (pageId: string) =>
  (await superC.query('SELECT visibility, teamspace_id, parent_id, position FROM pages WHERE id = $1', [pageId])).rows[0] as { visibility: string; teamspace_id: string | null; parent_id: string | null; position: string };

test('a page or table that was moved in Jotbury still gets what is new in Notion, and stays where it was put', async () => {
  const dir = bundleDir();
  const db = table(4);
  const [page, other]: Page[] = [{ id: id(), title: 'Moved', blocks: [para('monday')] }, { id: id(), title: 'Other' }];
  write(dir, { dbs: [db], pages: [page, other] });
  await load(dir);
  const host = (await getDatabase(owner, jotburyId(dir, db.id))).pageId;
  const { id: teamspaceId } = (await createTeamspace(owner, workspaceId, { name: 'Closed', defaultRole: 'viewer' })) as { id: string };
  const moves = [
    () => movePageSpace(owner, host, { visibility: 'teamspace', teamspaceId }),
    () => movePageSpace(owner, host, { visibility: 'workspace' }),
    () => movePageSpace(owner, host, { visibility: 'private' }),
    () => updatePage(owner, host, { parentId: jotburyId(dir, other.id) }),
  ];
  for (const [i, move] of moves.entries()) {
    await move();
    await updatePage(owner, jotburyId(dir, page.id), { parentId: i % 2 === 0 ? jotburyId(dir, other.id) : null });
    const at = await Promise.all([host, jotburyId(dir, db.rows[0].id), jotburyId(dir, page.id)].map(placeOf));
    const day = new Date(Date.parse(TUESDAY) + i * 1000).toISOString();
    says(db, `move ${i}`, day);
    Object.assign(page, { title: `Moved ${i}`, edited: day });
    write(dir, { dbs: [db], pages: [page, other] });
    const report = await load(dir);
    assert.deepEqual([report.refresh!.conflictJotburyIds, report.rows.updated, report.pages.updated, report.failures], [[], 4, 1, []], `move ${i}`);
    assert.deepEqual([await cells(dir, db, db.rows[3]), (await getPage(owner, jotburyId(dir, page.id))).title], [{ Note: `move ${i} 3` }, `Moved ${i}`]);
    assert.deepEqual(await Promise.all([host, jotburyId(dir, db.rows[0].id), jotburyId(dir, page.id)].map(placeOf)), at, 'nothing is put anywhere else');
  }
});

test('what somebody has changed after a move is theirs: a cell, a title, a lock, and all of it under an old id map', async () => {
  const dir = bundleDir();
  const db = table(3);
  const page: Page = { id: id(), title: 'To be locked' };
  write(dir, { dbs: [db], pages: [page] });
  await load(dir);
  await movePageSpace(owner, (await getDatabase(owner, jotburyId(dir, db.id))).pageId, { visibility: 'private' });
  const note = (await columnsOf(dir, db)).find((p) => p.name === 'Note')!.id;
  await updateRow(owner, jotburyId(dir, db.rows[0].id), { values: { [note]: 'mine' } });
  await updateRow(owner, jotburyId(dir, db.rows[1].id), { title: 'my row' });
  await updatePage(owner, jotburyId(dir, page.id), { locked: true });
  says(db, 'tuesday', TUESDAY);
  Object.assign(page, { title: 'New in Notion', edited: TUESDAY });
  write(dir, { dbs: [db], pages: [page] });
  const report = await load(dir);
  assert.deepEqual([...report.refresh!.conflictJotburyIds].sort(), [db.rows[0].id, db.rows[1].id, page.id].map((n) => jotburyId(dir, n)).sort());
  assert.deepEqual(await Promise.all(db.rows.map((r) => cells(dir, db, r))), [{ Note: 'mine' }, { Note: 'note 1' }, { Note: 'tuesday 2' }]);

  // An id map from before says only when: then a move counts, as it did.
  const map = mapOf(dir);
  assert.match(map.entries[db.rows[2].id].jotburyWords!, /^[0-9a-f]{64}:([0-9a-f]{32})?$/, 'two hashes, no text');
  for (const entry of Object.values(map.entries)) delete entry.jotburyWords;
  fs.writeFileSync(path.join(dir, 'idmap.json'), JSON.stringify(map));
  await movePageSpace(owner, (await getDatabase(owner, jotburyId(dir, db.id))).pageId, { visibility: 'workspace' });
  says(db, 'wednesday', WEDNESDAY);
  write(dir, { dbs: [db], pages: [page] });
  assert.equal((await load(dir)).refresh!.databases[db.id].conflict, 3);
});

// ---- rows that were made in Jotbury -----------------------------------------------------------------------------------------

test('a refresh adds no row to a table that has rows made in Jotbury: it names them, and is not complete', async () => {
  const dir = bundleDir();
  const db = table(2);
  write(dir, { dbs: [db] });
  assert.deepEqual((await load(dir)).databases[0], { notionId: db.id, jotburyId: jotburyId(dir, db.id), notionRows: 2, jotburyRows: 2, match: true });
  // The job makes one record in both. In Notion there is another new one besides, and an old one has changed.
  await createRow(owner, jotburyId(dir, db.id), { title: 'Record 3' });
  says(db, 'tuesday', TUESDAY);
  db.rows.push(...table(2).rows);
  write(dir, { dbs: [db] });
  const held = db.rows.slice(2).map((r) => r.id);
  for (let i = 0; i < 2; i++) {
    const report = await both(dir);
    assert.deepEqual([report.rows.created, report.warningsByKind, hasImportFailures(report), isIncomplete(report)], [0, { row_held_back: 2 }, false, true]);
    assert.deepEqual(report.refresh!.heldBackRows, [{ databaseId: db.id, madeInJotbury: 1, notionIds: held }]);
    assert.deepEqual(report.databases[0], { notionId: db.id, jotburyId: jotburyId(dir, db.id), notionRows: 4, jotburyRows: 3, madeInJotbury: 1, heldBack: 2, match: false });
  }
  assert.deepEqual(await cells(dir, db, db.rows[0]), { Note: 'tuesday 0' }, 'what is there already is refreshed');
  const { code, out } = await command(dir);
  assert.equal(code, 3);
  assert.match(out, /^not complete: import .* rows=3\/4 .* warnings=2 \(row_held_back=2\) failures=0 .*notion=4,jotbury=3,made_in_jotbury=1,held_back=2,match=false/);
  assert.ok(out.includes(`rows held back (database ${db.id}): made_in_jotbury=1 held_back=2 (notion ids): ${held.join(' ')}`), out);

  // The owner has looked, and wants them.
  const added = await command(dir, '--add-held-back-rows');
  assert.equal(added.code, 0);
  assert.match(added.out, /^ok: import .* rows=5\/4 \(created=2,.* warnings=0 .*notion=4,jotbury=5,made_in_jotbury=1,match=false/);
  assert.equal((await load(dir)).rows.created, 0);
});

test('a row in the trash of Jotbury holds nothing back, and is not counted as being in the table', async () => {
  const dir = bundleDir();
  const db = table(2);
  write(dir, { dbs: [db] });
  await load(dir);
  const mine = await createRow(owner, jotburyId(dir, db.id), { title: 'Mine' });
  await deletePage(owner, mine.id);
  await deletePage(owner, jotburyId(dir, db.rows[0].id));
  db.rows.push(...table(1).rows);
  write(dir, { dbs: [db] });
  const report = await both(dir);
  assert.deepEqual([report.rows.created, hasImportFailures(report), isIncomplete(report)], [1, false, false]);
  assert.deepEqual(report.databases[0], { notionId: db.id, jotburyId: jotburyId(dir, db.id), notionRows: 3, jotburyRows: 2, deletedInJotbury: 1, match: true });
});

/** Runs an import during which `meanwhile` happens: right before the first question to the database after `when` is true. */
async function loadWhile(dir: string, when: () => boolean, meanwhile: () => Promise<unknown>, more: Partial<ImportOptions> = {}): Promise<MigrationReport> {
  const orig = appUserPrisma.$transaction;
  let done = false;
  appUserPrisma.$transaction = (async (...args: unknown[]) => {
    if (!done && when()) {
      done = true;
      await meanwhile();
    }
    return (orig as (...a: unknown[]) => unknown).apply(appUserPrisma, args);
  }) as unknown as typeof orig;
  try {
    return await load(dir, more);
  } finally {
    appUserPrisma.$transaction = orig;
    assert.ok(done, 'it has happened');
  }
}

test('a row that is made in Jotbury while the refresh runs holds back the ones that come after it', async () => {
  const dir = bundleDir();
  const db = table(1);
  write(dir, { dbs: [db] });
  await load(dir);
  db.rows.push(...table(4).rows);
  write(dir, { dbs: [db] });
  const made = () => createRow(owner, jotburyId(dir, db.id), { title: 'From the job' });
  const report = await loadWhile(dir, () => Boolean(mapOf(dir).entries[db.rows[2].id]), made);
  assert.deepEqual(report.refresh!.heldBackRows, [{ databaseId: db.id, madeInJotbury: 1, notionIds: db.rows.slice(3).map((r) => r.id) }]);
  assert.deepEqual([report.rows.created, report.warningsByKind, report.databases[0].jotburyRows], [2, { row_held_back: 2 }, 4]);
});

test('a row that is made in Jotbury after the refresh has added its last one may be the same: it is said once', async () => {
  const dir = bundleDir();
  const db = table(1);
  write(dir, { dbs: [db] });
  await load(dir);
  db.rows.push(...table(1).rows);
  write(dir, { dbs: [db] });
  const report = await loadWhile(dir, () => Boolean(mapOf(dir).entries[db.rows[1].id]), () => createRow(owner, jotburyId(dir, db.id), { title: 'From the job' }));
  assert.deepEqual([report.rows.created, report.warningsByKind, isIncomplete(report), hasImportFailures(report)], [1, { row_made_in_jotbury_meanwhile: 1 }, true, false]);
  assert.deepEqual(report.databases[0], { notionId: db.id, jotburyId: jotburyId(dir, db.id), notionRows: 2, jotburyRows: 3, madeInJotbury: 1, match: false });
  assert.deepEqual((await both(dir)).warningsByKind, {});
});

// ---- who sees what an import makes -----------------------------------------------------------------------------------------

test('what is new is private to the person who imports, until that person moves it; a refresh moves nothing', async () => {
  const [ann, bea] = [await registerActor(app, 'member'), await registerActor(app, 'admin')];
  await addMember(app, actor, ann, 'editor');
  await addMember(app, actor, bea, 'admin');
  const elsewhere = await app.inject({ method: 'POST', url: '/pages', headers: auth(actor.token), payload: { workspaceId, title: 'For a guest' } });
  const guest = await inviteNewGuest(app, superC, actor, (elsewhere.json() as { id: string }).id, 'editor');
  const others = [ann, bea, guest];

  const dir = bundleDir();
  const word = `zebra${crypto.randomUUID().slice(0, 8)}`;
  const page = (title: string, parent?: string): Page => ({
    id: id(), title: `${title} ${word}`, blocks: [para(`${title} ${word}`)], ...(parent ? { more: { parent: { type: 'page_id', page_id: parent } } } : {}),
  });
  const home = page('Home');
  const db = table(1, { name: `Leads ${word}` });
  Object.assign(db.rows[0], { cells: { Note: text(`note ${word}`) }, blocks: [para(`row ${word}`)] });
  const below = table(1, { name: `Below ${word}`, more: { parent: { type: 'page_id', page_id: home.id } } });
  const pages = [home, page('Under home', home.id), page('Under a row', db.rows[0].id)];
  write(dir, { dbs: [db, below], pages });
  assert.deepEqual((await load(dir)).failures, []);

  const hosts = await Promise.all([db, below].map(async (d) => (await getDatabase(owner, jotburyId(dir, d.id))).pageId));
  const made = [...pages.map((p) => p.id), db.rows[0].id, below.rows[0].id].map((n) => jotburyId(dir, n)).concat(hosts);
  const visible = async () => new Set((await Promise.all(made.map(placeOf))).map((p) => p.visibility));
  const reads = async (who: Actor): Promise<number[]> => {
    const status = async (url: string) => (await app.inject({ method: 'GET', url, headers: auth(who.token) })).statusCode;
    return Promise.all([...made.map((p) => `/pages/${p}`), `/databases/${jotburyId(dir, db.id)}`, `/databases/${jotburyId(dir, db.id)}/rows`].map(status));
  };
  /** A guest is not in the workspace and cannot search it at all. */
  const finds = async (who: Actor) => (who === guest ? assert.rejects(searchWorkspace(who.userId, workspaceId, word, 50)).then(() => 0) : (await searchWorkspace(who.userId, workspaceId, word, 50)).length);

  assert.deepEqual([...(await visible())], ['private']);
  assert.ok((await finds(actor)) > 0);
  for (const who of others) {
    assert.ok((await reads(who)).every((s) => s === 404 || s === 403), `${who.name}: ${await reads(who)}`);
    assert.equal(await finds(who), 0, who.name);
    await assert.rejects(listRows(who.userId, jotburyId(dir, db.id), {}));
  }

  // The person opens the table and the page: everything below goes along.
  for (const pageId of [hosts[0], jotburyId(dir, home.id)]) await movePageSpace(owner, pageId, { visibility: 'workspace' });
  assert.deepEqual([...(await visible())], ['workspace']);
  for (const who of [ann, bea]) assert.ok((await reads(who)).every((s) => s === 200), `${who.name}: ${await reads(who)}`);
  assert.ok((await reads(guest)).every((s) => s === 404 || s === 403));

  // What arrives later: under an open page it is open, at the top it is private. What is there stays where it is.
  const [later, onTop] = [page('Later', home.id), page('On top')];
  db.rows.push(...table(1).rows);
  says(db, 'tuesday', TUESDAY);
  write(dir, { dbs: [db, below], pages: [...pages, later, onTop] });
  assert.deepEqual((await load(dir)).failures, []);
  assert.deepEqual([...(await visible())], ['workspace']);
  const seen = await Promise.all([later.id, db.rows[1].id, onTop.id].map(async (n) => (await placeOf(jotburyId(dir, n))).visibility));
  assert.deepEqual(seen, ['workspace', 'workspace', 'private']);
});

test('with the flag everything new is open to the workspace, as it was', async () => {
  const dir = bundleDir();
  const [db, page] = [table(1), { id: id(), title: 'Open' }];
  write(dir, { dbs: [db], pages: [page] });
  assert.equal((await command(dir, '--open-to-workspace')).code, 0);
  for (const n of [page.id, db.rows[0].id]) assert.equal((await placeOf(jotburyId(dir, n))).visibility, 'workspace');
});

// ---- out of sight --------------------------------------------------------------------------------------------------------

test('a table and a page in a teamspace that the importing person is no member of: said plainly, nothing is made twice, and all of it comes when they are', async () => {
  const gil = await registerActor(app, 'gil');
  await addMember(app, actor, gil, 'admin');
  const { id: teamspaceId } = (await createTeamspace(gil.userId, workspaceId, { name: 'Of Gil' })) as { id: string };
  await upsertTeamspaceMember(gil.userId, teamspaceId, owner, 'editor');

  const dir = bundleDir();
  const leads = table(3, { name: 'Leads' });
  const tasks: Db = {
    id: id(), name: 'Tasks', columns: { Note: column('rich_text'), Lead: column('relation', { relation: { database_id: leads.id, type: 'single_property', single_property: {} } }) },
    rows: rows({ Note: text('call'), Lead: [{ id: leads.rows[0].id }] }),
  };
  const page: Page = { id: id(), title: 'Plan', blocks: [para('monday')] };
  const home: Page = { id: id(), title: 'Home', blocks: [para('monday'), { ...block('child_database', { title: 'Leads' }), id: leads.id }] };
  const all = { dbs: [leads, tasks], pages: [page, home] };
  write(dir, all);
  await load(dir);
  const alone = bundleDir();
  write(alone, { dbs: [table(1)] });
  await load(alone);
  const { pageId: host } = await getDatabase(owner, jotburyId(dir, leads.id));
  const onlyHost = (await superC.query('SELECT page_id FROM databases WHERE id = $1', [Object.values(mapOf(alone).entries).find((e) => e.kind === 'database')!.jotburyId])).rows[0].page_id as string;
  for (const pageId of [host, jotburyId(dir, page.id), onlyHost]) await movePageSpace(owner, pageId, { visibility: 'teamspace', teamspaceId });
  await removeTeamspaceMember(gil.userId, teamspaceId, owner);
  await assert.rejects(getPage(owner, host));

  // Everything goes on in Notion: a row is changed, two are new, and so is a page below the one that is out of sight.
  Object.assign(leads.rows[1], { edited: TUESDAY, cells: { Note: text('tuesday') } });
  leads.rows.push(...rows({ Note: text('new') }, { Note: text('new too') }));
  Object.assign(page, { edited: TUESDAY, blocks: [para('tuesday')] });
  Object.assign(home, { edited: TUESDAY, blocks: [para('tuesday'), home.blocks![1]] });
  Object.assign(tasks.rows[0], { edited: TUESDAY, cells: { Note: text('mail'), Lead: [{ id: leads.rows[1].id }] } });
  const [below, further]: Page[] = [{ id: id(), title: 'Below', more: { parent: { type: 'page_id', page_id: page.id } } }, { id: id(), title: 'Further' }];
  further.more = { parent: { type: 'page_id', page_id: below.id } };
  const under: Db = { id: id(), name: 'Under', more: { parent: { type: 'page_id', page_id: page.id } }, rows: rows({}) };
  write(dir, { dbs: [leads, tasks, under], pages: [page, home, below, further] });
  const inWorkspace = async () => (await superC.query('SELECT count(*)::int AS n FROM pages WHERE workspace_id = $1', [workspaceId])).rows[0].n as number;
  const before = await inWorkspace();
  // As stored: whoever does not see the table is not shown the link either.
  const link = async () =>
    (await superC.query('SELECT value FROM database_row_values WHERE page_id = $1 AND property_id = $2', [jotburyId(dir, tasks.rows[0].id), (await columnNamed(dir, tasks, 'Lead')).id])).rows[0].value as string[];
  for (let i = 0; i < 2; i++) {
    const report = await both(dir);
    assert.deepEqual([report.failures, report.warningsByKind], [[], { database_out_of_sight: 2, page_out_of_sight: 3 }]);
    assert.deepEqual([hasImportFailures(report), isIncomplete(report)], [false, true]);
    assert.deepEqual([...report.refresh!.outOfSight].sort((a, b) => a.notionId.localeCompare(b.notionId)), [
      { kind: 'database', notionId: leads.id, jotburyId: jotburyId(dir, leads.id), newRows: 2, changedRows: 1 },
      { kind: 'page', notionId: page.id, jotburyId: jotburyId(dir, page.id) },
      { kind: 'page', notionId: below.id, jotburyId: null },
      { kind: 'page', notionId: further.id, jotburyId: null },
      { kind: 'database', notionId: under.id, jotburyId: null, newRows: 1, changedRows: 0 },
    ].sort((a, b) => a.notionId.localeCompare(b.notionId)));
    assert.equal(await inWorkspace(), before, 'nothing is made');
    // What can be seen gets what is new; the link into the table stays as it was.
    assert.deepEqual([(await cells(dir, tasks, tasks.rows[0])).Note, await link()], ['mail', [jotburyId(dir, leads.rows[0].id)]]);
    const doc = JSON.stringify((await superC.query("SELECT content FROM blocks WHERE page_id = $1 AND type = 'doc' AND deleted_at IS NULL", [jotburyId(dir, home.id)])).rows[0].content);
    assert.ok(doc.includes('tuesday') && doc.includes(jotburyId(dir, leads.id)), doc);
  }
  const { code, out } = await command(dir);
  assert.equal(code, 3, out);
  assert.ok(out.includes(`cannot open database ${leads.id} (jotbury id ${jotburyId(dir, leads.id)}): new_rows=2 changed_rows=1 not copied`), out);
  assert.ok(out.includes(`cannot open page ${page.id} (jotbury id ${jotburyId(dir, page.id)}): not copied`), out);
  assert.ok(out.includes(`page ${below.id} is not made: the page it belongs under cannot be opened`), out);
  assert.match(out, /has to be a member of the teamspace/);
  // A bundle of which nothing can be seen is still this workspace's.
  const nothing = await command(alone);
  assert.equal(nothing.code, 3, nothing.out);
  assert.match(nothing.out, /database_out_of_sight=1/);

  await upsertTeamspaceMember(gil.userId, teamspaceId, owner, 'editor');
  const report = await both(dir);
  assert.deepEqual([report.failures, report.warningsByKind, report.refresh!.outOfSight], [[], {}, []]);
  assert.deepEqual([(await cells(dir, leads, leads.rows[1])).Note, (await cells(dir, leads, leads.rows[4])).Note, await link()], ['tuesday', 'new too', [jotburyId(dir, leads.rows[1].id)]]);
  assert.equal((await placeOf(jotburyId(dir, further.id))).parent_id, jotburyId(dir, below.id));
  assert.equal((await placeOf(jotburyId(dir, below.id))).parent_id, jotburyId(dir, page.id));
  assert.equal(await inWorkspace(), before + 2 + 2 + 2);
});

// ---- columns -----------------------------------------------------------------------------------------------------------------

type Column = Awaited<ReturnType<typeof columnsOf>>[number];
const columnNamed = async (dir: string, db: Db, name: string): Promise<Column> => (await columnsOf(dir, db)).find((p) => p.name === name)!;
/** What stands in the cells, an option by its name. */
const reads = async (dir: string, db: Db, row: Row): Promise<Record<string, unknown>> => {
  const names = new Map((await columnsOf(dir, db)).flatMap((p) => ((p.config as { options?: Array<{ id: string; name: string }> }).options ?? []).map((o) => [o.id, o.name])));
  const named = (v: unknown): unknown => (Array.isArray(v) ? v.map(named) : (names.get(v as string) ?? v));
  return Object.fromEntries(Object.entries(await cells(dir, db, row)).map(([name, v]) => [name, named(v)]));
};
const left = async (dir: string, db: Db, ...columns: Array<[name: string, inNotion: string, inJotbury: string]>) =>
  Promise.all(columns.map(async ([name, inNotion, inJotbury]) => ({ databaseId: db.id, jotburyId: (await columnNamed(dir, db, name)).id, inNotion, inJotbury })));
const byColumn = (list: Array<{ jotburyId: string }>) => [...list].sort((a, b) => a.jotburyId.localeCompare(b.jotburyId));
const options = (...names: string[]) => ({ options: names.map((name) => ({ id: `o-${name}`, name })) });
const person = (who: Actor) => ({ object: 'user', id: `n-${who.userId}`, name: who.name, person: { email: who.email } });
/** The same rows, changed in Notion once more. */
let day = 0;
const change = (db: Db, ...cellsOfRows: Json[]): void => {
  day++;
  for (const [i, c] of cellsOfRows.entries()) Object.assign(db.rows[i], { edited: new Date(Date.parse(TUESDAY) + day * 60_000).toISOString(), cells: c });
};
const rows = (...cellsOfRows: Json[]): Row[] => cellsOfRows.map((c) => ({ id: id(), cells: c }));

test('people who were copied as names stay names when the team has joined, and nothing fails', async () => {
  const [cat, dan] = [await registerActor(app, 'cat'), await registerActor(app, 'dan')];
  const dir = bundleDir();
  const db: Db = { id: id(), name: 'Owners', columns: { Owner: column('people') }, rows: rows({ Owner: [person(cat)] }, { Owner: [] }) };
  write(dir, { dbs: [db] });
  assert.deepEqual((await load(dir)).warningsByKind, { people_fallback_text: 1 });
  for (const who of [cat, dan]) await addMember(app, actor, who, 'editor');
  change(db, { Owner: [person(dan), person(cat)] }, { Owner: [person(cat)] });
  write(dir, { dbs: [db] });
  const report = await both(dir);
  assert.deepEqual([report.failures, report.warningsByKind, isIncomplete(report)], [[], { people_fallback_text: 1 }, false]);
  assert.deepEqual([await reads(dir, db, db.rows[0]), await reads(dir, db, db.rows[1])], [{ Owner: `${dan.name}, ${cat.name}` }, { Owner: cat.name }]);
});

test('somebody without an account in a column of people: the cell stays, the rest of the row is written, until the account is there', async () => {
  const [eve, fay] = [await registerActor(app, 'eve'), await registerActor(app, 'fay')];
  await addMember(app, actor, eve, 'editor');
  const dir = bundleDir();
  const db: Db = { id: id(), name: 'Owners', columns: { Owner: column('people'), Note: column('rich_text') }, rows: rows({ Owner: [person(eve)], Note: text('one') }) };
  write(dir, { dbs: [db] });
  assert.deepEqual((await load(dir)).warningsByKind, {});
  change(db, { Owner: [person(fay)], Note: text('two') });
  db.rows.push(...rows({ Owner: [person(eve), person(fay)], Note: text('new') }));
  write(dir, { dbs: [db] });
  for (let i = 0; i < 2; i++) {
    const report = await both(dir);
    assert.deepEqual([report.failures, report.warningsByKind, isIncomplete(report)], [[], { person_without_account: 2 }, true]);
    assert.deepEqual(report.refresh!.columnsLeft, await left(dir, db, ['Owner', 'people', 'person']));
    assert.deepEqual(await reads(dir, db, db.rows[0]), { Owner: [eve.userId], Note: 'two' });
    assert.deepEqual(await reads(dir, db, db.rows[1]), { Owner: [eve.userId], Note: 'new' });
  }
  await addMember(app, actor, fay, 'editor');
  assert.deepEqual((await both(dir)).warningsByKind, {});
  assert.deepEqual([await reads(dir, db, db.rows[0]), await reads(dir, db, db.rows[1])], [{ Owner: [fay.userId], Note: 'two' }, { Owner: [eve.userId, fay.userId], Note: 'new' }]);
});

test('a column that has another type in Notion now: words go on as words, what does not fit is left alone and named', async () => {
  const dir = bundleDir();
  const things = id();
  const link = (to: string) => column('relation', { relation: { database_id: to, type: 'single_property', single_property: {} } });
  const other = table(1, { name: 'Other' });
  const before: Record<string, Json> = {
    Level: column('rich_text'), Count: column('rich_text'), Tags: column('rich_text'), Step: column('rich_text'), Site: column('rich_text'),
    State: column('select', { select: options('Open') }), Many: column('multi_select', { multi_select: options('a', 'b') }),
    When: column('rich_text'), Note: column('select', { select: options('n') }), Link: link(things), Other: column('rich_text'), Total: column('number'), Made: column('number'), Plan: column('rich_text'),
  };
  const db: Db = {
    id: things, name: 'Types', columns: before,
    rows: rows({
      Level: text('High'), Count: text('5'), Tags: text('x'), Step: text('s'), Site: text('w'), State: { id: 'o-Open', name: 'Open' }, Many: [{ name: 'a' }],
      When: text('soon'), Note: { id: 'o-n', name: 'n' }, Link: [], Other: text('o'), Total: 1, Made: 2, Plan: text('p'),
    }, { Level: text('Low') }),
  };
  write(dir, { dbs: [db, other] });
  assert.deepEqual((await load(dir)).failures, []);
  const old = await reads(dir, db, db.rows[0]);
  db.columns = {
    Level: column('select', { select: options('High', 'Low') }), Count: column('number'), Tags: column('multi_select', { multi_select: options('x', 'y') }), Step: column('status', { status: options('s', 't') }), Site: column('url'),
    State: column('status', { status: { ...options('Open', 'Done'), groups: [{ id: 'g', name: 'Complete', option_ids: ['o-Done'] }] } }), Many: column('select', { select: options('a', 'b') }),
    When: column('date'), Note: column('rich_text'), Link: link(other.id), Other: link(other.id), Total: column('rollup', { rollup: { relation_property_id: 'c_Link', function: 'count' } }),
    Made: column('formula', { formula: { expression: '1 + 1' } }), Plan: column('created_time'),
  };
  change(db, {
    Level: { name: 'Low' }, Count: 7, Tags: [{ name: 'x' }, { name: 'y' }], Step: { name: 't' }, Site: 'https://example.com/a',
    State: { name: 'Done' }, Many: { name: 'b' }, When: { start: '2026-12-05' }, Note: text('now a text'), Link: [{ id: other.rows[0].id }], Other: [{ id: other.rows[0].id }], Made: { type: 'number', number: 2 }, Plan: MONDAY,
  }, { Level: null, Count: null, Tags: [], Step: null, State: null, Many: null });
  write(dir, { dbs: [db, other] });
  const misfits = await left(dir, db,
    ['When', 'date', 'text'], ['Note', 'rich_text', 'select'], ['Link', 'relation', 'relation'], ['Other', 'relation', 'text'], ['Total', 'rollup', 'number'], ['Made', 'formula', 'number'], ['Plan', 'created_time', 'text']);
  for (let i = 0; i < 2; i++) {
    const report = await both(dir);
    assert.deepEqual([report.failures, report.warningsByKind, isIncomplete(report), hasImportFailures(report)], [[], { column_type_differs: 7 }, true, false]);
    assert.deepEqual(byColumn(report.refresh!.columnsLeft), byColumn(misfits));
    assert.deepEqual(await reads(dir, db, db.rows[0]), {
      ...old, Level: 'Low', Count: '7', Tags: 'x, y', Step: 't', Site: 'https://example.com/a', State: 'Done', Many: ['b'],
    });
    const empty = await reads(dir, db, db.rows[1]);
    assert.deepEqual([empty.Level, empty.Count, empty.Tags, empty.State, empty.Many], [null, null, null, null, []]);
  }
  const { code, out } = await command(dir);
  assert.equal(code, 3);
  assert.ok(out.includes(`column left alone (database ${db.id}): date in Notion, text in Jotbury (jotbury id): ${(await columnNamed(dir, db, 'When')).id}`), out);

  // Put back in Notion. The row itself did not change again, and still gets what it could not get before.
  db.columns = { ...before, State: db.columns.State, Many: before.Many };
  Object.assign(db.rows[0], { cells: { When: text('later'), Note: { id: 'o-n', name: 'n' }, Level: text('Mid') } });
  write(dir, { dbs: [db, other] });
  assert.deepEqual((await both(dir)).warningsByKind, {});
  const back = await reads(dir, db, db.rows[0]);
  assert.deepEqual([back.When, back.Note, back.Level], ['later', 'n', 'Mid']);
});

test('an option that got another name in Notion while the export ran is still the same option', async () => {
  const dir = bundleDir();
  const now = { options: [{ id: 'o1', name: 'Opened' }, { id: 'o2', name: 'Open' }] }; // the old name belongs to another one now
  const then = { id: 'o1', name: 'Open' };
  const db: Db = {
    id: id(), name: 'Options', columns: { One: column('select', { select: now }), Two: column('status', { status: { ...now, groups: [] } }), More: column('multi_select', { multi_select: now }) },
    rows: rows({ One: then, Two: then, More: [then, { id: 'o2', name: 'Open' }] }),
  };
  write(dir, { dbs: [db] });
  assert.deepEqual((await both(dir)).failures, []);
  assert.deepEqual(await reads(dir, db, db.rows[0]), { One: 'Opened', Two: 'Opened', More: ['Opened', 'Open'] });
});

/** What a run says about cells, without the ids that Jotbury gave, which a dry run does not know. */
const cellsNoted = (report: MigrationReport) => report.refresh!.cells.map(({ jotburyId: _, ...c }) => c);

test('an option that its table no longer has: the row arrives with all of it, the option is made in Jotbury, and the run names it', async () => {
  const dir = bundleDir();
  // Deleted in Notion while the export ran: neither its id nor its name is in the table any more.
  const gone = (name: string) => ({ id: `gone-${name}`, name, color: 'red' });
  const db: Db = {
    id: id(), name: 'Gone', columns: { One: column('select', { select: options('a') }), Two: column('status', { status: { ...options('a'), groups: [] } }), More: column('multi_select', { multi_select: options('a') }), Note: column('rich_text') },
    rows: rows(
      { One: gone('x'), Two: gone('y'), More: [{ id: 'o-a', name: 'a' }, gone('z')], Note: text('one') },
      { One: gone('x'), Two: { id: 'o-a', name: 'a' }, More: [], Note: text('two') },
      { One: { id: 'o-a', name: 'a' }, Two: null, More: [gone('')], Note: text('three') },
    ),
  };
  const said = async (...flags: string[]) => (await command(dir, ...flags)).out.split('\n').filter((l) => l.startsWith('options that'));
  const here = [{ One: 'x', Two: 'y', More: ['a', 'z'], Note: 'one' }, { One: 'x', Two: 'a', More: [], Note: 'two' }, { One: 'a', Two: null, More: [], Note: 'three' }];
  const all = async () => Promise.all(db.rows.map((row) => reads(dir, db, row)));
  const noted = (name: string, which: number[], what = 'option_not_in_table') => ({ what, databaseId: db.id, columnId: `c_${name}`, notionIds: which.map((i) => db.rows[i].id) });
  write(dir, { dbs: [db] });
  // A dry run has no column of Jotbury to name, and does not print what it is called.
  assert.equal((await said('--dry-run'))[0], `options that the table does not have in Notion, made in Jotbury, column c_One of database ${db.id}: rows=2 (notion ids): ${db.rows[0].id} ${db.rows[1].id}`);
  for (let i = 0; i < 2; i++) {
    const report = await both(dir); // the second time the columns are there, and nothing is made again
    assert.deepEqual([report.failures, report.warningsByKind, isIncomplete(report)], [[], { option_not_in_table: 4, cell_not_taken: 1 }, true]);
    assert.deepEqual(cellsNoted(report), [noted('One', [0, 1]), noted('Two', [0]), noted('More', [0]), noted('More', [2], 'cell_not_taken')]);
    assert.deepEqual(await all(), here);
    const names = (await columnsOf(dir, db)).flatMap((p) => (p.config as { options?: Array<{ name: string }> }).options?.map((o) => o.name) ?? []);
    assert.deepEqual(names, ['a', 'x', 'a', 'y', 'a', 'z']);
  }
  assert.equal((await command(dir)).code, 3);
  const [{ id: one }] = (await columnsOf(dir, db)).filter((p) => p.name === 'One');
  assert.equal((await said())[0], `options that the table does not have in Notion, made in Jotbury, column c_One of database ${db.id} (jotbury id ${one}): rows=2 (notion ids): ${db.rows[0].id} ${db.rows[1].id}`);
  // A table that is there already meets one for the first time.
  change(db, { One: gone('w'), Two: gone('y'), More: [], Note: text('new') });
  write(dir, { dbs: [db] });
  await both(dir);
  assert.deepEqual(await reads(dir, db, db.rows[0]), { One: 'w', Two: 'y', More: [], Note: 'new' });
  // The next export has the cells as they are in Notion now.
  change(db, { One: null, Two: null, More: [], Note: text('new') }, { One: null, Two: null, More: [], Note: text('two') }, { One: null, Two: null, More: [], Note: text('three') });
  write(dir, { dbs: [db] });
  assert.deepEqual((await both(dir)).warningsByKind, {});
  assert.deepEqual((await all())[0], { One: null, Two: null, More: [], Note: 'new' });
});

test('one cell that Jotbury does not take is never the reason that a row does not arrive', async () => {
  const eve = await registerActor(app, 'cells');
  await addMember(app, actor, eve, 'editor');
  const dir = bundleDir();
  const [many, long] = [Array.from({ length: 101 }, (_, i) => `t${i}`), 'long '.repeat(2_100)];
  // Notion takes any words in these cells, and more of them than Jotbury.
  const bad: Json = {
    Phone: 'ask at the front desk', Site: 'javascript:alert(1)', Mail: 'one@example.com\ntwo@example.com', Words: text(long),
    Tags: many.map((name) => ({ id: `o-${name}`, name })), Day: { start: '2026-02-30' }, People: Array.from({ length: 51 }, () => person(eve)),
  };
  const good: Json = { Phone: '+1 416 555 0100', Site: 'https://example.com', Mail: 'a@example.com', Words: text('few'), Tags: [], Day: { start: '2026-02-03' }, People: [], Note: text('good') };
  const db: Db = {
    id: id(), name: 'Cells', columns: {
      Phone: column('phone_number'), Site: column('url'), Mail: column('email'), Words: column('rich_text'), Tags: column('multi_select', { multi_select: options(...many) }), Day: column('date'), People: column('people'), Note: column('rich_text'),
    },
    rows: rows({ ...bad, Note: text('new') }, good, { ...good, Phone: ' ', Site: ' ', Mail: '' }),
  };
  write(dir, { dbs: [db] });
  const cut = { Words: long.slice(0, 10_000), Tags: many.slice(0, 100), People: [eve.userId] };
  const noted = (...rowIds: string[]) => ['Phone', 'Site', 'Mail', 'Words', 'Tags', 'People'].map((name) => ({ what: 'cell_not_taken', databaseId: db.id, columnId: `c_${name}`, notionIds: rowIds }));
  const report = await both(dir);
  assert.deepEqual([report.failures, report.warningsByKind, isIncomplete(report)], [[], { cell_not_taken: 6, invalid_date_dropped: 1 }, true]);
  assert.deepEqual(cellsNoted(report), noted(db.rows[0].id));
  assert.deepEqual(await reads(dir, db, db.rows[0]), { Phone: null, Site: null, Mail: null, ...cut, Day: null, Note: 'new' });
  assert.deepEqual((await reads(dir, db, db.rows[2])).Mail, null);
  // In a row that is there already such a cell stays as it was, and the rest of the row is new.
  change(db, { ...bad, Note: text('new') }, { ...bad, Note: text('changed') });
  write(dir, { dbs: [db] });
  assert.deepEqual(cellsNoted(await both(dir)), noted(db.rows[0].id, db.rows[1].id));
  assert.deepEqual(await reads(dir, db, db.rows[1]), { Phone: good.Phone, Site: good.Site, Mail: good.Mail, ...cut, Day: null, Note: 'changed' });
  const { out } = await command(dir);
  assert.match(out, /^cells that Jotbury does not take whole, column c_Phone of database [0-9a-f-]{36} \(jotbury id [0-9a-f-]{36}\): rows=2 \(notion ids\): [0-9a-f-]{36} [0-9a-f-]{36}$/m);
  assert.ok(!out.includes('front desk') && !out.includes('example.com'));
});

test('a column that rows have and their table does not list is named; the one that Notion itself gives empty is counted as a calculated column', async () => {
  const dir = bundleDir();
  const db: Db = table(3, { name: 'More in the rows' });
  write(dir, { dbs: [db] });
  const more: Json[] = [
    { 'Made for Anna': { id: 'n%3A1', type: 'rich_text', rich_text: [run('Words')] }, Email: { id: 'people%3Aemail', type: 'rollup', rollup: { type: 'array', array: [], function: 'show_original' } } },
    { 'Made for Anna': { id: 'n%3A1', type: 'rich_text', rich_text: [] }, Email: { id: 'people%3Aemail', type: 'rollup', rollup: { type: 'array', array: [], function: 'show_original' } } },
  ];
  more.forEach((columns, i) => {
    const file = path.join(dir, 'rows', `${db.rows[i].id}.json`);
    const bundle = JSON.parse(fs.readFileSync(file, 'utf8')) as { page: { properties: Json } };
    Object.assign(bundle.page.properties, columns);
    fs.writeFileSync(file, JSON.stringify(bundle));
  });
  for (let i = 0; i < 2; i++) {
    const report = await both(dir); // also when no row has changed
    assert.deepEqual([report.failures, report.warningsByKind, isIncomplete(report)], [[], { column_not_in_table: 2, rollup_unsupported: 1 }, true]);
    const line = `columns that rows have and their table does not list, not copied, column n%3A1 of database ${db.id}: rows=2 (notion ids): ${db.rows[0].id} ${db.rows[1].id}`;
    assert.deepEqual(formatRefreshSummary(report).filter((l) => l.startsWith('columns that')), [line]);
  }
  assert.ok(!(await command(dir)).out.includes('Anna'));
});

test('a column of links that is refused does not take the links of the other columns with it', async () => {
  const dir = bundleDir();
  const link = () => column('relation', { relation: { database_id: things.id, type: 'single_property', single_property: {} } });
  const things: Db = table(2, { name: 'Things' });
  const db: Db = { id: id(), name: 'Links', columns: {}, rows: rows({}) };
  db.columns = { First: link(), Second: link() };
  write(dir, { dbs: [things, db] });
  await load(dir);
  // Somebody allows one link only in Jotbury, and calls the column something else.
  const first = await columnNamed(dir, db, 'First');
  await updateProperty(owner, jotburyId(dir, db.id), first.id, { name: 'Her only one', config: { ...(first.config as Json), limit: 'one' } });
  const [a, b] = things.rows.map((r) => ({ id: r.id }));
  change(db, { First: [a, b], Second: [a, ...Array.from({ length: 500 }, () => b)] });
  write(dir, { dbs: [things, db] });
  const report = await load(dir);
  assert.deepEqual(report.failures.map((f) => [f.id, f.kind]), [[db.rows[0].id, 'relation']]);
  assert.match(report.failures[0].reason!, /^\w+: \[…\]: relation property allows at most one linked row \(databases\/service\.ts:\d+\)$/);
  const values = await cells(dir, db, db.rows[0]);
  assert.deepEqual([values['Her only one'], values.Second], [[], [jotburyId(dir, a.id), jotburyId(dir, b.id)]]);
  assert.deepEqual(cellsNoted(report), [{ what: 'cell_not_taken', databaseId: db.id, columnId: 'c_Second', notionIds: [db.rows[0].id] }]);
});

test('a formula kept as text that is longer than a cell of Jotbury is cut and named', async () => {
  const dir = bundleDir();
  const db: Db = { id: id(), name: 'Sums', columns: { Styled: column('formula', { formula: { expression: 'style("x", "bold")' } }) }, rows: rows({ Styled: { type: 'string', string: 'w'.repeat(10_001) } }) };
  write(dir, { dbs: [db] });
  const report = await load(dir);
  assert.deepEqual([report.failures, report.warningsByKind], [[], { formula_fallback: 1, cell_not_taken: 1 }]);
  assert.ok(isIncomplete({ ...report, warningsByKind: { cell_not_taken: 1 } }));
  assert.equal(((await reads(dir, db, db.rows[0])).Styled as string).length, 10_000);
});

test('what fails is named with the reason, in the file and at the end of the run, and nothing of the content is in it', async () => {
  const dir = bundleDir();
  const url = 'https://files.example.com/anna';
  // Every character that means something in a pattern, in quotation marks or at the end of a line.
  const mood = `Mood of Anna - / . ( [ { \\ | ' " \n $ ^ * + ? } ] )`;
  const things = table(2, { name: `Annas things ${mood}` });
  const db: Db = { id: id(), name: `Annas table ${mood}`, columns: { [mood]: { ...column('relation', { relation: { database_id: things.id, type: 'single_property', single_property: {} } }), id: 'xY' } }, rows: rows({}, {}) };
  const page = { id: id(), title: `Page of Anna ${mood}`, blocks: [block('image', { type: 'file', file: { url } })] };
  const bundle = { dbs: [things, db], pages: [page], files: { [url]: { name: `Anna Example ${mood}.png`, mime: 'image/png', bytes: Buffer.from('no picture') } } };
  write(dir, bundle);
  await load(dir);
  const [inJotbury] = (await columnsOf(dir, db)).filter((p) => p.type === 'relation');
  assert.ok(inJotbury.name.includes(`' "`) && inJotbury.name.includes('\n'));
  await updateProperty(owner, jotburyId(dir, db.id), inJotbury.id, { config: { ...(inJotbury.config as Json), limit: 'one' } });
  const both2 = things.rows.map((r) => ({ id: r.id }));
  change(db, { [mood]: both2 }, { [mood]: both2 });
  write(dir, bundle);
  const { code, out } = await command(dir);
  assert.equal(code, 1);
  const lines = out.split('\n').filter((l) => l.startsWith('failed '));
  assert.equal(lines.length, 2, out);
  assert.match(lines[0], new RegExp(`^failed 2 x relation \\S+, \\w+: \\[…\\]: relation property allows at most one linked row \\(databases/service\\.ts:\\d+\\): ${db.rows[0].id} ${db.rows[1].id}$`));
  assert.match(lines[1], /^failed 1 x file \w+, UnsupportedMediaTypeError: .* \(images\/service\.ts:\d+\): [0-9a-f-]{36}\.png$/);
  const report = fs.readFileSync(path.join(dir, 'report.json'), 'utf8');
  assert.ok(report.includes('at most one linked row'));
  for (const word of ['Anna', 'Mood', 'files.example.com']) assert.ok(!out.includes(word) && !report.includes(word), word);
});

test('what a column could not take is in the cell as soon as the column fits, also when nothing else of the row has changed', async () => {
  const dir = bundleDir();
  const db: Db = { id: id(), name: 'Dates', columns: { When: column('rich_text') }, rows: rows({ When: text('soon') }) };
  write(dir, { dbs: [db] });
  await load(dir);
  db.columns = { When: column('date') };
  change(db, { When: { start: '2026-12-05' } });
  write(dir, { dbs: [db] });
  assert.deepEqual((await both(dir)).warningsByKind, { column_type_differs: 1 });
  db.columns = { When: column('rich_text') };
  db.rows[0].cells = { When: text('later') };
  write(dir, { dbs: [db] });
  assert.deepEqual((await both(dir)).warningsByKind, {});
  assert.deepEqual(await reads(dir, db, db.rows[0]), { When: 'later' });
});

test('a file that is put into a column of Notion which was deleted in Jotbury is on the page of the row', async () => {
  const dir = bundleDir();
  const url = 'https://files.example.com/a';
  const cell = { Papers: [{ name: 'a.pdf', type: 'file', file: { url } }] };
  const files = { [url]: { name: 'a.pdf', mime: 'application/pdf', bytes: Buffer.from('%PDF-1.4 made up') } };
  const db: Db = { id: id(), name: 'Papers', columns: { Papers: column('files') }, rows: rows({ Papers: [] }) };
  write(dir, { dbs: [db], files });
  await load(dir);
  await deleteProperty(owner, jotburyId(dir, db.id), (await columnNamed(dir, db, 'Papers')).id);
  change(db, cell);
  write(dir, { dbs: [db], files });
  const report = await both(dir);
  assert.deepEqual([report.failures, report.warningsByKind, isIncomplete(report)], [[], { column_deleted_in_jotbury: 1, file_on_page: 1 }, false]);
  assert.ok(formatRefreshSummary(report).includes(`files of cells that are on the page of the row, column c_Papers of database ${db.id}: rows=1 (notion ids): ${db.rows[0].id}`));
  assert.equal(await columnNamed(dir, db, 'Papers'), undefined);
  const body = JSON.parse((await listBlocks(owner, jotburyId(dir, db.rows[0].id))).find((b) => b.type === 'doc')!.content!) as { content: Array<{ type: string }> };
  assert.deepEqual(body.content.map((n) => n.type), ['heading', 'fileBlock']);
});

test('a dry run knows the columns it would make: a formula over one of them is no loss', async () => {
  const dir = bundleDir();
  const db: Db = {
    id: id(), name: 'Sums', columns: { Count: column('number'), Twice: column('formula', { formula: { expression: 'prop("Count") * 2' } }) },
    rows: rows({ Count: 3, Twice: { type: 'number', number: 6 } }),
  };
  write(dir, { dbs: [db] });
  assert.deepEqual((await both(dir)).warningsByKind, {});
  assert.deepEqual(await reads(dir, db, db.rows[0]), { Count: 3, Twice: 6 });
});

test('a formula that was kept as text goes on as text, one that Jotbury cannot work out any more is left alone', async () => {
  const dir = bundleDir();
  const formula = (expression: string) => column('formula', { formula: { expression } });
  const says = (string: string | null) => ({ type: 'string', string });
  const db: Db = { id: id(), name: 'Formulas', columns: { Styled: formula('style("x", "bold")'), Sum: formula('1 + 1') }, rows: rows({ Styled: says('one'), Sum: { type: 'number', number: 2 } }, { Styled: says('one') }, { Styled: says('one') }, { Styled: says('one') }, { Styled: says('one') }) };
  write(dir, { dbs: [db] });
  assert.deepEqual((await both(dir)).warningsByKind, { formula_fallback: 1 });
  db.columns = { Styled: formula('2 + 2'), Sum: formula('style("y", "bold")') };
  change(db, { Styled: { type: 'number', number: 4 }, Sum: says('y') }, { Styled: says(null) }, { Styled: { type: 'date', date: null } }, { Styled: { type: 'a new kind' } }, {});
  write(dir, { dbs: [db] });
  const report = await both(dir);
  assert.deepEqual([report.failures, report.warningsByKind], [[], { formula_fallback: 1, column_type_differs: 1 }]);
  assert.deepEqual(report.refresh!.columnsLeft, await left(dir, db, ['Sum', 'formula', 'formula']));
  assert.deepEqual(await reads(dir, db, db.rows[0]), { Styled: '4', Sum: 2 });
  // Empty now; the last one is not said to be anything.
  assert.deepEqual(await Promise.all(db.rows.slice(1).map(async (row) => (await reads(dir, db, row)).Styled)), [null, null, null, 'one']);
});

test('a column with another name in Notion gets it in Jotbury, unless the table was changed there or a formula needs the old one', async () => {
  const dir = bundleDir();
  const word = (name: string): Json => column('rich_text', { id: name });
  const sum = (price: string) => column('formula', { id: 'sum', formula: { expression: `prop("${price}") + 1` } });
  const names = async (db: Db) => (await columnsOf(dir, db)).map((p) => p.name).sort();
  const db: Db = { id: id(), name: 'Names', columns: { A: word('a'), B: word('b'), Price: column('number', { id: 'price' }), Sum: sum('Price') }, rows: rows({ A: text('in a'), B: text('in b'), Price: 1 }) };
  write(dir, { dbs: [db] });
  await load(dir);
  // A is called B now, B is called C, and there is a new A. The row has not changed.
  db.columns = { B: word('a'), C: word('b'), A: word('new'), Cost: column('number', { id: 'price' }), Sum: sum('Cost') };
  db.rows[0].cells = { B: text('in a'), C: text('in b'), Cost: 1 };
  write(dir, { dbs: [db] });
  const report = await both(dir);
  assert.deepEqual([report.failures, report.warningsByKind, isIncomplete(report)], [[], { column_name_kept: 1 }, false]);
  assert.deepEqual(await names(db), ['A', 'B', 'C', 'Name', 'Price', 'Sum']);
  assert.deepEqual(await reads(dir, db, db.rows[0]), { A: null, B: 'in a', C: 'in b', Price: 1, Sum: 2 });

  // Somebody changes the table in Jotbury: from now on the names there are theirs. A new column of a taken name gets a number.
  await updateProperty(owner, jotburyId(dir, db.id), (await columnNamed(dir, db, 'C')).id, { name: 'Mine' });
  db.columns = { D: word('a'), C: word('b'), A: word('new'), Cost: column('number', { id: 'price' }), Sum: sum('Cost'), B: word('newer'), Twice: column('formula', { formula: { expression: 'prop("B") + prop("C")' } }) };
  db.rows[0] = { ...db.rows[0], edited: WEDNESDAY, cells: { D: text('in d'), C: text('in c'), B: text('newer') } };
  write(dir, { dbs: [db] });
  const later = await both(dir);
  assert.deepEqual([later.failures, later.warningsByKind], [[], {}]);
  assert.deepEqual(await names(db), ['A', 'B', 'B 2', 'Mine', 'Name', 'Price', 'Sum', 'Twice']);
  // A new formula works with the columns that Notion means, whatever they are called in Jotbury.
  assert.deepEqual(await reads(dir, db, db.rows[0]), { A: null, B: 'in d', 'B 2': 'newer', Mine: 'in c', Price: 1, Sum: 2, Twice: 'newerin c' });
});

test('a new column of Notion with the name of one that somebody has made in Jotbury goes into it only when it fits', async () => {
  const dir = bundleDir();
  const db: Db = { id: id(), name: 'Mine', rows: rows({}, {}) };
  write(dir, { dbs: [db] });
  await load(dir);
  for (const [name, type] of [['Level', 'text'], ['When', 'number'], ['Link', 'text'], ['Total', 'number'], ['Sum', 'date'], ['Edited (Notion)', 'text']] as const) {
    await createProperty(owner, jotburyId(dir, db.id), { name, type, config: {} });
  }
  db.columns = {
    Level: column('select', { select: options('High') }), When: column('date'), Link: column('relation', { relation: { database_id: db.id, type: 'single_property', single_property: {} } }),
    Total: column('rollup', { rollup: { relation_property_id: 'c_Link', function: 'count' } }), Sum: column('formula', { formula: { expression: '1 + 1' } }), Edited: column('last_edited_time'),
  };
  change(db, { Level: { name: 'High' }, When: { start: '2026-12-05' }, Link: [{ id: db.rows[1].id }], Edited: TUESDAY });
  write(dir, { dbs: [db] });
  const report = await both(dir);
  assert.deepEqual([report.failures, report.warningsByKind], [[], { column_type_differs: 5 }]);
  assert.deepEqual(byColumn(report.refresh!.columnsLeft), byColumn(await left(dir, db,
    ['When', 'date', 'number'], ['Link', 'relation', 'text'], ['Total', 'rollup', 'number'], ['Sum', 'formula', 'date'], ['Edited (Notion)', 'last_edited_time', 'text'])));
  const { Edited: _, ...rest } = await reads(dir, db, db.rows[0]);
  assert.deepEqual(rest, { Level: 'High', When: null, Link: null, Total: null, Sum: null, 'Edited (Notion)': null });
});

test('a column "show unique values" that an earlier import left out is added by the next one, once, and nothing else changes', async () => {
  const dir = bundleDir();
  const other: Db = { id: id(), name: 'Carousels', columns: { Topic: column('rich_text'), Done: column('checkbox') }, rows: rows({ Topic: text('Cats') }, { Topic: text('Dogs'), Done: true }) };
  // An import from before the function was known left the column out, with the warning for one that Jotbury does not have.
  const shows = (fn: string, of: string, link = 'c_Link') => column('rollup', { rollup: { relation_property_id: link, rollup_property_id: of, function: fn } });
  const db: Db = {
    id: id(), name: 'Scripts', rows: rows({ Note: text('one'), Link: other.rows.map((r) => ({ id: r.id })) }, { Note: text('two') }),
    columns: {
      Note: column('rich_text'), Extra: column('rich_text'), Link: column('relation', { relation: { database_id: other.id, type: 'single_property', single_property: {} } }),
      'Carousel Title': shows('show_original', 'title'), Topics: shows('show_original', 'c_Topic'),
      Ticks: shows('show_unique', 'c_Done'), Gone: shows('show_unique', 'not there'), Unlinked: shows('show_unique', 'title', 'not there'),
    },
  };
  write(dir, { dbs: [other, db] });
  assert.deepEqual((await load(dir)).warningsByKind, { rollup_unsupported: 5 });
  // Meanwhile people work in the table: a column of their own, one removed, and one that has the name of a missing column.
  const table = jotburyId(dir, db.id);
  await createProperty(owner, table, { name: 'Ours', type: 'text', config: {} });
  await createProperty(owner, table, { name: 'Topics', type: 'text', config: {} });
  await deleteProperty(owner, table, (await columnNamed(dir, db, 'Extra')).id);
  const picture = async () => (await superC.query(
    `SELECT p.id, p.title, p.updated_at, p.row_version, (SELECT jsonb_object_agg(v.property_id, v.value) FROM database_row_values v WHERE v.page_id = p.id) AS cells
       FROM pages p WHERE p.workspace_id = $1 AND p.database_id IS NOT NULL ORDER BY p.id`, [workspaceId])).rows;
  const tables = async () => (await superC.query('SELECT id, name FROM databases WHERE workspace_id = $1 ORDER BY id', [workspaceId])).rows;
  const [rowsBefore, tablesBefore, columnsBefore] = [await picture(), await tables(), await columnsOf(dir, db)];

  db.columns!['Carousel Title'] = shows('show_unique', 'title');
  db.columns!.Topics = shows('show_unique', 'c_Topic');
  write(dir, { dbs: [other, db] });
  const report = await both(dir);
  assert.deepEqual([report.failures, report.warningsByKind], [[], { rollup_unsupported: 3, column_type_differs: 1, column_deleted_in_jotbury: 1 }]);
  const after = await columnsOf(dir, db);
  assert.deepEqual(after.slice(0, -1), columnsBefore, 'the columns that were there are as they were');
  assert.deepEqual([after.at(-1)!.name, after.at(-1)!.type, (after.at(-1)!.config as Json).fn], ['Carousel Title', 'rollup', 'show_unique']);
  assert.deepEqual([await picture(), await tables()], [rowsBefore, tablesBefore], 'no row and no table was touched or made');
  assert.deepEqual((await cells(dir, db, db.rows[0]))['Carousel Title'], ['Row 1', 'Row 2']);

  const again = await both(dir);
  assert.deepEqual([again.failures, await columnsOf(dir, db), await picture()], [[], after, rowsBefore], 'a third run adds nothing');
});
