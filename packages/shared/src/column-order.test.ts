import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  moveColumn,
  nudgeColumn,
  reorderVisibleColumns,
} from './column-order.ts';

test('moveColumn reorders every column including index 0', () => {
  const empty: string[] = [];
  const movedEmpty = moveColumn(empty, 0, 1);
  assert.deepEqual(movedEmpty, []);
  assert.notEqual(movedEmpty, empty);

  const cols = ['t', 'a', 'b'];
  const outNeg = moveColumn(cols, -1, 1);
  assert.deepEqual(outNeg, ['t', 'a', 'b']);
  assert.notEqual(outNeg, cols);

  const outHigh = moveColumn(cols, 3, 1);
  assert.deepEqual(outHigh, ['t', 'a', 'b']);
  assert.notEqual(outHigh, cols);

  const same = moveColumn(cols, 1, 1);
  assert.deepEqual(same, ['t', 'a', 'b']);
  assert.notEqual(same, cols);

  // First column ('t') moves right
  assert.deepEqual(moveColumn(['t', 'a', 'b'], 0, 2), ['a', 'b', 't']);

  // Other columns move to index 0
  assert.deepEqual(moveColumn(['t', 'a', 'b'], 1, 0), ['a', 't', 'b']);
  assert.deepEqual(moveColumn(['t', 'a', 'b'], 2, 0), ['b', 't', 'a']);

  // Clamping out-of-range targets both ways
  assert.deepEqual(moveColumn(['t', 'a', 'b', 'c'], 1, 10), ['t', 'b', 'c', 'a']);
  assert.deepEqual(moveColumn(['t', 'a', 'b', 'c'], 3, -5), ['c', 't', 'a', 'b']);
});

test('nudgeColumn moves a column one step left or right', () => {
  assert.deepEqual(nudgeColumn(['t', 'a', 'b', 'c'], 'b', 'left'), ['t', 'b', 'a', 'c']);
  assert.deepEqual(nudgeColumn(['t', 'a', 'b', 'c'], 'b', 'right'), ['t', 'a', 'c', 'b']);
  assert.deepEqual(nudgeColumn(['t', 'a', 'b'], 't', 'left'), ['t', 'a', 'b']);
  assert.deepEqual(nudgeColumn(['t', 'a', 'b'], 'b', 'right'), ['t', 'a', 'b']);
  assert.deepEqual(nudgeColumn(['t', 'a', 'b'], 'missing', 'right'), ['t', 'a', 'b']);
});

test('reorderVisibleColumns updates visible slots while preserving hidden columns', () => {
  const all = ['t', 'h1', 'a', 'h2', 'b', 'c'];
  const visible = ['t', 'a', 'b', 'c'];
  assert.deepEqual(
    reorderVisibleColumns(all, visible, 1, 3),
    ['t', 'h1', 'b', 'h2', 'c', 'a'],
  );
  assert.deepEqual(
    reorderVisibleColumns(all, visible, 0, 2),
    ['a', 'h1', 'b', 'h2', 't', 'c'],
  );
});
