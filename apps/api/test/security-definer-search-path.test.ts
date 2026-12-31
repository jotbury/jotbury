// Jotbury — every SECURITY DEFINER function pins its search_path and ends it with pg_temp, so a session
// cannot shadow tables or functions with temporary objects (review 2026-11-21, swept the same day).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { ensureRls } from './helpers/rls.ts';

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
before(async () => {
  c = new pg.Client(SUPER_CFG);
  await c.connect();
  // Make sure the database has the current rls.sql (applied once, see helpers/rls.ts) so the test checks what a deploy would install.
  await ensureRls(c);
});
after(async () => {
  await c.end();
});

test('every SECURITY DEFINER function in public has search_path = public, pg_temp', async () => {
  const { rows } = await c.query<{ proname: string; args: string; cfg: string[] | null }>(
    `SELECT p.proname, pg_get_function_identity_arguments(p.oid) AS args, p.proconfig AS cfg
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.prosecdef
      ORDER BY 1, 2`,
  );
  assert.ok(rows.length > 50, 'expected the whole set of definer functions');
  const bad = rows.filter((r) => !(r.cfg ?? []).some((x) => /^search_path=public, pg_temp$/.test(x)));
  assert.deepEqual(
    bad.map((r) => `${r.proname}(${r.args})`),
    [],
    'these SECURITY DEFINER functions are missing search_path = public, pg_temp',
  );
});
