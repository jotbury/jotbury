// Tests for migrate/export.ts using a local fake Notion HTTP server (fake data only).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { exportNotionBundle, fileUrlKey } from '../src/migrate/export.ts';
import { NotionClient } from '../src/migrate/notion-client.ts';
import { runCli } from './helpers/whole-bundle.ts';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

test('fileUrlKey returns raw string for invalid URLs and strips query for valid URLs', () => {
  assert.equal(fileUrlKey('https://example.com/a.png?sig=123'), 'https://example.com/a.png');
  assert.equal(fileUrlKey('not-a-valid-url'), 'not-a-valid-url');
});

test('exportNotionBundle covers --only (db, page, 404, 500), file MIME/ext fallbacks, page icon file, skipped files, and object failures', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-export-cov-'));

  const DB_OK = '11111111-1111-4111-8111-111111111111';
  const DB_QUERY_FAIL = '22222222-2222-4222-8222-222222222222';
  const PG_ONLY = '33333333-3333-4333-8333-333333333333';
  const PG_FAIL = '44444444-4444-4444-8444-444444444444';
  const MISSING_ID = '55555555-5555-4555-8555-555555555555';
  const ERR500_ID = '66666666-6666-4666-8666-666666666666';

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');

    // File endpoints with various extensions and content-types
    if (url.pathname === '/dl/noext-png') {
      res.writeHead(200, { 'Content-Type': 'image/png; charset=utf-8' });
      res.end(TINY_PNG);
      return;
    }
    if (url.pathname === '/dl/noext-unknown') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(Buffer.from('hello'));
      return;
    }
    if (url.pathname === '/') {
      // No path basename, no content-type -> exercises originalNameFromUrl '/' and contentType=null
      res.writeHead(200);
      res.end(Buffer.from('root'));
      return;
    }
    if (url.pathname === '/dl/bad-url-fail') {
      res.writeHead(404);
      res.end('gone');
      return;
    }

    if (req.method === 'GET' && url.pathname === `/v1/databases/${DB_OK}`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'database',
          id: DB_OK,
          created_time: '2026-12-01T00:00:00.000Z',
          last_edited_time: '2026-12-01T00:00:00.000Z',
          title: [{ type: 'text', plain_text: 'DB OK' }],
          parent: { type: 'workspace', workspace: true },
          properties: { Name: { id: 'title', name: 'Name', type: 'title', title: {} } },
        }),
      );
      return;
    }
    if (req.method === 'GET' && url.pathname === `/v1/databases/${DB_QUERY_FAIL}`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'database',
          id: DB_QUERY_FAIL,
          created_time: '2026-12-01T00:00:00.000Z',
          last_edited_time: '2026-12-01T00:00:00.000Z',
          title: [{ type: 'text', plain_text: 'DB Query Fail' }],
          parent: { type: 'workspace', workspace: true },
          properties: { Name: { id: 'title', name: 'Name', type: 'title', title: {} } },
        }),
      );
      return;
    }
    if (req.method === 'GET' && url.pathname === `/v1/databases/${ERR500_ID}`) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'internal_server_error', message: 'boom' }));
      return;
    }
    if (req.method === 'POST' && url.pathname === `/v1/databases/${DB_OK}/query`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ results: [], has_more: false, next_cursor: null }));
      return;
    }
    if (req.method === 'POST' && url.pathname === `/v1/databases/${DB_QUERY_FAIL}/query`) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'query_failed', message: 'boom' }));
      return;
    }

    if (req.method === 'GET' && url.pathname === `/v1/pages/${PG_ONLY}`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'page',
          id: PG_ONLY,
          created_time: '2026-12-01T00:00:00.000Z',
          last_edited_time: '2026-12-01T00:00:00.000Z',
          icon: { type: 'file', file: { url: `${apiUrl}/dl/noext-png` } },
          parent: { type: 'workspace', workspace: true },
          properties: {
            title: { id: 'title', type: 'title', has_more: true, title: [] },
          },
        }),
      );
      return;
    }
    if (req.method === 'GET' && url.pathname === `/v1/pages/${PG_ONLY}/properties/title`) {
      // Return raw non-property_item object to exercise unwrapPropertyItem fallback
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          results: [{ type: 'text', plain_text: 'Only Page' }],
          has_more: false,
          next_cursor: null,
        }),
      );
      return;
    }
    if (req.method === 'GET' && url.pathname === `/v1/blocks/${PG_ONLY}/children`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          results: [
            {
              object: 'block',
              id: 'b-img-png',
              type: 'image',
              image: { type: 'file', file: { url: `${apiUrl}/dl/noext-png` } }, // duplicate url -> filesSkipped++
            },
            {
              object: 'block',
              id: 'b-file-unk',
              type: 'file',
              file: { type: 'file', file: { url: `${apiUrl}/dl/noext-unknown` } }, // no payload.name, octet-stream -> .bin
            },
            {
              object: 'block',
              id: 'b-file-root',
              type: 'file',
              file: { type: 'file', file: { url: `${apiUrl}/` } }, // '/' path, no content-type -> .bin
            },
          ],
          has_more: false,
          next_cursor: null,
        }),
      );
      return;
    }

    if (req.method === 'GET' && url.pathname === `/v1/pages/${PG_FAIL}`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'page',
          id: PG_FAIL,
          created_time: '2026-12-01T00:00:00.000Z',
          last_edited_time: '2026-12-01T00:00:00.000Z',
          parent: { type: 'workspace', workspace: true },
          properties: { title: { id: 'title', type: 'title', title: [{ type: 'text', plain_text: 'Fail Pg' }] } },
        }),
      );
      return;
    }
    if (req.method === 'GET' && url.pathname === `/v1/blocks/${PG_FAIL}/children`) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'blocks_failed', message: 'boom' }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: 'object_not_found', message: 'not found' }));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const apiUrl = `http://127.0.0.1:${port}`;

  try {
    const outDir = path.join(tmpDir, 'bundle');
    const res1 = await exportNotionBundle({
      outDir,
      token: 'tok_export_cov',
      apiUrl,
      only: [DB_OK, DB_QUERY_FAIL, PG_ONLY, PG_FAIL, MISSING_ID, ERR500_ID],
      minIntervalMs: 0,
      retryBaseDelayMs: 1,
    });

    assert.equal(res1.databasesExported, 2);
    assert.equal(res1.pagesExported, 1);
    assert.equal(res1.filesDownloaded, 3);
    assert.equal(res1.filesSkipped, 1);
    assert.ok(res1.failedIds.some((f) => f.id === DB_QUERY_FAIL));
    assert.ok(res1.failedIds.some((f) => f.id === PG_FAIL));
    assert.ok(res1.failedIds.some((f) => f.id === MISSING_ID));
    assert.ok(res1.failedIds.some((f) => f.id === ERR500_ID));

    // Re-run with unchanged DB_OK to cover databasesSkipped
    const res2 = await exportNotionBundle({
      outDir,
      token: 'tok_export_cov',
      apiUrl,
      only: [DB_OK],
      minIntervalMs: 0,
      retryBaseDelayMs: 1,
    });
    assert.equal(res2.databasesSkipped, 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('the wide picture of a page is fetched when it is an upload or from the gallery of Notion, from no other website; one of the gallery that is gone costs nothing else', async (t) => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-export-cover-'));
  const external = (url: string) => ({ type: 'external', external: { url } });
  const covers = [
    { type: 'file', file: { url: 'https://files.example.com/own?signature=1' } },
    external('https://www.notion.so/images/page-cover/hills.jpg'),
    external('https://app.notion.com/images/page-cover/lake.jpg'),
    external('https://app.notion.com/images/page-cover/gone.jpg'),
    external('https://example.com/images/page-cover/x.jpg'),
    external('https://app.notion.com.example.com/images/page-cover/x.jpg'),
    external('http://www.notion.so/images/page-cover/x.jpg'),
    null,
  ];
  const pages = covers.map((cover, i) => ({
    object: 'page', id: `10000000-0000-4000-8000-00000000000${i}`, created_time: '2026-12-01T00:00:00.000Z', last_edited_time: '2026-12-01T00:00:00.000Z',
    parent: { type: 'workspace', workspace: true }, cover, properties: { title: { id: 'title', type: 'title', title: [] } },
  }));
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ results: req.url === '/v1/search' ? pages : [], has_more: false, next_cursor: null }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const asked: string[] = [];
  t.mock.method(NotionClient.prototype, 'downloadFile', async (url: string) => {
    asked.push(url);
    if (url.includes('gone')) throw new Error('404');
    return { bytes: TINY_PNG, contentType: 'image/png' };
  });
  try {
    const { port } = server.address() as { port: number };
    const res = await exportNotionBundle({ outDir, token: 'tok_export_cov', apiUrl: `http://127.0.0.1:${port}`, minIntervalMs: 0, retryBaseDelayMs: 1 });
    assert.deepEqual([res.failedIds, res.pagesExported, res.filesDownloaded], [[], covers.length, 3]);
    assert.deepEqual(asked.map((url) => new URL(url).pathname), ['/own', '/images/page-cover/hills.jpg', '/images/page-cover/lake.jpg', '/images/page-cover/gone.jpg']);
    const { files } = JSON.parse(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8')) as { files: Record<string, { mime: string }> };
    assert.deepEqual(Object.entries(files).map(([url, { mime }]) => [url, mime]), [
      ['https://files.example.com/own', 'image/png'], ['https://www.notion.so/images/page-cover/hills.jpg', 'image/png'], ['https://app.notion.com/images/page-cover/lake.jpg', 'image/png'],
    ]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('exportNotionBundle follows nested child_page and child_database recursively, repairs reruns, handles cycles/errors, and cli export works without DB env', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-export-children-'));

  const ROOT_PG = '10000000-0000-4000-8000-000000000001';
  const TOGGLE_SUB = '10000000-0000-4000-8000-000000000002';
  const COL_SUB = '10000000-0000-4000-8000-000000000003';
  const CALLOUT_SUB = '10000000-0000-4000-8000-000000000004';
  const SYNCED_SRC = '10000000-0000-4000-8000-000000000005';
  const SYNCED_SUB = '10000000-0000-4000-8000-000000000006';
  const INLINE_DB = '20000000-0000-4000-8000-000000000001';
  const DB_ROW_1 = '30000000-0000-4000-8000-000000000001';
  const DB_ROW_2 = '30000000-0000-4000-8000-000000000002';
  const ROW_SUB = '10000000-0000-4000-8000-000000000007';
  const LINKED_DB_404 = '20000000-0000-4000-8000-000000000099';
  const UNSHARED_PG_400 = '10000000-0000-4000-8000-000000000098';
  const RERUN_SUB = '10000000-0000-4000-8000-000000000008';

  const fetchedCounts = new Map<string, number>();
  let includeRerunSub = false;
  let emptySearch = false;
  const removed = new Set<string>(); // from Notion

  const makePage = (id: string, title: string, parent: Record<string, unknown>) => ({
    object: 'page',
    id,
    created_time: '2026-12-01T00:00:00.000Z',
    last_edited_time: '2026-12-01T00:00:00.000Z',
    parent,
    properties: { title: { id: 'title', type: 'title', title: [{ type: 'text', plain_text: title }] } },
  });

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');

    if (req.method === 'POST' && url.pathname === '/v1/search') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          results: emptySearch ? [] : [makePage(ROOT_PG, 'Root', { type: 'workspace', workspace: true })],
          has_more: false,
          next_cursor: null,
        }),
      );
      return;
    }

    const pageMatch = url.pathname.match(/^\/v1\/pages\/([^/]+)$/);
    if (req.method === 'GET' && pageMatch) {
      const id = decodeURIComponent(pageMatch[1]!);
      fetchedCounts.set(id, (fetchedCounts.get(id) ?? 0) + 1);
      if (id === UNSHARED_PG_400) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'validation_error', message: 'not shared' }));
        return;
      }
      const pages: Record<string, unknown> = {
        [ROOT_PG]: makePage(ROOT_PG, 'Root', { type: 'workspace', workspace: true }),
        [TOGGLE_SUB]: makePage(TOGGLE_SUB, 'Toggle Sub', { type: 'block_id', block_id: 'toggle-blk' }),
        [COL_SUB]: makePage(COL_SUB, 'Col Sub', { type: 'block_id', block_id: 'col-blk' }),
        [CALLOUT_SUB]: makePage(CALLOUT_SUB, 'Callout Sub', { type: 'block_id', block_id: 'callout-blk' }),
        [SYNCED_SUB]: makePage(SYNCED_SUB, 'Synced Sub', { type: 'block_id', block_id: SYNCED_SRC }),
        [ROW_SUB]: makePage(ROW_SUB, 'Row Sub', { type: 'block_id', block_id: 'row-toggle' }),
        [RERUN_SUB]: makePage(RERUN_SUB, 'Rerun Sub', { type: 'page_id', page_id: ROOT_PG }),
      };
      if (pages[id]) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(pages[id]));
        return;
      }
    }

    const dbMatch = url.pathname.match(/^\/v1\/databases\/([^/]+)$/);
    if (req.method === 'GET' && dbMatch) {
      const id = decodeURIComponent(dbMatch[1]!);
      fetchedCounts.set(id, (fetchedCounts.get(id) ?? 0) + 1);
      if (id === LINKED_DB_404) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'object_not_found', message: 'linked view' }));
        return;
      }
      if (id === INLINE_DB) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            object: 'database',
            id: INLINE_DB,
            created_time: '2026-12-01T00:00:00.000Z',
            last_edited_time: '2026-12-01T00:00:00.000Z',
            title: [{ type: 'text', plain_text: 'Inline DB' }],
            parent: { type: 'block_id', block_id: 'toggle-blk' },
            properties: { Name: { id: 'title', name: 'Name', type: 'title', title: {} } },
          }),
        );
        return;
      }
    }

    if (req.method === 'POST' && url.pathname === `/v1/databases/${INLINE_DB}/query`) {
      const body = JSON.parse(
        // queryDatabase only sends page_size/start_cursor; return 2 rows so limitRows=1 can be tested
        '{}',
      ) as Record<string, unknown>;
      void body;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          results: [
            makePage(DB_ROW_1, 'Row 1', { type: 'database_id', database_id: INLINE_DB }),
            makePage(DB_ROW_2, 'Row 2', { type: 'database_id', database_id: INLINE_DB }),
          ].filter((r) => !removed.has(r.id)),
          has_more: false,
          next_cursor: null,
        }),
      );
      return;
    }

    const blkMatch = url.pathname.match(/^\/v1\/blocks\/([^/]+)\/children$/);
    if (req.method === 'GET' && blkMatch) {
      const id = decodeURIComponent(blkMatch[1]!);
      const map: Record<string, unknown[]> = {
        [ROOT_PG]: [
          { object: 'block', id: 'b-toggle', type: 'toggle', has_children: true, toggle: { rich_text: [] } },
          { object: 'block', id: 'b-cols', type: 'column_list', has_children: true, column_list: {} },
          { object: 'block', id: 'b-callout', type: 'callout', has_children: true, callout: { rich_text: [] } },
          {
            object: 'block',
            id: 'b-synced',
            type: 'synced_block',
            has_children: false,
            synced_block: { synced_from: { block_id: SYNCED_SRC } },
          },
          { object: 'block', id: LINKED_DB_404, type: 'child_database', child_database: { title: 'Linked View' } },
          { object: 'block', id: UNSHARED_PG_400, type: 'child_page', child_page: { title: 'Unshared' } },
          { object: 'block', id: 'bad-id-1', type: 'child_page', child_page: { title: 'Bad1' } },
          { object: 'block', id: 'bad-id-1', type: 'child_page', child_page: { title: 'BadDup' } },
          ...(includeRerunSub ? [{ object: 'block', id: RERUN_SUB, type: 'child_page', child_page: { title: 'Rerun' } }] : []),
        ],
        'b-toggle': [
          { object: 'block', id: TOGGLE_SUB, type: 'child_page', child_page: { title: 'Toggle Sub' } },
          { object: 'block', id: INLINE_DB, type: 'child_database', child_database: { title: 'Inline DB' } },
        ],
        'b-cols': [{ object: 'block', id: 'b-col-1', type: 'column', has_children: true, column: {} }],
        'b-col-1': [{ object: 'block', id: COL_SUB, type: 'child_page', child_page: { title: 'Col Sub' } }],
        'b-callout': [{ object: 'block', id: CALLOUT_SUB, type: 'child_page', child_page: { title: 'Callout Sub' } }],
        [SYNCED_SRC]: [{ object: 'block', id: SYNCED_SUB, type: 'child_page', child_page: { title: 'Synced Sub' } }],
        // Cycle + duplicate: TOGGLE_SUB -> COL_SUB -> TOGGLE_SUB
        [TOGGLE_SUB]: [{ object: 'block', id: COL_SUB, type: 'child_page', child_page: { title: 'Dup Col Sub' } }],
        [COL_SUB]: [{ object: 'block', id: TOGGLE_SUB, type: 'child_page', child_page: { title: 'Cycle Toggle Sub' } }],
        [CALLOUT_SUB]: [],
        [SYNCED_SUB]: [],
        [DB_ROW_1]: [{ object: 'block', id: 'b-row-t', type: 'toggle', has_children: true, toggle: { rich_text: [] } }],
        'b-row-t': [{ object: 'block', id: ROW_SUB, type: 'child_page', child_page: { title: 'Row Sub' } }],
        [DB_ROW_2]: [],
        [ROW_SUB]: [],
        [RERUN_SUB]: [],
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ results: (map[id] ?? []).filter((b) => !removed.has((b as { id: string }).id)), has_more: false, next_cursor: null }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: 'object_not_found', message: 'not found' }));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const apiUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Full export via searchAll: discovers nested children, inline DB, rows, and row subpages.
    const outDir = path.join(tmpDir, 'bundle');
    const res1 = await exportNotionBundle({
      outDir,
      token: 'tok_children',
      apiUrl,
      minIntervalMs: 0,
      retryBaseDelayMs: 1,
    });
    assert.equal(res1.databasesExported, 1);
    assert.equal(res1.pagesExported, 6); // ROOT_PG + TOGGLE_SUB + COL_SUB + CALLOUT_SUB + SYNCED_SUB + ROW_SUB
    assert.equal(res1.rowsExported, 2);
    assert.ok(res1.failedIds.some((f) => f.id === LINKED_DB_404 && f.code === 'object_not_found'));
    assert.ok(res1.failedIds.some((f) => f.id === UNSHARED_PG_400 && f.code === 'validation_error'));
    assert.equal(res1.failedIds.filter((f) => f.id === '[invalid]' && f.code === 'INVALID_ID').length, 1);

    // Every discovered child is fetched once and has parent.page_id = containing page/row; rows keep database_id.
    assert.equal(fetchedCounts.get(TOGGLE_SUB), 1);
    assert.equal(fetchedCounts.get(COL_SUB), 1);
    const toggleBundle = JSON.parse(fs.readFileSync(path.join(outDir, 'pages', `${TOGGLE_SUB}.json`), 'utf8')) as {
      page: { parent: { type: string; page_id?: string } };
    };
    assert.deepEqual(toggleBundle.page.parent, { type: 'page_id', page_id: ROOT_PG });
    const inlineDbBundle = JSON.parse(fs.readFileSync(path.join(outDir, 'databases', `${INLINE_DB}.json`), 'utf8')) as {
      database: { parent: { type: string; page_id?: string } };
    };
    assert.deepEqual(inlineDbBundle.database.parent, { type: 'page_id', page_id: ROOT_PG });
    const rowSubBundle = JSON.parse(fs.readFileSync(path.join(outDir, 'pages', `${ROW_SUB}.json`), 'utf8')) as {
      page: { parent: { type: string; page_id?: string } };
    };
    assert.deepEqual(rowSubBundle.page.parent, { type: 'page_id', page_id: DB_ROW_1 });
    const row1Bundle = JSON.parse(fs.readFileSync(path.join(outDir, 'rows', `${DB_ROW_1}.json`), 'utf8')) as {
      page: { parent: { type: string; database_id?: string } };
    };
    assert.deepEqual(row1Bundle.page.parent, { type: 'database_id', database_id: INLINE_DB });

    // 2. Rerun repair: simulate an old bundle where ROOT_PG was already exported (unchanged & skipped)
    //    but contains a child_page block (RERUN_SUB) that was never exported yet.
    const rootFile = path.join(outDir, 'pages', `${ROOT_PG}.json`);
    const rootJson = JSON.parse(fs.readFileSync(rootFile, 'utf8')) as {
      page: unknown;
      blocks: Array<Record<string, unknown>>;
    };
    rootJson.blocks.push({ object: 'block', id: RERUN_SUB, type: 'child_page', child_page: { title: 'Rerun' } });
    fs.writeFileSync(rootFile, JSON.stringify(rootJson, null, 2));
    includeRerunSub = true;

    const resRerun = await exportNotionBundle({
      outDir,
      token: 'tok_children',
      apiUrl,
      minIntervalMs: 0,
      retryBaseDelayMs: 1,
    });
    assert.equal(resRerun.pagesSkipped, 6);
    assert.equal(resRerun.pagesExported, 1);
    assert.equal(resRerun.databasesSkipped, 1);
    assert.equal(resRerun.rowsSkipped, 2);
    assert.ok(fs.existsSync(path.join(outDir, 'pages', `${RERUN_SUB}.json`)));

    // 3. --only + --limit-rows=1 follows children and limits rows on discovered inline DB.
    const onlyDir = path.join(tmpDir, 'only-bundle');
    const resOnly = await exportNotionBundle({
      outDir: onlyDir,
      token: 'tok_children',
      apiUrl,
      only: [ROOT_PG],
      limitRows: 1,
      minIntervalMs: 0,
      retryBaseDelayMs: 1,
    });
    assert.equal(resOnly.databasesExported, 1);
    assert.equal(resOnly.rowsExported, 1);

    // A linked view that somebody has named beside the export is not asked for, and is no failure any more. What is not found is explained.
    const named = path.join(outDir, 'linked-views.json');
    const says: string[] = [];
    const again = () => runCli(['export', '--out', outDir], { NOTION_TOKEN: 'tok_children', NOTION_API_URL: apiUrl }, { log: (s) => says.push(s), error: (s) => says.push(s) });
    await again();
    assert.ok(says.some((l) => l.startsWith('Not found: not shared with the connection, or a linked view')), says.join('\n'));
    fs.writeFileSync(named, JSON.stringify([{ view: LINKED_DB_404, table: INLINE_DB }]));
    says.length = 0;
    await again();
    assert.ok(!says.some((l) => l.includes(LINKED_DB_404) || l.startsWith('Not found')), says.join('\n'));

    // What Notion does not have any more is noted by a whole export; one of a part, or with something unread, notes nothing new.
    const goneNow = async (more: { only?: string[]; limitRows?: number } = {}) => {
      // The page that holds them is read again: its own time has not changed in this made-up Notion.
      const file = path.join(outDir, 'manifest.json');
      const m = JSON.parse(fs.readFileSync(file, 'utf8')) as { lastEdited: Record<string, string>; gone?: string[] };
      m.lastEdited = {};
      fs.writeFileSync(file, JSON.stringify(m));
      await exportNotionBundle({ outDir, token: 'tok_children', apiUrl, minIntervalMs: 0, retryBaseDelayMs: 1, ...more });
      return (JSON.parse(fs.readFileSync(file, 'utf8')) as { gone: string[] }).gone;
    };
    removed.add('bad-id-1').add(CALLOUT_SUB).add(DB_ROW_2);
    assert.deepEqual(await goneNow(), [], 'a page could not be read');
    removed.add(UNSHARED_PG_400);
    assert.deepEqual(await goneNow({ limitRows: 5 }), []);
    assert.deepEqual(await goneNow({ only: [INLINE_DB] }), []);
    assert.deepEqual(await goneNow(), [CALLOUT_SUB, DB_ROW_2]);
    removed.delete(DB_ROW_2);
    assert.deepEqual(await goneNow({ only: [INLINE_DB] }), [CALLOUT_SUB], 'it is back');
    removed.add(INLINE_DB); // with its two rows and the page below one of them
    assert.deepEqual(await goneNow(), [INLINE_DB, CALLOUT_SUB, ROW_SUB]);
    fs.rmSync(path.join(outDir, 'databases', `${INLINE_DB}.json`)); // nobody can give it again
    await assert.rejects(goneNow(), { code: 'export_not_whole', lines: [`table, missing: 1 (${INLINE_DB})`, 'Run the export into a new, empty folder.'] });

    // 4. Empty export via cli.ts fails with exit code 1 and clear message, without DATABASE_URL.
    emptySearch = true;
    const logs: string[] = [];
    const errs: string[] = [];
    const savedDbUrl = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      const code = await runCli(
        ['export', '--out', path.join(tmpDir, 'empty-bundle')],
        { NOTION_TOKEN: 'tok_empty', NOTION_API_URL: apiUrl },
        { log: (s) => logs.push(s), error: (s) => errs.push(s) },
      );
      assert.equal(code, 1);
      assert.equal(logs.length, 0);
      assert.equal(
        errs[0],
        'failed: export found nothing (share pages with the Notion connection, then rerun)',
      );
    } finally {
      if (savedDbUrl !== undefined) process.env.DATABASE_URL = savedDbUrl;
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('a child that search already listed with a block parent is re-parented to the containing page', async () => {
  const id = (n: number) => `${String(n).repeat(8)}-0000-4000-8000-000000000000`;
  const ROOT = id(1);
  const SUB = id(2);
  const DB = id(3);
  const PLAIN = id(4);
  const BROKEN = id(5);
  const GARBLED_DB = id(7);
  const page = (pageId: string, parent: Record<string, unknown>) => ({
    object: 'page',
    id: pageId,
    created_time: '2026-12-01T00:00:00.000Z',
    last_edited_time: '2026-12-01T00:00:00.000Z',
    parent,
    properties: {},
  });
  const database = {
    object: 'database',
    id: DB,
    created_time: '2026-12-01T00:00:00.000Z',
    last_edited_time: '2026-12-01T00:00:00.000Z',
    parent: { type: 'block_id', block_id: 'column' },
    title: [],
    properties: {},
  };
  const child = (childId: string, type: 'child_page' | 'child_database') => ({
    object: 'block',
    id: childId,
    type,
    [type]: { title: 'x' },
  });
  const server = http.createServer((req, res) => {
    const url = req.url ?? '';
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const list = (results: unknown[]) => send(200, { results, has_more: false, next_cursor: null });
    if (url === '/v1/search') {
      return list([
        page(ROOT, { type: 'workspace', workspace: true }),
        page(SUB, { type: 'block_id', block_id: 'toggle' }),
        page(PLAIN, { type: 'page_id', page_id: ROOT }),
        page(BROKEN, { type: 'block_id', block_id: 'toggle' }),
        page(PLAIN, { type: 'page_id', page_id: ROOT }),
        database,
      ]);
    }
    // The same row listed twice is exported once.
    const row = page('66666666-0000-4000-8000-000000000000', { type: 'database_id', database_id: DB });
    if (url.startsWith(`/v1/databases/${DB}/query`)) return list([row, row]);
    if (url.startsWith(`/v1/blocks/${ROOT}/children`)) {
      return list([
        child(SUB, 'child_page'),
        child(PLAIN, 'child_page'),
        child(BROKEN, 'child_page'),
        child(DB, 'child_database'),
        child(GARBLED_DB, 'child_database'),
      ]);
    }
    if (url.startsWith(`/v1/databases/${GARBLED_DB}`)) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end('not json');
    }
    if (url.startsWith(`/v1/blocks/${BROKEN}/children`)) {
      return send(404, { object: 'error', status: 404, code: 'object_not_found', message: 'gone' });
    }
    return list([]);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adopt-'));
  try {
    const result = await exportNotionBundle({
      outDir,
      token: 'tok',
      apiUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      minIntervalMs: 0,
      retryBaseDelayMs: 1,
    });
    const read = (dir: string, name: string) => JSON.parse(fs.readFileSync(path.join(outDir, dir, `${name}.json`), 'utf8'));
    const parent = { type: 'page_id', page_id: ROOT };
    assert.deepEqual(read('pages', SUB).page.parent, parent);
    assert.deepEqual(read('databases', DB).database.parent, parent);
    assert.deepEqual(read('pages', PLAIN).page.parent, { type: 'page_id', page_id: ROOT });
    assert.equal(fs.existsSync(path.join(outDir, 'pages', `${BROKEN}.json`)), false);
    assert.equal(result.failedIds.filter((f) => f.id === BROKEN).length, 1);
    assert.equal(result.rowsExported, 1);
    assert.ok(result.failedIds.some((f) => f.id === GARBLED_DB));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});
