// A table that is newer than the statistics of the database (2026-12-23). Postgres then expects about one cell in each of
// its columns, and read the whole column again for every row, with the rights to every cell: a filtered board of 300 rows
// was stopped after 5 s. Here Postgres is told to expect that of every column, whatever else is in the test database.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { SUPER_CFG, registerActor, type App } from './guests-helpers.ts';
import { addRowsInBulk } from './helpers/big-database.ts';

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const ROWS = 900;
let app: App;
let su: pg.Client;

before(async () => {
  app = buildApp();
  await app.ready();
  su = new pg.Client(SUPER_CFG);
  await su.connect();
  await su.query('ALTER TABLE database_row_values ALTER COLUMN property_id SET (n_distinct = -1)');
  await su.query('ANALYZE database_row_values');
});
after(async () => {
  await su.query('ALTER TABLE database_row_values ALTER COLUMN property_id RESET (n_distinct)');
  await su.query('ANALYZE database_row_values');
  await su.end();
  await app.close();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

test('a table that is newer than the statistics is filtered, sorted, grouped and summed in time, with the right rows', async () => {
  const me = await registerActor(app, 'newtable');
  const call = async (method: 'GET' | 'POST', url: string, payload?: Json): Promise<Json> => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${me.token}` }, ...(payload && { payload }) });
    assert.ok(res.statusCode < 300, `${method} ${url}: ${res.statusCode} ${res.body}`);
    return JSON.parse(res.body) as Json;
  };
  const db = await call('POST', `/workspaces/${me.workspaceId}/databases`, { name: 'New' });
  const prop = async (name: string, type: string, config?: Json) =>
    (await call('POST', `/databases/${db.id}/properties`, { name, type, ...(config && { config }) })).id as string;
  const [hot, cold] = [randomUUID(), randomUUID()];
  const done = await prop('Done', 'checkbox');
  const who = await prop('Who', 'person');
  const kind = await prop('Kind', 'select', { options: [{ id: hot, name: 'Hot', color: 'red' }, { id: cold, name: 'Cold', color: 'blue' }] });
  const plan = await prop('Plan', 'text');
  const size = await prop('Size', 'number');
  // Row i: done and mine when even; hot, cold, neither in turn; planned "out" for every tenth, and without a plan for the row after it.
  const row = (i: number) => ({
    title: `Row ${i}`,
    values: {
      ...(i % 2 === 0 && { [done]: true, [who]: [me.userId] }),
      ...(i % 3 < 2 && { [kind]: i % 3 === 0 ? hot : cold }),
      ...(i % 10 !== 1 && { [plan]: i % 10 === 0 ? 'out' : 'in' }),
      [size]: i,
    },
  });
  const all = Array.from({ length: ROWS }, (_, i) => i);
  await addRowsInBulk(su, { id: db.id, workspaceId: me.workspaceId!, createdBy: me.userId }, all.map(row));

  const planned = { propertyId: plan, op: 'eq', value: 'in' };
  const notOut = { propertyId: plan, op: 'ne', value: 'out' };
  const large = { propertyId: size, op: 'gte', value: 500 };
  const inPlan = (i: number) => i % 10 > 1;
  const open = async (type: string, config: Json) => {
    const { id } = await call('POST', `/databases/${db.id}/views`, { name: type, type, config: { v: 1, ...config } });
    return { id: id as string, ...(await call('GET', `/views/${id}/rows?limit=5`)) } as Json;
  };
  const counts = (body: Json) => (body.groups as Json[]).map((g) => [g.key, g.count]);
  const titles = (body: Json) => (body.items as Json[]).map((r) => r.title);
  const firstOf = (rows: number[]) => rows.slice(0, 5).map((i) => `Row ${i}`);
  const count = (is: (i: number) => boolean) => all.filter(is).length;

  const byDone = await open('board', { groupBy: { propertyId: done }, filter: planned });
  assert.deepEqual(counts(byDone), [['true', count((i) => inPlan(i) && i % 2 === 0)], ['false', count((i) => inPlan(i) && i % 2 === 1)]]);
  assert.deepEqual(titles(byDone), firstOf(all.filter(inPlan)));

  const isNotOut = (i: number) => i % 10 !== 0 && i >= 500;
  const byWho = await open('board', { groupBy: { propertyId: who }, filter: { and: [notOut, large] } });
  assert.deepEqual(counts(byWho), [[me.userId, count((i) => isNotOut(i) && i % 2 === 0)], [null, count((i) => isNotOut(i) && i % 2 === 1)]]);
  assert.deepEqual(titles(byWho), firstOf(all.filter(isNotOut)));

  const byKind = await open('board', { groupBy: { propertyId: kind }, filter: { or: [planned, large] } });
  const either = (i: number) => inPlan(i) || i >= 500;
  assert.deepEqual(counts(byKind), [[hot, count((i) => either(i) && i % 3 === 0)], [cold, count((i) => either(i) && i % 3 === 1)], [null, count((i) => either(i) && i % 3 === 2)]]);

  const sorted = await open('table', { filter: planned, sorts: [{ propertyId: done, direction: 'desc' }, { propertyId: size, direction: 'desc' }] });
  assert.deepEqual(titles(sorted), firstOf(all.filter((i) => inPlan(i) && i % 2 === 0).reverse()));

  const small = await open('table', { filter: { and: [planned, { propertyId: size, op: 'lt', value: 100 }] } });
  const footers = await call('POST', `/databases/${db.id}/footers`, { viewId: small.id, footers: { [size]: 'sum' } });
  assert.deepEqual([footers.rowCount, footers.values[size]], [80, all.filter((i) => inPlan(i) && i < 100).reduce((a, b) => a + b, 0)]);
});
