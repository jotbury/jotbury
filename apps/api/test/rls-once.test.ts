// ensureRls (test/helpers/rls.ts): rls.sql is applied at most once per version of the file, under one advisory lock.
// Why it exists: re-applying it from many test files' before() deadlocked (40P01) against the app's own connections.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import pg from 'pg';
import {
  currentRlsSha,
  ensureRls,
  explainApplyError,
  readRlsMarker,
  RLS_ADVISORY_LOCK_KEY,
  RLS_MARKER_PREFIX,
  type RlsClient,
} from './helpers/rls.ts';

function pgConfig(url: string): pg.ConnectionConfig {
  const u = new URL(url);
  const cfg: pg.ConnectionConfig = { user: u.username, database: u.pathname.replace(/^\//, ''), host: u.hostname };
  if (u.port) cfg.port = Number(u.port);
  if (u.password) cfg.password = u.password;
  return cfg;
}

const SUPER_CFG: pg.ConnectionConfig = process.env.DATABASE_URL
  ? pgConfig(process.env.DATABASE_URL)
  : { host: '/tmp', user: 'postgres', database: 'notion_test' };

let c: pg.Client;
let c2: pg.Client;
const { sha } = currentRlsSha();

const setComment = (client: pg.Client, text: string | null) =>
  client.query(`COMMENT ON SCHEMA public IS ${text === null ? 'NULL' : `'${text}'`}`);

// A database of its own. To apply rls.sql is to lock every table, and in the database that all test files share the ones that
// ran at the same moment failed with it (40P01), or applied the file again because the stamp was gone.
const OWN_CFG = { ...SUPER_CFG, database: `${SUPER_CFG.database}_rls_once` };
const MIGRATIONS = new URL('../prisma/migrations/', import.meta.url);
let shared: pg.Client;

before(async () => {
  shared = new pg.Client(SUPER_CFG);
  await shared.connect();
  await shared.query(`DROP DATABASE IF EXISTS "${OWN_CFG.database}" WITH (FORCE)`); // left by a run that was killed
  await shared.query(`CREATE DATABASE "${OWN_CFG.database}" TEMPLATE template0`);
  c = new pg.Client(OWN_CFG);
  c2 = new pg.Client(OWN_CFG);
  await Promise.all([c.connect(), c2.connect()]);
  for (const name of readdirSync(MIGRATIONS).filter((n) => /^\d/.test(n)).sort()) {
    await c.query(readFileSync(new URL(`${name}/migration.sql`, MIGRATIONS), 'utf8'));
  }
});
after(async () => {
  await Promise.all([c.end(), c2.end()]);
  await shared.query(`DROP DATABASE "${OWN_CFG.database}" WITH (FORCE)`);
  await shared.end();
});

test('the sha is the sha256 of the file bytes, and the shell line db-test-setup.sh uses agrees with it', () => {
  const direct = createHash('sha256').update(readFileSync(new URL('../prisma/rls.sql', import.meta.url))).digest('hex');
  assert.equal(sha, direct);
  const viaShell = execFileSync('sh', ['-c', '(sha256sum prisma/rls.sql 2>/dev/null || shasum -a 256 prisma/rls.sql) | cut -d" " -f1'], {
    cwd: new URL('..', import.meta.url),
    encoding: 'utf8',
  }).trim();
  assert.equal(viaShell, sha);
});

test('readRlsMarker: no comment, a foreign comment and a stamp', async () => {
  await setComment(c, null);
  assert.equal(await readRlsMarker(c), null);
  await setComment(c, 'standard public schema');
  assert.equal(await readRlsMarker(c), null);
  await setComment(c, `${RLS_MARKER_PREFIX}abc`);
  assert.equal(await readRlsMarker(c), 'abc');
});

test('a stale or missing stamp applies rls.sql once and stamps the current sha', async () => {
  await setComment(c, `${RLS_MARKER_PREFIX}stale`);
  assert.equal(await ensureRls(c), 'applied');
  assert.equal(await readRlsMarker(c), sha);
  await setComment(c, null);
  assert.equal(await ensureRls(c), 'applied');
  assert.equal(await readRlsMarker(c), sha);
});

test('a matching stamp skips without touching any table (an ACCESS EXCLUSIVE lock held elsewhere does not block it)', async () => {
  await ensureRls(c);
  await c2.query('BEGIN');
  try {
    await c2.query('LOCK TABLE public.pages, public.blocks IN ACCESS EXCLUSIVE MODE');
    const raced = await Promise.race([
      ensureRls(c),
      new Promise<string>((resolve) => setTimeout(() => resolve('BLOCKED'), 3000)),
    ]);
    assert.equal(raced, 'skipped');
  } finally {
    await c2.query('ROLLBACK');
  }
});

test('two concurrent callers with a stale stamp: exactly one applies, the other waits on the advisory lock and skips', async () => {
  await setComment(c, `${RLS_MARKER_PREFIX}stale`);
  const results = await Promise.all([ensureRls(c), ensureRls(c2)]);
  assert.deepEqual([...results].sort(), ['applied', 'skipped']);
  assert.equal(await readRlsMarker(c), sha);
});

test('an apply takes every table lock before it writes a catalog row, so a VACUUM holding a table cannot deadlock with it', async () => {
  // Staging gate 2026-12-21 (40P01, tests 970-972): autovacuum held SHARE UPDATE EXCLUSIVE on page_touch_queue and its
  // in-place stats update of that table's pg_class row waited on the apply's transaction, which had already changed the
  // row (GRANT ... ON ALL TABLES) and then asked for ACCESS EXCLUSIVE on the table. Here c2 plays the vacuum: it holds the
  // same lock and, once the apply waits for it, asks for that pg_class row without waiting.
  await setComment(c, `${RLS_MARKER_PREFIX}stale`);
  const { rows: pidRows } = await c.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
  const applyPid = pidRows[0].pid;
  // Polled from a third connection: pg_stat_activity is snapshotted once per transaction.
  const watcher = new pg.Client(OWN_CFG);
  await watcher.connect();
  await c2.query('BEGIN');
  let applying: Promise<'applied' | 'skipped'> | null = null;
  try {
    await c2.query('LOCK TABLE public.page_touch_queue IN SHARE UPDATE EXCLUSIVE MODE'); // what (auto)vacuum holds
    applying = ensureRls(c);
    let waiting = false;
    for (let i = 0; i < 500 && !waiting; i++) {
      const { rows } = await watcher.query(
        `SELECT 1 FROM pg_locks WHERE pid = $1 AND NOT granted AND relation = 'public.page_touch_queue'::regclass`,
        [applyPid],
      );
      waiting = rows.length > 0;
      if (!waiting) await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(waiting, 'the apply waits for the table the vacuum holds');
    // Throws 55P03 (lock_not_available) when the apply's open transaction has already changed the row.
    await c2.query(`SELECT 1 FROM pg_class WHERE oid = 'public.page_touch_queue'::regclass FOR UPDATE NOWAIT`);
  } finally {
    await c2.query('COMMIT');
    await watcher.end();
  }
  assert.equal(await applying, 'applied');
  assert.equal(await readRlsMarker(c), sha);
});

test('a failed apply leaves no stamp, releases the advisory lock and rethrows', async () => {
  const seen: string[] = [];
  const failing: RlsClient = {
    async query(text: string) {
      seen.push(text);
      if (text.includes('obj_description')) return { rows: [{ c: null }] };
      if (text.length > 1000) throw new Error('boom');
      return { rows: [] };
    },
  };
  await assert.rejects(() => ensureRls(failing), /boom/);
  assert.ok(seen.some((q) => q.includes(`pg_advisory_lock(${RLS_ADVISORY_LOCK_KEY})`)));
  assert.ok(seen.some((q) => q.includes(`pg_advisory_unlock(${RLS_ADVISORY_LOCK_KEY})`)));
  assert.ok(!seen.some((q) => q.startsWith('COMMENT ON SCHEMA')));
});

test('a failed apply reports pg code, detail, where and the named relations by table name (gate evidence keeps only the message)', async () => {
  const { rows } = await c.query<{ oid: string }>(`SELECT 'public.pages'::regclass::oid::text AS oid`);
  const pagesOid = rows[0].oid;
  const dl = Object.assign(new Error('deadlock detected'), {
    code: '40P01',
    detail: `Process 1 waits for AccessExclusiveLock on relation ${pagesOid} of database 5; blocked by process 2.\nProcess 2 waits for RowExclusiveLock on relation ${pagesOid} of database 5; blocked by process 1.`,
    where: 'SQL statement\n "ALTER TABLE pages"',
  });
  const explained = await explainApplyError(c, dl);
  assert.equal(
    explained.message,
    `rls.sql apply failed: deadlock detected | code=40P01 | detail=Process 1 waits for AccessExclusiveLock on relation ${pagesOid} of database 5; blocked by process 2. Process 2 waits for RowExclusiveLock on relation ${pagesOid} of database 5; blocked by process 1. | where=SQL statement "ALTER TABLE pages" | relations=${pagesOid}:pages`,
  );
  assert.equal(explained.cause, dl);
  // The lookup itself failing still reports what Postgres said.
  const broken: RlsClient = { query: async () => { throw new Error('connection gone'); } };
  assert.match((await explainApplyError(broken, dl)).message, /code=40P01 \| detail=.* \| relations=unresolved$/);
  // No detail: no lookup, just the message.
  assert.equal((await explainApplyError(broken, new Error('syntax error'))).message, 'rls.sql apply failed: syntax error');
  // A non-Error throw.
  assert.equal((await explainApplyError(broken, 'odd')).message, 'rls.sql apply failed: odd');
});
