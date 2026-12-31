// Ops safety nets: batched version-history retention, reset-token cleanup, CLI wrapper.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import {
  DEFAULT_BATCH_SIZE,
  DEFAULT_MAX_BATCHES,
  LOCK_KEYS,
  RESET_TOKEN_GRACE_DAYS,
  cleanupResetTokens,
  formatReport,
  parseArgs,
  pruneVersions,
  runCli,
  type Queryable,
} from '../scripts/ops-jobs.ts';

// Same superuser convention as the rest of the suite: DATABASE_URL when the runner provides one (the staging box does),
// otherwise the local socket as the current OS user (the Mac gate runs LOCAL_CHECK with no DATABASE_URL).
const DB_URL =
  process.env.DATABASE_URL ??
  `postgresql://${encodeURIComponent(process.env.USER || 'postgres')}@/notion_test?host=${encodeURIComponent('/tmp')}`;
const sup = new pg.Client({ connectionString: DB_URL });
await sup.connect();
after(async () => {
  await sup.end();
});

async function seedUserAndPage() {
  const userId = crypto.randomUUID();
  const wsId = crypto.randomUUID();
  const pageId = crypto.randomUUID();
  await sup.query(`INSERT INTO users (id, email, password_hash, name) VALUES ($1, $2, 'x', 'Ops Test')`, [
    userId,
    `ops-${userId}@example.test`,
  ]);
  await sup.query(`INSERT INTO workspaces (id, name, slug) VALUES ($1, 'Ops WS', 'ops-' || $1)`, [wsId]);
  await sup.query(`INSERT INTO pages (id, workspace_id, title) VALUES ($1, $2, 'Ops page')`, [pageId, wsId]);
  return { userId, wsId, pageId };
}

async function addVersion(s: { wsId: string; pageId: string }, ageDays: number, hourOffset = 0) {
  const id = crypto.randomUUID();
  const at = new Date(Date.now() - ageDays * 86_400_000);
  at.setUTCHours(10 + hourOffset, 0, 0, 0);
  await sup.query(
    `INSERT INTO page_versions (id, workspace_id, page_id, author_kind, reason, title, content_hash, created_at)
     VALUES ($1, $2, $3, 'user', 'edit', 'T', $1, $4::timestamptz)`,
    [id, s.wsId, s.pageId, at.toISOString()],
  );
  return id;
}

const survivors = async (pageId: string) =>
  new Set((await sup.query<{ id: string }>(`SELECT id FROM page_versions WHERE page_id = $1`, [pageId])).rows.map((r) => r.id));

test('prune-versions: reuses the existing retention rule, in bounded batches, idempotent', async () => {
  const s = await seedUserAndPage();
  const recent = await addVersion(s, 5);
  const d20a = await addVersion(s, 20, 0); // two inside the 30-day window on one UTC day: both must be kept
  const d20b = await addVersion(s, 20, 2);
  const d45a = await addVersion(s, 45, 0);
  const d45b = await addVersion(s, 45, 2);
  const d45c = await addVersion(s, 45, 4);
  const d46 = await addVersion(s, 46);
  const old1 = await addVersion(s, 400);
  const old2 = await addVersion(s, 401);
  const scoped = { dryRun: false, batchSize: 2, maxBatches: 50, pageId: s.pageId };

  const dry = await pruneVersions(sup, { ...scoped, dryRun: true });
  assert.equal(dry.status, 'ok');
  assert.equal(dry.matched, 4);
  assert.equal(dry.deleted, 0);
  assert.equal((await survivors(s.pageId)).size, 9, 'dry run changes nothing');

  const real = await pruneVersions(sup, scoped);
  assert.equal(real.deleted, 4);
  assert.equal(real.batches, 2, '4 rows at batch size 2 is exactly 2 deleting batches');
  const left = await survivors(s.pageId);
  assert.deepEqual([...left].sort(), [recent, d20a, d20b, d45c, d46].sort());
  for (const gone of [d45a, d45b, old1, old2]) assert.ok(!left.has(gone));

  const again = await pruneVersions(sup, scoped);
  assert.equal(again.deleted, 0);
  assert.equal(again.batches, 0);
});

test('prune-versions: the batch cap bounds one run and reports more=true', async () => {
  const s = await seedUserAndPage();
  for (let i = 0; i < 5; i++) await addVersion(s, 500 + i);
  const r = await pruneVersions(sup, { dryRun: false, batchSize: 2, maxBatches: 2, pageId: s.pageId });
  assert.equal(r.deleted, 4);
  assert.equal(r.batches, 2);
  assert.equal(r.more, true);
  assert.match(formatReport(r), /more=true/);
  const rest = await pruneVersions(sup, { dryRun: false, batchSize: 2, maxBatches: 2, pageId: s.pageId });
  assert.equal(rest.deleted, 1);
  assert.equal(rest.more, false);
});

test('prune_page_versions_batch rejects a non-positive limit', async () => {
  await assert.rejects(sup.query(`SELECT public.prune_page_versions_batch(0, false, NULL)`), /limit/);
  await assert.rejects(sup.query(`SELECT public.prune_page_versions_batch(NULL, false, NULL)`), /limit/);
});

test('prune_page_versions_batch cannot be run by the app role', async () => {
  const app = new pg.Client({
    connectionString: process.env.APP_DATABASE_URL ?? 'postgresql://notion_test_user@127.0.0.1:5432/notion_test',
  });
  await app.connect();
  try {
    await assert.rejects(app.query(`SELECT public.prune_page_versions_batch(1, true, NULL)`), /permission denied/);
  } finally {
    await app.end();
  }
});

async function addToken(userId: string, expiresDaysAgo: number, usedDaysAgo: number | null) {
  const id = crypto.randomUUID();
  await sup.query(
    `INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, used_at)
     VALUES ($1, $2, $1, timezone('UTC', now()) - make_interval(days => $3::int), ` +
      (usedDaysAgo === null ? 'NULL' : `timezone('UTC', now()) - make_interval(days => ${Number(usedDaysAgo)})`) +
      ')',
    [id, userId, expiresDaysAgo],
  );
  return id;
}
const tokenIds = async (userId: string) =>
  new Set((await sup.query<{ id: string }>(`SELECT id FROM password_reset_tokens WHERE user_id = $1`, [userId])).rows.map((r) => r.id));

test('cleanup-reset-tokens: deletes expired and used tokens older than 7 days only, in batches, idempotent', async () => {
  assert.equal(RESET_TOKEN_GRACE_DAYS, 7);
  const { userId } = await seedUserAndPage();
  const expiredOld = await addToken(userId, 10, null);
  const expiredOld2 = await addToken(userId, 8, null);
  const usedOld = await addToken(userId, -1, 9); // used 9 days ago, expiry still ahead (clock skew shape)
  const expiredRecent = await addToken(userId, 2, null);
  const usedRecent = await addToken(userId, 1, 3);
  const live = await addToken(userId, -1, null);

  const dry = await cleanupResetTokens(sup, { dryRun: true, batchSize: 2, maxBatches: 10, userId });
  assert.equal(dry.matched, 3);
  assert.equal(dry.deleted, 0);
  assert.equal((await tokenIds(userId)).size, 6);

  const real = await cleanupResetTokens(sup, { dryRun: false, batchSize: 2, maxBatches: 10, userId });
  assert.equal(real.deleted, 3);
  assert.equal(real.batches, 2);
  const left = await tokenIds(userId);
  assert.deepEqual([...left].sort(), [expiredRecent, usedRecent, live].sort());
  for (const gone of [expiredOld, expiredOld2, usedOld]) assert.ok(!left.has(gone));

  const again = await cleanupResetTokens(sup, { dryRun: false, batchSize: 2, maxBatches: 10, userId });
  assert.equal(again.deleted, 0);

  const capped = await addToken(userId, 20, null);
  await addToken(userId, 21, null);
  await addToken(userId, 22, null);
  const c = await cleanupResetTokens(sup, { dryRun: false, batchSize: 1, maxBatches: 2, userId });
  assert.equal(c.deleted, 2);
  assert.equal(c.more, true);
  assert.ok(capped);
});

test('the cleanup predicates are index-friendly (indexes exist and the planner can use them)', async () => {
  await sup.query('BEGIN');
  try {
    await sup.query('SET LOCAL enable_seqscan = off');
    const pv = await sup.query(
      `EXPLAIN SELECT id FROM page_versions WHERE created_at < now() - interval '30 days' ORDER BY created_at, id LIMIT 10`,
    );
    assert.match(pv.rows.map((r) => r['QUERY PLAN']).join('\n'), /page_versions_created_at_idx/);
    const tk = await sup.query(
      `EXPLAIN SELECT id FROM password_reset_tokens
        WHERE expires_at < timezone('UTC', now()) - interval '7 days' OR used_at < timezone('UTC', now()) - interval '7 days' LIMIT 10`,
    );
    const plan = tk.rows.map((r) => r['QUERY PLAN']).join('\n');
    assert.match(plan, /password_reset_tokens_expires_at_idx/);
    assert.match(plan, /password_reset_tokens_used_at_idx/);
  } finally {
    await sup.query('ROLLBACK');
  }
});

test('a job skips when another run holds its advisory lock, and releases it after', async () => {
  const other = new pg.Client({ connectionString: DB_URL });
  await other.connect();
  try {
    await other.query('SELECT pg_advisory_lock($1)', [LOCK_KEYS['prune-versions']]);
    const r = await pruneVersions(sup, { dryRun: false, batchSize: 10, maxBatches: 1 });
    assert.equal(r.status, 'skipped');
    assert.match(formatReport(r), /^skipped: prune-versions another run holds the lock$/);
    await other.query('SELECT pg_advisory_unlock($1)', [LOCK_KEYS['prune-versions']]);
    const ok = await pruneVersions(sup, { dryRun: true, batchSize: 10, maxBatches: 1 });
    assert.equal(ok.status, 'ok');
    const ok2 = await cleanupResetTokens(sup, { dryRun: true, batchSize: 10, maxBatches: 1 });
    assert.equal(ok2.status, 'ok');
    await other.query('SELECT pg_advisory_lock($1)', [LOCK_KEYS['cleanup-reset-tokens']]);
    const sk = await cleanupResetTokens(sup, { dryRun: false, batchSize: 10, maxBatches: 1 });
    assert.equal(sk.status, 'skipped');
  } finally {
    await other.end();
  }
});

test('a database failure becomes failed with only the error code, never the message', async () => {
  const boom: Queryable = {
    query: async () => {
      throw Object.assign(new Error('secret relation detail user@example.com'), { code: '42P01' });
    },
  };
  for (const fn of [pruneVersions, cleanupResetTokens]) {
    const r = await fn(boom, { dryRun: false, batchSize: 5, maxBatches: 1 });
    assert.equal(r.status, 'failed');
    assert.equal(r.errorCode, '42P01');
    assert.doesNotMatch(formatReport(r), /secret|example\.com/);
  }
  const noCode: Queryable = { query: async () => Promise.reject(new Error('x')) };
  assert.equal((await pruneVersions(noCode, { dryRun: true, batchSize: 5, maxBatches: 1 })).errorCode, 'UNKNOWN');
});

test('the lock is released when the job fails mid-run', async () => {
  const calls: string[] = [];
  const flaky: Queryable = {
    query: async (text: string) => {
      calls.push(text);
      if (text.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }], rowCount: 1 };
      if (text.includes('pg_advisory_unlock')) return { rows: [], rowCount: 1 };
      throw Object.assign(new Error('x'), { code: '57014' });
    },
  };
  const r = await pruneVersions(flaky, { dryRun: false, batchSize: 5, maxBatches: 1 });
  assert.equal(r.status, 'failed');
  assert.ok(calls.some((c) => c.includes('pg_advisory_unlock')));
});

test('formatReport: counts-only lines for every status', () => {
  assert.equal(
    formatReport({ job: 'prune-versions', status: 'ok', dryRun: false, matched: 0, deleted: 3, batches: 1, more: false }),
    'ok: prune-versions deleted=3 batches=1 more=false',
  );
  assert.equal(
    formatReport({ job: 'cleanup-reset-tokens', status: 'ok', dryRun: true, matched: 9, deleted: 0, batches: 0, more: false }),
    'ok: cleanup-reset-tokens dry-run matched=9',
  );
  assert.equal(
    formatReport({ job: 'prune-versions', status: 'failed', dryRun: false, matched: 0, deleted: 1, batches: 1, more: false, errorCode: '57014' }),
    'failed: prune-versions error=57014 deleted=1 batches=1',
  );
});

test('parseArgs: job, --dry-run, --batch-size, --max-batches, and bad input', () => {
  assert.deepEqual(parseArgs(['prune-versions']), {
    ok: true,
    job: 'prune-versions',
    dryRun: false,
    batchSize: DEFAULT_BATCH_SIZE,
    maxBatches: DEFAULT_MAX_BATCHES,
  });
  assert.deepEqual(parseArgs(['cleanup-reset-tokens', '--dry-run', '--batch-size', '50', '--max-batches=3']), {
    ok: true,
    job: 'cleanup-reset-tokens',
    dryRun: true,
    batchSize: 50,
    maxBatches: 3,
  });
  for (const bad of [
    [],
    ['nope'],
    ['prune-versions', '--wat'],
    ['prune-versions', '--batch-size', '0'],
    ['prune-versions', '--batch-size', 'abc'],
    ['prune-versions', '--batch-size'],
    ['prune-versions', '--max-batches', '-1'],
    ['prune-versions', '--batch-size', '100001'],
    ['prune-versions', 'cleanup-reset-tokens'],
  ]) {
    const r = parseArgs(bad);
    assert.equal(r.ok, false, JSON.stringify(bad));
  }
});

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { log: (s: string) => out.push(s), error: (s: string) => err.push(s) } };
}

test('runCli: usage error, missing URL, dry run, real run, connect failure', async () => {
  let c = capture();
  assert.equal(await runCli([], {}, c.io), 2);
  assert.match(c.err[0], /^failed: usage/);

  c = capture();
  assert.equal(await runCli(['prune-versions'], {}, c.io), 1);
  assert.equal(c.err[0], 'failed: SWEEP_DATABASE_URL is not set');

  c = capture();
  assert.equal(await runCli(['prune-versions', '--dry-run'], { SWEEP_DATABASE_URL: DB_URL }, c.io), 0);
  assert.match(c.out[0], /^ok: prune-versions dry-run matched=\d+$/);

  c = capture();
  assert.equal(await runCli(['cleanup-reset-tokens'], { SWEEP_DATABASE_URL: DB_URL }, c.io), 0);
  assert.match(c.out[0], /^ok: cleanup-reset-tokens deleted=\d+ batches=\d+ more=(true|false)$/);

  c = capture();
  const code = await runCli(['prune-versions'], { SWEEP_DATABASE_URL: DB_URL }, c.io, async () => {
    throw Object.assign(new Error('refused host=10.0.0.1'), { code: 'ECONNREFUSED' });
  });
  assert.equal(code, 1);
  assert.equal(c.err[0], 'failed: prune-versions error=ECONNREFUSED');

  c = capture();
  const code2 = await runCli(['prune-versions'], { SWEEP_DATABASE_URL: DB_URL }, c.io, async () => {
    throw new Error('x');
  });
  assert.equal(code2, 1);
  assert.equal(c.err[0], 'failed: prune-versions error=UNKNOWN');
});

test('runCli: skipped exits 0 on stdout, failed exits 1 on stderr, client always closed', async () => {
  let ended = 0;
  const fake = (status: 'skipped' | 'failed') => async () => ({
    query: async (text: string) => {
      if (text.includes('pg_try_advisory_lock')) return { rows: [{ locked: status !== 'skipped' }], rowCount: 1 };
      if (text.includes('pg_advisory_unlock')) return { rows: [], rowCount: 1 };
      throw Object.assign(new Error('x'), { code: 'XX000' });
    },
    end: async () => {
      ended++;
    },
  });
  let c = capture();
  assert.equal(await runCli(['prune-versions'], { SWEEP_DATABASE_URL: 'x' }, c.io, fake('skipped')), 0);
  assert.match(c.out[0], /^skipped: /);
  c = capture();
  assert.equal(await runCli(['prune-versions'], { SWEEP_DATABASE_URL: 'x' }, c.io, fake('failed')), 1);
  assert.match(c.err[0], /^failed: prune-versions error=XX000/);
  assert.equal(ended, 2);
});

test('the CLI entry file runs the job from process.argv/env and sets the exit code', async () => {
  const prevArgv = process.argv;
  const prevUrl = process.env.SWEEP_DATABASE_URL;
  const prevExit = process.exitCode;
  const logs: string[] = [];
  const origLog = console.log;
  console.log = (s: string) => void logs.push(String(s));
  try {
    process.argv = ['node', 'ops-jobs-cli.ts', 'cleanup-reset-tokens', '--dry-run'];
    process.env.SWEEP_DATABASE_URL = DB_URL;
    await import('../scripts/ops-jobs-cli.ts');
    assert.equal(process.exitCode, 0);
    assert.match(logs[0], /^ok: cleanup-reset-tokens dry-run matched=\d+$/);
  } finally {
    console.log = origLog;
    process.argv = prevArgv;
    if (prevUrl === undefined) delete process.env.SWEEP_DATABASE_URL;
    else process.env.SWEEP_DATABASE_URL = prevUrl;
    process.exitCode = prevExit;
  }
});

test('an unlock failure is swallowed, and a null rowCount counts as zero deleted', async () => {
  const fake: Queryable = {
    query: async (text: string) => {
      if (text.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }], rowCount: 1 };
      if (text.includes('pg_advisory_unlock')) throw new Error('connection gone');
      return { rows: [], rowCount: null };
    },
  };
  const r = await cleanupResetTokens(fake, { dryRun: false, batchSize: 5, maxBatches: 3 });
  assert.equal(r.status, 'ok');
  assert.equal(r.deleted, 0);
});
