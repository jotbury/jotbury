import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_ROWS_BY_ID } from '@jotbury/shared';
import type { DatabaseRow } from '../src/api.ts';
import { MadeRows, readById, rowsWithMade } from '../src/databases/made-rows.ts';

const rows = (...ids: string[]) => ids.map((id) => ({ id }) as DatabaseRow);

test('a row made in the view is missing until the server answers with it, and every first page starts anew', () => {
  const made = new MadeRows();
  made.add('new', '');
  made.add('other', '');
  assert.deepEqual(made.missingFrom(rows('a', 'other'), true, ''), ['new']);
  assert.deepEqual(made.missingFrom(rows('b'), false, ''), ['new'], 'the page before had the other one');
  assert.deepEqual(made.missingFrom(rows('new'), false, ''), []);
  assert.deepEqual(made.missingFrom(rows('c'), false, ''), []);
  assert.deepEqual(made.missingFrom(rows('a'), true, ''), ['new', 'other']);
  made.clear();
  assert.deepEqual(made.missingFrom(rows('a'), true, ''), []);
});

test('a search is answered by the rows that contain it, but one made during a search stays in it', () => {
  const made = new MadeRows();
  made.add('before', '');
  made.add('during', 'blue');
  assert.deepEqual(made.missingFrom([], true, 'blue'), ['during']);
  assert.deepEqual(made.missingFrom([], true, 'red'), []);
  assert.deepEqual(made.missingFrom([], true, ''), ['before', 'during']);
});

test('rows are asked for by id, a hundred at a time, and not at all when there are none', async () => {
  const asked: string[][] = [];
  const read = async (ids: string[]) => {
    asked.push(ids);
    return { items: rows(...ids.filter((id) => id !== 'r7')), linkTitles: { [`of ${ids[0]}`]: 'Linked' } };
  };
  assert.deepEqual(await readById([], read), { items: [], linkTitles: {} });
  assert.deepEqual(asked, []);
  const ids = Array.from({ length: MAX_ROWS_BY_ID + 1 }, (_, i) => `r${i}`);
  const { items, linkTitles } = (await readById(ids, read))!;
  assert.deepEqual(asked.map((part) => part.length), [MAX_ROWS_BY_ID, 1]);
  assert.deepEqual(items.map((row) => row.id), ids.filter((id) => id !== 'r7'));
  assert.deepEqual(linkTitles, { 'of r0': 'Linked', 'of r100': 'Linked' });
  const failing = async (part: string[]) => (part.length === 1 ? Promise.reject(new Error('500')) : read(part));
  assert.equal(await readById(ids, failing), null);
});

test('a row that is missing from the page is shown as it is now, goes when it is gone, and stays when it could not be read', () => {
  const row = (id: string, title = id) => ({ id, title }) as DatabaseRow;
  const before = [row('a'), row('new', 'old'), row('late'), row('gone')];
  const late = new Set(['new', 'late', 'gone']);
  const missing = ['new', 'gone'];
  const shown = (first: boolean, kept: DatabaseRow[] | null) =>
    rowsWithMade(before, [row('b'), row('c')], { first, late, missing, kept }).map((r) => r.title);
  assert.deepEqual(shown(true, [row('new', 'now')]), ['b', 'c', 'now']);
  assert.deepEqual(shown(true, null), ['b', 'c', 'old', 'gone']);
  assert.deepEqual(shown(false, [row('new', 'now')]), ['a', 'b', 'c', 'now', 'late']);
  assert.deepEqual(shown(false, null), ['a', 'b', 'c', 'old', 'late', 'gone']);
});
