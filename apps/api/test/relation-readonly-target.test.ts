// Jotbury — a two-way link stands in the cells of both rows, and row-level security lets nobody write a cell of a row they
// cannot edit. So a link to a row that the caller can read but not edit (shared with them as viewer, or locked) can be neither
// added nor removed by them: a plain refusal, never an "internal error" and never one side without the other.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { call, fixture, mint, ok, startApp, stored, su, type Json } from './relation-fixture.ts';

startApp();

const REFUSED = 'this relation is two-way, and a row whose links would change with it is locked or read-only for you';

/** The fixture with row `ro` of B, which R can read and not edit, and row `a` of A linked to it and to `vis`. */
async function withReadOnlyRow(opts: Parameters<typeof fixture>[0] = {}) {
  const x = await fixture(opts);
  const ro = await x.row(x.dbB.id, 'Read only');
  await x.grant(ro.id, 'viewer');
  assert.equal((await call(x.r.token, 'PATCH', `/rows/${ro.id}`, { title: 'no' })).status, 403, 'precondition: R cannot edit it');
  const T = x.two.id;
  const a = await x.row(x.dbA.id, 'a', { [T]: [ro.id, x.vis.id] });
  const links = async (id: string) => (await stored(id, T)) ?? [];
  const backLinks = async (id: string) => (await stored(id, x.back.id)) ?? [];
  const patch = (row: string, ids: string[]) => call(x.r.token, 'PATCH', `/rows/${row}`, { values: { [T]: ids } });
  return { ...x, ro, a, T, links, backLinks, patch };
}
const refused = (r: { status: number; body: Json }, what: string) => {
  assert.equal(r.status, 400, `${what}: ${JSON.stringify(r.body)}`);
  assert.equal(r.body.error, REFUSED, what);
};
const lock = (id: string) => su.query('UPDATE pages SET locked = true WHERE id = $1', [id]);

for (const backLimit of ['many', 'one'] as const) {
  test(`a link to a row the caller cannot edit stays as it is, and everything else in the cell can change (other side: ${backLimit})`, async () => {
    const x = await withReadOnlyRow({ backLimit });
    const { a, ro, vis, vis2 } = x;
    assert.equal((await x.patch(a.id, [ro.id, vis.id])).status, 200, 'the list as it was');
    assert.equal((await x.patch(a.id, [vis.id, ro.id])).status, 200, 'another order');
    assert.deepEqual(await x.links(a.id), [vis.id, ro.id]);
    assert.equal((await x.patch(a.id, [ro.id, vis2.id])).status, 200, 'a row they can edit out, another in');
    assert.deepEqual([await x.links(a.id), await x.backLinks(vis.id), await x.backLinks(vis2.id)], [[ro.id, vis2.id], [], [a.id]]);
    assert.equal((await call(x.r.token, 'PATCH', `/rows/${a.id}`, { title: 'new' })).status, 200, 'the title');
    assert.equal((await call(x.r.token, 'PATCH', `/rows/${a.id}`, { values: { [x.rel.id]: [ro.id] } })).status, 200, 'a one-way relation has no other side');

    refused(await x.patch(a.id, [vis2.id]), 'taken out');
    refused(await x.patch(a.id, []), 'cleared');
    const b = await x.row(x.dbA.id, 'b');
    refused(await x.patch(b.id, [ro.id]), 'added');
    refused(await call(x.r.token, 'POST', `/databases/${x.dbA.id}/rows`, { title: 'made', values: { [x.T]: [ro.id] } }), 'in a new row');
    refused(await call(x.r.token, 'PATCH', `/databases/${x.dbA.id}/rows/bulk`, { pageIds: [b.id, a.id], values: { [x.T]: [vis.id] } }), 'in many rows');
    assert.deepEqual([await x.links(a.id), await x.links(b.id), await x.backLinks(ro.id), await x.backLinks(vis.id)], [[ro.id, vis2.id], [], [a.id], []]);
    const made = await su.query(`SELECT 1 FROM pages WHERE database_id = $1 AND title = 'made'`, [x.dbA.id]);
    assert.equal(made.rowCount, 0, 'the refused row does not exist');
    assert.deepEqual((await ok(x.w.token, 'PATCH', `/rows/${a.id}`, { values: { [x.T]: [] } })).values[x.T], [], 'who can edit both rows can do it');
    assert.deepEqual(await x.backLinks(ro.id), []);
  });
}

test('the refusal is the same whether the cell also holds a hidden link', async () => {
  const x = await withReadOnlyRow();
  const both = await x.row(x.dbA.id, 'both', { [x.T]: [x.hid.id, x.ro.id] });
  const [with_, without] = [await x.patch(both.id, []), await x.patch(x.a.id, [])];
  assert.deepEqual([with_.status, with_.text], [without.status, without.text]);
  assert.deepEqual(await x.links(both.id), [x.hid.id, x.ro.id]);
});

test('a row that is linked from a locked row cannot be taken from it, where only one link is allowed', async () => {
  const x = await withReadOnlyRow({ backLimit: 'one' });
  const holder = await x.row(x.dbA.id, 'holder', { [x.T]: [x.vis2.id] });
  const b = await x.row(x.dbA.id, 'b');
  assert.equal((await x.patch(b.id, [x.vis2.id])).status, 200);
  assert.deepEqual([await x.links(holder.id), await x.backLinks(x.vis2.id)], [[], [b.id]], 'precondition: a link moves');
  await lock(b.id);
  refused(await x.patch(holder.id, [x.vis2.id]), 'taken from a locked row');
  assert.deepEqual([await x.links(holder.id), await x.links(b.id), await x.backLinks(x.vis2.id)], [[], [x.vis2.id], [b.id]]);
});

test('a link beside that of a locked row can be added and taken away, where many are allowed or were when it was made', async () => {
  const x = await withReadOnlyRow();
  const locked = await x.row(x.dbA.id, 'locked', { [x.T]: [x.vis2.id] });
  await lock(locked.id);
  const b = await x.row(x.dbA.id, 'b');
  assert.equal((await x.patch(b.id, [x.vis2.id])).status, 200);
  assert.deepEqual(await x.backLinks(x.vis2.id), [locked.id, b.id]);
  await su.query(`UPDATE database_properties SET config = jsonb_set(config, '{limit}', '"one"') WHERE id = $1`, [x.back.id]);
  assert.equal((await x.patch(b.id, [])).status, 200);
  assert.deepEqual([await x.links(locked.id), await x.backLinks(x.vis2.id)], [[x.vis2.id], [locked.id]]);
});

test('from the other side: a locked row can be neither linked nor unlinked, also by the owner of both databases', async () => {
  const x = await withReadOnlyRow();
  const locked = await x.row(x.dbA.id, 'locked', { [x.T]: [x.vis2.id] });
  await lock(locked.id);
  for (const who of [x.r, x.w]) {
    refused(await call(who.token, 'PATCH', `/rows/${x.vis.id}`, { values: { [x.back.id]: [x.a.id, locked.id] } }), 'linked');
    refused(await call(who.token, 'PATCH', `/rows/${x.vis2.id}`, { values: { [x.back.id]: [] } }), 'unlinked');
  }
  assert.deepEqual([await x.links(locked.id), await x.backLinks(x.vis.id), await x.backLinks(x.vis2.id)], [[x.vis2.id], [x.a.id], [locked.id]]);
});

test('a copy of a row has only the links its maker can set on both sides', async () => {
  const x = await withReadOnlyRow();
  await x.row(x.dbA.id, 'other');
  const copy = await ok(x.r.token, 'POST', `/rows/${x.a.id}/duplicate`, {});
  assert.deepEqual(copy.values[x.T], [x.vis.id]);
  assert.deepEqual([await x.links(copy.id), await x.backLinks(x.vis.id), await x.backLinks(x.ro.id)], [[x.vis.id], [x.a.id, copy.id], [x.a.id]]);
});

test('a row can be deleted; its link to a row the caller cannot edit stays on both sides, and is there after a restore', async () => {
  const x = await withReadOnlyRow();
  await ok(x.r.token, 'DELETE', `/rows/${x.a.id}`);
  assert.deepEqual([await x.links(x.a.id), await x.backLinks(x.ro.id), await x.backLinks(x.vis.id)], [[x.ro.id], [x.a.id], []]);
  assert.deepEqual((await ok(x.w.token, 'PATCH', `/rows/${x.ro.id}`, { values: { [x.back.id]: [x.a.id] } })).values[x.back.id], [x.a.id], 'a link to a row in the trash is an ordinary link');
  await ok(x.r.token, 'POST', `/pages/${x.a.id}/restore-from-trash`);
  assert.deepEqual((await ok(x.w.token, 'GET', `/rows/${x.ro.id}`)).values[x.back.id], [x.a.id]);
  assert.deepEqual((await ok(x.r.token, 'GET', `/rows/${x.a.id}`)).values[x.T], [x.ro.id]);
});

test('a formula in a row the caller cannot edit does not stop them from changing or deleting the rows it reads', async () => {
  const x = await withReadOnlyRow();
  const amount = await x.add(x.dbA.id, { name: 'Amount', type: 'number' });
  const rollup = await x.add(x.dbB.id, { name: 'Sum', type: 'rollup', config: { relationPropertyId: x.back.id, targetPropertyId: amount.id, fn: 'sum' } });
  const f = await x.add(x.dbB.id, { name: 'F', type: 'formula', config: { expression: 'length(prop("' + x.back.name + '"))' } });
  const seen = async () => (await ok(x.w.token, 'GET', `/rows/${x.ro.id}`)).values;
  assert.deepEqual((await seen())[f.id], 1);
  await ok(x.r.token, 'PATCH', `/rows/${x.a.id}`, { values: { [amount.id]: 7 } });
  assert.deepEqual((await seen())[rollup.id], 7);
  await ok(x.r.token, 'DELETE', `/rows/${x.a.id}`);
  assert.deepEqual((await seen())[f.id], 1, 'the row in the trash is still linked');
});

test('the same with more rows than are worked out again in one save, in a database whose columns the caller cannot edit', async () => {
  const x = await withReadOnlyRow();
  const f = await x.add(x.dbB.id, { name: 'F', type: 'formula', config: { expression: 'length(prop("' + x.back.name + '"))' } });
  // 501 copies of the read-only row, each linked to `a`, with the same grants.
  await su.query(
    `WITH made AS (
       INSERT INTO pages (id, workspace_id, database_id, visibility, teamspace_id, title, position, created_by, updated_at)
       SELECT gen_random_uuid(), workspace_id, database_id, visibility, teamspace_id, 'bulk', 'z' || lpad(n::text, 6, '0'), created_by, now()
         FROM pages, generate_series(1, 501) n WHERE id = $1 RETURNING id, workspace_id),
     granted AS (
       INSERT INTO page_permissions (id, workspace_id, page_id, user_id, role)
       SELECT gen_random_uuid(), m.workspace_id, m.id, $4, 'viewer' FROM made m)
     INSERT INTO database_row_values (page_id, property_id, workspace_id, value, updated_at)
     SELECT id, $2, workspace_id, jsonb_build_array($3::text), now() FROM made`,
    [x.ro.id, x.back.id, x.a.id, x.r.userId],
  );
  await ok(x.r.token, 'PATCH', `/rows/${x.a.id}`, { title: 'renamed' });
  const list = await ok(x.w.token, 'GET', `/databases/${x.dbB.id}/rows?limit=200`);
  assert.equal((list.items as Json[]).filter((r) => r.title === 'bulk' && r.values[f.id] === 1).length > 100, true);
  assert.deepEqual((await su.query('SELECT config FROM database_properties WHERE id = $1', [f.id])).rows[0].config.stale, undefined, 'the column is not the caller\'s to change');
});

test('a key that may only write gets no sign of it: the value is dropped, as for a name that does not exist', async () => {
  const x = await withReadOnlyRow();
  await ok(x.owner.token, 'PATCH', `/workspaces/${x.ws}/members/${x.r.userId}`, { role: 'admin' });
  const key = await mint(x.r, x.ws, ['databases:write']);
  const send = (values: Json) => call(key, 'PATCH', `/v1/rows/${x.a.id}`, { values });
  const [stuck, unknown] = [await send({ Two: [] }), await send({ Nothing: [] })];
  assert.equal(stuck.status, 200, stuck.text);
  assert.deepEqual([stuck.status, Object.keys(stuck.body.row).sort()], [unknown.status, Object.keys(unknown.body.row).sort()]);
  assert.deepEqual([await x.links(x.a.id), await x.backLinks(x.ro.id)], [[x.ro.id, x.vis.id], [x.a.id]]);
  const log = await su.query(`SELECT meta FROM audit_log WHERE target_id = $1 AND action = 'row.update'`, [x.a.id]);
  assert.deepEqual(log.rows.map((r) => r.meta.propertyIds), [[], []], 'nor does the log say it was changed');
});
