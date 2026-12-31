import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shouldPersist } from './persist-guard.ts';

test('shouldPersist skips a save whose serialized doc equals the last loaded/saved JSON', () => {
  const doc = JSON.stringify({ type: 'doc', content: [{ type: 'paragraph' }] });
  assert.equal(shouldPersist(doc, doc), false);
});

test('shouldPersist saves when the serialized doc differs from the last persisted JSON', () => {
  const a = JSON.stringify({ type: 'doc', content: [{ type: 'paragraph' }] });
  const b = JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x' }] }] });
  assert.equal(shouldPersist(b, a), true);
});

test('shouldPersist saves when nothing has been loaded or saved yet', () => {
  assert.equal(shouldPersist('{"type":"doc"}', null), true);
});

import { shouldPersistPath } from './persist-guard.ts';

const A = JSON.stringify({ type: 'doc', content: [{ type: 'paragraph' }] });
const B = JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x' }] }] });

test('every automatic path (autosave, flush, reconnect snapshot) skips a no-op save', () => {
  for (const path of ['autosave', 'flush', 'reconnect-snapshot'] as const) {
    assert.equal(shouldPersistPath(path, A, A), false, path);
    assert.equal(shouldPersistPath(path, B, A), true, path);
    assert.equal(shouldPersistPath(path, A, null), true, path);
  }
});

test('an explicit user "keep my version" force-save is never skipped', () => {
  assert.equal(shouldPersistPath('user-force', A, A), true);
  assert.equal(shouldPersistPath('user-force', B, A), true);
});
