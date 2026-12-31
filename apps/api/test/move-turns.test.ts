// Moving, duplicating and renumbering pages at the same time (2026-12-22). A list of pages has a turn (placePage in
// src/ordering.ts) that is taken before any page lock. Whoever had to wait for a turn or a lock decides again on what is
// true then (move-races.test.ts), and never asks for the turn of another list while holding a page.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import sharp from 'sharp';
import { type Actor, type App, SUPER_CFG, addMember, auth, registerActor } from './guests-helpers.ts';
import { buildApp } from '../src/app.ts';

const IMAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-move-turns-'));
process.env.IMAGE_DIR = IMAGE_DIR;
const FILE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-move-turns-files-'));
process.env.FILE_DIR = FILE_DIR;

let app: App;
let W: string;
let owner: Actor;
let editor: Actor;
/** Two other transactions, and a connection that only looks. */
let first: pg.Client;
let second: pg.Client;
let look: pg.Client;

const FORBIDDEN = { status: 403, body: { error: 'forbidden' } };
const NOT_FOUND = { status: 404, body: { error: 'page not found' } };
const MOVED = { status: 409, body: { error: 'the page changed while it was being moved; reload and try again' } };

async function call(a: Actor, method: 'POST' | 'PATCH' | 'DELETE', url: string, payload: object = {}) {
  const res = await app.inject({ method, url, headers: auth(a.token), ...(method === 'DELETE' ? {} : { payload }) });
  return { status: res.statusCode, body: JSON.parse(res.body) as Record<string, any> };
}

async function newPage(title: string, parentId: string | null = null): Promise<string> {
  const r = await call(owner, 'POST', `/workspaces/${W}/pages`, { title, parentId });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.id as string;
}

const under = async (parentId: string) =>
  (await look.query('SELECT id, position FROM pages WHERE parent_id = $1 ORDER BY position, created_at, id', [parentId])).rows as { id: string; position: string }[];
const samePosition = (ids: string[]) => look.query("UPDATE pages SET position = 'V' WHERE id = ANY($1)", [ids]);
const role = (name: string) => look.query('UPDATE workspace_members SET role = $3::"Role" WHERE workspace_id = $1 AND user_id = $2', [W, editor.userId, name]);
const takeTurnOf = (c: pg.Client, parentId: string | null) =>
  c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`jotbury:page-order:${W}:${parentId ?? ''}`]);
const pidOf = async (c: pg.Client) => (await c.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;

/** Resolves once `who` waits for the transaction of `holder`: 'waits', or 'done' when `who` ended without doing so. */
async function waitsFor(holder: pg.Client, who: Promise<unknown>): Promise<'waits' | 'done'> {
  const pid = await pidOf(holder);
  let done = false;
  const settled = who.then(() => { done = true; });
  for (;;) {
    const { rowCount } = await look.query('SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid]);
    if (rowCount) return 'waits';
    if (done) return settled.then(() => 'done' as const);
  }
}

/** How many transactions wait for another one now. */
const waiting = async () =>
  (await look.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0')).rows[0].n as number;

before(async () => {
  app = buildApp();
  [first, second, look] = [new pg.Client(SUPER_CFG), new pg.Client(SUPER_CFG), new pg.Client(SUPER_CFG)];
  for (const c of [first, second, look]) await c.connect();
  owner = await registerActor(app, 'turn-owner');
  W = owner.workspaceId!;
  editor = await registerActor(app, 'turn-editor');
  await addMember(app, owner, editor, 'editor');
});

beforeEach(async () => {
  for (const c of [first, second]) await c.query('ROLLBACK');
  await role('editor');
});

after(async () => {
  for (const c of [first, second, look]) await c.end();
  await app.close();
  for (const dir of [IMAGE_DIR, FILE_DIR]) fs.rmSync(dir, { recursive: true, force: true });
});

test('a page that left its parent while its move waited: the move ends with a 409 and waits for no other turn', async () => {
  const parent = await newPage('parent');
  const page = await newPage('page', parent);
  await first.query('BEGIN');
  await first.query('SELECT 1 FROM pages WHERE id = $1 FOR UPDATE', [page]);
  const move = call(editor, 'PATCH', `/pages/${page}`, { beforeId: null });
  assert.equal(await waitsFor(first, move), 'waits');
  // Somebody has the turn of the top level, and will want every page there: to wait for them now would be a deadlock.
  await second.query('BEGIN');
  await takeTurnOf(second, null);
  await first.query('UPDATE pages SET parent_id = NULL WHERE id = $1', [page]); // as a move to another space does
  await first.query('COMMIT');
  const outcome = await waitsFor(second, move);
  await second.query('ROLLBACK');
  assert.deepEqual([outcome, await move], ['done', MOVED]);
});

test('a duplicate that waited for its turn is decided again on what is true then', async () => {
  const cases: Array<[string, (page: string, parent: string) => Promise<unknown>, object]> = [
    ['viewer of the workspace', () => role('viewer'), FORBIDDEN],
    ['the page is in the trash', (page) => look.query('UPDATE pages SET deleted_at = now() WHERE id = $1', [page]), NOT_FOUND],
    ['the page is now somewhere else', (page) => look.query('UPDATE pages SET parent_id = NULL WHERE id = $1', [page]), MOVED],
    ['the parent is private to somebody else', (_, parent) => look.query("UPDATE pages SET visibility = 'private' WHERE id = $1", [parent]), FORBIDDEN],
  ];
  for (const [name, change, expected] of cases) {
    const parent = await newPage('parent');
    const page = await newPage('page', parent);
    await first.query('BEGIN');
    await takeTurnOf(first, parent);
    const copy = call(editor, 'POST', `/pages/${page}/duplicate`);
    assert.equal(await waitsFor(first, copy), 'waits', name);
    await change(page, parent);
    await first.query('COMMIT');
    assert.deepEqual(await copy, expected, name);
    assert.equal((await under(parent)).filter((p) => p.id !== page).length, 0, name);
    await role('editor');
  }
  const parent = await newPage('parent');
  const page = await newPage('page', parent);
  await first.query('BEGIN');
  await takeTurnOf(first, parent);
  const copy = call(editor, 'POST', `/pages/${page}/duplicate`);
  assert.equal(await waitsFor(first, copy), 'waits');
  await first.query('COMMIT');
  assert.equal((await copy).status, 200, 'nothing changed: the copy is made');
});

test('a role taken away before a list is renumbered is a 403, for a move and for a duplicate', async () => {
  const parent = await newPage('parent');
  const [a, b, page] = [await newPage('a', parent), await newPage('b', parent), await newPage('page')];
  await samePosition([a, b]); // no room between them: the list has to be renumbered
  const requests: Array<[string, () => ReturnType<typeof call>]> = [
    ['move', () => call(editor, 'PATCH', `/pages/${page}`, { parentId: parent, beforeId: a })],
    ['duplicate', () => call(editor, 'POST', `/pages/${a}/duplicate`)],
  ];
  for (const [name, request] of requests) {
    await role('editor');
    await first.query('BEGIN');
    await takeTurnOf(first, parent);
    const answer = request();
    assert.equal(await waitsFor(first, answer), 'waits', name);
    await role('viewer');
    await first.query('COMMIT');
    assert.deepEqual(await answer, FORBIDDEN, name);
    assert.deepEqual((await under(parent)).map((p) => p.position), ['V', 'V'], name);
  }
});

test('the same for the rows of a database: a drag, a duplicate and the whole order an older tab sends', async () => {
  const db = (await call(owner, 'POST', `/workspaces/${W}/databases`, { name: 'Rows' })).body;
  const rows: string[] = [];
  for (const title of ['a', 'b', 'c']) rows.push((await call(owner, 'POST', `/databases/${db.id}/rows`, { title })).body.id);
  await samePosition(rows);
  const [a, b, c] = rows.sort(); // rows with one position are read in the order of their ids
  const requests: Array<[string, () => ReturnType<typeof call>]> = [
    ['drag', () => call(editor, 'POST', `/databases/${db.id}/rows/reorder`, { pageId: c, beforeId: a })],
    ['duplicate, no room after it', () => call(editor, 'POST', `/rows/${a}/duplicate`)],
    ['duplicate of the last row', () => call(editor, 'POST', `/rows/${c}/duplicate`)],
    ['older tab', () => call(editor, 'POST', `/databases/${db.id}/rows/reorder`, { orderedIds: [c, b, a] })],
  ];
  for (const [name, request] of requests) {
    await role('editor');
    await first.query('BEGIN');
    await first.query('SELECT 1 FROM pages WHERE id = $1 FOR UPDATE', [db.pageId]);
    const answer = request();
    assert.equal(await waitsFor(first, answer), 'waits', name);
    await role('viewer');
    await first.query('COMMIT');
    assert.deepEqual(await answer, FORBIDDEN, name);
    const { rows: now } = await look.query('SELECT position FROM pages WHERE database_id = $1', [db.id]);
    assert.deepEqual(now.map((r) => r.position), ['V', 'V', 'V'], name);
  }
});

test('a duplicate with an image and "Delete permanently" beside it do not wait for each other in a circle', async () => {
  // Both need the turn of the workspace's storage (a copied image counts, a deleted one no longer) and pages of one list.
  const withImage = async (pageId: string) => {
    const imageId = randomUUID();
    await look.query(
      `INSERT INTO images (id, workspace_id, page_id, mime, ext, size_bytes, sha256, created_by) VALUES ($1, $2, $3, 'image/png', 'png', 10, 'x', $4)`,
      [imageId, W, pageId, owner.userId],
    );
    const content = JSON.stringify({ type: 'doc', content: [{ type: 'image', attrs: { imageId, alt: 'pic' } }] });
    assert.equal((await call(owner, 'POST', '/blocks', { pageId, type: 'doc', content })).status, 200);
  };
  const trash = async (pageId: string) => assert.equal((await call(owner, 'DELETE', `/pages/${pageId}`)).status, 200);

  // Pages: no room beside the source, so the whole list is renumbered, the page in the trash included.
  const parent = await newPage('parent');
  const [source, beside, inTrash] = [await newPage('source', parent), await newPage('beside', parent), await newPage('in the trash', parent)];
  const below = `0-${randomUUID()}`; // locked before the page it is in, whatever id that one got
  await look.query(
    `INSERT INTO pages (id, workspace_id, parent_id, title, position, visibility, created_by, updated_at) VALUES ($1, $2, $3, 'below', 'V', 'workspace', $4, now())`,
    [below, W, inTrash, owner.userId],
  );
  await withImage(source);
  await samePosition([source, beside]);
  await trash(inTrash);

  // Rows: a duplicate holds the page of the database, which a row deleted for good needs too.
  const db = (await call(owner, 'POST', `/workspaces/${W}/databases`, { name: 'Rows' })).body;
  const row = (await call(owner, 'POST', `/databases/${db.id}/rows`, { title: 'row' })).body.id as string;
  const rowInTrash = (await call(owner, 'POST', `/databases/${db.id}/rows`, { title: 'in the trash' })).body.id as string;
  await withImage(row);
  await trash(rowInTrash);

  for (const [name, held, duplicate, purge] of [
    ['pages', below, `/pages/${source}/duplicate`, inTrash],
    ['rows', rowInTrash, `/rows/${row}/duplicate`, rowInTrash],
  ] as const) {
    await first.query('BEGIN');
    await first.query('SELECT 1 FROM pages WHERE id = $1 FOR UPDATE', [held]);
    const purged = call(owner, 'DELETE', `/pages/${purge}/permanent`);
    assert.equal(await waitsFor(first, purged), 'waits', name);
    let copied = false;
    const copy = call(owner, 'POST', duplicate).finally(() => { copied = true; });
    while (!copied && (await waiting()) < 2); // until the copy is there, or waits as well
    await first.query('COMMIT');
    assert.deepEqual([(await copy).status, (await purged).status], [200, 200], name);
    assert.equal((await look.query('SELECT 1 FROM pages WHERE id = $1', [purge])).rowCount, 0, name);
  }
});

test('what was taken out of the trash while "Delete permanently" waited stays', async () => {
  const exists = async (id: string) => (await look.query('SELECT 1 FROM pages WHERE id = $1', [id])).rowCount === 1;
  for (const restored of ['the page', 'a page inside it'] as const) {
    const page = await newPage('page');
    const inside = await newPage('inside', page);
    assert.equal((await call(owner, 'DELETE', `/pages/${page}`)).status, 200);
    await first.query('BEGIN');
    // As restore-from-trash does; a page whose parent stays in the trash goes to the top level.
    if (restored === 'the page') await first.query('UPDATE pages SET deleted_at = NULL WHERE id = ANY($1)', [[page, inside]]);
    else await first.query('UPDATE pages SET deleted_at = NULL, parent_id = NULL WHERE id = $1', [inside]);
    const purge = call(owner, 'DELETE', `/pages/${page}/permanent`);
    assert.equal(await waitsFor(first, purge), 'waits', restored);
    await first.query('COMMIT');
    const { status, body } = await purge;
    if (restored === 'the page') {
      assert.deepEqual([status, body], [409, { error: 'page must be in trash before permanent delete' }]);
      assert.deepEqual([await exists(page), await exists(inside)], [true, true]);
    } else {
      assert.deepEqual([status, body.deletedIds], [200, [page]]);
      assert.deepEqual([await exists(page), await exists(inside)], [false, true]);
    }
  }
});

test('a tree of more pages than one permanent delete takes is refused as a whole', async () => {
  const page = await newPage('page');
  await look.query(
    `INSERT INTO pages (id, workspace_id, parent_id, title, position, visibility, created_by, updated_at)
     SELECT gen_random_uuid()::text, $1, $2, 'below', 'V', 'workspace', $3, now() FROM generate_series(1, 10000)`,
    [W, page, owner.userId],
  );
  await look.query('UPDATE pages SET deleted_at = now() WHERE id = $1', [page]);
  assert.equal((await call(owner, 'DELETE', `/pages/${page}/permanent`)).status, 500);
  assert.equal((await under(page)).length, 10000);
  await look.query('DELETE FROM pages WHERE id = $1 OR parent_id = $1', [page]);
});

test('an upload into a page and "Delete permanently" of its tree, whichever comes first: no deadlock, no file without a row', async () => {
  const boundary = 'jotburymoveturns';
  const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: { r: 1, g: 2, b: 3 } } }).png().toBuffer();
  const kinds = [
    { table: 'images', dir: IMAGE_DIR, name: 'pic.png', bytes: png },
    { table: 'files', dir: FILE_DIR, name: 'paper.pdf', bytes: Buffer.from('%PDF-1.4\n%%EOF\n') },
  ];
  for (const { table, dir, name, bytes } of kinds) {
    const upload = async (pageId: string) => {
      const head = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`;
      const res = await app.inject({
        method: 'POST',
        url: `/pages/${pageId}/${table}`,
        headers: { ...auth(owner.token), 'content-type': `multipart/form-data; boundary=${boundary}` },
        payload: Buffer.concat([Buffer.from(head), bytes, Buffer.from(`\r\n--${boundary}--\r\n`)]),
      });
      return res.statusCode;
    };
    for (const into of ['the page', 'a page inside it'] as const) {
      for (const uploadFirst of [true, false]) {
        const label = `${table}, ${into}, ${uploadFirst ? 'upload' : 'delete'} first`;
        const page = await newPage('page');
        const inside = await newPage('inside', page);
        assert.equal((await call(owner, 'DELETE', `/pages/${page}`)).status, 200);
        const purge = async () => (await call(owner, 'DELETE', `/pages/${page}/permanent`)).status;
        const send = () => upload(into === 'the page' ? page : inside);
        fs.readdirSync(dir).forEach((f) => fs.rmSync(path.join(dir, f)));

        // Whoever comes first gets the turn of the storage and stops at its write to the table, held here.
        await first.query('BEGIN');
        await first.query(`LOCK TABLE ${table} IN SHARE MODE`);
        const one = uploadFirst ? send() : purge();
        assert.equal(await waitsFor(first, one), 'waits', label);
        const two = uploadFirst ? purge() : send();
        while ((await waiting()) < 2); // the other one waits for that turn
        await first.query('COMMIT');
        const [sent, purged] = uploadFirst ? [await one, await two] : [await two, await one];

        assert.deepEqual([sent, purged], [uploadFirst ? 200 : 404, 200], label);
        assert.equal((await look.query('SELECT 1 FROM pages WHERE id = ANY($1)', [[page, inside]])).rowCount, 0, label);
        assert.deepEqual(fs.readdirSync(dir), [], label);
      }
    }
  }
});
