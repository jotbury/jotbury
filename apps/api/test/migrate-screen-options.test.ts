// The options of the migrator that only the Import window uses: a copy of its own, limits for the whole export, progress.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { buildApp } from '../src/app.ts';
import { listPages } from '../src/pages/service.ts';
import { exportNotionBundle } from '../src/migrate/export.ts';
import { importNotionBundle } from '../src/migrate/import.ts';
import { NotionClient } from '../src/migrate/notion-client.ts';

import { id as madeUpId, write } from './helpers/made-up-notion.ts';
import { listAsExported } from './helpers/whole-bundle.ts';

const PAGE = '3a000000-0000-4000-8000-000000000001';
const DB = '3a000000-0000-4000-8000-000000000002';
const ROWS = ['3a000000-0000-4000-8000-000000000003', '3a000000-0000-4000-8000-000000000004'];
const at = '2026-12-01T10:00:00.000Z';
const text = (t: string) => [{ type: 'text', plain_text: t }];
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const app = buildApp();
let server: http.Server;
let apiUrl: string;
let root: string;
let userId: string;
let workspaceId: string;
let queried: Array<{ page_size: number }> = [];

const picture = (n: number) => ({ object: 'block', id: `pic${n}`, type: 'image', image: { type: 'file', file: { url: `${apiUrl}/files/${n}.png` } } });
const page = () => ({ object: 'page', id: PAGE, created_time: at, last_edited_time: at, parent: { type: 'workspace' }, properties: { title: { id: 'title', type: 'title', title: text('Fake home') } } });
const db = () => ({ object: 'database', id: DB, created_time: at, last_edited_time: at, title: text('Fake list'), parent: { type: 'page_id', page_id: PAGE }, properties: { Name: { id: 'title', name: 'Name', type: 'title', title: {} } } });
const row = (id: string) => ({ ...page(), id, parent: { type: 'database_id', database_id: DB }, properties: { Name: { id: 'title', type: 'title', title: text(`Row ${id.at(-1)}`) } } });
const list = (results: unknown[]) => ({ object: 'list', results, has_more: false, next_cursor: null });

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-screen-options-'));
  process.env.IMAGE_DIR = path.join(root, 'images');
  process.env.FILE_DIR = path.join(root, 'files');
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const url = req.url!.split('?')[0]!;
      if (url.startsWith('/files/')) return void res.writeHead(200, { 'content-type': 'image/png' }).end(PNG);
      const send = (value: unknown, status = 200) => void res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
      if (url === '/v1/search') return send(list([page(), db()]));
      if (url === `/v1/databases/${DB}`) return send(db());
      if (url === `/v1/databases/${DB}/query`) {
        const asked = JSON.parse(body) as { page_size: number };
        queried.push(asked);
        return send(list(ROWS.slice(0, asked.page_size).map(row)));
      }
      if (url === `/v1/pages/${PAGE}`) return send(page());
      if (url === `/v1/blocks/${PAGE}/children`) return send(list([picture(1), picture(2), { object: 'block', id: DB, type: 'child_database', child_database: { title: 'Fake list' } }]));
      if (url.endsWith('/children')) return send(list([{ object: 'block', id: 'p', type: 'paragraph', paragraph: { rich_text: text('Words') } }]));
      return send({ code: 'object_not_found', message: 'no' }, 404);
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await app.ready();
  const reg = await app.inject({ method: 'POST', url: '/auth/register', payload: { email: `screen-options-${Date.now()}@example.com`, password: 'password123', name: 'Fake Person' } });
  const { accessToken, user } = reg.json() as { accessToken: string; user: { id: string } };
  userId = user.id;
  const ws = await app.inject({ method: 'GET', url: '/workspaces', headers: { authorization: `Bearer ${accessToken}` } });
  workspaceId = (ws.json() as Array<{ id: string }>)[0]!.id;
});
after(async () => {
  server.close();
  await app.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const read = (name: string, more: Partial<Parameters<typeof exportNotionBundle>[0]> = {}) =>
  exportNotionBundle({ outDir: path.join(root, name), token: 'fake-key', apiUrl, only: [PAGE], minIntervalMs: 0, retryBaseDelayMs: 0, ...more });

test('the export says how many pages and rows it has read', async () => {
  const seen: number[] = [];
  const result = await read('progress', { onProgress: (n) => seen.push(n) });
  assert.deepEqual(result.failedIds, []);
  assert.deepEqual(seen, [1, 2, 3]);
});

test('too many pages and rows end the export, and a table is not read any further than that', async () => {
  queried = [];
  await assert.rejects(read('items', { maxItems: 2 }), { code: 'TOO_BIG' });
  assert.deepEqual(queried, [{ page_size: 2 }]);
  assert.equal(fs.existsSync(path.join(root, 'items', 'manifest.json')), false);
  await read('items-fit', { maxItems: 3 });
});

test('too many bytes in all files end the export, also inside a page', async () => {
  await assert.rejects(read('bytes', { maxTotalBytes: PNG.length * 2 - 1 }), { code: 'TOO_BIG' }, 'the last file counts too');
  await assert.rejects(read('bytes-text', { maxTotalBytes: PNG.length * 2 }), { code: 'TOO_BIG' }, 'and so does the text');
  await read('bytes-fit', { maxTotalBytes: 100_000 });
});

test('a list that is too long is refused', async () => {
  const client = new NotionClient({ token: 'fake-key', baseUrl: apiUrl, minIntervalMs: 0 });
  await assert.rejects(client.searchAll(undefined, 1), { code: 'TOO_BIG' });
  assert.equal((await client.searchAll(undefined, 2)).length, 2);
});

test('each import with a copyId makes a copy of its own, private and with its rows, and leaves the other one alone', async () => {
  await read('one');
  await read('two');
  const before = (await listPages(userId, workspaceId)).length;
  const seen: Array<[number, number]> = [];
  const dry = await importNotionBundle({ bundleDir: path.join(root, 'one'), workspaceId, asUserId: userId, copyId: 'copy-1', dryRun: true });
  assert.equal(dry.pages.created, 1);
  assert.equal((await listPages(userId, workspaceId)).length, before);
  for (const [dir, copyId] of [['one', 'copy-1'], ['two', 'copy-2']] as const) {
    const report = await importNotionBundle({ bundleDir: path.join(root, dir), workspaceId, asUserId: userId, copyId, onProgress: (done, total) => dir === 'one' && seen.push([done, total]) });
    assert.deepEqual(report.failures, []);
    assert.deepEqual([report.pages.created, report.rows.created, report.databases[0]!.match], [1, 2, true]);
  }
  assert.deepEqual(seen, [1, 2, 3, 4, 5, 6].map((n) => [n, 6]));
  const homes = (await listPages(userId, workspaceId)).filter((p) => p.title === 'Fake home');
  assert.equal(new Set(homes.map((p) => p.id)).size, 2);
  assert.ok(homes.every((p) => p.visibility === 'private'));
});

test('without a copyId a second import of the same pages is refused, as before', async () => {
  await read('three');
  await read('four');
  await importNotionBundle({ bundleDir: path.join(root, 'three'), workspaceId, asUserId: userId });
  await assert.rejects(importNotionBundle({ bundleDir: path.join(root, 'four'), workspaceId, asUserId: userId }), { code: 'idmap_missing' });
});

test('an error code of Notion is taken over only when it is one of its words, so a key in it gets nowhere', async () => {
  const answers = [{ code: 'unauthorized', message: 'no' }, { code: 'ntn_FakeKey123', message: 'no' }, { code: 'ntn_fakekeyinsmallletters', message: 'no' }];
  const fetchFn = (async () => new Response(JSON.stringify(answers.shift()), { status: 401 })) as typeof fetch;
  const client = new NotionClient({ token: 'ntn_FakeKey123', minIntervalMs: 0, fetchFn });
  await assert.rejects(client.getPage(PAGE), { code: 'unauthorized' });
  await assert.rejects(client.getPage(PAGE), { code: 'HTTP_401' });
  await assert.rejects(client.getPage(PAGE), { code: 'HTTP_401' });
});

test('an answer that sends the request on to another address is not followed', async () => {
  let asked = 0;
  const other = http.createServer((_, res) => { asked++; res.end('{}'); });
  await new Promise<void>((ok) => other.listen(0, '127.0.0.1', ok));
  const first = http.createServer((_, res) => void res.writeHead(307, { location: `http://127.0.0.1:${(other.address() as AddressInfo).port}/` }).end());
  await new Promise<void>((ok) => first.listen(0, '127.0.0.1', ok));
  try {
    const client = new NotionClient({ token: 'fake-key', baseUrl: `http://127.0.0.1:${(first.address() as AddressInfo).port}`, minIntervalMs: 0, retryBaseDelayMs: 0 });
    await assert.rejects(client.getPage(PAGE), { code: 'NETWORK_ERROR' });
    assert.equal(asked, 0);
  } finally {
    first.close();
    other.close();
  }
});

test('an import can be ended between two tables, also when they are empty', async () => {
  const dir = path.join(root, 'three-tables');
  write(dir, { dbs: [1, 2, 3].map((n) => ({ id: madeUpId(), name: `Empty ${n}`, rows: [] })) });
  listAsExported(dir);
  const tables = async () => (await listPages(userId, workspaceId)).filter((p) => p.title.startsWith('Empty ')).length;
  let asked = 0;
  await importNotionBundle({ bundleDir: dir, workspaceId, asUserId: userId, copyId: 'all', beforeWrite: () => void asked++ });
  const all = await tables();
  assert.ok(asked > 3 && all === 3, `asked ${asked} times for ${all} tables`);
  const again = path.join(root, 'three-tables-again');
  write(again, { dbs: [1, 2, 3].map((n) => ({ id: madeUpId(), name: `Empty ${n}`, rows: [] })) });
  listAsExported(again);
  let left = 2; // the start of the import, and the first table
  const stop = () => { if (left-- === 0) throw new Error('stop here'); };
  await assert.rejects(importNotionBundle({ bundleDir: again, workspaceId, asUserId: userId, copyId: 'some', beforeWrite: stop }), /stop here/);
  assert.equal((await tables()) - all, 1);
});
