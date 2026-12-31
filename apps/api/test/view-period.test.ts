// Real counts and whole periods (audit 2026-12-22). A board said "hot 25" where there are 225, and a calendar and a timeline
// were made from the first 100 rows. The counts of a view are those of all its rows, and a calendar or timeline can ask for
// every row of the period it shows and for the rows without a date.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { SUPER_CFG, addMember, registerActor, type App } from './guests-helpers.ts';
import { addRowsInBulk } from './helpers/big-database.ts';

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
  assert.ok(r.status === 200 || r.status === 201, `${method} ${url}: ${r.status} ${r.text}`);
  return r.body;
}
const titles = (body: Json) => (body.items as Json[]).map((i) => i.title);

async function desk(name: string) {
  const me = await registerActor(app, name);
  const ws = me.workspaceId!;
  const db = await ok(me.token, 'POST', `/workspaces/${ws}/databases`, { name });
  const prop = async (propName: string, type: string, config?: unknown) =>
    (await ok(me.token, 'POST', `/databases/${db.id}/properties`, { name: propName, type, ...(config ? { config } : {}) })).id as string;
  const view = async (type: string, config: Json) =>
    (await ok(me.token, 'POST', `/databases/${db.id}/views`, { name: type, type, config: { v: 1, ...config } })).id as string;
  const fill = (rows: Array<{ title: string; values?: Json }>) => addRowsInBulk(su, { id: db.id, workspaceId: ws, createdBy: me.userId }, rows);
  return { me, ws, db, prop, view, fill };
}

test('a calendar and a timeline get every row of a period, with the filter, the search and the paging of the view', async () => {
  const { me, prop, view, fill } = await desk('period');
  const day = await prop('Day', 'date');
  const due = await prop('Due', 'date');
  const keep = await prop('Keep', 'checkbox');
  await fill([
    ...Array.from({ length: 700 }, (_, i) => ({ title: `Old ${i}`, values: { [day]: { start: '2025-01-15' }, [keep]: true } })),
    { title: 'before', values: { [day]: { start: '2026-02-28' } } },
    { title: 'first day', values: { [day]: { start: '2026-03-01' }, [keep]: true } },
    { title: 'with a time', values: { [day]: { start: '2026-03-31T23:30:00.000Z' }, [keep]: true } },
    { title: 'after', values: { [day]: { start: '2026-04-01' } } },
    { title: 'long', values: { [day]: { start: '2025-12-01', end: '2026-06-01' } } },
    { title: 'ends on the first day', values: { [day]: { start: '2026-02-01', end: '2026-03-01T08:00:00.000Z' } } },
    { title: 'due in it', values: { [day]: { start: '2026-01-01' }, [due]: { start: '2026-03-10' } } },
    { title: 'due ends in it', values: { [day]: { start: '2026-01-01' }, [due]: { start: '2026-02-01', end: '2026-03-10' } } },
    { title: 'due before it starts', values: { [day]: { start: '2026-03-20' }, [due]: { start: '2026-01-01' } } },
    { title: 'due over its own end', values: { [day]: { start: '2026-02-01', end: '2026-03-15' }, [due]: { start: '2026-02-02' } } },
    { title: 'no date' },
    { title: 'only due', values: { [due]: { start: '2026-03-05' }, [keep]: true } },
  ]);
  const march = 'from=2026-03-01&to=2026-03-31';
  const calendar = await view('calendar', { calendar: { datePropertyId: day } });
  const rows = async (id: string, query: string) => ok(me.token, 'GET', `/views/${id}/rows?${query}`);

  const month = await rows(calendar, march);
  assert.deepEqual(titles(month), ['first day', 'with a time', 'due before it starts'], 'a calendar shows a row on its first day');
  assert.equal(month.total, null);
  const january: string[] = [];
  for (let cursor: string | null = ''; cursor !== null; ) {
    const page: Json = await rows(calendar, `from=2025-01-01&to=2025-01-31&limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    january.push(...titles(page));
    cursor = page.nextCursor;
  }
  assert.deepEqual(january, Array.from({ length: 700 }, (_, i) => `Old ${i}`));

  const filtered = await view('calendar', { calendar: { datePropertyId: day }, filter: { propertyId: keep, op: 'eq', value: true } });
  assert.deepEqual(titles(await rows(filtered, march)), ['first day', 'with a time']);
  assert.deepEqual(titles(await rows(filtered, `${march}&q=time`)), ['with a time']);

  const own = await view('timeline', { timeline: { startPropertyId: day, zoom: 'month' } });
  assert.deepEqual(titles(await rows(own, march)), ['first day', 'with a time', 'long', 'ends on the first day', 'due before it starts', 'due over its own end']);
  const withEnd = await view('timeline', { timeline: { startPropertyId: day, endPropertyId: due, zoom: 'month' } });
  assert.deepEqual(titles(await rows(withEnd, march)), ['first day', 'with a time', 'long', 'ends on the first day', 'due in it', 'due ends in it', 'due before it starts']);

  const undated = await rows(withEnd, 'undated=1&limit=1');
  assert.deepEqual([titles(undated), undated.total], [['no date'], 2], 'the total does not depend on the page');
  assert.deepEqual(titles(await rows(withEnd, `undated=1&limit=1&cursor=${encodeURIComponent(undated.nextCursor)}`)), ['only due']);
  const filteredTimeline = await view('timeline', { timeline: { startPropertyId: day, zoom: 'month' }, filter: { propertyId: keep, op: 'eq', value: true } });
  const some = await rows(filteredTimeline, 'undated=1');
  assert.deepEqual([titles(some), some.total], [['only due'], 1]);
  const none = await rows(filteredTimeline, 'undated=1&q=nothing');
  assert.deepEqual([titles(none), none.total], [[], 0]);
});

test('a period is asked for properly or refused, and a view without a usable date answers with nothing', async () => {
  const { me, db, prop, view, fill } = await desk('odd');
  const day = await prop('Day', 'date');
  await prop('Made', 'created_time');
  const next = await prop('Next', 'formula', { expression: 'dateAdd(prop("Made"), 1, "days")' });
  await fill([{ title: 'one', values: { [day]: { start: '2026-03-01' } } }]);
  const calendar = await view('calendar', { calendar: { datePropertyId: day } });
  const table = await view('table', {});
  const status = async (id: string, query: string) => (await call(me.token, 'GET', `/views/${id}/rows?${query}`)).status;
  for (const query of ['from=2026-03-01', 'to=2026-03-01', 'from=2026-3-1&to=2026-03-31', "from=2026-03-01'&to=2026-03-31", 'from=2026-03-01&to=2026-03-31&undated=1', 'undated=no', 'from=2026-03-01&from=2026-03-02&to=2026-03-31']) {
    assert.equal(await status(calendar, query), 400, query);
  }
  assert.equal(await status(table, 'from=2026-03-01&to=2026-03-31'), 400);
  assert.equal(await status(table, 'undated=1'), 400);

  // The day property goes: the view falls back to the formula. A row is not placed by a date that a formula works out (as in
  // the browser), so all rows are without a date. Without the formula there is nothing left to show.
  const timeline = await view('timeline', { timeline: { startPropertyId: day, zoom: 'month' } });
  const answers = async () => {
    const dated = await ok(me.token, 'GET', `/views/${timeline}/rows?from=2020-01-01&to=2030-12-31`);
    const undated = await ok(me.token, 'GET', `/views/${timeline}/rows?undated=1`);
    return [titles(dated), titles(undated), undated.total];
  };
  assert.deepEqual(await answers(), [['one'], [], 0]);
  await ok(me.token, 'DELETE', `/databases/${db.id}/properties/${day}`);
  assert.deepEqual(await answers(), [[], ['one'], 1]);
  await ok(me.token, 'DELETE', `/databases/${db.id}/properties/${next}`);
  assert.deepEqual(await answers(), [[], [], 0]);
});

test('a period and its total show a reader only the rows they can read', async () => {
  const { me: owner, ws, prop, view, db } = await desk('private');
  const reader = await registerActor(app, 'reader');
  await addMember(app, owner, reader, 'editor');
  const day = await prop('Day', 'date');
  const calendar = await view('timeline', { timeline: { startPropertyId: day, zoom: 'month' } });
  const add = async (title: string, values: Json = {}) => (await ok(owner.token, 'POST', `/databases/${db.id}/rows`, { title, values })).id as string;
  await add('open dated', { [day]: { start: '2026-03-01' } });
  await add('open undated');
  for (const id of [await add('secret dated', { [day]: { start: '2026-03-01' } }), await add('secret undated')]) {
    await su.query(`UPDATE pages SET visibility = 'private' WHERE id = $1`, [id]);
  }
  const seen = async (token: string) => {
    const dated = await ok(token, 'GET', `/views/${calendar}/rows?from=2026-03-01&to=2026-03-31`);
    const undated = await ok(token, 'GET', `/views/${calendar}/rows?undated=1`);
    return [titles(dated), titles(undated), undated.total];
  };
  assert.deepEqual(await seen(owner.token), [['open dated', 'secret dated'], ['open undated', 'secret undated'], 2]);
  assert.deepEqual(await seen(reader.token), [['open dated'], ['open undated'], 1]);
  const stranger = await registerActor(app, 'stranger');
  assert.equal((await call(stranger.token, 'GET', `/views/${calendar}/rows?from=2026-03-01&to=2026-03-31`)).status, 404);
  assert.ok(ws);
});

test('a board whose group property was deleted is counted by the property it falls back to', async () => {
  const { me, db, prop, view, fill } = await desk('fallback');
  const hot = randomUUID();
  const first = await prop('First', 'select', { options: [{ id: randomUUID(), name: 'X', color: 'red' }] });
  const second = await prop('Second', 'select', { options: [{ id: hot, name: 'Hot', color: 'red' }] });
  await fill(Array.from({ length: 30 }, (_, i) => ({ title: `r${i}`, values: i < 20 ? { [second]: hot } : {} })));
  const board = await view('board', { groupBy: { propertyId: first } });
  const table = await view('table', { groupBy: { propertyId: first } });
  await ok(me.token, 'DELETE', `/databases/${db.id}/properties/${first}`);
  const groups = async (id: string) => ((await ok(me.token, 'GET', `/views/${id}/rows?limit=5`)).groups as Json[] | null)?.map((g) => [g.label, g.count]);
  assert.deepEqual(await groups(board), [['Hot', 20], ['Uncategorized', 10]]);
  assert.equal(await groups(table), undefined, 'a table is then not grouped');
  await ok(me.token, 'DELETE', `/databases/${db.id}/properties/${second}`);
  assert.equal(await groups(board), undefined);
});

test('groups by checkbox and by person count every row of the filter and the search, loaded or not', async () => {
  const { me, prop, view, fill } = await desk('grouped');
  const done = await prop('Done', 'checkbox');
  const who = await prop('Who', 'person');
  const plan = await prop('Plan', 'text');
  await fill([
    ...Array.from({ length: 150 }, (_, i) => ({ title: `Mine ${i}`, values: { [done]: true, [who]: [me.userId], [plan]: 'in' } })),
    ...Array.from({ length: 130 }, (_, i) => ({ title: `Open ${i}`, values: { [plan]: 'in' } })),
    ...Array.from({ length: 20 }, (_, i) => ({ title: `Mine out ${i}`, values: { [done]: true, [who]: [me.userId], [plan]: 'out' } })),
  ]);
  const filter = { and: [{ propertyId: plan, op: 'eq', value: 'in' }] };
  const counts = async (groupBy: string, query = '') => {
    const id = await view('board', { groupBy: { propertyId: groupBy }, filter });
    const body = await ok(me.token, 'GET', `/views/${id}/rows?limit=100${query}`);
    return Object.fromEntries((body.groups as Json[]).filter((g) => g.count > 0).map((g) => [g.key, g.count]));
  };
  assert.deepEqual(await counts(done), { true: 150, false: 130 });
  assert.deepEqual(await counts(who), { [me.userId]: 150, null: 130 });
  assert.deepEqual(await counts(done, '&q=Mine%2014'), { true: 11 }, 'Mine 14 and Mine 140 to 149');
  assert.deepEqual(await counts(who, '&q=Open%2012'), { null: 11 });
});
