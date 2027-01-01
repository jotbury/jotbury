// Jotbury — the database CSV export refuses a database over CSV_EXPORT_MAX_ROWS rows with 413 (routes/databases.ts
// handleError maps csv.PayloadTooLargeError). The rows are seeded in SQL (one statement)
// because 50,001 API calls would take minutes; they are clones of one real row, so row RLS sees them like any other.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { CSV_EXPORT_MAX_ROWS } from '../src/databases/csv.ts';
import { SUPER_CFG, registerActor, auth } from './guests-helpers.ts';

type App = ReturnType<typeof buildApp>;

let app: App;
let superC: pg.Client;
let databaseId: string | null = null;

before(async () => {
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
  await app.ready();
});

after(async () => {
  if (databaseId) {
    // The clones have no children (values, blocks); skip the page triggers for the bulk delete as for the bulk insert.
    await superC.query('BEGIN');
    await superC.query("SET LOCAL session_replication_role = 'replica'");
    await superC.query(`DELETE FROM pages WHERE database_id = $1 AND title = 'cap-clone'`, [databaseId]);
    await superC.query('COMMIT');
  }
  await app?.close();
  await superC?.end();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

/** Adds `n` clones of row `rowId` (same database, workspace and visibility), with fresh ids. */
async function cloneRows(rowId: string, n: number): Promise<void> {
  await superC.query('BEGIN');
  // Seeding only: the page triggers (lock guards, touch stamps, guest and scope guards) would run 50,000 times for rows
  // that copy one row already accepted by them. Each clone is made once: (f(x)).* would make it anew for every column.
  await superC.query("SET LOCAL session_replication_role = 'replica'");
  await superC.query(
    `INSERT INTO pages
     SELECT clone.*
       FROM pages p, generate_series(1, $2::int) n,
            LATERAL jsonb_populate_record(NULL::pages, to_jsonb(p) || jsonb_build_object('id', gen_random_uuid()::text, 'title', 'cap-clone', 'n', n)) clone
      WHERE p.id = $1`,
    [rowId, n],
  );
  await superC.query('COMMIT');
}

test(`database CSV export: a database with more than ${CSV_EXPORT_MAX_ROWS} rows is refused with 413, before any row is read`, async () => {
  const owner = await registerActor(app, 'csvcap');
  const db = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/databases`,
    headers: auth(owner.token),
    payload: { name: 'Cap db' },
  });
  assert.equal(db.statusCode, 200, db.body);
  databaseId = (JSON.parse(db.body) as { id: string }).id;
  const row = await app.inject({ method: 'POST', url: `/databases/${databaseId}/rows`, headers: auth(owner.token), payload: { title: 'R' } });
  assert.equal(row.statusCode, 200, row.body);
  const rowId = (JSON.parse(row.body) as { id: string }).id;

  await cloneRows(rowId, CSV_EXPORT_MAX_ROWS);
  const { rows } = await superC.query<{ n: number }>('SELECT count(*)::int AS n FROM pages WHERE database_id = $1 AND NOT is_archived', [databaseId]);
  assert.equal(rows[0].n, CSV_EXPORT_MAX_ROWS + 1, 'precondition: one row over the cap');
  const over = await app.inject({ method: 'GET', url: `/databases/${databaseId}/export.csv`, headers: auth(owner.token) });
  assert.equal(over.statusCode, 413, over.body);
  assert.deepEqual(JSON.parse(over.body), { error: `CSV export exceeds ${CSV_EXPORT_MAX_ROWS} rows` });
});

test('database CSV export: a row in the trash is not in the file, and is back after it is restored', async () => {
  const owner = await registerActor(app, 'csvtrash');
  const headers = auth(owner.token);
  const db = await app.inject({ method: 'POST', url: `/workspaces/${owner.workspaceId}/databases`, headers, payload: { name: 'Trash db' } });
  assert.equal(db.statusCode, 200, db.body);
  const id = (JSON.parse(db.body) as { id: string }).id;
  const add = async (title: string) => {
    const row = await app.inject({ method: 'POST', url: `/databases/${id}/rows`, headers, payload: { title } });
    assert.equal(row.statusCode, 200, row.body);
    return (JSON.parse(row.body) as { id: string }).id;
  };
  const csv = async () => (await app.inject({ method: 'GET', url: `/databases/${id}/export.csv`, headers })).body;
  const asRow = await add('deleted-as-row');
  const asPage = await add('deleted-as-page');
  await add('kept');
  for (const url of [`/rows/${asRow}`, `/pages/${asPage}`]) {
    const del = await app.inject({ method: 'DELETE', url, headers });
    assert.equal(del.statusCode, 200, del.body);
  }
  assert.equal(await csv(), 'Name\r\nkept\r\n');
  const back = await app.inject({ method: 'POST', url: `/pages/${asPage}/restore-from-trash`, headers });
  assert.equal(back.statusCode, 200, back.body);
  assert.equal(await csv(), 'Name\r\ndeleted-as-page\r\nkept\r\n');
});
