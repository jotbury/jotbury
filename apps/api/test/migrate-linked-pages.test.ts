// The count of pages of Notion that cells link to and that are not in the export, against a made-up Notion.
import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { runLinkedPages } from '../src/migrate/linked-pages.ts';
import { block, column, id, type Json, para, run, write } from './helpers/made-up-notion.ts';

const KEY = 'made-up-key';
const flat = (s: string) => s.replaceAll('-', '');

type Answer = { page?: Json; kids?: Json[] | number; status?: number; times?: number; code?: string };

/** Runs the count over rows that link to these pages. */
async function count(pages: Array<[address: (id: string) => string, answer: Answer]>, more: Json[] = [], prepare?: (dir: string) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-linked-'));
  const known = new Map<string, Answer>();
  const rows = pages.map(([address, answer]) => {
    const pageId = flat(id());
    known.set(pageId, answer);
    return { id: id(), cells: { Call: address(pageId) } };
  });
  write(dir, { dbs: [{ id: id(), name: 'Calls', columns: { Call: column('url'), Note: column('rich_text') }, rows: [...rows, ...more.map((cells) => ({ id: id(), cells }))] }] });
  prepare?.(dir);
  const before = fs.readdirSync(dir, { recursive: true }).length;
  const asked: Array<[string, string]> = [];
  const server = http.createServer((req, res) => {
    const [, , what, asId] = req.url!.split(/[/?]/);
    asked.push([req.method!, what]);
    const send = (status: number, body: Json) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    const a = known.get(flat(asId));
    if (a?.times) {
      a.times--;
      return a.status === 0 ? void res.destroy() : void send(a.status!, { code: a.code ?? 'x', message: 'SECRET' });
    }
    if (what === 'pages') return void (a?.page ? send(200, { object: 'page', id: asId, properties: {}, ...a.page }) : send(404, { code: 'object_not_found' }));
    if (typeof a?.kids === 'number') return void send(a.kids, { code: 'x', message: 'SECRET' });
    // Two to a page of the list, so that all of it has to be asked for.
    const from = Number(new URL(req.url!, 'http://x').searchParams.get('start_cursor') ?? 0);
    const all = a?.kids ?? inner.get(asId) ?? [];
    send(200, { results: all.slice(from, from + 2).map(({ children, ...b }) => { inner.set(String(b.id), (children as Json[]) ?? []); return { ...b, has_children: !!children }; }), has_more: from + 2 < all.length, next_cursor: String(from + 2) });
  });
  const inner = new Map<string, Json[]>();
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const said: string[] = [];
  const say = (line: string) => void said.push(line);
  try {
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const code = await runLinkedPages(['--bundle', dir], { NOTION_TOKEN: KEY, NOTION_API_URL: url }, { log: say, error: say }, { minIntervalMs: 0, retryBaseDelayMs: 1 });
    assert.equal(fs.readdirSync(dir, { recursive: true }).length, before, 'no file is written');
    assert.ok(asked.every(([method, what]) => method === 'GET' && ['pages', 'blocks'].includes(what)));
    for (const never of [KEY, 'SECRET', ...known.keys()]) assert.ok(!said.join('\n').includes(never));
    return { code, said, asked };
  } finally {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const numbers = (said: string[]) => said.slice(1, 7).map((l) => Number(l.split(': ')[1]));
const www = (pageId: string) => `https://www.notion.so/${pageId}`;
const empty = [para(''), para('  '), block('divider'), block('column_list', {}, [block('column', {}, [block('toggle')])])];

test('each page is counted once, by what it is and whether anything stands on it', async () => {
  const secret = [run('SECRET')];
  const { code, said } = await count(
    [
      // there with text: deep down, on the second page of the list, a kind that is not text, a cell, a file in a cell
      [(p) => `https://app.notion.com/p/SECRET-${p}?pvs=4`, { page: {}, kids: [...empty, block('toggle', {}, [para(''), block('toggle', { rich_text: [] }, [block('quote', { rich_text: secret })])])] }],
      [(p) => `https://made-up.notion.site/${p}/`, { page: {}, kids: [para(''), para(''), para('SECRET')] }],
      [(p) => `https://www.notion.so/${flat(id())}?v=1&p=${p}`, { page: {}, kids: [block('image', { type: 'external' })] }],
      [www, { page: { properties: { A: { type: 'rich_text', rich_text: secret } } }, kids: [] }],
      [www, { page: { properties: { A: { type: 'files', files: [{ name: 'SECRET' }] } } }, kids: [] }],
      // there without text: the title does not count
      [www, { page: { properties: { A: { type: 'title', title: secret }, B: { type: 'rich_text', rich_text: [{}] }, C: { type: 'rich_text' }, D: { type: 'files' } } }, kids: [...empty, block('code', { rich_text: [{}] })] }],
      [www, { page: {}, kids: [], status: 429, times: 2 }],
      // in the trash
      [www, { page: { in_trash: true }, kids: [para('SECRET')] }],
      [www, { page: { archived: true }, kids: [] }],
      [www, { page: { in_trash: true }, kids: [], status: 0, times: 2 }],
      [www, { page: { in_trash: true }, kids: empty }],
      // not found, not known: never "without text"
      [www, {}],
      [www, { page: {}, kids: 403 }],
      [www, { page: { in_trash: true }, kids: 500 }],
      [www, { status: 429, times: 1000 }],
      [www, { status: 0, times: 1000 }],
      [www, { status: 401, times: 1000, code: 'unauthorized' }],
    ],
    // Not pages of Notion, or no address at all.
    [{ Call: 'https://www.notion.so/help' }, { Call: `https://example.com/${flat(id())}` }, { Call: `https://notnotion.so/${flat(id())}` }, { Call: 'a word' }, { Call: null }, { Note: [run('x')] }],
  );
  assert.equal(said[0], 'pages of Notion that cells link to and that are not in the export: 17');
  assert.deepEqual(numbers(said), [5, 2, 1, 3, 1, 5]);
  assert.deepEqual([code, said[7]], [3, 'STOP: some of these pages hold text that is not in the export.']);
});

test('the end says whether anything can be lost', async () => {
  const nothing: Answer = { page: { in_trash: true }, kids: [] };
  const fine = await count([[www, nothing], [www, { page: {}, kids: empty }]]);
  assert.deepEqual([fine.code, numbers(fine.said), fine.said[7]], [0, [0, 1, 0, 1, 0, 0], 'Nothing is lost: none of these pages holds text.']);
  for (const open of [{}, { page: {}, kids: 403 }] as Answer[]) {
    const { code, said } = await count([[www, nothing], [www, open]]);
    assert.deepEqual([code, said[7]], [1, 'Not settled: see "not found" and "not known".']);
  }
});

test('a page that is in the export or linked twice is not asked for again, a row that is missing is passed over', async () => {
  const twice = `https://www.notion.so/${flat(id())}`;
  const { said, asked } = await count([], [{ Call: twice }, { Call: twice }, { Call: null }], (dir) => {
    const file = path.join(dir, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8')) as { rowIds: string[] };
    const last = path.join(dir, 'rows', `${manifest.rowIds[2]}.json`);
    const row = JSON.parse(fs.readFileSync(last, 'utf8')) as { page: { properties: Record<string, Json> } };
    row.page.properties.Call.url = `https://www.notion.so/${flat(manifest.rowIds[0])}`;
    fs.writeFileSync(last, JSON.stringify(row));
    fs.writeFileSync(file, JSON.stringify({ ...manifest, rowIds: [...manifest.rowIds, id(), 'no id'] }));
  });
  assert.deepEqual([said[0].split(': ')[1], asked.length], ['1', 1]);
});

test('without a key, a folder or an export it says so and asks nothing', async () => {
  const said: string[] = [];
  const go = (argv: string[], env = {}) => runLinkedPages(argv, env, { log: (l) => said.push(l), error: (l) => said.push(l) });
  assert.deepEqual([await go([]), await go(['--bundle']), await go(['--bundle', '/x', '--more']), await go(['--out', '/x'])], [2, 2, 2, 2]);
  assert.deepEqual([await go(['--bundle', '/x']), await go(['--bundle', '/nowhere'], { NOTION_TOKEN: KEY })], [1, 1]);
  assert.deepEqual(said.slice(4), ['failed: NOTION_TOKEN is not set', 'failed: there is no export in this folder that can be read']);
});

let starts = 0;
/** Starts the command itself, in this process, as `node notion-linked-pages-cli.ts <args>` does, with this key. */
async function command(args: string[], env: Record<string, string | undefined>) {
  const [{ argv, exitCode }, before] = [process, { ...process.env }];
  const said: string[] = [];
  const say = (line: string) => void said.push(line);
  const spies = [mock.method(console, 'log', say), mock.method(console, 'error', say)];
  try {
    process.argv = [argv[0], 'notion-linked-pages-cli.ts', ...args];
    for (const [name, value] of Object.entries(env)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    await import(`../scripts/notion-linked-pages-cli.ts?start=${++starts}`);
    return { code: process.exitCode, said };
  } finally {
    for (const spy of spies) spy.mock.restore();
    process.env = before;
    process.argv = argv;
    process.exitCode = exitCode;
  }
}

test('the command takes the folder and the key it is started with, and ends with the answer as its exit code', async () => {
  const NO_KEY = { NOTION_TOKEN: undefined };
  assert.deepEqual(await command([], NO_KEY), { code: 2, said: ['usage: notion-linked-pages-cli.ts --bundle <folder of the export>'] });
  assert.deepEqual(await command(['--bundle', 'nowhere'], NO_KEY), { code: 1, said: ['failed: NOTION_TOKEN is not set'] });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-linked-'));
  const pageId = id();
  write(dir, { dbs: [{ id: id(), name: 'Calls', columns: { Call: column('url') }, rows: [{ id: id(), cells: { Call: www(flat(pageId)) } }] }] });
  const keys: Array<string | undefined> = [];
  const server = http.createServer((req, res) => {
    keys.push(req.headers.authorization);
    const body = req.url!.includes('/pages/') ? { object: 'page', id: pageId, properties: {} } : { results: [{ ...para('SECRET'), has_children: false }], has_more: false };
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  try {
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const { code, said } = await command(['--bundle', dir], { NOTION_TOKEN: KEY, NOTION_API_URL: url });
    assert.equal(code, 3);
    assert.deepEqual(numbers(said), [1, 0, 0, 0, 0, 0]);
    assert.equal(said.at(-1), 'STOP: some of these pages hold text that is not in the export.');
    assert.deepEqual([...new Set(keys)], [`Bearer ${KEY}`]);
    assert.ok(!said.join('\n').includes('SECRET'));
  } finally {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
