import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  insertAtHead,
  insertAfter,
  removeBlock,
  moveBlock,
  orderedChildren,
  isConsistent,
  type Block,
  type BlockType,
  type Blocks,
} from './blocks.ts';

const b = (id: string, parentId: string | null = null, type: BlockType = 'text'): Block =>
  ({ id, parentId, prevId: null, nextId: null, type });

test('insertAtHead reverses order (LIFO at head)', () => {
  let m: Blocks = {};
  m = insertAtHead(m, b('a'), null);
  m = insertAtHead(m, b('b'), null);
  m = insertAtHead(m, b('c'), null);
  assert.deepEqual(orderedChildren(m, null), ['c', 'b', 'a']);
});

test('insertAfter places the block in the right position', () => {
  let m: Blocks = {};
  m = insertAtHead(m, b('a'), null);
  m = insertAtHead(m, b('b'), null); // [b, a]
  m = insertAfter(m, b('x'), 'a');    // [b, a, x]
  assert.deepEqual(orderedChildren(m, null), ['b', 'a', 'x']);
});

test('removeBlock relinks neighbours and drops the block', () => {
  let m: Blocks = {};
  m = insertAtHead(m, b('a'), null);
  m = insertAfter(m, b('b'), 'a');
  m = insertAfter(m, b('c'), 'b');    // [a, b, c]
  m = removeBlock(m, 'b');
  assert.deepEqual(orderedChildren(m, null), ['a', 'c']);
  assert.equal(m['a'].nextId, 'c');
  assert.equal(m['c'].prevId, 'a');
  assert.equal('b' in m, false);
});

test('moveBlock reorders without duplication or loss', () => {
  let m: Blocks = {};
  m = insertAtHead(m, b('a'), null);
  m = insertAfter(m, b('b'), 'a');
  m = insertAfter(m, b('c'), 'b');    // [a, b, c]
  m = moveBlock(m, 'c', 'a');          // -> [a, c, b]
  assert.deepEqual(orderedChildren(m, null), ['a', 'c', 'b']);
  assert.equal(orderedChildren(m, null).length, 3);
});

test('child groups are isolated by parentId', () => {
  let m: Blocks = {};
  m = insertAtHead(m, b('top1'), null);
  m = insertAtHead(m, b('k1'), 'top1');
  m = insertAtHead(m, b('k2'), 'top1');
  assert.deepEqual(orderedChildren(m, null), ['top1']);
  assert.deepEqual(orderedChildren(m, 'top1'), ['k2', 'k1']);
});

test('isConsistent flags a broken pointer (sabotage the guard)', () => {
  let m: Blocks = {};
  m = insertAtHead(m, b('a'), null);
  m = insertAfter(m, b('b'), 'a');     // [a, b]
  assert.equal(isConsistent(m), true);
  const bad = structuredClone(m);
  bad['a'].nextId = null;              // break: a no longer links to b
  assert.equal(isConsistent(bad), false);
});
