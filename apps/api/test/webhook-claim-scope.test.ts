// A delivery claim can be limited to given workspaces (test seam; production passes none and claims every workspace).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { appWorkerPrisma } from '../src/db.ts';

function superConfig(): pg.ConnectionConfig {
  if (!process.env.DATABASE_URL) return { host: '/tmp', user: 'postgres', database: 'notion_test' };
  const u = new URL(process.env.DATABASE_URL);
  const cfg: pg.ConnectionConfig = { user: u.username, database: u.pathname.replace(/^\//, ''), host: u.hostname };
  if (u.port) cfg.port = Number(u.port);
  if (u.password) cfg.password = u.password;
  return cfg;
}

const TAG = `cs${Date.now().toString(36)}`;
const c = new pg.Client(superConfig());
let connected = false;

after(async () => {
  if (connected) {
    await c.query(`DELETE FROM workspaces WHERE id LIKE '${TAG}%'`);
    await c.end();
  }
  await appWorkerPrisma.$disconnect();
});

test('claim with workspace ids leaves other workspaces\' due deliveries untouched', async () => {
  await c.connect();
  connected = true;
  for (const w of ['a', 'b']) {
    await c.query(`INSERT INTO workspaces(id,name,slug) VALUES ('${TAG}-${w}','x','${TAG}-${w}')`);
    await c.query(
      `INSERT INTO webhooks(id,workspace_id,url,secret_encrypted,created_by) VALUES ('${TAG}-wh-${w}','${TAG}-${w}','https://example.com/x','s','u')`,
    );
    await c.query(
      `INSERT INTO webhook_deliveries(id,webhook_id,workspace_id,event,payload,status,next_attempt_at)
       VALUES ('${TAG}-d-${w}','${TAG}-wh-${w}','${TAG}-${w}','page.create','{}','pending', now() - interval '1 minute')`,
    );
  }
  const claimed = await appWorkerPrisma.$queryRawUnsafe<Array<{ id: string }>>(
    `SELECT id FROM public.claim_webhook_deliveries(100, $1::text[])`,
    [`${TAG}-a`],
  );
  assert.deepEqual(claimed.map((r) => r.id), [`${TAG}-d-a`]);
  const other = await c.query(`SELECT status FROM webhook_deliveries WHERE id = '${TAG}-d-b'`);
  assert.equal(other.rows[0].status, 'pending', 'the other workspace\'s delivery was not claimed');
});

test('expand-contract: the one-argument and two-argument claims both exist, and a one-int call is not ambiguous', async () => {
  const sigs = await c.query<{ args: string }>(
    `SELECT pg_get_function_identity_arguments(oid) AS args FROM pg_proc
      WHERE proname = 'claim_webhook_deliveries' AND pronamespace = 'public'::regnamespace ORDER BY 1`,
  );
  assert.deepEqual(sigs.rows.map((r) => r.args), ['p_limit integer', 'p_limit integer, p_workspace_ids text[]']);

  // A claim over every workspace takes the 100 oldest due deliveries, also those other test runs left behind in a shared
  // database: this test's own have to be older than any of them.
  async function seed(w: string): Promise<void> {
    await c.query(
      `INSERT INTO workspaces(id,name,slug) VALUES ('${TAG}-${w}','x','${TAG}-${w}') ON CONFLICT DO NOTHING`,
    );
    await c.query(
      `INSERT INTO webhooks(id,workspace_id,url,secret_encrypted,created_by) VALUES ('${TAG}-wh-${w}','${TAG}-${w}','https://example.com/x','s','u') ON CONFLICT DO NOTHING`,
    );
    await c.query(`DELETE FROM webhook_deliveries WHERE id = '${TAG}-d-${w}'`);
    await c.query(
      `INSERT INTO webhook_deliveries(id,webhook_id,workspace_id,event,payload,status,next_attempt_at)
       VALUES ('${TAG}-d-${w}','${TAG}-wh-${w}','${TAG}-${w}','page.create','{}','pending', '2000-01-01')`,
    );
  }
  const mine = (rows: Array<{ id: string }>) => rows.map((r) => r.id).filter((id) => id === `${TAG}-d-c` || id === `${TAG}-d-d`).sort();

  // One int: resolves to the old function (a worker still running the previous build), claims every workspace.
  await seed('c');
  await seed('d');
  const one = await appWorkerPrisma.$queryRawUnsafe<Array<{ id: string }>>(`SELECT id FROM public.claim_webhook_deliveries(100)`);
  assert.deepEqual(mine(one), [`${TAG}-d-c`, `${TAG}-d-d`]);

  // Two args with NULL: every workspace, the production call of the new worker.
  await seed('c');
  await seed('d');
  const nul = await appWorkerPrisma.$queryRawUnsafe<Array<{ id: string }>>(
    `SELECT id FROM public.claim_webhook_deliveries($1::integer, $2::text[])`,
    100,
    null,
  );
  assert.deepEqual(mine(nul), [`${TAG}-d-c`, `${TAG}-d-d`]);
});
