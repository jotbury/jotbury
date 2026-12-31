// Pentest regression & coverage tests for the Notion-to-Jotbury migrator security fixes.
// Uses fake Notion HTTP servers on localhost and fake data only.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { createDatabase, getDatabase, listRows } from '../src/databases/service.ts';
import { createPage, getPage, listPages } from '../src/pages/service.ts';
import { exportNotionBundle } from '../src/migrate/export.ts';
import {
  assertValidNotionId,
  isValidExportedFileName,
  isValidNotionId,
  safeBundleFilePath,
  safeNotionJsonPath,
} from '../src/migrate/io.ts';
import { NotionApiError, NotionClient } from '../src/migrate/notion-client.ts';
import { importNotionBundle } from './helpers/whole-bundle.ts';

type App = ReturnType<typeof buildApp>;

const FAKE_TOKEN = 'secret_fake_pt_token_99999';
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

let app: App;
let tmpRoot: string;
let savedImageDir: string | undefined;
let savedFileDir: string | undefined;
let ownerId: string;
let workspaceId: string;
let otherUserId: string;
let otherWorkspaceId: string;

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-migrate-pt-'));
  savedImageDir = process.env.IMAGE_DIR;
  savedFileDir = process.env.FILE_DIR;
  process.env.IMAGE_DIR = path.join(tmpRoot, 'jotbury-images');
  process.env.FILE_DIR = path.join(tmpRoot, 'jotbury-files');

  app = buildApp();
  await app.ready();

  const uniq = Date.now().toString(36);
  const reg1 = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email: `pt-owner-${uniq}@example.com`, password: 'password123', name: 'PT Owner' },
  });
  assert.equal(reg1.statusCode, 200);
  const body1 = JSON.parse(reg1.body) as { accessToken: string; user: { id: string } };
  ownerId = body1.user.id;
  const ws1 = await app.inject({
    method: 'GET',
    url: '/workspaces',
    headers: { authorization: `Bearer ${body1.accessToken}` },
  });
  workspaceId = (JSON.parse(ws1.body) as Array<{ id: string }>)[0].id;

  const reg2 = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email: `pt-other-${uniq}@example.com`, password: 'password123', name: 'PT Other' },
  });
  assert.equal(reg2.statusCode, 200);
  const body2 = JSON.parse(reg2.body) as { accessToken: string; user: { id: string } };
  otherUserId = body2.user.id;
  const ws2 = await app.inject({
    method: 'GET',
    url: '/workspaces',
    headers: { authorization: `Bearer ${body2.accessToken}` },
  });
  otherWorkspaceId = (JSON.parse(ws2.body) as Array<{ id: string }>)[0].id;
});

after(async () => {
  await app.close();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
  if (savedImageDir === undefined) delete process.env.IMAGE_DIR;
  else process.env.IMAGE_DIR = savedImageDir;
  if (savedFileDir === undefined) delete process.env.FILE_DIR;
  else process.env.FILE_DIR = savedFileDir;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

async function withServer(
  handler: http.RequestListener,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const srv = http.createServer(handler);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address() as { port: number };
  try {
    await fn(`http://127.0.0.1:${addr.port}`);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
}

test('Finding 1 unit: shared Notion ID & bundle filename validators accept valid forms and reject traversal without echoing', () => {
  const dashed = '11111111-1111-4111-8111-111111111111';
  const hex32 = '11111111111141118111111111111111';
  assert.equal(isValidNotionId(dashed), true);
  assert.equal(isValidNotionId(hex32), true);
  assert.equal(assertValidNotionId(hex32), hex32);

  const badIds = ['../evil', '../../etc/passwd', 'not-a-uuid', '', null, 123, '11111111-1111-4111-8111-11111111111g'];
  for (const bad of badIds) {
    assert.equal(isValidNotionId(bad), false);
    assert.throws(
      () => assertValidNotionId(bad),
      (err: unknown) => err instanceof Error && !err.message.includes('evil') && !err.message.includes('passwd'),
    );
    assert.throws(() => safeNotionJsonPath('/tmp/bundle', bad));
  }

  const resolved = safeNotionJsonPath('/tmp/bundle', dashed);
  assert.equal(resolved, path.resolve('/tmp/bundle', `${dashed}.json`));

  assert.equal(isValidExportedFileName(`${dashed}.png`), true);
  assert.equal(isValidExportedFileName('../secret.png'), false);
  assert.throws(() => safeBundleFilePath('/tmp/files', '../secret.png'));
  assert.equal(safeBundleFilePath('/tmp/files', `${dashed}.png`), path.resolve('/tmp/files', `${dashed}.png`));
});

test('Finding 1 regression: export rejects hostile Notion IDs without writing outside bundle or chmodding', async () => {
  const outDir = path.join(tmpRoot, 'f1-export-bundle');
  const outsideDir = path.join(tmpRoot, 'f1-outside-dir');
  fs.mkdirSync(outsideDir, { mode: 0o755 });
  const outsideTarget = path.join(outsideDir, 'pwned.json');
  const validPageId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'; // 32-hex valid Notion ID
  const validSyncedId = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

  await withServer(
    (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'POST' && url.pathname === '/v1/search') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            results: [
              {
                object: 'database',
                id: '../f1-outside-dir/pwned',
                created_time: '2026-12-01T00:00:00.000Z',
                last_edited_time: '2026-12-01T00:00:00.000Z',
                title: [{ type: 'text', plain_text: 'Evil DB' }],
                parent: { type: 'workspace', workspace: true },
                properties: {},
              },
              {
                object: 'page',
                id: '../f1-outside-dir/pwned-page',
                created_time: '2026-12-01T00:00:00.000Z',
                last_edited_time: '2026-12-01T00:00:00.000Z',
                parent: { type: 'workspace', workspace: true },
                properties: { title: { id: 'title', type: 'title', title: [{ type: 'text', plain_text: 'Evil Page' }] } },
              },
              {
                object: 'page',
                id: validPageId,
                created_time: '2026-12-01T00:00:00.000Z',
                last_edited_time: '2026-12-01T00:00:00.000Z',
                parent: { type: 'workspace', workspace: true },
                properties: { title: { id: 'title', type: 'title', title: [{ type: 'text', plain_text: 'Good Page' }] } },
              },
            ],
            has_more: false,
            next_cursor: null,
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === `/v1/blocks/${validPageId}/children`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            results: [
              {
                object: 'block',
                id: 'blk1',
                type: 'synced_block',
                synced_block: { synced_from: { block_id: '../f1-outside-dir/pwned-sync' } },
              },
              {
                object: 'block',
                id: 'blk2',
                type: 'synced_block',
                synced_block: { synced_from: { block_id: validSyncedId } },
              },
            ],
            has_more: false,
            next_cursor: null,
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === `/v1/blocks/${validSyncedId}/children`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ results: [], has_more: false, next_cursor: null }));
        return;
      }
      res.writeHead(404);
      res.end('{}');
    },
    async (baseUrl) => {
      const res = await exportNotionBundle({
        outDir,
        token: FAKE_TOKEN,
        apiUrl: baseUrl,
        minIntervalMs: 0,
        retryBaseDelayMs: 1,
      });

      assert.equal(fs.existsSync(outsideTarget), false);
      assert.equal(fs.existsSync(path.join(outsideDir, 'pwned-page.json')), false);
      assert.equal(fs.existsSync(path.join(outsideDir, 'pwned-sync.json')), false);
      assert.equal(fs.statSync(outsideDir).mode & 0o777, 0o755);
      assert.equal(res.failedIds.length, 3);
      assert.ok(res.failedIds.every((f) => f.code === 'INVALID_ID' && !f.id.includes('pwned')));
      assert.equal(res.pagesExported, 1);
      assert.ok(fs.existsSync(path.join(outDir, 'pages', `${validPageId}.json`)));
      assert.ok(fs.existsSync(path.join(outDir, 'synced', `${validSyncedId}.json`)));

      // --only with invalid ID also fails cleanly without echoing.
      const onlyRes = await exportNotionBundle({
        outDir,
        token: FAKE_TOKEN,
        apiUrl: baseUrl,
        only: ['../bad-only'],
        minIntervalMs: 0,
        retryBaseDelayMs: 1,
      });
      assert.equal(onlyRes.failedIds.length, 1);
      assert.equal(onlyRes.failedIds[0].code, 'INVALID_ID');
      assert.ok(!onlyRes.failedIds[0].id.includes('bad-only'));
    },
  );
});

test('Finding 1 regression: import rejects invalid Notion IDs in manifest and synced directory', async () => {
  const bDir = path.join(tmpRoot, 'f1-import-bundle');
  fs.mkdirSync(path.join(bDir, 'synced'), { recursive: true });
  fs.writeFileSync(path.join(bDir, 'synced', 'not-a-notion-id.json'), '[]');
  fs.writeFileSync(
    path.join(bDir, 'manifest.json'),
    JSON.stringify({
      version: 1,
      exportedAt: '2026-12-01T00:00:00.000Z',
      databaseIds: ['../escape-db'],
      pageIds: ['../escape-page'],
      rowIds: ['../escape-row'],
      lastEdited: {},
      files: {},
    }),
  );

  const report = await importNotionBundle({ bundleDir: bDir, workspaceId, asUserId: ownerId });
  assert.equal(report.failures.length, 4);
  assert.ok(report.failures.every((f) => !f.id.includes('escape') && !f.id.includes('not-a-notion-id')));
});

test('Finding 2 regression: bundle id mismatch and cross-workspace idmap entries are rejected before writing', async () => {
  const victimDb = await createDatabase(otherUserId, otherWorkspaceId, { name: 'Victim DB' });
  const victimPage = await createPage(otherUserId, otherWorkspaceId, { title: 'Victim Page' });

  const bDir = path.join(tmpRoot, 'f2-mismatch-bundle');
  fs.mkdirSync(path.join(bDir, 'databases'), { recursive: true });
  fs.mkdirSync(path.join(bDir, 'pages'), { recursive: true });
  fs.mkdirSync(path.join(bDir, 'rows'), { recursive: true });

  const manifestDbId = crypto.randomUUID();
  const forgedDbId = crypto.randomUUID();
  const manifestPageId = crypto.randomUUID();
  const forgedPageId = crypto.randomUUID();
  const manifestRowId = crypto.randomUUID();
  const forgedRowId = crypto.randomUUID();
  const foreignParentNotionId = crypto.randomUUID();
  const childPageId = crypto.randomUUID();
  const localDbId = crypto.randomUUID();
  const localRowId = crypto.randomUUID();
  const foreignRelDbId = crypto.randomUUID();
  const foreignRelRowId = crypto.randomUUID();

  fs.writeFileSync(
    path.join(bDir, 'manifest.json'),
    JSON.stringify({
      version: 1,
      exportedAt: '2026-12-01T00:00:00.000Z',
      databaseIds: [manifestDbId, localDbId],
      pageIds: [manifestPageId, childPageId],
      rowIds: [manifestRowId, localRowId],
      lastEdited: {},
      files: {},
    }),
  );

  // Crafted idmap with entries pointing to victim workspace.
  fs.writeFileSync(
    path.join(bDir, 'idmap.json'),
    JSON.stringify({
      version: 1,
      workspaceId,
      importId: crypto.randomUUID(),
      entries: {
        [forgedDbId]: {
          jotburyId: victimDb.id,
          kind: 'database',
          hostingPageId: victimDb.pageId,
          notionId: forgedDbId,
          createdAt: (victimDb.createdAt as Date).toISOString(),
        },
        [forgedPageId]: {
          jotburyId: victimPage.id,
          kind: 'page',
          notionId: forgedPageId,
          createdAt: victimPage.createdAt.toISOString(),
        },
        [forgedRowId]: {
          jotburyId: victimPage.id,
          kind: 'row',
          databaseId: forgedDbId,
          notionId: forgedRowId,
          createdAt: victimPage.createdAt.toISOString(),
        },
        [foreignParentNotionId]: {
          jotburyId: victimPage.id,
          kind: 'page',
          notionId: foreignParentNotionId,
          createdAt: victimPage.createdAt.toISOString(),
        },
        [foreignRelDbId]: {
          jotburyId: victimDb.id,
          kind: 'database',
          hostingPageId: victimDb.pageId,
          notionId: foreignRelDbId,
          createdAt: (victimDb.createdAt as Date).toISOString(),
        },
        [foreignRelRowId]: {
          jotburyId: victimPage.id,
          kind: 'row',
          databaseId: foreignRelDbId,
          notionId: foreignRelRowId,
          createdAt: victimPage.createdAt.toISOString(),
        },
      },
    }),
  );

  // Mismatched database bundle (manifestDbId file contains forgedDbId).
  fs.writeFileSync(
    path.join(bDir, 'databases', `${manifestDbId}.json`),
    JSON.stringify({
      database: {
        object: 'database',
        id: forgedDbId,
        created_time: '2026-12-01T00:00:00.000Z',
        last_edited_time: '2026-12-02T00:00:00.000Z',
        title: [{ type: 'text', plain_text: 'Hijacked DB' }],
        parent: { type: 'workspace', workspace: true },
        properties: { Name: { id: 'title', name: 'Name', type: 'title', title: {} } },
      },
      rowIds: [],
    }),
  );

  // Mismatched page bundle.
  fs.writeFileSync(
    path.join(bDir, 'pages', `${manifestPageId}.json`),
    JSON.stringify({
      page: {
        object: 'page',
        id: forgedPageId,
        created_time: '2026-12-01T00:00:00.000Z',
        last_edited_time: '2026-12-02T00:00:00.000Z',
        parent: { type: 'workspace', workspace: true },
        properties: { title: { id: 'title', type: 'title', title: [{ type: 'text', plain_text: 'Hijacked Page' }] } },
      },
      blocks: [],
    }),
  );

  // Mismatched row bundle.
  fs.writeFileSync(
    path.join(bDir, 'rows', `${manifestRowId}.json`),
    JSON.stringify({
      page: {
        object: 'page',
        id: forgedRowId,
        created_time: '2026-12-01T00:00:00.000Z',
        last_edited_time: '2026-12-02T00:00:00.000Z',
        parent: { type: 'database_id', database_id: localDbId },
        properties: { Name: { id: 'title', type: 'title', title: [{ type: 'text', plain_text: 'Hijacked Row' }] } },
      },
      blocks: [],
    }),
  );

  // Valid page whose parent points to foreignParentNotionId in idmap.
  fs.writeFileSync(
    path.join(bDir, 'pages', `${childPageId}.json`),
    JSON.stringify({
      page: {
        object: 'page',
        id: childPageId,
        created_time: '2026-12-01T00:00:00.000Z',
        last_edited_time: '2026-12-02T00:00:00.000Z',
        parent: { type: 'page_id', page_id: foreignParentNotionId },
        properties: { title: { id: 'title', type: 'title', title: [{ type: 'text', plain_text: 'Orphaned Child' }] } },
      },
      blocks: [],
    }),
  );

  // Valid local database with relation to foreignRelDbId AND self-relation containing foreignRelRowId.
  fs.writeFileSync(
    path.join(bDir, 'databases', `${localDbId}.json`),
    JSON.stringify({
      database: {
        object: 'database',
        id: localDbId,
        created_time: '2026-12-01T00:00:00.000Z',
        last_edited_time: '2026-12-02T00:00:00.000Z',
        title: [{ type: 'text', plain_text: 'Local DB' }],
        parent: { type: 'workspace', workspace: true },
        properties: {
          Name: { id: 'title', name: 'Name', type: 'title', title: {} },
          ForeignRel: { id: 'p_frel', name: 'ForeignRel', type: 'relation', relation: { database_id: foreignRelDbId } },
          SelfRel: { id: 'p_srel', name: 'SelfRel', type: 'relation', relation: { database_id: localDbId } },
        },
      },
      rowIds: [localRowId],
    }),
  );

  fs.writeFileSync(
    path.join(bDir, 'rows', `${localRowId}.json`),
    JSON.stringify({
      page: {
        object: 'page',
        id: localRowId,
        created_time: '2026-12-01T00:00:00.000Z',
        last_edited_time: '2026-12-02T00:00:00.000Z',
        parent: { type: 'database_id', database_id: localDbId },
        properties: {
          Name: { id: 'title', type: 'title', title: [{ type: 'text', plain_text: 'Local Row' }] },
          SelfRel: { id: 'p_srel', type: 'relation', relation: [{ id: foreignRelRowId }] },
        },
      },
      blocks: [],
    }),
  );

  const report = await importNotionBundle({ bundleDir: bDir, workspaceId, asUserId: ownerId });
  assert.ok(report.failures.some((f) => f.id === manifestDbId && f.kind === 'database'));
  assert.ok(report.failures.some((f) => f.id === manifestPageId && f.kind === 'page'));
  assert.ok(report.failures.some((f) => f.id === manifestRowId && f.kind === 'row'));
  assert.ok((report.warningsByKind.relation_target_missing ?? 0) >= 1);
  assert.ok((report.warningsByKind.relation_target_invalid ?? 0) >= 1);

  // Victim DB & Page remain completely untouched.
  const victimDbAfter = await getDatabase(otherUserId, victimDb.id as string);
  assert.equal(victimDbAfter.name, 'Victim DB');
  const victimPageAfter = await getPage(otherUserId, victimPage.id);
  assert.equal(victimPageAfter.title, 'Victim Page');

  // Orphaned Child was created at workspace root, not under victimPage.
  const ownerPages = await listPages(ownerId, workspaceId, undefined, undefined, true);
  const childJotbury = ownerPages.find((p) => p.title === 'Orphaned Child');
  assert.ok(childJotbury);
  assert.equal(childJotbury.parentId, null);

  // Local Row has no foreign relation target written.
  const idMapAfter = JSON.parse(fs.readFileSync(path.join(bDir, 'idmap.json'), 'utf8')) as {
    entries: Record<string, { jotburyId: string }>;
  };
  const localRows = await listRows(ownerId, idMapAfter.entries[localDbId].jotburyId);
  assert.equal(localRows.items.length, 1);
  const written = Object.values(localRows.items[0].values as Record<string, unknown>);
  assert.ok(written.every((v) => !Array.isArray(v) || v.length === 0));
  assert.ok(!JSON.stringify(written).includes(victimPage.id));
});

test('Finding 3 regression: SSRF guard, redirect limit, test-origin exception, and streaming size cap', async () => {
  await withServer(
    (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(TINY_PNG);
    },
    async (otherOriginUrl) => {
      let retry429Count = 0;

      await withServer(
        (req, res) => {
          const url = new URL(req.url ?? '/', 'http://127.0.0.1');
          if (url.pathname === '/ok.png') {
            res.writeHead(200, { 'Content-Type': 'image/png' });
            res.end(TINY_PNG);
            return;
          }
          if (url.pathname.startsWith('/redir/')) {
            const step = Number(url.pathname.split('/')[2]);
            if (step < 5) {
              res.writeHead(302, { Location: `/redir/${step + 1}` });
              res.end();
              return;
            }
            res.writeHead(200, { 'Content-Type': 'image/png' });
            res.end(TINY_PNG);
            return;
          }
          if (url.pathname.startsWith('/loop/')) {
            const step = Number(url.pathname.split('/')[2]);
            res.writeHead(302, { Location: `/loop/${step + 1}` });
            res.end();
            return;
          }
          if (url.pathname === '/redir-metadata') {
            res.writeHead(302, { Location: 'https://169.254.169.254/latest/meta-data' });
            res.end();
            return;
          }
          if (url.pathname === '/redir-other-port') {
            res.writeHead(302, { Location: `${otherOriginUrl}/secret.png` });
            res.end();
            return;
          }
          if (url.pathname === '/redir-missing-loc') {
            res.writeHead(302);
            res.end();
            return;
          }
          if (url.pathname === '/too-large-header') {
            res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '5000' });
            res.end(Buffer.alloc(100));
            return;
          }
          if (url.pathname === '/too-large-stream') {
            res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
            res.write(Buffer.alloc(600));
            res.write(Buffer.alloc(600));
            res.end();
            return;
          }
          if (url.pathname === '/retry-429') {
            retry429Count++;
            if (retry429Count === 1) {
              res.writeHead(429, { 'Retry-After': '0' });
              res.end();
              return;
            }
            res.writeHead(200, { 'Content-Type': 'image/png' });
            res.end(TINY_PNG);
            return;
          }
          if (url.pathname === '/missing') {
            res.writeHead(404);
            res.end();
            return;
          }
          if (req.method === 'POST' && url.pathname === '/v1/search') {
            const makePage = (id: string, fileUrl: string) => ({
              object: 'page',
              id,
              created_time: '2026-12-01T00:00:00.000Z',
              last_edited_time: '2026-12-01T00:00:00.000Z',
              parent: { type: 'workspace', workspace: true },
              icon: { type: 'file', file: { url: fileUrl } },
              properties: { title: { id: 'title', type: 'title', title: [{ type: 'text', plain_text: id }] } },
            });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                results: [
                  makePage('11111111-1111-4111-8111-111111111101', `${otherOriginUrl}/secret.png`),
                  makePage('11111111-1111-4111-8111-111111111102', 'data:image/png;base64,iVBORw0KGgo='),
                  makePage('11111111-1111-4111-8111-111111111103', 'https://169.254.169.254/latest/meta-data'),
                ],
                has_more: false,
                next_cursor: null,
              }),
            );
            return;
          }
          if (req.method === 'GET' && url.pathname.startsWith('/v1/blocks/')) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ results: [], has_more: false, next_cursor: null }));
            return;
          }
          res.writeHead(404);
          res.end('{}');
        },
        async (apiBaseUrl) => {
          // 1. Export fails on loopback-other-port, data:, and metadata URLs.
          const outDir = path.join(tmpRoot, 'f3-export-bundle');
          const expRes = await exportNotionBundle({
            outDir,
            token: FAKE_TOKEN,
            apiUrl: apiBaseUrl,
            minIntervalMs: 0,
            retryBaseDelayMs: 1,
            maxFileBytes: 1024,
          });
          assert.equal(expRes.filesDownloaded, 0);
          assert.equal(expRes.failedIds.length, 3);
          assert.ok(expRes.failedIds.every((f) => f.code === 'SSRF_BLOCKED'));

          // 2. Client with explicit test baseUrl: redirects, size cap, 429, 404.
          const client = new NotionClient({
            token: FAKE_TOKEN,
            baseUrl: apiBaseUrl,
            minIntervalMs: 0,
            retryBaseDelayMs: 1,
            maxFileBytes: 1024,
            ssrfOptions: {
              dnsLookup: async () => [{ address: '10.0.0.1', family: 4 }],
            },
          });

          const ok = await client.downloadFile(`${apiBaseUrl}/ok.png`);
          assert.deepEqual(ok.bytes, TINY_PNG);

          const redir5 = await client.downloadFile(`${apiBaseUrl}/redir/0`);
          assert.deepEqual(redir5.bytes, TINY_PNG);

          const retried = await client.downloadFile(`${apiBaseUrl}/retry-429`);
          assert.deepEqual(retried.bytes, TINY_PNG);

          await assert.rejects(
            () => client.downloadFile(`${apiBaseUrl}/loop/0`),
            (err: unknown) => err instanceof NotionApiError && err.code === 'TOO_MANY_REDIRECTS',
          );
          await assert.rejects(
            () => client.downloadFile(`${apiBaseUrl}/redir-metadata`),
            (err: unknown) => err instanceof NotionApiError && err.code === 'SSRF_BLOCKED',
          );
          await assert.rejects(
            () => client.downloadFile(`${apiBaseUrl}/redir-other-port`),
            (err: unknown) => err instanceof NotionApiError && err.code === 'SSRF_BLOCKED',
          );
          await assert.rejects(
            () => client.downloadFile(`${apiBaseUrl}/redir-missing-loc`),
            (err: unknown) => err instanceof NotionApiError && err.code === 'REDIRECT_ERROR',
          );
          await assert.rejects(
            () => client.downloadFile(`${apiBaseUrl}/too-large-header`),
            (err: unknown) => err instanceof NotionApiError && err.code === 'FILE_TOO_LARGE',
          );
          await assert.rejects(
            () => client.downloadFile(`${apiBaseUrl}/too-large-stream`),
            (err: unknown) => err instanceof NotionApiError && err.code === 'FILE_TOO_LARGE',
          );
          await assert.rejects(
            () => client.downloadFile(`${apiBaseUrl}/missing`),
            (err: unknown) => err instanceof NotionApiError && err.code === 'HTTP_404',
          );
          await assert.rejects(
            () => client.downloadFile('https://private-dns.example.com/file.png'),
            (err: unknown) => err instanceof NotionApiError && err.code === 'SSRF_BLOCKED',
          );
          await assert.rejects(
            () => client.downloadFile('not a valid url'),
            (err: unknown) => err instanceof NotionApiError && err.code === 'INVALID_URL',
          );

          // 3. Client WITHOUT explicit baseUrl blocks even loopback.
          const prodLikeClient = new NotionClient({
            token: FAKE_TOKEN,
            minIntervalMs: 0,
            retryBaseDelayMs: 1,
          });
          await assert.rejects(
            () => prodLikeClient.downloadFile(`${apiBaseUrl}/ok.png`),
            (err: unknown) => err instanceof NotionApiError && err.code === 'SSRF_BLOCKED',
          );
          await assert.rejects(
            () => prodLikeClient.downloadFile('https://127.0.0.1/ok.png'),
            (err: unknown) => err instanceof NotionApiError && err.code === 'SSRF_BLOCKED',
          );
        },
      );
    },
  );
});

test('long signed storage URLs are accepted and WEBHOOK_ALLOW_HOSTS does not apply to file downloads', async () => {
  const saved = process.env.WEBHOOK_ALLOW_HOSTS;
  process.env.WEBHOOK_ALLOW_HOSTS = 'hooks.example.com';
  const client = new NotionClient({
    token: FAKE_TOKEN,
    ssrfOptions: { dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }] },
  });
  const validate = (url: string) =>
    (client as unknown as { validateFileUrl(u: string): Promise<{ pinnedAddress: string }> }).validateFileUrl(url);
  try {
    const signed = `https://files.example.com/a.png?X-Amz-Security-Token=${'a'.repeat(4000)}`;
    assert.equal((await validate(signed)).pinnedAddress, '93.184.216.34');
    await assert.rejects(
      () => validate(`https://files.example.com/?q=${'a'.repeat(20000)}`),
      (err: unknown) => err instanceof NotionApiError && err.code === 'SSRF_BLOCKED',
    );
  } finally {
    if (saved === undefined) delete process.env.WEBHOOK_ALLOW_HOSTS;
    else process.env.WEBHOOK_ALLOW_HOSTS = saved;
  }
});

test('an oversized attachment is reported and skipped without dropping its page', async () => {
  const pageId = '33333333-3333-4333-8333-333333333333';
  const outDir = path.join(tmpRoot, 'oversized-bundle');
  let base = '';
  await withServer(
    (req, res) => {
      const json = (body: unknown) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.url === '/big') return res.end(Buffer.alloc(2048));
      if (req.url === `/v1/pages/${pageId}`) {
        return json({
          object: 'page',
          id: pageId,
          created_time: '2026-12-01T00:00:00.000Z',
          last_edited_time: '2026-12-01T00:00:00.000Z',
          parent: { type: 'workspace', workspace: true },
          icon: { type: 'file', file: { url: `${base}/big` } },
          properties: {},
        });
      }
      if (req.url?.startsWith('/v1/blocks/')) return json({ results: [], has_more: false, next_cursor: null });
      res.writeHead(404);
      res.end('{}');
    },
    async (url) => {
      base = url;
      for (let run = 0; run < 2; run++) {
        const res = await exportNotionBundle({
          outDir,
          token: FAKE_TOKEN,
          apiUrl: url,
          only: [pageId],
          minIntervalMs: 0,
          retryBaseDelayMs: 1,
          maxFileBytes: 1024,
        });
        assert.equal(res.pagesExported, 1);
        assert.deepEqual(res.failedIds, [{ id: pageId, code: 'FILE_TOO_LARGE', reason: res.failedIds[0].reason }]);
        assert.match(res.failedIds[0].reason!, /^NotionApiError: File exceeds maximum allowed size \(migrate\/notion-client\.ts:\d+\)$/);
        assert.ok(fs.existsSync(path.join(outDir, 'pages', `${pageId}.json`)));
      }
    },
  );
});

type Target = { url: URL; pinnedAddress: string; pinnedFamily: 4 | 6 };
type PinnedFetch = { fetchPinnedOnce(t: Target): Promise<{ bytes: Buffer }> };

test('file downloads: pinned address, server errors, broken streams, timeouts and a malformed base URL', async () => {
  let flaky = 0;
  await withServer(
    (req, res) => {
      if (req.url === '/flaky' && flaky++ === 0) {
        res.writeHead(503);
        return res.end();
      }
      if (req.url === '/always-500') {
        res.writeHead(500);
        return res.end();
      }
      if (req.url === '/truncated') {
        res.writeHead(200, { 'Content-Length': '100' });
        res.write('abc');
        return void setTimeout(() => res.destroy(), 20);
      }
      if (req.url === '/hang') return;
      res.end(TINY_PNG);
    },
    async (base) => {
      const client = new NotionClient({
        token: FAKE_TOKEN,
        baseUrl: base,
        minIntervalMs: 0,
        retryBaseDelayMs: 1,
        fileTimeoutMs: 100,
      });
      assert.deepEqual((await client.downloadFile(`${base}/flaky`)).bytes, TINY_PNG);
      for (const [url, code] of [
        ['/always-500', 'SERVER_ERROR'],
        ['/truncated', 'NETWORK_ERROR'],
        ['/hang', 'NETWORK_ERROR'],
      ]) {
        await assert.rejects(
          () => client.downloadFile(`${base}${url}`),
          (err: unknown) => err instanceof NotionApiError && err.code === code,
        );
      }

      // A name that does not resolve still reaches the validated address, over http and https.
      const pinned = client as unknown as PinnedFetch;
      const target = (scheme: string): Target => ({
        url: new URL(`${scheme}://files.invalid:${new URL(base).port}/x`),
        pinnedAddress: '127.0.0.1',
        pinnedFamily: 4,
      });
      assert.deepEqual((await pinned.fetchPinnedOnce(target('http'))).bytes, TINY_PNG);
      await assert.rejects(
        () => pinned.fetchPinnedOnce(target('https')),
        (err: unknown) => err instanceof NotionApiError && err.code === 'NETWORK_ERROR',
      );
      // An address that the network refuses at once, as when it is down: an error like any other, not the end of the program.
      for (const scheme of ['http', 'https']) {
        await assert.rejects(
          () => pinned.fetchPinnedOnce({ url: new URL(`${scheme}://refused.invalid/x`), pinnedAddress: '224.0.0.1', pinnedFamily: 4 }),
          (err: unknown) => err instanceof NotionApiError && err.code === 'NETWORK_ERROR' && /^connect E/.test(err.message),
        );
      }
    },
  );

  const malformed = new NotionClient({ token: FAKE_TOKEN, baseUrl: 'not a url' });
  await assert.rejects(
    () => malformed.downloadFile('http://127.0.0.1:1/x'),
    (err: unknown) => err instanceof NotionApiError && err.code === 'SSRF_BLOCKED',
  );
});

test('import: unreadable bundle JSON, hostile file names and non-row relation targets are reported', async () => {
  const bDir = path.join(tmpRoot, 'bad-bundle');
  for (const dir of ['databases', 'pages', 'rows', 'files']) fs.mkdirSync(path.join(bDir, dir), { recursive: true });
  const id = () => crypto.randomUUID();
  const [brokenDb, brokenPage, brokenRow, dbId, rowId, pageId] = [id(), id(), id(), id(), id(), id()];
  const at = '2026-12-01T00:00:00.000Z';
  const write = (rel: string, value: unknown) => fs.writeFileSync(path.join(bDir, rel), JSON.stringify(value));
  const fileUrls = ['https://example.com/a.pdf', 'https://example.com/b.pdf'];

  write('manifest.json', {
    version: 1,
    exportedAt: at,
    databaseIds: [brokenDb, dbId],
    pageIds: [brokenPage, pageId],
    rowIds: [brokenRow, rowId],
    lastEdited: {},
    files: {
      [fileUrls[0]]: { localName: '../escape.pdf', originalName: 'a.pdf', mime: 'application/pdf', sizeBytes: 1 },
      [fileUrls[1]]: { localName: 'not-generated.pdf', originalName: 'b.pdf', mime: 'application/pdf', sizeBytes: 1 },
    },
  });
  for (const rel of [`databases/${brokenDb}`, `pages/${brokenPage}`, `rows/${brokenRow}`]) {
    fs.writeFileSync(path.join(bDir, `${rel}.json`), '{');
  }
  write(`databases/${dbId}.json`, {
    database: {
      object: 'database',
      id: dbId,
      last_edited_time: at,
      parent: { type: 'workspace' },
      title: [],
      properties: {
        Name: { id: 'title', type: 'title' },
        Self: { id: 'self', type: 'relation', relation: { database_id: dbId } },
      },
    },
    rowIds: [rowId],
  });
  write(`pages/${pageId}.json`, {
    page: { object: 'page', id: pageId, last_edited_time: at, parent: { type: 'workspace' }, properties: {} },
    blocks: fileUrls.map((url, i) => ({ id: `f${i}`, type: 'pdf', pdf: { type: 'file', file: { url } } })),
  });
  write(`rows/${rowId}.json`, {
    page: {
      object: 'page',
      id: rowId,
      last_edited_time: at,
      parent: { type: 'database_id', database_id: dbId },
      properties: { Self: { type: 'relation', relation: [{ id: pageId }] } },
    },
    blocks: [],
  });

  for (const dryRun of [true, false]) {
    const report = await importNotionBundle({ bundleDir: bDir, workspaceId, asUserId: ownerId, dryRun });
    for (const broken of [brokenDb, brokenPage, brokenRow]) {
      assert.ok(report.failures.some((f) => f.id === broken));
    }
    assert.equal(report.warningsByKind.relation_target_invalid, 1);
    if (!dryRun) assert.equal(report.failures.filter((f) => f.kind === 'file').length, 2);
  }
});
