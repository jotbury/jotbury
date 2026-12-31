// Database page menu (look and feel, round 5): description, "Edited <time>" stamps, Lock database, Duplicate and
// Move to trash for a database, and what each role or another workspace may not do.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { SUPER_CFG } from './guests-helpers.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

type App = ReturnType<typeof buildApp>;
interface Actor { userId: string; email: string; token: string; ws: string }
type Json = Record<string, any>;

let app: App;
let owner: Actor;
let editor: Actor;
let viewer: Actor;
let commenter: Actor;
let outsider: Actor;

async function call(actor: Actor, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: Json) {
  const res = await app.inject({ method, url, headers: { authorization: `Bearer ${actor.token}` }, ...(payload ? { payload } : {}) });
  return { status: res.statusCode, body: (res.headers['content-type'] ?? '').toString().includes('json') ? (JSON.parse(res.body) as any) : res.body };
}
async function ok(actor: Actor, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: Json) {
  const res = await call(actor, method, url, payload);
  assert.ok(res.status === 200 || res.status === 201, `${method} ${url}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

async function register(label: string): Promise<Actor> {
  const email = `dbmenu-${label}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}@example.com`;
  const reg = await app.inject({ method: 'POST', url: '/auth/register', payload: { email, password: 'password123', name: `Menu ${label}` } });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const actor = { userId: body.user.id, email, token: body.accessToken, ws: '' };
  actor.ws = (await ok(actor, 'GET', '/workspaces'))[0].id;
  return actor;
}

async function join(invitee: Actor, role: string) {
  const token = await mailedInviteToken(await ok(owner, 'POST', '/invites', { workspaceId: owner.ws, email: invitee.email, role }));
  await ok(invitee, 'POST', '/invites/accept', { token });
}

before(async () => {
  app = buildApp();
  await app.ready();
  [owner, editor, viewer, commenter, outsider] = await Promise.all(['owner', 'editor', 'viewer', 'commenter', 'outsider'].map(register));
  await join(editor, 'editor');
  await join(viewer, 'viewer');
  await join(commenter, 'commenter');
});

after(async () => {
  await app.close();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
});

async function makeDb(name: string, extra: Json = {}) {
  const db = await ok(owner, 'POST', `/workspaces/${owner.ws}/databases`, { name, ...extra });
  return db as { id: string; pageId: string; properties: Array<{ id: string; type: string }> };
}

const pause = () => new Promise((r) => setTimeout(r, 15));

/** Runs `write` and asserts the page's "Edited" stamp moved forward and names `by`. */
async function bumps(pageId: string, by: Actor, what: string, write: () => Promise<unknown>) {
  const before = (await ok(owner, 'GET', `/pages/${pageId}`)).updatedAt as string;
  await pause();
  await write();
  const after = await ok(owner, 'GET', `/pages/${pageId}`);
  assert.ok(Date.parse(after.updatedAt) > Date.parse(before), `${what}: updatedAt did not move (${before} -> ${after.updatedAt})`);
  assert.equal(after.updatedBy, by.userId, `${what}: updatedBy`);
}

test('description: writers save and clear it; readers, outsiders and over-long values are refused', async () => {
  const db = await makeDb('Described');
  await ok(editor, 'PATCH', `/databases/${db.id}`, { description: 'What this is for' });
  assert.equal((await ok(viewer, 'GET', `/databases/${db.id}`)).description, 'What this is for');
  for (const [actor, status] of [[viewer, 403], [commenter, 403], [outsider, 404]] as const) {
    assert.equal((await call(actor, 'PATCH', `/databases/${db.id}`, { description: 'nope' })).status, status);
  }
  assert.equal((await call(editor, 'PATCH', `/databases/${db.id}`, { description: 'x'.repeat(2001) })).status, 400);
  await ok(editor, 'PATCH', `/databases/${db.id}`, { description: 'x'.repeat(2000) });
  await ok(editor, 'PATCH', `/databases/${db.id}`, { description: null });
  assert.equal((await ok(owner, 'GET', `/databases/${db.id}`)).description, null);
});

test('edited stamp: a page body write marks the page', async () => {
  const page = await ok(owner, 'POST', `/workspaces/${owner.ws}/pages`, { title: 'Body' });
  let block: Json = {};
  const doc = (text: string) => JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
  await bumps(page.id, editor, 'new body block', async () => {
    block = await ok(editor, 'POST', '/blocks', { pageId: page.id, type: 'doc', content: doc('one') });
  });
  await bumps(page.id, owner, 'changed body text', () =>
    ok(owner, 'PATCH', `/blocks/${block.id}`, { content: doc('two'), expectedVersion: block.version }));
  await bumps(page.id, editor, 'title', () => ok(editor, 'PATCH', `/pages/${page.id}`, { title: 'Renamed' }));
});

test('edited stamp: rows, values, row bodies, properties, views and details mark the database page', async () => {
  const db = await makeDb('Stamped');
  let row: Json = {};
  let prop: Json = {};
  let view: Json = {};
  await bumps(db.pageId, editor, 'new row', async () => { row = await ok(editor, 'POST', `/databases/${db.id}/rows`, { title: 'r' }); });
  await bumps(db.pageId, owner, 'new property', async () => { prop = await ok(owner, 'POST', `/databases/${db.id}/properties`, { name: 'Notes', type: 'text' }); });
  await bumps(db.pageId, editor, 'property value', () => ok(editor, 'PATCH', `/rows/${row.id}`, { values: { [prop.id]: 'v' } }));
  await bumps(row.id, owner, 'row page value', () => ok(owner, 'PATCH', `/rows/${row.id}`, { values: { [prop.id]: 'w' } }));
  await bumps(db.pageId, editor, 'row title', () => ok(editor, 'PATCH', `/rows/${row.id}`, { title: 'r2' }));
  await bumps(db.pageId, owner, 'row body', () =>
    ok(owner, 'POST', '/blocks', { pageId: row.id, type: 'doc', content: JSON.stringify({ type: 'doc', content: [] }) }));
  await bumps(db.pageId, editor, 'property rename', () => ok(editor, 'PATCH', `/databases/${db.id}/properties/${prop.id}`, { name: 'Memo' }));
  await bumps(db.pageId, owner, 'new view', async () => { view = await ok(owner, 'POST', `/databases/${db.id}/views`, { name: 'Two', type: 'table', config: { v: 1 } }); });
  await bumps(db.pageId, editor, 'view change', () => ok(editor, 'PATCH', `/views/${view.id}`, { name: 'Renamed view' }));
  await bumps(db.pageId, owner, 'view delete', () => ok(owner, 'DELETE', `/views/${view.id}`));
  await bumps(db.pageId, editor, 'description', () => ok(editor, 'PATCH', `/databases/${db.id}`, { description: 'd' }));
  await bumps(db.pageId, owner, 'property delete', () => ok(owner, 'DELETE', `/databases/${db.id}/properties/${prop.id}`));
  await bumps(db.pageId, editor, 'row delete', () => ok(editor, 'DELETE', `/rows/${row.id}`));
});

test('lock database: schema and view changes are refused for everyone until unlocked', async () => {
  const db = await makeDb('Locked');
  const other = await makeDb('Other');
  const prop = await ok(owner, 'POST', `/databases/${db.id}/properties`, { name: 'Tag', type: 'select', config: { options: [] } });
  const rel = await ok(owner, 'POST', `/databases/${other.id}/properties`, {
    name: 'Link', type: 'relation', config: { targetDatabaseId: db.id }, createBack: true,
  });
  const view = (await ok(owner, 'GET', `/databases/${db.id}/views`))[0];
  assert.equal((await ok(owner, 'GET', `/databases/${db.id}`)).locked, false);
  assert.equal((await call(editor, 'PATCH', `/pages/${db.pageId}`, { locked: true })).status, 403);
  await ok(owner, 'PATCH', `/pages/${db.pageId}`, { locked: true });
  assert.equal((await ok(owner, 'GET', `/databases/${db.id}`)).locked, true);

  const titleId = db.properties[0].id;
  const refused: Array<['POST' | 'PATCH' | 'DELETE', string, Json?]> = [
    ['PATCH', `/databases/${db.id}`, { name: 'New' }],
    ['PATCH', `/databases/${db.id}`, { description: 'New' }],
    ['POST', `/databases/${db.id}/properties`, { name: 'More', type: 'text' }],
    ['PATCH', `/databases/${db.id}/properties/${prop.id}`, { name: 'Renamed' }],
    ['DELETE', `/databases/${db.id}/properties/${prop.id}`],
    ['PATCH', `/databases/${db.id}/properties/reorder`, { orderedIds: [prop.id, titleId] }],
    ['POST', `/databases/${db.id}/views`, { name: 'v', type: 'table', config: { v: 1 } }],
    ['PATCH', `/views/${view.id}`, { name: 'v2' }],
    ['DELETE', `/views/${view.id}`],
    ['POST', `/databases/${db.id}/views/reorder`, { viewId: view.id }],
    ['POST', `/views/${view.id}/remove-sort`, { pageId: db.id, beforeId: view.id, sorts: [] }],
    // two-way relations would add or remove a property on the locked side
    ['POST', `/databases/${other.id}/properties`, { name: 'Again', type: 'relation', config: { targetDatabaseId: db.id }, createBack: true }],
    ['DELETE', `/databases/${other.id}/properties/${rel.id}`],
  ];
  for (const [method, url, payload] of refused) {
    const res = await call(owner, method, url, payload);
    assert.equal(res.status, 423, `${method} ${url}: ${res.status} ${JSON.stringify(res.body)}`);
    assert.match(res.body.error, /locked/);
  }

  // Rows are not frozen (review5-fixes.test.ts covers every row path).
  await ok(owner, 'POST', `/databases/${db.id}/rows`, { title: 'still fine' });
  await ok(editor, 'POST', `/databases/${db.id}/rows`, { title: 'fine for an editor too' });

  // CSV: rows yes; a new column or a new select option no, and nothing is written.
  const titles = async () => (await ok(owner, 'GET', `/databases/${db.id}/rows`)).items.length as number;
  await ok(owner, 'POST', `/databases/${db.id}/import.csv`, { csv: 'Name\nimported', mapping: { Name: titleId } });
  const count = await titles();
  for (const body of [
    { csv: 'Name,Extra\na,b', mapping: { Name: titleId, Extra: 'new:text:Extra' } },
    { csv: 'Name,Tag\na,fresh', mapping: { Name: titleId, Tag: prop.id } },
  ]) {
    assert.equal((await call(owner, 'POST', `/databases/${db.id}/import.csv`, body)).status, 423);
  }
  assert.equal(await titles(), count);

  // The public API says the same.
  const minted = await ok(owner, 'POST', `/workspaces/${owner.ws}/tokens`, { name: 'lock', scopes: ['pages:read', 'databases:read', 'databases:write'] });
  const viaToken = await app.inject({
    method: 'POST',
    url: `/v1/databases/${db.id}/properties`,
    headers: { authorization: `Bearer ${minted.token}` },
    payload: { name: 'Via API', type: 'text' },
  });
  assert.equal(viaToken.statusCode, 423, viaToken.body);

  await ok(owner, 'PATCH', `/pages/${db.pageId}`, { locked: false });
  await ok(editor, 'PATCH', `/views/${view.id}`, { name: 'open again' });
});

test('duplicate a database: schema, views, rows, values, bodies and relations are copied onto new ids', async () => {
  const outside = await makeDb('Outside');
  const out = await ok(owner, 'POST', `/databases/${outside.id}/rows`, { title: 'far' });
  const db = await makeDb('Source', { description: 'about' });
  const add = (body: Json) => ok(owner, 'POST', `/databases/${db.id}/properties`, body);
  const num = await add({ name: 'N', type: 'number' });
  const self = await add({ name: 'Parent', type: 'relation', config: { targetDatabaseId: db.id }, createBack: true, backName: 'Children' });
  const far = await add({ name: 'Far', type: 'relation', config: { targetDatabaseId: outside.id }, createBack: true });
  const seq = await add({ name: 'Seq', type: 'autonumber' });
  const a = await ok(owner, 'POST', `/databases/${db.id}/rows`, { title: 'a', values: { [num.id]: 1 } });
  const b = await ok(owner, 'POST', `/databases/${db.id}/rows`, { title: 'b', values: { [self.id]: [a.id], [far.id]: [out.id] } });
  await ok(owner, 'POST', '/blocks', { pageId: a.id, type: 'doc', content: JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'body of a' }] }] }) });
  const view = (await ok(owner, 'GET', `/databases/${db.id}/views`))[0];
  await ok(owner, 'PATCH', `/views/${view.id}`, { config: { v: 1, sorts: [{ propertyId: num.id, direction: 'asc' }], propertyWidths: { [num.id]: 120 } } });

  for (const [actor, status] of [[viewer, 403], [commenter, 403], [outsider, 404]] as const) {
    assert.equal((await call(actor, 'POST', `/pages/${db.pageId}/duplicate`)).status, status);
  }
  assert.equal((await call(owner, 'POST', `/pages/${a.id}/duplicate`)).status, 422);

  const { page } = await ok(editor, 'POST', `/pages/${db.pageId}/duplicate`);
  assert.equal(page.title, 'Copy of Source');
  const copy = (await ok(owner, 'GET', `/workspaces/${owner.ws}/databases`)).find((d: Json) => d.pageId === page.id);
  assert.equal(copy.name, 'Copy of Source');
  const full = await ok(owner, 'GET', `/databases/${copy.id}`);
  assert.equal(full.description, 'about');
  const prop = (name: string) => full.properties.find((p: Json) => p.name === name);
  assert.equal(full.properties.length, (await ok(owner, 'GET', `/databases/${db.id}`)).properties.length);
  assert.notEqual(prop('N').id, num.id);
  assert.equal(prop('Parent').config.targetDatabaseId, copy.id);
  assert.equal(prop('Parent').config.backPropertyId, prop('Children').id);
  assert.equal(prop('Far').config.targetDatabaseId, outside.id);
  assert.equal(prop('Far').config.backPropertyId, null, 'the other side belongs to the original');

  const views = await ok(owner, 'GET', `/databases/${copy.id}/views`);
  assert.equal(views[0].config.sorts[0].propertyId, prop('N').id);
  assert.equal(views[0].config.propertyWidths[prop('N').id], 120);

  const rows = (await ok(owner, 'GET', `/databases/${copy.id}/rows`)).items as Json[];
  const ca = rows.find((r) => r.title === 'a')!;
  const cb = rows.find((r) => r.title === 'b')!;
  assert.notEqual(ca.id, a.id);
  assert.equal(ca.values[prop('N').id], 1);
  assert.deepEqual(cb.values[prop('Parent').id].map((x: any) => x.id ?? x), [ca.id]);
  assert.deepEqual(cb.values[prop('Far').id].map((x: any) => x.id ?? x), [out.id]);
  assert.match(JSON.stringify(await ok(owner, 'GET', `/pages/${ca.id}/blocks`)), /body of a/);

  const next = await ok(owner, 'POST', `/databases/${copy.id}/rows`, { title: 'c' });
  assert.equal(next.values[prop('Seq').id], 3, 'numbering carries on');
  assert.ok(seq.id);
  // the source is untouched
  assert.equal(((await ok(owner, 'GET', `/databases/${db.id}/rows`)).items as Json[]).length, 2);
  assert.ok(b.id);
});

/** Runs `fn` and answers the time limit of every transaction in it that creates pages (rows are pages), as given to Prisma. */
async function limitsOfPageWriters(fn: () => Promise<unknown>): Promise<Array<number | undefined>> {
  const limits: Array<number | undefined> = [];
  const real = appUserPrisma.$transaction as any;
  appUserPrisma.$transaction = ((run: any, options?: { timeout?: number }) => {
    if (typeof run !== 'function') return real.call(appUserPrisma, run, options);
    let writes = false;
    const watch = (tx: any) => new Proxy(tx, { get: (_, key) => (key === 'page' ? pages(tx.page) : tx[key]) });
    const pages = (page: any) => new Proxy(page, {
      get(_, key) {
        if (!writes && (key === 'create' || key === 'createMany')) {
          writes = true;
          limits.push(options?.timeout);
        }
        return page[key];
      },
    });
    return real.call(appUserPrisma, (tx: any) => run(watch(tx)), options);
  }) as typeof appUserPrisma.$transaction;
  try {
    await fn();
  } finally {
    appUserPrisma.$transaction = real;
  }
  return limits;
}

/** Adds `n` copies of the row with this title, with its values, in one statement. */
async function cloneRow(databaseId: string, title: string, n: number) {
  const sql = new pg.Client(SUPER_CFG);
  await sql.connect();
  try {
    const { rows } = await sql.query(
      `WITH source AS (SELECT * FROM pages WHERE database_id = $1 AND title = $2),
            ids AS (SELECT gen_random_uuid()::text AS id FROM generate_series(1, $3::int)),
            added AS (
              INSERT INTO pages
              SELECT (jsonb_populate_record(NULL::pages, to_jsonb(source) || jsonb_build_object('id', ids.id))).* FROM source, ids
              RETURNING id
            )
       SELECT id FROM added`,
      [databaseId, title, n],
    );
    assert.equal(rows.length, n);
    await sql.query(
      `INSERT INTO database_row_values (page_id, property_id, workspace_id, value, updated_at)
       SELECT copy.id, v.property_id, v.workspace_id, v.value, v.updated_at
         FROM unnest($3::text[]) AS copy(id), database_row_values v
         JOIN pages p ON p.id = v.page_id WHERE p.database_id = $1 AND p.title = $2`,
      [databaseId, title, rows.map((r) => r.id)],
    );
  } finally {
    await sql.end();
  }
}

test('duplicate refuses more than 2000 rows and a locked row for non-managers', async () => {
  const db = await makeDb('Big');
  const row = await ok(owner, 'POST', `/databases/${db.id}/rows`, { title: 'locked row' });
  await ok(owner, 'PATCH', `/pages/${row.id}`, { locked: true });
  assert.equal((await call(editor, 'POST', `/pages/${db.pageId}/duplicate`)).status, 403);
  // Many rows with values take longer than the 5 s Prisma gives a transaction, for the import and for the copy: each does
  // its writing in one transaction with a limit of its own. The import writes row by row, so 100 show it; the other rows
  // up to the 2000 of the copy are clones of an imported one.
  const add = (name: string) => ok(owner, 'POST', `/databases/${db.id}/properties`, { name, type: 'text' });
  const [x, y] = [await add('X'), await add('Y')];
  const csv = `Name,X,Y\n${Array.from({ length: 100 }, (_, i) => `r${i},x,y`).join('\n')}`;
  const importing = () => ok(owner, 'POST', `/databases/${db.id}/import.csv`, { csv, mapping: { Name: db.properties[0].id, X: x.id, Y: y.id } });
  assert.deepEqual(await limitsOfPageWriters(importing), [90_000]);
  await cloneRow(db.id, 'r0', 1900);
  assert.equal((await call(owner, 'POST', `/pages/${db.pageId}/duplicate`)).status, 413);
  await ok(owner, 'DELETE', `/rows/${row.id}`);
  const copying = async () => assert.equal((await ok(owner, 'POST', `/pages/${db.pageId}/duplicate`)).pageCount, 1);
  assert.deepEqual(await limitsOfPageWriters(copying), [90_000]);
});

test('trash: a database leaves and returns with its rows as one entry', async () => {
  const db = await makeDb('Binned');
  const row = await ok(owner, 'POST', `/databases/${db.id}/rows`, { title: 'goes too' });
  for (const [actor, status] of [[viewer, 403], [commenter, 403], [outsider, 404]] as const) {
    assert.equal((await call(actor, 'DELETE', `/pages/${db.pageId}`)).status, status);
  }
  assert.equal((await ok(editor, 'DELETE', `/pages/${db.pageId}`)).deleted, 2);
  assert.equal((await call(owner, 'GET', `/pages/${row.id}`)).status, 404);
  const listed = await ok(owner, 'GET', `/workspaces/${owner.ws}/databases`);
  assert.ok(!listed.some((d: Json) => d.id === db.id));
  const trash = (await ok(owner, 'GET', `/workspaces/${owner.ws}/trash`)).items as Json[];
  assert.ok(!trash.some((t) => t.id === row.id), 'the row is not its own trash entry');
  assert.equal(trash.find((t) => t.id === db.pageId)!.descendantCount, 1);
  await ok(owner, 'POST', `/pages/${db.pageId}/restore-from-trash`);
  assert.equal((await ok(owner, 'GET', `/pages/${row.id}`)).title, 'goes too');
});

test('move: a database page moves to private with its rows, and under another page', async () => {
  const db = await makeDb('Mover');
  const row = await ok(owner, 'POST', `/databases/${db.id}/rows`, { title: 'm' });
  const folder = await ok(owner, 'POST', `/workspaces/${owner.ws}/pages`, { title: 'Folder' });
  await ok(owner, 'PATCH', `/pages/${db.pageId}`, { parentId: folder.id });
  assert.equal((await ok(owner, 'GET', `/pages/${db.pageId}`)).parentId, folder.id);
  await ok(owner, 'PATCH', `/pages/${db.pageId}/move-space`, { visibility: 'private', teamspaceId: null });
  assert.equal((await call(editor, 'GET', `/pages/${row.id}`)).status, 404);
  assert.equal((await call(outsider, 'PATCH', `/pages/${db.pageId}/move-space`, { visibility: 'private', teamspaceId: null })).status, 404);
});

test('duplicate a folder: a database under it keeps its own name and its inline views follow the copy', async () => {
  const folder = await ok(owner, 'POST', `/workspaces/${owner.ws}/pages`, { title: 'Folder' });
  const db = await makeDb('Inside', { parentId: folder.id });
  await ok(owner, 'POST', '/blocks', {
    pageId: folder.id,
    type: 'doc',
    content: JSON.stringify({ type: 'doc', content: [{ type: 'databaseView', attrs: { databaseId: db.id, viewId: null } }] }),
  });
  const { page } = await ok(owner, 'POST', `/pages/${folder.id}/duplicate`);
  const all = (await ok(owner, 'GET', `/workspaces/${owner.ws}/databases`)) as Json[];
  const copy = all.find((d) => d.id !== db.id && d.name === 'Inside')!;
  assert.ok(copy, 'the nested database is copied under its own name');
  const blocks = JSON.stringify(await ok(owner, 'GET', `/pages/${page.id}/blocks`));
  assert.ok(blocks.includes(copy.id) && !blocks.includes(db.id), blocks);
});
