// Jotbury — the filter of a saved view can hold ids of rows the caller cannot read (pen-test finding L-1, second part). They are
// left out of every answer that holds a view, and stay in the stored view when somebody who cannot see them saves it.

import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Actor } from './guests-helpers.ts';
import { call, fixture, ok, startApp, su, type Json } from './relation-fixture.ts';

startApp();

type Fixture = Awaited<ReturnType<typeof fixture>>;
const leaf = (propertyId: string, op: string, value?: unknown) => ({ propertyId, op, ...(value === undefined ? {} : { value }) });
const makeView = (x: Fixture, who: Actor, filter: unknown, config: Json = {}) =>
  ok(who.token, 'POST', `/databases/${x.dbA.id}/views`, { name: 'V', type: 'table', config: { v: 1, filter, ...config } });
const storedFilter = async (id: string) => (await su.query('SELECT config FROM database_views WHERE id = $1', [id])).rows[0].config.filter as Json;
const shownTo = async (x: Fixture, who: Actor, id: string) =>
  ((await ok(who.token, 'GET', `/databases/${x.dbA.id}/views`)) as unknown as Json[]).find((v) => v.id === id)!.config.filter as Json;
const save = (who: Actor, id: string, filter: unknown, more: Json = {}) => ok(who.token, 'PATCH', `/views/${id}`, { config: { v: 1, filter, ...more } });
const titles = async (who: Actor, id: string) => ((await ok(who.token, 'GET', `/views/${id}/rows`)).items as Json[]).map((r) => r.title).sort();

test('no answer that holds a view gives away the id of a row the caller cannot read', async () => {
  const x = await fixture();
  const filter = { or: [leaf(x.rel.id, 'has_any', [x.hid.id, x.vis.id]), { and: [leaf(x.two.id, 'has_none', [x.hid.id])] }] };
  const view = await makeView(x, x.w, filter);
  assert.deepEqual(view.config.filter, filter, 'the writer gets what they sent');
  assert.deepEqual(await shownTo(x, x.w, view.id), filter);

  const shown = { or: [leaf(x.rel.id, 'has_any', [x.vis.id]), { and: [leaf(x.two.id, 'has_none', [])] }] };
  const answers: Record<string, string> = {
    list: (await call(x.r.token, 'GET', `/databases/${x.dbA.id}/views`)).text,
    rows: (await call(x.r.token, 'GET', `/views/${view.id}/rows`)).text,
    rename: (await call(x.r.token, 'PATCH', `/views/${view.id}`, { name: 'Renamed' })).text,
    save: (await call(x.r.token, 'PATCH', `/views/${view.id}`, { config: { v: 1, filter: shown } })).text,
    'move a view': (await call(x.r.token, 'POST', `/databases/${x.dbA.id}/views/reorder`, { viewId: view.id, beforeId: null })).text,
    'a guess in a new view': (await call(x.r.token, 'POST', `/databases/${x.dbA.id}/views`, { name: 'Guess', type: 'table', config: { v: 1, filter: leaf(x.rel.id, 'has_any', [x.vis.id]) } })).text,
    database: (await call(x.r.token, 'GET', `/databases/${x.dbA.id}`)).text,
  };
  const day = await x.add(x.dbA.id, { name: 'Day', type: 'date' });
  await su.query(`UPDATE database_views SET type = 'calendar', config = config || $2::jsonb WHERE id = $1`, [view.id, JSON.stringify({ calendar: { datePropertyId: day.id } })]);
  answers['rows of a month'] = (await call(x.r.token, 'GET', `/views/${view.id}/rows?from=2026-03-01&to=2026-03-31`)).text;
  for (const [name, text] of Object.entries(answers)) {
    assert.ok(text.length > 2 && !/"error"/.test(text), `${name}: ${text.slice(0, 200)}`);
    assert.ok(!text.includes(x.hid.id), `${name} gives the hidden id away`);
  }
  const viewIn = (body: Json): Json => (body.view ?? (Array.isArray(body) ? body : body.views)?.find((v: Json) => v.id === view.id) ?? body);
  for (const name of ['list', 'rows', 'rename', 'save', 'move a view', 'rows of a month']) assert.deepEqual(viewIn(JSON.parse(answers[name])).config.filter, shown, `${name}: the rest of the filter is there`);
  assert.deepEqual(await storedFilter(view.id), filter, 'and nothing of it is lost');
});

test('a condition whose ids are all hidden looks like one on rows that never existed, and filters as before', async () => {
  const x = await fixture();
  await x.row(x.dbA.id, 'hidden', { [x.rel.id]: [x.hid.id] });
  await x.row(x.dbA.id, 'visible', { [x.rel.id]: [x.vis.id] });
  await x.row(x.dbA.id, 'none');
  for (const [op, writerSees, readerSees] of [
    ['has_any', ['hidden'], []],
    ['has_none', ['none', 'visible'], ['hidden', 'none', 'visible']],
  ] as const) {
    const hidden = await makeView(x, x.w, { and: [leaf(x.rel.id, op, [x.hid.id])] });
    const nowhere = await makeView(x, x.w, { and: [leaf(x.rel.id, op, [randomUUID()])] });
    assert.deepEqual(await shownTo(x, x.r, hidden.id), { and: [leaf(x.rel.id, op, [])] });
    assert.deepEqual(await shownTo(x, x.r, nowhere.id), await shownTo(x, x.r, hidden.id));
    assert.deepEqual(await titles(x.w, hidden.id), writerSees);
    assert.deepEqual(await titles(x.r, hidden.id), readerSees);
    assert.deepEqual(await titles(x.r, nowhere.id), readerSees, 'the rows do not tell either');
    // The reader saves the view as it was shown: it goes on working for the writer.
    await save(x.r, hidden.id, await shownTo(x, x.r, hidden.id), { wrapCells: true });
    assert.deepEqual(await titles(x.w, hidden.id), writerSees);
    assert.deepEqual(await titles(x.r, hidden.id), readerSees);
  }
});

test('a hidden id sent by somebody who cannot read the row is ignored, without a word', async () => {
  const x = await fixture();
  const answers: Json[] = [];
  for (const guess of [x.hid.id, randomUUID()]) {
    const made = await makeView(x, x.r, { and: [leaf(x.rel.id, 'has_any', [guess, x.vis.id])] });
    assert.deepEqual(await storedFilter(made.id), { and: [leaf(x.rel.id, 'has_any', [x.vis.id])] });
    const saved = await call(x.r.token, 'PATCH', `/views/${made.id}`, { config: { v: 1, filter: { and: [leaf(x.rel.id, 'has_none', [guess])] } } });
    assert.deepEqual(await storedFilter(made.id), { and: [leaf(x.rel.id, 'has_none', [])] });
    answers.push({ status: saved.status, made: made.config, saved: saved.body.config });
  }
  assert.deepEqual(answers[0], answers[1]);
});

test('what is saved goes back into the condition it came from, however the filter is changed', async () => {
  const x = await fixture();
  const [rel, two] = [x.rel.id, x.two.id];
  const h = x.hid.id;
  const v = x.vis.id;
  const v2 = x.vis2.id;
  const h2 = (await x.row(x.dbB.id, 'hid two')).id;
  await x.hide(h2);
  const cases: Array<[string, unknown, unknown, unknown]> = [
    // what is changed, stored before, sent by the reader, stored after
    ['a visible row added', { and: [leaf(rel, 'has_any', [h, v])] }, { and: [leaf(rel, 'has_any', [v, v2])] }, { and: [leaf(rel, 'has_any', [h, v, v2])] }],
    ['all visible rows taken out', { and: [leaf(rel, 'has_any', [v, h])] }, { and: [leaf(rel, 'has_any', [])] }, { and: [leaf(rel, 'has_any', [h])] }],
    ['the operator', { and: [leaf(rel, 'has_any', [h, v])] }, { and: [leaf(rel, 'has_none', [v])] }, { and: [leaf(rel, 'has_none', [h, v])] }],
    ['the operator and the visible rows at once', { and: [leaf(rel, 'has_any', [h, v])] }, { and: [leaf(rel, 'has_none', [v2])] }, { and: [leaf(rel, 'has_none', [h, v2])] }],
    ['a second one like the first', { and: [leaf(rel, 'has_any', [h, v])] }, { and: [leaf(rel, 'has_any', [v]), leaf(rel, 'has_any', [v2])] }, { and: [leaf(rel, 'has_any', [h, v]), leaf(rel, 'has_any', [v2])] }],
    ['no value any more', { and: [leaf(rel, 'has_any', [h, v])] }, { and: [leaf(rel, 'is_empty')] }, { and: [leaf(rel, 'is_empty')] }],
    ['the condition taken away', { and: [leaf(rel, 'has_any', [h]), leaf(two, 'has_any', [v])] }, { and: [leaf(two, 'has_any', [v])] }, { and: [leaf(two, 'has_any', [v])] }],
    ['the filter taken away', { and: [leaf(rel, 'has_any', [h])] }, null, null],
    ['another property', { and: [leaf(rel, 'has_any', [h, v])] }, { and: [leaf(two, 'has_any', [v])] }, { and: [leaf(two, 'has_any', [v])] }],
    ['moved into a group', { and: [leaf(rel, 'has_any', [h, v]), leaf(two, 'is_empty')] }, { and: [leaf(two, 'is_empty'), { or: [leaf(rel, 'has_any', [v])] }] }, { and: [leaf(two, 'is_empty'), { or: [leaf(rel, 'has_any', [h, v])] }] }],
    [
      'the first of two on one property taken away',
      { and: [leaf(rel, 'has_any', [h, v]), leaf(rel, 'has_none', [h2, v2])] },
      { and: [leaf(rel, 'has_none', [v2])] },
      { and: [leaf(rel, 'has_none', [h2, v2])] },
    ],
    [
      'two on one property change places',
      { or: [leaf(rel, 'has_any', [h, v]), leaf(rel, 'has_any', [h2, v2])] },
      { or: [leaf(rel, 'has_any', [v2]), leaf(rel, 'has_any', [v])] },
      { or: [leaf(rel, 'has_any', [h2, v2]), leaf(rel, 'has_any', [h, v])] },
    ],
    [
      'one of two on one property changed',
      { or: [leaf(rel, 'has_any', [h, v]), leaf(rel, 'has_any', [h2, v2])] },
      { or: [leaf(rel, 'has_any', [v]), leaf(rel, 'has_any', [v2, v])] },
      { or: [leaf(rel, 'has_any', [h, v]), leaf(rel, 'has_any', [h2, v2, v])] },
    ],
    [
      'a condition added beside one that looks empty',
      { and: [leaf(rel, 'has_any', [h])] },
      { and: [leaf(rel, 'has_any', []), leaf(rel, 'has_none', [v])] },
      { and: [leaf(rel, 'has_any', [h]), leaf(rel, 'has_none', [v])] },
    ],
    [
      'an empty one with another operator in another place is a new one',
      { and: [leaf(two, 'is_empty'), leaf(rel, 'has_any', [h])] },
      { and: [leaf(rel, 'has_none', []), leaf(two, 'is_empty')] },
      { and: [leaf(rel, 'has_none', []), leaf(two, 'is_empty')] },
    ],
  ];
  for (const [name, before, sent, after] of cases) {
    const view = await makeView(x, x.w, before);
    await save(x.r, view.id, sent);
    assert.deepEqual(await storedFilter(view.id), after, name);
  }
});

test('two people save the same view: neither drops the ids of the other, also at the same moment', async () => {
  const x = await fixture();
  // Each of the two has a row in the target database that the other cannot read.
  const own = await x.row(x.dbB.id, 'the reader only');
  const withoutW = await ok(x.owner.token, 'POST', `/workspaces/${x.ws}/teamspaces`, { name: 'Without W' });
  await ok(x.owner.token, 'POST', `/teamspaces/${withoutW.id}/members`, { userId: x.r.userId, role: 'editor' });
  await su.query(`UPDATE pages SET created_by = $2, visibility = 'teamspace', teamspace_id = $3 WHERE id = $1`, [own.id, x.r.userId, withoutW.id]);
  assert.equal((await call(x.r.token, 'GET', `/rows/${own.id}`)).status, 200, 'precondition: R reads it');
  assert.equal((await call(x.w.token, 'GET', `/rows/${own.id}`)).status, 404, 'precondition: W does not');
  const view = await makeView(x, x.w, { and: [leaf(x.rel.id, 'has_any', [x.hid.id, x.vis.id])] });
  await Promise.all([
    save(x.r, view.id, { and: [leaf(x.rel.id, 'has_any', [x.vis.id, own.id])] }),
    save(x.w, view.id, { and: [leaf(x.rel.id, 'has_any', [x.hid.id, x.vis.id])] }, { wrapCells: true }),
  ]);
  const both = [x.hid.id, x.vis.id, own.id].sort();
  assert.deepEqual([...(await storedFilter(view.id)).and[0].value].sort(), both);
  await save(x.w, view.id, await shownTo(x, x.w, view.id));
  await save(x.r, view.id, await shownTo(x, x.r, view.id));
  assert.deepEqual([...(await storedFilter(view.id)).and[0].value].sort(), both);
});

test('ids of rows that are gone for good are cleaned up by the next save, those of rows in the trash stay', async () => {
  const x = await fixture();
  const gone = await x.row(x.dbB.id, 'gone');
  const trashed = await x.row(x.dbB.id, 'trashed');
  for (const row of [gone, trashed]) await x.hide(row.id); // R sees neither, so R's save is not what drops one
  const view = await makeView(x, x.w, { and: [leaf(x.rel.id, 'has_any', [gone.id, trashed.id, x.vis.id])] });
  await ok(x.owner.token, 'PATCH', `/workspaces/${x.ws}/members/${x.w.userId}`, { role: 'admin' });
  for (const row of [gone, trashed]) await ok(x.w.token, 'DELETE', `/pages/${row.id}`);
  await ok(x.w.token, 'DELETE', `/pages/${gone.id}/permanent`);
  await save(x.r, view.id, { and: [leaf(x.rel.id, 'has_any', [x.vis.id])] });
  assert.deepEqual(await storedFilter(view.id), { and: [leaf(x.rel.id, 'has_any', [trashed.id, x.vis.id])] });
});

test('a stored condition may grow over the limit for one caller, and the view goes on working', async () => {
  const x = await fixture();
  const hidden = Array.from({ length: 100 }, () => randomUUID());
  await su.query(
    `INSERT INTO pages (id, workspace_id, database_id, visibility, teamspace_id, title, position, created_by, updated_at)
     SELECT t.id, p.workspace_id, p.database_id, p.visibility, p.teamspace_id, 'bulk', 'z' || lpad(t.n::text, 6, '0'), p.created_by, now()
       FROM pages p, unnest($2::text[]) WITH ORDINALITY AS t(id, n) WHERE p.id = $1`,
    [x.hid.id, hidden],
  );
  await x.row(x.dbA.id, 'links to vis', { [x.rel.id]: [x.vis.id] });
  const flag = await x.add(x.dbA.id, { name: 'Flag', type: 'checkbox' });
  const view = await makeView(x, x.w, { and: [leaf(x.rel.id, 'has_any', hidden)] });
  await save(x.r, view.id, { and: [leaf(x.rel.id, 'has_any', [x.vis.id])] });
  assert.equal((await storedFilter(view.id)).and[0].value.length, 101);
  assert.deepEqual(await titles(x.r, view.id), ['links to vis']);
  assert.equal((await ok(x.r.token, 'POST', `/databases/${x.dbA.id}/footers`, { viewId: view.id, footers: { [x.rel.id]: 'count' } })).values[x.rel.id], 1);
  await ok(x.r.token, 'PATCH', `/views/${view.id}`, { name: 'Renamed' });
  const added = await ok(x.r.token, 'POST', `/databases/${x.dbA.id}/rows`, { title: 'new', viewId: view.id });
  assert.deepEqual(added.values[x.rel.id], [], 'more than one row would do, so none is linked');
  await save(x.r, view.id, { and: [leaf(x.rel.id, 'has_any', [x.vis.id]), leaf(flag.id, 'eq', true)] }, { wrapCells: true });
  assert.equal((await storedFilter(view.id)).and[0].value.length, 101);
  const inView = await ok(x.r.token, 'POST', `/databases/${x.dbA.id}/rows`, { title: 'new', viewId: view.id });
  assert.equal(inView.values[flag.id], true, 'a new row gets what the rest of the filter demands');
  const tooMany = await call(x.r.token, 'PATCH', `/views/${view.id}`, { config: { v: 1, filter: { and: [leaf(x.rel.id, 'has_any', Array.from({ length: 101 }, () => randomUUID()))] } } });
  assert.equal(tooMany.status, 400);
  assert.match(tooMany.text, /cannot have more than 100 values/);
});

test('other conditions are left alone: text that looks like an id, $me, one value, a property that is gone', async () => {
  const x = await fixture();
  const note = await x.add(x.dbA.id, { name: 'Note', type: 'text' });
  const who = await x.add(x.dbA.id, { name: 'Who', type: 'person' });
  const plain = { and: [leaf(note.id, 'eq', x.hid.id), leaf(who.id, 'has_any', [{ $me: true }, x.w.userId]), leaf(x.rel.id, 'has_any', x.vis.id), leaf(x.rel.id, 'has_any', ['no id'])] };
  const view = await makeView(x, x.w, plain);
  assert.deepEqual(await shownTo(x, x.r, view.id), plain);
  await save(x.r, view.id, plain);
  assert.deepEqual(await storedFilter(view.id), plain);

  const single = await makeView(x, x.w, { and: [leaf(x.rel.id, 'has_any', x.hid.id), leaf(x.two.id, 'has_any', [x.hid.id])] });
  assert.deepEqual(await shownTo(x, x.r, single.id), { and: [leaf(x.rel.id, 'has_any', []), leaf(x.two.id, 'has_any', [])] });
  await ok(x.w.token, 'DELETE', `/databases/${x.dbA.id}/properties/${x.two.id}`);
  assert.deepEqual(await shownTo(x, x.r, single.id), { and: [leaf(x.rel.id, 'has_any', []), leaf(x.two.id, 'has_any', [])] }, 'the property is gone, the ids are still hidden');
});

test('a copy of a database has only the row ids that its maker can read', async () => {
  const x = await fixture();
  await makeView(x, x.w, { and: [leaf(x.rel.id, 'has_any', [x.hid.id, x.vis.id])] });
  const { page } = await ok(x.r.token, 'POST', `/pages/${x.dbA.pageId}/duplicate`);
  const { rows } = await su.query('SELECT v.config FROM database_views v JOIN databases d ON d.id = v.database_id WHERE d.page_id = $1', [page.id]);
  const copied = JSON.stringify(rows.map((r) => r.config));
  assert.ok(copied.includes(x.vis.id), copied);
  assert.ok(!copied.includes(x.hid.id), copied);
});

test('a view without any settings is shown, read and saved like an empty one', async () => {
  const x = await fixture();
  const view = await makeView(x, x.w, null);
  await su.query(`UPDATE database_views SET config = 'null'::jsonb WHERE id = $1`, [view.id]);
  assert.ok((await call(x.r.token, 'GET', `/databases/${x.dbA.id}/views`)).text.includes('"config":null'));
  assert.deepEqual(await titles(x.r, view.id), []);
  assert.equal((await ok(x.r.token, 'POST', `/databases/${x.dbA.id}/footers`, { viewId: view.id, footers: { [x.rel.id]: 'count' } })).values[x.rel.id], 0);
  const filter = { and: [leaf(x.rel.id, 'has_any', [x.vis.id])] };
  assert.deepEqual((await save(x.r, view.id, filter)).config.filter, filter);
});

test('a view that is deleted while it is being saved is a 404', async () => {
  const x = await fixture();
  const view = await makeView(x, x.w, null);
  // Hold the lock of the database's page, start the save, delete the view, and let go.
  await su.query('BEGIN');
  try {
    await su.query('SELECT 1 FROM pages WHERE id = $1 FOR UPDATE', [x.dbA.pageId]);
    const saving = call(x.r.token, 'PATCH', `/views/${view.id}`, { config: { v: 1 } });
    await new Promise((resolve) => setTimeout(resolve, 300));
    await su.query('DELETE FROM database_views WHERE id = $1', [view.id]);
    await su.query('COMMIT');
    assert.equal((await saving).status, 404);
  } finally {
    await su.query('ROLLBACK');
  }
});
