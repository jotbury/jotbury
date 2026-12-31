import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  MAX_BULK_UPDATE_ROWS,
  areAllRowsSelected,
  orderedSelectedIds,
  pruneRowSelection,
  selectAllRows,
  selectRowRange,
  toggleRowSelection,
} from './row-selection.ts';

test('MAX_BULK_UPDATE_ROWS is 100', () => {
  assert.equal(MAX_BULK_UPDATE_ROWS, 100);
});

test('toggleRowSelection adds and removes row ids without mutating input', () => {
  const s0 = new Set<string>();
  const s1 = toggleRowSelection(s0, 'r1');
  assert.deepEqual([...s1], ['r1']);
  assert.equal(s0.size, 0);

  const s2 = toggleRowSelection(s1, 'r2');
  assert.deepEqual([...s2], ['r1', 'r2']);

  const s3 = toggleRowSelection(s2, 'r1');
  assert.deepEqual([...s3], ['r2']);
});

test('selectRowRange selects inclusive range in either direction and handles missing anchor/target', () => {
  const order = ['r1', 'r2', 'r3', 'r4', 'r5'];

  // Missing target returns copy of selected
  const base = new Set(['r1']);
  const missingTarget = selectRowRange(base, order, 'r1', 'missing');
  assert.deepEqual([...missingTarget], ['r1']);
  assert.notEqual(missingTarget, base);

  // Null or missing anchor selects just target
  const noAnchor = selectRowRange(new Set(), order, null, 'r3');
  assert.deepEqual([...noAnchor], ['r3']);

  const missingAnchor = selectRowRange(new Set(), order, 'missing', 'r2');
  assert.deepEqual([...missingAnchor], ['r2']);

  // Forward range
  const forward = selectRowRange(new Set(['r1']), order, 'r2', 'r4');
  assert.deepEqual([...forward], ['r1', 'r2', 'r3', 'r4']);

  // Reverse range
  const reverse = selectRowRange(new Set(), order, 'r4', 'r2');
  assert.deepEqual([...reverse].sort(), ['r2', 'r3', 'r4']);
});

test('areAllRowsSelected and selectAllRows toggle all currently loaded rows', () => {
  const order = ['r1', 'r2', 'r3'];
  assert.equal(areAllRowsSelected(new Set(), []), false);
  assert.equal(areAllRowsSelected(new Set(['r1']), order), false);
  assert.equal(areAllRowsSelected(new Set(['r1', 'r2', 'r3']), order), true);

  assert.deepEqual([...selectAllRows(new Set(['r1']), [])], []);
  const all = selectAllRows(new Set(['r1']), order);
  assert.deepEqual([...all], ['r1', 'r2', 'r3']);

  const cleared = selectAllRows(all, order);
  assert.deepEqual([...cleared], []);
});

test('pruneRowSelection drops ids no longer visible and orderedSelectedIds preserves view order', () => {
  const selected = new Set(['r3', 'r1', 'r99']);
  const visible = ['r1', 'r2', 'r3', 'r4'];

  const pruned = pruneRowSelection(selected, visible);
  assert.deepEqual([...pruned], ['r3', 'r1']);

  assert.deepEqual(orderedSelectedIds(selected, visible), ['r1', 'r3']);
});
