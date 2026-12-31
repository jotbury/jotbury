import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_TODO_INDENT, clampTodoIndent } from './todo-indent.ts';

test('MAX_TODO_INDENT is 4', () => {
  assert.equal(MAX_TODO_INDENT, 4);
});

test('clampTodoIndent returns 0 for non-numbers and non-finite numbers', () => {
  assert.equal(clampTodoIndent(undefined), 0);
  assert.equal(clampTodoIndent(null), 0);
  assert.equal(clampTodoIndent('2'), 0);
  assert.equal(clampTodoIndent(Number.NaN), 0);
  assert.equal(clampTodoIndent(Number.POSITIVE_INFINITY), 0);
  assert.equal(clampTodoIndent(Number.NEGATIVE_INFINITY), 0);
});

test('clampTodoIndent rounds and clamps to 0..4', () => {
  assert.equal(clampTodoIndent(-3), 0);
  assert.equal(clampTodoIndent(-0.1), 0);
  assert.equal(clampTodoIndent(0), 0);
  assert.equal(clampTodoIndent(1), 1);
  assert.equal(clampTodoIndent(1.6), 2);
  assert.equal(clampTodoIndent(2.4), 2);
  assert.equal(clampTodoIndent(4), 4);
  assert.equal(clampTodoIndent(9), 4);
});
