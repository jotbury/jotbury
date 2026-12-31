// "From Notion" under attack: a Notion that answers with malice, and people who reach for each other's import.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { NotionImportStatus } from '@jotbury/shared';
import { buildApp } from '../src/app.ts';
import { notionImports } from '../src/notion-import/jobs.ts';

/** Made up on each run, so that it is nowhere on this computer except where the import takes it. */
const KEY = `ntn_${crypto.randomBytes(20).toString('hex')}`;
const PAGE = '3c000000-0000-4000-8000-000000000001';
const at = '2026-12-01T10:00:00.000Z';
const text = (t: string) => [{ type: 'text', plain_text: t }];
const page = (id: string, title: string) => ({
  object: 'page', id, created_time: at, last_edited_time: at, parent: { type: 'workspace' }, properties: { title: { id: 'title', type: 'title', title: text(title) } },
});
const list = (results: unknown[]) => ({ object: 'list', results, has_more: false, next_cursor: null });

type Answer = { status?: number; body: unknown } | 'hang';
let answer: (url: string) => Answer;
let processes = '';
const app = buildApp();
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-ni-attack-'));
const importDir = path.join(root, 'import');
const logged: string[] = [];
let server: http.Server;

interface Person { token: string; ws: string }
async function person(label: string): Promise<Person> {
  const res = await app.inject({ method: 'POST', url: '/auth/register', payload: { email: `na-${label}-${Date.now()}@example.com`, password: 'password123', name: label } });
  const token = (res.json() as { accessToken: string }).accessToken;
  const spaces = await app.inject({ method: 'GET', url: '/workspaces', headers: { authorization: `Bearer ${token}` } });
  return { token, ws: (spaces.json() as Array<{ id: string }>)[0]!.id };
}
const call = (p: Person, method: 'GET' | 'POST' | 'DELETE', rest = '', payload?: object, ws = p.ws) =>
  app.inject({ method, url: `/workspaces/${ws}/notion-import${rest}`, headers: { authorization: `Bearer ${p.token}` }, ...(payload ? { payload } : {}) });
async function until(p: Person, ...steps: string[]): Promise<NotionImportStatus> {
  for (const end = Date.now() + 20_000; Date.now() < end; await new Promise((ok) => setTimeout(ok, 50))) {
    const res = await call(p, 'GET');
    assert.ok(!res.body.includes(KEY), 'no answer holds the key');
    const s = res.json() as NotionImportStatus;
    if (steps.includes(s.step)) return s;
  }
  throw new Error(`never came to ${steps.join(' or ')}`);
}

before(async () => {
  Object.assign(process.env, { IMAGE_DIR: path.join(root, 'images'), FILE_DIR: path.join(root, 'files'), NOTION_IMPORT_DIR: importDir });
  server = http.createServer((req, res) => {
    // What everybody on this computer can see of the processes, while one of them uses the key.
    processes ||= execFileSync('ps', ['-axww', '-o', 'command']).toString();
    const a = answer(req.url!);
    if (a !== 'hang') res.writeHead(a.status ?? 200, { 'content-type': 'application/json' }).end(JSON.stringify(a.body));
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  process.env.NOTION_API_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const stream of ['log', 'warn', 'error', 'info'] as const) {
    const was = console[stream];
    console[stream] = (...a: unknown[]) => { logged.push(a.map(String).join(' ')); was(...a); };
  }
  await app.ready();
});
after(async () => {
  await notionImports.closeAll();
  server.closeAllConnections();
  server.close();
  await app.close();
  delete process.env.NOTION_API_URL;
  delete process.env.NOTION_IMPORT_DIR;
  fs.rmSync(root, { recursive: true, force: true });
});

test('an error of Notion that repeats the key does not carry it anywhere', async () => {
  const p = await person('echo');
  answer = () => ({ status: 400, body: { code: KEY, message: `your key ${KEY}` } });
  await call(p, 'POST', '', { key: KEY });
  assert.deepEqual(await until(p, 'failed'), { job: (await until(p, 'failed')).job, step: 'failed', during: 'listing', code: 'failed' });

  answer = (url) => (url.includes('search') ? { body: list([page(PAGE, 'Fake')]) } : { status: 400, body: { code: KEY, message: KEY } });
  await call(p, 'POST', '', { key: KEY });
  const { job } = await until(p, 'choose');
  await call(p, 'POST', '/read', { job, ids: [PAGE] });
  const s = await until(p, 'failed');
  assert.ok(s.step === 'failed' && s.code === 'nothing_read');
  assert.ok(processes.includes('notion-import/worker.ts'), 'the process was seen');
  assert.ok(!processes.includes(KEY), 'and its key was not');
  assert.ok(logged.some((l) => l.includes('notion import')));
  assert.ok(!logged.join('\n').includes(KEY));
});

test('an id that is a path writes nothing outside, and an address in an answer is not followed', async () => {
  const p = await person('path');
  const evil = '../../../escaped';
  let elsewhere = 0;
  const other = http.createServer((_, res) => { elsewhere++; res.end('{}'); });
  await new Promise<void>((ok) => other.listen(0, '127.0.0.1', ok));
  const inside = `http://127.0.0.1:${(other.address() as AddressInfo).port}/secret.png`;
  answer = (url) => {
    if (url.includes('search')) return { body: list([page(PAGE, '<img src=x onerror=alert(1)>'), page(evil, 'Evil')]) };
    if (url.includes('/children')) return { body: list([
      { object: 'block', id: evil, type: 'child_page', child_page: { title: 'x' } },
      { object: 'block', id: 'i', type: 'image', image: { type: 'file', file: { url: inside } } },
    ]) };
    return { body: page(PAGE, '<img src=x onerror=alert(1)>') };
  };
  await call(p, 'POST', '', { key: KEY });
  const { job } = await until(p, 'choose', 'failed');
  assert.equal((await call(p, 'POST', '/read', { job, ids: ['../../etc'] })).statusCode, 400, 'only what was listed');
  await call(p, 'POST', '/read', { job, ids: [PAGE, evil] });
  await until(p, 'preview', 'failed');
  const all = fs.readdirSync(root, { recursive: true }).map(String);
  assert.deepEqual(all.filter((f) => f.includes('escaped')), []);
  assert.ok(!fs.existsSync(path.join(root, '..', 'escaped.json')));
  assert.equal(elsewhere, 0, 'an address on this computer is not asked');
  other.close();
  await call(p, 'DELETE', `?job=${job}`);
});

test('nobody sees, moves on or ends the import of somebody else, and many calls at once start one', async () => {
  const [a, b] = [await person('a'), await person('b')];
  answer = () => 'hang';
  const starts = await Promise.all(Array.from({ length: 5 }, () => call(a, 'POST', '', { key: KEY })));
  assert.deepEqual(starts.map((r) => r.statusCode).sort(), [200, 409, 409, 409, 409]);
  const { job } = (await call(a, 'GET')).json() as NotionImportStatus;
  assert.equal(((await call(b, 'GET')).json() as NotionImportStatus).step, 'none');
  for (const ws of [a.ws, b.ws]) {
    assert.equal((await call(b, 'DELETE', `?job=${job}`, undefined, ws)).statusCode, 409);
    assert.equal((await call(b, 'POST', '/start', { job }, ws)).statusCode, ws === a.ws ? 404 : 409);
  }
  assert.equal((await call(b, 'GET', '', undefined, a.ws)).statusCode, 404);
  assert.equal((await until(a, 'listing')).job, job);
  assert.equal((await call(a, 'DELETE', `?job=${job}`)).statusCode, 200);
});

test('a table of which only the name can be read is a failure, not an empty preview', async () => {
  const p = await person('empty');
  const table = { object: 'database', id: PAGE, created_time: at, last_edited_time: at, title: text('Fake table'), parent: { type: 'workspace' }, properties: { Name: { id: 'title', name: 'Name', type: 'title', title: {} } } };
  answer = (url) => (url.includes('search') ? { body: list([table]) } : url.includes('query') ? { status: 403, body: { code: 'restricted_resource', message: 'no' } } : { body: table });
  await call(p, 'POST', '', { key: KEY });
  const { job } = await until(p, 'choose');
  await call(p, 'POST', '/read', { job, ids: [PAGE] });
  const s = await until(p, 'preview', 'failed');
  assert.ok(s.step === 'failed' && s.code === 'nothing_read');
});
