import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ROLLUP_FNS, type RollupFn } from './property-types.ts';
import { rollupMissesProperty, rollupProperties } from './rollups.ts';

const properties = [
  { id: 'title', type: 'title' },
  { id: 'text', type: 'text' },
  { id: 'number', type: 'number' },
  { id: 'id', type: 'autonumber' },
  { id: 'status', type: 'status' },
  { id: 'select', type: 'select' },
  { id: 'check', type: 'checkbox' },
  { id: 'date', type: 'date' },
  { id: 'created', type: 'created_time' },
  { id: 'edited', type: 'last_edited_time' },
  { id: 'price', type: 'formula', config: { resultType: 'number' } },
  { id: 'due', type: 'formula', config: { resultType: 'date' } },
  { id: 'label', type: 'formula', config: { resultType: 'string' } },
  { id: 'old formula', type: 'formula' },
  { id: 'rollup', type: 'rollup' },
];
const fitting = (fn: RollupFn) => rollupProperties(fn, properties).map((p) => p.id);

test('a calculation is offered only the properties it can work with', () => {
  for (const fn of ['sum', 'min', 'max'] as const) assert.deepEqual(fitting(fn), ['number', 'id', 'price'], fn);
  for (const fn of ['earliest', 'latest'] as const) assert.deepEqual(fitting(fn), ['date', 'created', 'edited', 'due'], fn);
  assert.deepEqual(fitting('percent_done'), ['status']);
  assert.deepEqual(fitting('percent_checked'), ['check']);
  assert.deepEqual(fitting('count_values'), properties.map((p) => p.id).filter((id) => id !== 'rollup'));
  assert.deepEqual(fitting('show_unique'), properties.map((p) => p.id).filter((id) => id !== 'rollup' && id !== 'check'));
  assert.deepEqual(fitting('count'), []);
});

test('every calculation but the count of the links needs a property', () => {
  for (const fn of ROLLUP_FNS) {
    assert.equal(rollupMissesProperty({ fn, targetPropertyId: null }), fn !== 'count', fn);
    assert.equal(rollupMissesProperty({ fn }), fn !== 'count', fn);
    assert.equal(rollupMissesProperty({ fn, targetPropertyId: 'number' }), false, fn);
  }
  assert.equal(rollupMissesProperty({}), false, 'a rollup without a calculation has no value at all');
});
