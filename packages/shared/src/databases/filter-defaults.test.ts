import assert from 'node:assert/strict';
import { test } from 'node:test';
import { valuesDemandedBy } from './filter-defaults.ts';
import type { PropertyType } from './property-types.ts';
import type { FilterNode } from './schema.ts';

const types: Record<string, PropertyType> = {
  title: 'title', text: 'text', mail: 'email', count: 'number', done: 'checkbox', kind: 'select', stage: 'status', tags: 'multi_select',
  who: 'person', link: 'relation', day: 'date', made: 'created_time', by: 'created_by', id: 'autonumber', sum: 'formula', roll: 'rollup',
};
const properties = new Map(Object.entries(types).map(([id, type]) => [id, { type }]));
const leaf = (propertyId: string, op: string, value?: unknown) => ({ propertyId, op, value }) as FilterNode;
const demanded = (filter: FilterNode | undefined) => valuesDemandedBy(filter, properties);

test('a condition that only one value meets gives that value', () => {
  assert.deepEqual(demanded(leaf('title', 'eq', 'Plan')), { title: 'Plan' });
  assert.deepEqual(demanded(leaf('text', 'eq', 'in')), { text: 'in' });
  assert.deepEqual(demanded(leaf('mail', 'eq', 'a@example.com')), { mail: 'a@example.com' });
  assert.deepEqual(demanded(leaf('count', 'eq', 0)), { count: 0 });
  assert.deepEqual(demanded(leaf('done', 'eq', true)), { done: true });
  assert.deepEqual(demanded(leaf('done', 'eq', false)), { done: false });
  assert.deepEqual(demanded(leaf('kind', 'eq', 'a')), { kind: 'a' });
  assert.deepEqual(demanded(leaf('stage', 'in', ['a'])), { stage: 'a' });
  assert.deepEqual(demanded(leaf('tags', 'has_any', ['a'])), { tags: ['a'] });
  assert.deepEqual(demanded(leaf('who', 'has_any', ['u'])), { who: ['u'] });
  assert.deepEqual(demanded(leaf('link', 'has_any', ['r'])), { link: ['r'] });
  assert.deepEqual(demanded(leaf('day', 'eq', '2026-03-01')), { day: { start: '2026-03-01' } });
});

test('choices, negations, ranges and empty values give nothing', () => {
  assert.deepEqual(demanded(undefined), {});
  for (const node of [
    leaf('stage', 'in', ['a', 'b']), leaf('stage', 'in', []), leaf('stage', 'in', 'a'),
    leaf('who', 'has_any', ['u', 'v']), leaf('link', 'has_any', []), leaf('link', 'has_any', 'r'), leaf('who', 'has_none', ['u']),
    leaf('kind', 'ne', 'a'), leaf('done', 'ne', false), leaf('text', 'contains', 'in'), leaf('text', 'eq', ''), leaf('text', 'eq', null), leaf('text', 'eq'),
    leaf('count', 'gte', 3), leaf('count', 'lt', 3), leaf('day', 'before', '2026-03-01'), leaf('day', 'on_or_after', '2026-03-01'),
    leaf('text', 'is_empty'), leaf('text', 'is_not_empty'),
  ]) assert.deepEqual(demanded(node), {}, JSON.stringify(node));
});

test('values the app works out, and properties that are gone, are left alone', () => {
  for (const node of [leaf('made', 'eq', '2026-03-01'), leaf('by', 'eq', 'u'), leaf('by', 'in', ['u']), leaf('id', 'eq', 3), leaf('sum', 'eq', 3), leaf('roll', 'eq', 3), leaf('gone', 'eq', 'x')]) {
    assert.deepEqual(demanded(node), {}, JSON.stringify(node));
  }
});

test('"and" groups add up, also inside each other; an "or" group gives nothing, however small', () => {
  assert.deepEqual(demanded({ and: [leaf('done', 'eq', true), { and: [leaf('kind', 'eq', 'a')] }, leaf('count', 'gt', 1)] }), { done: true, kind: 'a' });
  assert.deepEqual(demanded({ or: [leaf('done', 'eq', true)] }), {});
  assert.deepEqual(demanded({ and: [leaf('done', 'eq', true), { or: [leaf('kind', 'eq', 'a'), { and: [leaf('text', 'eq', 'in')] }] }] }), { done: true });
  assert.deepEqual(demanded({ and: [] }), {});
});

test('two conditions that ask for different values give none, twice the same gives it once', () => {
  assert.deepEqual(demanded({ and: [leaf('kind', 'eq', 'a'), leaf('kind', 'eq', 'b'), leaf('kind', 'eq', 'a'), leaf('done', 'eq', true)] }), { done: true });
  assert.deepEqual(demanded({ and: [leaf('who', 'has_any', ['u']), leaf('who', 'has_any', ['u'])] }), { who: ['u'] });
  assert.deepEqual(demanded({ and: [leaf('kind', 'eq', 'a'), leaf('kind', 'ne', 'b')] }), { kind: 'a' });
});
