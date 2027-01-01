// How deep a filter may nest and how many conditions it may hold: the same limits for a rows query (schema.ts) and for a
// saved view (views.ts). Each limit is tried at its last allowed value and one past it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_FILTER_CONDITIONS, MAX_FILTER_DEPTH, filterAstSchema, type FilterNode } from './schema.ts';
import { viewFilterAstSchema } from './views.ts';

const leaf = (): FilterNode => ({ propertyId: '11111111-1111-4111-8111-111111111111', op: 'eq', value: 'x' });
/** A condition inside `depth - 1` groups. */
const nested = (depth: number): FilterNode => (depth === 1 ? leaf() : { and: [nested(depth - 1)] });
/** `count` conditions over two groups, so that no single group is over its own limit. */
const spread = (count: number): FilterNode => {
  const leaves = Array.from({ length: count }, leaf);
  return { or: [{ and: leaves.slice(0, 10) }, { and: leaves.slice(10) }] };
};

for (const [name, schema] of [['rows query', filterAstSchema], ['saved view', viewFilterAstSchema]] as const) {
  const problems = (node: FilterNode) => schema.safeParse(node).error?.issues.map((i) => i.message) ?? [];

  test(`${name}: a filter nests up to the limit and no deeper`, () => {
    assert.deepEqual(problems(nested(MAX_FILTER_DEPTH)), []);
    assert.deepEqual(problems(nested(MAX_FILTER_DEPTH + 1)), [`filter nesting depth exceeds maximum of ${MAX_FILTER_DEPTH}`]);
  });

  test(`${name}: conditions are counted over all groups together`, () => {
    assert.deepEqual(problems(spread(MAX_FILTER_CONDITIONS)), []);
    assert.deepEqual(problems(spread(MAX_FILTER_CONDITIONS + 1)), [`filter condition count exceeds maximum of ${MAX_FILTER_CONDITIONS}`]);
  });
}
