import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canOpenShare } from './share-access.ts';

const shared = { link: { id: 'l' }, grants: [] };
const granted = { link: null, grants: [{}] };
const unshared = { link: null, grants: [] };

test('manager roles can always open Share', () => {
  for (const r of [undefined, 'owner', 'admin', 'editor'] as const) {
    assert.equal(canOpenShare(r, null), true);
    assert.equal(canOpenShare(r, unshared), true);
  }
});

test('viewer and commenter only when a link or grant exists', () => {
  for (const r of ['viewer', 'commenter'] as const) {
    assert.equal(canOpenShare(r, shared), true);
    assert.equal(canOpenShare(r, granted), true);
    assert.equal(canOpenShare(r, unshared), false);
  }
});

test('a failed access read fails closed for non-managers', () => {
  assert.equal(canOpenShare('viewer', null), false);
  assert.equal(canOpenShare('commenter', null), false);
});
