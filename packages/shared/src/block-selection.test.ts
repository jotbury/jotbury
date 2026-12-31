import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  clampBlockIndex,
  clampBlockSelection,
  createBlockSelection,
  duplicatedBlockRange,
  extendBlockSelection,
  moveBlockSelection,
  normalizeBlockRange,
} from './block-selection.ts';

test('clampBlockIndex handles empty, negative, in-range, and overflow', () => {
  assert.equal(clampBlockIndex(0, 0), -1);
  assert.equal(clampBlockIndex(2, -1), -1);
  assert.equal(clampBlockIndex(-3, 5), 0);
  assert.equal(clampBlockIndex(0, 5), 0);
  assert.equal(clampBlockIndex(2.9, 5), 2);
  assert.equal(clampBlockIndex(5, 5), 4);
  assert.equal(clampBlockIndex(99, 5), 4);
});

test('createBlockSelection returns null on empty doc and clamped range otherwise', () => {
  assert.equal(createBlockSelection(0, 0), null);
  assert.deepEqual(createBlockSelection(-1, 3), { anchor: 0, head: 0 });
  assert.deepEqual(createBlockSelection(1, 3), { anchor: 1, head: 1 });
  assert.deepEqual(createBlockSelection(10, 3), { anchor: 2, head: 2 });
});

test('clampBlockSelection clamps anchor and head or returns null on empty doc', () => {
  assert.equal(clampBlockSelection({ anchor: 0, head: 2 }, 0), null);
  assert.deepEqual(clampBlockSelection({ anchor: -2, head: 9 }, 4), { anchor: 0, head: 3 });
  assert.deepEqual(clampBlockSelection({ anchor: 2, head: 1 }, 4), { anchor: 2, head: 1 });
});

test('normalizeBlockRange orders start <= end for forward and backward ranges', () => {
  assert.equal(normalizeBlockRange({ anchor: 0, head: 1 }, 0), null);
  assert.deepEqual(normalizeBlockRange({ anchor: 1, head: 3 }, 5), { start: 1, end: 3 });
  assert.deepEqual(normalizeBlockRange({ anchor: 3, head: 1 }, 5), { start: 1, end: 3 });
  assert.deepEqual(normalizeBlockRange({ anchor: -1, head: 9 }, 4), { start: 0, end: 3 });
});

test('extendBlockSelection moves head by delta and clamps at boundaries', () => {
  assert.equal(extendBlockSelection({ anchor: 0, head: 0 }, 1, 0), null);
  assert.deepEqual(extendBlockSelection({ anchor: 1, head: 1 }, 1, 4), { anchor: 1, head: 2 });
  assert.deepEqual(extendBlockSelection({ anchor: 1, head: 2 }, -1, 4), { anchor: 1, head: 1 });
  assert.deepEqual(extendBlockSelection({ anchor: 1, head: 0 }, -1, 4), { anchor: 1, head: 0 });
  assert.deepEqual(extendBlockSelection({ anchor: 2, head: 3 }, 1, 4), { anchor: 2, head: 3 });
});

test('moveBlockSelection collapses to neighbouring block and clamps', () => {
  assert.equal(moveBlockSelection({ anchor: 0, head: 0 }, 1, 0), null);
  assert.deepEqual(moveBlockSelection({ anchor: 0, head: 2 }, 1, 4), { anchor: 3, head: 3 });
  assert.deepEqual(moveBlockSelection({ anchor: 0, head: 2 }, -1, 4), { anchor: 1, head: 1 });
  assert.deepEqual(moveBlockSelection({ anchor: 0, head: 0 }, -1, 4), { anchor: 0, head: 0 });
  assert.deepEqual(moveBlockSelection({ anchor: 1, head: 3 }, 1, 4), { anchor: 3, head: 3 });
});

test('duplicatedBlockRange selects the newly inserted copies directly below', () => {
  assert.equal(duplicatedBlockRange({ anchor: 0, head: 0 }, 0), null);
  assert.deepEqual(duplicatedBlockRange({ anchor: 1, head: 1 }, 4), { anchor: 2, head: 2 });
  assert.deepEqual(duplicatedBlockRange({ anchor: 1, head: 2 }, 4), { anchor: 3, head: 4 });
  assert.deepEqual(duplicatedBlockRange({ anchor: 3, head: 1 }, 5), { anchor: 4, head: 6 });
});
