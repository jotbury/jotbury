// The tests' own setting (helpers/no-disk-wait.mjs): with it no connection waits for the disk, without it all do, as in production.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const ASK = `
  const { default: pg } = await import('pg');
  const db = await import('./src/db.ts');
  const { SUPER_CFG } = await import('./test/guests-helpers.ts');
  const client = new pg.Client(SUPER_CFG);
  await client.connect();
  const ask = 'SHOW synchronous_commit';
  const all = [client.query(ask).then((r) => r.rows), ...[db.appUserPrisma, db.appAuthPrisma, db.appWorkerPrisma].map((c) => c.$queryRawUnsafe(ask))];
  console.log((await Promise.all(all)).map(([row]) => row.synchronous_commit).join(' '));
  process.exit();`;

const ADDRESSES = ['APP_DATABASE_URL', 'AUTH_DATABASE_URL', 'WORKER_DATABASE_URL'];

/** What pg and the three clients of Prisma have in a process of its own, which gets none of the settings of this one. */
function settings(...preload: string[]): string {
  const env: NodeJS.ProcessEnv = { ...process.env, PGOPTIONS: undefined, NODE_TEST_CONTEXT: undefined };
  for (const name of ADDRESSES) env[name] = process.env[name]?.replace(/[?&]options=[^&]*/, '');
  return execFileSync(process.execPath, [...preload, '--input-type=module', '-e', ASK], { cwd: `${import.meta.dirname}/..`, env, encoding: 'utf8' }).trim();
}

test('the tests do not wait for the disk, and nothing else has that setting', () => {
  // Prisma has it only in an address that is given; a run on the local database without any goes on as before.
  const wanted = ['off', ...ADDRESSES.map((name) => (process.env[name] ? 'off' : 'on'))].join(' ');
  assert.equal(settings('--import', './test/helpers/no-disk-wait.mjs'), wanted);
  assert.equal(settings(), 'on on on on');
});
