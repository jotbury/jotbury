import assert from 'node:assert/strict';
import { test } from 'node:test';
import { INLINE_ATOM, shouldCloseSlashOnSpace, slashItemMatches, slashQuery } from './slash-query.ts';

test('slashItemMatches matches empty query, label substring with spaces, and keyword prefix', () => {
  assert.equal(slashItemMatches('Board view', ['board', 'kanban'], ''), true);
  assert.equal(slashItemMatches('Board view', ['board', 'kanban'], 'board view'), true);
  assert.equal(slashItemMatches('Board view', ['board', 'kanban'], 'BOARD '), true);
  assert.equal(slashItemMatches('Board view', ['board', 'kanban'], 'kan'), true);
  assert.equal(slashItemMatches('Board view', ['board', 'kanban'], 'xyz'), false);
});

test('shouldCloseSlashOnSpace closes on leading space or trailing space with no matches', () => {
  assert.equal(shouldCloseSlashOnSpace(' ', false), true);
  assert.equal(shouldCloseSlashOnSpace(' ', true), true);
  assert.equal(shouldCloseSlashOnSpace('board ', true), false);
  assert.equal(shouldCloseSlashOnSpace('xyz', false), false);
  assert.equal(shouldCloseSlashOnSpace('xyz ', false), true);
});

test('slashQuery finds the query and counts only the "/" and what was typed after it', () => {
  assert.deepEqual(slashQuery('/'), { query: '', length: 1 });
  assert.deepEqual(slashQuery('/to-do'), { query: 'to-do', length: 6 });
  assert.deepEqual(slashQuery('/board view'), { query: 'board view', length: 11 });
});

test('slashQuery: an element that is not text before the "/" is left out of the count, inside the query it ends the query', () => {
  assert.deepEqual(slashQuery(`${INLINE_ATOM}${INLINE_ATOM}/to`), { query: 'to', length: 3 });
  assert.equal(slashQuery(`/to${INLINE_ATOM}do`), null);
});

test('slashQuery: no query without a "/" at the start of the line, or when it is too long', () => {
  for (const line of ['', 'milk', 'milk /', ' /', INLINE_ATOM, `milk${INLINE_ATOM}/`]) assert.equal(slashQuery(line), null, line);
  assert.equal(slashQuery(`/${'a'.repeat(30)}`)?.length, 31);
  assert.equal(slashQuery(`/${'a'.repeat(31)}`), null);
});
