import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DELETED_USER_NAME } from './deleted-user.ts';

test('deleted accounts display as "Deleted user"', () => {
  assert.equal(DELETED_USER_NAME, 'Deleted user');
});
