// Searching a database runs on the server (audit 2026-12-22): the browser searched only the rows it had loaded, so row
// 850 of 900 was "not there". The search keeps the rules the browser had, works together with the view's filter, sort,
// groups and paging, and never tells a reader about a row or a value they cannot read.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import { SUPER_CFG, addMember, registerActor, type Actor, type App } from './guests-helpers.ts';
import { addRowsInBulk } from './helpers/big-database.ts';
import { withoutFunction } from './helpers/without-function.ts';

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

let app: App;
let su: pg.Client;

before(async () => {
  app = buildApp();
  await app.ready();
  su = new pg.Client(SUPER_CFG);
  await su.connect();
});
after(async () => {
  await app?.close();
  await su?.end();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

async function call(token: string, method: Method, url: string, payload?: unknown) {
  const res = await app.inject({
    method,
    url,
    headers: { authorization: `Bearer ${token}` },
    ...(payload === undefined ? {} : { payload: payload as Json }),
  });
  return { status: res.statusCode, text: res.body, body: JSON.parse(res.body) as Json };
}
async function ok(token: string, method: Method, url: string, payload?: unknown): Promise<Json> {
  const r = await call(token, method, url, payload);
  assert.equal(r.status, 200, `${method} ${url}: ${r.status} ${r.text}`);
  return r.body;
}
const enc = encodeURIComponent;
const titles = (body: Json) => (body.items as Json[]).map((i) => i.title);
const option = (name: string) => ({ id: randomUUID(), name, color: 'gray' });

/** 900 rows: title "Item <n>", Stage Hot/Warm/Cold by turns, Rank counting down. */
async function bigDatabase() {
  const me = await registerActor(app, 'search');
  const db = await ok(me.token, 'POST', `/workspaces/${me.workspaceId}/databases`, { name: 'Big' });
  const options = [option('Hot'), option('Warm'), option('Cold')];
  const stage = await ok(me.token, 'POST', `/databases/${db.id}/properties`, { name: 'Stage', type: 'select', config: { options } });
  const rank = await ok(me.token, 'POST', `/databases/${db.id}/properties`, { name: 'Rank', type: 'number' });
  const ids = await addRowsInBulk(
    su,
    { id: db.id, workspaceId: db.workspaceId, createdBy: me.userId },
    Array.from({ length: 900 }, (_, i) => ({ title: `Item ${i + 1}`, values: { [stage.id]: options[i % 3].id, [rank.id]: 100_000 - i } })),
  );
  const view = (name: string, config: Json) => ok(me.token, 'POST', `/databases/${db.id}/views`, { name, type: 'table', config: { v: 1, ...config } });
  return { me, db, stage, rank, options, ids, view };
}

test('a search reaches every row of a database, with the filter, the sort and the paging of the view', async () => {
  const { me, db, stage, rank, options, view } = await bigDatabase();
  const all = await view('All', {});
  const first = await ok(me.token, 'GET', `/views/${all.id}/rows?limit=100`);
  assert.ok(!titles(first).includes('Item 850'), 'precondition: row 850 is not among the first 100');

  assert.deepEqual(titles(await ok(me.token, 'GET', `/views/${all.id}/rows?limit=100&q=item%20850`)), ['Item 850']);
  assert.deepEqual(titles(await ok(me.token, 'GET', `/databases/${db.id}/rows?limit=100&q=Item%20850`)), ['Item 850']);

  // "Item 85", "Item 850".."Item 859": Hot is every third row, and the sort turns the order round.
  const hot = await view('Hot', { filter: { propertyId: stage.id, op: 'eq', value: options[0].id }, sorts: [{ propertyId: rank.id, direction: 'asc' }] });
  assert.deepEqual(titles(await ok(me.token, 'GET', `/views/${hot.id}/rows?q=item%2085`)), ['Item 859', 'Item 856', 'Item 853', 'Item 850', 'Item 85']);

  // Paging: every hit once, in order, and nothing else.
  const seen: string[] = [];
  let cursor: string | null = null;
  do {
    const page: Json = await ok(me.token, 'GET', `/views/${all.id}/rows?limit=40&q=item%208${cursor ? `&cursor=${enc(cursor)}` : ''}`);
    seen.push(...titles(page));
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(seen, Array.from({ length: 900 }, (_, i) => `Item ${i + 1}`).filter((t) => t.startsWith('Item 8')));
});

test('group counts follow the search, and a row in the trash is not counted', async () => {
  const { me, stage, ids, view } = await bigDatabase();
  const grouped = await view('Grouped', { groupBy: { propertyId: stage.id } });
  const counts = async (search = '') =>
    Object.fromEntries(((await ok(me.token, 'GET', `/views/${grouped.id}/rows?limit=1${search}`)).groups as Json[]).map((g) => [g.label, g.count]));
  assert.deepEqual(await counts(), { Hot: 300, Warm: 300, Cold: 300, Uncategorized: 0 });
  assert.deepEqual(await counts('&q=item%2085'), { Hot: 5, Warm: 3, Cold: 3, Uncategorized: 0 });
  await ok(me.token, 'DELETE', `/rows/${ids[0]}`);
  assert.deepEqual(await counts(), { Hot: 299, Warm: 300, Cold: 300, Uncategorized: 0 });
});

test('the search looks at what the browser search looked at, and at nothing else', async () => {
  const me = await registerActor(app, 'rules');
  const ws = me.workspaceId!;
  const target = await ok(me.token, 'POST', `/workspaces/${ws}/databases`, { name: 'Target' });
  const amount = await ok(me.token, 'POST', `/databases/${target.id}/properties`, { name: 'Amount', type: 'number' });
  const linked = [];
  for (const [title, value] of [['Linkedtitle one', 7000], ['Linkedtitle two', 77]] as const) {
    linked.push((await ok(me.token, 'POST', `/databases/${target.id}/rows`, { title, values: { [amount.id]: value } })).id as string);
  }
  const db = await ok(me.token, 'POST', `/workspaces/${ws}/databases`, { name: 'Rules' });
  const p: Record<string, Json> = {};
  const add = async (name: string, type: string, config?: Json) => {
    p[name] = await ok(me.token, 'POST', `/databases/${db.id}/properties`, { name, type, ...(config ? { config } : {}) });
  };
  const pick = option('Pickedname');
  const tag = option('Taggedname');
  await add('Notes', 'text');
  await add('Site', 'url');
  await add('Mail', 'email');
  await add('Phone', 'phone');
  await add('Num', 'number');
  await add('Pick', 'select', { options: [pick, option('Otherpick')] });
  await add('State', 'status', { options: [{ ...option('Statename'), group: 'not_started' }, { ...option('Otherstate'), group: 'done' }] });
  await add('Tags', 'multi_select', { options: [tag, option('Othertag')] });
  await add('Who', 'person');
  await add('Due', 'date');
  await add('Tick', 'checkbox');
  await add('Rel', 'relation', { targetDatabaseId: target.id, limit: 'many' });
  await add('Made', 'created_time');
  await add('Maker', 'created_by');
  await add('Edited', 'last_edited_time');
  await add('Editor', 'last_edited_by');
  await add('Serial', 'autonumber');
  await add('Stored', 'formula', { expression: 'concat("stored-", prop("Notes"))' });
  await add('Sum', 'rollup', { relationPropertyId: p.Rel.id, targetPropertyId: amount.id, fn: 'sum' });
  await add('Live', 'formula', { expression: 'prop("Sum") * 3' });
  const statusId = (p.State.config.options as Json[])[0].id as string;
  const row = await ok(me.token, 'POST', `/databases/${db.id}/rows`, {
    title: 'Rowtitle',
    values: {
      [p.Notes.id]: 'notevalue', [p.Site.id]: 'https://example.com/sitevalue', [p.Mail.id]: 'mailvalue@example.com', [p.Phone.id]: '+1 555 0199',
      [p.Num.id]: 4321.5, [p.Pick.id]: pick.id, [p.State.id]: statusId, [p.Tags.id]: [tag.id], [p.Who.id]: [me.userId],
      [p.Due.id]: { start: '2031-05-06' }, [p.Tick.id]: true, [p.Rel.id]: linked,
    },
  });
  await ok(me.token, 'POST', `/databases/${db.id}/rows`, { title: 'Empty' });
  // Dates no other value of the row has. Triggers would set the edit time to now.
  await su.query('BEGIN');
  await su.query('SET LOCAL session_replication_role = replica');
  await su.query(`UPDATE pages SET created_at = '2018-01-02 03:04:05.006', updated_at = '2019-02-03 04:05:06.007' WHERE id = $1`, [row.id]);
  await su.query('COMMIT');
  const find = async (q: string) => titles(await ok(me.token, 'GET', `/databases/${db.id}/rows?q=${enc(q)}`)).filter((t) => t !== 'Empty');

  const hits: Record<string, string> = {
    title: 'ROWTIT', text: 'tevalu', url: 'sitevalue', email: 'mailvalue@', phone: '0199', number: '321.5', 'select name': 'pickedn', 'status name': 'STATENAME',
    'multi-select name': 'taggedname', 'person name': 'g rules', 'created time': '2018-01-02t03:04:05.006z', 'last edited time': '2019-02-03T04:05:06.007Z',
    'stored formula': 'stored-note', rollup: '7077', 'live formula': '21231', 'space around it': '  notevalue  ',
  };
  for (const [what, q] of Object.entries(hits)) assert.deepEqual(await find(q), ['Rowtitle'], `${what}: ${q}`);
  const misses: Record<string, string> = {
    'relation title': 'Linkedtitle', 'relation id': linked[0], date: '2031-05', checkbox: 'true', 'select id': pick.id, 'multi-select id': tag.id, 'status id': statusId,
    'an option nobody uses': 'otherpick', 'a property name': 'serial', 'a user id': me.userId,
  };
  for (const [what, q] of Object.entries(misses)) assert.deepEqual(await find(q), [], `${what}: ${q}`);
  assert.equal((await ok(me.token, 'GET', `/databases/${db.id}/rows?q=${enc('  ')}`)).items.length, 2, 'spaces only is no search');

  // Without the time and person columns those values are not on the screen, so they are not searched either.
  for (const name of ['Made', 'Maker', 'Edited', 'Editor', 'Who']) await ok(me.token, 'DELETE', `/databases/${db.id}/properties/${p[name].id}`);
  for (const q of ['2018-01-02', '2019-02-03', 'g rules']) assert.deepEqual(await find(q), [], q);
  // A formula that reads a formula over a rollup, and a rollup whose linked rows are gone, still answer.
  await ok(me.token, 'DELETE', `/rows/${linked[0]}`);
  await ok(me.token, 'DELETE', `/rows/${linked[1]}`);
  for (const q of ['7077', '21231']) assert.deepEqual(await find(q), [], q);
});

test('who made and who last edited a row is found by name, and nothing is found by a piece of their id', async () => {
  const maker = await registerActor(app, 'Makername');
  const editor = await registerActor(app, 'Editorname');
  await addMember(app, maker, editor, 'editor');
  const db = await ok(maker.token, 'POST', `/workspaces/${maker.workspaceId}/databases`, { name: 'People' });
  const add = async (token: string, title: string) => (await ok(token, 'POST', `/databases/${db.id}/rows`, { title })).id as string;
  await add(maker.token, 'made');
  const edited = await add(maker.token, 'made and edited');
  await ok(editor.token, 'PATCH', `/rows/${edited}`, { title: 'made, then edited' });
  await add(editor.token, 'by the other');
  await su.query('UPDATE pages SET updated_by = NULL WHERE database_id = $1 AND id <> $2', [db.id, edited]);
  const find = async (q: string) => titles(await ok(maker.token, 'GET', `/databases/${db.id}/rows?q=${enc(q)}`));

  assert.deepEqual(await find('makername'), [], 'without the columns the names are not on the screen');
  const by = await ok(maker.token, 'POST', `/databases/${db.id}/properties`, { name: 'By', type: 'created_by' });
  assert.deepEqual(await find('makername'), ['made', 'made, then edited']);
  assert.deepEqual(await find('EDITORNAME'), ['by the other']);
  await ok(maker.token, 'POST', `/databases/${db.id}/properties`, { name: 'Last', type: 'last_edited_by' });
  assert.deepEqual(await find('editorname'), ['made, then edited', 'by the other']);
  await ok(maker.token, 'DELETE', `/databases/${db.id}/properties/${by.id}`);
  assert.deepEqual(await find('editorname'), ['made, then edited']);
  for (const id of [maker.userId, editor.userId]) {
    for (const piece of [id, id.slice(0, 8), id.slice(9, 13)]) assert.deepEqual(await find(piece), [], piece);
  }
});

test('rollups and formulas over them are found in every batch of a long database', async () => {
  const me = await registerActor(app, 'batches');
  const target = await ok(me.token, 'POST', `/workspaces/${me.workspaceId}/databases`, { name: 'Target' });
  const amount = await ok(me.token, 'POST', `/databases/${target.id}/properties`, { name: 'Amount', type: 'number' });
  const one = await ok(me.token, 'POST', `/databases/${target.id}/rows`, { title: 't', values: { [amount.id]: 98765 } });
  const db = await ok(me.token, 'POST', `/workspaces/${me.workspaceId}/databases`, { name: 'Long' });
  const rel = await ok(me.token, 'POST', `/databases/${db.id}/properties`, { name: 'Rel', type: 'relation', config: { targetDatabaseId: target.id, limit: 'many' } });
  await ok(me.token, 'POST', `/databases/${db.id}/properties`, { name: 'Sum', type: 'rollup', config: { relationPropertyId: rel.id, targetPropertyId: amount.id, fn: 'sum' } });
  const at = [0, 999, 1000, 1100];
  await addRowsInBulk(
    su,
    { id: db.id, workspaceId: db.workspaceId, createdBy: me.userId },
    Array.from({ length: 1101 }, (_, i) => ({ title: `L${i}`, values: at.includes(i) ? { [rel.id]: [one.id] } : {} })),
  );
  assert.deepEqual(titles(await ok(me.token, 'GET', `/databases/${db.id}/rows?q=98765`)), at.map((i) => `L${i}`));
});

test('a reader finds nothing through a row, a linked row or a workspace they cannot read', async () => {
  const owner = await registerActor(app, 'owner');
  const reader = await registerActor(app, 'reader');
  const stranger = await registerActor(app, 'stranger');
  await addMember(app, owner, reader, 'editor');
  const ws = owner.workspaceId!;
  const priv = await ok(owner.token, 'POST', `/workspaces/${ws}/pages`, { title: 'Private', visibility: 'private' });
  const target = await ok(owner.token, 'POST', `/workspaces/${ws}/databases`, { name: 'Private target', parentId: priv.id });
  const amount = await ok(owner.token, 'POST', `/databases/${target.id}/properties`, { name: 'Amount', type: 'number' });
  const secret = await ok(owner.token, 'POST', `/databases/${target.id}/rows`, { title: 'Secret target', values: { [amount.id]: 31337 } });
  const db = await ok(owner.token, 'POST', `/workspaces/${ws}/databases`, { name: 'Shared' });
  const notes = await ok(owner.token, 'POST', `/databases/${db.id}/properties`, { name: 'Notes', type: 'text' });
  const rel = await ok(owner.token, 'POST', `/databases/${db.id}/properties`, { name: 'Rel', type: 'relation', config: { targetDatabaseId: target.id, limit: 'many' } });
  await ok(owner.token, 'POST', `/databases/${db.id}/properties`, { name: 'Sum', type: 'rollup', config: { relationPropertyId: rel.id, targetPropertyId: amount.id, fn: 'sum' } });
  await ok(owner.token, 'POST', `/databases/${db.id}/properties`, { name: 'Live', type: 'formula', config: { expression: 'prop("Sum") + 9000000' } });
  await ok(owner.token, 'POST', `/databases/${db.id}/rows`, { title: 'Open row', values: { [notes.id]: 'opennote', [rel.id]: [secret.id] } });
  const hidden = await ok(owner.token, 'POST', `/databases/${db.id}/rows`, { title: 'Hiddenrow', values: { [notes.id]: 'hiddennote' } });
  await su.query(`UPDATE pages SET visibility = 'private' WHERE id = $1`, [hidden.id]);
  const view = await ok(owner.token, 'POST', `/databases/${db.id}/views`, { name: 'V', type: 'table', config: { v: 1 } });
  const find = async (who: Actor, q: string) => titles(await ok(who.token, 'GET', `/views/${view.id}/rows?q=${enc(q)}`));

  for (const [q, title] of [['hiddenrow', 'Hiddenrow'], ['hiddennote', 'Hiddenrow'], ['31337', 'Open row'], ['9031337', 'Open row']]) {
    assert.deepEqual(await find(owner, q), [title], `the owner finds ${q}`);
    assert.deepEqual(await find(reader, q), [], `the reader must not find ${q}`);
  }
  assert.deepEqual(await find(reader, 'opennote'), ['Open row']);
  assert.deepEqual(await find(reader, '9000000'), ['Open row'], 'the reader searches the value they see');
  for (const url of [`/views/${view.id}/rows?q=opennote`, `/databases/${db.id}/rows?q=opennote`]) {
    assert.equal((await call(stranger.token, 'GET', url)).status, 404, 'another workspace');
    assert.equal((await app.inject({ method: 'GET', url })).statusCode, 401, 'nobody signed in');
  }

  // The database function behind the search answers exactly what row security lets each caller read, for any argument.
  const asked = [notes.id, rel.id, amount.id];
  const read = (userId: string, dbId: string) =>
    withIdentity(userId, async (tx) => ({
      viaFunction: await tx.$queryRaw<Json[]>`SELECT page_id, property_id, value FROM public.readable_row_values(${dbId}, ${asked}) ORDER BY 1, 2`,
      viaPolicy: await tx.$queryRaw<Json[]>`
        SELECT v.page_id, v.property_id, v.value FROM database_row_values v JOIN database_properties d ON d.id = v.property_id
        WHERE d.database_id = ${dbId} AND v.property_id = ANY(${asked}) ORDER BY 1, 2`,
    }));
  const sizes: number[] = [];
  for (const who of [owner, reader, stranger]) {
    for (const dbId of [db.id, target.id]) {
      const r = await read(who.userId, dbId);
      assert.deepEqual(r.viaFunction, r.viaPolicy);
      sizes.push(r.viaFunction.length);
    }
  }
  assert.deepEqual(sizes, [3, 1, 2, 0, 0, 0]);
  assert.deepEqual(await appUserPrisma.$queryRaw`SELECT * FROM public.readable_row_values(${db.id}, ${asked})`, [], 'no signed-in user');
  const { rows: grants } = await su.query(
    `SELECT r AS role, has_function_privilege(r, 'public.readable_row_values(text, text[], text[])', 'EXECUTE') AS ok
     FROM unnest(ARRAY['notion_test_user', 'notion_auth_user', 'notion_worker_user', 'public']) AS r ORDER BY 1`,
  );
  assert.deepEqual(grants.filter((g) => g.ok).map((g) => g.role), ['notion_test_user']);
});

test('odd and long search text finds what it says or nothing, and never breaks the query', async () => {
  const me = await registerActor(app, 'odd');
  const db = await ok(me.token, 'POST', `/workspaces/${me.workspaceId}/databases`, { name: 'Odd' });
  const notes = await ok(me.token, 'POST', `/databases/${db.id}/properties`, { name: 'Notes', type: 'text' });
  const texts = ['100% sure', 'snake_case', 'back\\slash', "O'Brien", 'plain', 'Ünïcode 😀', '"quoted" $1 $2'];
  for (const t of texts) await ok(me.token, 'POST', `/databases/${db.id}/rows`, { title: 'r', values: { [notes.id]: t } });
  const find = async (q: string) => (await ok(me.token, 'GET', `/databases/${db.id}/rows?q=${enc(q)}`)).items.map((i: Json) => i.values[notes.id]);
  assert.deepEqual(await find('%'), ['100% sure']);
  assert.deepEqual(await find('_'), ['snake_case']);
  assert.deepEqual(await find('\\'), ['back\\slash']);
  assert.deepEqual(await find("o'b"), ["O'Brien"]);
  assert.deepEqual(await find('ünïcode 😀'), ['Ünïcode 😀']);
  assert.deepEqual(await find('$1'), ['"quoted" $1 $2']);
  for (const q of ["' OR '1'='1", "'); DROP TABLE pages; --", '%%%%', '*'.repeat(200)]) assert.deepEqual(await find(q), [], JSON.stringify(q));
  assert.equal((await call(me.token, 'GET', `/databases/${db.id}/rows?q=${'x'.repeat(201)}`)).status, 400, 'too long');
  // Postgres text cannot hold this character: the check of every request refuses it (request-input.ts).
  assert.equal((await call(me.token, 'GET', `/databases/${db.id}/rows?q=a%00b`)).status, 400, 'a NUL');
  assert.equal((await call(me.token, 'GET', `/databases/${db.id}/rows?q=a&q=b`)).status, 400, 'a list is not a search');
});

test('until rls.sql is applied the search answers the same, only slower', async (t) => {
  const me = await registerActor(app, 'rollout');
  const db = await ok(me.token, 'POST', `/workspaces/${me.workspaceId}/databases`, { name: 'Rollout' });
  const notes = await ok(me.token, 'POST', `/databases/${db.id}/properties`, { name: 'Notes', type: 'text' });
  const self = await ok(me.token, 'POST', `/databases/${db.id}/properties`, { name: 'Self', type: 'relation', config: { targetDatabaseId: db.id, limit: 'many' } });
  await ok(me.token, 'POST', `/databases/${db.id}/properties`, { name: 'Notes of links', type: 'rollup', config: { relationPropertyId: self.id, targetPropertyId: null, fn: 'count' } });
  const row = await ok(me.token, 'POST', `/databases/${db.id}/rows`, { title: 'r', values: { [notes.id]: 'needle' } });
  await ok(me.token, 'POST', `/databases/${db.id}/rows`, { title: 'linking', values: { [self.id]: [row.id] } });
  const warnings: Json[] = [];
  t.mock.method(console, 'warn', (line: string) => warnings.push(JSON.parse(line)));
  await withoutFunction('readable_row_values', 'missing', async () => {
    assert.deepEqual(titles(await ok(me.token, 'GET', `/databases/${db.id}/rows?q=needle`)), ['r']);
    assert.deepEqual(titles(await ok(me.token, 'GET', `/databases/${db.id}/rows?q=1`)), ['linking'], 'the count of its links');
    assert.deepEqual(titles(await ok(me.token, 'GET', `/databases/${db.id}/rows?q=nothing`)), []);
  });
  assert.deepEqual(new Set(warnings.map((w) => w.msg)), new Set(['readable_row_values is missing: apply prisma/rls.sql']));
});
