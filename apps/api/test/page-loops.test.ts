// A page can never end up inside itself (2026-12-22). The way up from a page is its parent page, or for a database row
// the page showing its database, so a page could be moved under a sub-page of one of its own rows: it and everything
// below it then had no way to the top and vanished from the sidebar. The rule lives in the database
// (page_loop_guard in prisma/rls.sql); these tests try every way to make a loop, over the API and in SQL.
import { type TestContext, after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { type Actor, type App, SUPER_CFG, addMember, auth, registerActor } from './guests-helpers.ts';
import { buildApp } from '../src/app.ts';
import { isPageLoopError } from '../src/page-locks.ts';
import { ensureRls } from './helpers/rls.ts';

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
type Json = Record<string, any>;

const FIND_LOOPS = readFileSync(new URL('../scripts/find-page-loops.sql', import.meta.url), 'utf8');

let app: App;
let db: pg.Client;
let W: string;
let secretKey: string | undefined;
const who = {} as Record<'owner' | 'alice' | 'bob', Actor>;

async function call(a: Actor | string, method: Method, url: string, payload?: Json) {
  const token = typeof a === 'string' ? a : a.token;
  const res = await app.inject({ method, url, headers: auth(token), ...(payload ? { payload } : {}) });
  const json = String(res.headers['content-type']).includes('json');
  return { status: res.statusCode, body: json ? (JSON.parse(res.body) as Json) : { raw: res.body } };
}
async function ok(a: Actor | string, method: Method, url: string, payload?: Json): Promise<Json> {
  const r = await call(a, method, url, payload);
  assert.ok(r.status === 200 || r.status === 201 || r.status === 202, `${method} ${url}: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}

/** The loops of this file's workspace, as the production query reports them. */
async function loops(): Promise<Json[]> {
  const results = (await db.query(FIND_LOOPS)) as unknown as pg.QueryResult[];
  return results.flatMap((r) => r.rows ?? []).filter((r) => r.workspace_id === W);
}

const parentOf = async (id: string) => (await db.query('SELECT parent_id FROM pages WHERE id = $1', [id])).rows[0].parent_id as string | null;

type Space = 'workspace' | 'private';
const newPage = async (a: Actor, title: string, parentId: string | null = null, visibility: Space = 'workspace') =>
  (await ok(a, 'POST', `/workspaces/${W}/pages`, { title, visibility, parentId })).id as string;

/** Page P holds database D (its page is H); D has row R; R has sub-page S. */
async function nest(a: Actor, visibility: Space = 'workspace') {
  const P = await newPage(a, 'P', null, visibility);
  const d = await ok(a, 'POST', `/workspaces/${W}/databases`, { name: 'D', parentId: P });
  const R = (await ok(a, 'POST', `/databases/${d.id}/rows`, { title: 'R' })).id as string;
  const S = await newPage(a, 'S', R);
  return { P, H: d.pageId as string, D: d.id as string, R, S };
}

/** Rows with parent `first`, each under the one before: ids of a chain of `n` pages, made in one statement. */
async function chain(first: string, n: number, by: Actor): Promise<string[]> {
  const ids = Array.from({ length: n }, () => randomUUID());
  await db.query(
    `INSERT INTO pages (id, workspace_id, parent_id, title, position, visibility, created_by, updated_at)
     SELECT id, $1, above, 'c', 'V', 'workspace', $4, now() FROM unnest($2::text[], $3::text[]) AS t(id, above)`,
    [W, ids, [first, ...ids.slice(0, -1)], by.userId],
  );
  return ids;
}

/** A loop as an older version could store it: past the triggers of the database. */
async function storeLoop(id: string, parentId: string) {
  await db.query('BEGIN');
  await db.query('SET LOCAL session_replication_role = replica');
  await db.query('UPDATE pages SET parent_id = $2 WHERE id = $1', [id, parentId]);
  await db.query('COMMIT');
}

/** Resolves once `n` sessions of this database wait for a lock. */
async function waiting(n: number) {
  for (let i = 0; i < 400; i += 1) {
    const { rows } = await db.query(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );
    if (rows[0].n >= n) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.fail(`never saw ${n} sessions wait for a lock`);
}

/** A connection of its own, closed (and its transaction undone) when the test ends, passed or not. */
async function client(t: TestContext): Promise<pg.Client> {
  const c = new pg.Client(SUPER_CFG);
  await c.connect();
  t.after(() => c.end());
  return c;
}

const OWN_SUBTREE = { status: 422, body: { error: 'Cannot move a page into its own subtree.' } };
const FORBIDDEN = { status: 403, body: { error: 'forbidden' } };

before(async () => {
  secretKey = process.env.WEBHOOK_SECRET_KEY;
  process.env.WEBHOOK_SECRET_KEY = randomBytes(32).toString('base64'); // connections need one
  app = buildApp();
  db = new pg.Client(SUPER_CFG);
  await db.connect();
  await ensureRls(db);
  who.owner = await registerActor(app, 'loop-owner');
  W = who.owner.workspaceId!;
  for (const name of ['alice', 'bob'] as const) {
    who[name] = await registerActor(app, `loop-${name}`);
    await addMember(app, who.owner, who[name], 'editor');
  }
});

after(async () => {
  await db.end();
  await app.close();
  if (secretKey === undefined) delete process.env.WEBHOOK_SECRET_KEY;
  else process.env.WEBHOOK_SECRET_KEY = secretKey;
});

test('a page cannot be moved under a sub-page of a row of its own database, however the move is asked', async () => {
  const o = who.owner;
  const { P, H, S } = await nest(o);
  const T = await newPage(o, 'T', S);
  for (const [id, move] of [
    [P, { parentId: S }],
    [P, { parentId: S, position: 'V' }],
    [P, { parentId: S, beforeId: T }],
    [P, { parentId: S, afterId: T }],
    [P, { parentId: T, title: 'renamed' }],
    [H, { parentId: S }],
  ] as const) {
    assert.deepEqual(await call(o, 'PATCH', `/pages/${id}`, move), OWN_SUBTREE, JSON.stringify(move));
  }
  assert.equal(await parentOf(P), null);
  assert.equal(await parentOf(H), P);
  assert.equal((await ok(o, 'GET', `/pages/${P}`)).title, 'P', 'nothing of a refused move is kept');
  assert.deepEqual(await loops(), []);
});

test('moves that make no loop still work, also through a row', async () => {
  const o = who.owner;
  const one = await nest(o);
  const two = await nest(o);
  await ok(o, 'PATCH', `/pages/${two.P}`, { parentId: one.S });
  assert.equal(await parentOf(two.P), one.S);
  await ok(o, 'PATCH', `/pages/${two.S}`, { parentId: one.P });
  await ok(o, 'PATCH', `/pages/${two.P}`, { parentId: null });
  await ok(o, 'PATCH', `/pages/${one.P}`, { parentId: two.P });
  assert.equal(await parentOf(one.P), two.P);
  assert.deepEqual(await loops(), []);
});

test('no depth is too deep: the bottom of 300 sub-pages is still inside the page', async () => {
  const o = who.owner;
  const top = await newPage(o, 'top');
  const ids = await chain(top, 300, o);
  assert.deepEqual(await call(o, 'PATCH', `/pages/${top}`, { parentId: ids.at(-1) }), OWN_SUBTREE);
  assert.equal(await parentOf(top), null);
});

test('a page in the trash still counts, so a restore cannot close a loop', async () => {
  const o = who.owner;
  const a = await newPage(o, 'a');
  const b = await newPage(o, 'b', a);
  await ok(o, 'DELETE', `/pages/${b}`);
  const c = await newPage(o, 'c', b);
  assert.deepEqual(await call(o, 'PATCH', `/pages/${a}`, { parentId: c }), OWN_SUBTREE);
  await ok(o, 'POST', `/pages/${b}/restore-from-trash`);

  const { P, R } = await nest(o);
  await ok(o, 'DELETE', `/pages/${R}`);
  const d = await newPage(o, 'd', R);
  assert.deepEqual(await call(o, 'PATCH', `/pages/${P}`, { parentId: d }), OWN_SUBTREE);
  await ok(o, 'POST', `/pages/${R}/restore-from-trash`);
  assert.deepEqual(await loops(), []);
});

test('a loop through pages the caller cannot see gets the answer of any page they may not use', async () => {
  const { alice, bob } = who;
  const theirs = await newPage(bob, 'read only for alice', null, 'private');
  await ok(bob, 'PUT', `/pages/${theirs}/access/grants`, { userId: alice.userId, role: 'viewer' });

  const viaRow = await nest(bob, 'private');
  const P = await newPage(bob, 'P', null, 'private');
  const S = await newPage(bob, 'S', await newPage(bob, 'hidden', P, 'private'), 'private');
  for (const [page, sub] of [[viaRow.P, viaRow.S], [P, S]]) {
    for (const id of [page, sub]) await ok(bob, 'PUT', `/pages/${id}/access/grants`, { userId: alice.userId, role: 'editor' });
    const refused = await call(alice, 'PATCH', `/pages/${page}`, { parentId: sub });
    assert.deepEqual(refused, FORBIDDEN);
    assert.deepEqual(refused, await call(alice, 'PATCH', `/pages/${page}`, { parentId: theirs }));
    assert.equal(await parentOf(page), null);
    assert.deepEqual(await call(bob, 'PATCH', `/pages/${page}`, { parentId: sub }), OWN_SUBTREE, 'the creator sees why');
  }
});

test('two people moving at once: A under B and B under A do not both happen', async (t) => {
  const { owner: o, alice } = who;
  const n = await nest(o);
  const other = await newPage(o, 'other');
  const [a, b] = [await newPage(o, 'a'), await newPage(o, 'b')];
  for (const [first, second] of [
    [{ page: a, under: b }, { page: b, under: a }],
    [{ page: other, under: n.S }, { page: n.P, under: other }], // closed through the row
  ]) {
    // Both moves are on their way at the same time: hold the two pages until each move waits, one of them past its checks.
    const hold = await client(t);
    await hold.query('BEGIN');
    await hold.query('SELECT 1 FROM pages WHERE id = ANY($1) FOR UPDATE', [[first.page, second.page]]);
    const one = call(o, 'PATCH', `/pages/${first.page}`, { parentId: first.under });
    await waiting(1);
    const two = call(alice, 'PATCH', `/pages/${second.page}`, { parentId: second.under });
    await waiting(2);
    await hold.query('COMMIT');
    assert.equal((await one).status, 200);
    assert.deepEqual(await two, OWN_SUBTREE);
    assert.equal(await parentOf(first.page), first.under);
    assert.equal(await parentOf(second.page), null);
  }
  assert.deepEqual(await loops(), []);
});

test('a move that waits for its turn holds nothing another writer could need, so it cannot deadlock', async (t) => {
  const o = who.owner;
  const [a, b] = [await newPage(o, 'a'), await newPage(o, 'b')];
  const hold = await client(t);
  await hold.query('BEGIN');
  await hold.query(`SELECT pg_advisory_xact_lock(hashtextextended('jotbury:page-tree:' || $1, 0))`, [W]);
  const move = call(o, 'PATCH', `/pages/${a}`, { parentId: b });
  await waiting(1);
  await hold.query('SELECT 1 FROM pages WHERE id = ANY($1) FOR UPDATE NOWAIT', [[a, b]]);
  await ok(o, 'PATCH', `/pages/${await newPage(o, 'c')}`, { title: 'writes that move nothing do not wait' });
  await hold.query('COMMIT');
  assert.equal((await move).status, 200);
  assert.equal(await parentOf(a), b);
});

test('the database refuses a loop whatever writes it, and lets a page out of one', async () => {
  const o = who.owner;
  const { P, D, R, S } = await nest(o);
  const loop = { message: 'page_loop', code: '23514' };
  await assert.rejects(db.query('UPDATE pages SET parent_id = id WHERE id = $1', [P]), loop);
  await assert.rejects(db.query('UPDATE pages SET parent_id = $2 WHERE id = $1', [P, S]), loop);
  await assert.rejects(db.query('UPDATE databases SET page_id = $2 WHERE id = $1', [D, S]), loop);
  await assert.rejects(db.query('UPDATE databases SET page_id = $2 WHERE id = $1', [D, R]), loop);
  await assert.rejects(db.query('UPDATE pages SET database_id = $2 WHERE id = $1', [P, D]), loop);
  // Two moves in one statement are judged by where everything ends up.
  const [a, b] = [await newPage(o, 'a'), await newPage(o, 'b')];
  await assert.rejects(db.query('UPDATE pages SET parent_id = CASE id WHEN $1 THEN $2 ELSE $1 END WHERE id IN ($1, $2)', [a, b]), loop);
  assert.deepEqual(await loops(), []);

  // A database may go to another page, and a page may come out of a loop that is already stored.
  await db.query('UPDATE databases SET page_id = $2 WHERE id = $1', [D, a]);
  await storeLoop(a, b);
  await storeLoop(b, a);
  assert.equal((await loops()).length, 1);
  const c = await newPage(o, 'c');
  await db.query('UPDATE pages SET parent_id = $2 WHERE id = $1', [a, c]);
  assert.deepEqual(await loops(), []);
});

test('two transactions in the database itself take turns too', async (t) => {
  const o = who.owner;
  const [a, b] = [await newPage(o, 'a'), await newPage(o, 'b')];
  const [one, two] = [await client(t), await client(t)];
  await one.query('BEGIN');
  await one.query('UPDATE pages SET parent_id = $2 WHERE id = $1', [a, b]);
  const second = assert.rejects(two.query('UPDATE pages SET parent_id = $2 WHERE id = $1', [b, a]), { message: 'page_loop' });
  await waiting(1);
  await one.query('COMMIT');
  await second;
  assert.deepEqual(await loops(), []);
});

test('an error of the database that is not about a loop is not mistaken for one', () => {
  assert.equal(isPageLoopError(new Error('Raw query failed. Message: `page_loop`')), true);
  assert.equal(isPageLoopError(new Error('connection closed')), false);
  assert.equal(isPageLoopError('page_loop'), false);
});

test('the read-only query finds stored loops, by count and id only', async () => {
  const o = who.owner;
  assert.deepEqual(await loops(), []);
  const n = await nest(o);
  const below = await newPage(o, 'below', n.S);
  await storeLoop(n.P, n.S);
  const [a, b] = [await newPage(o, 'a'), await newPage(o, 'b')];
  await storeLoop(a, b);
  await storeLoop(b, a);
  await db.query('UPDATE pages SET deleted_at = now() WHERE id = ANY($1)', [[a, b]]);
  const found = await loops();
  assert.deepEqual(
    found.sort((x, y) => y.pages_on_loop - x.pages_on_loop),
    [
      { workspace_id: W, pages_on_loop: '4', page_ids: [n.P, n.H, n.R, n.S].sort(), pages_cut_off_below: '1', in_trash: '0' },
      { workspace_id: W, pages_on_loop: '2', page_ids: [a, b].sort(), pages_cut_off_below: '0', in_trash: '2' },
    ],
  );
  // The repair by hand: one page of the loop goes to the top, and everything is back in the tree.
  await ok(o, 'PATCH', `/pages/${n.P}`, { parentId: null });
  await db.query('DELETE FROM pages WHERE id = ANY($1)', [[a, b]]);
  assert.deepEqual(await loops(), []);
  assert.equal(await parentOf(below), n.S);
});

test('the read-only query looks up the rows of each database by index, whatever PostgreSQL knows of the tables', async (t) => {
  // It read all pages once per database when the statistics were from an almost empty table: more than 60 seconds with
  // 320,000 pages and 12,000 databases. The settings make PostgreSQL prefer that way wherever the query leaves it the choice.
  const c = await client(t);
  await c.query('SET enable_nestloop = off; SET enable_bitmapscan = off; SET random_page_cost = 10000;');
  const start = FIND_LOOPS.indexOf('WITH RECURSIVE');
  await c.query(FIND_LOOPS.slice(0, start)); // its own BEGIN and settings
  const { rows } = await c.query(`EXPLAIN ${FIND_LOOPS.slice(start, FIND_LOOPS.indexOf('COMMIT;'))}`);
  const plan = rows.map((r) => r['QUERY PLAN'] as string).join('\n');
  assert.match(plan, /Index Cond: \(database_id = databases\w*\.id\)/, plan);
});

test('everything that walks the tree ends on a stored loop', async () => {
  const o = who.owner;
  const token = (await ok(o, 'POST', `/workspaces/${W}/tokens`, { name: 't', scopes: ['pages:read'] })).token as string;
  const n = await nest(o);
  await storeLoop(n.P, n.S);
  const [a, b] = [await newPage(o, 'loop a'), await newPage(o, 'loop b')];
  await storeLoop(a, b);
  await storeLoop(b, a);
  for (const [x, y] of [[n.P, n.S], [a, b]]) {
    for (const id of [x, y]) {
      await ok(o, 'GET', `/pages/${id}`);
      await ok(o, 'GET', `/pages/${id}/ancestors`);
      await ok(o, 'GET', `/pages/${id}/move-targets`);
      await ok(o, 'GET', `/pages/${id}/export?format=md`);
      await ok(token, 'GET', `/v1/pages/${id}`);
      await ok(o, 'POST', `/pages/${id}/duplicate`);
    }
    const list = await ok(o, 'GET', `/pages?workspaceId=${W}&all=1`);
    assert.ok(list.some((p: Json) => p.id === x), 'still listed, only not reachable from the top');
    await ok(o, 'GET', `/workspaces/${W}/export.zip`);
    await ok(o, 'GET', `/search?workspaceId=${W}&q=loop`);
    const scoped = await ok(o, 'POST', `/workspaces/${W}/connections`, { kind: 'custom', name: x, level: 'read', scope: 'pages', pageIds: [x] });
    await ok(scoped.token, 'GET', `/v1/pages/${y}`);
    // A page can be moved next to and into the part that is cut off, but not between two pages of the loop.
    const z = await newPage(o, 'z');
    await ok(o, 'PATCH', `/pages/${z}`, { parentId: y });
    assert.deepEqual(await call(o, 'PATCH', `/pages/${x}`, { parentId: y, afterId: z }), OWN_SUBTREE);
    await ok(o, 'PATCH', `/pages/${x}/move-space`, { visibility: 'workspace' });
    await ok(o, 'DELETE', `/pages/${x}`);
    await ok(o, 'GET', `/workspaces/${W}/trash`);
    await ok(o, 'POST', `/pages/${x}/restore-from-trash`); // the parent went to the trash as well, so this opens the loop
    assert.deepEqual((await loops()).filter((l) => l.page_ids.includes(x)), []);
    await storeLoop(x, y);
    await ok(o, 'DELETE', `/pages/${x}`);
    await ok(o, 'DELETE', `/pages/${x}/permanent`);
    assert.equal((await db.query('SELECT 1 FROM pages WHERE id = $1', [x])).rowCount, 0);
  }
});
