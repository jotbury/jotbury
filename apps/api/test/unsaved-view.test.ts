// The filter and the sorts that one person has changed in a view without saving them for everyone: the server uses them for
// one answer, only for somebody who may change the view, and stores nothing. And `merge`: saving some settings of a view
// leaves the others as they are stored by now.

import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addMember, registerActor, shareWithGuest, type Actor } from './guests-helpers.ts';
import { app, call, fixture, mint, ok, startApp, stored, su, type Json } from './relation-fixture.ts';

startApp();

const has = (propertyId: string, op: string, value?: unknown) => ({ propertyId, op, ...(value === undefined ? {} : { value }) });
const configOf = async (viewId: string) => (await su.query('SELECT config FROM database_views WHERE id = $1', [viewId])).rows[0].config as Json;
const titles = (body: Json) => (body.items as Json[]).map((r) => r.title as string);

/** Five tasks: a (red, 1), b (blue, 2), c (red, 3), d (blue, 4) and e (red, 5), and a view that shows the red ones, 5 first. */
async function desk(type = 'table', more: (ids: { team: string; size: string; day: string; odd: string }) => Json = () => ({})) {
  const me = await registerActor(app, 'unsaved');
  const db = await ok(me.token, 'POST', `/workspaces/${me.workspaceId}/databases`, { name: 'Tasks' });
  const prop = async (name: string, kind: string) => (await ok(me.token, 'POST', `/databases/${db.id}/properties`, { name, type: kind })).id as string;
  const [team, size, day, odd] = [await prop('Team', 'text'), await prop('Size', 'number'), await prop('Day', 'date'), await prop('Odd', 'checkbox')];
  const ids: Record<string, string> = {};
  for (const [i, title] of ['a', 'b', 'c', 'd', 'e'].entries()) {
    const values = { [team]: i % 2 ? 'blue' : 'red', [size]: i + 1, [odd]: i % 2 === 0, ...(i < 4 ? { [day]: { start: '2026-03-05' } } : {}) };
    ids[title] = (await ok(me.token, 'POST', `/databases/${db.id}/rows`, { title, values })).id;
  }
  const config = { v: 1, filter: has(team, 'eq', 'red'), sorts: [{ propertyId: size, direction: 'desc' }], ...more({ team, size, day, odd }) };
  const view = (await ok(me.token, 'POST', `/databases/${db.id}/views`, { name: 'Red', type, config })).id as string;
  const read = (unsaved: Json, asked: Json = {}, who: Actor = me) => call(who.token, 'POST', `/views/${view}/rows`, { ...asked, unsaved });
  const rows = async (unsaved: Json, asked: Json = {}) => {
    const answer = await read(unsaved, asked);
    assert.equal(answer.status, 200, answer.text);
    return answer.body;
  };
  return { me, db, team, size, day, ids, view, config, read, rows };
}

test('rows are read with the unsaved filter and sorts, each part by itself, and nothing is stored', async () => {
  const x = await desk();
  const blue = has(x.team, 'eq', 'blue');
  const up = [{ propertyId: x.size, direction: 'asc' }];
  assert.deepEqual(titles(await x.rows({})), ['e', 'c', 'a'], 'nothing changed: as saved');
  assert.deepEqual(titles(await x.rows({ filter: blue })), ['d', 'b'], 'the saved sort goes on');
  assert.deepEqual(titles(await x.rows({ sorts: up })), ['a', 'c', 'e'], 'the saved filter goes on');
  assert.deepEqual(titles(await x.rows({ filter: null, sorts: [] })), ['a', 'b', 'c', 'd', 'e'], 'both taken away');

  const answer = await x.rows({ filter: blue, sorts: up });
  assert.deepEqual(titles(answer), ['b', 'd']);
  assert.deepEqual(answer.view.config, x.config, 'the view in the answer is the saved one');
  assert.deepEqual(await configOf(x.view), x.config);
  assert.deepEqual(titles(await ok(x.me.token, 'GET', `/views/${x.view}/rows`)), ['e', 'c', 'a'], 'GET is as it was');
});

test('further pages, the search and rows by id follow the unsaved filter and sorts', async () => {
  const x = await desk();
  const unsaved = { filter: null, sorts: [{ propertyId: x.size, direction: 'asc' }] };
  const first = await x.rows(unsaved, { limit: '2' });
  assert.deepEqual(titles(first), ['a', 'b']);
  const second = await x.rows(unsaved, { limit: 2, cursor: first.nextCursor });
  assert.deepEqual(titles(second), ['c', 'd']);
  assert.deepEqual(titles(await x.rows(unsaved, { limit: 2, cursor: second.nextCursor })), ['e']);
  assert.deepEqual(titles(await x.rows(unsaved, { q: 'blue' })), ['b', 'd']);
  assert.deepEqual(titles(await x.rows({ filter: has(x.team, 'eq', 'blue') }, { ids: `${x.ids.a},${x.ids.b}` })), ['b']);
});

test('the counts of the groups follow the unsaved filter', async () => {
  const x = await desk('table', ({ odd }) => ({ groupBy: { propertyId: odd } }));
  const counts = async (unsaved: Json) => ((await x.rows(unsaved)).groups as Json[]).map((g) => g.count as number).filter((n) => n > 0).sort();
  assert.deepEqual(await counts({}), [3]);
  assert.deepEqual(await counts({ filter: null }), [2, 3]);
});

test('the month of a calendar and its rows without a date follow the unsaved filter', async () => {
  const x = await desk('calendar', ({ day }) => ({ calendar: { datePropertyId: day } }));
  const march = { from: '2026-03-01', to: '2026-03-31' };
  assert.deepEqual(titles(await x.rows({ filter: has(x.team, 'eq', 'blue') }, march)).sort(), ['b', 'd']);
  assert.deepEqual(titles(await x.rows({ filter: null }, { undated: '1' })), ['e']);
  assert.deepEqual(titles(await x.rows({ filter: has(x.team, 'eq', 'blue') }, { undated: '1' })), []);
  assert.equal((await x.read({}, { from: '2026-03-01' })).status, 400);
});

test('calculations follow the unsaved filter', async () => {
  const x = await desk();
  const sum = async (more: Json) => (await ok(x.me.token, 'POST', `/databases/${x.db.id}/footers`, { ...more, footers: { [x.size]: 'sum' } })).values[x.size];
  assert.equal(await sum({ viewId: x.view }), 9);
  assert.equal(await sum({ viewId: x.view, unsaved: { filter: has(x.team, 'eq', 'blue') } }), 6);
  assert.equal(await sum({ viewId: x.view, unsaved: { filter: null } }), 15);
  const without = await call(x.me.token, 'POST', `/databases/${x.db.id}/footers`, { unsaved: { filter: null }, footers: { [x.size]: 'sum' } });
  assert.equal(without.status, 400, 'without a view there is no right to check');
});

test('a new row gets the values of the unsaved filter, and one key makes one row for one filter', async () => {
  const x = await desk();
  const add = (unsaved: Json | undefined, key: string) =>
    app.inject({
      method: 'POST', url: `/databases/${x.db.id}/rows`, headers: { authorization: `Bearer ${x.me.token}`, 'idempotency-key': key },
      payload: { title: '', viewId: x.view, ...(unsaved ? { unsaved } : {}) },
    });
  const team = async (unsaved: Json | undefined) => {
    const made = await add(unsaved, randomUUID());
    assert.equal(made.statusCode, 200, made.body);
    return stored(made.json().id, x.team);
  };
  assert.equal(await team(undefined), 'red');
  assert.equal(await team({ filter: has(x.team, 'eq', 'blue') }), 'blue');
  assert.equal(await team({ filter: null }), undefined);
  assert.equal(await team({ sorts: [] }), 'red', 'the filter is not changed');

  const key = randomUUID();
  const first = await add({ filter: null }, key);
  assert.equal((await add({ filter: null }, key)).json().id, first.json().id);
  assert.equal((await add({ filter: has(x.team, 'eq', 'blue') }, key)).statusCode, 409);
});

test('"Remove sort" gives the rows the order this person sees, and leaves the saved view alone', async () => {
  const x = await desk();
  const [up, down] = ['asc', 'desc'].map((direction) => [{ propertyId: x.size, direction }]);
  const remove = (payload: Json) => call(x.me.token, 'POST', `/views/${x.view}/remove-sort`, payload);
  const own = { filter: null, sorts: up };
  const other = await remove({ pageId: x.ids.a, beforeId: x.ids.e, sorts: down, unsaved: own });
  assert.equal(other.status, 409, 'the question was about another sort');

  const answer = await remove({ pageId: x.ids.a, beforeId: x.ids.e, sorts: up, unsaved: own });
  assert.equal(answer.status, 200, answer.text);
  assert.deepEqual([answer.body.id, answer.body.config], [x.view, x.config]);
  assert.deepEqual(await configOf(x.view), x.config);
  assert.deepEqual(titles(await x.rows({ filter: null, sorts: [] })), ['b', 'c', 'd', 'e', 'a']);

  // Only the filter is changed: the sort of the view is the one that was asked about.
  assert.equal((await remove({ pageId: x.ids.b, beforeId: x.ids.a, sorts: down, unsaved: { filter: null } })).status, 200);
  assert.deepEqual(titles(await x.rows({ filter: null, sorts: [] })), ['e', 'd', 'c', 'a', 'b']);
  assert.deepEqual(await configOf(x.view), x.config);
});

test('only somebody who may change the view has an unsaved filter: not a reader, a stranger or a token, nor anybody in a locked database', async () => {
  const x = await desk();
  const [reader, stranger] = [await registerActor(app, 'reader'), await registerActor(app, 'stranger')];
  await addMember(app, x.me, reader, 'viewer');
  assert.equal((await call(reader.token, 'GET', `/views/${x.view}/rows`)).status, 200, 'the reader reads the view as it is saved');
  const unsaved = { filter: has(x.team, 'eq', 'blue') };
  const statuses = async (who: { token: string }) => {
    const answers = [
      await call(who.token, 'POST', `/views/${x.view}/rows`, { unsaved }),
      await call(who.token, 'POST', `/views/${x.view}/rows`, { unsaved: {} }),
      await call(who.token, 'POST', `/databases/${x.db.id}/footers`, { viewId: x.view, unsaved, footers: { [x.size]: 'sum' } }),
      await call(who.token, 'POST', `/databases/${x.db.id}/rows`, { title: 'no', viewId: x.view, unsaved }),
      await call(who.token, 'POST', `/views/${x.view}/remove-sort`, { pageId: x.ids.a, beforeId: x.ids.e, sorts: x.config.sorts, unsaved }),
      await call(who.token, 'PATCH', `/views/${x.view}`, { merge: unsaved }),
    ];
    for (const a of answers) assert.ok(!/"(items|values)"/.test(a.text), a.text);
    return answers.map((a) => a.status);
  };
  assert.deepEqual(await statuses(reader), [403, 403, 403, 403, 403, 403]);
  assert.deepEqual(await statuses(stranger), [404, 404, 404, 404, 404, 404]);
  for (const status of await statuses({ token: await mint(x.me, x.me.workspaceId!, ['databases:read', 'databases:write']) })) assert.ok([401, 403, 404].includes(status), `${status}`);
  assert.deepEqual((await app.inject({ method: 'POST', url: `/views/${x.view}/rows`, payload: { unsaved } })).statusCode, 401);

  await ok(x.me.token, 'PATCH', `/pages/${x.db.pageId}`, { locked: true });
  assert.deepEqual(await statuses(x.me), [423, 423, 423, 423, 423, 423]);
  assert.equal((await call(x.me.token, 'GET', `/views/${x.view}/rows`)).status, 200);
  assert.equal((await call(x.me.token, 'POST', `/views/${randomUUID()}/rows`, { unsaved })).status, 404);
  assert.deepEqual(await configOf(x.view), x.config);
});

test('a guest of a page beside the database cannot ask with an unsaved filter', async (t) => {
  process.env.JOTBURY_GUESTS = '1';
  t.after(() => void delete process.env.JOTBURY_GUESTS);
  const x = await desk();
  const guest = await registerActor(app, 'guest');
  const page = await ok(x.me.token, 'POST', `/workspaces/${x.me.workspaceId}/pages`, { title: 'Shared' });
  const shared = await shareWithGuest(app, x.me, page.id, guest, 'editor');
  assert.equal(shared.statusCode, 200, shared.body);
  for (const [url, payload] of [
    [`/views/${x.view}/rows`, { unsaved: { filter: null } }],
    [`/databases/${x.db.id}/footers`, { viewId: x.view, unsaved: { filter: null }, footers: { [x.size]: 'sum' } }],
  ] as const) assert.equal((await call(guest.token, 'POST', url, payload)).status, 404, url);
});

test('an unsaved filter is held to the limits of a saved one', async () => {
  const x = await desk();
  const sort = { propertyId: x.size, direction: 'asc' };
  const refused: Json[] = [
    { unsaved: { filter: has(x.team, 'before', 'red') } },
    { unsaved: { filter: has(x.team, 'eq', { $today: true }) } },
    { unsaved: { filter: { and: Array.from({ length: 60 }, () => has(x.team, 'eq', 'red')) } } },
    { unsaved: { sorts: [sort, sort, sort, sort] } },
    { unsaved: { groupBy: { propertyId: x.team } } },
    { unsaved: {}, more: true },
    {},
    { unsaved: {}, limit: 100000 },
  ];
  for (const payload of refused) {
    const answer = await call(x.me.token, 'POST', `/views/${x.view}/rows`, payload);
    assert.equal(answer.status, 400, `${JSON.stringify(payload).slice(0, 80)}: ${answer.text}`);
  }
  // A column that somebody has deleted in the meantime is left out, as in a saved view.
  await ok(x.me.token, 'DELETE', `/databases/${x.db.id}/properties/${x.team}`);
  assert.deepEqual(titles(await x.rows({ filter: has(x.team, 'eq', 'blue') })), ['e', 'd', 'c', 'b', 'a']);
});

test('an unsaved filter on rows that this person cannot read shows what the saved one would, gives no id away, and loses none when it is saved', async () => {
  const x = await fixture();
  const row = (title: string, id: string) => x.row(x.dbA.id, title, { [x.rel.id]: [id] });
  await row('hidden', x.hid.id);
  await row('visible', x.vis.id);
  await x.row(x.dbA.id, 'none');
  const make = async () =>
    (await ok(x.w.token, 'POST', `/databases/${x.dbA.id}/views`, { name: 'V', type: 'table', config: { v: 1, filter: { and: [has(x.rel.id, 'has_none', [x.hid.id])] } } })).id as string;
  const view = await make();
  // The reader was shown an empty list, and adds a condition of their own.
  const titleId = (x.dbA.properties as Json[]).find((p) => p.type === 'title')!.id as string;
  const unsaved = { filter: { and: [has(x.rel.id, 'has_none', []), has(titleId, 'ne', 'none')] } };
  const before = await call(x.r.token, 'POST', `/views/${view}/rows`, { unsaved });
  assert.equal(before.status, 200, before.text);
  assert.ok(!before.text.includes(x.hid.id));
  const saved = await call(x.r.token, 'PATCH', `/views/${view}`, { merge: unsaved });
  assert.equal(saved.status, 200, saved.text);
  assert.ok(!saved.text.includes(x.hid.id));
  assert.deepEqual((await configOf(view)).filter.and[0].value, [x.hid.id], 'the hidden id is still stored');
  assert.deepEqual(titles(await ok(x.r.token, 'GET', `/views/${view}/rows`)), titles(before.body));
});

test('settings that are saved by themselves leave the others as they are stored, also what somebody else has saved meanwhile', async () => {
  const x = await desk();
  const save = (payload: Json) => call(x.me.token, 'PATCH', `/views/${x.view}`, payload);
  const widths = { [x.team]: 300 };
  assert.deepEqual((await save({ merge: { propertyWidths: widths } })).body.config, { ...x.config, propertyWidths: widths });
  const blue = has(x.team, 'eq', 'blue');
  assert.deepEqual((await save({ merge: { filter: blue } })).body.config, { ...x.config, propertyWidths: widths, filter: blue });
  assert.deepEqual((await save({ merge: { filter: null, sorts: [] } })).body.config, { v: 1, propertyWidths: widths, filter: null, sorts: [] });

  for (const payload of [
    { merge: { more: 1 } },
    { merge: { v: 1 } },
    { merge: { filter: has(x.team, 'before', 'red') } },
    { merge: { filter: has(randomUUID(), 'eq', 'red') } },
    { merge: {}, config: { v: 1 } },
  ]) assert.equal((await save(payload)).status, 400, JSON.stringify(payload));

  // An older open tab sends all settings, as before.
  assert.deepEqual((await save({ config: x.config })).body.config, x.config);

  // A column that is gone does not stand in the way of saving another setting.
  await ok(x.me.token, 'DELETE', `/databases/${x.db.id}/properties/${x.size}`);
  assert.equal((await save({ merge: { wrapCells: true } })).status, 200);
  assert.equal((await configOf(x.view)).wrapCells, true);
  await su.query(`UPDATE database_views SET config = 'null'::jsonb WHERE id = $1`, [x.view]);
  assert.deepEqual((await save({ merge: { wrapCells: true } })).body.config, { v: 1, wrapCells: true });
});
