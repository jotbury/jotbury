import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeFooter } from './footers.ts';
import { FOOTER_KINDS } from './views.ts';

test('computeFooter count returns row count for any property type', () => {
  assert.equal(computeFooter('count', 'text', []), 0);
  assert.equal(computeFooter('count', 'text', ['a', null, '']), 3);
  assert.equal(computeFooter('count', 'number', [1, 2, 3, 4]), 4);
});

test('computeFooter count_values, count_empty, percent_empty, percent_filled cover all value shapes', () => {
  assert.equal(computeFooter('percent_empty', 'text', []), null);
  assert.equal(computeFooter('percent_filled', 'text', []), null);
  assert.equal(computeFooter('count_values', 'text', []), 0);
  assert.equal(computeFooter('count_empty', 'text', []), 0);

  // Text / string values
  assert.equal(computeFooter('count_values', 'text', ['hi', '', null, undefined]), 1);
  assert.equal(computeFooter('count_empty', 'text', ['hi', '', null, undefined]), 3);
  assert.equal(computeFooter('percent_empty', 'text', ['hi', '', null]), 66.7);
  assert.equal(computeFooter('percent_filled', 'text', ['hi', '', null]), 33.3);

  // Checkbox: only true is filled
  assert.equal(computeFooter('count_values', 'checkbox', [true, false, null, undefined]), 1);
  assert.equal(computeFooter('count_empty', 'checkbox', [true, false, null, undefined]), 3);

  // Number: finite numbers only
  assert.equal(computeFooter('count_values', 'number', [0, 42, NaN, Infinity, null]), 2);

  // Files / array types
  assert.equal(
    computeFooter('count_values', 'files', [[{ fileId: 'a', name: 'doc.pdf' }], [], null]),
    1,
  );

  // Date objects and Date instances
  assert.equal(
    computeFooter('count_values', 'date', [{ start: '2026-01-01' }, { start: '' }, {}, null]),
    1,
  );
  assert.equal(
    computeFooter('count_values', 'created_time', [new Date('2026-01-01T00:00:00Z'), new Date('invalid'), null]),
    1,
  );

  // Formula: boolean, error marker, generic non-empty object, unsupported primitive
  assert.equal(
    computeFooter('count_values', 'formula', [false, { error: 'div/0' }, { ok: 1 }, Symbol('x')]),
    2,
  );
});

test('computeFooter sum and average handle numeric, dynamic, and non-numeric types', () => {
  assert.equal(computeFooter('sum', 'text', ['1', '2']), null);
  assert.equal(computeFooter('average', 'text', ['1', '2']), null);

  assert.equal(computeFooter('sum', 'number', []), null);
  assert.equal(computeFooter('average', 'number', [null, NaN]), null);

  assert.equal(computeFooter('sum', 'number', [10, 20, null, 5]), 35);
  assert.equal(computeFooter('average', 'autonumber', [2, 4, 6]), 4);
  assert.equal(computeFooter('sum', 'formula', [1.5, 2.5, { error: 'bad' }]), 4);
  assert.equal(computeFooter('average', 'rollup', [10, 20]), 15);
});

test('computeFooter min and max handle numeric, date, dynamic, and inapplicable types', () => {
  // Inapplicable
  assert.equal(computeFooter('min', 'text', ['a', 'b']), null);
  assert.equal(computeFooter('max', 'files', [[{ fileId: 'a', name: 'x' }]]), null);

  // Numeric
  assert.equal(computeFooter('min', 'number', []), null);
  assert.equal(computeFooter('max', 'number', [null]), null);
  assert.equal(computeFooter('min', 'number', [5, -2, 10, null]), -2);
  assert.equal(computeFooter('max', 'autonumber', [1, 9, 3]), 9);

  // Date
  assert.equal(computeFooter('min', 'date', [null, 'not-a-date', 123, []]), null);
  assert.equal(
    computeFooter('min', 'date', [
      { start: '2026-03-10', end: '2026-03-20' },
      { start: '2026-01-05' },
      { start: 123 },
    ]),
    '2026-01-05T00:00:00.000Z',
  );
  assert.equal(
    computeFooter('max', 'date', [
      { start: '2026-03-10', end: '2026-03-20' },
      { start: '2026-01-05' },
    ]),
    '2026-03-20T00:00:00.000Z',
  );
  assert.equal(
    computeFooter('min', 'created_time', [
      new Date('2026-05-01T12:00:00Z'),
      new Date('invalid'),
      '2026-04-01T00:00:00Z',
    ]),
    '2026-04-01T00:00:00.000Z',
  );

  // Dynamic (formula / rollup)
  assert.equal(computeFooter('min', 'formula', [10, 3, 7]), 3);
  assert.equal(computeFooter('max', 'formula', [10, 3, 7]), 10);
  assert.equal(
    computeFooter('min', 'formula', ['2026-06-01T00:00:00Z', '2026-02-01T00:00:00Z']),
    '2026-02-01T00:00:00.000Z',
  );
  assert.equal(
    computeFooter('max', 'rollup', ['2026-06-01T00:00:00Z', '2026-02-01T00:00:00Z']),
    '2026-06-01T00:00:00.000Z',
  );
});

test('computeFooter earliest and latest handle date, dynamic, and inapplicable types', () => {
  assert.equal(computeFooter('earliest', 'number', [1, 2]), null);
  assert.equal(computeFooter('latest', 'text', ['2026-01-01']), null);

  assert.equal(computeFooter('earliest', 'date', []), null);
  assert.equal(
    computeFooter('earliest', 'date', [{ start: '2026-08-01' }, { start: '2026-07-01' }]),
    '2026-07-01T00:00:00.000Z',
  );
  assert.equal(
    computeFooter('latest', 'formula', ['2026-08-01T00:00:00Z', '2026-09-01T00:00:00Z']),
    '2026-09-01T00:00:00.000Z',
  );

  // Ensure every FOOTER_KIND is accepted
  for (const kind of FOOTER_KINDS) {
    assert.notEqual(computeFooter(kind, 'number', [1]), undefined);
  }
});
