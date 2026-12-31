import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commitPageTitle, sanitizePageTitle } from './page-title.ts';

test('sanitizePageTitle replaces CR/LF runs with spaces', () => {
  assert.equal(sanitizePageTitle('Hello'), 'Hello');
  assert.equal(sanitizePageTitle('Hello\nWorld'), 'Hello World');
  assert.equal(sanitizePageTitle('Hello\r\n\nWorld'), 'Hello World');
  assert.equal(sanitizePageTitle('  Keep spaces  '), '  Keep spaces  ');
});

test('commitPageTitle strips newlines and trims outer whitespace', () => {
  assert.equal(commitPageTitle('  Hello\nWorld  '), 'Hello World');
  assert.equal(commitPageTitle('\n\r'), '');
});
