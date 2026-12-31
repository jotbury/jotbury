// "Remove the sort?", yes: the order a sorted view shows becomes the order of its rows, with the row where it was dropped,
// and the view is not sorted any more. All of it or nothing.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import pg from 'pg';
import { positionsFor } from '@jotbury/shared';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { SUPER_CFG, addMember, registerActor, type Actor, type App } from './guests-helpers.ts';
import { ListModel, call, databaseFixture, listAll, ok, seedRows, storedOrder, type Json } from './row-order-helpers.ts';

let app: App;
let su: pg.Client;
before(async () => {
  app = buildApp();
  await app.ready();
  su = new pg.Client(SUPER_CFG);
  await su.connect();
});
after(async () => {
  await app.close();
  await su.end();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

/** `n` rows, "row 1" and so on. Every fifth has no number, the others one that puts them in another order; a view sorted by it. */
async function sortedView(n: number, more: (numberId: string) => Json = () => ({})) {
  const f = await databaseFixture(app, su, positionsFor(n));
  const token = f.actor.token;
  const number: string = (await ok(app, token, 'POST', `/databases/${f.databaseId}/properties`, { name: 'Number', type: 'number' })).id;
  await su.query(
    `INSERT INTO database_row_values (page_id, property_id, workspace_id, value, updated_at)
     SELECT s.id, $2, $3, to_jsonb((s.n * 7) % 11), now() FROM unnest($1::text[]) WITH ORDINALITY AS s(id, n) WHERE s.n % 5 <> 0`,
    [f.ids, number, f.actor.workspaceId],
  );
  const sorts = [{ propertyId: number, direction: 'desc' }];
  const view = await ok(app, token, 'POST', `/databases/${f.databaseId}/views`, {
    name: 'Sorted', type: 'table', config: { v: 1, sorts, wrapCells: true, ...more(number) },
  });
  const shown = async (who: Actor = f.actor) => (await listAll(app, who.token, `/views/${view.id}/rows`)).map((r) => r.id as string);
  const stored = async () => (await su.query('SELECT config FROM database_views WHERE id = $1', [view.id])).rows[0].config as Json;
  const remove = (payload: Json, who: Actor = f.actor) => call(app, who.token, 'POST', `/views/${view.id}/remove-sort`, { sorts, ...payload });
  return { ...f, number, sorts, view: view as Json, shown, stored, remove };
}
type Sorted = Awaited<ReturnType<typeof sortedView>>;
/** Runs `step`, and makes sure that neither the order of the rows nor the view has changed. */
async function changesNothing(x: Sorted, step: () => Promise<unknown>): Promise<void> {
  const before = [await storedOrder(su, x.databaseId), await x.stored()];
  await step();
  assert.deepEqual([await storedOrder(su, x.databaseId), await x.stored()], before);
}

for (const side of ['after', 'before'] as const) {
  test(`all rows keep the order the view showed, and the row is where it was dropped: ${side} another one`, async () => {
    const x = await sortedView(230);
    const other = await ok(app, x.actor.token, 'POST', `/databases/${x.databaseId}/views`, { name: 'Other', type: 'table', config: { v: 1, sorts: x.sorts } });
    const model = new ListModel(await x.shown());
    assert.notDeepEqual(model.ids, x.ids, 'the sort shows another order than the one the rows have');
    const [moved, anchor] = [model.ids[3], model.ids[180]];
    const answer = await x.remove({ pageId: moved, [side === 'after' ? 'beforeId' : 'afterId']: anchor });
    assert.equal(answer.status, 200, answer.text);
    model.move(moved, side, anchor);
    assert.deepEqual(await x.shown(), model.ids);
    assert.deepEqual(await storedOrder(su, x.databaseId), model.ids);
    assert.deepEqual(await x.stored(), { v: 1, wrapCells: true }, 'only the sort is gone');
    assert.deepEqual([answer.body.id, answer.body.name, answer.body.config], [x.view.id, 'Sorted', { v: 1, wrapCells: true }]);
    const views = (await ok(app, x.actor.token, 'GET', `/databases/${x.databaseId}/views`)) as Json[];
    assert.deepEqual(views.find((v) => v.id === other.id)!.config.sorts, x.sorts, 'another view keeps its sort');
    const audit = (await ok(app, x.actor.token, 'GET', `/workspaces/${x.actor.workspaceId}/audit`)).items as Json[];
    assert.ok(audit.some((entry) => entry.action === 'view.update' && entry.targetId === x.view.id));
  });
}

test('no row counts as edited by it: "Last edited time" and "Last edited by" stay, and so does a view sorted by them', async () => {
  const x = await sortedView(900);
  const { token, userId } = x.actor;
  const property = async (type: string) => (await ok(app, token, 'POST', `/databases/${x.databaseId}/properties`, { name: type, type })).id as string;
  const [time, by] = [await property('last_edited_time'), await property('last_edited_by')];
  const other = await registerActor(app, 'writer');
  await addMember(app, x.actor, other, 'editor');
  // Every row was edited at a time of its own, by the other person.
  await su.query(
    `UPDATE pages p SET updated_at = timestamp '2026-01-01' + s.n * interval '1 minute', updated_by = $2
       FROM unnest($1::text[]) WITH ORDINALITY AS s(id, n) WHERE p.id = s.id`,
    [x.ids, other.userId],
  );
  const byTime = await ok(app, token, 'POST', `/databases/${x.databaseId}/views`, {
    name: 'Latest', type: 'table', config: { v: 1, sorts: [{ propertyId: time, direction: 'desc' }] },
  });
  const latest = async () => (await listAll(app, token, `/views/${byTime.id}/rows`)).map((r) => [r.id, r.values[time], r.values[by]]);
  const marks = async (table: string, id: string) => (await su.query(`SELECT id, updated_at, updated_by, row_version FROM pages WHERE ${table} = $1 ORDER BY id`, [id])).rows as Json[];
  const [latestBefore, rowsBefore, [hostBefore]] = [await latest(), await marks('database_id', x.databaseId), await marks('id', x.hostPageId)];
  assert.ok(latestBefore.every((r) => JSON.stringify(r[2]).includes(other.userId)));

  const [moved, anchor] = [(await x.shown())[3], (await x.shown())[700]];
  const orderBefore = await storedOrder(su, x.databaseId);
  const started = performance.now();
  assert.equal((await x.remove({ pageId: moved, beforeId: anchor })).status, 200);
  console.log(`remove the sort of 900 rows: ${Math.round(performance.now() - started)} ms`);
  const orderAfter = await storedOrder(su, x.databaseId);
  assert.ok(orderAfter.filter((id, i) => id !== orderBefore[i]).length > 800, 'nearly every row has another place');
  assert.deepEqual(await marks('database_id', x.databaseId), rowsBefore);
  assert.deepEqual(await latest(), latestBefore);
  // The database itself has another view now: its page is edited, by whoever removed the sort.
  const [host] = await marks('id', x.hostPageId);
  assert.ok(host.updated_at > hostBefore.updated_at && host.updated_by === userId && host.row_version > hostBefore.row_version);

  // Whoever writes in a row after it is noted as before.
  await ok(app, token, 'PATCH', `/rows/${moved}`, { title: 'edited' });
  assert.equal((await latest())[0][0], moved);
});

test('rows that all have one position, as older data has, get the order the view showed too, and none counts as edited', async () => {
  const x = await sortedView(12);
  await su.query(`UPDATE pages SET position = 'a0' WHERE id = ANY($1)`, [x.ids]);
  const rows = async () => (await su.query('SELECT id, position, updated_at, updated_by FROM pages WHERE id = ANY($1) ORDER BY id', [x.ids])).rows as Json[];
  const before = await rows();
  const model = new ListModel(await x.shown());
  const [moved, anchor] = [model.ids[2], model.ids[9]];
  const answer = await x.remove({ pageId: moved, beforeId: anchor });
  assert.equal(answer.status, 200, answer.text);
  model.move(moved, 'after', anchor);
  assert.deepEqual(await x.shown(), model.ids);
  assert.deepEqual(await storedOrder(su, x.databaseId), model.ids);
  const now = await rows();
  assert.equal(new Set(now.map((row) => row.position)).size, 12, 'each has a place of its own now');
  const edited = (all: Json[]) => all.map((row) => [row.id, row.updated_at, row.updated_by]);
  assert.deepEqual(edited(now), edited(before));
});

test('rows the filter leaves out, and rows of somebody else that the person cannot see, keep their places', async () => {
  const x = await sortedView(40, (number) => ({ filter: { propertyId: number, op: 'gt', value: 4 } }));
  const member = await registerActor(app, 'sorter');
  await addMember(app, x.actor, member, 'editor');
  const [hidden] = await seedRows(su, x.databaseId, [positionsFor(40)[20]], { visibility: 'private' });
  const order = new ListModel(await storedOrder(su, x.databaseId));
  const seen = new ListModel(await x.shown(member));
  assert.ok(!seen.ids.includes(hidden) && seen.ids.length > 5 && seen.ids.length < 40);
  const [moved, anchor] = [seen.ids.at(-1)!, seen.ids[0]];
  const answer = await x.remove({ pageId: moved, afterId: anchor }, member);
  assert.equal(answer.status, 200, answer.text);
  assert.ok(!answer.text.includes(hidden));
  seen.move(moved, 'before', anchor);
  order.arrange(seen.ids);
  assert.deepEqual(await x.shown(member), seen.ids);
  assert.deepEqual(await storedOrder(su, x.databaseId), order.ids);
});

test('nothing is changed when the sort is another one by now, or one of the two rows is not in the view any more', async () => {
  const x = await sortedView(12, (number) => ({ filter: { propertyId: number, op: 'is_not_empty' } }));
  const [first, second, third] = await x.shown();
  const left = x.ids[4]; // no number: the filter leaves it out
  const refused = async (payload: Json, message: RegExp) =>
    changesNothing(x, async () => {
      const answer = await x.remove(payload);
      assert.equal(answer.status, 409, answer.text);
      assert.match(answer.body.error, message);
    });
  await refused({ pageId: left, beforeId: first }, /not in the view/);
  await refused({ pageId: first, beforeId: left }, /not in the view/);
  await refused({ pageId: first, afterId: first }, /not in the view/);
  await refused({ pageId: first, beforeId: randomUUID() }, /not in the view/);
  await refused({ pageId: first, beforeId: second, sorts: [{ ...x.sorts[0], direction: 'asc' }] }, /changed the sort/);
  await ok(app, x.actor.token, 'DELETE', `/rows/${third}`);
  await refused({ pageId: first, beforeId: third }, /not in the view/);
  // Two people say yes one after the other: the second one's answer is about a sort that is gone.
  assert.equal((await x.remove({ pageId: first, beforeId: second })).status, 200);
  await refused({ pageId: first, afterId: second }, /changed the sort/);
  // Settings that no version of Jotbury has written: broken ones, and none at all.
  await su.query(`UPDATE database_views SET config = '{"v": 1, "filter": "broken"}' WHERE id = $1`, [x.view.id]);
  await changesNothing(x, async () => assert.equal((await x.remove({ pageId: first, afterId: second })).status, 400));
  assert.equal((await call(app, x.actor.token, 'GET', `/views/${x.view.id}/rows`)).status, 400);
  await su.query(`UPDATE database_views SET config = 'null' WHERE id = $1`, [x.view.id]);
  assert.equal((await x.shown()).length, 11, 'every row but the one that is deleted');
  await refused({ pageId: first, afterId: second }, /changed the sort/);
});

test('what somebody else does with the view while the rows are being locked is not undone', async () => {
  const x = await sortedView(12);
  const [first, second] = await x.shown();
  const holder = new pg.Client(SUPER_CFG);
  await holder.connect();
  /** The step waits for a lock on one row, `meanwhile` is stored, and the step goes on. */
  const during = async (meanwhile: string) => {
    await holder.query('BEGIN');
    await holder.query('SELECT 1 FROM pages WHERE id = $1 FOR NO KEY UPDATE', [first]);
    const pid = (await holder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const answer = x.remove({ pageId: first, beforeId: second });
    while ((await su.query('SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid])).rows.length === 0) await setTimeout(10);
    await su.query(meanwhile, [x.view.id]);
    await holder.query('COMMIT');
    return (await answer).status;
  };
  try {
    const order = await storedOrder(su, x.databaseId);
    assert.equal(await during(`UPDATE database_views SET config = jsonb_set(config, '{sorts,0,direction}', '"asc"') WHERE id = $1`), 409);
    assert.equal((await x.stored()).sorts[0].direction, 'asc');
    assert.equal(await during('DELETE FROM database_views WHERE id = $1'), 404);
    assert.deepEqual(await storedOrder(su, x.databaseId), order);
  } finally {
    await holder.end();
  }
});

test('a row that is deleted for good, or hidden from the person, while they say yes is left out', async () => {
  const x = await sortedView(12);
  const member = await registerActor(app, 'sorter');
  await addMember(app, x.actor, member, 'editor');
  const seen = new ListModel(await x.shown(member));
  const order = new ListModel(await storedOrder(su, x.databaseId));
  const [moved, gone, hidden, anchor] = seen.ids;
  const holder = new pg.Client(SUPER_CFG);
  await holder.connect();
  try {
    await holder.query('BEGIN');
    await holder.query('DELETE FROM pages WHERE id = $1', [gone]);
    await holder.query(`UPDATE pages SET visibility = 'private' WHERE id = $1`, [hidden]);
    const pid = (await holder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const answer = x.remove({ pageId: moved, beforeId: anchor }, member);
    while ((await su.query('SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid])).rows.length === 0) await setTimeout(10);
    await holder.query('COMMIT');
    assert.equal((await answer).status, 200, (await answer).text);
  } finally {
    await holder.end();
  }
  const left = (ids: string[]) => ids.filter((id) => id !== gone);
  seen.move(moved, 'after', anchor);
  seen.ids = left(seen.ids).filter((id) => id !== hidden);
  order.ids = left(order.ids);
  order.arrange(seen.ids);
  assert.deepEqual(await x.shown(member), seen.ids);
  assert.deepEqual(await storedOrder(su, x.databaseId), order.ids);
  assert.equal((await x.stored()).sorts, undefined);
});

test('only who may change the view can remove its sort', async () => {
  const x = await sortedView(12);
  const [moved, anchor] = await x.shown();
  const payload = { pageId: moved, beforeId: anchor };
  // Also when the rows are in this order already, and only the view would change.
  const inOrder = { pageId: (await x.shown())[1], beforeId: moved };
  assert.equal((await x.remove(inOrder)).status, 200);
  await ok(app, x.actor.token, 'PATCH', `/views/${x.view.id}`, { config: { v: 1, sorts: x.sorts } });
  for (const [role, status] of [['viewer', 403], ['commenter', 403], [null, 404]] as const) {
    const who = await registerActor(app, role ?? 'outsider');
    if (role) await addMember(app, x.actor, who, role);
    for (const asked of [payload, inOrder]) await changesNothing(x, async () => assert.equal((await x.remove(asked, who)).status, status, String(role)));
  }
  // An editor who may only read one of the rows: the others cannot trade places around it.
  const editor = await registerActor(app, 'editor');
  await addMember(app, x.actor, editor, 'editor');
  const [readOnly] = await seedRows(su, x.databaseId, ['zz'], { visibility: 'private' });
  await ok(app, x.actor.token, 'PUT', `/pages/${readOnly}/access/grants`, { userId: editor.userId, role: 'viewer' });
  assert.ok((await x.shown(editor)).includes(readOnly));
  await changesNothing(x, async () => assert.equal((await x.remove({ pageId: readOnly, beforeId: moved }, editor)).status, 403));

  // Nor around a row whose page is locked, unless they may unlock it.
  await ok(app, x.actor.token, 'DELETE', `/rows/${readOnly}`);
  await ok(app, x.actor.token, 'PATCH', `/pages/${moved}`, { locked: true });
  await changesNothing(x, async () => {
    const answer = await x.remove(payload, editor);
    assert.equal(answer.status, 403, answer.text);
  });

  await ok(app, x.actor.token, 'PATCH', `/pages/${x.hostPageId}`, { locked: true });
  // Everybody is told of the lock, also an editor, who may not write in a locked database at all.
  for (const who of [x.actor, editor]) await changesNothing(x, async () => assert.equal((await x.remove(payload, who)).status, 423));
});

test('a request that does not say one place for the row is refused', async () => {
  const x = await sortedView(6);
  const [pageId, one, two] = await x.shown();
  for (const payload of [{}, { pageId }, { pageId, beforeId: one, afterId: two }, { pageId, beforeId: null }, { pageId, beforeId: one, sorts: undefined }]) {
    await changesNothing(x, async () => assert.equal((await x.remove(payload)).status, 400, JSON.stringify(payload)));
  }
  assert.equal((await call(app, x.actor.token, 'POST', `/views/${randomUUID()}/remove-sort`, { pageId, beforeId: one, sorts: x.sorts })).status, 404);
});
