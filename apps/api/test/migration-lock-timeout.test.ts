// The row_version migration must give up after 5 seconds when a long transaction holds `pages`, instead of queueing
// production traffic behind an ACCESS EXCLUSIVE request. It is sent to Postgres as ONE multi-statement simple query,
// exactly as Prisma Migrate does (also proven with a real `prisma migrate deploy`).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import pg from 'pg';

// Connect with the whole URL, as the app and the other tests do: the staging box puts the SCRAM password in it.
const cfg: pg.ConnectionConfig = process.env.DATABASE_URL
  ? { connectionString: process.env.DATABASE_URL }
  : { host: '/tmp', user: 'postgres', database: 'notion_test' };

test('review3 2: the migration times out in about 5 seconds against a held lock and leaves no session setting behind', async () => {
  const admin = new pg.Client(cfg);
  await admin.connect();
  const scratch = `lockprobe_${Date.now().toString(36)}`;
  await admin.query(`CREATE SCHEMA ${scratch}`);
  const holder = new pg.Client(cfg);
  const migrator = new pg.Client(cfg);
  await holder.connect();
  await migrator.connect();
  try {
    const sql = fs
      .readFileSync(new URL('../prisma/migrations/20261217120000_page_row_version/migration.sql', import.meta.url), 'utf8')
      .replace(/"pages"/g, `${scratch}.pages`);
    await admin.query(`CREATE TABLE ${scratch}.pages (id text)`);
    await holder.query(`BEGIN; SELECT * FROM ${scratch}.pages`);
    const started = Date.now();
    await assert.rejects(migrator.query(sql), (e: { code?: string }) => e.code === '55P03');
    const took = Date.now() - started;
    assert.ok(took >= 4000 && took < 9000, `gave up after ${took} ms`);
    assert.equal((await migrator.query('SHOW lock_timeout')).rows[0].lock_timeout, '0');
    await holder.query('ROLLBACK');
    await migrator.query(sql);
    const col = await admin.query(`SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'pages' AND column_name = 'row_version'`, [scratch]);
    assert.equal(col.rowCount, 1);
    assert.equal((await migrator.query('SHOW lock_timeout')).rows[0].lock_timeout, '0', 'SET LOCAL did not outlive the migration');
  } finally {
    await holder.end();
    await migrator.end();
    await admin.query(`DROP SCHEMA ${scratch} CASCADE`);
    await admin.end();
  }
});
