/**
 * Jotbury — one-shot maintenance jobs (ops safety nets). NOT scheduled.
 *
 *   SWEEP_DATABASE_URL=... node apps/api/scripts/ops-jobs-cli.ts prune-versions       [--dry-run] [--batch-size N] [--max-batches N]
 *   SWEEP_DATABASE_URL=... node apps/api/scripts/ops-jobs-cli.ts cleanup-reset-tokens [--dry-run] [--batch-size N] [--max-batches N]
 *
 * SWEEP_DATABASE_URL must be a privileged role (same rule as sweep-orphan-images.ts). Every run prints ONE counts-only
 * line: `ok: ...`, `skipped: ...` or `failed: ...`. Never prints ids, page content, emails or error text.
 * Each job holds a Postgres advisory lock so two runs never overlap, and deletes in bounded batches.
 */

export const DEFAULT_BATCH_SIZE = 1000;
export const DEFAULT_MAX_BATCHES = 200;
const MAX_BATCH_SIZE = 100_000;
export const RESET_TOKEN_GRACE_DAYS = 7;

export type JobName = 'prune-versions' | 'cleanup-reset-tokens';
export const LOCK_KEYS: Record<JobName, number> = { 'prune-versions': 727_001, 'cleanup-reset-tokens': 727_002 };

export interface Queryable {
  query(text: string, params?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }>;
}

export interface JobOptions {
  dryRun: boolean;
  batchSize: number;
  maxBatches: number;
  /** Test/ops scope: restrict a run to one page (prune-versions). */
  pageId?: string;
  /** Test/ops scope: restrict a run to one user (cleanup-reset-tokens). */
  userId?: string;
}

export interface JobResult {
  job: JobName;
  status: 'ok' | 'skipped' | 'failed';
  dryRun: boolean;
  matched: number;
  deleted: number;
  batches: number;
  more: boolean;
  errorCode?: string;
}

export function formatReport(r: JobResult): string {
  if (r.status === 'skipped') return `skipped: ${r.job} another run holds the lock`;
  if (r.status === 'failed') return `failed: ${r.job} error=${r.errorCode} deleted=${r.deleted} batches=${r.batches}`;
  if (r.dryRun) return `ok: ${r.job} dry-run matched=${r.matched}`;
  return `ok: ${r.job} deleted=${r.deleted} batches=${r.batches} more=${r.more}`;
}

/** Runs `work` under the job's advisory lock; maps lock contention to skipped and any error to failed (code only). */
async function withJob(
  db: Queryable,
  job: JobName,
  opts: JobOptions,
  work: (result: JobResult) => Promise<void>,
): Promise<JobResult> {
  const result: JobResult = { job, status: 'ok', dryRun: opts.dryRun, matched: 0, deleted: 0, batches: 0, more: false };
  let locked = false;
  try {
    const got = await db.query('SELECT pg_try_advisory_lock($1) AS locked', [LOCK_KEYS[job]]);
    locked = got.rows[0].locked === true;
    if (!locked) {
      result.status = 'skipped';
      return result;
    }
    await work(result);
  } catch (err) {
    result.status = 'failed';
    result.errorCode = (err as { code?: string })?.code ?? 'UNKNOWN';
  } finally {
    if (locked) await db.query('SELECT pg_advisory_unlock($1)', [LOCK_KEYS[job]]).catch(() => undefined);
  }
  return result;
}

/** Loop `step` (one bounded delete returning rows deleted) until it deletes less than a full batch or the cap is hit. */
async function runBatches(result: JobResult, opts: JobOptions, step: () => Promise<number>): Promise<void> {
  while (result.batches < opts.maxBatches) {
    const n = await step();
    if (n === 0) return;
    result.deleted += n;
    result.batches++;
    if (n < opts.batchSize) return;
  }
  // Cap reached after a full batch: there may be more. One cheap probe tells us.
  result.more = true;
}

/** Version-history retention: the existing rule in prune_page_versions(), applied in bounded batches. */
export function pruneVersions(db: Queryable, opts: JobOptions): Promise<JobResult> {
  return withJob(db, 'prune-versions', opts, async (result) => {
    const page = opts.pageId ?? null;
    if (opts.dryRun) {
      const r = await db.query('SELECT public.prune_page_versions_batch($1, true, $2) AS n', [opts.batchSize, page]);
      result.matched = Number(r.rows[0].n);
      return;
    }
    await runBatches(result, opts, async () => {
      const r = await db.query('SELECT public.prune_page_versions_batch($1, false, $2) AS n', [opts.batchSize, page]);
      return Number(r.rows[0].n);
    });
    if (result.more) {
      const left = await db.query('SELECT public.prune_page_versions_batch($1, true, $2) AS n', [opts.batchSize, page]);
      result.more = Number(left.rows[0].n) > 0;
    }
  });
}

const TOKEN_CUTOFF = `timezone('UTC', now()) - make_interval(days => ${RESET_TOKEN_GRACE_DAYS})`;
const TOKEN_PREDICATE = `(expires_at < ${TOKEN_CUTOFF} OR used_at < ${TOKEN_CUTOFF})`;

/** Delete expired and used password-reset tokens more than 7 days old, in bounded batches. */
export function cleanupResetTokens(db: Queryable, opts: JobOptions): Promise<JobResult> {
  return withJob(db, 'cleanup-reset-tokens', opts, async (result) => {
    const user = opts.userId ?? null;
    const scope = 'AND ($1::text IS NULL OR user_id = $1)';
    if (opts.dryRun) {
      const r = await db.query(`SELECT count(*)::int AS n FROM password_reset_tokens WHERE ${TOKEN_PREDICATE} ${scope}`, [user]);
      result.matched = Number(r.rows[0].n);
      return;
    }
    await runBatches(result, opts, async () => {
      const r = await db.query(
        `DELETE FROM password_reset_tokens WHERE id IN (
           SELECT id FROM password_reset_tokens WHERE ${TOKEN_PREDICATE} ${scope} ORDER BY expires_at, id LIMIT $2)`,
        [user, opts.batchSize],
      );
      return r.rowCount ?? 0;
    });
    if (result.more) {
      const left = await db.query(`SELECT 1 FROM password_reset_tokens WHERE ${TOKEN_PREDICATE} ${scope} LIMIT 1`, [user]);
      result.more = left.rows.length > 0;
    }
  });
}

export type ParsedArgs =
  | { ok: true; job: JobName; dryRun: boolean; batchSize: number; maxBatches: number }
  | { ok: false };

function posInt(v: string | undefined, max: number): number | null {
  if (v === undefined || !/^\d+$/.test(v)) return null;
  const n = Number(v);
  return n >= 1 && n <= max ? n : null;
}

export function parseArgs(argv: string[]): ParsedArgs {
  let job: JobName | null = null;
  let dryRun = false;
  let batchSize = DEFAULT_BATCH_SIZE;
  let maxBatches = DEFAULT_MAX_BATCHES;
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i];
    let inline: string | undefined;
    const eq = a.indexOf('=');
    if (a.startsWith('--') && eq > 0) {
      inline = a.slice(eq + 1);
      a = a.slice(0, eq);
    }
    if (a === 'prune-versions' || a === 'cleanup-reset-tokens') {
      if (job) return { ok: false };
      job = a;
    } else if (a === '--dry-run') {
      dryRun = true;
    } else if (a === '--batch-size' || a === '--max-batches') {
      const raw = inline ?? argv[++i];
      const n = posInt(raw, a === '--batch-size' ? MAX_BATCH_SIZE : 1_000_000);
      if (n === null) return { ok: false };
      if (a === '--batch-size') batchSize = n;
      else maxBatches = n;
    } else {
      return { ok: false };
    }
  }
  return job ? { ok: true, job, dryRun, batchSize, maxBatches } : { ok: false };
}

export interface Out {
  log(line: string): void;
  error(line: string): void;
}
type Closable = Queryable & { end(): Promise<void> };

async function defaultConnect(url: string): Promise<Closable> {
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  return client as unknown as Closable;
}

/** Returns the process exit code: 0 ok or skipped, 1 failed, 2 usage. */
export async function runCli(
  argv: string[],
  env: Record<string, string | undefined>,
  out: Out,
  connect: (url: string) => Promise<Closable> = defaultConnect,
): Promise<number> {
  const args = parseArgs(argv);
  if (!args.ok) {
    out.error('failed: usage: ops-jobs-cli.ts <prune-versions|cleanup-reset-tokens> [--dry-run] [--batch-size N] [--max-batches N]');
    return 2;
  }
  const url = env.SWEEP_DATABASE_URL;
  if (!url) {
    out.error('failed: SWEEP_DATABASE_URL is not set');
    return 1;
  }
  let db: Closable;
  try {
    db = await connect(url);
  } catch (err) {
    out.error(`failed: ${args.job} error=${(err as { code?: string })?.code ?? 'UNKNOWN'}`);
    return 1;
  }
  try {
    const run = args.job === 'prune-versions' ? pruneVersions : cleanupResetTokens;
    const result = await run(db, args);
    const line = formatReport(result);
    (result.status === 'failed' ? out.error : out.log)(line);
    return result.status === 'failed' ? 1 : 0;
  } finally {
    await db.end();
  }
}
