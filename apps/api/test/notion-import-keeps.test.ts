// What the rehearsal of the real import (2026-12-22) found to get lost on the way from Notion to Jotbury, on made-up data:
// every test here was red before its repair. The bundle is written as the exporter writes it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { deleteProperty, getDatabase, getRow, updateProperty } from '../src/databases/service.ts';
import { deletePage, listPages } from '../src/pages/service.ts';
import { listBlocks, updateBlock } from '../src/blocks/service.ts';
import { deleteView, listViews } from '../src/databases/views.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import { formatCountsSummary, formatRefreshSummary, hasImportFailures, isIncomplete } from '../src/migrate/import.ts';
import type { IdMapFile } from '../src/migrate/types.ts';
import { LINKED_VIEWS_FILE, readLinkedViews } from '../src/migrate/io.ts';
import { block, column, type Db, id, type Json, MONDAY, type Page, para, type Row, run, TUESDAY, write } from './helpers/made-up-notion.ts';
import { importNotionBundle, runCli } from './helpers/whole-bundle.ts';

type Doc = { type: string; text?: string; attrs?: Json; marks?: Array<{ type: string; attrs?: Json }>; content?: Doc[] };

let app: ReturnType<typeof buildApp>;
let tmp: string;
let owner: string;
const ownerEmail = `keeps-${crypto.randomUUID()}@example.com`;
let workspaceId: string;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-keeps-'));
  process.env.IMAGE_DIR = path.join(tmp, 'images');
  process.env.FILE_DIR = path.join(tmp, 'stored');
  app = buildApp();
  await app.ready();
  const reg = await app.inject({ method: 'POST', url: '/auth/register', payload: { email: ownerEmail, password: 'password123', name: 'Keeps' } });
  assert.equal(reg.statusCode, 200);
  const { accessToken, user } = reg.json() as { accessToken: string; user: { id: string } };
  owner = user.id;
  const spaces = await app.inject({ method: 'GET', url: '/workspaces', headers: { authorization: `Bearer ${accessToken}` } });
  workspaceId = (spaces.json() as Array<{ id: string }>)[0].id;
});

after(async () => {
  await app.close();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const linked = (text: string, href: string, more: Json = {}): Json => run(text, { href, ...more });
const bundleDir = () => fs.mkdtempSync(path.join(tmp, 'bundle-'));
const load = async (dir: string, dryRun = false) => {
  const report = await importNotionBundle({ bundleDir: dir, workspaceId, asUserId: owner, dryRun });
  assert.deepEqual(report.failures, []);
  return report;
};
const jotburyId = (dir: string, notionId: string): string =>
  (JSON.parse(fs.readFileSync(path.join(dir, 'idmap.json'), 'utf8')) as IdMapFile).entries[notionId].jotburyId;
const body = async (dir: string, notionId: string): Promise<Doc[]> => {
  const doc = (await listBlocks(owner, jotburyId(dir, notionId))).find((b) => b.type === 'doc');
  return doc ? (JSON.parse(doc.content!) as Doc).content! : [];
};
const columnOf = async (dir: string, db: string, name: string) =>
  (await getDatabase(owner, jotburyId(dir, db))).properties.find((p) => p.name === name);
const cell = async (dir: string, db: string, row: string, name: string) =>
  (await getRow(owner, jotburyId(dir, row))).values[(await columnOf(dir, db, name))!.id];
const words = (nodes: Doc[] | undefined): string => (nodes ?? []).map((n) => n.text ?? (n.type === 'hardBreak' ? '\n' : words(n.content))).join('');

// ---- cells -----------------------------------------------------------------------------------------------------------

test('a link in a text cell keeps its address, once, and only where the text does not say it already', async () => {
  const dir = bundleDir();
  const cases: Array<[Json[], string]> = [
    [[run('See '), linked('the notes', 'https://example.com/a?b=1'), run(' today')], 'See the notes (https://example.com/a?b=1) today'],
    [[linked('the ', 'https://example.com/a'), linked('bold', 'https://example.com/a', { annotations: { bold: true } }), linked(' notes ', 'https://example.com/a'), run('end')], 'the bold notes (https://example.com/a) end'],
    [[linked('one', 'https://example.com/1'), linked('two', 'https://example.com/2')], 'one (https://example.com/1)two (https://example.com/2)'],
    [[linked('https://example.com/a', 'https://example.com/a')], 'https://example.com/a'],
    [[linked('www.example.com', 'http://www.example.com/')], 'www.example.com'],
    [[linked('ann@example.com', 'mailto:ann@example.com')], 'ann@example.com'],
    [[linked('a page', '/0123456789abcdef0123456789abcdef')], 'a page (https://www.notion.so/0123456789abcdef0123456789abcdef)'],
    [[linked(' ', 'https://example.com/a')], '(https://example.com/a)'],
  ];
  const db: Db = { id: id(), name: 'Links', columns: { Note: column('rich_text') }, rows: cases.map(([text]) => ({ id: id(), cells: { Note: text } })) };
  write(dir, { dbs: [db] });
  const report = await load(dir);
  for (const [i, [, expected]] of cases.entries()) assert.equal(await cell(dir, db.id, db.rows[i].id, 'Note'), expected);
  assert.equal(report.warningsByKind.cell_link_dropped, undefined);
});

test('a text cell that is full keeps its text; the addresses it has no room for are counted', async () => {
  const dir = bundleDir();
  const text = 'x'.repeat(9_990);
  const db: Db = { id: id(), name: 'Full', columns: { Note: column('rich_text') }, rows: [{ id: id(), cells: { Note: [linked(text, 'https://example.com/a')] } }] };
  write(dir, { dbs: [db] });
  assert.equal((await load(dir)).warningsByKind.cell_link_dropped, 1);
  assert.equal(await cell(dir, db.id, db.rows[0].id, 'Note'), text);
});

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const PDF = Buffer.from('%PDF-1.4 made up');
const file = (name: string, url: string): Json => ({ name, type: 'file', file: { url } });

test('a column of files stays one: its files stand in it, pictures and links below its name on the page', async () => {
  const dir = bundleDir();
  const url = (n: string) => `https://files.example.com/${n}`;
  const db: Db = {
    id: id(), name: 'Papers', columns: { Papers: column('files'), Proof: column('files') },
    rows: [
      {
        id: id(), blocks: [para('text')],
        cells: {
          Papers: [file('a.pdf', url('a')), file('b.png', url('b')), { name: 'clip', type: 'external', external: { url: 'https://example.com/clip.mp4' } }, file('gone.pdf', url('gone'))],
          Proof: Array.from({ length: 11 }, (_, i) => file(`${i}.pdf`, url(`p${i}`))),
        },
      },
      { id: id(), cells: { Papers: [], Proof: [{ name: 'odd', type: 'external', external: { url: 'ftp://example.com/odd' } }] } },
    ],
  };
  const files = {
    [url('a')]: { name: 'a.pdf', mime: 'application/pdf', bytes: PDF },
    [url('b')]: { name: 'b.png', mime: 'image/png', bytes: PNG },
    ...Object.fromEntries(Array.from({ length: 11 }, (_, i) => [url(`p${i}`), { name: `${i}.pdf`, mime: 'application/pdf', bytes: Buffer.concat([PDF, Buffer.from(`${i}`)]) }])),
  };
  write(dir, { dbs: [db], files });
  const dry = await load(dir, true);
  assert.equal(dry.warningsByKind.row_file_missing, 1);
  const report = await load(dir);
  assert.equal(report.warningsByKind.row_file_missing, 1);
  // Named by column, so that a cell which is empty in Jotbury for this reason is explained.
  const ids = db.rows.map((r) => r.id);
  assert.deepEqual([dry, report].map((r) => r.refresh!.cells.map((c) => [c.what, c.columnId, c.notionIds])), Array(2).fill([['file_on_page', 'c_Papers', ids.slice(0, 1)], ['file_on_page', 'c_Proof', ids]]));
  assert.equal((await columnOf(dir, db.id, 'Papers'))!.type, 'files');
  const names = async (row: string, name: string) => ((await cell(dir, db.id, row, name)) as Array<{ name: string }> | undefined)?.map((f) => f.name) ?? [];
  assert.deepEqual(await names(db.rows[0].id, 'Papers'), ['a.pdf']);
  assert.deepEqual(await names(db.rows[0].id, 'Proof'), Array.from({ length: 10 }, (_, i) => `${i}.pdf`));
  const page = await body(dir, db.rows[0].id);
  assert.deepEqual(page.map((n) => n.type), ['paragraph', 'heading', 'image', 'bookmark', 'heading', 'fileBlock']);
  assert.deepEqual([words([page[1]]), words([page[4]])], ['Papers', 'Proof']);
  assert.deepEqual([page[2].attrs!.alt, page[3].attrs!.url, page[3].attrs!.title, page[5].attrs!.caption], ['b.png', 'https://example.com/clip.mp4', 'clip', '10.pdf']);
  const other = await body(dir, db.rows[1].id);
  assert.deepEqual([other.map((n) => n.type), words([other[1]])], [['heading', 'paragraph'], 'odd (ftp://example.com/odd)']);
  // Once more: nothing new, nothing twice. The row whose file is missing is not done, and is written again.
  const again = await load(dir);
  assert.deepEqual([again.rows.skipped, again.rows.updated], [1, 1]);
  assert.deepEqual(await names(db.rows[0].id, 'Papers'), ['a.pdf']);
  assert.deepEqual((await body(dir, db.rows[0].id)).map((n) => n.type), page.map((n) => n.type));
});

// ---- blocks ----------------------------------------------------------------------------------------------------------

test('a callout keeps its own emoji and the lines inside it; what is no line stands below it', async () => {
  const dir = bundleDir();
  const callout = (icon: Json, children?: Json[]) => block('callout', { icon, rich_text: [run('first')] }, children);
  const page: Page = {
    id: id(), title: 'Callouts',
    blocks: [
      callout({ type: 'emoji', emoji: '🧾' }, [para('second'), block('numbered_list_item', { rich_text: [run('item')] }), para('last')]),
      callout({ type: 'icon', icon: { name: 'checklist', color: 'gray' } }),
      callout({ type: 'icon', icon: { name: 'something-new', color: 'gray' } }),
      callout({ type: 'external', external: { url: 'https://example.com/icon.png' } }),
      block('callout', { icon: null, rich_text: [run('first')] }),
    ],
  };
  write(dir, { pages: [page] });
  const report = await load(dir);
  const nodes = await body(dir, page.id);
  assert.deepEqual(nodes.map((n) => n.type), ['callout', 'orderedList', 'paragraph', 'callout', 'callout', 'callout', 'callout']);
  assert.equal(words([nodes[0]]), 'first\nsecond');
  assert.deepEqual(nodes.filter((n) => n.type === 'callout').map((n) => n.attrs!.icon), ['🧾', '✅', '💡', '💡', '💡']);
  assert.equal(report.warningsByKind.icon_dropped, 2, 'a callout without an icon has lost none');
});

test('a small heading stays small, a coloured toggle coloured', async () => {
  const dir = bundleDir();
  const page: Page = {
    id: id(), title: 'Sizes',
    blocks: [
      block('heading_4', { rich_text: [run('four')] }),
      block('heading_4', { rich_text: [run('four, folded')], is_toggleable: true }, [para('inside')]),
      block('toggle', { rich_text: [run('grey '), run('red', { annotations: { color: 'red' } }), { type: 'equation', equation: { expression: 'x' } }], color: 'gray' }),
      block('toggle', { rich_text: [run('on blue '), run('on red', { annotations: { color: 'red_background' } })], color: 'blue_background' }),
    ],
  };
  write(dir, { pages: [page] });
  await load(dir);
  const [four, folded, inside, grey, blue] = await body(dir, page.id);
  assert.deepEqual([four.attrs!.level, folded.attrs!.level, folded.attrs!.collapsible, words([inside])], [4, 4, undefined, 'inside']);
  const colours = (toggle: Doc) => toggle.content![0].content!.map((n) => n.marks?.map((m) => `${m.type} ${m.attrs!.color}`).join());
  assert.deepEqual(colours(grey), ['textStyle gray', 'textStyle red', undefined]);
  assert.deepEqual(colours(blue), ['highlight blue', 'highlight red']);
});

test('spaces and line breaks at the ends of a cell or a title stay; a cell of spaces only is empty', async () => {
  const dir = bundleDir();
  const texts = ['  in front', 'behind \n', ' both ', ' ', ''];
  const db: Db = {
    id: id(), name: ' Spaces ', columns: { Note: column('rich_text') },
    rows: texts.map((text) => ({ id: id(), cells: { Note: [run(text)], Name: [run(text)] } })),
  };
  const pages: Page[] = [{ id: id(), title: ' A page ' }, { id: id(), title: '  ' }];
  write(dir, { dbs: [db], pages });
  await load(dir);
  const rows = await Promise.all(db.rows.map((r) => getRow(owner, jotburyId(dir, r.id))));
  assert.deepEqual(rows.map((r) => r.title), ['  in front', 'behind \n', ' both ', '', '']);
  assert.deepEqual(await Promise.all(db.rows.map((r) => cell(dir, db.id, r.id, 'Note'))), ['  in front', 'behind \n', ' both ', null, null]);
  const titles = new Map((await listPages(owner, workspaceId)).map((p) => [p.id, p.title]));
  assert.deepEqual(pages.map((p) => titles.get(jotburyId(dir, p.id))), [' A page ', 'Untitled']);
  assert.equal((await getDatabase(owner, jotburyId(dir, db.id))).name, 'Spaces');
});

test('the links of a cell stand in the order they have in Notion, on both sides, and the next run writes nothing', async () => {
  const dir = bundleDir();
  const [left, right] = [id(), id()];
  const relation = (to: string, back: string): Json => ({
    type: 'relation', relation: { database_id: to, type: 'dual_property', dual_property: { synced_property_id: `c_${back}`, synced_property_name: back } },
  });
  const [a1, a2, a3, b1, b2] = Array.from({ length: 5 }, id);
  const links = (...ids: string[]) => ids.map((to) => ({ id: to }));
  const dbs: Db[] = [
    { id: left, name: 'Left', columns: { Right: relation(right, 'Left') }, rows: [{ id: a1, cells: { Right: links(b2, b1) } }, { id: a2, cells: { Right: links(b1) } }, { id: a3, cells: { Right: links(b1, b2) } }] },
    { id: right, name: 'Right', columns: { Left: relation(left, 'Right') }, rows: [{ id: b1, cells: { Left: links(a3, a1, a2) } }, { id: b2, cells: { Left: links(a3, a1) } }] },
  ];
  write(dir, { dbs });
  const inJotbury = async () => {
    const of = async (db: string, row: string, name: string) => ((await cell(dir, db, row, name)) as string[]).map((to) => [a1, a2, a3, b1, b2].findIndex((n) => jotburyId(dir, n) === to));
    return [await of(left, a1, 'Right'), await of(left, a2, 'Right'), await of(left, a3, 'Right'), await of(right, b1, 'Left'), await of(right, b2, 'Left')];
  };
  await load(dir);
  assert.deepEqual(await inJotbury(), [[4, 3], [3], [3, 4], [2, 0, 1], [2, 0]]);
  const times = async () => (await Promise.all([a1, a2, a3, b1, b2].map((r) => getRow(owner, jotburyId(dir, r))))).map((r) => String(r.updatedAt));
  const before = await times();
  assert.equal((await load(dir)).rows.updated, 0);
  assert.deepEqual([await inJotbury(), await times()], [[[4, 3], [3], [3, 4], [2, 0, 1], [2, 0]], before]);
});

test('the wide picture at the top of a page or row comes along, goes when it is gone in Notion, and is counted when the export has none', async () => {
  const dir = bundleDir();
  const png = await sharp({ create: { width: 40, height: 10, channels: 3, background: '#336699' } }).png().toBuffer();
  const [own, gallery] = ['https://files.example.com/own.png', 'https://www.notion.so/images/page-cover/hills.png'];
  const files = { [own]: { name: 'cover.png', mime: 'image/png', bytes: png }, [gallery]: { name: 'cover.png', mime: 'image/png', bytes: png }, 'https://files.example.com/words.txt': { name: 'cover.txt', mime: 'text/html', bytes: Buffer.from('gone') } };
  const file = (url: string): Json => ({ cover: { type: 'file', file: { url: `${url}?signature=1` } } });
  const db: Db = { id: id(), name: 'Rows', rows: [{ id: id(), more: file(own) }, { id: id() }], more: { cover: { type: 'external', external: { url: gallery } } } };
  const pages: Page[] = [
    { id: id(), title: 'Gallery', more: { cover: { type: 'external', external: { url: gallery } } }, blocks: [para('Text'), block('child_database', { title: 'Not shared' })] },
    { id: id(), title: 'Elsewhere', more: { cover: { type: 'external', external: { url: 'https://example.com/x.png' } } } },
    { id: id(), title: 'No picture', more: file('https://files.example.com/words.txt') },
  ];
  write(dir, { dbs: [db], pages, files });
  assert.deepEqual((await load(dir, true)).warningsByKind, { child_database_missing: 1, cover_dropped: 2, cover_file_dropped: 1 });
  assert.deepEqual((await load(dir)).warningsByKind, { child_database_missing: 1, cover_dropped: 2, cover_file_dropped: 1 });
  const all = [...db.rows.map((r) => r.id), ...pages.map((p) => p.id)];
  const covers = async () => {
    const found = await withIdentity(owner, (tx) => tx.page.findMany({ where: { id: { in: all.map((n) => jotburyId(dir, n)) } }, select: { id: true, cover: true, updatedAt: true } }));
    return all.map((n) => found.find((p) => p.id === jotburyId(dir, n))!);
  };
  const first = await covers();
  assert.deepEqual(first.map((p) => p.cover?.replace(/[0-9a-f-]{36}/, 'id') ?? null), ['image:id', null, 'image:id', null, null]);
  assert.equal((await load(dir)).pages.updated, 2); // the two of which something is missing
  assert.deepEqual((await covers()).map((p) => [p.cover, p.updatedAt.toISOString()]), first.map((p) => [p.cover, p.updatedAt.toISOString()]));
  // On Tuesday the picture is gone from the row, and the page has other words under the same picture.
  db.rows[0] = { id: db.rows[0].id, edited: TUESDAY };
  pages[0] = { ...pages[0], edited: TUESDAY, blocks: [para('Other text')] };
  write(dir, { dbs: [db], pages, files });
  await load(dir);
  assert.deepEqual((await covers()).map((p) => p.cover), [null, null, first[2].cover, null, null]);
});

// ---- pages and databases ---------------------------------------------------------------------------------------------

test("Notion's own icons become an emoji; what Jotbury cannot hold is counted, not passed over", async () => {
  const dir = bundleDir();
  const icon = (name: string): Json => ({ icon: { type: 'icon', icon: { name, color: 'gray' } } });
  const db: Db = { id: id(), name: 'Recordings', rows: [{ id: id(), more: icon('video-camera') }], more: icon('user-circle') };
  const pages: Page[] = [
    { id: id(), title: 'Way', more: icon('compass') },
    {
      id: id(), title: 'Other', more: { ...icon('something-new'), cover: { type: 'external', external: { url: 'https://example.com/cover.jpg' } } },
      blocks: [block('child_page', { title: 'Not shared' }), block('child_database', { title: 'Not shared either' })],
    },
  ];
  write(dir, { dbs: [db], pages });
  const report = await load(dir);
  const icons = new Map((await listPages(owner, workspaceId)).map((p) => [p.id, p.icon]));
  assert.deepEqual(pages.map((p) => icons.get(jotburyId(dir, p.id))), ['🧭', null]);
  assert.equal((await getRow(owner, jotburyId(dir, db.rows[0].id))).icon, '🎥');
  assert.equal((await getDatabase(owner, jotburyId(dir, db.id))).icon, '👤');
  assert.deepEqual(report.warningsByKind, { icon_dropped: 1, cover_dropped: 1, child_page_missing: 1, child_database_missing: 1 });
});

test('what was written about the columns stands on a page of its own, which follows Notion', async () => {
  const dir = bundleDir();
  const dbs: Db[] = [
    { id: id(), name: 'Told', columns: { Note: column('rich_text', { description: 'Written by the job' }), Plain: column('rich_text') }, rows: [] },
    { id: id(), name: 'Untold', columns: { Note: column('rich_text') }, rows: [] },
  ];
  write(dir, { dbs });
  await load(dir);
  const notes = async () => (await listPages(owner, workspaceId)).filter((p) => p.title === 'Column descriptions from Notion');
  assert.equal((await notes()).length, 1);
  const text = async () => {
    const doc = (await listBlocks(owner, (await notes())[0].id)).find((b) => b.type === 'doc')!;
    return (JSON.parse(doc.content!) as Doc).content!.map((n) => words([n]));
  };
  assert.deepEqual(await text(), ['Told', 'Note: Written by the job']);
  dbs[0].columns!.Note = column('rich_text', { description: 'Written by hand' });
  write(dir, { dbs });
  await load(dir);
  assert.equal((await notes()).length, 1);
  assert.deepEqual(await text(), ['Told', 'Note: Written by hand']);
});

// ---- the second import -----------------------------------------------------------------------------------------------

test('an option renamed or recoloured in Jotbury stays so, and new ones from Notion still arrive', async () => {
  const dir = bundleDir();
  const option = (optionId: string, name: string) => ({ id: optionId, name, color: 'red' });
  const kinds = (...options: Json[]) => ({ Kind: { type: 'select', select: { options } }, State: { type: 'status', status: { options: [option('s1', 'Open')], groups: [{ name: 'In progress', option_ids: ['s1'] }] } } });
  const db: Db = { id: id(), name: 'Kinds', columns: kinds(option('o1', 'Old')), rows: [{ id: id(), cells: { Kind: option('o1', 'Old'), State: option('s1', 'Open') } }] };
  write(dir, { dbs: [db] });
  await load(dir);
  const options = async (name: string) => ((await columnOf(dir, db.id, name))!.config as { options: Array<{ id: string; name: string; color: string; group?: string }> }).options;
  const [old] = await options('Kind');
  const [open] = await options('State');
  await updateProperty(owner, jotburyId(dir, db.id), (await columnOf(dir, db.id, 'Kind'))!.id, { config: { options: [{ ...old, name: 'Mine', color: 'blue' }] } });
  await updateProperty(owner, jotburyId(dir, db.id), (await columnOf(dir, db.id, 'State'))!.id, { config: { options: [{ ...open, group: 'done' }] } });
  db.columns = kinds(option('o1', 'Old'), option('o2', 'New'));
  db.rows.push({ id: id(), cells: { Kind: option('o1', 'Old') } }, { id: id(), cells: { Kind: option('o2', 'New') } });
  write(dir, { dbs: [db] });
  const report = await load(dir);
  assert.equal(report.refresh!.databases[db.id].jotbury_newer, 1);
  assert.deepEqual((await options('Kind')).map((o) => [o.name, o.color]), [['Mine', 'blue'], ['New', 'red']]);
  assert.deepEqual((await options('State')).map((o) => o.group), ['done']);
  assert.equal(await cell(dir, db.id, db.rows[1].id, 'Kind'), old.id);
  assert.equal(await cell(dir, db.id, db.rows[2].id, 'Kind'), (await options('Kind'))[1].id);
});

test('a link between rows that was changed or taken away in Notion does not come back from the other side', async () => {
  const dir = bundleDir();
  const [left, right] = [id(), id()];
  const relation = (to: string, back: string): Json => ({
    type: 'relation', relation: { database_id: to, type: 'dual_property', dual_property: { synced_property_id: `c_${back}`, synced_property_name: back } },
  });
  const a: Row = { id: id() };
  const [b1, b2]: Row[] = [{ id: id() }, { id: id() }];
  const dbs: Db[] = [
    { id: left, name: 'Left', columns: { Right: relation(right, 'Left') }, rows: [a] },
    { id: right, name: 'Right', columns: { Left: relation(left, 'Right') }, rows: [b1, b2] },
  ];
  // Only the row that was edited is exported again; the other side's file still says what it said before.
  const say = async (day: string, to: Row[]) => {
    Object.assign(a, { edited: day, cells: { Right: to.map((r) => ({ id: r.id })) } });
    write(dir, { dbs });
    await load(dir);
  };
  const links = async () => [
    await cell(dir, left, a.id, 'Right'), await cell(dir, right, b1.id, 'Left'), await cell(dir, right, b2.id, 'Left'),
  ].map((v) => (v ?? []) as string[]);
  b1.cells = { Left: [{ id: a.id }] };
  b2.cells = { Left: [] };
  await say(MONDAY, [b1]);
  assert.deepEqual(await links(), [[jotburyId(dir, b1.id)], [jotburyId(dir, a.id)], []]);
  await say(TUESDAY, [b2]);
  assert.deepEqual(await links(), [[jotburyId(dir, b2.id)], [], [jotburyId(dir, a.id)]]);
  await say('2026-12-03T10:00:00.000Z', []);
  assert.deepEqual(await links(), [[], [], []]);
  // A row that is new in Notion is linked from a row that did not change.
  const b3: Row = { id: id() };
  dbs[1].rows.push(b3);
  b2.cells = { Left: [] };
  a.cells = { Right: [{ id: b3.id }] };
  write(dir, { dbs });
  await load(dir);
  assert.deepEqual((await links())[0], [jotburyId(dir, b3.id)]);
});

test('a page emptied in Notion is emptied in Jotbury, and one that is empty in both is left alone', async () => {
  const dir = bundleDir();
  const pages: Page[] = [{ id: id(), title: 'Full', blocks: [para('words')] }, { id: id(), title: 'Empty' }];
  write(dir, { pages });
  await load(dir);
  for (const page of pages) Object.assign(page, { blocks: [], edited: TUESDAY });
  write(dir, { pages });
  await load(dir);
  assert.deepEqual([words(await body(dir, pages[0].id)), (await body(dir, pages[1].id)).length], ['', 0]);
});

test('what was thrown away in Jotbury stays in the trash and is no failure', async () => {
  const dir = bundleDir();
  const db: Db = { id: id(), name: 'Bin', rows: [{ id: id() }, { id: id() }] };
  const page: Page = { id: id(), title: 'Thrown away' };
  write(dir, { dbs: [db], pages: [page] });
  await load(dir);
  await deletePage(owner, jotburyId(dir, db.rows[0].id));
  await deletePage(owner, jotburyId(dir, page.id));
  Object.assign(page, { edited: TUESDAY });
  write(dir, { dbs: [db], pages: [page] });
  const report = await load(dir);
  assert.deepEqual([report.refresh!.pages.conflict, report.refresh!.databases[db.id].jotbury_newer, report.databases[0].match], [1, 1, true]);
  assert.ok(!(await listPages(owner, workspaceId)).some((p) => p.id === jotburyId(dir, page.id)));
  // The whole database.
  await deletePage(owner, (await getDatabase(owner, jotburyId(dir, db.id))).pageId);
  db.edited = TUESDAY;
  write(dir, { dbs: [db], pages: [page] });
  assert.equal((await load(dir)).databases[0].match, true);
});

test('what somebody wrote on an imported page stays when Notion changes the page', async () => {
  const dir = bundleDir();
  const page: Page = { id: id(), title: 'Both', blocks: [para('from Notion')] };
  write(dir, { pages: [page] });
  await load(dir);
  const doc = (await listBlocks(owner, jotburyId(dir, page.id))).find((b) => b.type === 'doc')!;
  await new Promise((r) => setTimeout(r, 15));
  await updateBlock(owner, doc.id, { content: JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'from Jotbury' }] }] }), force: true });
  Object.assign(page, { blocks: [para('newer in Notion')], edited: TUESDAY });
  write(dir, { pages: [page] });
  assert.equal((await load(dir)).refresh!.pages.conflict, 1);
  assert.equal(words(await body(dir, page.id)), 'from Jotbury');
});

test('a column deleted in Jotbury stays deleted and is no failure', async () => {
  const dir = bundleDir();
  const [main, other] = [id(), id()];
  const row = (): Row => ({ id: id(), cells: { Note: [run('text')], Made: MONDAY, Link: [], Sum: { type: 'number', number: 1 }, Twice: { type: 'number', number: 2 } } });
  const db: Db = {
    id: main, name: 'Columns', rows: [row()],
    columns: {
      Note: column('rich_text'), Made: column('created_time'), Twice: { type: 'formula', formula: { expression: '1 + 1' } },
      Link: { type: 'relation', relation: { database_id: other, type: 'single_property' } },
      Sum: { type: 'rollup', rollup: { relation_property_id: 'c_Link', rollup_property_id: 'title', function: 'count' } },
    },
  };
  const dbs = [db, { id: other, name: 'Others', rows: [] }];
  write(dir, { dbs });
  await load(dir);
  const names = async () => (await getDatabase(owner, jotburyId(dir, main))).properties.map((p) => p.name).sort();
  assert.deepEqual(await names(), ['Created (Notion)', 'Link', 'Made', 'Name', 'Note', 'Sum', 'Twice']);
  for (const name of ['Created (Notion)', 'Sum', 'Link', 'Note', 'Twice']) await deleteProperty(owner, jotburyId(dir, main), (await columnOf(dir, main, name))!.id);
  db.rows.push(row());
  write(dir, { dbs });
  const report = await load(dir);
  assert.deepEqual([await names(), report.warningsByKind, report.rows.created], [['Made', 'Name'], { column_deleted_in_jotbury: 5 }, 1]);
});

test('somebody whom Notion knows by number only does not make text of a column of people', async () => {
  const dir = bundleDir();
  const db = id();
  const me = { object: 'user', id: id(), type: 'person', name: 'Owner', person: { email: ownerEmail } };
  const [nobody, stranger] = [{ object: 'user', id: id() }, { object: 'user', id: id(), type: 'person', name: 'Sam Example', person: { email: 'sam@example.com' } }];
  const rows = [{ id: id(), cells: { Who: [me, nobody], Others: [stranger, nobody] } }];
  write(dir, { dbs: [{ id: db, name: 'People', columns: { Who: column('people'), Others: column('people') }, rows }] });
  const report = await load(dir);
  assert.equal((await columnOf(dir, db, 'Who'))!.type, 'person');
  assert.deepEqual(await cell(dir, db, rows[0].id, 'Who'), [owner]);
  assert.equal(await cell(dir, db, rows[0].id, 'Others'), 'Sam Example, Unknown person');
  assert.deepEqual(report.warningsByKind, { people_fallback_text: 1, person_unknown: 1 });
  assert.match(formatCountsSummary(report), / warnings=2 \(people_fallback_text=1, person_unknown=1\) failures=0 /);
});

// ---- an import that is not complete says so --------------------------------------------------------------------------

/** The importer as it is started by hand: how it ends, and what it prints. */
const start = async (dir: string, ...more: string[]): Promise<{ code: number; out: string }> => {
  const lines: string[] = [];
  const say = (line: string) => void lines.push(line);
  const code = await runCli(['import', '--bundle', dir, '--workspace', workspaceId, '--as-user', owner, ...more], {}, { log: say, error: say });
  return { code, out: lines.join('\n') };
};

test('an import of which something is missing in Jotbury is not complete, until it has arrived', async () => {
  const dir = bundleDir();
  const late: Db = { id: id(), name: 'Not shared', rows: [] };
  const home: Page = { id: id(), title: 'Home', blocks: [para('before'), { ...block('child_database', { title: late.name }), id: late.id }, para('after')] };
  write(dir, { pages: [home] });
  for (const more of [['--dry-run'], [], []]) {
    const { code, out } = await start(dir, ...more);
    assert.equal(code, 3, out); // the third time as well: nothing has changed since
    assert.match(out, /^not complete: import .* warnings=1 \(child_database_missing=1\) failures=0/);
  }
  assert.deepEqual((await body(dir, home.id)).map((n) => n.type), ['paragraph', 'paragraph', 'paragraph']);

  // Shared since then. The page itself did not change in Notion.
  write(dir, { pages: [home], dbs: [late] });
  const { code, out } = await start(dir);
  assert.equal(code, 0, out);
  assert.match(out, /^ok: import .* warnings=0 failures=0/);
  assert.deepEqual((await body(dir, home.id)).map((n) => n.type), ['paragraph', 'databaseView', 'paragraph']);
  assert.match((await start(dir)).out, /pages: copied=0 unchanged=1 /);
});

test('every kind of loss is counted as one: words, values, links and files', async () => {
  const dir = bundleDir();
  const gone = id();
  const things = id();
  const db: Db = {
    id: things, name: 'Things',
    columns: { Other: column('relation', { relation: { database_id: things, type: 'single_property', single_property: {} } }), When: column('date'), Go: column('button') },
    rows: [
      { id: id(), cells: { Other: [{ id: gone }] } },
      { id: id(), cells: { When: { start: '2026-03-05', end: '2026-03-01' } }, more: { cover: { type: 'file', file: { url: 'https://files.example.com/cover.png' } } } },
    ],
  };
  const long = 'x'.repeat(501);
  const page: Page = {
    id: id(), title: long,
    blocks: [
      block('image', { type: 'file', file: { url: 'https://files.example.com/a.png' }, caption: [run('A picture')] }),
      block('pdf', { type: 'file', file: { url: 'https://files.example.com/a.pdf' } }),
      block('image', { type: 'external', external: { url: 'https://example.com/b.png' } }),
      block('video', { type: 'external', external: { url: 'https://example.com/b.mp4' } }),
    ],
  };
  write(dir, { dbs: [db], pages: [page] });
  const { code, out } = await start(dir);
  assert.equal(code, 3, out);
  assert.match(out, /warnings=9 \(button_dropped=1, cover_file_dropped=1, file_fallback=1, file_missing=2, image_fallback=1, invalid_date_dropped=1, relation_row_missing=1, title_cut=1\)/);
  // What is only a link, and what a button would have done, is no loss: without the others the import is complete.
  write(dir, { dbs: [{ ...db, edited: TUESDAY, rows: db.rows.map((r) => ({ id: r.id, edited: TUESDAY })) }], pages: [{ ...page, title: 'x'.repeat(500), edited: TUESDAY, blocks: page.blocks!.slice(2) }] });
  const later = await start(dir);
  assert.equal(later.code, 0, later.out);
  assert.match(later.out, /warnings=3 \(button_dropped=1, file_fallback=1, image_fallback=1\)/);
});

test('a linked view shows the table that somebody has named for it, as a calendar when that is said, made once', async () => {
  const dir = bundleDir();
  const [first, second, plain, gone] = [block('child_database', { title: 'Plan' }), block('child_database', { title: 'Plan' }), block('child_database', {}), block('child_database', { title: '' })];
  const db: Db = {
    id: id(), name: 'Scripts', columns: { Made: column('created_time'), Planned: column('date') },
    rows: [{ id: id(), cells: { Made: MONDAY, Planned: { start: '2026-12-05' } } }, { id: id(), cells: { Made: MONDAY, Planned: null } }],
  };
  const page: Page = { id: id(), title: 'Plans', blocks: [first, block('toggle', { rich_text: [run('More')] }, [second]), plain, gone] };
  write(dir, { dbs: [db], pages: [page] });
  const say = (list: unknown) => fs.writeFileSync(path.join(dir, LINKED_VIEWS_FILE), JSON.stringify(list));
  const known = [
    { view: first.id, table: db.id, calendarBy: 'Made', filledIn: 'Planned' },
    { view: String(second.id).replaceAll('-', '').toUpperCase(), table: db.id, calendarBy: 'Planned' },
    { view: plain.id, table: db.id },
  ];
  // Without the file: named by id, not complete.
  const said: string[] = [];
  const cli = () => runCli(['import', '--bundle', dir, '--workspace', workspaceId, '--as-user', owner], {}, { log: (l) => said.push(l), error: (l) => said.push(l) });
  assert.equal(await cli(), 3, said.join('\n'));
  assert.ok(said.some((l) => l.startsWith(`tables on pages that are not in the export (notion ids): ${[first, second, plain, gone].map((b) => b.id).join(' ')}. `)), said.join('\n'));

  say(known);
  assert.deepEqual((await load(dir, true)).warningsByKind, { child_database_missing: 1 });
  assert.deepEqual((await listViews(owner, jotburyId(dir, db.id))).filter((v) => v.type === 'calendar'), []);
  assert.deepEqual((await load(dir)).warningsByKind, { child_database_missing: 1 });
  const table = jotburyId(dir, db.id);
  const columns = (await getDatabase(owner, table)).properties;
  const col = (name: string) => columns.find((p) => p.name === name)!.id;
  const calendars = async () => (await listViews(owner, table)).filter((v) => v.type === 'calendar');
  const made = await calendars();
  assert.deepEqual(made.map((v) => [v.name, v.config]), [
    ['Plan', { v: 1, calendar: { datePropertyId: col('Created (Notion)'), showWeekends: true }, filter: { propertyId: col('Planned'), op: 'is_not_empty' } }],
    ['Plan', { v: 1, calendar: { datePropertyId: col('Planned'), showWeekends: true } }],
  ]);
  const shown = async () => {
    const out: unknown[] = [];
    const walk = (nodes: Doc[] = []) => nodes.forEach((n) => (n.type === 'databaseView' ? void out.push([n.attrs!.databaseId, n.attrs!.viewId]) : walk(n.content)));
    walk(await body(dir, page.id));
    return out;
  };
  assert.deepEqual(await shown(), [[table, made[0].id], [table, made[1].id], [table, null]]);

  // All named: complete. Again: nothing twice. One that somebody deletes stays deleted.
  say([...known, { view: gone.id, table: db.id, calendarBy: 'Planned' }]);
  assert.equal(await cli(), 0);
  assert.equal(await cli(), 0);
  assert.deepEqual((await calendars()).map((v) => v.name), ['Plan', 'Plan', 'Calendar']);
  await deleteView(owner, made[0].id);
  assert.equal(await cli(), 0);
  assert.equal((await calendars()).length, 2);
  // Stopped before the calendar was noted: found again by its name.
  const map = JSON.parse(fs.readFileSync(path.join(dir, 'idmap.json'), 'utf8')) as IdMapFile;
  delete map.views![String(gone.id)];
  fs.writeFileSync(path.join(dir, 'idmap.json'), JSON.stringify(map));
  assert.equal(await cli(), 0);
  assert.equal((await calendars()).length, 2);
  // One that cannot be made is a failure, and says why.
  const later = JSON.parse(fs.readFileSync(path.join(dir, 'idmap.json'), 'utf8')) as IdMapFile;
  delete later.views![String(gone.id)];
  fs.writeFileSync(path.join(dir, 'idmap.json'), JSON.stringify(later));
  await deleteView(owner, (await calendars()).find((v) => v.name === 'Calendar')!.id);
  await deleteProperty(owner, table, col('Planned'));
  assert.equal(await cli(), 1);
  assert.ok(said.some((l) => l.startsWith('failed 1 x database ') && l.endsWith(`: ${gone.id}`)), said.join('\n'));
});

test('a wrong entry about linked views stops the import before anything is written', async () => {
  const dir = bundleDir();
  const [view, other] = [block('child_database', { title: 'Plan' }), id()];
  const db: Db = { id: id(), name: 'Scripts', columns: { Words: column('rich_text'), Day: column('date') }, rows: [] };
  write(dir, { dbs: [db], pages: [{ id: id(), title: 'Plans', blocks: [view] }] });
  const good = { view: view.id, table: db.id };
  for (const [list, why] of [
    [good, /^linked-views.json, entry 1: the file has to be a list/],
    [[good, null], /entry 2: view and table have to be ids/],
    [[{ ...good, table: 'Scripts' }], /entry 1: view and table have to be ids/],
    [[{ ...good, calender: 'x' }], /there are only name, calendarBy and filledIn/],
    [[{ ...good, name: ' ' }], /each with a text/],
    [[{ ...good, filledIn: 'Words' }], /filledIn needs calendarBy/],
    [[good, good], /entry 2: this view is there twice/],
    [[{ ...good, table: other }], /is no table of this export/],
    [[{ ...good, view: db.id }], /is a table of its own/],
    [[{ ...good, view: other }], /is on no page of this export/],
    [[{ ...good, calendarBy: 'Words' }], /no column of dates/],
    [[{ ...good, calendarBy: 'Nothing' }], /no column of dates/],
    [[{ ...good, calendarBy: 'Day', filledIn: 'Nothing' }], /no column with the name in filledIn/],
  ] as Array<[unknown, RegExp]>) {
    fs.writeFileSync(path.join(dir, LINKED_VIEWS_FILE), JSON.stringify(list));
    await assert.rejects(load(dir), (err: Error & { code?: string }) => err.code === 'linked_views_invalid' && why.test(err.message), String(why));
    assert.ok(!fs.existsSync(path.join(dir, 'idmap.json')));
  }
  assert.deepEqual(readLinkedViews(bundleDir()), []);
  fs.writeFileSync(path.join(dir, LINKED_VIEWS_FILE), '[{');
  assert.throws(() => readLinkedViews(dir), /the file is no JSON/);
  // The command says all of it.
  fs.writeFileSync(path.join(dir, LINKED_VIEWS_FILE), JSON.stringify([{ ...good, table: other }]));
  const said: string[] = [];
  assert.equal(await runCli(['import', '--bundle', dir, '--workspace', workspaceId, '--as-user', owner], {}, { log: (l) => said.push(l), error: (l) => said.push(l) }), 1);
  assert.match(said.join('\n'), new RegExp(`error=linked_views_invalid\\n.*linked-views.json, entry 1: table ${other} is no table of this export`));
});

test('a link that Jotbury refuses goes, its words stay, and it is counted as missing', async () => {
  const dir = bundleDir();
  const mention = (href: string): Json => ({ type: 'mention', plain_text: 'there', mention: { type: 'link_mention', link_mention: { href } } });
  const page: Page = { id: id(), title: 'Links', blocks: [block('paragraph', { rich_text: [linked('page', `/${id().replaceAll('-', '')}`), mention('/x'), linked('fine', 'https://example.com/')] })] };
  write(dir, { pages: [page] });
  const report = await load(dir);
  assert.deepEqual(report.warningsByKind, { link_dropped: 2 });
  assert.match(formatCountsSummary(report), /link_dropped=2/);
  assert.equal(isIncomplete(report), true);
  assert.deepEqual((await body(dir, page.id))[0].content!.map((n) => [n.text, n.marks?.length ?? 0]), [['page', 0], ['there', 0], ['fine', 1]]);
});

test('what is not in Notion any more stays in Jotbury and is named, and does not make a run incomplete', async () => {
  const dir = bundleDir();
  const row = (): Row => ({ id: id(), cells: {} });
  const [kept, goneRow, trashed] = [row(), row(), row()];
  const [db, goneDb]: Db[] = [{ id: id(), name: 'Kept', rows: [kept, goneRow, trashed] }, { id: id(), name: 'Gone', rows: [row()] }];
  const [page, gonePage]: Page[] = [{ id: id(), title: 'Kept', blocks: [para('x')] }, { id: id(), title: 'Gone', blocks: [para('y')] }];
  write(dir, { dbs: [db, goneDb], pages: [page, gonePage] });
  await load(dir);
  await deletePage(owner, jotburyId(dir, trashed.id));
  // As the exporter leaves it: the files stay, the table lists its rows of today, and what was not found stands in `gone`.
  const change = (name: string, how: (json: Json) => void) => {
    const json = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as Json;
    how(json);
    fs.writeFileSync(path.join(dir, name), JSON.stringify(json));
  };
  change(`databases/${db.id}.json`, (b) => (b.rowIds = [kept.id]));
  change('manifest.json', (m) => (m.gone = [gonePage.id, goneDb.id, goneRow.id, trashed.id, id()]));
  const report = await load(dir);
  const { hostingPageId } = (JSON.parse(fs.readFileSync(path.join(dir, 'idmap.json'), 'utf8')) as IdMapFile).entries[goneDb.id];
  assert.deepEqual(report.refresh!.gone, [
    { kind: 'page', jotburyIds: [jotburyId(dir, gonePage.id)] }, { kind: 'database', jotburyIds: [hostingPageId] }, { kind: 'row', jotburyIds: [jotburyId(dir, goneRow.id)] },
  ]);
  assert.deepEqual([report.warningsByKind, isIncomplete(report)], [{ gone_from_notion: 3 }, false]);
  const count = report.databases.find((d) => d.notionId === db.id)!;
  assert.deepEqual([count.notionRows, count.jotburyRows, count.goneFromNotion, count.match], [1, 2, 1, true]);
  // It must not stand in for a row that is really missing.
  assert.equal(hasImportFailures(report), false);
  assert.equal(hasImportFailures({ ...report, databases: [{ ...count, notionRows: 2 }] }), true);
  assert.match(formatCountsSummary(report), /notion=1,jotbury=2,gone_from_notion=1,match=true/);
  assert.ok(formatRefreshSummary(report).includes(`not in Notion any more (or not shared any more), still in Jotbury, rows=1 (jotbury ids): ${jotburyId(dir, goneRow.id)}`));
  assert.equal((await getRow(owner, jotburyId(dir, goneRow.id))).id, jotburyId(dir, goneRow.id));
});
