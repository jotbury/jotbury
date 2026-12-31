// End-to-end "From Notion" routes test using real forked workers and a fake Notion HTTP server.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { NotionImportStatus } from '@jotbury/shared';
import { buildApp } from '../src/app.ts';
import { listPages } from '../src/pages/service.ts';
import { createApiToken } from '../src/tokens/service.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';
import { NotionImports, notionImports, type WorkerHandle } from '../src/notion-import/jobs.ts';

const PAGE = '3a000000-0000-4000-8000-000000000001';
const DB = '3a000000-0000-4000-8000-000000000002';
const ROWS = ['3a000000-0000-4000-8000-000000000003', '3a000000-0000-4000-8000-000000000004'];
const FAKE_KEY = 'ntn_fake_screen_test_key_1234567890';
const at = '2026-12-01T10:00:00.000Z';
const text = (t: string) => [{ type: 'text', plain_text: t }];
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

const app = buildApp();
let server: http.Server;
let apiUrl: string;
let root: string;
let importDir: string;
let ownerId: string;
let ownerToken: string;
let workspaceId: string;
let viewerToken: string;
let viewerId: string;
let strangerToken: string;
let apiToken: string;

const picture = (n: number) => ({
  object: 'block',
  id: `pic${n}`,
  type: 'image',
  image: { type: 'file', file: { url: `${apiUrl}/files/${n}.png` } },
});
const page = () => ({
  object: 'page',
  id: PAGE,
  created_time: at,
  last_edited_time: at,
  icon: { type: 'emoji', emoji: '📝' },
  parent: { type: 'workspace' },
  properties: { title: { id: 'title', type: 'title', title: text('Fake home') } },
});
const db = () => ({
  object: 'database',
  id: DB,
  created_time: at,
  last_edited_time: at,
  title: text('Fake list'),
  parent: { type: 'page_id', page_id: PAGE },
  properties: { Name: { id: 'title', name: 'Name', type: 'title', title: {} } },
});
const row = (id: string) => ({
  ...page(),
  id,
  parent: { type: 'database_id', database_id: DB },
  properties: { Name: { id: 'title', type: 'title', title: text(`Row ${id.at(-1)}`) } },
});
const list = (results: unknown[]) => ({ object: 'list', results, has_more: false, next_cursor: null });

async function registerUser(label: string) {
  const email = `ni-${label}-${Date.now()}@example.com`;
  const res = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `Fake ${label}` },
  });
  const body = res.json() as { accessToken: string; user: { id: string; credentialVersion: number } };
  return { email, token: body.accessToken, userId: body.user.id, cv: body.user.credentialVersion ?? 0 };
}

function filesContaining(dir: string, needle: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const hits: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) hits.push(...filesContaining(full, needle));
    else if (fs.readFileSync(full).includes(needle)) hits.push(full);
  }
  return hits;
}

async function pollUntil(
  predicate: (s: NotionImportStatus) => boolean,
  timeoutMs = 15_000,
): Promise<NotionImportStatus> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await app.inject({
      method: 'GET',
      url: `/workspaces/${workspaceId}/notion-import`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.body.includes(FAKE_KEY), false);
    const body = res.json() as NotionImportStatus;
    if (predicate(body)) return body;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('timed out waiting for notion import step');
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-ni-screen-'));
  importDir = path.join(root, 'import');
  process.env.IMAGE_DIR = path.join(root, 'images');
  process.env.FILE_DIR = path.join(root, 'files');
  process.env.NOTION_IMPORT_DIR = importDir;

  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const url = req.url!.split('?')[0]!;
      if (url.startsWith('/files/')) return void res.writeHead(200, { 'content-type': 'image/png' }).end(PNG);
      const send = (value: unknown, status = 200) =>
        void res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
      if (url === '/v1/search') return send(list([page(), db(), row(ROWS[0]!)]));
      if (url === `/v1/databases/${DB}`) return send(db());
      if (url === `/v1/databases/${DB}/query`) {
        const asked = JSON.parse(body) as { page_size: number };
        return send(list(ROWS.slice(0, asked.page_size).map(row)));
      }
      if (url === `/v1/pages/${PAGE}`) return send(page());
      if (url === `/v1/blocks/${PAGE}/children`) {
        return send(list([picture(1), { object: 'block', id: DB, type: 'child_database', child_database: { title: 'Fake list' } }]));
      }
      if (url.endsWith('/children')) {
        return send(list([{ object: 'block', id: 'p', type: 'paragraph', paragraph: { rich_text: text('Words') } }]));
      }
      return send({ code: 'object_not_found', message: 'no' }, 404);
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.NOTION_API_URL = apiUrl;

  await app.ready();
  const owner = await registerUser('owner');
  ownerId = owner.userId;
  ownerToken = owner.token;
  const wsRes = await app.inject({
    method: 'GET',
    url: '/workspaces',
    headers: { authorization: `Bearer ${ownerToken}` },
  });
  workspaceId = (wsRes.json() as Array<{ id: string }>)[0]!.id;

  const viewer = await registerUser('viewer');
  viewerToken = viewer.token;
  viewerId = viewer.userId;
  const invite = await app.inject({
    method: 'POST',
    url: '/invites',
    headers: { authorization: `Bearer ${ownerToken}` },
    payload: { workspaceId, email: viewer.email, role: 'viewer' },
  });
  const accepted = await app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: { authorization: `Bearer ${viewerToken}` },
    payload: { token: await mailedInviteToken(invite) },
  });
  assert.equal(accepted.statusCode, 200);

  const stranger = await registerUser('stranger');
  strangerToken = stranger.token;

  const createdToken = await createApiToken(
    ownerId,
    workspaceId,
    { name: 'test-token', scopes: ['pages:read'], expiresInDays: 7 },
    { credentialVersion: owner.cv },
  );
  apiToken = createdToken.token;
});

after(async () => {
  await notionImports.closeAll();
  server.close();
  await app.close();
  delete process.env.NOTION_API_URL;
  delete process.env.NOTION_IMPORT_DIR;
  fs.rmSync(root, { recursive: true, force: true });
});

test('access checks: viewer gets 403, stranger gets 404, API token gets 403, invalid inputs omit details', async () => {
  const base = `/workspaces/${workspaceId}/notion-import`;
  const routes = [
    { method: 'GET', url: base },
    { method: 'POST', url: base, payload: { key: FAKE_KEY } },
    { method: 'POST', url: `${base}/read`, payload: { job: 'j', ids: [PAGE] } },
    { method: 'POST', url: `${base}/start`, payload: { job: 'j' } },
  ] as const;
  const remove = { method: 'DELETE', url: `${base}?job=j` } as const;
  for (const [token, status] of [[viewerToken, 403], [strangerToken, 404], [apiToken, 403]] as const) {
    for (const route of routes) {
      const res = await app.inject({ ...route, headers: { authorization: `Bearer ${token}` } });
      assert.equal(res.statusCode, status, `${route.method} ${route.url}`);
    }
  }
  for (const route of [...routes, remove]) assert.equal((await app.inject(route)).statusCode, 401, `${route.method} ${route.url}`);
  assert.equal((await app.inject({ ...remove, headers: { authorization: `Bearer ${apiToken}` } })).statusCode, 403);
  assert.equal((await app.inject({ ...remove, headers: { authorization: `Bearer ${viewerToken}` } })).statusCode, 409, 'no import of theirs');

  const badKey = 'too short bad';
  const badKeyRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/notion-import`,
    headers: { authorization: `Bearer ${ownerToken}` },
    payload: { key: badKey },
  });
  assert.equal(badKeyRes.statusCode, 400);
  assert.deepEqual(badKeyRes.json(), { error: 'invalid key' });
  assert.equal(badKeyRes.body.includes(badKey), false);

  const badIdsRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/notion-import/read`,
    headers: { authorization: `Bearer ${ownerToken}` },
    payload: { job: 'j', ids: [] },
  });
  assert.equal(badIdsRes.statusCode, 400);
  assert.deepEqual(badIdsRes.json(), { error: 'invalid ids' });
});

async function runWholeImport() {
  const connectRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/notion-import`,
    headers: { authorization: `Bearer ${ownerToken}` },
    payload: { key: FAKE_KEY },
  });
  assert.equal(connectRes.statusCode, 200);
  assert.equal(connectRes.headers['cache-control'], 'no-store');
  assert.equal(connectRes.body.includes(FAKE_KEY), false);

  const chosen = await pollUntil((s) => s.step === 'choose' || s.step === 'failed');
  assert.equal(chosen.step, 'choose');
  if (chosen.step === 'choose') {
    assert.equal(chosen.items.length, 2); // row is filtered out
    const dbItem = chosen.items.find((i) => i.id === DB);
    assert.equal(dbItem?.kind, 'table');
    assert.equal(dbItem?.parentId, PAGE);
  }

  const readRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/notion-import/read`,
    headers: { authorization: `Bearer ${ownerToken}` },
    payload: { job: chosen.job, ids: [PAGE] },
  });
  assert.equal(readRes.statusCode, 200);
  assert.equal(readRes.body.includes(FAKE_KEY), false);

  const preview = await pollUntil((s) => s.step === 'preview' || s.step === 'failed');
  assert.equal(preview.step, 'preview');
  if (preview.step === 'preview') {
    assert.equal(preview.counts.pages, 1);
    assert.equal(preview.counts.tables, 1);
    assert.equal(preview.counts.rows, 2);
  }
  assert.ok(filesContaining(importDir, 'Fake home').length > 0, 'this is where the files are');
  assert.deepEqual(filesContaining(importDir, FAKE_KEY), []);

  const startRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/notion-import/start`,
    headers: { authorization: `Bearer ${ownerToken}` },
    payload: { job: preview.job },
  });
  assert.equal(startRes.statusCode, 200);
  assert.equal(startRes.body.includes(FAKE_KEY), false);

  const done = await pollUntil((s) => s.step === 'done' || s.step === 'failed');
  assert.equal(done.step, 'done');
  if (done.step === 'done') {
    assert.equal(done.counts.pages, 1);
    assert.equal(done.counts.tables, 1);
    assert.equal(done.counts.rows, 2);
    assert.equal(done.links.length, 1);
    assert.equal(done.links[0]!.title, 'Fake home');
  }
  // Wait briefly for worker exit handler to remove the folder.
  const deadline = Date.now() + 5_000;
  while (fs.existsSync(importDir) && fs.readdirSync(importDir).length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(fs.existsSync(importDir) ? fs.readdirSync(importDir).length : 0, 0);
}

test('runs full import twice, creating two private copies and leaving no folder or key behind', async () => {
  await runWholeImport();
  await runWholeImport();

  const homes = (await listPages(ownerId, workspaceId)).filter((p) => p.title === 'Fake home');
  assert.equal(homes.length, 2);
  assert.ok(homes.every((p) => p.visibility === 'private'));
});

test('somebody who does not run the workspace any more: the database is asked, and the import is stopped', async () => {
  const told: unknown[] = [];
  let say: Parameters<WorkerHandle['onMessage']>[0] = () => {};
  let end: () => void = () => {};
  const startWorker = (): WorkerHandle => ({
    send: (m) => void told.push(m), kill: () => end(), onMessage: (cb) => void (say = cb), onExit: (cb) => void (end = () => cb(0, null)),
  });
  const imports = new NotionImports({ startWorker, limits: { roleCheckMs: 20 } });
  const { job } = imports.connect(viewerId, workspaceId, FAKE_KEY);
  say({ status: { job: '', step: 'choose', items: [{ id: PAGE, kind: 'page', title: 'x', icon: null, parentId: null }] } });
  end();
  imports.read(viewerId, workspaceId, job, [PAGE]);
  say({ status: { job: '', step: 'preview', counts: { pages: 1, tables: 0, rows: 0, files: 0 }, notes: [], missed: [], missedMore: 0 } });
  end();
  imports.start(viewerId, workspaceId, job);
  for (const until = Date.now() + 5_000; imports.status(viewerId, workspaceId).step === 'importing' && Date.now() < until; ) await new Promise((ok) => setTimeout(ok, 10));
  assert.deepEqual(imports.status(viewerId, workspaceId), { job, step: 'failed', during: 'importing', code: 'stopped' });
  assert.equal(told.at(-1), 'stop');
  await imports.closeAll();
});
