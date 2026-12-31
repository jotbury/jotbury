import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendRowPage, dropSpot, moveItem } from './row-list.ts';

const items = (ids: string) => [...ids].map((id) => ({ id }));
const text = (list: Array<{ id: string }>) => list.map((item) => item.id).join('');

test('a drop lands after its target on the way down and before it on the way up', () => {
  const ids = [...'abcd'];
  assert.deepEqual(dropSpot(ids, 'a', 'c'), { beforeId: 'c' });
  assert.deepEqual(dropSpot(ids, 'd', 'b'), { afterId: 'b' });
  assert.equal(dropSpot(ids, 'b', 'b'), null);
  assert.equal(dropSpot(ids, 'x', 'b'), null);
  assert.equal(dropSpot(ids, 'b', 'x'), null);
});

test('moving an item keeps every other one, also those a search hides, in its place', () => {
  assert.equal(text(moveItem(items('abcdef'), 'b', { beforeId: 'e' })), 'acdebf');
  assert.equal(text(moveItem(items('abcdef'), 'e', { afterId: 'b' })), 'aebcdf');
  assert.equal(text(moveItem(items('abc'), 'c', { afterId: 'a' })), 'cab');
  assert.equal(text(moveItem(items('abc'), 'a', { beforeId: 'c' })), 'bca');
  assert.equal(text(moveItem(items('abc'), 'x', { beforeId: 'c' })), 'abc', 'the row was deleted meanwhile');
  assert.equal(text(moveItem(items('abc'), 'a', { afterId: 'x' })), 'abc', 'its new neighbour was deleted meanwhile');
});

test('the next page is added once, in the order of the server, and a new row stays last until its page arrives', () => {
  const none = new Set<string>();
  assert.equal(text(appendRowPage(items('abc'), items('de'), none)), 'abcde');
  assert.equal(text(appendRowPage(items('abc'), items('cde'), none)), 'abcde', 'a row that comes twice');
  const late = new Set(['x']);
  const second = appendRowPage(items('abcx'), items('de'), late);
  assert.equal(text(second), 'abcdex');
  assert.equal(text(appendRowPage(second, items('fx'), late)), 'abcdefx');
});
