// The import takes only a folder that is what the export wrote (src/migrate/bundle-check.ts). A file that did not come along,
// that was cut off or is empty, stops it before anything is written, in a dry run as well.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type pg from 'pg';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { runCli } from '../src/migrate/cli.ts';
import { importNotionBundle } from '../src/migrate/import.ts';
import type { ExportManifest } from '../src/migrate/types.ts';
import { block, column, id, type Json, para, write } from './helpers/made-up-notion.ts';
import { accountWithPage, openSuper } from './helpers/collab-server.ts';

let tmp: string;
let superC: pg.Client;
let owner: string;
let workspaceId: string;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-whole-'));
  process.env.IMAGE_DIR = path.join(tmp, 'images');
  process.env.FILE_DIR = path.join(tmp, 'stored');
  superC = await openSuper();
  const { actor, pageId } = await accountWithPage('whole');
  owner = actor.userId;
  workspaceId = (await superC.query('SELECT workspace_id FROM pages WHERE id = $1', [pageId])).rows[0].workspace_id;
});
after(async () => {
  await superC.end();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

/** The folder of an export as an older version left it, without a list of its files. */
function exported() {
  const dir = fs.mkdtempSync(path.join(tmp, 'bundle-'));
  const [page, table, row, synced, inner] = [id(), id(), id(), id(), id()];
  const from = (block_id: string) => block('synced_block', { synced_from: { type: 'block_id', block_id } });
  write(dir, {
    pages: [{ id: page, title: 'Page', blocks: [para('one'), block('toggle', { rich_text: [] }, [from(synced)]), block('image', { type: 'file', file: { url: 'https://files.example.com/a' } })] }],
    dbs: [{ id: table, name: 'Table', columns: { Papers: column('files') }, rows: [{ id: row, cells: { Papers: [{ name: 'a.pdf', type: 'file', file: { url: 'https://files.example.com/b' } }] } }] }],
    files: { 'https://files.example.com/a': { name: 'a.png', mime: 'image/png', bytes: PNG }, 'https://files.example.com/b': { name: 'b.pdf', mime: 'application/pdf', bytes: Buffer.from('%PDF-1.4 made up') } },
  });
  fs.mkdirSync(path.join(dir, 'synced'));
  fs.writeFileSync(path.join(dir, 'synced', `${synced}.json`), JSON.stringify([para('shared'), from(inner), from(inner)]));
  fs.writeFileSync(path.join(dir, 'synced', `${inner}.json`), JSON.stringify([para('inner')]));
  fs.writeFileSync(path.join(dir, 'linked-views.json'), '[]');
  const names = Object.values(manifestOf(dir).files).map((f) => f.localName);
  const files = {
    table: `databases/${table}.json`, page: `pages/${page}.json`, row: `rows/${row}.json`, 'synced block': `synced/${inner}.json`,
    picture: `files/${names[0]}`, file: `files/${names[1]}`, 'list of linked views': 'linked-views.json',
  };
  return { dir, page, table, row, synced, inner, files };
}
const manifestOf = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as ExportManifest;
const setManifest = (dir: string, change: Partial<ExportManifest> | ((m: ExportManifest) => void)) => {
  const m = manifestOf(dir);
  if (typeof change === 'function') change(m);
  else Object.assign(m, change);
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(m));
};

async function cli(command: string, dir: string, ...more: string[]): Promise<{ exit: number; said: string[] }> {
  const said: string[] = [];
  const out = { log: (l: string) => void said.push(l), error: (l: string) => void said.push(l) };
  const who = command === 'import' ? ['--workspace', workspaceId, '--as-user', owner] : [];
  return { exit: await runCli([command, '--bundle', dir, ...who, ...more], {}, out), said };
}
const inJotbury = async () => (await superC.query(`SELECT (SELECT count(*) FROM pages WHERE workspace_id = $1) || ' ' || (SELECT count(*) FROM databases WHERE workspace_id = $1) || ' ' || (SELECT count(*) FROM blocks WHERE workspace_id = $1) || ' ' || (SELECT count(*) FROM import_idempotency_keys WHERE workspace_id = $1) AS n`, [workspaceId])).rows[0].n as string;

/** Dry and real: refused, with these words, and nothing is written, in Jotbury or beside the export. */
async function refused(dir: string, ...words: Array<string | RegExp>): Promise<void> {
  const before = await inJotbury();
  for (const dry of [['--dry-run'], []]) {
    const { exit, said } = await cli('import', dir, ...dry);
    assert.equal(exit, 1, said.join('\n'));
    assert.equal(said[0], 'failed: import error=export_not_whole');
    for (const w of words) assert.ok(typeof w === 'string' ? said.some((l) => l.includes(w)) : w.test(said.join('\n')), `${w}\n${said.join('\n')}`);
    assert.ok(said.some((l) => /again/.test(l)), 'says what to do');
  }
  assert.equal(await inJotbury(), before);
  assert.ok(!fs.existsSync(path.join(dir, 'idmap.json')) && !fs.existsSync(path.join(dir, 'report.json')));
}

const KINDS = ['table', 'page', 'row', 'synced block', 'picture', 'file', 'list of linked views'] as const;
for (const kind of KINDS) {
  test(`${kind}: missing, empty or cut in half, and the import writes nothing and says which`, async () => {
    const x = exported();
    assert.equal((await cli('complete', x.dir)).exit, 0);
    const file = path.join(x.dir, x.files[kind]);
    const whole = fs.readFileSync(file);
    const name = kind === 'list of linked views' ? 'linked-views.json' : path.basename(file).replace(/\.json$/, '');
    for (const [state, harm] of [
      ['missing', () => fs.rmSync(file)],
      ['empty', () => fs.writeFileSync(file, '')],
      ['cut off or changed', () => fs.writeFileSync(file, whole.subarray(0, whole.length >> 1))],
      ['cut off or changed', () => fs.writeFileSync(file, Buffer.concat([whole.subarray(0, -1), Buffer.from('x')]))], // as long as before
      ['unreadable', () => (fs.rmSync(file), fs.symlinkSync('/etc/hosts', file))],
      ['unreadable', () => (fs.rmSync(file), fs.mkdirSync(file))],
    ] as const) {
      harm();
      await refused(x.dir, `1 of the 8 files of this export are not there`, `${kind}, ${state}: 1 (${name})`);
      fs.rmSync(file, { recursive: true, force: true });
      fs.writeFileSync(file, whole);
    }
    const { exit, said } = await cli('import', x.dir);
    assert.equal(exit, 0, said.join('\n'));
    assert.match(said.join('\n'), /databases=1\/1 pages=1\/1 .* rows=1\/1 /);
  });
}

test('a whole folder of files that is missing, and more names than fit on a line', async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'bundle-'));
  write(dir, { pages: Array.from({ length: 12 }, () => ({ id: id(), title: 'x' })) });
  assert.equal((await cli('complete', dir)).exit, 0);
  fs.rmSync(path.join(dir, 'pages'), { recursive: true });
  await refused(dir, 'page, missing: 12 (', ' and 2 more)');
});

test('no manifest, an empty, a cut off and a wrong one, an export that was stopped, and one of an older version', async () => {
  const x = exported();
  await refused(x.dir, 'from an older version of the exporter and does not list its files', 'complete --bundle');
  assert.equal((await cli('complete', x.dir)).exit, 0);
  setManifest(x.dir, { contents: 'all' as never });
  await refused(x.dir, 'from an older version');
  setManifest(x.dir, (m) => delete m.contents);
  assert.deepEqual((await cli('complete', x.dir)).said, ['ok: complete files=8']);

  const file = path.join(x.dir, 'manifest.json');
  const good = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, '');
  await refused(x.dir, 'manifest.json is empty or cut off');
  fs.writeFileSync(file, good.slice(0, good.length >> 1));
  await refused(x.dir, 'manifest.json is empty or cut off');
  for (const wrong of ['null', '[]', '{}', '{"databaseIds":[],"pageIds":[],"rowIds":[]}', '{"databaseIds":[],"pageIds":[],"rowIds":[],"files":1}']) {
    fs.writeFileSync(file, wrong);
    await refused(x.dir, /manifest\.json is not/);
  }
  fs.rmSync(file);
  await refused(x.dir, 'manifest.json is not there: the export did not get to its end');
  assert.equal((await cli('complete', x.dir)).exit, 1);

  fs.writeFileSync(file, good);
  setManifest(x.dir, { unfinished: true });
  await refused(x.dir, 'The export was stopped before its end');
  const stopped = await cli('complete', x.dir);
  assert.deepEqual([stopped.exit, stopped.said[0]], [1, 'failed: complete error=export_not_whole']);
  const { contents } = manifestOf(x.dir);
  setManifest(x.dir, (m) => delete m.contents);
  assert.match((await cli('complete', x.dir)).said.join(), /The export was stopped before its end/);
  setManifest(x.dir, (m) => { delete m.unfinished; m.contents = contents; });
  assert.equal((await cli('import', x.dir)).exit, 0);
});

test('what the lists of the manifest name and the list of files does not is refused, and nothing outside the folder is looked at', async () => {
  const x = exported();
  assert.equal((await cli('complete', x.dir)).exit, 0);
  setManifest(x.dir, (m) => delete m.contents![x.files.row]);
  await refused(x.dir, `row, not in the list: 1 (${x.row})`);
  setManifest(x.dir, (m) => {
    m.contents![x.files.row] = { bytes: 1, sha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(x.dir, x.files.row))).digest('hex') };
  });
  for (const odd of ['../manifest.json', 'files/../manifest.json', '/etc/hosts', 'pages', `pages/${x.page}`, `other/${x.page}.json`, 'rows/x.json', 'files/x y', `pages/${x.page}.json/../../../../etc/hosts`]) {
    setManifest(x.dir, (m) => void (m.contents![odd] = { bytes: 1, sha256: '' }));
    await refused(x.dir, 'file, unreadable: 1 ([invalid])');
    setManifest(x.dir, (m) => delete m.contents![odd]);
  }
  setManifest(x.dir, (m) => void (m.contents![x.files.page] = null as never));
  await refused(x.dir, `page, cut off or changed: 1 (${x.page})`);
});

test('complete lists only what is whole, and never blesses a folder that has lost something', async () => {
  for (const [kind, harm, says] of [
    ['table', (f: string) => fs.rmSync(f), 'table, missing: 1'],
    ['page', (f: string) => fs.writeFileSync(f, ''), 'page, empty: 1'],
    ['row', (f: string) => fs.writeFileSync(f, fs.readFileSync(f).subarray(0, 40)), 'row, cut off or changed: 1'],
    ['synced block', (f: string) => fs.rmSync(f), 'synced block, missing: 1'],
    ['picture', (f: string) => fs.writeFileSync(f, PNG.subarray(0, 20)), 'picture, cut off or changed: 1'],
    ['page', (f: string) => fs.writeFileSync(f, JSON.stringify({ page: { id: 'another' }, blocks: [] })), 'page, cut off or changed: 1'],
  ] as const) {
    const x = exported();
    harm(path.join(x.dir, x.files[kind]));
    const { exit, said } = await cli('complete', x.dir);
    assert.equal(exit, 1);
    assert.ok(said.some((l) => l.startsWith(says)), said.join('\n'));
    assert.equal(manifestOf(x.dir).contents, undefined);
  }
  // With a list: it stays as it is, but for linked-views.json, which people write themselves.
  const x = exported();
  assert.equal((await cli('complete', x.dir)).exit, 0);
  fs.writeFileSync(path.join(x.dir, 'linked-views.json'), '[ ]');
  await refused(x.dir, 'list of linked views, cut off or changed: 1 (linked-views.json)');
  assert.equal((await cli('complete', x.dir)).exit, 0);
  assert.equal((await cli('import', x.dir, '--dry-run')).exit, 0);
  const page = path.join(x.dir, x.files.page);
  const whole = fs.readFileSync(page, 'utf8');
  fs.writeFileSync(page, whole.replace('one', 'two')); // a page all right, but not the one that was exported
  assert.equal((await cli('complete', x.dir)).exit, 1);
  fs.writeFileSync(page, whole);
  fs.rmSync(path.join(x.dir, x.files.row));
  assert.equal((await cli('complete', x.dir)).exit, 1);
  fs.rmSync(path.join(x.dir, 'linked-views.json'));
  assert.ok(manifestOf(x.dir).contents![x.files.row], 'the list is as it was');
});

test('what Notion itself did not give stops nothing, and is named', async () => {
  const x = exported();
  const lost = id();
  const file = path.join(x.dir, x.files.table);
  const bundle = JSON.parse(fs.readFileSync(file, 'utf8')) as { rowIds: string[] } & Json;
  bundle.rowIds.push(lost);
  fs.writeFileSync(file, JSON.stringify(bundle));
  setManifest(x.dir, { notGiven: [{ id: x.page, code: 'HTTP_502' }] });
  assert.equal((await cli('complete', x.dir)).exit, 0);
  assert.deepEqual(manifestOf(x.dir).notGiven, [{ id: x.page, code: 'HTTP_502' }, { id: lost, code: 'NOT_EXPORTED' }]);
  const { exit, said } = await cli('import', x.dir);
  assert.equal(exit, 3, said.join('\n'));
  assert.match(said[0], /not_given_by_notion=2/);
  assert.ok(said.some((l) => l.includes(lost)) && said.some((l) => l.includes(x.page)), said.join('\n'));
  // Once Notion has given all, nothing is left of it.
  bundle.rowIds.pop();
  fs.writeFileSync(file, JSON.stringify(bundle));
  setManifest(x.dir, (m) => { delete m.contents; m.notGiven = []; });
  assert.equal((await cli('complete', x.dir)).exit, 0);
  assert.equal(manifestOf(x.dir).notGiven, undefined);
});

test('an import whose folder cannot be read at all says so, and complete needs a folder', async () => {
  const missing = path.join(tmp, 'nothing-here');
  assert.equal((await cli('import', missing)).exit, 1);
  assert.equal(await runCli(['complete'], {}, { log: () => undefined, error: () => undefined }), 2);
});

// The two files at the top of the folder are in no list: they are read by name. A link there would let the import read a file
// from anywhere on this computer, and write the id map over it.
for (const name of ['manifest.json', 'idmap.json']) {
  test(`${name} that is a link or a folder: the import writes nothing, and what the link points to stays as it is`, async () => {
    const x = exported();
    assert.equal((await cli('complete', x.dir)).exit, 0);
    const file = path.join(x.dir, name);
    const outside = path.join(tmp, `outside-${name}`);
    // What the link points to would do: the import goes on with it when it is a file of the folder itself.
    fs.writeFileSync(outside, name === 'idmap.json' ? JSON.stringify({ workspaceId }) : fs.readFileSync(file));
    const [there, before] = [fs.readFileSync(outside, 'utf8'), await inJotbury()];
    for (const [harm, says] of [
      [() => fs.symlinkSync(outside, file), 'Symlink rejected in bundle'],
      [() => fs.mkdirSync(file), 'Non-regular file rejected in bundle'],
    ] as const) {
      fs.rmSync(file, { recursive: true, force: true });
      harm();
      for (const dryRun of [true, false]) {
        await assert.rejects(importNotionBundle({ bundleDir: x.dir, workspaceId, asUserId: owner, dryRun }), { message: `${says}: ${name}` });
        assert.equal((await cli('import', x.dir, ...(dryRun ? ['--dry-run'] : []))).exit, 1);
      }
      assert.equal(await inJotbury(), before);
      assert.equal(fs.readFileSync(outside, 'utf8'), there);
      assert.ok(!fs.existsSync(path.join(x.dir, 'report.json')));
    }
    fs.rmSync(file, { recursive: true, force: true });
    fs.copyFileSync(outside, file);
    const { exit, said } = await cli('import', x.dir);
    assert.equal(exit, 0, said.join('\n'));
  });
}
