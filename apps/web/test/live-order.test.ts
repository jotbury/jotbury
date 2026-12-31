import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DatabaseProperty } from '../src/api.ts';
import { OrderAsks, cellChangesOrder, movedRow } from '../src/databases/live-order.ts';

const prop = (id: string, type: DatabaseProperty['type']) => ({ id, type }) as DatabaseProperty;

const props = [
  prop('title', 'title'),
  prop('status', 'select'),
  prop('notes', 'text'),
  prop('formula', 'formula'),
  prop('rollup', 'rollup'),
  prop('editedAt', 'last_edited_time'),
  prop('editedBy', 'last_edited_by'),
  prop('createdAt', 'created_time'),
];

test('cellChangesOrder is false when there are no sorts and no filter', () => {
  assert.equal(cellChangesOrder({}, 'status', props), false);
  assert.equal(cellChangesOrder({ sorts: [], filter: null }, 'status', props), false);
});

test('cellChangesOrder matches sorts and nested filter groups for the saved property', () => {
  assert.equal(
    cellChangesOrder({ sorts: [{ propertyId: 'status', direction: 'asc' }] }, 'status', props),
    true,
  );
  assert.equal(
    cellChangesOrder({ sorts: [{ propertyId: 'status', direction: 'asc' }] }, 'notes', props),
    false,
  );
  assert.equal(
    cellChangesOrder({ filter: { propertyId: 'status', op: 'eq', value: 'done' } }, 'status', props),
    true,
  );
  assert.equal(
    cellChangesOrder({ filter: { propertyId: 'notes', op: 'is_not_empty' } }, 'status', props),
    false,
  );
  assert.equal(
    cellChangesOrder(
      {
        filter: {
          and: [
            { propertyId: 'notes', op: 'is_not_empty' },
            { or: [{ propertyId: 'status', op: 'eq', value: 'done' }] },
          ],
        },
      },
      'status',
      props,
    ),
    true,
  );
  assert.equal(
    cellChangesOrder(
      {
        filter: {
          and: [
            { propertyId: 'notes', op: 'is_not_empty' },
            { or: [{ propertyId: 'createdAt', op: 'is_not_empty' }] },
          ],
        },
      },
      'status',
      props,
    ),
    false,
  );
});

test('cellChangesOrder is true when a sort or filter names a server-computed property', () => {
  for (const id of ['formula', 'rollup', 'editedAt', 'editedBy']) {
    assert.equal(
      cellChangesOrder({ sorts: [{ propertyId: id, direction: 'asc' }] }, 'notes', props),
      true,
      `sort on ${id}`,
    );
    assert.equal(
      cellChangesOrder({ filter: { propertyId: id, op: 'is_not_empty' } }, 'notes', props),
      true,
      `filter on ${id}`,
    );
  }
});

test('movedRow follows a row id across reorders and returns null when it is gone', () => {
  const before = ['a', 'b', 'c'];
  assert.equal(movedRow(0, before, ['a', 'b', 'c']), 0);
  assert.equal(movedRow(0, before, ['c', 'b', 'a']), 2);
  assert.equal(movedRow(1, before, ['c', 'a']), null);
  assert.equal(movedRow(-1, before, ['a', 'b', 'c']), null);
  assert.equal(movedRow(5, before, ['a', 'b', 'c']), null);
});

test('OrderAsks asks once after saves finish and never while editing', () => {
  let asks = 0;
  let cancels = 0;
  const order = new OrderAsks(
    () => { asks++; },
    () => { cancels++; },
  );

  order.editing(false);
  order.saved(false);
  order.failed();
  order.answered(undefined);
  assert.equal(asks, 0);

  order.saving();
  order.saved(false);
  assert.equal(asks, 0);

  order.saving();
  order.saving();
  order.saved(true);
  assert.equal(asks, 0, 'second save is still running');
  order.saved(false);
  assert.equal(asks, 1);

  order.editing(true);
  order.saving();
  order.saved(true);
  assert.equal(asks, 1, 'still editing');
  order.editing(false);
  assert.equal(asks, 2);
  order.editing(false);
  assert.equal(asks, 2, 'asking cleared what was due');
  assert.equal(cancels, 0);
});

test('OrderAsks cancels an in-flight re-read when a new save starts and asks again afterwards', () => {
  let asks = 0;
  let cancels = 0;
  const order = new OrderAsks(
    () => { asks++; },
    () => { cancels++; },
  );

  order.saving();
  order.saved(true);
  assert.equal(asks, 1);

  order.asking();
  order.saving();
  assert.equal(cancels, 1);
  order.saved(false);
  assert.equal(asks, 2, 'cancelled re-read is due again');

  order.asking();
  order.saving();
  assert.equal(cancels, 2);
  order.failed();
  assert.equal(asks, 3, 'failed save still triggers the cancelled re-read');

  order.answered(order.asking());
  assert.equal(asks, 3);
});

test('OrderAsks clear forgets what is due but keeps the count of running saves', () => {
  let asks = 0;
  const order = new OrderAsks(
    () => { asks++; },
    () => {},
  );

  order.saving();
  order.clear();
  order.saved(false);
  assert.equal(asks, 0);

  order.saving();
  order.saved(true);
  order.editing(true);
  assert.equal(asks, 1);

  order.saving();
  order.saved(true);
  order.clear();
  order.editing(false);
  assert.equal(asks, 1, 'clear forgot what was due');

  order.saving();
  order.clear();
  order.saving();
  order.saved(true);
  assert.equal(asks, 1, 'first save count was kept across clear');
  order.saved(false);
  assert.equal(asks, 2);
});

test('a cancelled re-read that ends late does not pass for the one after it', () => {
  let cancels = 0;
  const order = new OrderAsks(
    () => {},
    () => { cancels++; },
  );
  const first = order.asking();
  order.saving();
  order.saved(false);
  const second = order.asking();
  assert.equal(cancels, 1);

  order.answered(first);
  order.saving();
  assert.equal(cancels, 2, 'the second one is still under way, so a save cancels it');
  order.answered(second);
});
