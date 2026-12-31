// Jotbury — P0 tenancy isolation test (the #1 Goldfish blocker, proven fixed).
//
// Precondition: the DB is migrated (Prisma, as superuser) and prisma/rls.sql has
// been applied (grants + RLS). Three connection strings are required in the env:
//   DATABASE_URL     — Prisma's superuser URL (used only to migrate the schema)
//   SUPER_PG_URL     — a node-pg superuser URL (used only to seed test data; bypasses RLS)
//   APP_DATABASE_URL — the non-superuser, non-owner app role (subject to RLS)
//
// The app role is the realistic runtime role. If RLS is misconfigured, the
// cross-workspace queries below LEAK and the test fails.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

// In test mode the app role defaults to the local trust-auth dev database so the
// suite runs without env setup; CI / production always set the real URL.
const APP_URL =
  process.env.APP_DATABASE_URL ?? 'postgresql://notion_test_user@127.0.0.1:5432/notion_test';

// Superuser setup connection: local dev Unix socket (peer auth, no password).
// DATABASE_URL (superuser) lets parallel build streams each use their own cloned test database.
const SUPER_CFG: pg.ConnectionConfig = process.env.DATABASE_URL
  ? pgConfig(process.env.DATABASE_URL)
  : { host: '/tmp', user: 'postgres', database: 'notion_test' };

function pgConfig(url: string): pg.ConnectionConfig {
  const u = new URL(url);
  const cfg: pg.ConnectionConfig = {
    user: u.username,
    database: u.pathname.replace(/^\//, ''),
    host: u.hostname,
  };
  if (u.port) cfg.port = Number(u.port);
  if (u.password) cfg.password = u.password;
  return cfg;
}

let superC: pg.Client;
let appC: pg.Client;
const ids: Record<string, string> = {};

before(async () => {
  superC = new pg.Client(SUPER_CFG);
  appC = new pg.Client(pgConfig(APP_URL));
  await superC.connect();
  await appC.connect();

  // Own rows only, under unique names: never TRUNCATE. Every local run (other worktrees, the staging gate's Mac
  // coverage run) shares notion_test, and a whole-table TRUNCATE here deleted the invites and refresh tokens of
  // whatever run was going at the same time ("invite not found", sessions turning 401 mid-file).
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  ids.alice = (await superC.query(
    `INSERT INTO users (id, email, password_hash, name) VALUES (gen_random_uuid()::text,$1,'x','Alice') RETURNING id;`,
    [`tenancy-alice-${uniq}@jotbury.local`]
  )).rows[0].id;
  ids.bob = (await superC.query(
    `INSERT INTO users (id, email, password_hash, name) VALUES (gen_random_uuid()::text,$1,'x','Bob') RETURNING id;`,
    [`tenancy-bob-${uniq}@jotbury.local`]
  )).rows[0].id;
  ids.wsA = (await superC.query(
    `INSERT INTO workspaces (id, name, slug) VALUES (gen_random_uuid()::text,'Workspace A',$1) RETURNING id;`,
    [`ws-a-${uniq}`]
  )).rows[0].id;
  ids.wsB = (await superC.query(
    `INSERT INTO workspaces (id, name, slug) VALUES (gen_random_uuid()::text,'Workspace B',$1) RETURNING id;`,
    [`ws-b-${uniq}`]
  )).rows[0].id;
  await superC.query(
    `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1,$2,'owner');`,
    [ids.wsA, ids.alice]
  );
  await superC.query(
    `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1,$2,'owner');`,
    [ids.wsB, ids.bob]
  );
  ids.pageA = (await superC.query(
    `INSERT INTO pages (id, workspace_id, title, position, created_by) VALUES (gen_random_uuid()::text,$1,'Secret A page','V',$2) RETURNING id;`,
    [ids.wsA, ids.alice]
  )).rows[0].id;
});

after(async () => {
  if (superC && ids.wsA) {
    await superC.query('DELETE FROM pages WHERE workspace_id = ANY($1::text[])', [[ids.wsA, ids.wsB]]);
    await superC.query('DELETE FROM workspaces WHERE id = ANY($1::text[])', [[ids.wsA, ids.wsB]]);
    await superC.query('DELETE FROM users WHERE id = ANY($1::text[])', [[ids.alice, ids.bob]]);
  }
  await superC?.end();
  await appC?.end();
});

/** Run a pages query AS `userId` via the app role, with RLS identity set locally. */
async function pagesFor(userId: string): Promise<Array<{ id: string; title: string }>> {
  await appC.query('BEGIN');
  try {
    await appC.query(`SELECT set_config('app.user_id', $1, true);`, [userId]);
    const r = await appC.query(`SELECT id, title FROM pages ORDER BY title;`);
    await appC.query('COMMIT');
    return r.rows;
  } catch (e) {
    await appC.query('ROLLBACK');
    throw e;
  }
}

test('a member sees only their own workspace pages', async () => {
  const rows = await pagesFor(ids.alice);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].title, 'Secret A page');
});

test('a member of a different workspace sees zero pages (no leak)', async () => {
  const rows = await pagesFor(ids.bob);
  assert.equal(rows.length, 0, 'Bob (workspace B) must not see workspace A pages');
});

test('a member cannot read a specific other-workspace page by id', async () => {
  await appC.query('BEGIN');
  try {
    await appC.query(`SELECT set_config('app.user_id', $1, true);`, [ids.bob]);
    const r = await appC.query(`SELECT id FROM pages WHERE id = $1;`, [ids.pageA]);
    await appC.query('COMMIT');
    assert.equal(r.rows.length, 0, 'direct id read must be blocked by RLS');
  } catch (e) {
    await appC.query('ROLLBACK');
    throw e;
  }
});

test('an unauthenticated query (no app.user_id) sees nothing (fail-closed)', async () => {
  await appC.query('BEGIN');
  try {
    await appC.query(`SELECT set_config('app.user_id', '', true);`);
    const r = await appC.query(`SELECT id FROM pages;`);
    await appC.query('COMMIT');
    assert.equal(r.rows.length, 0);
  } catch (e) {
    await appC.query('ROLLBACK');
    throw e;
  }
});

test('sanity: the superuser (bypasses RLS) sees the data — proving RLS is the filter', async () => {
  const pages = await superC.query(`SELECT count(*)::int AS n FROM pages WHERE workspace_id = ANY($1::text[]);`, [[ids.wsA, ids.wsB]]);
  assert.equal(pages.rows[0].n, 1, 'the page exists; isolation comes from RLS, not missing rows');
  const ws = await superC.query(`SELECT count(*)::int AS n FROM workspaces WHERE id = ANY($1::text[]);`, [[ids.wsA, ids.wsB]]);
  assert.equal(ws.rows[0].n, 2);
});
