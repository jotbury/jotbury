import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildSearchQueryOptions,
  buildSearchQueryParams,
  hasActiveSearchFilters,
  toggleKindFilter,
} from './search-filters.ts';

test('toggleKindFilter toggles active kind off and switches between page and row', () => {
  assert.equal(toggleKindFilter(undefined, 'page'), 'page');
  assert.equal(toggleKindFilter('page', 'page'), undefined);
  assert.equal(toggleKindFilter('row', 'page'), 'page');
  assert.equal(toggleKindFilter('page', 'row'), 'row');
  assert.equal(toggleKindFilter('row', 'row'), undefined);
});

test('buildSearchQueryOptions omits unset or blank fields and normalizes valid ones', () => {
  assert.deepEqual(buildSearchQueryOptions({}), {});
  assert.deepEqual(
    buildSearchQueryOptions({
      kind: 'page',
      createdBy: '  user-1  ',
      teamspaceId: '  ts-1  ',
      editedWithinDays: 7,
    }),
    {
      kind: 'page',
      createdBy: 'user-1',
      teamspaceId: 'ts-1',
      editedWithinDays: 7,
    },
  );
  assert.deepEqual(
    buildSearchQueryOptions({
      kind: 'row',
      createdBy: '   ',
      teamspaceId: '',
      editedWithinDays: 0 as never,
    }),
    { kind: 'row' },
  );
});

test('hasActiveSearchFilters reports whether any filter is active', () => {
  assert.equal(hasActiveSearchFilters({}), false);
  assert.equal(hasActiveSearchFilters({ createdBy: '  ' }), false);
  assert.equal(hasActiveSearchFilters({ kind: 'page' }), true);
  assert.equal(hasActiveSearchFilters({ createdBy: 'u1' }), true);
  assert.equal(hasActiveSearchFilters({ teamspaceId: 't1' }), true);
  assert.equal(hasActiveSearchFilters({ editedWithinDays: 30 }), true);
});

test('buildSearchQueryParams serializes workspaceId, trimmed q, limit, and active filters', () => {
  const empty = buildSearchQueryParams('ws-1', '  pricing  ', {});
  assert.equal(empty.toString(), 'workspaceId=ws-1&q=pricing');

  const full = buildSearchQueryParams(
    'ws-1',
    'pricing',
    {
      kind: 'row',
      createdBy: 'u-1',
      teamspaceId: 'ts-2',
      editedWithinDays: 1,
    },
    50,
  );
  assert.equal(
    full.toString(),
    'workspaceId=ws-1&q=pricing&limit=50&kind=row&createdBy=u-1&teamspaceId=ts-2&editedWithinDays=1',
  );

  const invalidLimit = buildSearchQueryParams('ws-1', 'test', {}, -5);
  assert.equal(invalidLimit.toString(), 'workspaceId=ws-1&q=test');
});
