import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractDocText } from './search-text.ts';

test('extractDocText joins text across paragraphs and preserves inline runs', () => {
  const doc = {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'Hello ' },
          { type: 'text', text: 'bold', marks: [{ type: 'bold' }] },
          { type: 'text', text: 'world' },
        ],
      },
      {
        type: 'paragraph',
        content: [{ type: 'text', text: 'Second paragraph' }],
      },
    ],
  };

  assert.equal(extractDocText(doc), 'Hello boldworld Second paragraph');
});

test('extractDocText handles nested lists and tables', () => {
  const doc = {
    type: 'doc',
    content: [
      {
        type: 'bulletList',
        content: [
          {
            type: 'listItem',
            content: [
              { type: 'paragraph', content: [{ type: 'text', text: 'Outer item' }] },
              {
                type: 'bulletList',
                content: [
                  {
                    type: 'listItem',
                    content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Inner item' }] }],
                  },
                ],
              },
            ],
          },
        ],
      },
      {
        type: 'table',
        content: [
          {
            type: 'tableRow',
            content: [
              { type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Name' }] }] },
              { type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Role' }] }] },
            ],
          },
          {
            type: 'tableRow',
            content: [
              { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Alice' }] }] },
              { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Owner' }] }] },
            ],
          },
        ],
      },
    ],
  };

  assert.equal(extractDocText(doc), 'Outer item Inner item Name Role Alice Owner');
});

test('extractDocText handles hardBreak and JSON string input', () => {
  const doc = {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'Line one' },
          { type: 'hardBreak' },
          { type: 'text', text: 'Line two' },
        ],
      },
    ],
  };

  assert.equal(extractDocText(doc), 'Line one Line two');
  assert.equal(extractDocText(JSON.stringify(doc)), 'Line one Line two');
});

test('extractDocText survives a 100-level depth bomb without throwing', () => {
  let node: Record<string, unknown> = { type: 'text', text: 'deepest' };
  for (let i = 0; i < 100; i++) {
    node = { type: 'blockquote', content: [node] };
  }
  const doc = {
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'shallow' }] },
      node,
    ],
  };

  const result = extractDocText(doc);
  assert.equal(result, 'shallow');
});

test('extractDocText truncates huge documents to maxChars', () => {
  const bigChunk = 'a'.repeat(5000);
  const doc = {
    type: 'doc',
    content: Array.from({ length: 10 }, () => ({
      type: 'paragraph',
      content: [{ type: 'text', text: bigChunk }],
    })),
  };

  const defaultOut = extractDocText(doc);
  assert.ok(defaultOut.length <= 20_000, 'default limit caps at 20000 chars');
  assert.ok(defaultOut.length > 0);

  const smallOut = extractDocText(doc, 100);
  assert.equal(smallOut.length, 100);
});

test('extractDocText never throws on malformed or hostile inputs', () => {
  assert.equal(extractDocText(null), '');
  assert.equal(extractDocText(undefined), '');
  assert.equal(extractDocText(42), '');
  assert.equal(extractDocText('{broken json'), '');
  assert.equal(extractDocText({ type: 'doc', content: [{ type: 'text', text: 'ok' }] }, 0), '');
  assert.equal(extractDocText({ type: 'doc', content: [{ type: 'text', text: 'ok' }] }, -5), '');

  const hostile = new Proxy(
    {},
    {
      get() {
        throw new Error('boom');
      },
    },
  );
  assert.equal(extractDocText(hostile), '');
});

test('extractDocText reads a bare list of blocks, and stops when the space between two of them reaches the limit', () => {
  const p = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });
  const blocks = [p('abc'), p('def')];
  assert.equal(extractDocText(blocks), 'abc def');
  assert.equal(extractDocText(blocks, 5), 'abc d');
  assert.equal(extractDocText(blocks, 4), 'abc');
});
