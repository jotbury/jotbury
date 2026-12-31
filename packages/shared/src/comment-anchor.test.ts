import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  MAX_ANCHOR_QUOTE_LENGTH,
  findAllPlainTextOccurrences,
  findQuoteInBlocks,
  findQuoteInRuns,
  isValidAnchorSelection,
  mapPlainOffsetToDocPos,
  normalizeAnchorQuote,
} from './comment-anchor.ts';

test('normalizeAnchorQuote trims and enforces 1..300 chars without control chars', () => {
  assert.equal(normalizeAnchorQuote('   '), null);
  assert.equal(normalizeAnchorQuote('  hello world  '), 'hello world');
  assert.equal(normalizeAnchorQuote('a'.repeat(MAX_ANCHOR_QUOTE_LENGTH)), 'a'.repeat(MAX_ANCHOR_QUOTE_LENGTH));
  assert.equal(normalizeAnchorQuote('a'.repeat(MAX_ANCHOR_QUOTE_LENGTH + 1)), null);
  assert.equal(normalizeAnchorQuote('hello\nworld'), null);
  assert.equal(normalizeAnchorQuote('hello\u0007world'), null);
});

test('isValidAnchorSelection requires non-empty single-block selection within 1..300 chars', () => {
  assert.equal(
    isValidAnchorSelection({ empty: true, topLevelStartIndex: 0, topLevelEndIndex: 0, text: 'hi' }),
    false,
  );
  assert.equal(
    isValidAnchorSelection({ empty: false, topLevelStartIndex: -1, topLevelEndIndex: -1, text: 'hi' }),
    false,
  );
  assert.equal(
    isValidAnchorSelection({ empty: false, topLevelStartIndex: 0, topLevelEndIndex: 1, text: 'hi' }),
    false,
  );
  assert.equal(
    isValidAnchorSelection({ empty: false, topLevelStartIndex: 2, topLevelEndIndex: 2, text: '   ' }),
    false,
  );
  assert.equal(
    isValidAnchorSelection({ empty: false, topLevelStartIndex: 2, topLevelEndIndex: 2, text: 'new pricing page' }),
    true,
  );
});

test('findAllPlainTextOccurrences returns all non-overlapping matches', () => {
  assert.deepEqual(findAllPlainTextOccurrences('', 'abc'), []);
  assert.deepEqual(findAllPlainTextOccurrences('abc', ''), []);
  assert.deepEqual(findAllPlainTextOccurrences('hello world', 'xyz'), []);
  assert.deepEqual(findAllPlainTextOccurrences('aba aba aba', 'aba'), [
    { start: 0, end: 3 },
    { start: 4, end: 7 },
    { start: 8, end: 11 },
  ]);
  assert.deepEqual(findAllPlainTextOccurrences('aaaa', 'aa'), [
    { start: 0, end: 2 },
    { start: 2, end: 4 },
  ]);
});

test('mapPlainOffsetToDocPos maps start and end offsets across runs', () => {
  assert.equal(mapPlainOffsetToDocPos([], 0), null);
  const runs = [
    { text: 'new ', from: 20 },
    { text: 'pricing', from: 24 },
    { text: ' page', from: 31 },
  ];
  assert.equal(mapPlainOffsetToDocPos(runs, -1), null);
  assert.equal(mapPlainOffsetToDocPos(runs, 0, false), 20);
  assert.equal(mapPlainOffsetToDocPos(runs, 4, false), 24);
  assert.equal(mapPlainOffsetToDocPos(runs, 4, true), 24);
  assert.equal(mapPlainOffsetToDocPos(runs, 16, true), 36);
  assert.equal(mapPlainOffsetToDocPos(runs, 17, true), null);
});

test('findQuoteInRuns matches across overlapping marks and picks first occurrence', () => {
  assert.equal(findQuoteInRuns([], 'test'), null);
  const runs = [
    { text: 'We should ship the ', from: 1 },
    { text: 'new ', from: 20 },
    { text: 'pricing', from: 24 },
    { text: ' page on Monday, ', from: 31 },
    { text: 'new pricing page', from: 50 },
  ];
  assert.deepEqual(findQuoteInRuns(runs, 'new pricing page'), { from: 20, to: 36 });
  assert.equal(findQuoteInRuns(runs, 'missing text'), null);
  assert.equal(findQuoteInRuns(runs, ''), null);
});

test('findQuoteInBlocks searches blocks in order and returns first match', () => {
  const blocks = [
    [{ text: 'First paragraph.', from: 1 }],
    [
      { text: 'Second ', from: 20 },
      { text: 'paragraph', from: 27 },
      { text: '.', from: 36 },
    ],
    [{ text: 'Second paragraph again.', from: 40 }],
  ];
  assert.deepEqual(findQuoteInBlocks(blocks, 'Second paragraph'), { from: 20, to: 36 });
  assert.equal(findQuoteInBlocks(blocks, 'Third paragraph'), null);
});
