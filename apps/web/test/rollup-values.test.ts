import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ROLLUP_FNS } from '@jotbury/shared';
import { formatDateRange, formatDateShort, formatRollupValue, rollupFnLabel } from '../src/databases/utils.ts';

test('a rollup that shows values lists them, each as its kind of value, separated by commas', () => {
  const cell = (value: unknown) => formatRollupValue(value, { fn: 'show_unique' });
  assert.equal(cell(['One', 'Two, three', 4, 0.5]), 'One, Two, three, 4, 0.50');
  const range = { start: '2020-05-01', end: '2020-05-03' };
  assert.equal(cell([{ start: '2020-05-01' }, range]), `${formatDateShort('2020-05-01')}, ${formatDateRange(range)}`);
  assert.equal(cell([]), '');
  assert.equal(cell(null), '');
  assert.equal(formatRollupValue(0.5, { fn: 'percent_done' }), '50%');
});

test('the menu names the calculations', () => {
  assert.deepEqual(ROLLUP_FNS.map(rollupFnLabel), [
    'count', 'count values', 'percent done', 'percent checked', 'sum', 'min', 'max', 'earliest', 'latest', 'show unique values',
  ]);
});
