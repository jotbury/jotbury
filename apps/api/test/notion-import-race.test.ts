// What is newer in Jotbury is never overwritten from Notion, also when it is written in the very moment in which the import
// writes. Every test holds that moment open: the edit of a person comes between the look of the import and its write, or right
// after its write and before the import does anything else. Nothing here depends on how fast something is.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type pg from 'pg';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { createProperty, createRow, getDatabase, getRow, updateDatabase, updateProperty, updateRow } from '../src/databases/service.ts';
import { PAGE_COVER_GRADIENTS } from '@jotbury/shared';
import { getPage, updatePage } from '../src/pages/service.ts';
import { createBlock, listBlocks, updateBlock } from '../src/blocks/service.ts';
import { jotburyIdFor } from '../src/migrate/jotbury-doc.ts';
import type { IdMapFile, MigrationReport } from '../src/migrate/types.ts';
import { column, type Db, id, type Json, MONDAY, type Page, para, run, TUESDAY, WEDNESDAY, write } from './helpers/made-up-notion.ts';
import { accountWithPage, openSuper } from './helpers/collab-server.ts';
import { importNotionBundle } from './helpers/whole-bundle.ts';

let tmp: string;
let superC: pg.Client;
let owner: string;
let workspaceId: string;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-race-'));
  process.env.IMAGE_DIR = path.join(tmp, 'images');
  process.env.FILE_DIR = path.join(tmp, 'stored');
  superC = await openSuper();
  const { actor, pageId } = await accountWithPage('race');
  owner = actor.userId;
  workspaceId = (await superC.query('SELECT workspace_id FROM pages WHERE id = $1', [pageId])).rows[0].workspace_id;
});
after(async () => {
  await superC.end();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
  fs.rmSync(tmp, { recursive: true, force: true });
});

// ---- a made-up Notion, that says something else every day ------------------------------------------------------------

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const PDF = Buffer.from('%PDF-1.4 made up');
const DAYS = { monday: MONDAY, tuesday: TUESDAY, wednesday: WEDNESDAY };
type Day = keyof typeof DAYS;

class World {
  readonly dir = fs.mkdtempSync(path.join(tmp, 'bundle-'));
  readonly ids = { page: id(), db: id(), row: id(), people: id(), ann: id(), ben: id(), cat: id() };
  /** A row that the first row links to and that is in the export only once this says so. */
  late?: { id: string; there: boolean };
  at(key: keyof World['ids']): string {
    return jotburyIdFor(workspaceId, this.ids[key]);
  }
  /** What Notion says on a day. The text of a page and of a row says the day; so do title, cell, options and names. */
  export(day: Day): void {
    const edited = DAYS[day];
    const { ids } = this;
    const url = (name: string) => `https://files.example.com/${day}-${name}`;
    const people: Db = { id: ids.people, name: 'People', rows: [ids.ann, ids.ben, ids.cat, ...(this.late?.there ? [this.late.id] : [])].map((r) => ({ id: r })) };
    const works: Db = {
      id: ids.db, name: `Works ${day}`, edited,
      columns: {
        [`Note ${day}`]: { ...column('rich_text'), id: 'note' },
        Pick: { type: 'select', id: 'pick', select: { options: [{ id: 'a', name: `A ${day}`, color: 'red' }, ...(day === 'monday' ? [] : [{ id: 'b', name: 'B', color: 'blue' }])] } },
        Who: { type: 'relation', id: 'who', relation: { database_id: ids.people, type: 'single_property', single_property: {} } },
        Papers: { ...column('files'), id: 'papers' },
        Odd: { type: 'formula', id: 'odd', formula: { expression: 'nobodyKnows(1)' } },
      },
      rows: [{
        id: ids.row, edited, blocks: [para(`text ${day}`)],
        cells: {
          [`Note ${day}`]: [run(`note ${day}`)],
          Who: [{ id: day === 'monday' ? ids.ann : ids.ben }, ...(this.late ? [{ id: this.late.id }] : [])],
          Papers: [{ name: `${day}.pdf`, type: 'file', file: { url: url('p') } }],
          Odd: { type: 'string', string: `odd ${day}` },
        },
      }],
    };
    const page: Page = { id: ids.page, title: `Page ${day}`, edited, blocks: [para(`text ${day}`)], more: { cover: { type: 'file', file: { url: url('c') } }, icon: { type: 'emoji', emoji: day === 'monday' ? '🌧' : '🌞' } } };
    write(this.dir, {
      dbs: [people, works], pages: [page],
      files: { [url('p')]: { name: `${day}.pdf`, mime: 'application/pdf', bytes: Buffer.concat([PDF, Buffer.from(day)]) }, [url('c')]: { name: `${day}.png`, mime: 'image/png', bytes: PNG } },
    });
  }
  /** Changes one file of the export. */
  change(kind: 'databases' | 'rows' | 'pages', notionId: string, how: (bundle: Json) => void): void {
    const file = path.join(this.dir, kind, `${notionId}.json`);
    const bundle = JSON.parse(fs.readFileSync(file, 'utf8')) as Json;
    how(bundle);
    fs.writeFileSync(file, JSON.stringify(bundle));
  }
  async load(day: Day): Promise<MigrationReport> {
    this.export(day);
    const report = await importNotionBundle({ bundleDir: this.dir, workspaceId, asUserId: owner });
    assert.deepEqual(report.failures, []);
    return report;
  }
  column(key: string): string {
    return (JSON.parse(fs.readFileSync(path.join(this.dir, 'idmap.json'), 'utf8')) as IdMapFile).entries[`${this.ids.db}:${key}`].jotburyId;
  }
  async cell(key: string): Promise<unknown> {
    return (await getRow(owner, this.at('row'))).values[this.column(key)];
  }
  async setCell(key: string, value: unknown): Promise<void> {
    await updateRow(owner, this.at('row'), { values: { [this.column(key)]: value } });
  }
  async columnNow(key: string) {
    return (await getDatabase(owner, this.at('db'))).properties.find((p) => p.id === this.column(key))!;
  }
}

const doc = (text: string) => JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
const docOf = async (pageId: string) => (await listBlocks(owner, pageId)).find((b) => b.type === 'doc');

/** Does `edit` right before or right after the transaction in which the import calls this service for the nth time. */
async function atWrite<T>(service: string, when: 'before' | 'after', edit: () => Promise<unknown>, running: () => Promise<T>, nth = 1): Promise<T> {
  const orig = appUserPrisma.$transaction;
  let calls = 0;
  let editing = false;
  appUserPrisma.$transaction = (async (...args: unknown[]) => {
    const go = () => (orig as (...a: unknown[]) => Promise<unknown>).apply(appUserPrisma, args);
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = 50;
    const stack = new Error().stack!;
    Error.stackTraceLimit = limit;
    if (editing || !stack.includes(`at ${service} (`) || !stack.includes('migrate/import.ts') || ++calls !== nth) return go();
    const person = async () => {
      editing = true;
      await edit();
      editing = false;
    };
    if (when === 'before') await person();
    const done = await go();
    if (when === 'after') await person();
    return done;
  }) as unknown as typeof orig;
  try {
    const done = await running();
    assert.ok(calls >= nth, `the import never came to ${service} number ${nth}`);
    return done;
  } finally {
    appUserPrisma.$transaction = orig;
  }
}

// ---- something that is there already ---------------------------------------------------------------------------------

interface Case {
  what: string;
  /** The write of the import that is held, and which one of them. */
  service: string;
  nth?: number;
  on: 'page' | 'row' | 'db';
  edit: (w: World) => Promise<unknown>;
  read: (w: World) => Promise<unknown>;
  mine: (w: World) => unknown;
}
const cases: Case[] = [
  { what: 'the title of a page', service: 'updatePage', on: 'page', edit: (w) => updatePage(owner, w.at('page'), { title: 'mine' }), read: async (w) => (await getPage(owner, w.at('page'))).title, mine: () => 'mine' },
  { what: 'the icon of a page', service: 'updatePage', on: 'page', edit: (w) => updatePage(owner, w.at('page'), { icon: '🎈' }), read: async (w) => (await getPage(owner, w.at('page'))).icon, mine: () => '🎈' },
  { what: 'the wide picture of a page', service: 'updatePage', nth: 2, on: 'page', edit: (w) => updatePage(owner, w.at('page'), { cover: null }), read: async (w) => (await getPage(owner, w.at('page'))).cover, mine: () => null },
  { what: 'the text of a page', service: 'updateBlock', on: 'page', edit: async (w) => updateBlock(owner, (await docOf(w.at('page')))!.id, { content: doc('mine') }), read: async (w) => (await docOf(w.at('page')))!.content!.includes('mine'), mine: () => true },
  { what: 'the title of a row', service: 'updateRow', on: 'row', edit: (w) => updateRow(owner, w.at('row'), { title: 'mine' }), read: async (w) => (await getPage(owner, w.at('row'))).title, mine: () => 'mine' },
  { what: 'a cell', service: 'updateRow', on: 'row', edit: (w) => w.setCell('note', 'mine'), read: (w) => w.cell('note'), mine: () => 'mine' },
  { what: 'a cell that is emptied', service: 'updateRow', on: 'row', edit: (w) => w.setCell('note', null), read: async (w) => (await w.cell('note')) ?? null, mine: () => null },
  { what: 'a link to another row', service: 'updateRow', on: 'row', edit: (w) => w.setCell('who', [w.at('cat')]), read: (w) => w.cell('who'), mine: (w) => [w.at('cat')] },
  { what: 'the name of a table', service: 'updateDatabase', on: 'db', edit: (w) => updateDatabase(owner, w.at('db'), { name: 'mine' }), read: async (w) => (await getDatabase(owner, w.at('db'))).name, mine: () => 'mine' },
  { what: 'the name of a column', service: 'updateProperty', on: 'db', edit: (w) => updateProperty(owner, w.at('db'), w.column('note'), { name: 'mine' }), read: async (w) => (await w.columnNow('note')).name, mine: () => 'mine' },
];

for (const c of cases) {
  for (const when of ['before', 'after'] as const) {
    test(`${c.what}: changed by somebody right ${when} the import writes it, it stays, now and at the next import`, async () => {
      const w = new World();
      await w.load('monday');
      const report = await atWrite(c.service, when, () => c.edit(w), () => w.load('tuesday'), c.nth);
      assert.deepEqual(await c.read(w), c.mine(w), 'tuesday');
      const next = await w.load('wednesday');
      assert.deepEqual(await c.read(w), c.mine(w), 'wednesday');
      assert.ok(next.refresh!.conflictJotburyIds.includes(w.at(c.on)), 'named');
      if (when === 'before') assert.ok(report.refresh!.conflictJotburyIds.includes(w.at(c.on)), 'named at once');
    });
  }
}

/** The writes of the import into the row on Tuesday, in their order. Between any two of them somebody can write. */
test('a row takes several writes: whatever is written between any two of them stays', async () => {
  const seen: string[] = [];
  const counted = new World();
  await counted.load('monday');
  const orig = appUserPrisma.$transaction;
  appUserPrisma.$transaction = ((...args: unknown[]) => {
    const { stack } = new Error();
    if (stack!.includes('at updateRow (')) seen.push('updateRow');
    return (orig as (...a: unknown[]) => Promise<unknown>).apply(appUserPrisma, args);
  }) as unknown as typeof orig;
  try {
    await counted.load('tuesday');
  } finally {
    appUserPrisma.$transaction = orig;
  }
  assert.ok(seen.length >= 3, `links, cells and files, formula: ${seen.length}`);
  for (let nth = 1; nth <= seen.length; nth++) {
    for (const when of ['before', 'after'] as const) {
      const w = new World();
      await w.load('monday');
      const extra = await createProperty(owner, w.at('db'), { name: 'Extra', type: 'text', config: {} });
      const edit = async () => {
        await updateRow(owner, w.at('row'), { title: 'mine', values: { [extra.id]: 'mine', [w.column('odd')]: 'mine', [w.column('papers')]: [] } });
      };
      const look = async () => {
        const { values } = await getRow(owner, w.at('row'));
        return [(await getPage(owner, w.at('row'))).title, values[extra.id], values[w.column('odd')], values[w.column('papers')] ?? []];
      };
      await atWrite('updateRow', when, edit, () => w.load('tuesday'), nth);
      assert.deepEqual(await look(), ['mine', 'mine', 'mine', []], `${when} number ${nth}, tuesday`);
      const next = await w.load('wednesday');
      assert.deepEqual(await look(), ['mine', 'mine', 'mine', []], `${when} number ${nth}, wednesday`);
      assert.ok(next.refresh!.conflictJotburyIds.includes(w.at('row')));
    }
  }
});

test('an option that somebody adds while the import writes the options of the column stays, and those of Notion come beside it', async () => {
  for (const when of ['before', 'after'] as const) {
    const w = new World();
    await w.load('monday');
    const add = async () => {
      const { config } = await w.columnNow('pick');
      const { options } = config as { options: Json[] };
      await updateProperty(owner, w.at('db'), w.column('pick'), { config: { options: [...options, { id: crypto.randomUUID(), name: 'mine', color: 'green' }] } });
    };
    // The first one gives the column of notes its new name.
    await atWrite('updateProperty', when, add, () => w.load('tuesday'), 2);
    const names = async () => ((await w.columnNow('pick')).config as { options: Array<{ name: string }> }).options.map((o) => o.name).sort();
    assert.ok((await names()).includes('mine'), `${when}, tuesday`);
    assert.ok((await names()).includes('B'), `${when}, of Notion`);
    await w.load('wednesday');
    assert.ok((await names()).includes('mine'), `${when}, wednesday`);
  }
});

test('the same for options of a table that was changed in Jotbury before, and of one that Notion gives no new time', async () => {
  for (const known of [false, true]) {
    const w = new World();
    await w.load('monday');
    if (!known) await updateDatabase(owner, w.at('db'), { name: 'mine' });
    const add = async () => {
      const { options } = (await w.columnNow('pick')).config as { options: Json[] };
      await updateProperty(owner, w.at('db'), w.column('pick'), { config: { options: [...options, { id: crypto.randomUUID(), name: 'mine', color: 'green' }] } });
    };
    w.export(known ? 'monday' : 'tuesday');
    w.change('databases', w.ids.db, (bundle) => {
      const { select } = Object.values((bundle.database as { properties: Record<string, Json> }).properties).find((p) => p.id === 'pick')! as { select: { options: Json[] } };
      if (known) select.options.push({ id: 'later', name: 'Later', color: 'blue' });
    });
    const report = await atWrite('updateProperty', 'before', add, () => importNotionBundle({ bundleDir: w.dir, workspaceId, asUserId: owner }));
    assert.deepEqual(report.failures, []);
    const names = ((await w.columnNow('pick')).config as { options: Array<{ name: string }> }).options.map((o) => o.name);
    assert.ok(names.includes('mine'), `known: ${known}`);
    await w.load('wednesday');
    assert.ok(((await w.columnNow('pick')).config as { options: Array<{ name: string }> }).options.some((o) => o.name === 'mine'));
  }
});

test('a formula has another result while Notion gives the row no new time: what somebody writes on the row right then stays, and it is named', async () => {
  const w = new World();
  await w.load('monday');
  w.export('monday');
  w.change('rows', w.ids.row, (bundle) => {
    (bundle.page as { properties: Record<string, Json> }).properties.Odd.formula = { type: 'string', string: 'odd later' };
  });
  const report = await atWrite('updateRow', 'before', () => updateRow(owner, w.at('row'), { title: 'mine' }), () => importNotionBundle({ bundleDir: w.dir, workspaceId, asUserId: owner }));
  const counts = report.refresh!.databases[w.ids.db];
  assert.deepEqual([counts.unchanged, counts.jotbury_newer, counts.conflict], [1, 1, 0]); // the table, the row
  await w.load('tuesday');
  assert.equal((await getPage(owner, w.at('row'))).title, 'mine');
});

test('a link of an unchanged row can be made at last: what somebody writes on the row right then stays, and the row is named', async () => {
  const w = new World();
  w.late = { id: id(), there: false };
  await w.load('monday');
  assert.deepEqual(await w.cell('who'), [w.at('ann')]);
  w.late.there = true;
  const report = await atWrite('updateRow', 'before', () => updateRow(owner, w.at('row'), { title: 'mine' }), () => w.load('monday'));
  assert.equal((await getPage(owner, w.at('row'))).title, 'mine');
  const counts = report.refresh!.databases[w.ids.db];
  assert.deepEqual(counts, { copied: 0, unchanged: 1, jotbury_newer: 0, conflict: 1, unknown_baseline: 0 }); // the table, the row
});

test('a synced block on a page has changed and somebody writes on that page right before the import does: named as changed on both sides', async () => {
  const w = new World();
  const source = id();
  const load = (text: string) => {
    w.export('monday');
    w.change('pages', w.ids.page, (bundle) => void (bundle.blocks as Json[]).push({ object: 'block', id: source, type: 'synced_block', has_children: false, synced_block: { synced_from: { type: 'block_id', block_id: source } } }));
    fs.mkdirSync(path.join(w.dir, 'synced'), { recursive: true });
    fs.writeFileSync(path.join(w.dir, 'synced', `${source}.json`), JSON.stringify([para(text)]));
    return importNotionBundle({ bundleDir: w.dir, workspaceId, asUserId: owner });
  };
  await load('first');
  assert.ok((await docOf(w.at('page')))!.content!.includes('first'));
  const report = await atWrite('updateBlock', 'before', () => updatePage(owner, w.at('page'), { title: 'mine' }), () => load('second'));
  assert.equal((await getPage(owner, w.at('page'))).title, 'mine');
  assert.deepEqual(report.refresh!.conflictJotburyIds, [w.at('page')]);
});

test('a row at the other end of a link, changed right before or after the link is written, stays as somebody wrote it', async () => {
  for (const when of ['before', 'after'] as const) {
    const w = new World();
    await w.load('monday');
    await atWrite('updateRow', when, () => updateRow(owner, w.at('ben'), { title: 'mine' }), () => w.load('tuesday'));
    // Notion changes Ben on Wednesday.
    w.export('wednesday');
    const file = path.join(w.dir, 'rows', `${w.ids.ben}.json`);
    const bundle = JSON.parse(fs.readFileSync(file, 'utf8')) as { page: Json };
    bundle.page.last_edited_time = WEDNESDAY;
    fs.writeFileSync(file, JSON.stringify(bundle));
    const report = await importNotionBundle({ bundleDir: w.dir, workspaceId, asUserId: owner });
    assert.equal((await getPage(owner, w.at('ben'))).title, 'mine', when);
    assert.ok(report.refresh!.conflictJotburyIds.includes(w.at('ben')));
  }
});

// ---- something that the import has just made -------------------------------------------------------------------------

test('what somebody writes on a page, a row or a table right after the import has made it stays, and the rest of Notion comes beside it', async () => {
  const w = new World();
  await atWrite('createPage', 'after', async () => {
    await updatePage(owner, w.at('page'), { title: 'mine' });
  }, () => w.load('monday'));
  assert.equal((await getPage(owner, w.at('page'))).title, 'mine');
  assert.ok((await docOf(w.at('page')))!.content!.includes('text monday'));
  await w.load('tuesday');
  assert.equal((await getPage(owner, w.at('page'))).title, 'mine');

  const r = new World();
  // The first three rows are the people.
  await atWrite('createRow', 'after', () => updateRow(owner, r.at('row'), { title: 'mine', values: {} }), () => r.load('monday'), 4);
  assert.equal((await getPage(owner, r.at('row'))).title, 'mine');
  assert.ok((await docOf(r.at('row')))!.content!.includes('text monday'));
  assert.deepEqual(await r.cell('who'), [r.at('ann')]);
  await r.load('tuesday');
  assert.equal((await getPage(owner, r.at('row'))).title, 'mine');

  const d = new World();
  await atWrite('createDatabase', 'after', () => updateDatabase(owner, d.at('db'), { name: 'mine' }), () => d.load('monday'), 2);
  await d.load('tuesday');
  assert.equal((await getDatabase(owner, d.at('db'))).name, 'mine');
});

test('a wide picture that somebody puts on a page that the import has just made stays', async () => {
  const theirs = PAGE_COVER_GRADIENTS[0];
  const w = new World();
  await atWrite('updatePage', 'before', () => updatePage(owner, w.at('page'), { cover: theirs }), () => w.load('monday'));
  assert.equal((await getPage(owner, w.at('page'))).cover, theirs);
  assert.ok((await docOf(w.at('page')))!.content!.includes('text monday'));
  await w.load('tuesday');
  assert.equal((await getPage(owner, w.at('page'))).cover, theirs);
});

test('a table that somebody changes before the import has named its first column keeps what they wrote', async () => {
  const w = new World();
  w.export('monday');
  w.change('databases', w.ids.db, (bundle) => {
    const { properties } = bundle.database as { properties: Record<string, Json> };
    properties.Work = { ...properties.Name, name: 'Work' };
    delete properties.Name;
  });
  w.change('rows', w.ids.row, (bundle) => {
    const { properties } = bundle.page as { properties: Record<string, Json> };
    properties.Work = properties.Name;
    delete properties.Name;
  });
  const title = async () => (await getDatabase(owner, w.at('db'))).properties.find((p) => p.type === 'title')!;
  await atWrite('updateProperty', 'before', async () => updateProperty(owner, w.at('db'), (await title()).id, { name: 'mine' }), () =>
    importNotionBundle({ bundleDir: w.dir, workspaceId, asUserId: owner }));
  assert.equal((await title()).name, 'mine');

  // Any other error is one: the run ends with it, and the next one goes on from there.
  const broken = new World();
  const named = () => {
    broken.export('monday');
    broken.change('databases', broken.ids.db, (bundle) => {
      const { properties } = bundle.database as { properties: Record<string, Json> };
      properties.Work = { ...properties.Name, name: 'Work' };
      delete properties.Name;
    });
    broken.change('rows', broken.ids.row, (bundle) => {
      const { properties } = bundle.page as { properties: Record<string, Json> };
      properties.Work = properties.Name;
      delete properties.Name;
    });
    return importNotionBundle({ bundleDir: broken.dir, workspaceId, asUserId: owner });
  };
  await assert.rejects(atWrite('updateProperty', 'before', () => Promise.reject(new Error('connection lost')), named), /connection lost/);
  assert.deepEqual((await named()).failures, []);
  assert.equal((await getDatabase(owner, broken.at('db'))).properties.find((p) => p.type === 'title')!.name, 'Work');
});

test('a text that somebody begins on a page that the import has just made stays', async () => {
  const w = new World();
  await atWrite('createBlock', 'before', () => createBlock(owner, w.at('page'), { type: 'doc', content: doc('mine') }), () => w.load('monday'));
  assert.ok((await docOf(w.at('page')))!.content!.includes('mine'));
  await w.load('tuesday');
  assert.ok((await docOf(w.at('page')))!.content!.includes('mine'));
});

test('a row that somebody makes while the import runs is left alone', async () => {
  const w = new World();
  await w.load('monday');
  let made = '';
  await atWrite('updateRow', 'before', async () => void (made = (await createRow(owner, w.at('db'), { title: 'mine' })).id), () => w.load('tuesday'));
  await w.load('wednesday');
  assert.equal((await getPage(owner, made)).title, 'mine');
});
