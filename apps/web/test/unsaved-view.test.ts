import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { UnsavedView, ViewConfig } from '@jotbury/shared';
import { asksTheSame, settingsOf, stillUnsaved } from '../src/databases/unsaved-view.ts';

const red = { propertyId: 'team', op: 'eq', value: 'red' } as const;
const big = { propertyId: 'size', op: 'gt', value: 3 } as const;
const up = [{ propertyId: 'size', direction: 'asc' as const }];
const down = [{ propertyId: 'size', direction: 'desc' as const }];

test('what differs from the saved filter and sorts is unsaved, each by itself', () => {
  const saved: ViewConfig = { v: 1, filter: red, sorts: up };
  assert.deepEqual(stillUnsaved(saved, { filter: big, sorts: down }), { filter: big, sorts: down });
  assert.deepEqual(stillUnsaved(saved, { filter: big, sorts: up }), { filter: big });
  assert.deepEqual(stillUnsaved(saved, { sorts: [] }), { sorts: [] });
  assert.deepEqual(stillUnsaved(saved, { filter: null }), { filter: null }, 'taking the filter away is a change as well');
  assert.equal(stillUnsaved(saved, { filter: red, sorts: up }), null);
  for (const nothing of [null, undefined, {}]) assert.equal(stillUnsaved(saved, nothing), null);
});

test('no filter is no filter, however it is written', () => {
  for (const saved of [{ v: 1 }, { v: 1, filter: null, sorts: [] }] as ViewConfig[]) {
    assert.equal(stillUnsaved(saved, { filter: null, sorts: [] }), null);
    assert.deepEqual(stillUnsaved(saved, { filter: red }), { filter: red });
  }
});

test('the same filter written in another way is the same: other order of keys, the group that the editor puts around one condition', () => {
  const saved = (filter: unknown) => ({ v: 1, filter }) as ViewConfig;
  const same = (a: unknown, b: unknown) => stillUnsaved(saved(a), { filter: b } as UnsavedView) === null;
  assert.ok(same(red, { value: 'red', op: 'eq', propertyId: 'team' }));
  assert.ok(same(red, { and: [red] }));
  assert.ok(!same({ or: [{ and: [red] }, big] }, { or: [red, big] }), 'a group that somebody has made or taken away can be saved');
  assert.ok(!same({ or: [red, big] }, { and: [red, big] }));
  assert.ok(!same({ and: [red, big] }, { and: [big, red] }));
  assert.ok(!same(red, { ...red, value: { $me: true } }));
  assert.ok(same({ ...red, value: { offsetDays: 1, $today: true } }, { ...red, value: { $today: true, offsetDays: 1 } }));
});

test('two views ask for the same rows when both their filter and their sorts are the same', () => {
  assert.ok(asksTheSame({ filter: red, sorts: up }, { filter: { and: [red] }, sorts: up }));
  assert.ok(!asksTheSame({ filter: red, sorts: up }, { filter: big, sorts: up }));
  assert.ok(!asksTheSame({ filter: red, sorts: up }, { filter: red }));
  assert.ok(asksTheSame({ filter: red }, { filter: red, sorts: [] }), 'no sorts and an empty list of sorts are the same');
});

test('the other settings are saved without the filter and the sorts', () => {
  assert.deepEqual(settingsOf({ v: 1, filter: red, sorts: up, wrapCells: true, groupBy: null }), { wrapCells: true, groupBy: null });
});
