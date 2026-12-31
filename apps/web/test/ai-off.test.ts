import test from 'node:test';
import assert from 'node:assert/strict';
import { aiAllowed, readAiOff } from '../src/ai-off.ts';

test('AI is off only when the answer of /auth/me says so', async () => {
  assert.equal(await readAiOff(Promise.resolve({ aiOff: true })), true);
  assert.equal(await readAiOff(Promise.resolve({})), false);
  assert.equal(await readAiOff(Promise.resolve({ aiOff: false })), false);
  assert.equal(await readAiOff(Promise.reject(new Error('no answer'))), false, 'not known is not off');
});

test('with AI off the slash menu has no entry into it, and all others', () => {
  for (const id of ['askAi', 'ai-improve', 'ai-fix', 'ai-simplify']) {
    assert.equal(aiAllowed(id, true), false, id);
    assert.equal(aiAllowed(id, false), true, id);
  }
  for (const id of ['paragraph', 'image', 'table']) assert.equal(aiAllowed(id, true), true, id);
});
