import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  FOOTER_KIND_LABELS,
  formatFooterValue,
  getValidFooterKinds,
} from './footer-format.ts';

test('getValidFooterKinds returns type-appropriate footer kinds', () => {
  assert.deepEqual(getValidFooterKinds('text'), [
    'count',
    'count_values',
    'count_empty',
    'percent_filled',
    'percent_empty',
  ]);
  assert.ok(getValidFooterKinds('number').includes('sum'));
  assert.ok(getValidFooterKinds('autonumber').includes('average'));
  assert.ok(getValidFooterKinds('date').includes('earliest'));
  assert.ok(getValidFooterKinds('created_time').includes('latest'));
  assert.ok(getValidFooterKinds('last_edited_time').includes('earliest'));
  assert.ok(getValidFooterKinds('formula', { resultType: 'number' }).includes('sum'));
  assert.ok(getValidFooterKinds('formula', { resultType: 'date' }).includes('latest'));
  assert.ok(!getValidFooterKinds('formula', { resultType: 'string' }).includes('sum'));
  assert.ok(getValidFooterKinds('rollup', { fn: 'sum' }).includes('max'));
  assert.ok(getValidFooterKinds('rollup', { fn: 'earliest' }).includes('earliest'));
  assert.ok(!getValidFooterKinds('rollup', { fn: 'other' }).includes('sum'));
  assert.deepEqual(getValidFooterKinds('rollup', { fn: 'show_unique' }), getValidFooterKinds('text'));
  assert.equal(FOOTER_KIND_LABELS.count, 'Count');
});

test('formatFooterValue formats numbers, 1-decimal percents, dates, nulls, and truncation', () => {
  assert.equal(formatFooterValue('count', 1234, { locale: 'en-US' }), 'Count: 1,234');
  assert.equal(formatFooterValue('count', 1234, { locale: 'en-US', truncated: true }), 'Count: 1,234…');
  assert.equal(formatFooterValue('count_values', 2, { propertyType: 'files', locale: 'en-US' }), 'Files: 2');
  assert.equal(formatFooterValue('count_values', 5, { propertyType: 'text', locale: 'en-US' }), 'Values: 5');
  assert.equal(formatFooterValue('count_empty', 3, { locale: 'en-US' }), 'Empty: 3');
  assert.equal(formatFooterValue('sum', 100, { locale: 'en-US' }), 'Sum: 100');
  assert.equal(formatFooterValue('average', 12.3456, { locale: 'en-US' }), 'Average: 12.35');
  assert.equal(formatFooterValue('min', 1, { locale: 'en-US' }), 'Min: 1');
  assert.equal(formatFooterValue('max', 9, { locale: 'en-US' }), 'Max: 9');

  assert.equal(
    formatFooterValue('percent_filled', 25, { propertyType: 'checkbox', locale: 'en-US' }),
    'Done: 25.0%',
  );
  assert.equal(
    formatFooterValue('percent_filled', 50, { propertyType: 'status', locale: 'en-US' }),
    'Done: 50.0%',
  );
  assert.equal(
    formatFooterValue('percent_filled', 33.3, { propertyType: 'text', locale: 'en-US' }),
    'Filled: 33.3%',
  );
  assert.equal(formatFooterValue('percent_empty', 10, { locale: 'en-US' }), 'Empty: 10.0%');
  assert.equal(formatFooterValue('percent_empty', Number.NaN, { locale: 'en-US' }), 'Empty: —');
  assert.equal(formatFooterValue('percent_empty', 'bad' as unknown as number), 'Empty: —');

  assert.equal(formatFooterValue('sum', null), 'Sum: —');
  assert.equal(formatFooterValue('sum', Number.POSITIVE_INFINITY), 'Sum: —');

  assert.equal(
    formatFooterValue('earliest', '2026-01-05T00:00:00.000Z', { locale: 'en-US', currentYear: 2026 }),
    'Earliest: Jan 5',
  );
  assert.equal(
    formatFooterValue('latest', '2025-12-20T00:00:00.000Z', { locale: 'en-US', currentYear: 2026 }),
    'Latest: Dec 20, 2025',
  );
  assert.equal(
    formatFooterValue('latest', 'not-a-date', { locale: 'en-US' }),
    'Latest: not-a-date',
  );
});
