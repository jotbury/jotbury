// The rollup function "show unique values": the distinct values of a column in the linked rows, in the order of the links.
// What it shows for every type of column, everywhere a cell can be read, and to whom.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_TEXT_LENGTH, PROPERTY_TYPES, rollupProperties } from '@jotbury/shared';
import { computeRollupValue, type DbPropertyRecord } from '../src/databases/values.ts';
import { getOutOfScopeRelationRollupIds } from '../src/databases/v1-helpers.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import { addMember, registerActor, type Actor } from './guests-helpers.ts';
import { app, call, fixture, mcp, mint, ok, q, startApp, su, type Json } from './relation-fixture.ts';

startApp();

const NEW_YEAR = new Date('2026-01-01T08:30:00.000Z');
/** What the function gives for a column of this type, one linked row for each of `cells`. */
function shown(type: string, cells: unknown[], config: Json = {}, names: Record<string, string> = {}) {
  const pages = cells.map((cell, i) => ({
    id: `row${i}`, title: type === 'title' ? (cell as string) : '', createdAt: NEW_YEAR, updatedAt: NEW_YEAR,
    createdBy: type === 'created_by' ? (cell as string | null) : null, updatedBy: type === 'last_edited_by' ? (cell as string | null) : null,
  }));
  return computeRollupValue(
    'show_unique', pages.map((p) => p.id), { id: 'col', type, config } as DbPropertyRecord, new Map(pages.map((p) => [p.id, p])),
    new Map(cells.flatMap((cell, i): Array<[string, unknown]> => (cell === undefined ? [] : [[`row${i}:col`, cell]]))), new Map(Object.entries(names)),
  );
}

test('every type of column that is offered shows its distinct values, in order, without the empty ones', () => {
  const options = [{ id: 'o1', name: 'Red' }, { id: 'o2', name: 'Blue' }];
  const people = { u1: 'Ann', u2: 'Ben' };
  const at = NEW_YEAR.toISOString();
  const results: Record<string, unknown> = {
    title: shown('title', ['B', 'A', '', 'B', '  ']),
    text: shown('text', ['two', undefined, 'one', 'two', null]),
    url: shown('url', ['https://a.example', 'https://a.example']),
    email: shown('email', ['a@a.example']),
    phone: shown('phone', ['+1 2']),
    number: shown('number', [2, 0, 2, undefined]),
    select: shown('select', ['o2', 'o1', 'o2', 'gone'], { options }),
    status: shown('status', ['o1'], { options }),
    multi_select: shown('multi_select', [['o2', 'o1'], [], ['o1']], { options }),
    date: shown('date', [{ start: '2026-05-01' }, { start: '2026-05-01', end: '2026-05-03' }, { start: '2026-05-01' }]),
    person: shown('person', [['u2', 'u1'], ['u1', 'left']], {}, people),
    created_by: shown('created_by', ['u1', null, 'u1'], {}, people),
    last_edited_by: shown('last_edited_by', ['u2'], {}, people),
    files: shown('files', [[{ fileId: 'f', name: 'a.pdf' }, { fileId: 'g', name: 'b.pdf' }], [{ fileId: 'h', name: 'a.pdf' }]]),
    relation: shown('relation', [['r1', 'r2'], ['r2', 'not readable', 'untitled']], {}, { r1: 'One', r2: 'Two', untitled: '' }),
    autonumber: shown('autonumber', [7, 8], { prefix: 'ID-' }),
    created_time: shown('created_time', [undefined, undefined]),
    last_edited_time: shown('last_edited_time', [undefined]),
    formula: shown('formula', ['x', 3, true, ['x', 'y'], { error: 'bad' }]),
  };
  assert.deepEqual(results, {
    title: ['B', 'A'], text: ['two', 'one'], url: ['https://a.example'], email: ['a@a.example'], phone: ['+1 2'], number: [2, 0],
    select: ['Blue', 'Red'], status: ['Red'], multi_select: ['Blue', 'Red'],
    date: [{ start: '2026-05-01' }, { start: '2026-05-01', end: '2026-05-03' }],
    person: ['Ben', 'Ann', 'Member'], created_by: ['Ann'], last_edited_by: ['Ben'], files: ['a.pdf', 'b.pdf'], relation: ['One', 'Two'],
    autonumber: ['ID-7', 'ID-8'], created_time: [{ start: at }], last_edited_time: [{ start: at }], formula: ['x', 3, 'true', 'y'],
  });
  const offered = PROPERTY_TYPES.filter((type) => rollupProperties('show_unique', [{ type }]).length > 0);
  assert.deepEqual(Object.keys(results).sort(), [...offered].sort(), 'every offered type is tried here');
  assert.deepEqual(shown('autonumber', [7]), ['7']);
  assert.deepEqual(shown('select', ['o1']), []);
  assert.deepEqual(shown('formula', ['2026-02-03T00:00:00.000Z'], { resultType: 'date' }), [{ start: '2026-02-03T00:00:00.000Z' }]);
  for (const type of ['checkbox', 'rollup']) assert.deepEqual(shown(type, [true]), [], type);
  assert.deepEqual(computeRollupValue('show_unique', ['row0'], null, new Map(), new Map(), new Map()), [], 'no column chosen');
});

test('a cell is never longer than a text cell may be', () => {
  const long = (letter: string) => letter.repeat(MAX_TEXT_LENGTH - 10);
  const cell = shown('text', [long('a'), `${'b'.repeat(9)}😀 and more`, 'c', 'a']) as string[];
  assert.deepEqual(cell.map((v) => v.length), [MAX_TEXT_LENGTH - 10, 9], 'cut where the room ends, not inside the emoji');
  assert.equal((shown('number', Array.from({ length: 9000 }, (_, i) => i + 1000)) as number[]).length, MAX_TEXT_LENGTH / 4);
});

test('the title column of linked rows: in every read, formula, search, file and copy; it follows a changed title', async () => {
  const x = await fixture();
  await ok(x.w.token, 'PATCH', `/rows/${x.vis2.id}`, { title: 'Visible title' });
  const title = ((await ok(x.w.token, 'GET', `/databases/${x.dbB.id}`)).properties as Json[]).find((p) => p.type === 'title')!;
  const due = await x.add(x.dbB.id, { name: 'Due', type: 'date', config: {} });
  await ok(x.w.token, 'PATCH', `/rows/${x.vis.id}`, { values: { [due.id]: { start: '2026-05-01', end: '2026-05-03' } } });
  const rollup = (name: string, target: string) =>
    x.add(x.dbA.id, { name, type: 'rollup', config: { relationPropertyId: x.rel.id, targetPropertyId: target, fn: 'show_unique' } });
  const titles = await rollup('Titles', title.id);
  const dues = await rollup('Dues', due.id);
  const joined = await x.add(x.dbA.id, { name: 'Joined', type: 'formula', config: { expression: 'join(prop("Titles"), " + ")' } });
  const chained = await x.add(x.dbA.id, { name: 'Chained', type: 'formula', config: { expression: 'concat(prop("Joined"), "!")' } });
  const links = [x.vis.id, x.hid.id, x.vis2.id];
  const a = await x.row(x.dbA.id, 'a', { [x.rel.id]: links });
  const none = await x.row(x.dbA.id, 'none');

  const seen = (await ok(x.w.token, 'GET', `/rows/${a.id}`)).values;
  assert.deepEqual(seen[titles.id], ['Visible title', 'Hidden title']);
  assert.deepEqual(seen[dues.id], [{ start: '2026-05-01', end: '2026-05-03' }]);
  assert.equal(seen[chained.id], 'Visible title + Hidden title!');
  const empty = (await ok(x.w.token, 'GET', `/rows/${none.id}`)).values;
  assert.deepEqual([empty[titles.id], empty[joined.id]], [[], '']);
  const preview = await ok(x.w.token, 'POST', `/databases/${x.dbA.id}/formula/validate`, { expression: 'length(prop("Titles"))', rowId: a.id });
  assert.deepEqual([preview.resultType, preview.preview], ['number', 2]);
  const csv = (await call(x.w.token, 'GET', `/databases/${x.dbA.id}/export.csv`)).text;
  assert.ok(csv.includes('"Visible title, Hidden title",2026-05-01/2026-05-03,Visible title + Hidden title,'), csv);

  // Filters and sorts are refused as for the other functions; a formula over it takes both.
  const rows = async (query: string) => call(x.w.token, 'GET', `/databases/${x.dbA.id}/rows?${query}`);
  const found = async (query: string) => ((await rows(query)).body.items as Json[]).map((r) => r.title);
  const other = await x.add(x.dbA.id, { name: 'Many', type: 'rollup', config: { relationPropertyId: x.rel.id, targetPropertyId: null, fn: 'count' } });
  for (const p of [titles, other]) {
    assert.equal((await rows(`filter=${q({ and: [{ propertyId: p.id, op: 'contains', value: 'Visible' }] })}`)).status, 400, p.name);
    assert.equal((await rows(`sort=${q([{ propertyId: p.id, direction: 'asc' }])}`)).status, 400, p.name);
  }
  assert.deepEqual(await found(`filter=${q({ and: [{ propertyId: joined.id, op: 'contains', value: 'Hidden' }] })}`), ['a']);
  assert.deepEqual(await found(`sort=${q([{ propertyId: joined.id, direction: 'desc' }])}`), ['a', 'none']);

  // It follows the linked row.
  await ok(x.w.token, 'PATCH', `/rows/${x.vis2.id}`, { title: 'New title' });
  assert.deepEqual((await ok(x.w.token, 'GET', `/rows/${a.id}`)).values[titles.id], ['Visible title', 'Hidden title', 'New title']);

  // A copy of the page with the table works on its own columns.
  const copy = await ok(x.w.token, 'POST', `/pages/${x.dbA.pageId}/duplicate`, {});
  const { rows: made } = await su.query(
    `SELECT p.name, p.config, d.id FROM database_properties p JOIN databases d ON d.id = p.database_id WHERE d.page_id = $1`, [copy.page?.id ?? copy.id]);
  const copied = made.find((p) => p.name === 'Titles');
  assert.equal(copied.config.relationPropertyId, made.length > 0 && (await su.query(
    `SELECT id FROM database_properties WHERE database_id = $1 AND name = 'Rel'`, [copied.id])).rows[0].id);
  assert.deepEqual([copied.config.fn, copied.config.targetPropertyId], ['show_unique', title.id]);
});

test('the search box finds a row by what the column shows', async () => {
  const x = await fixture();
  const title = ((await ok(x.w.token, 'GET', `/databases/${x.dbB.id}`)).properties as Json[]).find((p) => p.type === 'title')!;
  const config = (fn: string) => ({ relationPropertyId: x.rel.id, targetPropertyId: fn === 'count' ? null : title.id, fn });
  await x.add(x.dbA.id, { name: 'Titles', type: 'rollup', config: config('show_unique') });
  await x.add(x.dbA.id, { name: 'Links', type: 'rollup', config: config('count') });
  await x.add(x.dbA.id, { name: 'Highest', type: 'rollup', config: config('max') });
  await x.row(x.dbA.id, 'a', { [x.rel.id]: [x.hid.id, x.vis.id] });
  await x.row(x.dbA.id, 'none');
  const view = await ok(x.w.token, 'POST', `/databases/${x.dbA.id}/views`, { name: 'V', type: 'table', config: { v: 1 } });
  const found = async (who: Actor, search: string) =>
    ((await ok(who.token, 'GET', `/views/${view.id}/rows?q=${encodeURIComponent(search)}`)).items as Json[]).map((r) => r.title);
  assert.deepEqual(await found(x.w, 'hidden TITLE'), ['a']);
  assert.deepEqual(await found(x.w, 'visible'), ['a']);
  assert.deepEqual(await found(x.w, '2'), ['a'], 'a number of another rollup, as before');
  assert.deepEqual(await found(x.r, 'hidden title'), [], 'not by a row that the person cannot open');
  assert.deepEqual(await found(x.r, 'visible'), ['a']);
});

test('a linked row that a person may not open is not in the values, wherever they are read', async () => {
  const x = await fixture();
  const title = ((await ok(x.w.token, 'GET', `/databases/${x.dbB.id}`)).properties as Json[]).find((p) => p.type === 'title')!;
  const add = (db: string, name: string, relation: string, target: string) =>
    x.add(db, { name, type: 'rollup', config: { relationPropertyId: relation, targetPropertyId: target, fn: 'show_unique' } });
  const titles = await add(x.dbA.id, 'Titles', x.rel.id, title.id);
  const joined = await x.add(x.dbA.id, { name: 'Joined', type: 'formula', config: { expression: 'join(prop("Titles"), " + ")' } });
  const a = await x.row(x.dbA.id, 'a', { [x.rel.id]: [x.hid.id, x.vis.id] });
  // C links to A: the titles of the rows that A's rows link to, and A's formula over them.
  const dbC = await ok(x.w.token, 'POST', `/workspaces/${x.ws}/databases`, { name: 'C shared' });
  const toA = await x.add(dbC.id, { name: 'ToA', type: 'relation', config: { targetDatabaseId: x.dbA.id, limit: 'many' } });
  const linked = await add(dbC.id, 'Linked', toA.id, x.rel.id);
  const overFormula = await add(dbC.id, 'Over formula', toA.id, joined.id);
  const c = await x.row(dbC.id, 'c', { [toA.id]: [a.id] });

  for (const u of [x.w, x.r]) await ok(x.owner.token, 'PATCH', `/workspaces/${x.ws}/members/${u.userId}`, { role: 'admin' });
  const values = async (who: Actor) => {
    const [rowA, rowC] = [(await ok(who.token, 'GET', `/rows/${a.id}`)).values, (await ok(who.token, 'GET', `/rows/${c.id}`)).values];
    return [rowA[titles.id], rowA[joined.id], rowC[linked.id], rowC[overFormula.id]];
  };
  assert.deepEqual(await values(x.w), [['Hidden title', 'Visible title'], 'Hidden title + Visible title', ['Hidden title', 'Visible title'], ['Hidden title + Visible title']]);
  assert.deepEqual(await values(x.r), [['Visible title'], 'Visible title', ['Visible title'], ['Visible title']]);
  for (const db of [x.dbA, dbC]) {
    const key = await mint(x.r, x.ws, ['databases:read']);
    for (const text of [
      (await call(x.r.token, 'GET', `/databases/${db.id}/rows`)).text,
      (await call(x.r.token, 'GET', `/databases/${db.id}/export.csv`)).text,
      (await call(key, 'POST', `/v1/databases/${db.id}/query`, {})).text,
      await mcp(key, 'query_database', { databaseId: db.id }),
    ]) {
      assert.ok(!text.includes('Hidden title'), text);
      assert.ok(text.includes('Visible title'), text);
    }
  }
});

test('nothing crosses workspaces: neither a rollup over a foreign table nor a stored link to a foreign row', async () => {
  const x = await fixture();
  const stranger = await registerActor(app, 'stranger');
  const theirs = await ok(stranger.token, 'POST', `/workspaces/${stranger.workspaceId}/databases`, { name: 'Theirs' });
  const secret = await ok(stranger.token, 'POST', `/databases/${theirs.id}/rows`, { title: 'Foreign title' });
  const titleOf = async (who: Actor, db: string) => ((await ok(who.token, 'GET', `/databases/${db}`)).properties as Json[]).find((p) => p.type === 'title')!.id;
  const config = (targetPropertyId: string) => ({ relationPropertyId: x.rel.id, targetPropertyId, fn: 'show_unique' });
  const refused = await call(x.w.token, 'POST', `/databases/${x.dbA.id}/properties`, { name: 'Foreign', type: 'rollup', config: config(await titleOf(stranger, theirs.id)) });
  assert.equal(refused.status, 400, refused.text);
  const titles = await x.add(x.dbA.id, { name: 'Titles', type: 'rollup', config: config(await titleOf(x.w, x.dbB.id)) });
  const a = await x.row(x.dbA.id, 'a', { [x.rel.id]: [x.vis.id] });
  await su.query('UPDATE database_row_values SET value = $1 WHERE page_id = $2 AND property_id = $3', [JSON.stringify([secret.id, x.vis.id]), a.id, x.rel.id]);
  assert.deepEqual((await ok(x.w.token, 'GET', `/rows/${a.id}`)).values[titles.id], ['Visible title']);
  assert.equal((await call(stranger.token, 'GET', `/rows/${a.id}`)).status, 404);
});

test('people are shown by name; somebody who has left as "Member"', async () => {
  const x = await fixture();
  const third = await registerActor(app, 'third');
  await addMember(app, x.owner, third, 'editor');
  const who = await x.add(x.dbB.id, { name: 'Who', type: 'person', config: {} });
  const properties = (await ok(x.w.token, 'GET', `/databases/${x.dbB.id}`)).properties as Json[];
  const by = await x.add(x.dbB.id, { name: 'By', type: 'created_by', config: {} });
  await ok(x.w.token, 'PATCH', `/rows/${x.vis.id}`, { values: { [who.id]: [x.r.userId, third.userId] } });
  assert.ok(properties.length > 0);
  const add = (name: string, target: string, fn = 'show_unique') =>
    x.add(x.dbA.id, { name, type: 'rollup', config: { relationPropertyId: x.rel.id, targetPropertyId: target, fn } });
  const [people, makers, filled] = [await add('People', who.id), await add('Makers', by.id), await add('Filled', who.id, 'count_values')];
  const a = await x.row(x.dbA.id, 'a', { [x.rel.id]: [x.vis.id, x.vis2.id] });
  const name = async (u: Actor) => (await su.query('SELECT name FROM users WHERE id = $1', [u.userId])).rows[0].name as string;
  const cells = async () => {
    const { values } = await ok(x.r.token, 'GET', `/rows/${a.id}`);
    return [values[people.id], values[makers.id], values[filled.id]];
  };
  assert.deepEqual(await cells(), [[await name(x.r), await name(third)], [await name(x.w)], 1]);
  await su.query('DELETE FROM workspace_members WHERE user_id = $1 AND workspace_id = $2', [third.userId, x.ws]);
  assert.deepEqual((await cells())[0], [await name(x.r), 'Member']);
});

test('a connection for some pages does not get what the linked rows read in a third table', async () => {
  const x = await fixture();
  const rollup = (id: string, target: string | null, fn = 'show_unique') =>
    ({ id, name: id, type: 'rollup', config: { relationPropertyId: 'rel', targetPropertyId: target, fn } });
  const title = ((await ok(x.w.token, 'GET', `/databases/${x.dbA.id}`)).properties as Json[]).find((p) => p.type === 'title')!;
  const formula = await x.add(x.dbA.id, { name: 'Linked ids', type: 'formula', config: { expression: 'join(prop("Rel"), ",")' } });
  const properties = [
    { id: 'rel', name: 'rel', type: 'relation', config: { targetDatabaseId: x.dbA.id } },
    rollup('titles', title.id), rollup('nothing', null), rollup('counted', x.rel.id, 'count_values'),
  ];
  const omitted = async (...more: Json[]) =>
    [...(await withIdentity(x.w.userId, (tx) => getOutOfScopeRelationRollupIds(tx, x.ws, new Set([x.dbA.pageId as string]), [...properties, ...more] as never)))].sort();
  assert.deepEqual(await omitted(), []);
  assert.deepEqual(await omitted(rollup('links', x.rel.id), rollup('formula', formula.id), { id: 'f', name: 'f', type: 'formula', config: {} }), ['f', 'formula', 'links']);
});
