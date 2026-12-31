// Everything that writes the order of one page tree at the same moment: page moves, row moves, new sub-pages and
// duplicates. They take three kinds of locks: the tree (lockPageTree), the turn of a parent (placePage) and pages in one
// global order (page-locks.ts). They must never wait for each other in a circle.
//
// A race started a hundred times may never hit the one bad moment. So these tests make it: another transaction holds one
// page of the tree, all writers start, and only when every request still open is stuck behind a lock is the page let go.
// Whatever a writer takes before that page it holds by then, for each page of the tree in turn.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { availableParallelism } from 'node:os';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { SUPER_CFG, registerActor, type Actor, type App } from './guests-helpers.ts';
import { ListModel, call, databaseFixture, legacyEqual, ok, storedOrder, type Json } from './row-order-helpers.ts';

let app: App;
let su: pg.Client;
let holder: pg.Client;
let me: Actor;
before(async () => {
  app = buildApp();
  await app.ready();
  su = new pg.Client(SUPER_CFG);
  holder = new pg.Client(SUPER_CFG);
  await Promise.all([su.connect(), holder.connect()]);
  me = await registerActor(app, 'deadlock');
});
after(async () => {
  await app.close();
  await Promise.all([su.end(), holder.end()]);
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

const childrenOf = async (parentId: string): Promise<string[]> =>
  (await su.query('SELECT id FROM pages WHERE parent_id = $1 ORDER BY position, created_at, id', [parentId])).rows.map((r) => r.id);

/**
 * Page `top` holds eight pages and two databases, of twelve rows and of one, linked by a relation both ways. All positions
 * are equal, so every first move renumbers.
 */
async function tree() {
  const { hostPageId: host, databaseId, ids: rows } = await databaseFixture(app, su, legacyEqual(12), me);
  const other = await databaseFixture(app, su, legacyEqual(1), me);
  const link = await ok(app, me.token, 'POST', `/databases/${databaseId}/properties`, {
    name: 'Link', type: 'relation', config: { targetDatabaseId: other.databaseId, limit: 'many' },
  });
  const top = randomUUID();
  await su.query(
    `INSERT INTO pages (id, workspace_id, parent_id, title, position, visibility, created_by, updated_by, updated_at)
     SELECT p.id, $1, p.parent, 'page', 'V', 'workspace', $2, $2, now() FROM unnest($3::text[], $4::text[]) AS p(id, parent)`,
    [me.workspaceId, me.userId, [top, ...Array.from({ length: 8 }, () => randomUUID())], [null, ...Array.from({ length: 8 }, () => top)]],
  );
  const hosts = [host, other.hostPageId];
  await su.query(`UPDATE pages SET parent_id = $2, position = 'V' WHERE id = ANY($1)`, [hosts, top]);
  const all = await childrenOf(top);
  return { top, host, databaseId, rows, link: link.id as string, linked: other.ids[0], hosts: hosts.sort(), pages: all.filter((id) => !hosts.includes(id)), before: all };
}
type Tree = Awaited<ReturnType<typeof tree>>;

/** One of each writer, no two of them about the same item, so that every order of doing them gives the same result. */
function writers({ top, host, databaseId, rows, pages, link, linked }: Tree) {
  const reorder = (payload: Json) => () => call(app, me.token, 'POST', `/databases/${databaseId}/rows/reorder`, payload);
  const move = (id: string, payload: Json) => () => call(app, me.token, 'PATCH', `/pages/${id}`, payload);
  const subpage = (parentId: string) => () => call(app, me.token, 'POST', `/workspaces/${me.workspaceId}/pages`, { parentId, title: 'new' });
  return {
    movePage: move(pages[0], { beforeId: pages[1] }),
    movePageDown: move(pages[2], { parentId: pages[5] }),
    moveDatabasePage: move(host, { beforeId: pages[3] }),
    moveRow: reorder({ pageId: rows[2], beforeId: rows[9] }),
    moveRowsFromOldTab: reorder({ orderedIds: [rows[1], rows[0]] }),
    addSubpage: subpage(top),
    addSubpageOfRow: subpage(rows[5]),
    duplicatePage: () => call(app, me.token, 'POST', `/pages/${pages[4]}/duplicate`),
    linkRows: () => call(app, me.token, 'PATCH', `/rows/${rows[10]}`, { values: { [link]: [linked] } }), // locks both databases' pages
    duplicateRow: () => call(app, me.token, 'POST', `/rows/${rows[7]}/duplicate`),
  };
}

const deadlocks = async (): Promise<number> =>
  (await su.query('SELECT deadlocks::int AS n FROM pg_stat_database WHERE datname = current_database()')).rows[0].n;

/** Connections the app has at least: the limit in its address, or Prisma's default of twice the processor cores plus one. */
const POOL = Number(new URL(process.env.APP_DATABASE_URL ?? 'postgresql://default').searchParams.get('connection_limit') ?? availableParallelism() + 1);

/** Resolves when each of the `open()` requests (or as many as there are connections) waits for a lock. */
async function allStuck(open: () => number) {
  for (let i = 0; i < 2000; i += 1) {
    const { rows } = await su.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
    if (rows[0].n >= Math.min(open(), POOL)) return;
    await new Promise((r) => setTimeout(r, 2));
  }
  assert.fail(`${open()} requests are open and not all of them wait for a lock`);
}

/** Runs all writers at once, in this order of starting; with `held`, all of them behind that page. Returns how many waited. */
async function race(t: Tree, held: string | null, reversed: boolean): Promise<number> {
  const todo = Object.entries(writers(t));
  if (reversed) todo.reverse();
  const answers: Record<string, Awaited<ReturnType<typeof call>>> = {};
  let open = todo.length;
  let stuck = 0;
  if (held) {
    await holder.query('BEGIN');
    await holder.query('SELECT 1 FROM pages WHERE id = $1 FOR UPDATE', [held]);
  }
  const all = Promise.all(todo.map(async ([name, run]) => {
    answers[name] = await run();
    open -= 1;
  }));
  if (held) {
    try {
      await allStuck(() => open);
      stuck = open;
    } finally {
      await holder.query('COMMIT');
    }
  }
  await all;
  for (const [name, run] of todo) {
    // 409: a page was busy that could not be waited for without breaking the order. Nothing was written; trying again works.
    if (answers[name].status === 409) answers[name] = await run();
    assert.ok([200, 201].includes(answers[name].status), `${name}, held ${held}: ${answers[name].status} ${answers[name].text}`);
  }

  const { rows, pages, host, top } = t;
  const inTop = new ListModel(t.before);
  inTop.move(pages[0], 'after', pages[1]);
  inTop.ids = inTop.ids.filter((id) => id !== pages[2]);
  inTop.move(host, 'after', pages[3]);
  inTop.insertAfter(pages[4], answers.duplicatePage.body.page.id);
  assert.deepEqual(await childrenOf(top), [...inTop.ids, answers.addSubpage.body.id]);
  assert.deepEqual(await childrenOf(pages[5]), [pages[2]]);
  assert.deepEqual(await childrenOf(rows[5]), [answers.addSubpageOfRow.body.id]);
  const inRows = new ListModel([rows[1], rows[0], ...rows.slice(2)]);
  inRows.move(rows[2], 'after', rows[9]);
  inRows.insertAfter(rows[7], answers.duplicateRow.body.id);
  assert.deepEqual(await storedOrder(su, t.databaseId), inRows.ids);
  return stuck;
}

test('page moves, row moves, new sub-pages and duplicates in one tree wait for each other, never in a circle', async () => {
  const was = await deadlocks();
  const waited: Record<string, number> = {};
  for (const reversed of [false, true]) {
    for (const [name, page] of Object.entries({
      'first database page': (t: Tree) => t.hosts[0],
      'second database page': (t: Tree) => t.hosts[1],
      'moved page': (t: Tree) => t.pages[0],
      'page that gets a sub-page': (t: Tree) => t.pages[5],
      'page nobody touches': (t: Tree) => t.pages[7],
      'moved row': (t: Tree) => t.rows[2],
      'row that gets a sub-page': (t: Tree) => t.rows[5],
      'row nobody touches': (t: Tree) => t.rows[11],
    })) {
      const t = await tree();
      waited[name] = Math.max(waited[name] ?? 0, await race(t, page(t), reversed));
    }
  }
  // The point of holding a page: several writers were stuck at once, whichever page it was.
  for (const [name, n] of Object.entries(waited)) assert.ok(n >= 2, `${name}: ${n} writers waited`);
  assert.equal(await deadlocks(), was, 'Postgres had no deadlock to break');
});

test('the same writers with nothing held, many times', async () => {
  const was = await deadlocks();
  for (let round = 0; round < 20; round += 1) await race(await tree(), null, round % 2 === 1);
  assert.equal(await deadlocks(), was, 'Postgres had no deadlock to break');
});
