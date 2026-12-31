// Remaining cutover coverage: error mapping on /v1 and MCP, connection guards behind write-only tokens,
// and a fault-injection sweep proving the Notion migrator never swallows a database failure. Fake data only.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { resetBadTokenLimiter } from '../src/tokens/auth.ts';
import { ForbiddenError, NotFoundError } from '../src/permissions.ts';
import { BadRequestError, ConflictError, createDatabase, createProperty } from '../src/databases/service.ts';
import { ConnectionScopeError } from '../src/connections/service.ts';
import { checkRowConnectionScope, resolveFilterAndSorts } from '../src/databases/v1-helpers.ts';
import { detectDroppedContent, hasImportFailures } from '../src/migrate/import.ts';
import { mapNotionBlocks, mapRichTextArray, type BlockMapContext } from '../src/migrate/blocks-map.ts';
import { exportNotionBundle } from '../src/migrate/export.ts';
import type { IdMapFile } from '../src/migrate/types.ts';
import { importNotionBundle } from './helpers/whole-bundle.ts';

type App = ReturnType<typeof buildApp>;
type Json = Record<string, any>;

let app: App;
let superC: pg.Client;
let tmp: string;
let jwt: string;
let userId: string;
let email: string;
let ws: string;
const saved: Record<string, string | undefined> = {};

function pgConfig(url: string): pg.ConnectionConfig {
  const u = new URL(url);
  const cfg: pg.ConnectionConfig = {
    user: u.username,
    database: u.pathname.replace(/^\//, ''),
    host: u.hostname,
  };
  if (u.port) cfg.port = Number(u.port);
  if (u.password) cfg.password = u.password;
  return cfg;
}

const SUPER_CFG: pg.ConnectionConfig = process.env.DATABASE_URL
  ? pgConfig(process.env.DATABASE_URL)
  : { host: '/tmp', user: 'postgres', database: 'notion_test' };

const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-gaps-'));
  for (const k of ['IMAGE_DIR', 'FILE_DIR', 'WEBHOOK_SECRET_KEY']) saved[k] = process.env[k];
  process.env.IMAGE_DIR = path.join(tmp, 'img');
  process.env.FILE_DIR = path.join(tmp, 'file');
  process.env.WEBHOOK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
  await app.ready();
  email = `gaps-${crypto.randomUUID()}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: 'Gaps Owner' },
  });
  assert.equal(reg.statusCode, 200, reg.body);
  jwt = reg.json().accessToken;
  userId = reg.json().user.id;
  ws = (await app.inject({ method: 'GET', url: '/workspaces', headers: bearer(jwt) })).json()[0].id;
});

after(async () => {
  resetBadTokenLimiter();
  await app.close();
  await superC.end();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Run `fn` with app-role transactions number `from`..`to` (1-based) rejecting with `err`. Returns the count seen. */
async function withTxFault(from: number, to: number, err: unknown, fn: () => Promise<void>): Promise<number> {
  const orig = appUserPrisma.$transaction;
  let n = 0;
  appUserPrisma.$transaction = ((...args: unknown[]) => {
    n++;
    if (n >= from && n <= to) return Promise.reject(err);
    return (orig as any).apply(appUserPrisma, args);
  }) as typeof orig;
  try {
    await fn();
  } finally {
    appUserPrisma.$transaction = orig;
  }
  return n;
}

async function mint(scopes: string[]): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${ws}/tokens`,
    headers: bearer(jwt),
    payload: { name: 'gaps', scopes },
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json().token;
}

async function mcp(token: string, name: string, args: Json = {}): Promise<{ isError?: boolean; text: string }> {
  const res = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: { ...bearer(token), accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  });
  assert.equal(res.statusCode, 200, res.body);
  const body = res.body.trim();
  const rpc = JSON.parse(body.startsWith('{') ? body : body.split('\n').filter((l) => l.startsWith('data:')).at(-1)!.slice(5));
  return { isError: rpc.result.isError, text: rpc.result.content[0].text };
}

async function fixture() {
  const db = (await createDatabase(userId, ws, { name: 'Gap DB' })) as { id: string; pageId: string };
  await createProperty(userId, db.id, { name: 'Notes', type: 'text', config: {} });
  const tok = await mint(['databases:read', 'databases:write']);
  const res = await app.inject({
    method: 'POST',
    url: `/v1/databases/${db.id}/rows`,
    headers: bearer(tok),
    payload: { title: 'Row' },
  });
  assert.equal(res.statusCode, 201, res.body);
  return { db, rowId: res.json().row.id as string, tok };
}

test('/v1 database and row routes map service errors to status codes', async () => {
  const { db, rowId, tok } = await fixture();
  const boom = () => new Error('boom');
  const routes: Array<[string, string, Json | undefined, Array<[() => unknown, number]>]> = [
    ['GET', '/v1/databases', undefined, [[() => new NotFoundError(), 404], [boom, 500]]],
    ['GET', `/v1/databases/${db.id}`, undefined, [[boom, 500]]],
    ['POST', `/v1/databases/${db.id}/query`, {}, [[() => new ForbiddenError(), 403], [boom, 500]]],
    [
      'POST',
      `/v1/databases/${db.id}/rows`,
      { title: 'x' },
      [
        [() => new ForbiddenError(), 403],
        [() => new ConflictError('dup'), 409],
        [() => new BadRequestError('bad'), 400],
        [() => new ConnectionScopeError('scope'), 403],
        [boom, 500],
      ],
    ],
    ['POST', `/v1/databases/${db.id}/properties`, { name: 'P', type: 'text' }, [[() => new ForbiddenError(), 403], [boom, 500]]],
    ['GET', `/v1/rows/${rowId}`, undefined, [[boom, 500]]],
    [
      'PATCH',
      `/v1/rows/${rowId}`,
      { title: 'y' },
      [[() => new ForbiddenError(), 403], [() => new BadRequestError('bad'), 400], [() => new ConnectionScopeError('s'), 403], [boom, 500]],
    ],
    ['DELETE', `/v1/rows/${rowId}`, undefined, [[() => new ForbiddenError(), 403], [boom, 500]]],
  ];
  for (const [method, url, payload, cases] of routes) {
    for (const [make, status] of cases) {
      // Everything after the verification of the token fails. A route that takes a whole page verifies it twice: before it
      // reads the body and after.
      const verifications = method === 'POST' && url.endsWith('/rows') ? 2 : 1;
      await withTxFault(verifications + 1, Infinity, make(), async () => {
        const res = await app.inject({ method: method as 'GET', url, headers: bearer(tok), payload });
        assert.equal(res.statusCode, status, `${method} ${url} -> ${res.body}`);
      });
    }
  }
});

test('/v1 row writes accept a missing body and a title-only or values-only patch', async () => {
  const { db, rowId, tok } = await fixture();
  const send = async (method: 'POST' | 'PATCH', url: string, payload?: Json) =>
    (await app.inject({ method, url, headers: bearer(tok), payload })).statusCode;
  assert.equal(await send('POST', `/v1/databases/${db.id}/query`), 200);
  assert.equal(await send('POST', `/v1/databases/${db.id}/rows`), 201);
  assert.equal(await send('POST', `/v1/databases/${db.id}/properties`), 400);
  assert.equal(await send('PATCH', `/v1/rows/${rowId}`), 200);
  assert.equal(await send('PATCH', `/v1/rows/${rowId}`, { title: 't' }), 200);
  assert.equal(await send('PATCH', `/v1/rows/${rowId}`, { values: { Notes: 'n' } }), 200);
});

test('MCP database tools map service errors to safe messages', async () => {
  const { db, rowId } = await fixture();
  const read = await mint(['databases:read']);
  const write = await mint(['databases:write']);
  const calls: Array<[string, string, Json, string, string]> = [
    [read, 'list_databases', {}, 'Workspace not found.', 'Failed to list databases.'],
    [read, 'get_database', { databaseId: db.id }, 'Database not found.', 'Failed to get database.'],
    [read, 'query_database', { databaseId: db.id }, 'Database not found.', 'Failed to query database.'],
    [write, 'create_row', { databaseId: db.id }, 'Database not found.', 'Failed to create row.'],
    [write, 'update_row', { rowId }, 'Row not found.', 'Failed to update row.'],
  ];
  for (const [token, name, args, missing, generic] of calls) {
    for (const [err, text] of [
      [new NotFoundError(), missing],
      [new ForbiddenError(), 'Forbidden.'],
      [new Error('secret detail'), generic],
    ] as Array<[Error, string]>) {
      await withTxFault(2, Infinity, err, async () => {
        const out = await mcp(token, name, args);
        assert.deepEqual(out, { isError: true, text }, `${name} ${err.message}`);
      });
    }
  }
});

test('MCP write tools still enforce connection level and page scope for a write-only connection token', async () => {
  const { db, rowId } = await fixture();
  const inside = await app.inject({ method: 'POST', url: `/workspaces/${ws}/pages`, headers: bearer(jwt), payload: { title: 'Root' } });
  const make = async (level: string) => {
    const res = await app.inject({
      method: 'POST',
      url: `/workspaces/${ws}/connections`,
      headers: bearer(jwt),
      payload: { kind: 'custom', name: `c-${level}`, level, scope: 'pages', pageIds: [inside.json().id] },
    });
    assert.equal(res.statusCode, 201, res.body);
    // Connections never mint write-only tokens; force one to exercise the second line of defence.
    await superC.query(`UPDATE api_tokens SET scopes = ARRAY['databases:write'] WHERE id = (SELECT token_id FROM connections WHERE id = $1)`, [res.json().id]);
    return res.json().token as string;
  };
  const reader = await make('read');
  assert.equal((await mcp(reader, 'create_row', { databaseId: db.id })).text, 'Connection level does not allow creating rows.');
  assert.equal((await mcp(reader, 'update_row', { rowId })).text, 'Connection level does not allow updating rows.');

  const editor = await make('edit');
  assert.equal((await mcp(editor, 'create_row', { databaseId: db.id })).text, 'Database is outside connection scope.');
  assert.equal((await mcp(editor, 'update_row', { rowId })).text, 'Row is outside connection scope.');
  assert.equal((await mcp(editor, 'create_row', { databaseId: crypto.randomUUID() })).text, 'Database not found.');
  assert.equal((await mcp(editor, 'update_row', { rowId: crypto.randomUUID() })).text, 'Row not found.');

  // Move the database inside the scope: writes work, and computed properties stay unwritable.
  await superC.query('UPDATE pages SET parent_id = $1 WHERE id = $2', [inside.json().id, db.pageId]);
  await createProperty(userId, db.id, { name: 'Sum', type: 'formula', config: { expression: '1 + 1' } });
  const made = await mcp(editor, 'create_row', { databaseId: db.id, values: { Notes: 'ok' } });
  assert.equal(made.isError, undefined, made.text);
  const madeId = JSON.parse(made.text).row.id;
  assert.equal((await mcp(editor, 'update_row', { rowId: madeId, values: { Notes: 'ok2' } })).isError, undefined);
  // By name the computed value is skipped silently (an MCP write key may not learn the schema); by id it is refused.
  assert.equal((await mcp(editor, 'update_row', { rowId: madeId, values: { Sum: 1 } })).isError, undefined);
  const sumId = (await superC.query(`SELECT id FROM database_properties WHERE database_id = $1 AND name = 'Sum'`, [db.id])).rows[0].id;
  assert.match((await mcp(editor, 'update_row', { rowId: madeId, values: { [sumId]: 1 } })).text, /cannot write to formula/);
});

test('row scope check reports not_found when the row points at a database outside the workspace', async () => {
  const { rowId } = await fixture();
  const conn = { scope: 'pages', createdBy: userId, workspaceId: ws, pageIds: [] } as any;
  const orig = appUserPrisma.$transaction;
  appUserPrisma.$transaction = ((fn: (tx: any) => unknown) =>
    (orig as any).call(appUserPrisma, (tx: any) =>
      fn({ $executeRawUnsafe: tx.$executeRawUnsafe.bind(tx), page: tx.page, database: { findFirst: async () => null } }),
    )) as typeof orig;
  try {
    assert.equal(await checkRowConnectionScope(conn, rowId), 'not_found');
  } finally {
    appUserPrisma.$transaction = orig;
  }
  const pid = crypto.randomUUID();
  const props = [{ id: pid, name: 'Score', type: 'number', config: {} }];
  assert.throws(() => resolveFilterAndSorts(undefined, 'nope', props), /sorts must be an array/);
  assert.throws(() => resolveFilterAndSorts(undefined, [{ propertyId: pid, direction: 'sideways' }], props), BadRequestError);
  assert.equal(resolveFilterAndSorts(undefined, [{ propertyId: pid, direction: 'asc' }], props).sorts?.length, 1);
  assert.deepEqual(resolveFilterAndSorts(undefined, [{ property: 'Score', direction: 'asc' }], props).sorts, [
    { propertyId: pid, direction: 'asc' },
  ]);
});

test('block mapping tolerates text-less rich text and one-column layouts', async () => {
  const ctx: BlockMapContext = {
    manifest: { version: 1, exportedAt: '', databaseIds: [], pageIds: [], rowIds: [], lastEdited: {}, files: {} },
    idMap: { version: 1, workspaceId: ws, importId: 'i', entries: {} },
    usersByNotionIdOrEmail: new Map(),
    syncedBlocks: new Map(),
    media: { uploadImage: async () => null, uploadFile: async () => null },
    warn: () => {},
    fileUrlKey: (u) => u,
  };
  assert.deepEqual(mapRichTextArray([{ type: 'text' }], ctx), []);
  const out = await mapNotionBlocks(
    [
      { object: 'block', id: 'c', type: 'code', code: { rich_text: [{ type: 'text' }] } },
      {
        object: 'block',
        id: 'l',
        type: 'column_list',
        column_list: {},
        children: [{ object: 'block', id: 'col', type: 'column', column: {}, children: [] }],
      },
    ] as any,
    ctx,
  );
  assert.ok(out.length >= 1);
  assert.equal(detectDroppedContent('{"type":"doc","content":[1,null,{}]}', '{"type":"doc"}'), false);
});

test('export records unusable file names and non-Notion errors', async () => {
  const out = fs.mkdtempSync(path.join(tmp, 'exp-'));
  const p1 = '11111111-1111-4111-8111-111111111111';
  const p2 = '22222222-2222-4222-8222-222222222222';
  let apiUrl = '';
  const page = (id: string, files: string[]) => ({
    object: 'page',
    id,
    created_time: '2026-12-01T00:00:00.000Z',
    last_edited_time: '2026-12-01T00:00:00.000Z',
    parent: { type: 'workspace', workspace: true },
    properties: {
      title: { id: 'title', type: 'title', title: [] },
      F: { id: 'f', type: 'files', files: files.map((url) => ({ type: 'file', file: { url } })) },
    },
  });
  const server = http.createServer((req, res) => {
    const url = req.url ?? '/';
    const json = (body: unknown, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url === `/v1/pages/${p1}`) return json(page(p1, [`${apiUrl}/%zz`]));
    if (url === `/v1/pages/${p2}`) return json({ object: 'page', id: p2 });
    if (url.includes('/children')) return json({ results: [], has_more: false, next_cursor: null });
    if (url === '/%zz') return res.end('x');
    return json({ code: 'object_not_found' }, 404);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  apiUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const res = await exportNotionBundle({ outDir: out, token: 'fake', apiUrl, only: [p1, p2], minIntervalMs: 0, retryBaseDelayMs: 0 });
    assert.equal(res.pagesExported, 1);
    assert.ok(res.failedIds.some((f) => f.id === p2 && f.code === 'EXPORT_ERROR'), JSON.stringify(res.failedIds));
    const manifest = JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'));
    assert.deepEqual(Object.values(manifest.files).map((f: any) => f.originalName), ['file']);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

// ---- Migrator ----

const T0 = '2026-12-01T00:00:00.000Z';
const T1 = '2026-12-02T00:00:00.000Z';
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

/** A small bundle that touches every importer phase. `edit` (0: none) bumps timestamps and changes options, each number to others. */
function writeBundle(dir: string, ids: Record<string, string>, edit: number): void {
  const at = edit ? T1 : T0;
  const { dbA, dbB, r1, r2, p1, p2, rb } = ids;
  const png = '11111111-1111-1111-1111-111111111111.png';
  const text = (t: string) => [{ type: 'text', plain_text: t }];
  const write = (sub: string, name: string, value: unknown) => {
    fs.mkdirSync(path.join(dir, sub), { recursive: true });
    fs.writeFileSync(path.join(dir, sub, name), Buffer.isBuffer(value) ? value : JSON.stringify(value));
  };
  write('', 'manifest.json', {
    version: 1,
    exportedAt: at,
    databaseIds: [dbA, dbB],
    pageIds: [p1, p2],
    rowIds: [r1, r2, rb],
    lastEdited: {},
    files: { 'https://example.com/a.png': { localName: png, originalName: 'a.png', mime: 'image/png', sizeBytes: PNG.length } },
  });
  write('files', png, PNG);
  const database = (id: string, properties: Json, rowIds: string[], extra: Json = {}) =>
    write('databases', `${id}.json`, {
      database: { object: 'database', id, created_time: T0, last_edited_time: at, title: [], parent: { type: 'workspace', workspace: true }, properties, ...extra },
      rowIds,
    });
  database(
    dbA,
    {
      Name: { id: 'title', name: 'Name', type: 'title' },
      Sel: {
        id: 'sel',
        type: 'select',
        select: { options: edit ? [{ name: 'A2', id: 'o1' }, { name: `New ${edit}` }] : [{ name: 'A', id: 'o1' }] },
      },
      Multi: { id: 'mul', type: 'multi_select', multi_select: edit ? { options: [{ name: 'M', color: 'red' }, { name: `N ${edit}` }] } : {} },
      Stat: {
        id: 'sta',
        type: 'status',
        status: edit
          ? { options: [{ name: 'Todo' }, { name: 'Done', id: 's2' }, { name: `Later ${edit}` }] }
          : { options: [{ name: 'Todo' }, { name: 'Done', id: 's2' }], groups: [{ name: 'Complete', option_ids: ['s2'] }, {}] },
      },
      Empty: { id: 'emp', type: 'select' },
      Bare: { id: 'bar', type: 'status' },
      [edit ? `Txt ${edit}` : 'Txt']: { id: 'txt', type: 'rich_text' },
      When: { id: 'dat', type: 'date' },
      Who: { id: 'who', type: 'people' },
      Who2: { id: 'wh2', type: 'people' },
      Made: { id: 'mad', type: 'created_time' },
      Rel: { id: 'rel', type: 'relation', relation: { database_id: dbB, type: 'dual_property', dual_property: { synced_property_id: 'back' } } },
      Count: { id: 'cnt', type: 'rollup', rollup: { relation_property_id: 'rel', function: 'count' } },
      Good: { id: 'f1', type: 'formula', formula: { expression: '1 + 1' } },
      Fallback: { id: 'f2', type: 'formula', formula: { expression: 'style("x", "bold")' } },
    },
    [r1, r2],
  );
  database(dbB, { Name: { id: 'title', name: 'Name', type: 'title' }, Back: { id: 'back', type: 'relation', relation: { database_id: dbA } } }, [rb]);
  const pageFile = (sub: string, id: string, parent: Json, properties: Json, blocks: unknown[]) =>
    write(sub, `${id}.json`, { page: { object: 'page', id, created_time: T0, last_edited_time: at, parent, properties }, blocks });
  const para = { object: 'block', id: 'b', type: 'paragraph', paragraph: { rich_text: text('body') } };
  const image = { object: 'block', id: 'i', type: 'image', image: { type: 'file', file: { url: 'https://example.com/a.png' } } };
  const rowParent = { type: 'database_id', database_id: dbA };
  pageFile('rows', r1, rowParent, {
    Name: { id: 'title', type: 'title', title: text('R1') },
    Sel: { id: 'sel', type: 'select', select: { name: edit ? 'A2' : 'A' } },
    Stat: { id: 'sta', type: 'status', status: { name: 'Done' } },
    [edit ? `Txt ${edit}` : 'Txt']: { id: 'txt', type: 'rich_text', rich_text: [{ type: 'text' }] },
    When: { id: 'dat', type: 'date', date: null },
    Who: { id: 'who', type: 'people', people: [{ id: 'u1' }] },
    Rel: { id: 'rel', type: 'relation', relation: [{ id: rb }] },
    Fallback: { id: 'f2', type: 'formula', formula: { type: 'string', string: `kept ${edit}` } },
    Who2: { id: 'wh2', type: 'people', people: [{ id: 'o', person: { email } }] },
  }, [para, image]);
  pageFile('rows', r2, rowParent, {
    When: { id: 'dat', type: 'date', date: { start: '2026-12-01', end: '2026-12-03' } },
    Who: { id: 'who', type: 'people', people: [{ id: 'u2', person: { email: 'nobody@example.com' } }, { id: 'u3', name: 'N' }] },
    Who2: { id: 'wh2', people: [{ id: 'z' }] },
    Fallback: { id: 'f2', type: 'formula', formula: { type: 'date', date: { start: new Date(Date.parse(T0) + edit * 1000).toISOString() } } },
  }, [para]);
  pageFile('rows', rb, { type: 'database_id', database_id: dbB }, {
    Name: { id: 'title', type: 'title', title: [{ type: 'text' }] },
  }, []);
  pageFile('pages', p1, { type: 'workspace', workspace: true }, {}, [para]);
  pageFile('pages', p2, { type: 'page_id', page_id: p1 }, {}, [para]);
}

const freshIds = () =>
  Object.fromEntries(['dbA', 'dbB', 'r1', 'r2', 'p1', 'p2', 'rb'].map((k) => [k, crypto.randomUUID()])) as Record<string, string>;

/** Puts an id map back that is older than the database, and its mark into the database as well: otherwise the import stops at once. */
const putBack = async (file: string, map: IdMapFile) => {
  fs.writeFileSync(file, JSON.stringify(map));
  await superC.query('UPDATE import_idempotency_keys SET request_hash = $1 WHERE key = $2', [map.mark, `notion-import:${map.importId}`]);
};
const run = (dir: string, dryRun = false) => importNotionBundle({ bundleDir: dir, workspaceId: ws, asUserId: userId, dryRun });

/** The lines of src that lead to this call: which piece of the importer asks for the transaction. */
function askedFrom(): string {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 50;
  const lines = new Error().stack!.split('\n').filter((l) => l.includes('/src/'));
  Error.stackTraceLimit = limit;
  return lines.join('\n');
}

test('migrator: a database failure at any point is reported or thrown, never swallowed (first run and rerun)', async () => {
  const ids = freshIds();
  const base = path.join(tmp, 'base');
  writeBundle(base, ids, 0);

  let faults = 0;
  const fault = () => {
    const code = `FAULT_${++faults}`;
    return faults % 2 ? Object.assign(new Error('boom'), { code }) : { code };
  };
  let edits = 0;
  const sweep = async (source: string) => {
    /** One import. `faultAt` is asked at every transaction (its place in the code, its number) for an error to fail it with. */
    const attempt = async (faultAt: (place: string, n: number) => unknown) => {
      const dir = fs.mkdtempSync(path.join(tmp, 'sweep-'));
      if (source) {
        fs.cpSync(source, dir, { recursive: true });
        // Each run here changes the same pages in Jotbury and throws its id map away. Without what the map says about Jotbury's own
        // edits, a map as new as this one makes the importer take them for untouched, so every run gets to the same places.
        const file = path.join(dir, 'idmap.json');
        const map = JSON.parse(fs.readFileSync(file, 'utf8')) as IdMapFile;
        for (const entry of Object.values(map.entries)) for (const key of ['jotburyStamp', 'jotburyWords', 'jotburySchemaHash', 'importedAt'] as const) delete entry[key];
        await putBack(file, map);
      }
      writeBundle(dir, source ? ids : freshIds(), source ? ++edits : 0);
      const seen: string[] = [];
      const orig = appUserPrisma.$transaction;
      appUserPrisma.$transaction = ((...args: unknown[]) => {
        const place = askedFrom();
        seen.push(place);
        const err = faultAt(place, seen.length);
        return err === undefined ? (orig as any).apply(appUserPrisma, args) : Promise.reject(err);
      }) as typeof orig;
      let warnings: Record<string, number> = {};
      try {
        const report = await run(dir);
        warnings = report.warningsByKind;
        const codes = report.failures.map((f) => f.code);
        return { seen, ended: false, failed: hasImportFailures(report), codes, warnings };
      } catch (err) {
        return { seen, ended: true, failed: true, codes: [(err as { code?: string }).code], warnings };
      } finally {
        appUserPrisma.$transaction = orig;
      }
    };
    const clean = await attempt(() => undefined);
    assert.equal(clean.failed, false, 'clean run must succeed');

    // How it works: one run fails every transaction whose place in the code is still open, each with a code of its own.
    // If the import goes on, all these codes must be in its report; a place is closed once all its transactions failed in
    // one run. If the import ends, its last failure ended it; each transaction of that place must then do so alone.
    const count = (places: string[], place: string) => places.filter((p) => p === place).length;
    const open = new Set(clean.seen);
    while (open.size > 0) {
      const failed: Array<{ place: string; code: string }> = [];
      const { ended, codes } = await attempt((place) => {
        if (!open.has(place)) return undefined;
        const err = fault();
        failed.push({ place, code: err.code });
        return err;
      });
      const places = failed.map((f) => f.place);
      const closed = ended ? places.slice(-1) : [...open].filter((place) => count(places, place) >= count(clean.seen, place));
      assert.notEqual(closed.length, 0, `transactions that no run reaches:\n${[...open].join('\n\n')}`);
      if (!ended) assert.deepEqual(failed.filter(({ code }) => !codes.includes(code)), [], 'failures that went unreported');
      for (let turn = 1; ended && turn <= count(clean.seen, closed[0]); turn++) {
        const err = fault();
        let n = 0;
        const alone = await attempt((place) => (place === closed[0] && ++n === turn ? err : undefined));
        assert.deepEqual([alone.ended, alone.codes], [true, [err.code]], `number ${turn} did not end the import:\n${closed[0]}`);
      }
      for (const place of closed) open.delete(place);
    }

    // One failure in an import that is fine otherwise: what needs the missing database or row is left out. And a failure
    // without a code is reported, as is one that is no error at all.
    if (source) return;
    for (const [asked, err, code, targetMissing] of [
      ['createDatabase', new Error('boom'), 'Error', 1],
      ['createRow', 'non-error', 'IMPORT_ERROR', undefined],
    ] as const) {
      const last = clean.seen.map((place) => place.includes(asked)).lastIndexOf(true) + 1;
      const { codes, warnings } = await attempt((_place, n) => (n === last ? err : undefined));
      assert.deepEqual([codes, warnings.relation_target_missing], [[code], targetMissing], asked);
    }
  };

  await sweep('');
  // Twice: the column that was made along with a relation gets the name it has in Notion with the second one.
  for (let i = 0; i < 2; i++) assert.deepEqual((await run(base)).failures, []);
  await sweep(base);
  await putBack(path.join(base, 'idmap.json'), JSON.parse(fs.readFileSync(path.join(base, 'idmap.json'), 'utf8')));
  const second = await run(base);
  assert.deepEqual(second.failures, []);
});

test('migrator: tampered idmaps, dry-run reruns and path races are refused or reported', async () => {
  const ids = freshIds();
  const dir = path.join(tmp, 'tamper');
  writeBundle(dir, ids, 0);
  const idMapPath = path.join(dir, 'idmap.json');

  fs.writeFileSync(idMapPath, '{}');
  assert.deepEqual((await run(dir)).failures, []);
  const good = JSON.parse(fs.readFileSync(idMapPath, 'utf8'));
  assert.equal((await run(dir, true)).failures.length, 0);

  writeBundle(dir, ids, 1);
  for (const key of [ids.p1!, ids.r1!, `${ids.dbA}:sel`, `${ids.dbA}:mad:notion_ts`, `${ids.dbA}:rel`]) {
    const map = structuredClone(good);
    assert.ok(map.entries[key], key);
    map.entries[key].kind = 'bogus';
    await putBack(idMapPath, map);
    const report = await run(dir);
    assert.ok(report.failures.some((f) => f.code !== ''), key);
    assert.equal(hasImportFailures(report), true, key);
  }
  for (const key of [ids.dbA!, ids.dbB!]) {
    const map = structuredClone(good);
    map.entries[key].kind = 'bogus';
    await putBack(idMapPath, map);
    assert.equal(hasImportFailures(await run(dir)), true, key);
  }

  // Stored options that lost their list or their status group are rebuilt, not crashed on.
  await putBack(idMapPath, good);
  const propId = (key: string) => good.entries[key].jotburyId;
  await superC.query(`UPDATE database_properties SET config = '{}' WHERE id = $1`, [propId(`${ids.dbA}:sel`)]);
  await superC.query(
    `UPDATE database_properties SET config = jsonb_set(config::jsonb, '{options}',
       (SELECT jsonb_agg(o - 'group') FROM jsonb_array_elements(config::jsonb->'options') o)) WHERE id = $1`,
    [propId(`${ids.dbA}:sta`)],
  );
  assert.deepEqual((await run(dir)).failures, []);

  // Dry run of a never-imported bundle writes nothing; broken parents and rollups are tolerated.
  const fresh = path.join(tmp, 'fresh-dry');
  const other = freshIds();
  writeBundle(fresh, other, 0);
  assert.equal((await run(fresh, true)).failures.length, 0);
  assert.equal(fs.existsSync(path.join(fresh, 'idmap.json')), false);
  const dbFile = path.join(fresh, 'databases', `${other.dbA}.json`);
  const bundle = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
  Object.assign(bundle.database.properties, {
    NoRel: { id: 'nr', type: 'rollup', rollup: { function: 'count' } },
    NotRel: { id: 'xr', type: 'rollup', rollup: { relation_property_id: 'txt', rollup_property_id: 'title', function: 'sum' } },
  });
  fs.writeFileSync(dbFile, JSON.stringify(bundle));
  for (const [file, type] of [[other.p1, 'page_id'], [other.p2, 'database_id']]) {
    const full = path.join(fresh, 'pages', `${file}.json`);
    const page = JSON.parse(fs.readFileSync(full, 'utf8'));
    page.page.parent = { type };
    fs.writeFileSync(full, JSON.stringify(page));
  }
  const odd = await run(fresh);
  assert.ok((odd.warningsByKind['rollup_unsupported'] ?? 0) >= 1);
  assert.ok(odd.failures.every((f) => f.kind === 'rollup'), JSON.stringify(odd.failures));

  // A file that resolves outside the bundle after the symlink check is rejected.
  await putBack(idMapPath, good);
  const realpath = fs.realpathSync;
  fs.realpathSync = ((p: string) => (p.endsWith('manifest.json') ? '/etc/hosts' : realpath(p))) as typeof realpath;
  try {
    await assert.rejects(run(dir), /escapes directory/);
  } finally {
    fs.realpathSync = realpath;
  }
});
