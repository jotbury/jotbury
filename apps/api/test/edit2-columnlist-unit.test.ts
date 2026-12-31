// Unit test for the columnList / column sanitisers of the edit2 stream, called directly with a stub of the
// helpers the document sanitiser hands them. A column that arrives without a `content` array (a shape the real
// sanitiser never produces, because `column` always fills its content) must still fold to an empty column.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import sanitizers from '../src/blocks/streams/edit2.ts';

function helpers(content: unknown[] | undefined) {
  return {
    clampInt: (v: unknown, _min: number, _max: number, fallback: number) => (typeof v === 'number' ? v : fallback),
    UUID_RE: /^$/,
    children: () => (content === undefined ? {} : { content }),
    addChild: (child: { type: string }) => child,
  };
}

const columnList = sanitizers.nodes.columnList;

test('columnList keeps columns that have no content array as empty columns', () => {
  const out = columnList({}, helpers([{ type: 'column' }, { type: 'column', content: [{ type: 'paragraph' }] }]));
  assert.deepEqual(out, {
    type: 'columnList',
    content: [{ type: 'column', content: [] }, { type: 'column', content: [{ type: 'paragraph' }] }],
  });
});

test('columnList drops fewer than two real columns, ignores stray children and keeps four', () => {
  assert.equal(columnList({}, helpers(undefined)), null);
  assert.equal(columnList({}, helpers([{ type: 'column' }, { type: 'paragraph' }, null, [], 'x'])), null);
  const three = columnList(
    {},
    helpers([{ type: 'column' }, 'junk', { type: 'column', content: ['a'] }, { type: 'column', content: ['b'] }, { type: 'column', content: ['c'] }]),
  );
  assert.deepEqual(three, {
    type: 'columnList',
    // Stored layouts keep up to five columns (MAX_STORED_COLUMNS); only new layouts are limited to three.
    content: [
      { type: 'column', content: [] },
      { type: 'column', content: ['a'] },
      { type: 'column', content: ['b'] },
      { type: 'column', content: ['c'] },
    ],
  });
});
