import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { JSONContent } from '@tiptap/core';
import { listBlocks, type MarkdownListItem } from '../src/io/markdown-list.ts';

const p = (text = ''): JSONContent => ({ type: 'paragraph', content: text ? [{ type: 'text', text }] : [] });
const h = (text: string): JSONContent => ({ type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text }] });
const item = (...blocks: JSONContent[]): MarkdownListItem => ({ task: false, checked: false, blocks });
const todo = (...blocks: JSONContent[]): MarkdownListItem => ({ task: true, checked: false, blocks });
const done = (...blocks: JSONContent[]): MarkdownListItem => ({ task: true, checked: true, blocks });

/** The blocks as one line; to-dos with their tick and indent, numbered lists with their first number. */
function show(blocks: JSONContent[]): string {
  return blocks
    .map(({ type, text, attrs, content = [] }) => {
      if (type === 'text') return text;
      const more = type === 'taskItem' ? `[${attrs!.checked ? 'x' : ' '}]${attrs!.indent ?? ''}` : type === 'orderedList' ? attrs!.start : '';
      return `${type}${more}(${show(content)})`;
    })
    .join(' ');
}

test('a plain list is one list', () => {
  assert.equal(show(listBlocks([item(p('a')), item(p('b'), p('more'))], null)), 'bulletList(listItem(paragraph(a)) listItem(paragraph(b) paragraph(more)))');
  assert.equal(show(listBlocks([item(p('a')), item(p('b'))], 7)), 'orderedList7(listItem(paragraph(a)) listItem(paragraph(b)))');
  assert.deepEqual(listBlocks([], null), []);
});

test('an item that does not start with a line of text gets an empty one', () => {
  assert.equal(show(listBlocks([item(h('big'), p('small')), item()], null)), 'bulletList(listItem(paragraph() heading(big) paragraph(small)) listItem(paragraph()))');
});

test('to-dos: ticked or not, empty, with more than one line', () => {
  assert.equal(
    show(listBlocks([todo(p('a')), done(p('b'), { type: 'paragraph' }, p('c')), todo()], null)),
    'taskList(taskItem[ ](a) taskItem[x](b hardBreak() hardBreak() c) taskItem[ ]())',
  );
});

test('to-dos inside a to-do come next, indented, up to the limit', () => {
  let inner = listBlocks([done(p('5'))], null);
  for (const text of ['4', '3', '2', '1', '0']) inner = listBlocks([todo(p(text), ...inner)], null);
  assert.equal(show(inner), 'taskList(taskItem[ ](0) taskItem[ ]1(1) taskItem[ ]2(2) taskItem[ ]3(3) taskItem[ ]4(4) taskItem[x]4(5))');
  assert.equal(show(listBlocks([todo(p('a'), ...listBlocks([todo(p('b'))], null)), todo(p('c'))], null)), 'taskList(taskItem[ ](a) taskItem[ ]1(b) taskItem[ ](c))');
});

test('any other block inside a to-do follows it, and the list goes on below', () => {
  const inside = listBlocks([item(p('b'))], null);
  assert.equal(
    show(listBlocks([todo(p('a'), ...inside, p('c')), todo(h('d')), item(p('e'))], null)),
    'taskList(taskItem[ ](a)) bulletList(listItem(paragraph(b))) paragraph(c) taskList(taskItem[ ]()) heading(d) bulletList(listItem(paragraph(e)))',
  );
  // The item after it is not taken into the list that was inside.
  assert.equal(show(listBlocks([todo(p('a'), ...inside), item(p('c'))], null)), 'taskList(taskItem[ ](a)) bulletList(listItem(paragraph(b))) bulletList(listItem(paragraph(c)))');
});

test('items with a box between items without one are to-dos, and the numbers go on', () => {
  assert.equal(
    show(listBlocks([item(p('a')), done(p('b')), item(p('c')), item(p('d'))], 3)),
    'orderedList3(listItem(paragraph(a))) taskList(taskItem[x](b)) orderedList5(listItem(paragraph(c)) listItem(paragraph(d)))',
  );
});
