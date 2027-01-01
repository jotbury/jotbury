// Deleting, listing in Trash and restoring a large table must finish quickly and return the exact same set of ids.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';

type App = ReturnType<typeof buildApp>;
type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';
interface Actor { userId: string; email: string; token: string; ws: string }
type Json = Record<string, any>;

function superConfig(): pg.ClientConfig {
  if (!process.env.DATABASE_URL) return { host: '/tmp', user: process.env.USER, database: 'notion_test' };
  return { connectionString: process.env.DATABASE_URL };
}

let app: App;
let owner: Actor;
let admin: pg.Client;

async function call(actor: Actor, method: Method, url: string, payload?: Json) {
  const res = await app.inject({ method, url, headers: { authorization: `Bearer ${actor.token}` }, ...(payload ? { payload } : {}) });
  return { status: res.statusCode, body: (res.headers['content-type'] ?? '').toString().includes('json') ? (JSON.parse(res.body) as any) : res.body };
}

async function ok(actor: Actor, method: Method, url: string, payload?: Json) {
  const res = await call(actor, method, url, payload);
  assert.ok(res.status === 200 || res.status === 201, `${method} ${url}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

async function register(label: string): Promise<Actor> {
  const email = `trash-large-${label}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}@example.com`;
  const reg = await app.inject({ method: 'POST', url: '/auth/register', payload: { email, password: 'password123', name: `TL ${label}` } });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const actor = { userId: body.user.id, email, token: body.accessToken, ws: '' };
  actor.ws = (await ok(actor, 'GET', '/workspaces'))[0].id;
  return actor;
}

before(async () => {
  app = buildApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
  owner = await register('owner');
  admin = new pg.Client(superConfig());
  await admin.connect();
});

after(async () => {
  await admin.end();
  await app.close();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
});

const addRow = (dbId: string, body: Json) => ok(owner, 'POST', `/databases/${dbId}/rows`, body);

// How Postgres searches depends on what it counted last, and it counts again only now and then (ANALYZE). Two counts once
// made it read the whole workspace for each page: one from before the Trash filled, and one that does not know the
// workspace at all.
for (const counted of ['while the Trash was empty', 'before the workspace existed'] as const) {
  test(`a table of 2,000 rows in a large workspace, last counted ${counted}, can be deleted, is one entry in Trash, and comes back whole`, async () => {
    if (counted === 'before the workspace existed') await admin.query('ANALYZE pages, databases');
    const owner = await register('large');
    const db = await ok(owner, 'POST', `/workspaces/${owner.ws}/databases`, { name: 'Large table' });
    const firstRow = await ok(owner, 'POST', `/databases/${db.id}/rows`, { title: 'Row 0' });

    await admin.query(
      `INSERT INTO pages (id, workspace_id, database_id, visibility, teamspace_id, created_by, updated_by, title, position)
       SELECT gen_random_uuid()::text, src.workspace_id, src.database_id, src.visibility, src.teamspace_id, src.created_by, src.created_by, 'Row ' || i, 'V' || lpad(i::text, 5, '0')
         FROM pages src
         CROSS JOIN generate_series(1, 2000) AS i
        WHERE src.id = $1`,
      [firstRow.id],
    );
    // The rest of the workspace: the old search compared each of the 2,002 pages with every one of these, too, and ran
    // into the 5 seconds a transaction may take.
    const other = await ok(owner, 'POST', `/workspaces/${owner.ws}/pages`, { title: 'Other' });
    await admin.query(
      `INSERT INTO pages (id, workspace_id, parent_id, visibility, teamspace_id, created_by, updated_by, title, position)
       SELECT gen_random_uuid()::text, src.workspace_id, src.id, src.visibility, src.teamspace_id, src.created_by, src.created_by, 'Other ' || i, 'W' || lpad(i::text, 5, '0')
         FROM pages src
         CROSS JOIN generate_series(1, 20000) AS i
        WHERE src.id = $1`,
      [other.id],
    );

    if (counted === 'while the Trash was empty') await admin.query('ANALYZE pages, databases');

    const del = await call(owner, 'DELETE', `/pages/${db.pageId}`);
    assert.equal(del.status, 200, JSON.stringify(del.body));
    assert.equal(del.body.deleted, 2002);

    // A large Trash, too: listing it and restoring from it look through what is in it.
    await admin.query(`UPDATE pages SET deleted_at = now() AT TIME ZONE 'UTC' - interval '1 hour' WHERE id = $1 OR parent_id = $1`, [other.id]);

    const trash = await ok(owner, 'GET', `/workspaces/${owner.ws}/trash`);
    const matching = (trash.items as Json[]).filter((item) => item.id === db.pageId);
    assert.equal(matching.length, 1);
    assert.equal(matching[0].descendantCount, 2001);
    assert.equal((trash.items as Json[]).find((item) => item.id === other.id)?.descendantCount, 20000);

    const restored = await ok(owner, 'POST', `/pages/${db.pageId}/restore-from-trash`);
    assert.equal(restored.restored, 2002);

    const remaining = await admin.query(
      `SELECT count(*)::int AS cnt FROM pages WHERE database_id = $1 AND deleted_at IS NOT NULL`,
      [db.id],
    );
    assert.equal(remaining.rows[0].cnt, 0);
  });
}

test('delete takes sub-pages, rows, sub-pages of rows and tables inside them, and nothing else', async () => {
  const pageA = await ok(owner, 'POST', `/workspaces/${owner.ws}/pages`, { title: 'A' });
  const pageB = await ok(owner, 'POST', `/workspaces/${owner.ws}/pages`, { title: 'B', parentId: pageA.id });
  const db = await ok(owner, 'POST', `/workspaces/${owner.ws}/databases`, { name: 'Table under A', parentId: pageA.id });
  const row1 = await addRow(db.id, { title: 'Row 1' });
  const rowSub = await ok(owner, 'POST', `/workspaces/${owner.ws}/pages`, { title: 'Row 1 child', parentId: row1.id });
  const pageC = await ok(owner, 'POST', `/workspaces/${owner.ws}/pages`, { title: 'C' });
  const row2 = await addRow(db.id, { title: 'Row 2 deleted earlier' });

  await ok(owner, 'DELETE', `/pages/${row2.id}`);

  const expected = [pageA.id, pageB.id, db.pageId, row1.id, rowSub.id].sort().join(',');

  const del = await ok(owner, 'DELETE', `/pages/${pageA.id}`);
  assert.equal((del.deletedIds as string[]).slice().sort().join(','), expected);

  const checkC = await call(owner, 'GET', `/pages/${pageC.id}`);
  assert.equal(checkC.status, 200);

  const restored = await ok(owner, 'POST', `/pages/${pageA.id}/restore-from-trash`);
  assert.equal((restored.restoredIds as string[]).slice().sort().join(','), expected);

  const checkRow2 = await call(owner, 'GET', `/pages/${row2.id}`);
  assert.equal(checkRow2.status, 404);
});
