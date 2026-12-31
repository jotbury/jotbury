// Jotbury — filters, sorts, group counts and footers over a formula that reads a relation or a rollup use the value the
// reader SEES (independent review of f1e6fe0, 2026-12-22). Before, they used the value stored by whoever saved the row
// last, and only for rows with no hidden link: "is empty" then listed exactly the rows that have one, and a value that was
// out of date still held, and could give away, the id of a hidden row.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeFooter } from '@jotbury/shared';
import { HeavyQueryError } from '../src/databases/row-query.ts';
import { findRowsContaining } from '../src/databases/row-search.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import type { Actor } from './guests-helpers.ts';
import { call, fixture, mint, ok, q, startApp, stored, su, type Json } from './relation-fixture.ts';

startApp();

type Fixture = Awaited<ReturnType<typeof fixture>>;
const rows = async (who: Actor, db: string, query = '') => (await ok(who.token, 'GET', `/databases/${db}/rows?limit=200${query}`)).items as Json[];
const find = async (who: Actor, db: string, propertyId: string, op: string, value?: unknown) =>
  (await rows(who, db, `&filter=${q({ and: [{ propertyId, op, ...(value === undefined ? {} : { value }) }] })}`)).map((r) => r.title).sort();
const formula = (x: Fixture, name: string, expression: string, db = x.dbA.id) => x.add(db, { name, type: 'formula', config: { expression } });

/** Rows of every kind: links that R sees, hidden ones, both, none, and dead ones that nobody has cleaned up. */
async function manyRows(x: Fixture) {
  await ok(x.owner.token, 'PATCH', `/workspaces/${x.ws}/members/${x.w.userId}`, { role: 'admin' });
  const gone = await x.row(x.dbB.id, 'gone');
  const links: Record<string, string[]> = {
    none: [],
    hidden: [x.hid.id],
    visible: [x.vis.id],
    both: [x.hid.id, x.vis.id],
    two: [x.vis.id, x.vis2.id],
    three: [x.vis.id, x.hid.id, x.vis2.id],
    dead: [gone.id],
    'dead and visible': [gone.id, x.vis2.id],
  };
  for (const [title, ids] of Object.entries(links)) await x.row(x.dbA.id, title, { [x.rel.id]: ids, [x.two.id]: ids });
  await x.row(x.dbA.id, 'untouched');
  await ok(x.w.token, 'DELETE', `/pages/${gone.id}`);
  await ok(x.w.token, 'DELETE', `/pages/${gone.id}/permanent`);
}

test('for every reader a filter, a sort and a footer over a live formula agree with the cells', async () => {
  const x = await fixture();
  const due = await x.add(x.dbB.id, { name: 'Due', type: 'date' });
  const size = await x.add(x.dbB.id, { name: 'Size', type: 'number' });
  await ok(x.w.token, 'PATCH', `/rows/${x.vis.id}`, { values: { [due.id]: { start: '2026-03-01' }, [size.id]: 2 } });
  await ok(x.w.token, 'PATCH', `/rows/${x.vis2.id}`, { values: { [due.id]: { start: '2026-01-01' }, [size.id]: 30 } });
  await ok(x.w.token, 'PATCH', `/rows/${x.hid.id}`, { values: { [due.id]: { start: '2026-09-09' }, [size.id]: 7391 } });
  const roll = (name: string, targetPropertyId: string, fn: string) =>
    x.add(x.dbA.id, { name, type: 'rollup', config: { relationPropertyId: x.rel.id, targetPropertyId, fn } });
  await roll('Sum', size.id, 'sum');
  await roll('Latest', due.id, 'latest');
  const props = {
    number: await formula(x, 'N', 'length(prop("Two"))'),
    string: await formula(x, 'S', 'join(prop("Rel"), ",")'),
    boolean: await formula(x, 'B', 'length(prop("Rel")) > 1'),
    date: await formula(x, 'D', 'dateAdd(prop("Latest"), 1, "days")'),
    rollup: await formula(x, 'R', 'prop("Sum") + 1'),
    chained: await formula(x, 'C', 'prop("R") * 10 + prop("N")'),
    error: await formula(x, 'E', '10 / prop("N")'),
    empty: await formula(x, 'M', 'if(prop("N") > 1, prop("Latest"), prop("Latest"))'),
  };
  // One database further: C links to rows of A and adds up a formula of A that itself reads hidden rows.
  const dbC = await ok(x.w.token, 'POST', `/workspaces/${x.ws}/databases`, { name: 'C shared' });
  await manyRows(x);
  const relC = await x.add(dbC.id, { name: 'ToA', type: 'relation', config: { targetDatabaseId: x.dbA.id, limit: 'many' } });
  await x.add(dbC.id, { name: 'Far', type: 'rollup', config: { relationPropertyId: relC.id, targetPropertyId: props.rollup.id, fn: 'sum' } });
  const far = await formula(x, 'F', 'prop("Far") / 2', dbC.id);
  for (const r of await rows(x.w, x.dbA.id)) await x.row(dbC.id, r.title, { [relC.id]: [r.id] });

  const type: Record<string, string> = { string: 'string', boolean: 'boolean', date: 'date', empty: 'date' };
  for (const who of [x.w, x.r, x.owner]) {
    for (const [name, prop, db] of [...Object.entries(props).map(([n, p]) => [n, p, x.dbA.id] as const), ['far', far, dbC.id] as const]) {
      const cells = await rows(who, db);
      const value = (r: Json) => r.values[prop.id];
      const seen = cells.map(value);
      const plain = seen.filter((v) => v !== null && typeof v !== 'object');
      const where = (keep: (v: any) => boolean) => cells.filter((r) => keep(value(r))).map((r) => r.title).sort(); // eslint-disable-line @typescript-eslint/no-explicit-any
      if (name === 'empty' && who === x.w) assert.ok(seen.includes(null) && plain.length > 0, 'precondition: empty cells and others');
      const label = `${name} as ${who === x.w ? 'writer' : who === x.r ? 'reader' : 'owner'}`;
      assert.deepEqual(await find(who, db, prop.id, 'is_empty'), where((v) => v === null), `${label}: is_empty`);
      assert.deepEqual(await find(who, db, prop.id, 'is_not_empty'), where((v) => v !== null), `${label}: is_not_empty`);
      for (const v of new Set(plain)) {
        assert.deepEqual(await find(who, db, prop.id, 'eq', v), where((c) => c === v), `${label}: eq ${v}`);
        assert.deepEqual(await find(who, db, prop.id, 'ne', v), where((c) => c !== v), `${label}: ne ${v}`);
        if (type[name] === undefined) assert.deepEqual(await find(who, db, prop.id, 'gt', v), where((c) => typeof c === 'number' && c > (v as number)), `${label}: gt ${v}`);
        if (type[name] === 'date') assert.deepEqual(await find(who, db, prop.id, 'before', v), where((c) => c !== null && c < (v as string)), `${label}: before ${v}`);
      }
      const sorted = (await rows(who, db, `&sort=${q([{ propertyId: prop.id, direction: 'asc' }])}`)).map(value).filter((v) => v !== null && typeof v !== 'object');
      assert.deepEqual(sorted, [...plain].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), `${label}: sort`);
      for (const kind of ['sum', 'count_values', 'count_empty'] as const) {
        const footer = await ok(who.token, 'POST', `/databases/${db}/footers`, { footers: { [prop.id]: kind } });
        assert.equal(footer.values[prop.id], computeFooter(kind, 'formula', seen), `${label}: ${kind}`);
      }
    }
  }
  assert.notDeepEqual(await find(x.r, x.dbA.id, props.number.id, 'eq', 1), await find(x.w, x.dbA.id, props.number.id, 'eq', 1), 'two readers do see different values');
});

test('no filter, sort, group count or footer tells a row with a hidden link from one without, on any way in', async () => {
  const x = await fixture();
  await manyRows(x);
  const n = await formula(x, 'N', 'length(prop("Rel"))');
  const pick = await x.add(x.dbA.id, { name: 'Done', type: 'checkbox' });
  assert.deepEqual(await find(x.r, x.dbA.id, n.id, 'is_empty'), []);
  assert.deepEqual(await find(x.r, x.dbA.id, n.id, 'eq', 0), ['dead', 'hidden', 'none', 'untouched']);
  const filter = { and: [{ propertyId: n.id, op: 'eq', value: 0 }] };
  const view = await ok(x.w.token, 'POST', `/databases/${x.dbA.id}/views`, { name: 'V', type: 'board', config: { v: 1, filter, groupBy: { propertyId: pick.id } } });
  const shown = await ok(x.r.token, 'GET', `/views/${view.id}/rows`);
  assert.deepEqual(shown.items.map((r: Json) => r.title).sort(), ['dead', 'hidden', 'none', 'untouched']);
  assert.equal(shown.groups.reduce((sum: number, g: Json) => sum + g.count, 0), 4);
  assert.equal((await ok(x.r.token, 'POST', `/databases/${x.dbA.id}/footers`, { viewId: view.id, footers: { [n.id]: 'count_values' } })).values[n.id], 4);
  await ok(x.owner.token, 'PATCH', `/workspaces/${x.ws}/members/${x.r.userId}`, { role: 'admin' });
  const token = await mint(x.r, x.ws, ['databases:read']);
  const v1 = await ok(token, 'POST', `/v1/databases/${x.dbA.id}/query`, { filter: { property: 'N', op: 'is_empty' } });
  assert.deepEqual(v1.items, []);
});

test('a value that is out of date is used by nobody: a link taken away from the other side, whoever filters or sorts', async () => {
  const x = await fixture({ backLimit: 'one' });
  const list = await formula(x, 'J', 'join(prop("Two"), ",")');
  const [a, b] = [await x.row(x.dbA.id, 'a', { [x.two.id]: [x.hid.id] }), await x.row(x.dbA.id, 'b', { [x.two.id]: [x.vis.id] })];
  await x.row(x.dbA.id, 'c', { [x.two.id]: [x.vis.id] }); // the back column holds one link: b loses its own
  await ok(x.w.token, 'PATCH', `/rows/${x.hid.id}`, { values: { [x.back.id]: [] } });
  assert.deepEqual([await stored(a.id, x.two.id), await stored(b.id, x.two.id)], [[], []], 'precondition: both links are gone');
  // Whatever is stored for the formula, even a hidden id, stays on the server.
  await su.query(`UPDATE database_row_values SET value = to_jsonb($3::text) WHERE page_id = $1 AND property_id = $2`, [a.id, list.id, x.hid.id]);
  for (const who of [x.w, x.r]) {
    assert.deepEqual(await find(who, x.dbA.id, list.id, 'eq', ''), ['a', 'b']);
    assert.deepEqual(await find(who, x.dbA.id, list.id, 'contains', x.hid.id.slice(0, 5)), []);
    assert.deepEqual(await find(who, x.dbA.id, list.id, 'contains', x.vis.id), ['c']);
    for (const direction of ['asc', 'desc']) {
      const page = await ok(who.token, 'GET', `/databases/${x.dbA.id}/rows?limit=1&sort=${q([{ propertyId: list.id, direction }])}`);
      const cursor = JSON.parse(Buffer.from(page.nextCursor, 'base64url').toString()) as { s: unknown[] };
      assert.deepEqual(cursor.s, [page.items[0].values[list.id]], 'the cursor holds what the cell shows');
      const rest = await ok(who.token, 'GET', `/databases/${x.dbA.id}/rows?cursor=${page.nextCursor}&sort=${q([{ propertyId: list.id, direction }])}`);
      assert.deepEqual([...page.items, ...rest.items].map((r: Json) => r.title), direction === 'asc' ? ['a', 'b', 'c'] : ['c', 'a', 'b']);
    }
  }
});

test('a long decimal is found by "equals" and does not come back on the next page', async () => {
  const x = await fixture();
  const num = await x.add(x.dbA.id, { name: 'Num', type: 'number' });
  const done = await x.add(x.dbA.id, { name: 'Done', type: 'checkbox' });
  const third = await formula(x, 'Third', 'prop("Num") / (2 + length(prop("Rel")))');
  for (const [i, n] of [10, 20, 40].entries()) await x.row(x.dbA.id, `r${i}`, { [num.id]: n / 3, [x.rel.id]: [x.vis.id] });
  for (const prop of [num, third]) {
    const cells = await rows(x.r, x.dbA.id);
    for (const r of cells) {
      assert.deepEqual(await find(x.r, x.dbA.id, prop.id, 'eq', r.values[prop.id]), [r.title], `${prop.name}: ${r.values[prop.id]}`);
      const filter = { and: [{ propertyId: prop.id, op: 'eq', value: r.values[prop.id] }] };
      const view = await ok(x.w.token, 'POST', `/databases/${x.dbA.id}/views`, { name: 'V', type: 'board', config: { v: 1, filter, groupBy: { propertyId: done.id } } });
      // Straight into the database: Prisma drops the last digit of a number when it saves JSON.
      await su.query(`UPDATE database_views SET config = jsonb_set(config, '{filter,and,0,value}', $2::jsonb) WHERE id = $1`, [view.id, JSON.stringify(r.values[prop.id])]);
      const { groups } = await ok(x.r.token, 'GET', `/views/${view.id}/rows`);
      assert.equal(groups.reduce((sum: number, g: Json) => sum + g.count, 0), 1, `${prop.name}: group counts for ${r.values[prop.id]}`);
    }
    const pages: string[] = [];
    for (let cursor = ''; pages.length < 6; ) {
      const page = await ok(x.r.token, 'GET', `/databases/${x.dbA.id}/rows?limit=1&sort=${q([{ propertyId: prop.id, direction: 'asc' }])}${cursor}`);
      pages.push(...page.items.map((r: Json) => r.title));
      if (!page.nextCursor) break;
      cursor = `&cursor=${page.nextCursor}`;
    }
    assert.deepEqual(pages, ['r0', 'r1', 'r2'], prop.name);
  }
});

test('text that is hard to carry: half an emoji, a backslash, quotes and a null-looking name', async () => {
  const x = await fixture();
  const cut = await formula(x, 'Cut', 'if(length(prop("Rel")) > 0, substring(prop("Name"), 0, 1), prop("Name"))');
  const smile = await x.row(x.dbA.id, 'smile', { [x.rel.id]: [x.vis.id] });
  await su.query('UPDATE pages SET title = $2 WHERE id = $1', [smile.id, '\u{1f600} smile']);
  const typed = '\\ud83d "quoted" \\ null';
  await x.row(x.dbA.id, typed);
  assert.deepEqual(await find(x.r, x.dbA.id, cut.id, 'eq', typed), [typed]);
  assert.deepEqual(await find(x.r, x.dbA.id, cut.id, 'eq', '\ufffd'), ['\u{1f600} smile']);
});

/** Rows made straight in the database: `n` untitled ones that link to `target`. */
async function bulkRows(x: Fixture, n: number, target?: string) {
  const first = (await x.row(x.dbA.id, 'first')).id;
  // Seeding only: the triggers of the pages would run once for each of up to 50,000 rows like one that they have accepted.
  await su.query('BEGIN');
  await su.query("SET LOCAL session_replication_role = 'replica'");
  const { rows: made } = await su.query(
    `INSERT INTO pages (id, workspace_id, database_id, visibility, teamspace_id, title, position, created_by, updated_at)
     SELECT gen_random_uuid()::text, p.workspace_id, p.database_id, p.visibility, p.teamspace_id, 'bulk', 'z' || lpad(g::text, 6, '0'), p.created_by, now()
       FROM pages p, generate_series(1, $2::int) g WHERE p.id = $1 RETURNING id`,
    [first, n],
  );
  await su.query('COMMIT');
  if (target) {
    await su.query(
      `INSERT INTO database_row_values (page_id, property_id, workspace_id, value) SELECT unnest($1::text[]), $2, $3, to_jsonb(ARRAY[$4::text])`,
      [made.map((r) => r.id), x.rel.id, x.ws, target],
    );
  }
}

test('more rows than are worked out in one go: all of them count', async () => {
  const x = await fixture();
  const n = await formula(x, 'N', 'length(prop("Rel"))');
  await bulkRows(x, 1200, x.vis.id);
  const sort = q([{ propertyId: n.id, direction: 'asc' }]);
  assert.deepEqual(await find(x.r, x.dbA.id, n.id, 'eq', 0), ['first']);
  let seen = 0;
  for (let cursor = ''; ; ) {
    const page = await ok(x.r.token, 'GET', `/databases/${x.dbA.id}/rows?limit=200&sort=${sort}&filter=${q({ and: [{ propertyId: n.id, op: 'eq', value: 1 }] })}${cursor}`);
    seen += page.items.length;
    if (!page.nextCursor) break;
    cursor = `&cursor=${page.nextCursor}`;
  }
  assert.equal(seen, 1200);
});

test('above the row limit a filter or sort by such a formula is refused in words; everything else works', async () => {
  const x = await fixture();
  const n = await formula(x, 'N', 'length(prop("Rel"))');
  const title = (await ok(x.w.token, 'GET', `/databases/${x.dbA.id}`)).properties.find((p: Json) => p.type === 'title');
  await bulkRows(x, 50_000);
  const refusal = { error: 'cannot filter or sort by "N": it is a formula that reads a relation or a rollup, and this database has more than 50000 rows' };
  const get = (query: string) => call(x.r.token, 'GET', `/databases/${x.dbA.id}/rows?${query}`);
  for (const query of [`filter=${q({ or: [{ propertyId: n.id, op: 'eq', value: 0 }] })}`, `sort=${q([{ propertyId: n.id, direction: 'asc' }])}`]) {
    const res = await get(query);
    assert.deepEqual([res.status, res.body], [400, refusal]);
  }
  assert.equal((await get(`filter=${q({ and: [{ propertyId: title.id, op: 'eq', value: 'first' }] })}`)).body.items.length, 1);
  assert.equal((await get('limit=5')).body.items.length, 5);
  assert.equal((await call(x.r.token, 'POST', `/databases/${x.dbA.id}/footers`, { footers: { [n.id]: 'sum' } })).status, 200);
});

test('the periods, the counts and the search of a view use what the reader sees in a live formula, too', async () => {
  const x = await fixture();
  const day = await x.add(x.dbA.id, { name: 'Day', type: 'date' });
  const flag = await x.add(x.dbA.id, { name: 'Flag', type: 'checkbox' });
  const links = await formula(x, 'Links', 'length(prop("Rel"))');
  const march = { [day.id]: { start: '2026-03-10' } };
  const both = { [x.rel.id]: [x.hid.id, x.vis.id] };
  await x.row(x.dbA.id, 'note in March', { ...march, ...both });
  await x.row(x.dbA.id, 'memo in March', { ...march, ...both });
  await x.row(x.dbA.id, 'note in May', { [day.id]: { start: '2026-05-01' }, ...both });
  await x.row(x.dbA.id, 'note without a date', both);
  await x.row(x.dbA.id, 'nothing linked', march);
  const view = async (type: string, config: Json) =>
    (await ok(x.w.token, 'POST', `/databases/${x.dbA.id}/views`, { name: type, type, config: { v: 1, filter: { and: [{ propertyId: links.id, op: 'eq', value: 1 }] }, ...config } })).id as string;
  const calendar = await view('calendar', { calendar: { datePropertyId: day.id } });
  const board = await view('board', { groupBy: { propertyId: flag.id } });
  const get = (who: Actor, id: string, query: string) => ok(who.token, 'GET', `/views/${id}/rows?${query}`);
  const titles = (body: Json) => (body.items as Json[]).map((r) => r.title).sort();
  const wholeMarch = 'from=2026-03-01&to=2026-03-31';

  // R sees one link in the rows that have two, and W two.
  assert.deepEqual(titles(await get(x.r, calendar, wholeMarch)), ['memo in March', 'note in March']);
  assert.deepEqual(titles(await get(x.w, calendar, wholeMarch)), []);
  assert.deepEqual(titles(await get(x.r, calendar, `${wholeMarch}&q=note`)), ['note in March']);
  const [forReader, forWriter] = [await get(x.r, calendar, 'undated=1'), await get(x.w, calendar, 'undated=1')];
  assert.deepEqual([titles(forReader), forReader.total], [['note without a date'], 1]);
  assert.deepEqual([titles(forWriter), forWriter.total], [[], 0]);
  const counted = await get(x.r, board, 'q=note');
  assert.equal(titles(counted).length, 3);
  assert.equal((counted.groups as Json[]).reduce((sum, g) => sum + g.count, 0), 3);
});

test('a search that works out a rollup or a live formula for every row waits for its turn like a filter by one', async () => {
  const x = await fixture();
  const search = async (heavy: boolean) => {
    const properties = (await ok(x.w.token, 'GET', `/databases/${x.dbA.id}`)).properties;
    return withIdentity(x.w.userId, (tx) => findRowsContaining(tx, { id: x.dbA.id, workspaceId: x.ws }, properties, '7391', heavy));
  };
  const a = await x.row(x.dbA.id, 'a', { [x.rel.id]: [x.hid.id] });
  assert.deepEqual(await search(false), [], 'nothing to work out');
  const size = await x.add(x.dbB.id, { name: 'Size', type: 'number' });
  await ok(x.w.token, 'PATCH', `/rows/${x.hid.id}`, { values: { [size.id]: 7391 } });
  const sum = await x.add(x.dbA.id, { name: 'Sum', type: 'rollup', config: { relationPropertyId: x.rel.id, targetPropertyId: size.id, fn: 'sum' } });
  await assert.rejects(search(false), HeavyQueryError);
  assert.deepEqual(await search(true), [a.id]);
  await ok(x.w.token, 'DELETE', `/databases/${x.dbA.id}/properties/${sum.id}`);
  assert.deepEqual(await search(false), []);
  await formula(x, 'Links', 'length(prop("Rel")) + 7390');
  await assert.rejects(search(false), HeavyQueryError);
  assert.deepEqual(await search(true), [a.id]);
  const found = async (who: Actor) => (await rows(who, x.dbA.id, '&q=7391')).map((r) => r.title);
  assert.deepEqual([await found(x.w), await found(x.r)], [['a'], []], 'R sees no link, and 7390');
});
