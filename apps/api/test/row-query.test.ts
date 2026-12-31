// Jotbury — how long a request that queries rows may take, and how many heavy ones run at once (databases/row-query.ts).

import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { HeavyQueryError, RowQueryStoppedError, Turns, withRowQuery } from '../src/databases/row-query.ts';
import { MAX_LIVE_FORMULA_TEXT, loadLiveColumns } from '../src/databases/live-columns.ts';
import { call, fixture, mcp, mint, ok, q, startApp, su, type Json } from './relation-fixture.ts';

startApp();

/** Work that runs until it is told to end, and the order in which such work was started. */
function works(turns: Turns, waitMs = 60_000) {
  const started: string[] = [];
  const running = new Map<string, () => void>();
  const start = (user: string, name: string) =>
    turns.take(user, async () => {
      started.push(name);
      await new Promise<void>((resolve) => running.set(name, resolve));
      return name;
    }, waitMs);
  return { started, start, end: (name: string) => running.get(name)!() };
}
const tick = () => sleep(1);

test('turns: no more at once than allowed, in all and for one user; a free turn goes to whoever has the fewest running', async () => {
  const w = works(new Turns(3, 2));
  const all = [w.start('ann', 'ann 1'), w.start('ann', 'ann 2'), w.start('ann', 'ann 3'), w.start('bob', 'bob 1'), w.start('bob', 'bob 2'), w.start('cat', 'cat 1')];
  await tick();
  assert.deepEqual(w.started, ['ann 1', 'ann 2', 'bob 1'], 'the third of Ann waits although there is room, and Bob goes ahead');
  w.end('ann 1');
  await tick();
  assert.deepEqual(w.started.slice(3), ['cat 1'], 'Cat has none running: she goes before those who have');
  w.end('bob 1');
  await tick();
  assert.deepEqual(w.started.slice(4), ['bob 2'], 'then Bob, who has none running now');
  w.end('cat 1');
  await tick();
  assert.deepEqual(w.started.slice(5), ['ann 3']);
  for (const name of ['ann 2', 'ann 3', 'bob 2']) w.end(name);
  assert.deepEqual(await Promise.all(all), ['ann 1', 'ann 2', 'ann 3', 'bob 1', 'bob 2', 'cat 1']);
});

test('turns: work that fails gives its turn back, and waiting has an end', async () => {
  const turns = new Turns(1, 1);
  await assert.rejects(turns.take('ann', () => Promise.reject(new Error('broken')), 30), /broken/);
  assert.equal(await turns.take('ann', async () => 'done', 30), 'done');
  await assert.rejects(turns.take('ann', async () => 'done', 0), RowQueryStoppedError, 'no time left: not even with a free turn');

  const w = works(turns, 30);
  const first = w.start('ann', 'first');
  await assert.rejects(w.start('bob', 'late'), (err) => err instanceof RowQueryStoppedError && /too many large requests/.test(err.message));
  w.end('first');
  await first;
  assert.deepEqual(w.started, ['first'], 'the one that gave up is not started afterwards');
  assert.equal(await turns.take('bob', async () => 'done', 30), 'done');

  // Work that takes longer than others may wait: its own waiting time is over once it has started.
  const slow = works(new Turns(1, 1), 60);
  const long = slow.start('ann', 'long');
  await sleep(30);
  const next = slow.start('bob', 'next');
  await sleep(45);
  slow.end('long');
  await tick();
  assert.deepEqual(slow.started, ['long', 'next']);
  slow.end('next');
  assert.deepEqual(await Promise.all([long, next]), ['long', 'next']);
});

test('a statement is stopped after 5 s, in Postgres too, also in a heavy request; the next one on that connection is not affected', async () => {
  const { w } = await fixture();
  const asked: boolean[] = [];
  const slow = withRowQuery(w.userId, async (tx, heavy) => {
    asked.push(heavy);
    if (!heavy) throw new HeavyQueryError();
    return tx.$queryRaw`SELECT 1 AS row_query_test FROM pg_sleep(20)`;
  });
  const from = performance.now();
  await assert.rejects(slow, (err) => err instanceof RowQueryStoppedError && /took too long and was stopped/.test(err.message));
  const took = performance.now() - from;
  assert.ok(took > 4900 && took < 9000, `stopped after ${took} ms`);
  assert.deepEqual(asked, [false, true], 'first as an ordinary request, then as a heavy one');
  const left = await su.query(`SELECT 1 FROM pg_stat_activity WHERE state = 'active' AND query LIKE '%row_query_test%' AND pid <> pg_backend_pid()`);
  assert.equal(left.rowCount, 0, 'Postgres does not go on with it');

  const limit = (heavy: boolean) => withRowQuery(w.userId, async (tx, now) => {
    if (heavy && !now) throw new HeavyQueryError();
    return (await tx.$queryRaw<Json[]>`SELECT current_setting('statement_timeout') AS t`)[0].t as string;
  });
  assert.deepEqual([await limit(false), await limit(true)], ['5s', '5s']);
  const { appUserPrisma } = await import('../src/db.ts');
  const outside = await Promise.all(Array.from({ length: 12 }, () => appUserPrisma.$queryRaw<Json[]>`SELECT current_setting('statement_timeout') AS t`));
  assert.deepEqual([...new Set(outside.map((r) => r[0].t))], ['0'], 'no connection keeps the limit');
});

test('an ordinary request has 5 s in all, a heavy one longer; only a heavy one may work out live formulas', async () => {
  const { w } = await fixture();
  // Two statements of 2.8 s each: neither is too long by itself.
  const two = (heavy: boolean) =>
    withRowQuery(w.userId, async (tx, now) => {
      if (heavy && !now) throw new HeavyQueryError();
      for (let i = 0; i < 2; i++) await tx.$executeRaw`SELECT pg_sleep(2.8)`;
      return 'done';
    });
  const [ordinary, heavy] = await Promise.allSettled([two(false), two(true)]);
  assert.ok(ordinary.status === 'rejected' && ordinary.reason instanceof RowQueryStoppedError);
  assert.deepEqual(heavy, { status: 'fulfilled', value: 'done' });

  const x = await fixture();
  const live = await x.add(x.dbA.id, { name: 'Live', type: 'formula', config: { expression: 'length(prop("Rel"))' } });
  const properties = (await ok(x.w.token, 'GET', `/databases/${x.dbA.id}`)).properties;
  const load = (now: boolean) =>
    withRowQuery(x.w.userId, (tx) => loadLiveColumns(tx, x.dbA.id, properties, { sorts: [{ propertyId: live.id, direction: 'asc' }] }, () => '$1', now));
  await assert.rejects(load(false), 'an ordinary query leaves it to a heavy one');
  assert.deepEqual([...(await load(true)).ids], [live.id]);
});

test('heavy requests wait for their turn without a database connection, so ordinary ones are not held up', async () => {
  const { w, r } = await fixture();
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let running = 0;
  let most = 0;
  // More than there are connections: if those that wait held one each, none would be left.
  const heavy = Array.from({ length: 60 }, () =>
    withRowQuery(w.userId, async (_tx, now) => {
      if (!now) throw new HeavyQueryError();
      running += 1;
      most = Math.max(most, running);
      await held;
      running -= 1;
    }),
  );
  while (running < 2) await tick();
  await sleep(500); // all 60 have found out by now that they are heavy
  const from = performance.now();
  await withRowQuery(r.userId, (tx) => tx.$queryRaw`SELECT 1`);
  const took = performance.now() - from;
  release();
  await Promise.all(heavy);
  assert.ok(took < 500, `an ordinary request took ${took} ms`);
  assert.equal(most, 2, 'two at once for one user');
});

test('one person who opens a page with many views of a large database waits for up to a minute, and is not refused before', async () => {
  const { w } = await fixture();
  const held: Array<() => void> = [];
  let asked = 0;
  const ask = () =>
    withRowQuery(w.userId, async (_tx, now) => {
      asked += 1;
      if (!now) throw new HeavyQueryError();
      await new Promise<void>((resolve) => held.push(resolve));
    });
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const all = [ask(), ask(), ask()];
    const end = Promise.allSettled(all).then((results) => results.map((r) => r.status).sort());
    let refused = 0;
    for (const a of all) a.catch(() => (refused += 1));
    while (asked < 5) await su.query('SELECT 1'); // three as ordinary requests, two of them again as heavy ones
    for (let i = 0; i < 20; i++) await su.query('SELECT 1'); // the third is waiting by now
    mock.timers.tick(60_000);
    await su.query('SELECT 1');
    assert.equal(refused, 0, 'still waiting after a minute');
    mock.timers.tick(5_000);
    await su.query('SELECT 1');
    assert.equal(refused, 1, 'then it is too late to finish before the gateway gives up');
    for (const release of held) release();
    assert.deepEqual(await end, ['fulfilled', 'fulfilled', 'rejected']);
  } finally {
    mock.timers.reset();
  }
});

test('a view with group counts asks twice, and gives up in time for both together', async () => {
  const x = await fixture();
  const flag = await x.add(x.dbA.id, { name: 'Flag', type: 'checkbox' });
  const live = await x.add(x.dbA.id, { name: 'Live', type: 'formula', config: { expression: 'length(prop("Rel"))' } });
  const view = await ok(x.w.token, 'POST', `/databases/${x.dbA.id}/views`, {
    name: 'V',
    type: 'board',
    config: { v: 1, filter: { and: [{ propertyId: live.id, op: 'eq', value: 0 }] }, groupBy: { propertyId: flag.id } },
  });
  assert.equal((await call(x.w.token, 'GET', `/views/${view.id}/rows`)).status, 200);
  // From one look at the clock in row-query.ts to the next it is 35 s later: 90 s is enough for one turn and not for the second.
  const real = performance.now.bind(performance);
  let late = 0;
  const asks = () => new Error().stack!.split('\n').find((line) => line.includes('/src/'));
  mock.method(performance, 'now', () => (asks()?.includes('/row-query.ts') ? real() + 35_000 * late++ : real()));
  try {
    assert.equal((await call(x.w.token, 'GET', `/views/${view.id}/rows`)).status, 503);
  } finally {
    mock.restoreAll();
  }
});

test('any other error passes through as it is', async () => {
  const { w } = await fixture();
  await assert.rejects(withRowQuery(w.userId, () => Promise.reject(new Error('something else'))), /something else/);
  await assert.rejects(withRowQuery(w.userId, (tx) => tx.$queryRaw`SELECT 1/0`), (err) => !(err instanceof RowQueryStoppedError));
});

test('a query that takes too long is a 503 in plain words on every way in: rows, view, footers, /v1, MCP', async () => {
  const x = await fixture();
  const flag = await x.add(x.dbA.id, { name: 'Flag', type: 'checkbox' });
  await x.row(x.dbA.id, 'a row', { [flag.id]: true });
  const filter = { and: [{ propertyId: flag.id, op: 'eq', value: true }] };
  const named = { property: 'Flag', op: 'eq', value: true };
  const view = await ok(x.w.token, 'POST', `/databases/${x.dbA.id}/views`, { name: 'V', type: 'board', config: { v: 1, filter, groupBy: { propertyId: flag.id } } });
  const key = await mint(x.owner, x.ws, ['databases:read']);
  const ask = () =>
    Promise.all([
      call(x.w.token, 'GET', `/databases/${x.dbA.id}/rows?filter=${q(filter)}`),
      call(x.w.token, 'GET', `/views/${view.id}/rows`),
      call(x.w.token, 'POST', `/databases/${x.dbA.id}/footers`, { viewId: view.id, footers: { [flag.id]: 'count_values' } }),
      call(key, 'POST', `/v1/databases/${x.dbA.id}/query`, { filter: named }),
      mcp(key, 'query_database', { databaseId: x.dbA.id, filter: named }),
    ]);
  // Nobody can read a cell while this lock is held.
  await su.query('BEGIN');
  let answers: Awaited<ReturnType<typeof ask>>;
  try {
    await su.query('LOCK TABLE database_row_values IN ACCESS EXCLUSIVE MODE');
    // In a heavy request Postgres itself ends the statement, here one that Prisma wrote.
    const heavy = withRowQuery(x.w.userId, (tx, now) => (now ? tx.databaseRowValue.findFirst() : Promise.reject(new HeavyQueryError())));
    const refused = assert.rejects(heavy, RowQueryStoppedError);
    answers = await ask();
    await refused;
  } finally {
    await su.query('ROLLBACK');
  }
  const [rows, viewRows, footers, v1, tool] = answers;
  const stopped = 'this took too long and was stopped: try again, or use fewer or simpler filters and sorts';
  for (const res of [rows, viewRows, footers]) assert.deepEqual([res.status, res.body, res.headers['retry-after']], [503, { error: stopped }, '5']);
  assert.deepEqual([v1.status, v1.body.error.code, v1.body.error.message, v1.headers['retry-after']], [503, 'unavailable', stopped, '5']);
  assert.match(tool, /"isError":true/);
  assert.ok(tool.includes(stopped), tool);

  const [again, , , , toolAgain] = await ask();
  assert.equal(again.body.items.length, 1);
  assert.doesNotMatch(toolAgain, /"isError":true/);
});

/** Rows with the same text in nine columns, and a live formula that puts them together. */
async function longTexts(rows: number, chars: number) {
  const x = await fixture();
  const texts: Json[] = [];
  for (let i = 0; i < 9; i++) texts.push(await x.add(x.dbA.id, { name: `T${i}`, type: 'text' }));
  const long = await x.add(x.dbA.id, {
    name: 'Long',
    type: 'formula',
    config: { expression: `if(length(prop("Rel")) == 0, ${texts.map((t) => `prop("${t.name}")`).join(' + ')}, "")` },
  });
  const { rows: made } = await su.query(
    `INSERT INTO pages (id, workspace_id, database_id, visibility, teamspace_id, title, position, created_by, updated_at)
     SELECT gen_random_uuid()::text, p.workspace_id, p.database_id, p.visibility, p.teamspace_id, 'bulk', 'z' || lpad(g::text, 6, '0'), p.created_by, now()
       FROM pages p, generate_series(1, $2::int) g WHERE p.id = $1 RETURNING id`,
    [(await x.row(x.dbA.id, 'first')).id, rows],
  );
  await su.query(
    `INSERT INTO database_row_values (page_id, property_id, workspace_id, value)
     SELECT r.id, t.id, $3, to_jsonb(repeat('x', $4)) FROM unnest($1::text[]) r(id), unnest($2::text[]) t(id)`,
    [made.map((r) => r.id), texts.map((t) => t.id), x.ws, chars],
  );
  return { x, long };
}

test('values too long to carry, taken together, are refused in words that name the property', async () => {
  const perRow = 9 * 10_000;
  const { x, long } = await longTexts(Math.ceil(MAX_LIVE_FORMULA_TEXT / perRow), 10_000);
  const res = await call(x.w.token, 'GET', `/databases/${x.dbA.id}/rows?sort=${q([{ propertyId: long.id, direction: 'asc' }])}`);
  assert.deepEqual([res.status, res.body], [
    400,
    { error: 'cannot filter or sort by "Long": it is a formula that reads a relation or a rollup, and its values in this database are too long, taken together' },
  ]);
});

test('while many rows are worked out, the server goes on with other things', async () => {
  const x = await fixture();
  // Fifty long formulas, and one that reads them all: a few hundred ms of work for one batch of rows.
  const sum = Array.from({ length: 70 }, (_, i) => `length(prop("Rel")) * ${i}`).join(' + ');
  for (let i = 0; i < 50; i++) await x.add(x.dbA.id, { name: `H${i}`, type: 'formula', config: { expression: sum } });
  const all = await x.add(x.dbA.id, { name: 'All', type: 'formula', config: { expression: Array.from({ length: 50 }, (_, i) => `prop("H${i}")`).join(' + ') } });
  await su.query(
    `INSERT INTO pages (id, workspace_id, database_id, visibility, teamspace_id, title, position, created_by, updated_at)
     SELECT gen_random_uuid()::text, p.workspace_id, p.database_id, p.visibility, p.teamspace_id, 'bulk', 'z' || lpad(g::text, 6, '0'), p.created_by, now()
       FROM pages p, generate_series(1, 999) g WHERE p.id = $1`,
    [(await x.row(x.dbA.id, 'first')).id],
  );
  const before = performance.eventLoopUtilization();
  let last = performance.now();
  let longest = 0;
  const timer = setInterval(() => {
    longest = Math.max(longest, performance.now() - last);
    last = performance.now();
  }, 1);
  await ok(x.w.token, 'GET', `/databases/${x.dbA.id}/rows?limit=1&filter=${q({ and: [{ propertyId: all.id, op: 'eq', value: 0 }] })}`);
  clearInterval(timer);
  const busy = performance.eventLoopUtilization(before).active;
  assert.ok(busy > 200, `precondition: it is a lot of work (${busy} ms)`);
  assert.ok(longest < busy / 3, `one stretch of ${longest} ms in ${busy} ms of work`);
});
