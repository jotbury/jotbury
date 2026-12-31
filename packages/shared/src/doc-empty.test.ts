import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isDocJsonEmpty } from './doc-empty.ts';

const p = (text?: string) => ({ type: 'paragraph', ...(text === undefined ? {} : { content: [{ type: 'text', text }] }) });

test('null, undefined, non-doc and content-less docs are empty', () => {
  assert.equal(isDocJsonEmpty(null), true);
  assert.equal(isDocJsonEmpty(undefined), true);
  assert.equal(isDocJsonEmpty({ type: 'doc' }), true);
  assert.equal(isDocJsonEmpty({ type: 'doc', content: [] }), true);
});

test('a doc whose only content is one empty paragraph is empty', () => {
  assert.equal(isDocJsonEmpty({ type: 'doc', content: [p()] }), true);
  assert.equal(isDocJsonEmpty({ type: 'doc', content: [{ type: 'paragraph', content: [] }] }), true);
  assert.equal(isDocJsonEmpty({ type: 'doc', content: [p('')] }), true);
});

test('several empty paragraphs are still empty', () => {
  assert.equal(isDocJsonEmpty({ type: 'doc', content: [p(), p()] }), true);
});

test('any text makes the doc non-empty', () => {
  assert.equal(isDocJsonEmpty({ type: 'doc', content: [p('hi')] }), false);
  assert.equal(isDocJsonEmpty({ type: 'doc', content: [p(), p('x')] }), false);
});

test('any non-paragraph block makes the doc non-empty', () => {
  assert.equal(isDocJsonEmpty({ type: 'doc', content: [{ type: 'heading' }] }), false);
  assert.equal(isDocJsonEmpty({ type: 'doc', content: [{ type: 'table' }] }), false);
});

test('a paragraph holding a non-text inline (image, hard break, page link) is non-empty', () => {
  assert.equal(isDocJsonEmpty({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'image' }] }] }), false);
});

test('a text node without a text value counts as empty', () => {
  assert.equal(isDocJsonEmpty({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text' }] }] }), true);
});
