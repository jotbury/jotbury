import assert from 'node:assert/strict';
import { test } from 'node:test';
import { looksLikeMarkdown } from './paste-markdown.ts';

test('looksLikeMarkdown rejects empty, tiny, oversized, plain text, and lone URLs', () => {
  assert.equal(looksLikeMarkdown(''), false);
  assert.equal(looksLikeMarkdown('   \n  '), false);
  assert.equal(looksLikeMarkdown('a'), false);
  assert.equal(looksLikeMarkdown('  a  '), false);
  assert.equal(looksLikeMarkdown('a'.repeat(200_001)), false);
  assert.equal(looksLikeMarkdown('Just a plain sentence.'), false);
  assert.equal(looksLikeMarkdown('well - maybe'), false);
  assert.equal(looksLikeMarkdown('https://example.com/page'), false);
  assert.equal(looksLikeMarkdown('http://example.com'), false);
});

test('looksLikeMarkdown accepts headings, tasks, tables, and paired fences', () => {
  assert.equal(looksLikeMarkdown('# Heading'), true);
  assert.equal(looksLikeMarkdown('###### Deep heading'), true);
  assert.equal(looksLikeMarkdown('- [ ] buy milk'), true);
  assert.equal(looksLikeMarkdown('  * [X] done'), true);
  assert.equal(looksLikeMarkdown('| Col A | Col B |\n| --- | :---: |'), true);
  assert.equal(looksLikeMarkdown('--- | ---'), true);
  assert.equal(looksLikeMarkdown('```ts\nconst x = 1;\n```'), true);
  assert.equal(looksLikeMarkdown('```'), false);
});

test('looksLikeMarkdown requires at least two block lines for lists and quotes without inline signals', () => {
  assert.equal(looksLikeMarkdown('1. is the loneliest number'), false);
  assert.equal(looksLikeMarkdown('- single bullet'), false);
  assert.equal(looksLikeMarkdown('> single quote'), false);
  assert.equal(looksLikeMarkdown('- first\n- second'), true);
  assert.equal(looksLikeMarkdown('1. first\n2) second'), true);
  assert.equal(looksLikeMarkdown('> line one\n> line two'), true);
});

test('looksLikeMarkdown checks inline signals and block+inline combinations', () => {
  assert.equal(looksLikeMarkdown('**bold**'), false);
  assert.equal(looksLikeMarkdown('`code`'), false);
  assert.equal(looksLikeMarkdown('[link](https://example.com)'), false);
  assert.equal(looksLikeMarkdown('~~strike~~'), false);

  assert.equal(looksLikeMarkdown('**bold** and `code`'), true);
  assert.equal(looksLikeMarkdown('[link](http://example.com) and ~~strike~~'), true);
  assert.equal(looksLikeMarkdown('https://example.com\n**bold** and `code`'), true);

  assert.equal(looksLikeMarkdown('- item with **bold**'), true);
  assert.equal(looksLikeMarkdown('> quote with `code`'), true);
  assert.equal(looksLikeMarkdown('1. see [docs](https://example.com)'), true);
});
