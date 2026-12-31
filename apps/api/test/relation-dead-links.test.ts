// Jotbury — links to rows that were deleted for good (independent review of f1e6fe0, 2026-12-22). A row put in the trash
// from its own page keeps the links that point at it, so that restoring it brings them back; deleting it for good leaves
// those links behind. Such a dead link is not a hidden one: nobody can ever see or remove it, so a save drops it, and
// neither the formulas nor their filters, sorts and footers may take it for a row the reader must not learn about.
// Telling the two apart is the server's business only: no answer shows which of them a cell held.

import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appUserPrisma } from '../src/db.ts';
import { registerActor, sqlAs, type Actor } from './guests-helpers.ts';
import { app, call, fixture, ok, q, startApp, stored, su, type Json } from './relation-fixture.ts';
import { withoutFunction } from './helpers/without-function.ts';

startApp();

const trash = (who: Actor, rowId: string) => ok(who.token, 'DELETE', `/pages/${rowId}`);
async function purge(who: Actor, rowId: string) {
  await trash(who, rowId);
  await ok(who.token, 'DELETE', `/pages/${rowId}/permanent`);
}
const link = (who: Actor, rowId: string, propId: string, ids: string[]) =>
  call(who.token, 'PATCH', `/rows/${rowId}`, { values: { [propId]: ids } });
const titles = async (who: Actor, db: string, filter: Json) =>
  ((await ok(who.token, 'GET', `/databases/${db}/rows?filter=${q({ and: [filter] })}`)).items as Json[]).map((r) => r.title);
const footer = async (who: Actor, db: string, propId: string, kind: string) =>
  (await ok(who.token, 'POST', `/databases/${db}/footers`, { footers: { [propId]: kind } })).values[propId];

test('one person, nothing hidden: a link to a row deleted for good is replaced and cleared, and the formula over it works', async () => {
  const me = await registerActor(app, 'solo');
  const make = (url: string, payload: Json) => ok(me.token, 'POST', url, payload);
  const projects = await make(`/workspaces/${me.workspaceId}/databases`, { name: 'Projects' });
  const tasks = await make(`/workspaces/${me.workspaceId}/databases`, { name: 'Tasks' });
  const rel = await make(`/databases/${tasks.id}/properties`, {
    name: 'Project',
    type: 'relation',
    config: { targetDatabaseId: projects.id, limit: 'one' },
    createBack: true,
  });
  const has = await make(`/databases/${tasks.id}/properties`, { name: 'Has', type: 'formula', config: { expression: 'length(prop("Project"))' } });
  const [p1, p2] = [await make(`/databases/${projects.id}/rows`, { title: 'P1' }), await make(`/databases/${projects.id}/rows`, { title: 'P2' })];
  const task = await make(`/databases/${tasks.id}/rows`, { title: 'task', values: { [rel.id]: [p1.id] } });
  const other = await make(`/databases/${tasks.id}/rows`, { title: 'other', values: { [rel.id]: [p1.id] } });
  await purge(me, p1.id);
  assert.deepEqual(await stored(task.id, rel.id), [p1.id], 'precondition: the link is still stored');
  assert.deepEqual((await ok(me.token, 'GET', `/rows/${task.id}`)).values[rel.id], []);

  assert.equal((await link(me, task.id, rel.id, [p2.id])).status, 200);
  assert.deepEqual(await stored(task.id, rel.id), [p2.id], 'one link, as the column allows');
  assert.equal(await stored(task.id, has.id), 1);
  assert.deepEqual(await stored(p2.id, rel.backProperty.id), [task.id]);

  assert.equal((await link(me, other.id, rel.id, [])).status, 200);
  assert.deepEqual(await stored(other.id, rel.id), []);
  assert.deepEqual(await titles(me, tasks.id, { propertyId: has.id, op: 'eq', value: 1 }), ['task']);
  assert.deepEqual(await titles(me, tasks.id, { propertyId: has.id, op: 'eq', value: 0 }), ['other']);
  assert.equal(await footer(me, tasks.id, has.id, 'sum'), 1);
});

test('a dead link nobody has cleaned up does not switch off the filter, sort, footer and group count of a formula', async () => {
  const x = await fixture();
  await ok(x.owner.token, 'PATCH', `/workspaces/${x.ws}/members/${x.w.userId}`, { role: 'admin' });
  const gone = await x.row(x.dbB.id, 'gone');
  const list = await x.add(x.dbA.id, { name: 'List', type: 'formula', config: { expression: 'join(prop("Rel"), ",")' } });
  const flag = await x.add(x.dbA.id, { name: 'Flag', type: 'checkbox' });
  const roll = await x.add(x.dbA.id, { name: 'Roll', type: 'rollup', config: { relationPropertyId: x.rel.id, targetPropertyId: x.back.id, fn: 'count_values' } });
  const over = await x.add(x.dbA.id, { name: 'Over', type: 'formula', config: { expression: 'prop("Roll") + 5' } });
  await x.row(x.dbA.id, 'dead and visible', { [x.rel.id]: [gone.id, x.vis.id] });
  await x.row(x.dbA.id, 'hidden and visible', { [x.rel.id]: [x.hid.id, x.vis.id] });
  await x.row(x.dbA.id, 'visible', { [x.rel.id]: [x.vis.id] });
  await purge(x.w, gone.id);

  const hasVis = { propertyId: list.id, op: 'contains', value: x.vis.id };
  assert.deepEqual(await titles(x.w, x.dbA.id, hasVis), ['dead and visible', 'hidden and visible', 'visible']);
  assert.deepEqual(await titles(x.w, x.dbA.id, { propertyId: list.id, op: 'is_empty' }), []);
  assert.deepEqual(await titles(x.r, x.dbA.id, hasVis), ['dead and visible', 'hidden and visible', 'visible']);
  assert.deepEqual(await titles(x.r, x.dbA.id, { propertyId: over.id, op: 'gte', value: 5 }), ['dead and visible', 'hidden and visible', 'visible'], 'through a rollup');
  assert.ok(roll.id);
  assert.equal(await footer(x.w, x.dbA.id, over.id, 'count_empty'), 0);
  assert.equal(await footer(x.r, x.dbA.id, over.id, 'count_empty'), 0);
  const view = await ok(x.w.token, 'POST', `/databases/${x.dbA.id}/views`, {
    name: 'V',
    type: 'board',
    config: { v: 1, filter: { and: [hasVis] }, groupBy: { propertyId: flag.id } },
  });
  const groups = async (who: Actor) => ((await ok(who.token, 'GET', `/views/${view.id}/rows`)).groups as Json[]).reduce((n, g) => n + g.count, 0);
  assert.deepEqual([await groups(x.w), await groups(x.r)], [3, 3]);
});

test('any save of a row works out its formulas without the dead links, even when the save leaves the cell alone', async () => {
  const x = await fixture();
  await ok(x.owner.token, 'PATCH', `/workspaces/${x.ws}/members/${x.w.userId}`, { role: 'admin' });
  const gone = await x.row(x.dbB.id, 'gone');
  const n = await x.add(x.dbA.id, { name: 'N', type: 'formula', config: { expression: 'length(prop("Rel"))' } });
  const a = await x.row(x.dbA.id, 'a', { [x.rel.id]: [gone.id, x.vis.id, x.hid.id] });
  assert.equal(await stored(a.id, n.id), 3);
  await purge(x.w, gone.id);
  await ok(x.r.token, 'PATCH', `/rows/${a.id}`, { title: 'renamed' });
  assert.equal(await stored(a.id, n.id), 2, 'the hidden link counts, the dead one does not');
  assert.deepEqual(await titles(x.w, x.dbA.id, { propertyId: n.id, op: 'eq', value: 2 }), ['renamed']);
  assert.equal((await ok(x.w.token, 'GET', `/rows/${a.id}`)).values[n.id], 2);
});

test('two-way links: a save drops dead links from the cell, and from a cell on the other side that holds one link', async () => {
  const x = await fixture({ backLimit: 'one' });
  await ok(x.owner.token, 'PATCH', `/workspaces/${x.ws}/members/${x.w.userId}`, { role: 'admin' });
  const gone = await x.row(x.dbB.id, 'gone');
  const a = await x.row(x.dbA.id, 'a', { [x.two.id]: [gone.id, x.hid.id, x.vis.id] });
  await purge(x.w, gone.id);
  assert.equal((await link(x.r, a.id, x.two.id, [x.vis.id])).status, 200);
  assert.deepEqual(await stored(a.id, x.two.id), [x.hid.id, x.vis.id], 'the hidden link stays, the dead one goes');
  assert.deepEqual(await stored(x.hid.id, x.back.id), [a.id]);

  // `vis` was linked from a row that is now gone for good: linking it anew leaves one link, not two.
  const source = await x.row(x.dbA.id, 'source', { [x.two.id]: [x.vis2.id] });
  await purge(x.w, source.id);
  assert.deepEqual(await stored(x.vis2.id, x.back.id), [source.id], 'precondition');
  assert.equal((await link(x.r, a.id, x.two.id, [x.vis.id, x.vis2.id])).status, 200);
  assert.deepEqual(await stored(x.vis2.id, x.back.id), [a.id]);
});

test('no answer tells a dead link from a hidden one or from none', async () => {
  const x = await fixture({ aLimit: 'one' });
  await ok(x.owner.token, 'PATCH', `/workspaces/${x.ws}/members/${x.w.userId}`, { role: 'admin' });
  const gone = await x.row(x.dbB.id, 'gone');
  const rows = {
    dead: await x.row(x.dbA.id, 't', { [x.two.id]: [gone.id], [x.rel.id]: [gone.id] }),
    hidden: await x.row(x.dbA.id, 't', { [x.two.id]: [x.hid.id], [x.rel.id]: [x.hid.id] }),
    none: await x.row(x.dbA.id, 't', { [x.two.id]: [], [x.rel.id]: [] }),
  };
  await purge(x.w, gone.id);
  const answers: Record<string, unknown[]> = {};
  for (const [name, row] of Object.entries(rows)) {
    const seen: unknown[] = [];
    const see = (r: { status: number; body: Json; text: string }) => seen.push(r.status, r.status === 200 ? r.body.values : r.text);
    see(await call(x.r.token, 'GET', `/rows/${row.id}`));
    see(await link(x.r, row.id, x.two.id, [])); // what they see, sent back
    see(await link(x.r, row.id, x.rel.id, [x.vis.id, x.vis2.id]));
    see(await link(x.r, row.id, x.rel.id, [gone.id])); // refused alike: neither can be read
    see(await link(x.r, row.id, x.rel.id, [x.hid.id]));
    see(await link(x.r, row.id, x.rel.id, [randomUUID()]));
    answers[name] = seen;
  }
  assert.deepEqual(answers.dead, answers.none);
  assert.deepEqual(answers.hidden, answers.none);
  assert.equal(answers.none[6], 400);
});

test('a row in the trash still exists: a save keeps the link to it, and restoring the row brings the link back', async () => {
  const x = await fixture();
  const a = await x.row(x.dbA.id, 'a', { [x.rel.id]: [x.hid.id, x.vis.id], [x.two.id]: [x.hid.id, x.vis.id] });
  await trash(x.w, x.hid.id);
  for (const p of [x.rel.id, x.two.id]) {
    assert.equal((await link(x.r, a.id, p, [])).status, 200);
    assert.deepEqual(await stored(a.id, p), [x.hid.id], 'R cannot see the link, trash or not, so it stays');
  }
  // Someone who can read the trashed row still sees its link, and keeps it by sending the list back.
  const seen = (await ok(x.w.token, 'GET', `/rows/${a.id}`)).values[x.rel.id];
  assert.deepEqual(seen, [x.hid.id]);
  assert.equal((await link(x.w, a.id, x.rel.id, seen)).status, 200);
  await ok(x.w.token, 'POST', `/pages/${x.hid.id}/restore-from-trash`);
  const after = (await ok(x.w.token, 'GET', `/rows/${a.id}`)).values;
  assert.deepEqual([after[x.rel.id], after[x.two.id]], [[x.hid.id], [x.hid.id]]);
  assert.deepEqual(await stored(x.hid.id, x.back.id), [a.id]);
});

test('page_is_gone: true only for an id no page has, whoever asks, and only the app role may ask', async () => {
  const x = await fixture();
  await trash(x.w, x.vis2.id);
  const ask = async (userId: string, id: string) => (await sqlAs<{ gone: boolean }>(userId, 'SELECT public.page_is_gone($1) AS gone', id))[0].gone;
  for (const id of [x.hid.id, x.vis.id, x.vis2.id, x.dbB.pageId]) {
    for (const who of [x.r, x.w]) assert.equal(await ask(who.userId, id), false);
  }
  assert.equal(await ask(x.r.userId, randomUUID()), true);
  assert.deepEqual(await appUserPrisma.$queryRaw`SELECT public.page_is_gone(${x.hid.id}) AS gone`, [{ gone: false }], 'nobody signed in');
  const { rows } = await su.query(
    `SELECT r AS role, has_function_privilege(r, 'public.page_is_gone(text)', 'EXECUTE') AS ok
       FROM unnest(ARRAY['notion_test_user', 'notion_auth_user', 'notion_worker_user', 'public']) AS r`,
  );
  assert.deepEqual(rows.filter((r) => r.ok).map((r) => r.role), ['notion_test_user']);
});

test('before rls.sql is applied: every link that cannot be read counts as hidden, as it did, and it is logged', async () => {
  const x = await fixture();
  await ok(x.owner.token, 'PATCH', `/workspaces/${x.ws}/members/${x.w.userId}`, { role: 'admin' });
  const gone = await x.row(x.dbB.id, 'gone');
  const n = await x.add(x.dbA.id, { name: 'N', type: 'formula', config: { expression: 'length(prop("Rel"))' } });
  const a = await x.row(x.dbA.id, 'a', { [x.rel.id]: [gone.id] });
  await purge(x.w, gone.id);
  const warnings: Array<Record<string, unknown>> = [];
  const warn = mock.method(console, 'warn', (line: string) => warnings.push(JSON.parse(line)));
  await withoutFunction('page_is_gone', 'missing', async () => {
    assert.equal((await link(x.w, a.id, x.rel.id, [x.vis.id])).status, 200);
    assert.deepEqual(await stored(a.id, x.rel.id), [gone.id, x.vis.id]);
    assert.equal(await stored(a.id, n.id), 2, 'counted in the stored value, which nobody is shown');
    assert.deepEqual(await titles(x.w, x.dbA.id, { propertyId: n.id, op: 'eq', value: 1 }), ['a']);
  }).finally(() => warn.mock.restore());
  assert.deepEqual(new Set(warnings.map((w) => w.msg)), new Set(['page_is_gone is missing: apply prisma/rls.sql']));
});
