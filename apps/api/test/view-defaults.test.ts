// A new row in a filtered view (audit 2026-12-22): it was made without the values the filter asks for, so it was gone from
// the view after a reload. The server fills in what the filter of the view demands and only what the person may set; a value
// that cannot be set any more is left out, and the row is made all the same.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { registerActor, type Actor } from './guests-helpers.ts';
import { app, call, fixture, mint, ok, startApp, stored, su, type Json } from './relation-fixture.ts';

startApp();

async function desk() {
  const me = await registerActor(app, 'filtered');
  const db = await ok(me.token, 'POST', `/workspaces/${me.workspaceId}/databases`, { name: 'Tasks' });
  const prop = async (name: string, type: string, config?: unknown) =>
    (await ok(me.token, 'POST', `/databases/${db.id}/properties`, { name, type, ...(config ? { config } : {}) })).id as string;
  const title = (await ok(me.token, 'GET', `/databases/${db.id}`)).properties.find((p: Json) => p.type === 'title').id as string;
  return { me, db, prop, title };
}
const viewOf = async (who: Actor, databaseId: string, filter?: unknown) =>
  (await ok(who.token, 'POST', `/databases/${databaseId}/views`, { name: 'V', type: 'table', config: { v: 1, ...(filter ? { filter } : {}) } })).id as string;
const add = (who: Actor, databaseId: string, viewId: string, payload: Json = {}) => ok(who.token, 'POST', `/databases/${databaseId}/rows`, { title: '', ...payload, viewId });
const shown = async (who: Actor, viewId: string) => ((await ok(who.token, 'GET', `/views/${viewId}/rows`)).items as Json[]).map((i) => i.id);
const has = (propertyId: string, op: string, value?: unknown) => ({ propertyId, op, value });

test('a new row gets the values the filter of the view demands and stays in the view', async () => {
  const { me, db, prop, title } = await desk();
  const [a, b, open] = [randomUUID(), randomUUID(), randomUUID()];
  const done = await prop('Done', 'checkbox');
  const kind = await prop('Kind', 'select', { options: [{ id: a, name: 'A', color: 'gray' }, { id: b, name: 'B', color: 'gray' }] });
  const stage = await prop('Stage', 'status', { options: [{ id: open, name: 'Open', color: 'gray', group: 'not_started' }] });
  const who = await prop('Who', 'person');
  const note = await prop('Note', 'text');
  const size = await prop('Size', 'number');
  const day = await prop('Day', 'date');
  const target = await ok(me.token, 'POST', `/workspaces/${me.workspaceId}/databases`, { name: 'Projects' });
  const project = await ok(me.token, 'POST', `/databases/${target.id}/rows`, { title: 'Move' });
  const link = await prop('Project', 'relation', { targetDatabaseId: target.id, limit: 'many' });
  const view = await viewOf(me, db.id, {
    and: [
      has(done, 'eq', true), has(kind, 'eq', a), has(who, 'has_any', [{ $me: true }]), has(note, 'eq', 'in'), has(title, 'eq', 'Weekly plan'),
      { and: [has(stage, 'in', [open]), has(link, 'has_any', [project.id]), has(size, 'eq', 3), has(day, 'eq', { $today: true })] },
    ],
  });
  const made = await add(me, db.id, view);
  const today = new Date().toISOString().slice(0, 10);
  assert.equal(made.title, 'Weekly plan');
  const { [title]: _title, ...values } = made.values as Json;
  assert.deepEqual(values, { [done]: true, [kind]: a, [stage]: open, [who]: [me.userId], [note]: 'in', [size]: 3, [day]: { start: today }, [link]: [project.id] });
  assert.deepEqual(await shown(me, view), [made.id]);

  // What the person sends wins, and a title they typed is not replaced.
  const own = await add(me, db.id, view, { title: 'Mine', values: { [kind]: b, [note]: null } });
  assert.deepEqual([own.title, own.values[kind], own.values[note], own.values[done]], ['Mine', b, null, true]);
  assert.deepEqual(await shown(me, view), [made.id]);
});

test('nothing is filled in for a choice, without a filter, or for a view of another database', async () => {
  const { me, db, prop } = await desk();
  const note = await prop('Note', 'text');
  const other = await desk();
  const bare = async (viewId: string) => {
    const row = await add(me, db.id, viewId);
    assert.equal(await stored(row.id, note), undefined, viewId);
  };
  await bare(await viewOf(me, db.id));
  await bare(await viewOf(me, db.id, { or: [has(note, 'eq', 'in')] }));
  // Not even when the other database's view names this one's property (only possible by hand in the database).
  const mine = await ok(me.token, 'POST', `/workspaces/${me.workspaceId}/databases`, { name: 'Second' });
  const foreign = await viewOf(me, mine.id);
  await su.query('UPDATE database_views SET config = $2 WHERE id = $1', [foreign, { v: 1, filter: has(note, 'eq', 'in') }]);
  await bare(foreign);
  await bare(await viewOf(other.me, other.db.id, has(await other.prop('Note', 'text'), 'eq', 'in')));
  await bare(randomUUID());
  const view = await viewOf(me, db.id, has(note, 'eq', 'in'));
  assert.equal((await ok(me.token, 'POST', `/databases/${db.id}/rows`, { title: 'no view' })).values[note], null);
  await su.query(`UPDATE database_views SET config = '{"v": 1, "filter": "broken"}' WHERE id = $1`, [view]);
  await bare(view);
  assert.equal((await call(me.token, 'POST', `/databases/${db.id}/rows`, { viewId: 7 })).status, 400);
});

test('a value that does not fit any more is left out, one the person sent is still refused', async () => {
  const { me, db, prop } = await desk();
  const [a, gone] = [randomUUID(), randomUUID()];
  const kind = await prop('Kind', 'select', { options: [{ id: a, name: 'A', color: 'gray' }] });
  const site = await prop('Site', 'url');
  const who = await prop('Who', 'person');
  const note = await prop('Note', 'text');
  const view = await viewOf(me, db.id, { and: [has(kind, 'eq', gone), has(site, 'eq', 'javascript:alert(1)'), has(who, 'has_any', [randomUUID()]), has(note, 'eq', 'in')] });
  const made = await add(me, db.id, view);
  assert.equal(made.values[note], 'in');
  for (const id of [kind, site, who]) assert.equal(await stored(made.id, id), undefined);
  const sent = await call(me.token, 'POST', `/databases/${db.id}/rows`, { values: { [kind]: gone }, viewId: view });
  assert.equal(sent.status, 400);
});

test('a filter on a linked row links only what the person may link, and never tells about a hidden row', async () => {
  const x = await fixture();
  await x.grant(x.vis2.id, 'viewer');
  const linkedTo = async (propertyId: string, rowId: string) => {
    const view = await viewOf(x.w, x.dbA.id, has(propertyId, 'has_any', [rowId]));
    const made = await add(x.r, x.dbA.id, view);
    return { id: made.id as string, cell: made.values[propertyId] as string[], text: JSON.stringify({ ...made, id: '', position: '', createdAt: '', updatedAt: '' }) };
  };
  const two = await linkedTo(x.two.id, x.vis.id);
  assert.deepEqual(two.cell, [x.vis.id]);
  assert.deepEqual(await stored(x.vis.id, x.back.id), [two.id], 'a two-way link is made on both sides');
  assert.deepEqual((await linkedTo(x.rel.id, x.vis2.id)).cell, [x.vis2.id], 'a one-way link does not change the other row');
  assert.deepEqual((await linkedTo(x.two.id, x.vis2.id)).cell, [], 'a two-way link would change a row that is read-only here');
  assert.equal(await stored(x.vis2.id, x.back.id), undefined);
  for (const propertyId of [x.rel.id, x.two.id]) {
    const hidden = await linkedTo(propertyId, x.hid.id);
    const madeUp = await linkedTo(propertyId, randomUUID());
    assert.deepEqual(hidden.cell, []);
    assert.equal(hidden.text, madeUp.text, 'a hidden row and one that never was give the same answer');
    assert.equal(await stored(hidden.id, propertyId), undefined);
  }
  // The row was shared with them, its database is not any more: the other side of the link is out of their reach.
  await ok(x.w.token, 'DELETE', `/pages/${x.dbB.pageId}/access/grants/${x.r.userId}`);
  assert.equal((await call(x.r.token, 'GET', `/rows/${x.vis.id}`)).status, 200);
  assert.deepEqual((await linkedTo(x.two.id, x.vis.id)).cell, []);
  assert.deepEqual(await stored(x.vis.id, x.back.id), [two.id]);
});

test('a new row does not take a linked row away from the one that has it', async () => {
  const x = await fixture({ backLimit: 'one' });
  const first = await x.row(x.dbA.id, 'first', { [x.two.id]: [x.vis.id] });
  const view = await viewOf(x.w, x.dbA.id, has(x.two.id, 'has_any', [x.vis.id]));
  const made = await add(x.w, x.dbA.id, view);
  assert.deepEqual(made.values[x.two.id], []);
  assert.deepEqual(await stored(first.id, x.two.id), [x.vis.id]);
  assert.deepEqual(await stored(x.vis.id, x.back.id), [first.id]);
});

test('a repeated request makes one row, and the same key for another view is refused', async () => {
  const { me, db, prop } = await desk();
  const note = await prop('Note', 'text');
  const [one, two] = [await viewOf(me, db.id, has(note, 'eq', 'one')), await viewOf(me, db.id, has(note, 'eq', 'two'))];
  const key = randomUUID();
  const send = (viewId: string) =>
    app.inject({ method: 'POST', url: `/databases/${db.id}/rows`, headers: { authorization: `Bearer ${me.token}`, 'idempotency-key': key }, payload: { title: '', viewId } });
  const [first, again, other] = [await send(one), await send(one), await send(two)];
  assert.equal(first.json().id, again.json().id);
  assert.equal(first.json().values[note], 'one');
  assert.ok(other.statusCode === 409 || other.statusCode === 422, `${other.statusCode} ${other.body}`);
});

test('only who may add a row to the database gets one, and API tokens have no views to fill in from', async () => {
  const { me, db, prop } = await desk();
  const note = await prop('Note', 'text');
  const view = await viewOf(me, db.id, has(note, 'eq', 'in'));
  const stranger = await registerActor(app, 'stranger');
  assert.equal((await call(stranger.token, 'POST', `/databases/${db.id}/rows`, { viewId: view })).status, 404);
  const token = await mint(me, me.workspaceId!, ['databases:read', 'databases:write']);
  assert.equal((await call(token, 'POST', `/databases/${db.id}/rows`, { viewId: view })).status, 403);
  assert.equal((await call(token, 'POST', `/v1/databases/${db.id}/rows`, { title: 'x', viewId: view })).status, 400);
});
