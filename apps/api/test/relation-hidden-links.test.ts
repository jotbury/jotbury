// Jotbury — pen-test finding L-1, relation cells (owner decision 2026-12-20: hide the ids of content the caller cannot read
// everywhere). A relation cell stores the ids of the rows it links to. A reader who may read row A but not a linked row
// gets neither that row's id nor any sign that the link exists, on every way a cell leaves the server; and because
// clients save a relation by sending the whole list back, a save by someone who cannot see a link must not delete it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { linkIds, mergeSentLinks } from '../src/databases/relation-links.ts';
import { hydrateRows, type DbPropertyRecord } from '../src/databases/values.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import { SUPER_CFG, type Actor } from './guests-helpers.ts';
import { call, fixture, mcp, mint, ok, q, startApp, stored, su, type Json } from './relation-fixture.ts';

startApp();

test('no read of a row gives a reader the id, the title or the existence of a linked row they cannot read', async () => {
  const x = await fixture();
  const values = { [x.rel.id]: [x.hid.id, x.vis.id], [x.two.id]: [x.vis.id, x.hid.id] };
  const a = await x.row(x.dbA.id, 'a', values);
  const only = await x.row(x.dbA.id, 'only hidden', { [x.rel.id]: [x.hid.id] });
  const view = await ok(x.w.token, 'POST', `/databases/${x.dbA.id}/views`, { name: 'V', type: 'table', config: { v: 1 } });
  // Only owners and admins may hold an API token; an admin still cannot read another member's private page.
  for (const u of [x.w, x.r]) await ok(x.owner.token, 'PATCH', `/workspaces/${x.ws}/members/${u.userId}`, { role: 'admin' });
  assert.equal((await call(x.r.token, 'GET', `/rows/${x.hid.id}`)).status, 404, 'an admin cannot read the hidden row either');
  const scopes = ['databases:read', 'databases:write'];

  const surfaces = async (who: Actor) => {
    const token = await mint(who, x.ws, scopes);
    const readToken = await mint(who, x.ws, ['databases:read']);
    return {
      'row list': (await call(who.token, 'GET', `/databases/${x.dbA.id}/rows`)).text,
      'single row': (await call(who.token, 'GET', `/rows/${a.id}`)).text,
      'view rows': (await call(who.token, 'GET', `/views/${view.id}/rows`)).text,
      'update answer': (await call(who.token, 'PATCH', `/rows/${a.id}`, { title: 'a' })).text,
      'v1 query': (await call(token, 'POST', `/v1/databases/${x.dbA.id}/query`, {})).text,
      'v1 row': (await call(token, 'GET', `/v1/rows/${a.id}`)).text,
      'v1 update answer': (await call(token, 'PATCH', `/v1/rows/${a.id}`, { title: 'a' })).text,
      'mcp query': await mcp(readToken, 'query_database', { databaseId: x.dbA.id }),
      csv: (await call(who.token, 'GET', `/databases/${x.dbA.id}/export.csv`)).text,
    };
  };

  for (const [name, text] of Object.entries(await surfaces(x.r))) {
    assert.ok(!text.includes(x.hid.id), `${name} leaks the hidden row's id`);
    assert.ok(!text.includes('Hidden title'), `${name} leaks the hidden row's title`);
    assert.ok(text.includes(name === 'csv' ? 'Visible title' : x.vis.id), `${name} still shows the readable link`);
  }
  const csv = (await call(x.r.token, 'GET', `/databases/${x.dbA.id}/export.csv`)).text.split('\r\n');
  assert.deepEqual(csv.slice(1, 3), ['a,Visible title,Visible title', 'only hidden,,'], 'the CSV does not count hidden links');

  // Nothing tells "links I cannot see" from "no links": the cell is an empty list, as for a row that was never linked.
  const mine = await ok(x.r.token, 'GET', `/rows/${only.id}`);
  assert.deepEqual(mine.values[x.rel.id], []);
  assert.deepEqual((await ok(x.r.token, 'GET', `/rows/${a.id}`)).values[x.rel.id], [x.vis.id]);

  // Whoever can read every linked row still gets all of them, in their stored order.
  for (const [name, text] of Object.entries(await surfaces(x.w))) {
    assert.ok(text.includes(name === 'csv' ? 'Hidden title' : x.hid.id), `${name} hides a link from someone who can read it`);
  }
  assert.deepEqual((await ok(x.w.token, 'GET', `/rows/${a.id}`)).values[x.rel.id], [x.hid.id, x.vis.id]);
});

test('a formula, its preview and a rollup over a relation are worked out from the links the reader can read', async () => {
  const x = await fixture();
  const list = await x.add(x.dbA.id, { name: 'List', type: 'formula', config: { expression: 'join(prop("Rel"), ",")', resultType: 'string' } });
  const chained = await x.add(x.dbA.id, { name: 'Chained', type: 'formula', config: { expression: 'concat(prop("List"), "!")', resultType: 'string' } });
  const a = await x.row(x.dbA.id, 'a', { [x.rel.id]: [x.hid.id, x.vis.id] });
  const plain = await x.row(x.dbA.id, 'only visible', { [x.rel.id]: [x.vis.id] });
  const full = `${x.hid.id},${x.vis.id}`;

  // C links to rows of A: a rollup over A's relation, a rollup over A's formula, and a formula over that rollup.
  const dbC = await ok(x.w.token, 'POST', `/workspaces/${x.ws}/databases`, { name: 'C shared' });
  const toA = await x.add(dbC.id, { name: 'ToA', type: 'relation', config: { targetDatabaseId: x.dbA.id, limit: 'many' } });
  const linkedCount = await x.add(dbC.id, { name: 'Linked', type: 'rollup', config: { relationPropertyId: toA.id, targetPropertyId: x.two.id, fn: 'count_values' } });
  const listCount = await x.add(dbC.id, { name: 'Lists', type: 'rollup', config: { relationPropertyId: toA.id, targetPropertyId: list.id, fn: 'count_values' } });
  const overLinked = await x.add(dbC.id, { name: 'OverLinked', type: 'formula', config: { expression: 'prop("Linked") + 0', resultType: 'number' } });
  const overList = await x.add(dbC.id, { name: 'OverList', type: 'formula', config: { expression: 'prop("Lists") + 0', resultType: 'number' } });
  const onlyHidden = await x.row(x.dbA.id, 'only hidden', { [x.two.id]: [x.hid.id], [x.rel.id]: [x.hid.id] });
  const c = await x.row(dbC.id, 'c', { [toA.id]: [onlyHidden.id] });

  const mine = await ok(x.r.token, 'GET', `/rows/${a.id}`);
  assert.equal(mine.values[list.id], x.vis.id);
  assert.equal(mine.values[chained.id], `${x.vis.id}!`);
  const theirs = await ok(x.w.token, 'GET', `/rows/${a.id}`);
  assert.equal(theirs.values[list.id], full);
  assert.equal(theirs.values[chained.id], `${full}!`);

  const preview = async (who: Actor, expression: string) =>
    (await ok(who.token, 'POST', `/databases/${x.dbA.id}/formula/validate`, { expression, resultType: 'string', rowId: a.id })).preview;
  for (const expression of ['join(prop("Rel"), ",")', 'prop("List")']) {
    assert.equal(await preview(x.r, expression), x.vis.id, `preview of ${expression}`);
    assert.equal(await preview(x.w, expression), full, `preview of ${expression} for the writer`);
  }
  const csv = (await call(x.r.token, 'GET', `/databases/${x.dbA.id}/export.csv`)).text;
  assert.ok(!csv.includes(x.hid.id), 'the CSV of a formula over the relation leaks the id');

  const cMine = (await ok(x.r.token, 'GET', `/rows/${c.id}`)).values;
  const cTheirs = (await ok(x.w.token, 'GET', `/rows/${c.id}`)).values;
  for (const p of [linkedCount, listCount, overLinked, overList]) {
    assert.equal(cMine[p.id], 0, `${p.name} counts a link the reader cannot read`);
    assert.equal(cTheirs[p.id], 1, `${p.name} for someone who reads everything`);
  }

  // The stored formula value is the writer's: a filter or a footer reads what this reader sees instead.
  const titles = async (who: Actor, db: string, filter: Json) =>
    ((await ok(who.token, 'GET', `/databases/${db}/rows?filter=${q({ and: [filter] })}`)).items as Json[]).map((r) => r.title);
  const contains = { propertyId: list.id, op: 'contains', value: x.hid.id };
  assert.deepEqual(await titles(x.r, x.dbA.id, contains), []);
  assert.deepEqual(await titles(x.w, x.dbA.id, contains), ['a', 'only hidden']);
  assert.deepEqual(await titles(x.r, x.dbA.id, { propertyId: list.id, op: 'contains', value: x.vis.id }), ['a', 'only visible']);
  for (const p of [overLinked, overList]) {
    const one = { propertyId: p.id, op: 'eq', value: 1 };
    assert.deepEqual(await titles(x.r, dbC.id, one), [], `${p.name} filter`);
    assert.deepEqual(await titles(x.w, dbC.id, one), ['c'], `${p.name} filter for the writer`);
    const sum = async (who: Actor) => (await ok(who.token, 'POST', `/databases/${dbC.id}/footers`, { footers: { [p.id]: 'sum' } })).values[p.id];
    assert.notEqual(await sum(x.r), 1, `${p.name} footer`);
    assert.equal(await sum(x.w), 1);
  }
  assert.equal((await ok(x.r.token, 'GET', `/rows/${plain.id}`)).values[list.id], x.vis.id);
});

test('no filter, group count or footer tells a hidden link from no link', async () => {
  const x = await fixture();
  const flag = await x.add(x.dbA.id, { name: 'Flag', type: 'checkbox' });
  await x.row(x.dbA.id, 'both', { [x.rel.id]: [x.hid.id, x.vis.id] });
  await x.row(x.dbA.id, 'hidden only', { [x.rel.id]: [x.hid.id] });
  await x.row(x.dbA.id, 'none');
  await x.row(x.dbA.id, 'emptied', { [x.rel.id]: [] });
  const cases: Array<{ filter: Json; reader: string[]; writer: string[] }> = [
    { filter: { op: 'has_any', value: [x.hid.id] }, reader: [], writer: ['both', 'hidden only'] },
    { filter: { op: 'has_any', value: [x.hid.id, x.vis.id] }, reader: ['both'], writer: ['both', 'hidden only'] },
    { filter: { op: 'has_none', value: [x.hid.id] }, reader: ['both', 'hidden only', 'none', 'emptied'], writer: ['none', 'emptied'] },
    { filter: { op: 'is_empty' }, reader: ['hidden only', 'none', 'emptied'], writer: ['none', 'emptied'] },
    { filter: { op: 'is_not_empty' }, reader: ['both'], writer: ['both', 'hidden only'] },
  ];
  for (const { filter, reader, writer } of cases) {
    const node = { and: [{ propertyId: x.rel.id, ...filter }] };
    const view = await ok(x.w.token, 'POST', `/databases/${x.dbA.id}/views`, {
      name: `V ${filter.op}`,
      type: 'board',
      config: { v: 1, filter: node, groupBy: { propertyId: flag.id } },
    });
    for (const [who, expected] of [[x.r, reader], [x.w, writer]] as const) {
      const label = `${filter.op} for the ${who === x.r ? 'reader' : 'writer'}`;
      const adhoc = (await ok(who.token, 'GET', `/databases/${x.dbA.id}/rows?filter=${q(node)}`)).items as Json[];
      assert.deepEqual(adhoc.map((r) => r.title), expected, label);
      const saved = await ok(who.token, 'GET', `/views/${view.id}/rows`);
      assert.deepEqual((saved.items as Json[]).map((r) => r.title), expected, `${label}, saved view`);
      assert.equal((saved.groups as Json[]).reduce((n, g) => n + g.count, 0), expected.length, `${label}, group count`);
    }
  }
  const bad = await call(x.r.token, 'GET', `/databases/${x.dbA.id}/rows?filter=${q({ and: [{ propertyId: x.rel.id, op: 'has_any', value: 'x' }] })}`);
  assert.equal(bad.status, 400);
  const badView = await ok(x.w.token, 'POST', `/databases/${x.dbA.id}/views`, { name: 'Bad', type: 'board', config: { v: 1, groupBy: { propertyId: flag.id } } });
  await su.query(`UPDATE database_views SET config = config || $2::jsonb WHERE id = $1`, [
    badView.id,
    JSON.stringify({ filter: { and: [{ propertyId: x.rel.id, op: 'has_any', value: 'x' }] } }),
  ]);
  assert.equal((await call(x.r.token, 'GET', `/views/${badView.id}/rows`)).status, 400);

  // The other list types in the same filter code are unchanged: nobody has tags here.
  const tags = await x.add(x.dbA.id, { name: 'Tags', type: 'multi_select', config: { options: [] } });
  const untagged = await ok(x.w.token, 'POST', `/databases/${x.dbA.id}/views`, {
    name: 'Untagged',
    type: 'board',
    config: { v: 1, groupBy: { propertyId: flag.id }, filter: { and: [{ propertyId: tags.id, op: 'is_empty' }] } },
  });
  const all = await ok(x.r.token, 'GET', `/views/${untagged.id}/rows`);
  assert.deepEqual([all.items.length, (all.groups as Json[]).reduce((n, g) => n + g.count, 0)], [4, 4]);

  const footer = async (who: Actor, kind: string) =>
    (await ok(who.token, 'POST', `/databases/${x.dbA.id}/footers`, { footers: { [x.rel.id]: kind } })).values[x.rel.id];
  assert.deepEqual([await footer(x.r, 'count_values'), await footer(x.r, 'count_empty')], [1, 3]);
  assert.deepEqual([await footer(x.w, 'count_values'), await footer(x.w, 'count_empty')], [2, 2]);
});

test('saving the list a reader sees keeps the links they cannot see, and both sides stay in step', async () => {
  const x = await fixture();
  const a = await x.row(x.dbA.id, 'a', {
    [x.rel.id]: [x.vis.id, x.hid.id, x.vis2.id],
    [x.two.id]: [x.vis.id, x.hid.id],
  });
  const save = (prop: string, value: unknown) => ok(x.r.token, 'PATCH', `/rows/${a.id}`, { values: { [prop]: value } });

  // One-way: what they send back unchanged changes nothing; what they remove, add or empty applies to what they see.
  await save(x.rel.id, [x.vis.id, x.vis2.id]);
  assert.deepEqual(await stored(a.id, x.rel.id), [x.vis.id, x.hid.id, x.vis2.id]);
  await save(x.rel.id, [x.vis2.id]);
  assert.deepEqual(await stored(a.id, x.rel.id), [x.vis2.id, x.hid.id]);
  const answer = await save(x.rel.id, [x.vis2.id, x.vis.id]);
  assert.deepEqual(await stored(a.id, x.rel.id), [x.vis2.id, x.hid.id, x.vis.id]);
  assert.deepEqual(answer.values[x.rel.id], [x.vis2.id, x.vis.id], 'the answer shows only what the caller can read');
  for (const empty of [[], null]) {
    await save(x.rel.id, empty);
    assert.deepEqual(await stored(a.id, x.rel.id), [x.hid.id]);
  }

  // Two-way: the hidden row's back cell is neither touched nor out of step.
  assert.deepEqual(await stored(x.hid.id, x.back.id), [a.id]);
  await save(x.two.id, []);
  assert.deepEqual(await stored(a.id, x.two.id), [x.hid.id]);
  assert.deepEqual(await stored(x.vis.id, x.back.id), []);
  assert.deepEqual(await stored(x.hid.id, x.back.id), [a.id]);
  await save(x.two.id, [x.vis2.id, x.vis.id]);
  assert.deepEqual(await stored(a.id, x.two.id), [x.hid.id, x.vis2.id, x.vis.id]);
  for (const t of [x.vis, x.vis2, x.hid]) assert.deepEqual(await stored(t.id, x.back.id), [a.id]);

  // The same rule for a bulk save and through /v1.
  await ok(x.r.token, 'PATCH', `/databases/${x.dbA.id}/rows/bulk`, { pageIds: [a.id], values: { [x.two.id]: [x.vis.id] } });
  assert.deepEqual(await stored(a.id, x.two.id), [x.hid.id, x.vis.id]);
  await ok(x.owner.token, 'PATCH', `/workspaces/${x.ws}/members/${x.r.userId}`, { role: 'admin' });
  const token = await mint(x.r, x.ws, ['databases:read', 'databases:write']);
  await ok(token, 'PATCH', `/v1/rows/${a.id}`, { values: { [x.two.id]: [] } });
  assert.deepEqual(await stored(a.id, x.two.id), [x.hid.id]);
  assert.deepEqual(await stored(x.hid.id, x.back.id), [a.id]);

  // Whoever sees every link still removes any of them.
  await ok(x.w.token, 'PATCH', `/rows/${a.id}`, { values: { [x.two.id]: [], [x.rel.id]: [] } });
  assert.deepEqual(await stored(a.id, x.two.id), []);
  assert.deepEqual(await stored(a.id, x.rel.id), []);
  assert.deepEqual(await stored(x.hid.id, x.back.id), []);
});

test('an id the caller cannot read is refused exactly like one that does not exist, linked or not', async () => {
  const x = await fixture();
  const linked = await x.row(x.dbA.id, 'linked', { [x.rel.id]: [x.hid.id], [x.two.id]: [x.hid.id] });
  const free = await x.row(x.dbA.id, 'free');
  for (const prop of [x.rel.id, x.two.id]) {
    const answers = [];
    for (const row of [linked, free]) {
      for (const id of [x.hid.id, randomUUID()]) {
        const r = await call(x.r.token, 'PATCH', `/rows/${row.id}`, { values: { [prop]: [id] } });
        answers.push([r.status, r.text]);
      }
    }
    assert.equal(answers[0][0], 400);
    for (const a of answers) assert.deepEqual(a, answers[0]);
  }
  assert.deepEqual(await stored(linked.id, x.rel.id), [x.hid.id]);
  assert.deepEqual(await stored(linked.id, x.two.id), [x.hid.id]);
});

test('one link per cell: a hidden link is neither replaced nor given away by the answer', async () => {
  const x = await fixture({ aLimit: 'one', backLimit: 'one' });
  const a = await x.row(x.dbA.id, 'a', { [x.two.id]: [x.hid.id] });
  const mine = await ok(x.r.token, 'PATCH', `/rows/${a.id}`, { values: { [x.two.id]: [x.vis.id] } });
  assert.deepEqual(mine.values[x.two.id], [x.vis.id]);
  assert.deepEqual(await stored(a.id, x.two.id), [x.hid.id, x.vis.id]);
  assert.deepEqual(await stored(x.hid.id, x.back.id), [a.id]);
  assert.deepEqual(await stored(x.vis.id, x.back.id), [a.id]);
  // Someone who sees both links picks the one that stays.
  await ok(x.w.token, 'PATCH', `/rows/${a.id}`, { values: { [x.two.id]: [x.vis.id] } });
  assert.deepEqual(await stored(a.id, x.two.id), [x.vis.id]);
  assert.deepEqual(await stored(x.hid.id, x.back.id), []);

  // The other side: `vis` accepts one link, now from `a`. Linking it from another row moves the link, as always ...
  const a2 = await x.row(x.dbA.id, 'a2');
  await ok(x.r.token, 'PATCH', `/rows/${a2.id}`, { values: { [x.two.id]: [x.vis.id] } });
  assert.deepEqual(await stored(a.id, x.two.id), []);
  assert.deepEqual(await stored(x.vis.id, x.back.id), [a2.id]);
  // ... unless the row that holds it is one the caller cannot read: that link stays on both sides.
  await su.query(`UPDATE pages SET visibility = 'private' WHERE id = $1`, [a2.id]);
  assert.equal((await call(x.r.token, 'GET', `/rows/${a2.id}`)).status, 404, 'precondition: a2 is hidden from R');
  await ok(x.r.token, 'PATCH', `/rows/${a.id}`, { values: { [x.two.id]: [x.vis.id] } });
  assert.deepEqual(await stored(a.id, x.two.id), [x.vis.id]);
  assert.deepEqual(await stored(a2.id, x.two.id), [x.vis.id]);
  assert.deepEqual(await stored(x.vis.id, x.back.id), [a2.id, a.id]);
});

test('a copy of a row links only to rows its maker can read; deleting a row leaves its hidden links on both sides', async () => {
  const x = await fixture();
  const values = { [x.rel.id]: [x.hid.id, x.vis.id], [x.two.id]: [x.hid.id, x.vis.id] };
  const a = await x.row(x.dbA.id, 'a', values);
  const copy = await ok(x.r.token, 'POST', `/rows/${a.id}/duplicate`);
  for (const p of [x.rel, x.two]) {
    assert.deepEqual(copy.values[p.id], [x.vis.id]);
    assert.deepEqual(await stored(copy.id, p.id), [x.vis.id]);
  }
  assert.deepEqual(await stored(x.vis.id, x.back.id), [a.id, copy.id]);
  assert.deepEqual(await stored(x.hid.id, x.back.id), [a.id]);
  const full = await ok(x.w.token, 'POST', `/rows/${a.id}/duplicate`);
  assert.deepEqual(full.values[x.two.id], [x.hid.id, x.vis.id]);

  // Deleting succeeds whether or not a hidden row is linked, so it does not tell.
  await ok(x.r.token, 'DELETE', `/rows/${a.id}`);
  assert.deepEqual(await stored(a.id, x.two.id), [x.hid.id]);
  assert.deepEqual(await stored(x.vis.id, x.back.id), [copy.id, full.id]);
  assert.deepEqual(await stored(x.hid.id, x.back.id), [a.id, full.id]);
});

test('a two-way link whose other column the caller cannot read is not changed on one side only', async () => {
  // R may read one row of B but not B itself: B's back column does not exist for them.
  const x = await fixture();
  const a = await x.row(x.dbA.id, 'a', { [x.two.id]: [x.vis.id, x.hid.id], [x.rel.id]: [x.vis.id] });
  await ok(x.w.token, 'DELETE', `/pages/${x.dbB.pageId}/access/grants/${x.r.userId}`);
  assert.equal((await call(x.r.token, 'GET', `/databases/${x.dbB.id}`)).status, 404, 'precondition: B is hidden from R');
  assert.deepEqual((await ok(x.r.token, 'GET', `/rows/${a.id}`)).values[x.two.id], [x.vis.id]);

  for (const value of [[], [x.vis.id, x.vis2.id]]) {
    const r = await call(x.r.token, 'PATCH', `/rows/${a.id}`, { values: { [x.two.id]: value } });
    assert.equal(r.status, 400, r.text);
  }
  assert.deepEqual(await stored(a.id, x.two.id), [x.vis.id, x.hid.id]);
  assert.deepEqual(await stored(x.vis.id, x.back.id), [a.id]);
  // Sending back what they see is not a change, and a one-way relation has no other side.
  await ok(x.r.token, 'PATCH', `/rows/${a.id}`, { title: 'renamed', values: { [x.two.id]: [x.vis.id], [x.rel.id]: [] } });
  assert.deepEqual(await stored(a.id, x.two.id), [x.vis.id, x.hid.id]);
  assert.deepEqual(await stored(a.id, x.rel.id), []);

  const copy = await ok(x.r.token, 'POST', `/rows/${a.id}/duplicate`);
  assert.deepEqual(await stored(copy.id, x.two.id), []);
  await ok(x.r.token, 'DELETE', `/rows/${a.id}`);
  assert.deepEqual(await stored(a.id, x.two.id), [x.vis.id, x.hid.id]);
  assert.deepEqual(await stored(x.vis.id, x.back.id), [a.id]);
});

test('a link added while a save waits for the row is not lost to the list that save was made from', async () => {
  const x = await fixture();
  const a = await x.row(x.dbA.id, 'a', { [x.rel.id]: [x.vis.id] });
  const other = new pg.Client(SUPER_CFG);
  await other.connect();
  try {
    await other.query('BEGIN');
    await other.query('SELECT 1 FROM pages WHERE id = $1 FOR UPDATE', [a.id]);
    const save = call(x.r.token, 'PATCH', `/rows/${a.id}`, { values: { [x.rel.id]: [x.vis2.id] } });
    // The save is waiting for the row lock; the hidden link is committed before it gets it.
    for (;;) {
      const { rows } = await su.query(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
      if (rows.length > 0) break;
      await new Promise((r) => setTimeout(r, 5));
    }
    await other.query('UPDATE database_row_values SET value = $3 WHERE page_id = $1 AND property_id = $2', [a.id, x.rel.id, JSON.stringify([x.vis.id, x.hid.id])]);
    await other.query('COMMIT');
    assert.equal((await save).status, 200);
  } finally {
    await other.end();
  }
  assert.deepEqual(await stored(a.id, x.rel.id), [x.vis2.id, x.hid.id]);
});

test('a page of rows costs one readability query, however many rows and links it has', async () => {
  const x = await fixture();
  for (let i = 0; i < 12; i++) await x.row(x.dbA.id, `r${i}`, { [x.rel.id]: [x.hid.id, x.vis.id, x.vis2.id], [x.two.id]: [x.vis.id] });
  const queriesFor = (take: number) =>
    withIdentity(x.r.userId, async (tx) => {
      const props = (await tx.databaseProperty.findMany({ where: { databaseId: x.dbA.id } })).map((p) => ({ ...p, type: p.type as DbPropertyRecord['type'] }));
      const pages = await tx.page.findMany({ where: { databaseId: x.dbA.id }, take });
      assert.equal(pages.length, take);
      let queries = 0;
      const counted = new Proxy(tx, {
        get(target, name) {
          const model = Reflect.get(target, name) as Json;
          if (typeof model !== 'object' || !('findMany' in model)) return model;
          return new Proxy(model, { get: (m, fn) => (...args: unknown[]) => (queries++, m[fn as string](...args)) });
        },
      });
      const rows = await hydrateRows(counted, props, pages);
      for (const r of rows) assert.deepEqual(r.values[x.rel.id], [x.vis.id, x.vis2.id]);
      return queries;
    });
  assert.equal(await queriesFor(1), 2, 'the cells and the linked rows');
  assert.equal(await queriesFor(12), 2);
});

test('a write-only key that names a two-way relation it cannot change gets the answer of an unknown name', async () => {
  const x = await fixture();
  const a = await x.row(x.dbA.id, 'a', { [x.two.id]: [x.vis.id] });
  await ok(x.w.token, 'DELETE', `/pages/${x.dbB.pageId}/access/grants/${x.r.userId}`);
  await ok(x.owner.token, 'PATCH', `/workspaces/${x.ws}/members/${x.r.userId}`, { role: 'admin' });
  const key = await mint(x.r, x.ws, ['databases:write']);
  const named = await call(key, 'PATCH', `/v1/rows/${a.id}`, { values: { Two: [] } });
  const unknown = await call(key, 'PATCH', `/v1/rows/${a.id}`, { values: { Nope: [] } });
  assert.equal(named.status, 200, named.text);
  assert.equal(unknown.status, 200, unknown.text);
  assert.deepEqual(Object.keys(named.body.row).sort(), Object.keys(unknown.body.row).sort());
  assert.deepEqual(await stored(a.id, x.two.id), [x.vis.id]);
  assert.deepEqual(await stored(x.vis.id, x.back.id), [a.id]);
});

test('deleting a two-way column whose other database cannot be read: the other column goes on as a one-way relation, without a word', async () => {
  const x = await fixture();
  const a = await x.row(x.dbA.id, 'a', { [x.two.id]: [x.hid.id] });
  const gone = await x.add(x.dbA.id, { name: 'Gone', type: 'relation', config: { targetDatabaseId: x.dbB.id }, createBack: true, backName: 'Back of gone' });
  await su.query('DELETE FROM database_properties WHERE id = $1', [gone.backProperty.id]);
  await ok(x.w.token, 'DELETE', `/pages/${x.dbB.pageId}/access/grants/${x.r.userId}`);
  const remove = (id: string) => call(x.r.token, 'DELETE', `/databases/${x.dbA.id}/properties/${id}`);
  const [hidden, nowhere] = [await remove(x.two.id), await remove(gone.id)];
  assert.equal(hidden.status, 200);
  assert.deepEqual([hidden.status, hidden.text], [nowhere.status, nowhere.text], 'the answer does not tell that there is another column');

  assert.deepEqual((await ok(x.w.token, 'GET', `/rows/${x.hid.id}`)).values[x.back.id], [a.id], 'no link is lost');
  const b = await x.row(x.dbA.id, 'b');
  assert.deepEqual((await ok(x.w.token, 'PATCH', `/rows/${x.hid.id}`, { values: { [x.back.id]: [b.id, a.id] } })).values[x.back.id], [b.id, a.id], 'and it can be changed');
  assert.equal((await call(x.w.token, 'DELETE', `/databases/${x.dbB.id}/properties/${x.back.id}`)).status, 200);
});

test('a cell with more links than one save may set can be sent back and shortened, not added to', async () => {
  const x = await fixture({ aLimit: 'one' });
  const T = x.two.id;
  // One link is allowed. W's is hidden from R, who sets another.
  const a = await x.row(x.dbA.id, 'a', { [T]: [x.hid.id] });
  await ok(x.r.token, 'PATCH', `/rows/${a.id}`, { values: { [T]: [x.vis.id] } });
  const seen = (await ok(x.w.token, 'GET', `/rows/${a.id}`)).values[T] as string[];
  assert.deepEqual(seen, [x.hid.id, x.vis.id]);
  const save = (who: { token: string }, id: string, ids: string[], prop = T) => call(who.token, 'PATCH', `/rows/${id}`, { values: { [prop]: ids } });
  assert.equal((await save(x.w, a.id, seen)).status, 200, 'as it is shown');
  assert.equal((await save(x.w, a.id, [...seen].reverse())).status, 200, 'in another order');
  const tooMany = await save(x.w, a.id, [...seen, x.vis2.id]);
  assert.deepEqual([tooMany.status, tooMany.body.error], [400, 'Two: relation property allows at most one linked row']);
  assert.equal((await save(x.w, a.id, [x.hid.id, x.vis2.id])).status, 400, 'one of them exchanged for a new one');
  // Whoever cannot read one of the two gets the same answer for it as for a row that does not exist.
  const [guess, nothing] = [await save(x.r, a.id, [x.vis.id, x.hid.id]), await save(x.r, a.id, [x.vis.id, randomUUID()])];
  assert.deepEqual([guess.status, guess.text], [nothing.status, nothing.text]);
  assert.equal(guess.status, 400);
  assert.equal((await save(x.w, a.id, [x.hid.id])).status, 200, 'one taken out');

  // 500 links are allowed in one save, and the cell has 501.
  const many = Array.from({ length: 500 }, () => randomUUID());
  await su.query(
    `INSERT INTO pages (id, workspace_id, database_id, title, position, visibility, created_by, updated_at)
     SELECT t.id, workspace_id, database_id, 'bulk', 'z' || lpad(t.n::text, 6, '0'), 'workspace', created_by, now()
       FROM pages, unnest($2::text[]) WITH ORDINALITY AS t(id, n) WHERE pages.id = $1`,
    [x.vis.id, many],
  );
  const c = await x.row(x.dbA.id, 'c', { [x.rel.id]: [x.hid.id] });
  assert.equal((await save(x.r, c.id, many, x.rel.id)).status, 200);
  const all = (await ok(x.w.token, 'GET', `/rows/${c.id}`)).values[x.rel.id] as string[];
  assert.equal(all.length, 501);
  assert.equal((await save(x.w, c.id, all, x.rel.id)).status, 200);
  const more = await save(x.w, c.id, [...all, x.vis.id], x.rel.id);
  assert.deepEqual([more.status, more.body.error], [400, 'Rel: relation exceeds 500 items']);
});

test('a copy of a page has only links that its maker can read', async () => {
  const x = await fixture();
  const inside = await x.row(x.dbA.id, 'inside');
  const self = await x.add(x.dbA.id, { name: 'Self', type: 'relation', config: { targetDatabaseId: x.dbA.id } });
  const note = await x.add(x.dbA.id, { name: 'Note', type: 'text' });
  const who = await x.add(x.dbA.id, { name: 'Who', type: 'person' });
  const dead = await x.row(x.dbB.id, 'dead');
  await x.row(x.dbA.id, 'a', {
    [x.rel.id]: [x.hid.id, x.vis.id, dead.id],
    [x.two.id]: [x.hid.id],
    [self.id]: [inside.id],
    [note.id]: x.hid.id,
    [who.id]: [x.w.userId],
  });
  await su.query('DELETE FROM pages WHERE id = $1', [dead.id]);
  const { page } = await ok(x.r.token, 'POST', `/pages/${x.dbA.pageId}/duplicate`);
  const copy = await su.query(
    `SELECT dp.name, v.value FROM databases d JOIN pages p ON p.database_id = d.id AND p.title = 'a' JOIN database_row_values v ON v.page_id = p.id
       JOIN database_properties dp ON dp.id = v.property_id WHERE d.page_id = $1`,
    [page.id],
  );
  const insideCopy = await su.query(`SELECT p.id FROM pages p JOIN databases d ON d.id = p.database_id WHERE d.page_id = $1 AND p.title = 'inside'`, [page.id]);
  assert.deepEqual(Object.fromEntries(copy.rows.map((r) => [r.name, r.value])), {
    Rel: [x.vis.id],
    Two: [],
    Self: [insideCopy.rows[0].id],
    Note: x.hid.id, // text that somebody typed
    Who: [x.w.userId],
  });
});

test('a relation whose back column is gone can still be edited', async () => {
  const x = await fixture();
  const a = await x.row(x.dbA.id, 'a', { [x.two.id]: [x.hid.id, x.vis.id] });
  await su.query('DELETE FROM database_properties WHERE id = $1', [x.back.id]);
  await ok(x.r.token, 'PATCH', `/rows/${a.id}`, { values: { [x.two.id]: [x.vis2.id] } });
  assert.deepEqual(await stored(a.id, x.two.id), [x.hid.id, x.vis2.id]);
});

test('mergeSentLinks: hidden links keep their places, the rest follows the list that was sent', () => {
  const merge = (stored: string, sent: string) => mergeSentLinks([...stored], new Set([...stored].filter((c) => c === c.toLowerCase())), [...sent]).join('');
  // Capitals are links the caller cannot read.
  assert.equal(merge('', 'ab'), 'ab');
  assert.equal(merge('aHb', 'ab'), 'aHb');
  assert.equal(merge('aHb', 'ba'), 'bHa');
  assert.equal(merge('aHb', 'b'), 'bH');
  assert.equal(merge('aHb', ''), 'H');
  assert.equal(merge('HaK', 'xyz'), 'HxKyz');
  assert.deepEqual(linkIds({ not: 'a list' }), []);
  assert.deepEqual(linkIds(['a', 1, null, 'b']), ['a', 'b']);
});
