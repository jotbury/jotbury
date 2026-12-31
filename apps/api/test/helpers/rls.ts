// Apply prisma/rls.sql to a test database at most once per version of that file.
//
// Why: rls.sql is a long run of DROP/CREATE TRIGGER, CREATE OR REPLACE FUNCTION, ALTER TABLE ... ENABLE ROW LEVEL SECURITY and
// policy DDL. Each statement takes ACCESS EXCLUSIVE (or SHARE ROW EXCLUSIVE) on its table, in file order, and keeps it until the
// whole file's implicit transaction ends. Running it from a test's before() while the app under test, its background workers
// (collab materialise, webhook and mail workers, the deferred commit-time stamp triggers) or a pool left by an earlier test file
// are doing ordinary two-table transactions is a lock-order deadlock (40P01), and the victim is whichever side Postgres picks:
// staging gate 2026-12-17, s4-files / s4-blocks-csp / security-definer-search-path.
//
// The fix is to not run it again. `pnpm db:test:setup` applies rls.sql once and stamps the database with the file's sha256
// (COMMENT ON SCHEMA public IS 'jotbury-rls:<sha256>'). `ensureRls` reads that stamp (a catalog read: no table lock) and returns
// without touching a table when it matches; otherwise it applies the file under one advisory lock, so two processes never apply
// it at once, and stamps the database. Not a test file: it only exports.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

/** Anything with pg's `query(text)` (a pg.Client or pg.PoolClient on a superuser connection). */
export interface RlsClient {
  query(text: string): Promise<{ rows: Array<Record<string, unknown>> }>;
}

export const RLS_MARKER_PREFIX = 'jotbury-rls:';
/** pg_advisory_lock key shared by every process that applies rls.sql to a test database (arbitrary, fixed). */
export const RLS_ADVISORY_LOCK_KEY = 7204190117;

const RLS_SQL_URL = new URL('../../prisma/rls.sql', import.meta.url);

/** sha256 (hex) of the current prisma/rls.sql bytes; `db-test-setup.sh` computes the same value with `shasum -a 256`. */
export function currentRlsSha(): { sql: string; sha: string } {
  const sql = readFileSync(RLS_SQL_URL, 'utf8');
  return { sql, sha: createHash('sha256').update(sql).digest('hex') };
}

/** The sha256 recorded by the last successful apply, or null when the database carries no stamp. */
export async function readRlsMarker(client: RlsClient): Promise<string | null> {
  const { rows } = await client.query(`SELECT obj_description('public'::regnamespace, 'pg_namespace') AS c`);
  const comment = rows[0]?.c;
  return typeof comment === 'string' && comment.startsWith(RLS_MARKER_PREFIX) ? comment.slice(RLS_MARKER_PREFIX.length) : null;
}

/**
 * Make sure the database has exactly the current rls.sql. Returns 'skipped' when the stamp already matches, 'applied' when this
 * call applied the file. Safe to call from any number of test files and processes.
 */
export async function ensureRls(client: RlsClient): Promise<'applied' | 'skipped'> {
  const { sql, sha } = currentRlsSha();
  if ((await readRlsMarker(client)) === sha) return 'skipped';
  await client.query(`SELECT pg_advisory_lock(${RLS_ADVISORY_LOCK_KEY})`);
  try {
    // Another process may have applied it while this one waited for the lock.
    if ((await readRlsMarker(client)) === sha) return 'skipped';
    try {
      await client.query((await lockAllTables(client)) + sql);
    } catch (err) {
      throw await explainApplyError(client, err);
    }
    await client.query(`COMMENT ON SCHEMA public IS '${RLS_MARKER_PREFIX}${sha}'`);
    return 'applied';
  } finally {
    await client.query(`SELECT pg_advisory_unlock(${RLS_ADVISORY_LOCK_KEY})`);
  }
}

/**
 * `LOCK TABLE <every public table, by name> IN ACCESS EXCLUSIVE MODE;`, or '' when there is none. Sent in front of the
 * file, inside its one implicit transaction, so the apply holds every table lock before its first catalog write.
 * Why (staging gate 2026-12-21, 40P01 in rls-once): run as one transaction, the file writes catalog rows (GRANT ... ON ALL
 * TABLES, CREATE OR REPLACE FUNCTION) and only later asks for ACCESS EXCLUSIVE on each table it alters. An autovacuum
 * that took SHARE UPDATE EXCLUSIVE on such a table in between, and whose pg_class in-place stats update then waits on the
 * apply's transaction, closes a cycle. Asking for every lock first means the apply only ever waits while it has written
 * nothing, so nobody waits on it: a waiting autovacuum is cancelled by the deadlock check, a manual VACUUM just finishes.
 * (The bootstrap and staging deploy run rls.sql through psql statement by statement, one short transaction each, so no
 * transaction there writes a table's catalog row and then waits for that table: this is the tests' whole-file apply only.)
 */
async function lockAllTables(client: RlsClient): Promise<string> {
  const { rows } = await client.query(
    `SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`,
  );
  return rows.length > 0 ? `LOCK TABLE ${rows.map((r) => String(r.t)).join(', ')} IN ACCESS EXCLUSIVE MODE;\n` : '';
}

/**
 * A failed apply, rethrown with what Postgres said about it, in the message itself (the staging gate's report keeps only the
 * `error:` line of a failing test). For a deadlock (40P01) pg's `detail` names the lock each side waited for and the
 * relations by oid; those oids are resolved to table names here, so the report says what the apply collided with
 * (staging gate 2026-12-18, test 902: only "deadlock detected" reached the report).
 */
export async function explainApplyError(client: RlsClient, err: unknown): Promise<Error> {
  if (!(err instanceof Error)) return new Error(`rls.sql apply failed: ${String(err)}`);
  const e = err as Error & { code?: string; detail?: string; where?: string };
  const parts = [`rls.sql apply failed: ${e.message}`];
  if (e.code) parts.push(`code=${e.code}`);
  if (e.detail) parts.push(`detail=${e.detail.replace(/\s+/g, ' ')}`);
  if (e.where) parts.push(`where=${e.where.replace(/\s+/g, ' ')}`);
  const oids = [...new Set([...(e.detail ?? '').matchAll(/relation (\d+)/g)].map((m) => m[1]))];
  if (oids.length > 0) {
    try {
      const { rows } = await client.query(`SELECT oid::text AS oid, relname FROM pg_class WHERE oid IN (${oids.join(',')})`);
      parts.push(`relations=${rows.map((r) => `${String(r.oid)}:${String(r.relname)}`).join(',')}`);
    } catch {
      parts.push('relations=unresolved');
    }
  }
  return new Error(parts.join(' | '), { cause: err });
}
