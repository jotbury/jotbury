// Review of look-and-feel round 5: what Lock database freezes (structure, not rows), the "Edited" stamp triggers,
// what a duplicated database points at, anonymous share attribution and how Trash groups a database.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

type App = ReturnType<typeof buildApp>;
type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';
interface Actor { userId: string; email: string; token: string; ws: string }
type Json = Record<string, any>;

// A superuser session, to drive two transactions by hand. Same database the app under test uses.
function superConfig(): pg.ClientConfig {
  if (!process.env.DATABASE_URL) return { host: '/tmp', user: process.env.USER, database: 'notion_test' };
  return { connectionString: process.env.DATABASE_URL };
}

let app: App;
let baseUrl: string;
let owner: Actor;
let editor: Actor;
let viewer: Actor;
let commenter: Actor;
let manager: Actor;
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
  const email = `review5-${label}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}@example.com`;
  const reg = await app.inject({ method: 'POST', url: '/auth/register', payload: { email, password: 'password123', name: `R5 ${label}` } });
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
  baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });
  [owner, editor, viewer, commenter, manager] = await Promise.all(['owner', 'editor', 'viewer', 'commenter', 'admin'].map(register));
  await join(manager, 'admin');
  await join(editor, 'editor');
  await join(viewer, 'viewer');
  await join(commenter, 'commenter');
  admin = new pg.Client(superConfig());
  await admin.connect();
});

after(async () => {
  await admin.end();
  await app.close();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
});

async function makeDb(name: string) {
  const db = await ok(owner, 'POST', `/workspaces/${owner.ws}/databases`, { name });
  return db as { id: string; pageId: string; properties: Array<{ id: string; type: string }> };
}
const addProp = (dbId: string, body: Json) => ok(owner, 'POST', `/databases/${dbId}/properties`, body);
const addRow = (dbId: string, body: Json) => ok(owner, 'POST', `/databases/${dbId}/rows`, body);
const doc = (...content: Json[]) => JSON.stringify({ type: 'doc', content });
const para = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });

// ---------------------------------------------------------------------------
// Lock database
// ---------------------------------------------------------------------------

test('lock database: an editor still adds, edits, deletes, reorders, copies and imports rows and their bodies', async () => {
  const db = await makeDb('Rows stay open');
  const titleId = db.properties[0].id;
  const note = await addProp(db.id, { name: 'Note', type: 'text' });
  const keep = await addRow(db.id, { title: 'keep' });
  await ok(owner, 'PATCH', `/pages/${db.pageId}`, { locked: true });

  const detail = await ok(editor, 'GET', `/databases/${db.id}`);
  assert.equal(detail.locked, true);
  assert.equal(detail.canWrite, true, 'rows are writable');

  const row = await ok(editor, 'POST', `/databases/${db.id}/rows`, { title: 'new', values: { [note.id]: 'n' } });
  await ok(editor, 'PATCH', `/rows/${row.id}`, { title: 'edited', values: { [note.id]: 'm' } });
  await ok(editor, 'PATCH', `/databases/${db.id}/rows/bulk`, { pageIds: [row.id, keep.id], values: { [note.id]: 'both' } });
  const copy = await ok(editor, 'POST', `/rows/${row.id}/duplicate`);
  await ok(editor, 'POST', `/databases/${db.id}/rows/reorder`, { orderedIds: [copy.id, keep.id, row.id] });
  await ok(editor, 'POST', `/databases/${db.id}/import.csv`, { csv: 'Name\nfrom a file', mapping: { Name: titleId } });
  const block = await ok(editor, 'POST', '/blocks', { pageId: row.id, type: 'doc', content: doc(para('body')) });
  await ok(editor, 'PATCH', `/blocks/${block.id}`, { content: doc(para('body two')), expectedVersion: block.version });
  await ok(editor, 'DELETE', `/rows/${copy.id}`);

  const titles = ((await ok(editor, 'GET', `/databases/${db.id}/rows`)).items as Json[]).map((r) => r.title).sort();
  assert.deepEqual(titles, ['edited', 'from a file', 'keep']);

  // structure is still frozen for the editor
  const view = (await ok(owner, 'GET', `/databases/${db.id}/views`))[0];
  for (const [method, url, payload] of [
    ['PATCH', `/databases/${db.id}`, { name: 'x' }],
    ['POST', `/databases/${db.id}/properties`, { name: 'x', type: 'text' }],
    ['PATCH', `/views/${view.id}`, { name: 'x' }],
    ['PATCH', `/pages/${db.pageId}`, { title: 'x' }],
    ['POST', '/blocks', { pageId: db.pageId, type: 'doc', content: doc() }],
    ['DELETE', `/pages/${db.pageId}`],
  ] as Array<[Method, string, Json?]>) {
    const res = await call(editor, method, url, payload);
    assert.ok(res.status === 403 || res.status === 423, `${method} ${url}: ${res.status}`);
  }
  const csv = await call(editor, 'POST', `/databases/${db.id}/import.csv`, { csv: 'Name,New\na,b', mapping: { Name: titleId, New: 'new:text:New' } });
  assert.equal(csv.status, 423);
});

test('lock database: viewers and commenters write no rows, locked or not', async () => {
  const db = await makeDb('Read only');
  const titleId = db.properties[0].id;
  const row = await addRow(db.id, { title: 'r' });
  for (const locked of [false, true]) {
    await ok(owner, 'PATCH', `/pages/${db.pageId}`, { locked });
    for (const actor of [viewer, commenter]) {
      for (const [method, url, payload] of [
        ['POST', `/databases/${db.id}/rows`, { title: 'no' }],
        ['PATCH', `/rows/${row.id}`, { title: 'no' }],
        ['DELETE', `/rows/${row.id}`],
        ['POST', `/rows/${row.id}/duplicate`],
        ['POST', `/databases/${db.id}/rows/reorder`, { orderedIds: [row.id] }],
        ['PATCH', `/databases/${db.id}/rows/bulk`, { pageIds: [row.id], values: { [titleId]: 'no' } }],
        ['POST', `/databases/${db.id}/import.csv`, { csv: 'Name\nno', mapping: { Name: titleId } }],
        ['POST', '/blocks', { pageId: row.id, type: 'doc', content: doc() }],
      ] as Array<[Method, string, Json?]>) {
        const res = await call(actor, method, url, payload);
        assert.equal(res.status, 403, `locked=${locked} ${method} ${url}: ${res.status} ${JSON.stringify(res.body)}`);
      }
      assert.equal((await ok(actor, 'GET', `/databases/${db.id}`)).canWrite, false);
    }
  }
});

test('lock database: a locked row page and a locked ordinary page still refuse an editor', async () => {
  const db = await makeDb('Row lock');
  const row = await addRow(db.id, { title: 'r' });
  await ok(owner, 'PATCH', `/pages/${row.id}`, { locked: true });
  assert.equal((await call(editor, 'PATCH', `/rows/${row.id}`, { title: 'no' })).status, 403);
  assert.equal((await call(editor, 'DELETE', `/rows/${row.id}`)).status, 403);
  const page = await ok(owner, 'POST', `/workspaces/${owner.ws}/pages`, { title: 'Plain' });
  await ok(owner, 'PATCH', `/pages/${page.id}`, { locked: true });
  assert.equal((await call(editor, 'POST', '/blocks', { pageId: page.id, type: 'doc', content: doc() })).status, 403);
  assert.equal((await call(editor, 'POST', `/workspaces/${owner.ws}/pages`, { title: 'child', parentId: page.id })).status, 403);
});

test('lock database: the public API and MCP tools write rows and refuse structure; only owners and admins hold tokens', async () => {
  const db = await makeDb('Token rows');
  await ok(owner, 'PATCH', `/pages/${db.pageId}`, { locked: true });
  const scopes = ['pages:read', 'pages:write', 'databases:read', 'databases:write'];
  // Members never hold tokens, so an editor reaches neither surface.
  assert.equal((await call(editor, 'POST', `/workspaces/${owner.ws}/tokens`, { name: 'r5', scopes })).status, 403);
  const minted = await ok(manager, 'POST', `/workspaces/${owner.ws}/tokens`, { name: 'r5', scopes });
  const bearer = { ...manager, token: minted.token as string };

  const created = await call(bearer, 'POST', `/v1/databases/${db.id}/rows`, { title: 'v1' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  await ok(bearer, 'PATCH', `/v1/rows/${created.body.row.id}`, { title: 'v1 edited' });
  assert.equal((await call(bearer, 'DELETE', `/v1/rows/${created.body.row.id}`)).status, 200);
  assert.equal((await call(bearer, 'POST', `/v1/databases/${db.id}/properties`, { name: 'x', type: 'text' })).status, 423);

  const writer = await ok(manager, 'POST', `/workspaces/${owner.ws}/tokens`, { name: 'mcp', scopes: ['pages:write', 'blocks:write', 'databases:write'] });
  const client = new McpClient({ name: 'review5', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${writer.token}` } } }));
  try {
    const made = await client.callTool({ name: 'create_row', arguments: { databaseId: db.id, title: 'mcp' } });
    assert.ok(!made.isError, JSON.stringify(made.content));
    const rowId = JSON.parse((made.content as Array<{ text: string }>)[0].text).row.id as string;
    const changed = await client.callTool({ name: 'update_row', arguments: { rowId, title: 'mcp edited' } });
    assert.ok(!changed.isError, JSON.stringify(changed.content));
    const appended = await client.callTool({ name: 'append_to_page', arguments: { pageId: rowId, text: 'row body' } });
    assert.ok(!appended.isError, JSON.stringify(appended.content));
  } finally {
    await client.close();
  }
});

// ---------------------------------------------------------------------------
// "Edited" stamp triggers
// ---------------------------------------------------------------------------

async function twoDbs() {
  const [x, y] = [await makeDb('X'), await makeDb('Y')];
  const make = async (db: typeof x) => {
    const props = [await addProp(db.id, { name: 'A', type: 'text' }), await addProp(db.id, { name: 'B', type: 'text' })];
    const rows: Json[] = [];
    for (const t of ['1', '2', '3']) rows.push(await addRow(db.id, { title: t, values: { [props[0].id]: 'a', [props[1].id]: 'b' } }));
    return { ...db, rows: rows.map((r) => r.id as string), props: props.map((p) => p.id as string) };
  };
  return [await make(x), await make(y)] as const;
}

async function begin(c: pg.Client) {
  await c.query('BEGIN');
  await c.query(`SELECT set_config('app.user_id', $1, true)`, [editor.userId]);
  await c.query(`SET LOCAL lock_timeout = '3s'`);
}
const writeCell = (c: pg.Client, rowId: string, propId: string) =>
  c.query(`UPDATE database_row_values SET value = '"w"'::jsonb WHERE page_id = $1 AND property_id = $2`, [rowId, propId]);
const pagesUpdated = async (c: pg.Client) =>
  Number((await c.query(`SELECT n_tup_upd FROM pg_stat_xact_user_tables WHERE relname = 'pages'`)).rows[0]?.n_tup_upd ?? 0);
const stamp = async (pageId: string) =>
  (await admin.query(`SELECT updated_at, updated_by FROM pages WHERE id = $1`, [pageId])).rows[0] as { updated_at: Date; updated_by: string };

test('edited stamp: many cell writes stamp each page once, at commit', async () => {
  const [x] = await twoDbs();
  const c = new pg.Client(superConfig());
  await c.connect();
  try {
    await begin(c);
    for (const row of x.rows) for (const prop of x.props) await writeCell(c, row, prop);
    assert.equal(await pagesUpdated(c), 0, 'no page is written while the cells are');
    await c.query('SET CONSTRAINTS ALL IMMEDIATE');
    assert.equal(await pagesUpdated(c), x.rows.length + 1, 'three rows and their database, once each');
    await c.query('COMMIT');
  } finally {
    await c.end();
  }
  for (const id of [...x.rows, x.pageId]) assert.equal((await stamp(id)).updated_by, editor.userId);
});

test('edited stamp: writes to two databases in opposite order do not deadlock', async () => {
  const [x, y] = await twoDbs();
  const [a, b] = [new pg.Client(superConfig()), new pg.Client(superConfig())];
  await Promise.all([a.connect(), b.connect()]);
  try {
    await begin(a);
    await begin(b);
    await writeCell(a, x.rows[0], x.props[0]);
    await writeCell(b, y.rows[0], y.props[0]);
    // With a stamp per write, a now waits for y's page and b for x's page.
    await Promise.all([
      writeCell(a, y.rows[1], y.props[0]).then(() => a.query('COMMIT')),
      writeCell(b, x.rows[1], x.props[0]).then(() => b.query('COMMIT')),
    ]);
  } finally {
    await Promise.all([a.end(), b.end()]);
  }
  for (const id of [x.pageId, y.pageId]) assert.equal((await stamp(id)).updated_by, editor.userId);
});

// Waits until the given backend is queued behind a lock.
async function blocked(c: pg.Client) {
  const pid = (c as unknown as { processID: number }).processID;
  for (let i = 0; i < 200; i += 1) {
    const r = await admin.query(`SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'`, [pid]);
    if (r.rowCount) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('the transaction never waited for the lock');
}

test('edited stamp: a page another transaction holds is stamped once it is free, not dropped', async () => {
  const [x] = await twoDbs();
  const before = await stamp(x.pageId);
  const holder = new pg.Client(superConfig());
  const writer = new pg.Client(superConfig());
  await Promise.all([holder.connect(), writer.connect()]);
  try {
    await holder.query('BEGIN');
    await holder.query(`SELECT 1 FROM pages WHERE id = $1 FOR UPDATE`, [x.pageId]);
    await begin(writer);
    await writeCell(writer, x.rows[0], x.props[0]);
    const committed = writer.query('COMMIT');
    await blocked(writer);
    await holder.query('ROLLBACK');
    await committed;
  } finally {
    await Promise.all([holder.end(), writer.end()]);
  }
  const after = await stamp(x.pageId);
  assert.ok(after.updated_at > before.updated_at);
  assert.equal(after.updated_by, editor.userId);
});

test('edited stamp: a row renamed while one of its cells is written does not deadlock', async () => {
  const [x] = await twoDbs();
  // A row whose id sorts after its database page: stamping in plain id order would take the page first.
  let row = x.rows.find((id) => id > x.pageId);
  while (!row) {
    const made = (await addRow(x.id, { title: 'late', values: { [x.props[0]]: 'a' } })).id as string;
    if (made > x.pageId) row = made;
  }
  const [renamer, writer] = [new pg.Client(superConfig()), new pg.Client(superConfig())];
  await Promise.all([renamer.connect(), writer.connect()]);
  try {
    await begin(renamer);
    await renamer.query(`UPDATE pages SET title = 'renamed' WHERE id = $1`, [row]);
    await begin(writer);
    await writeCell(writer, row, x.props[0]);
    const written = writer.query('COMMIT');
    await blocked(writer);
    await Promise.all([renamer.query('COMMIT'), written]);
  } finally {
    await Promise.all([renamer.end(), writer.end()]);
  }
  assert.equal((await stamp(x.pageId)).updated_by, editor.userId);
});

test('edited stamp: noting a page costs the same after tens of thousands of others', async () => {
  const c = new pg.Client(superConfig());
  await c.connect();
  // Long ids make any cost that grows with what is already noted show up against the noise.
  const note = async (from: number, count: number) => {
    const started = process.hrtime.bigint();
    await c.query(`SELECT public.note_page_touch(repeat('p', 400) || i, 'u') FROM generate_series($1::int, $2::int) AS i`, [from, from + count - 1]);
    return Number(process.hrtime.bigint() - started) / 1e6;
  };
  try {
    await c.query('BEGIN');
    const first = await note(0, 2000);
    await note(2000, 30000);
    const last = await note(32000, 2000);
    assert.ok(last < first * 4 + 50, `first 2000: ${first} ms, 2000 after 32000 others: ${last} ms`);
  } finally {
    await c.query('ROLLBACK');
    await c.end();
  }
});

test('edited stamp: the app role can neither read nor write the queue of noted pages', async () => {
  const c = new pg.Client(superConfig());
  await c.connect();
  try {
    await c.query('SET ROLE notion_test_user');
    for (const sql of ['SELECT * FROM page_touch_queue', `INSERT INTO page_touch_queue VALUES (pg_current_xact_id(), 'x', 'y')`, `SELECT public.note_page_touch('x', 'y')`]) {
      await assert.rejects(c.query(sql), /permission denied/);
    }
  } finally {
    await c.end();
  }
});

test('edited stamp: a write that started before the newest edit does not take its credit', async () => {
  const page = (await ok(owner, 'POST', `/workspaces/${owner.ws}/pages`, { title: 'Late' })).id as string;
  const block = await ok(owner, 'POST', '/blocks', { pageId: page, type: 'paragraph', content: 'a' });
  const client = new pg.Client(superConfig());
  await client.connect();
  try {
    // Someone else's edit, newer than any transaction that is about to start.
    await client.query(`UPDATE pages SET updated_at = (now() AT TIME ZONE 'UTC') + interval '1 hour', updated_by = NULL WHERE id = $1`, [page]);
    const before = (await client.query('SELECT updated_at FROM pages WHERE id = $1', [page])).rows[0].updated_at;
    await ok(owner, 'PATCH', `/blocks/${block.id}`, { content: 'b' });
    const after = (await client.query('SELECT updated_at, updated_by FROM pages WHERE id = $1', [page])).rows[0];
    assert.deepEqual(after, { updated_at: before, updated_by: null });
  } finally {
    await client.end();
  }
});

test('edited stamp: an anonymous share-link edit or delete is not credited to the previous editor', async () => {
  const page = await ok(owner, 'POST', `/workspaces/${owner.ws}/pages`, { title: 'Shared' });
  const block = await ok(editor, 'POST', '/blocks', { pageId: page.id, type: 'paragraph', content: 'mine' });
  const other = await ok(editor, 'POST', '/blocks', { pageId: page.id, type: 'paragraph', content: 'mine too' });
  const share = await ok(owner, 'POST', `/pages/${page.id}/share`, { permission: 'edit' });
  const by = async () => (await ok(owner, 'GET', `/pages/${page.id}`)).updatedBy as string | null;
  assert.equal(await by(), editor.userId);

  const upsert = await app.inject({
    method: 'POST',
    url: `/share/${share.token}/blocks`,
    payload: { blockId: block.id, position: block.position, type: 'paragraph', content: 'anonymous' },
  });
  assert.equal(upsert.statusCode, 200, upsert.body);
  assert.equal(await by(), null, 'update');

  await ok(owner, 'PATCH', `/pages/${page.id}`, { title: 'Shared again' });
  const gone = await app.inject({ method: 'DELETE', url: `/share/${share.token}/blocks/${other.id}` });
  assert.equal(gone.statusCode, 200, gone.body);
  assert.equal(await by(), null, 'delete');
});

// ---------------------------------------------------------------------------
// Duplicate
// ---------------------------------------------------------------------------

test('duplicate: inline views follow the copy, in block props and in the document', async () => {
  const db = await makeDb('Inline');
  const self = await addProp(db.id, { name: 'Parent', type: 'relation', config: { targetDatabaseId: db.id } });
  const view = (await ok(owner, 'GET', `/databases/${db.id}/views`))[0];
  const row = await addRow(db.id, { title: 'host row' });
  const props = { databaseId: db.id, viewId: view.id, rowFilter: { relationProperty: self.id, equalsThisPage: true } };
  await ok(owner, 'POST', '/blocks', { pageId: row.id, type: 'database_view', props });
  await ok(owner, 'POST', '/blocks', { pageId: row.id, type: 'doc', content: doc({ type: 'databaseView', attrs: { databaseId: db.id, viewId: view.id } }) });

  const { page } = await ok(owner, 'POST', `/pages/${db.pageId}/duplicate`);
  const copy = ((await ok(owner, 'GET', `/workspaces/${owner.ws}/databases`)) as Json[]).find((d) => d.pageId === page.id)!;
  const copyView = (await ok(owner, 'GET', `/databases/${copy.id}/views`))[0];
  const copyProp = ((await ok(owner, 'GET', `/databases/${copy.id}`)).properties as Json[]).find((p) => p.name === 'Parent')!;
  const copyRow = (await ok(owner, 'GET', `/databases/${copy.id}/rows`)).items[0];
  const blocks = (await ok(owner, 'GET', `/pages/${copyRow.id}/blocks`)) as Json[];
  const list = (Array.isArray(blocks) ? blocks : (blocks as Json).blocks) as Json[];
  assert.deepEqual(list.find((b) => b.type === 'database_view')!.props, {
    databaseId: copy.id,
    viewId: copyView.id,
    rowFilter: { relationProperty: copyProp.id, equalsThisPage: true },
  });
  const inline = JSON.parse(list.find((b) => b.type === 'doc')!.content).content[0];
  assert.deepEqual(inline.attrs, { databaseId: copy.id, viewId: copyView.id });
});

test('duplicate: an id typed into a text cell, a title or a paragraph stays as typed', async () => {
  const db = await makeDb('Typed ids');
  const note = await addProp(db.id, { name: 'Note', type: 'text' });
  const typed = `${db.id} ${note.id}`;
  const row = await addRow(db.id, { title: db.id, values: { [note.id]: db.id } });
  await addRow(db.id, { title: 'two', values: { [note.id]: note.id } });
  await ok(owner, 'POST', '/blocks', { pageId: row.id, type: 'doc', content: doc(para(db.id), para(typed)) });
  const { page } = await ok(owner, 'POST', `/pages/${db.pageId}/duplicate`);
  const copy = ((await ok(owner, 'GET', `/workspaces/${owner.ws}/databases`)) as Json[]).find((d) => d.pageId === page.id)!;
  const copyNote = ((await ok(owner, 'GET', `/databases/${copy.id}`)).properties as Json[]).find((p) => p.name === 'Note')!;
  const rows = (await ok(owner, 'GET', `/databases/${copy.id}/rows`)).items as Json[];
  assert.deepEqual(rows.map((r) => r.values[copyNote.id]).sort(), [db.id, note.id].sort());
  const first = rows.find((r) => r.title === db.id)!;
  assert.ok(first, 'the title is as typed');
  const body = JSON.stringify(await ok(owner, 'GET', `/pages/${first.id}/blocks`));
  assert.ok(body.includes(typed), body);
});

test('duplicate: page links follow the copy, and links out of it stay', async () => {
  const db = await makeDb('Links');
  const one = await addRow(db.id, { title: 'one' });
  const two = await addRow(db.id, { title: 'two' });
  const outside = await ok(owner, 'POST', `/workspaces/${owner.ws}/pages`, { title: 'Outside' });
  const link = (pageId: string) => ({ type: 'pageLink', attrs: { pageId } });
  const mention = (id: string) => ({ type: 'paragraph', content: [{ type: 'mention', attrs: { kind: 'page', id, label: 'p' } }] });
  const content = doc(link(two.id), link(outside.id), mention(two.id), mention(outside.id));
  await ok(owner, 'POST', '/blocks', { pageId: one.id, type: 'doc', content });
  const { page } = await ok(owner, 'POST', `/pages/${db.pageId}/duplicate`);
  const copy = ((await ok(owner, 'GET', `/workspaces/${owner.ws}/databases`)) as Json[]).find((d) => d.pageId === page.id)!;
  const rows = (await ok(owner, 'GET', `/databases/${copy.id}/rows`)).items as Json[];
  const blocks = (await ok(owner, 'GET', `/pages/${rows.find((r) => r.title === 'one')!.id}/blocks`)) as Json[];
  const nodes = JSON.parse(blocks.find((b) => b.type === 'doc')!.content).content as Json[];
  const ids = nodes.map((n) => n.attrs?.pageId ?? n.content[0].attrs.id);
  const copiedTwo = rows.find((r) => r.title === 'two')!.id;
  assert.deepEqual(ids, [copiedTwo, outside.id, copiedTwo, outside.id]);
});

test('duplicate: only the fields that hold ids are rewritten in property and view settings', async () => {
  const db = await makeDb('Settings');
  const title = db.properties.find((p) => p.type === 'title')!.id;
  const rel = await addProp(db.id, { name: 'Rel', type: 'relation', config: { targetDatabaseId: db.id } });
  const note = await addProp(db.id, { name: 'Note', type: 'text' });
  const pick = await addProp(db.id, { name: 'Pick', type: 'select', config: { options: [{ id: '11111111-1111-4111-8111-111111111111', name: db.id }] } });
  const formula = await addProp(db.id, { name: 'F', type: 'formula', config: { expression: `"${db.id}"` } });
  const roll = await addProp(db.id, { name: 'Roll', type: 'rollup', config: { relationPropertyId: rel.id, targetPropertyId: note.id, fn: 'count' } });
  const row = await addRow(db.id, { title: 'r' });
  const view = (await ok(owner, 'GET', `/databases/${db.id}/views`))[0];
  const settings = (ids: { title: string; rel: string; note: string; row: string }, typed: { db: string; note: string }) => ({
    v: 1,
    visibleProperties: [ids.title, ids.note],
    propertyOrder: [ids.note, ids.rel],
    propertyWidths: { [ids.note]: 200 },
    footers: { [ids.rel]: 'count' },
    filter: {
      and: [
        { propertyId: ids.note, op: 'eq', value: typed.db },
        { or: [{ propertyId: ids.rel, op: 'has_any', value: [ids.row] }, { propertyId: ids.rel, op: 'has_none', value: ids.row }] },
        { propertyId: ids.note, op: 'contains', value: typed.note },
        { propertyId: ids.title, op: 'is_not_empty' },
      ],
    },
    sorts: [{ propertyId: ids.note, direction: 'asc' }],
    groupBy: { propertyId: ids.rel },
    board: { cardProperties: [ids.note] },
    timeline: { startPropertyId: ids.note, endPropertyId: ids.rel, zoom: 'month' },
    calendar: { datePropertyId: ids.note, showWeekends: true },
  });
  const typed = { db: db.id, note: note.id };
  // (the width kept for a property that no longer exists stays under its old id)
  const sparse = { v: 1, propertyWidths: { '22222222-2222-4222-8222-222222222222': 100 }, filter: null, groupBy: null, board: {}, timeline: { startPropertyId: note.id, endPropertyId: null } };
  const second = await ok(owner, 'POST', `/databases/${db.id}/views`, { name: 'Sparse', type: 'table' });
  await admin.query(`SELECT set_config('app.user_id', $1, false)`, [owner.userId]);
  for (const [id, config] of [[view.id, settings({ title, rel: rel.id, note: note.id, row: row.id }, typed)], [second.id, sparse]] as const) {
    await admin.query(`UPDATE database_views SET config = $2 WHERE id = $1`, [id, JSON.stringify(config)]);
  }

  const { page } = await ok(owner, 'POST', `/pages/${db.pageId}/duplicate`);
  const copy = ((await ok(owner, 'GET', `/workspaces/${owner.ws}/databases`)) as Json[]).find((d) => d.pageId === page.id)!;
  const props = (await ok(owner, 'GET', `/databases/${copy.id}`)).properties as Json[];
  const by = (name: string) => props.find((p) => p.name === name)!;
  const copyRow = (await ok(owner, 'GET', `/databases/${copy.id}/rows`)).items[0];
  const stored = (await admin.query(`SELECT name, config FROM database_views WHERE database_id = $1`, [copy.id])).rows;
  const copyTitle = props.find((p) => p.type === 'title')!.id;
  assert.deepEqual(stored.find((v) => v.name === view.name).config, settings({ title: copyTitle, rel: by('Rel').id, note: by('Note').id, row: copyRow.id }, typed));
  assert.deepEqual(stored.find((v) => v.name === 'Sparse').config, { ...sparse, timeline: { startPropertyId: by('Note').id, endPropertyId: null } });
  assert.equal(by('Pick').config.options[0].name, db.id);
  assert.equal(by('F').config.expression, formula.config.expression);
  assert.equal(by('Rel').config.targetDatabaseId, copy.id);
  assert.equal(by('Roll').config.relationPropertyId, by('Rel').id);
  assert.equal(by('Roll').config.targetPropertyId, by('Note').id);
  assert.equal(pick.name, 'Pick');
  assert.equal(roll.name, 'Roll');
});

// ---------------------------------------------------------------------------
// Trash
// ---------------------------------------------------------------------------

test('trash: a row trashed just before its database, within the same second, stays its own entry', async () => {
  const db = await makeDb('Same second');
  const early = await addRow(db.id, { title: 'early' });
  const late = await addRow(db.id, { title: 'goes with it' });
  await ok(owner, 'DELETE', `/pages/${early.id}`);
  await ok(owner, 'DELETE', `/pages/${db.pageId}`);
  await admin.query(`UPDATE pages SET deleted_at = date_trunc('second', deleted_at) + interval '500 milliseconds' WHERE id = ANY($1)`, [[db.pageId, late.id]]);
  await admin.query(`UPDATE pages SET deleted_at = date_trunc('second', deleted_at) + interval '100 milliseconds' WHERE id = $1`, [early.id]);
  await admin.query(`UPDATE pages e SET deleted_at = date_trunc('second', h.deleted_at) + interval '100 milliseconds' FROM pages h WHERE e.id = $1 AND h.id = $2`, [early.id, db.pageId]);

  const trash = (await ok(owner, 'GET', `/workspaces/${owner.ws}/trash`)).items as Json[];
  assert.ok(trash.some((t) => t.id === early.id), 'listed on its own');
  assert.ok(!trash.some((t) => t.id === late.id));
  await ok(owner, 'POST', `/pages/${db.pageId}/restore-from-trash`);
  await ok(owner, 'GET', `/pages/${late.id}`);
  assert.equal((await call(owner, 'GET', `/pages/${early.id}`)).status, 404, 'still in the trash');
});

test('trash: a database trashed by the previous release (host only) restores with its rows', async () => {
  const db = await makeDb('Old trash');
  const row = await addRow(db.id, { title: 'never trashed' });
  await admin.query(`SELECT set_config('app.user_id', $1, false)`, [owner.userId]);
  await admin.query(`UPDATE pages SET deleted_at = now() AT TIME ZONE 'UTC' WHERE id = $1`, [db.pageId]);
  await ok(owner, 'POST', `/pages/${db.pageId}/restore-from-trash`);
  assert.equal((await ok(owner, 'GET', `/pages/${row.id}`)).title, 'never trashed');
});
