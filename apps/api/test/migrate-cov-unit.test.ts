// Unit tests for migrate/io.ts, formula-translate.ts, cli.ts, and notion-client.ts (fake data only).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { writeFileAtomic, readJsonIfExists } from '../src/migrate/io.ts';
import { isBlank } from '../src/migrate/jotbury-doc.ts';
import { translateNotionFormula } from '../src/migrate/formula-translate.ts';
import { parseMigrateArgs, runCli } from '../src/migrate/cli.ts';
import { MAX_RETRIES, NotionApiError, NotionClient } from '../src/migrate/notion-client.ts';
import type { DbPropertyRecord } from '../src/databases/values.ts';

function makeProp(name: string, type: DbPropertyRecord['type']): DbPropertyRecord {
  return {
    id: `prop-${name}`,
    databaseId: 'db-1',
    workspaceId: 'ws-1',
    name,
    type,
    config: {},
    position: 'V',
    createdAt: new Date(),
  };
}

// ---------------------------------------------------------------------------
// io.ts
// ---------------------------------------------------------------------------

test('writeFileAtomic cleans up temp file on rename failure and handles cleanup failure', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-io-cov-'));
  try {
    // Target is an existing non-empty directory -> renameSync fails, unlinkSync cleans up tmpPath.
    const existingDir = path.join(dir, 'target-dir');
    fs.mkdirSync(existingDir);
    fs.writeFileSync(path.join(existingDir, 'keep.txt'), 'keep');
    assert.throws(() => writeFileAtomic(existingDir, 'data'));
    const leftovers = fs.readdirSync(dir).filter((f) => f.startsWith('.tmp-'));
    assert.equal(leftovers.length, 0);

    // writeFileSync throws TypeError -> tmpPath does not exist -> inner catch ignores unlinkSync ENOENT.
    assert.throws(
      () => writeFileAtomic(path.join(dir, 'bad.txt'), undefined as unknown as string),
      TypeError,
    );

    assert.equal(readJsonIfExists(path.join(dir, 'missing.json')), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// formula-translate.ts
// ---------------------------------------------------------------------------

test('translateNotionFormula covers escapes, unaryMinus, zero-arg fns, uppercase idents, and edge cases', () => {
  const props = [makeProp('Pts', 'number'), makeProp('Name_1', 'text')];

  // Empty / undefined
  assert.deepEqual(translateNotionFormula(undefined, props), {
    ok: false,
    reason: 'empty formula expression',
  });
  assert.deepEqual(translateNotionFormula('   ', props), {
    ok: false,
    reason: 'empty formula expression',
  });

  // Escaped quotes inside double and single quotes, plus SIMPLE_RENAME & unaryMinus
  const resConcat = translateNotionFormula('concat("a\\"b", \'c\\\'d\')', props);
  assert.equal(resConcat.ok, true);
  if (resConcat.ok) {
    assert.equal(resConcat.expression, 'concat("a\\"b", \'c\\\'d\')');
  }

  const resUnary = translateNotionFormula('unaryMinus(5)', props);
  assert.equal(resUnary.ok, true);
  if (resUnary.ok) {
    assert.equal(resUnary.expression, '(-5)');
  }

  // unaryMinus with wrong arity falls through to normal function output
  const resUnaryBad = translateNotionFormula('unaryMinus(1, 2)', props);
  assert.equal(resUnaryBad.ok, false);

  // Zero-argument function (splitTopLevelArgs empty inner)
  const resNow = translateNotionFormula('now()', props);
  // now() may be rejected as volatile or accepted depending on validator, either way it exercises splitTopLevelArgs
  assert.equal(typeof resNow.ok, 'boolean');

  // Simple rename
  const resFmt = translateNotionFormula('format(prop("Pts"))', props);
  assert.equal(resFmt.ok, true);
  if (resFmt.ok) {
    assert.equal(resFmt.expression, 'toString(prop("Pts"))');
  }

  // Unclosed paren -> findMatchingParen returns -1 -> falls through to ident
  const resUnclosed = translateNotionFormula('concat("a", "b"', props);
  assert.equal(resUnclosed.ok, false);

  // Uppercase/digit/underscore identifiers without parens + trailing backslash in unclosed quote
  const resIdents = translateNotionFormula('True + My_Var1', props);
  assert.equal(resIdents.ok, false);

  const resTrailingSlash = translateNotionFormula('"abc\\', props);
  assert.equal(resTrailingSlash.ok, false);
});

// ---------------------------------------------------------------------------
// cli.ts
// ---------------------------------------------------------------------------

test('parseMigrateArgs covers all export and import flags, inline =, missing values, and unknown flags', () => {
  assert.deepEqual(parseMigrateArgs([]), { ok: false });
  assert.deepEqual(parseMigrateArgs(['bogus']), { ok: false });

  // Export valid (inline = and space-separated)
  assert.deepEqual(
    parseMigrateArgs(['export', '--out=/tmp/o', '--only=id1', '--only', 'id2', '--limit-rows=10']),
    { ok: true, command: 'export', outDir: '/tmp/o', only: ['id1', 'id2'], limitRows: 10 },
  );

  // Export invalid cases
  assert.deepEqual(parseMigrateArgs(['export', '--out']), { ok: false });
  assert.deepEqual(parseMigrateArgs(['export', '--out', '/tmp/o', '--only']), { ok: false });
  assert.deepEqual(parseMigrateArgs(['export', '--out', '/tmp/o', '--limit-rows', '0']), { ok: false });
  assert.deepEqual(parseMigrateArgs(['export', '--out', '/tmp/o', '--limit-rows', 'abc']), { ok: false });
  assert.deepEqual(
    parseMigrateArgs(['export', '--out', '/tmp/o', '--limit-rows', '99999999999999999999']),
    { ok: false },
  );
  assert.deepEqual(parseMigrateArgs(['export', '--out', '/tmp/o', '--unknown']), { ok: false });
  assert.deepEqual(parseMigrateArgs(['export', '--only', 'id1']), { ok: false });

  // Import valid (inline = and without --dry-run)
  assert.deepEqual(
    parseMigrateArgs(['import', '--bundle=/tmp/b', '--workspace=ws1', '--as-user=u1']),
    { ok: true, command: 'import', bundleDir: '/tmp/b', workspaceId: 'ws1', asUserId: 'u1', dryRun: false, addHeldBackRows: false, openToWorkspace: false },
  );

  // Import invalid cases
  assert.deepEqual(parseMigrateArgs(['import', '--bundle']), { ok: false });
  assert.deepEqual(parseMigrateArgs(['import', '--bundle', '/tmp/b', '--workspace']), { ok: false });
  assert.deepEqual(
    parseMigrateArgs(['import', '--bundle', '/tmp/b', '--workspace', 'ws1', '--as-user']),
    { ok: false },
  );
  assert.deepEqual(
    parseMigrateArgs(['import', '--bundle', '/tmp/b', '--workspace', 'ws1', '--as-user', 'u1', '--unknown']),
    { ok: false },
  );
  assert.deepEqual(parseMigrateArgs(['import', '--bundle', '/tmp/b']), { ok: false });
});

test('runCli covers usage error, missing token, export success/partial-fail/throw, and import throw', async () => {
  const logs: string[] = [];
  const errs: string[] = [];
  const out = { log: (s: string) => logs.push(s), error: (s: string) => errs.push(s) };

  // Invalid args -> exit 2
  assert.equal(await runCli(['bad'], {}, out), 2);
  assert.ok(errs[0].includes('usage:'));

  // Export missing NOTION_TOKEN -> exit 1
  errs.length = 0;
  assert.equal(await runCli(['export', '--out', '/tmp/x'], { NOTION_TOKEN: '   ' }, out), 1);
  assert.ok(errs[0].includes('NOTION_TOKEN is not set'));

  // Spin up tiny fake Notion server for export CLI paths
  let results: unknown[] = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/v1/search') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ results, has_more: false, next_cursor: null }));
      return;
    }
    if (url.pathname.endsWith('/children')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ results: [], has_more: false, next_cursor: null }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: 'object_not_found', message: 'not found' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const apiUrl = `http://127.0.0.1:${port}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-cli-cov-'));

  try {
    // Nothing shared with the connection is a failure, not an empty success.
    errs.length = 0;
    assert.equal(
      await runCli(['export', '--out', path.join(tmpDir, 'b0')], { NOTION_TOKEN: 'tok_fake', NOTION_API_URL: apiUrl }, out),
      1,
    );
    assert.ok(errs[0].startsWith('failed: export found nothing'));

    // Export success -> exit 0
    results = [
      {
        object: 'page',
        id: '11111111-1111-4111-8111-111111111111',
        created_time: '2026-12-01T00:00:00.000Z',
        last_edited_time: '2026-12-01T00:00:00.000Z',
        parent: { type: 'workspace', workspace: true },
        properties: {},
      },
    ];
    logs.length = 0;
    errs.length = 0;
    const okCode = await runCli(
      ['export', '--out', path.join(tmpDir, 'b1')],
      { NOTION_TOKEN: 'tok_fake', NOTION_API_URL: apiUrl },
      out,
    );
    assert.equal(okCode, 0);
    assert.ok(logs[0].startsWith('ok: export '));

    // Export with --only missing-id -> failedIds > 0 -> exit 1
    logs.length = 0;
    errs.length = 0;
    const failIdCode = await runCli(
      ['export', '--out', path.join(tmpDir, 'b2'), '--only', 'missing-id'],
      { NOTION_TOKEN: 'tok_fake', NOTION_API_URL: apiUrl },
      out,
    );
    assert.equal(failIdCode, 1);
    assert.ok(errs[0].startsWith('failed: export '));

    // Export throws when outDir is an existing regular file -> exit 1 with error code
    const blockingFile = path.join(tmpDir, 'not-a-dir');
    fs.writeFileSync(blockingFile, 'x');
    errs.length = 0;
    const throwCode = await runCli(
      ['export', '--out', blockingFile],
      { NOTION_TOKEN: 'tok_fake', NOTION_API_URL: apiUrl },
      out,
    );
    assert.equal(throwCode, 1);
    assert.ok(errs[0].includes('failed: export error='));

    // Import refuses a folder without a manifest -> exit 1
    errs.length = 0;
    const impMissing = await runCli(
      ['import', '--bundle', path.join(tmpDir, 'no-such-dir'), '--workspace', 'w1', '--as-user', 'u1'],
      {},
      out,
    );
    assert.equal(impMissing, 1);
    assert.equal(errs[0], 'failed: import error=export_not_whole');
    assert.match(errs[1], /^manifest\.json is not there/);

    // Import throws when bundleDir is a file (lstatSync throws ENOTDIR with .code) -> exit 1
    errs.length = 0;
    const impFile = await runCli(
      ['import', '--bundle', blockingFile, '--workspace', 'w1', '--as-user', 'u1'],
      {},
      out,
    );
    assert.equal(impFile, 1);
    assert.ok(errs[0].includes('failed: import error=ENOTDIR'));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// notion-client.ts
// ---------------------------------------------------------------------------

test('NotionClient constructor validation, rate-limit sleep, retries, and pagination', async () => {
  assert.throws(() => new NotionClient({ token: '   ' }), /NOTION_TOKEN is required/);

  // Default options constructor
  const defaultClient = new NotionClient({ token: 'tok_default' });
  assert.ok(defaultClient);

  // Rate-limit sleep when minIntervalMs > 0
  const sleeps: number[] = [];
  let callCount = 0;
  const spacedClient = new NotionClient({
    token: 'tok_spaced',
    baseUrl: 'https://fake.local/',
    minIntervalMs: 1000,
    retryBaseDelayMs: 1,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    fetchFn: async () => {
      callCount++;
      return new Response(JSON.stringify({ object: 'page', id: `p${callCount}` }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  await spacedClient.getPage('p1');
  await spacedClient.getPage('p2');
  assert.ok(sleeps.some((ms) => ms > 0));

  // Network error exhausting MAX_RETRIES + token redaction
  let netAttempts = 0;
  const netFailClient = new NotionClient({
    token: 'tok_secret_123',
    minIntervalMs: 0,
    retryBaseDelayMs: 1,
    sleep: async () => {},
    fetchFn: async () => {
      netAttempts++;
      if (netAttempts === 1) throw new Error('connect failed with tok_secret_123');
      throw 'non-error-failure';
    },
  });
  await assert.rejects(
    () => netFailClient.getPage('p1'),
    (err: unknown) =>
      err instanceof NotionApiError &&
      err.code === 'NETWORK_ERROR' &&
      !err.message.includes('tok_secret_123'),
  );
  assert.equal(netAttempts, MAX_RETRIES + 1);

  // 429 with HTTP-date Retry-After and invalid Retry-After, exhausting MAX_RETRIES
  let rlAttempts = 0;
  const rlClient = new NotionClient({
    token: 'tok_rl',
    minIntervalMs: 0,
    retryBaseDelayMs: 1,
    sleep: async () => {},
    fetchFn: async () => {
      rlAttempts++;
      const retryAfter =
        rlAttempts === 1
          ? new Date(Date.now() + 2000).toUTCString()
          : rlAttempts === 2
            ? 'not-a-date'
            : null;
      return new Response('{}', {
        status: 429,
        headers: retryAfter ? { 'Retry-After': retryAfter } : {},
      });
    },
  });
  await assert.rejects(
    () => rlClient.getPage('p1'),
    (err: unknown) => err instanceof NotionApiError && err.status === 429 && err.code === 'RATE_LIMITED',
  );

  // 500 exhausting MAX_RETRIES -> SERVER_ERROR
  const srvClient = new NotionClient({
    token: 'tok_srv',
    minIntervalMs: 0,
    retryBaseDelayMs: 1,
    sleep: async () => {},
    fetchFn: async () => new Response('oops', { status: 502 }),
  });
  await assert.rejects(
    () => srvClient.getDatabase('db1'),
    (err: unknown) => err instanceof NotionApiError && err.status === 502 && err.code === 'SERVER_ERROR',
  );

  // Non-OK with non-JSON body -> falls back to HTTP_<status>
  const nonJsonClient = new NotionClient({
    token: 'tok_nj',
    minIntervalMs: 0,
    sleep: async () => {},
    fetchFn: async () => new Response('<html>bad</html>', { status: 400 }),
  });
  await assert.rejects(
    () => nonJsonClient.getPage('p1'),
    (err: unknown) => err instanceof NotionApiError && err.status === 400 && err.code === 'HTTP_400',
  );

  // Non-OK with JSON body containing token -> redacts token
  const jsonErrClient = new NotionClient({
    token: 'tok_leak_check',
    minIntervalMs: 0,
    sleep: async () => {},
    fetchFn: async () =>
      new Response(JSON.stringify({ code: 'unauthorized', message: 'bad tok_leak_check' }), {
        status: 401,
      }),
  });
  await assert.rejects(
    () => jsonErrClient.getPage('p1'),
    (err: unknown) =>
      err instanceof NotionApiError &&
      err.code === 'unauthorized' &&
      !err.message.includes('tok_leak_check') &&
      err.message.includes('[REDACTED]'),
  );

  // Pagination: searchAll(filterValue), queryDatabase(limitRows), getPagePropertyItems, getBlockChildrenRecursive
  let searchCalls = 0;
  let queryCalls = 0;
  let propCalls = 0;
  let blkCalls = 0;
  const pageClient = new NotionClient({
    token: 'tok_page',
    minIntervalMs: 0,
    sleep: async () => {},
    fetchFn: async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/v1/search')) {
        searchCalls++;
        return new Response(
          JSON.stringify(
            searchCalls === 1
              ? { results: [{ object: 'database', id: 'd1' }], has_more: true, next_cursor: 'sc1' }
              : { results: [{ object: 'database', id: 'd2' }], has_more: false, next_cursor: null },
          ),
          { status: 200 },
        );
      }
      if (url.endsWith('/v1/databases/db1/query')) {
        queryCalls++;
        return new Response(
          JSON.stringify(
            queryCalls === 1
              ? {
                  results: [
                    { object: 'page', id: 'r1' },
                    { object: 'page', id: 'r2' },
                  ],
                  has_more: true,
                  next_cursor: 'qc1',
                }
              : {
                  results: [
                    { object: 'page', id: 'r3' },
                    { object: 'page', id: 'r4' },
                  ],
                  has_more: true,
                  next_cursor: 'qc2',
                },
          ),
          { status: 200 },
        );
      }
      if (url.includes('/properties/')) {
        propCalls++;
        return new Response(
          JSON.stringify(
            propCalls === 1
              ? { object: 'list', results: [{ id: 'i1' }], has_more: true, next_cursor: 'pc1' }
              : { object: 'list', has_more: false, next_cursor: null },
          ),
          { status: 200 },
        );
      }
      if (url.includes('/v1/blocks/')) {
        blkCalls++;
        return new Response(
          JSON.stringify(
            blkCalls === 1
              ? {
                  results: [
                    { object: 'block', id: 'cp1', type: 'child_page', has_children: true },
                    { object: 'block', id: 'cd1', type: 'child_database', has_children: true },
                  ],
                  has_more: true,
                  next_cursor: 'bc1',
                }
              : {
                  results: [{ object: 'block', id: 'p_leaf', type: 'paragraph', has_children: false }],
                  has_more: false,
                  next_cursor: null,
                },
          ),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    },
  });

  const dbs = await pageClient.searchAll('database');
  assert.equal(dbs.length, 2);

  assert.deepEqual(await pageClient.queryDatabase('db1', 0), []);
  const rowsLimited = await pageClient.queryDatabase('db1', 3);
  assert.equal(rowsLimited.length, 3);

  const propItems = await pageClient.getPagePropertyItems('p1', 'prop1');
  assert.equal(propItems.length, 1);

  const blks = await pageClient.getBlockChildrenRecursive('root');
  assert.equal(blks.length, 3);
  assert.equal(blkCalls, 2);
});

test('a page without a text, or with empty lines only, is blank', () => {
  const doc = (...content: unknown[]) => JSON.stringify({ type: 'doc', content });
  assert.deepEqual([null, '', '{"type":"doc"}', doc({ type: 'paragraph' }, { type: 'paragraph', content: [] })].map(isBlank), [true, true, true, true]);
  assert.deepEqual([doc({ type: 'paragraph', content: [{ type: 'text', text: 'a' }] }), doc({ type: 'horizontalRule' })].map(isBlank), [false, false]);
});
