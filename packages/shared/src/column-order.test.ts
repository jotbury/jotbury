import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  moveColumn,
  nudgeColumn,
  pinTitleFirst,
  reorderVisibleColumns,
} from './column-order.ts';

test('pinTitleFirst moves title property to index 0 when present', () => {
  assert.deepEqual(pinTitleFirst(['a', 't', 'b'], 't'), ['t', 'a', 'b']);
  assert.deepEqual(pinTitleFirst(['t', 'a', 'b'], 't'), ['t', 'a', 'b']);
  assert.deepEqual(pinTitleFirst(['a', 'b'], 'missing'), ['a', 'b']);
  assert.deepEqual(pinTitleFirst(['a', 'b'], null), ['a', 'b']);
});

test('moveColumn reorders columns and keeps title locked at index 0', () => {
  assert.deepEqual(moveColumn([], 0, 1, 't'), []);
  assert.deepEqual(moveColumn(['t', 'a', 'b'], -1, 1, 't'), ['t', 'a', 'b']);
  assert.deepEqual(moveColumn(['t', 'a', 'b'], 3, 1, 't'), ['t', 'a', 'b']);

  // Title cannot move from index 0
  assert.deepEqual(moveColumn(['t', 'a', 'b'], 0, 2, 't'), ['t', 'a', 'b']);

  // Other columns cannot move before title at index 0
  assert.deepEqual(moveColumn(['t', 'a', 'b'], 1, 0, 't'), ['t', 'a', 'b']);
  assert.deepEqual(moveColumn(['t', 'a', 'b'], 2, 0, 't'), ['t', 'b', 'a']);

  // Normal move right and left, clamping out-of-range targets
  assert.deepEqual(moveColumn(['t', 'a', 'b', 'c'], 1, 10, 't'), ['t', 'b', 'c', 'a']);
  assert.deepEqual(moveColumn(['t', 'a', 'b', 'c'], 3, -5, 't'), ['t', 'c', 'a', 'b']);

  // Without title lock, index 0 can move
  assert.deepEqual(moveColumn(['a', 'b', 'c'], 0, 2), ['b', 'c', 'a']);
});

test('nudgeColumn moves a column one step left or right', () => {
  assert.deepEqual(nudgeColumn(['t', 'a', 'b', 'c'], 'b', 'left', 't'), ['t', 'b', 'a', 'c']);
  assert.deepEqual(nudgeColumn(['t', 'a', 'b', 'c'], 'b', 'right', 't'), ['t', 'a', 'c', 'b']);
  assert.deepEqual(nudgeColumn(['t', 'a', 'b'], 'a', 'left', 't'), ['t', 'a', 'b']);
  assert.deepEqual(nudgeColumn(['t', 'a', 'b'], 'missing', 'right', 't'), ['t', 'a', 'b']);
});

test('reorderVisibleColumns updates visible slots while preserving hidden columns', () => {
  const all = ['t', 'h1', 'a', 'h2', 'b', 'c'];
  const visible = ['t', 'a', 'b', 'c'];
  assert.deepEqual(
    reorderVisibleColumns(all, visible, 1, 3, 't'),
    ['t', 'h1', 'b', 'h2', 'c', 'a'],
  );
  assert.deepEqual(
    reorderVisibleColumns(all, visible, 0, 2, 't'),
    ['t', 'h1', 'a', 'h2', 'b', 'c'],
  );
});
