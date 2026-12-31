import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  fromAst,
  toAst,
  addRule,
  addGroup,
  removeAt,
  updateRule,
  setConnector,
  ungroup,
  duplicateAt,
  countRules,
  depthOf,
  canAddRule,
  canAddGroup,
  summarize,
  MAX_CHILDREN,
  type Group,
  type Item,
} from './filter-tree.ts';
import type { ViewFilterLeaf, ViewFilterNode } from './views.ts';

function leaf(propertyId: string, op: ViewFilterLeaf['op'], value?: ViewFilterLeaf['value']): ViewFilterLeaf {
  return { propertyId, op, value };
}

function groupNode(connector: 'and' | 'or', ...children: ViewFilterNode[]): ViewFilterNode {
  return connector === 'and' ? { and: children } : { or: children };
}

function makeGroup(connector: 'and' | 'or', ...children: Item[]): Group {
  return { connector, children };
}

function makeRule(rule: ViewFilterLeaf): Item {
  return { kind: 'rule', rule };
}

describe('fromAst', () => {
  it('returns empty and-group for null', () => {
    const result = fromAst(null);
    assert.deepEqual(result, { connector: 'and', children: [] });
  });

  it('returns empty and-group for undefined', () => {
    const result = fromAst(undefined);
    assert.deepEqual(result, { connector: 'and', children: [] });
  });

  it('wraps a bare leaf in an and-group', () => {
    const leafNode = leaf('p1', 'eq', 'val');
    const result = fromAst(leafNode);
    assert.deepEqual(result, { connector: 'and', children: [makeRule(leafNode)] });
  });

  it('converts an and-group', () => {
    const ast = groupNode('and', leaf('p1', 'eq', 'a'), leaf('p2', 'ne', 'b'));
    const result = fromAst(ast);
    assert.deepEqual(result, {
      connector: 'and',
      children: [makeRule(leaf('p1', 'eq', 'a')), makeRule(leaf('p2', 'ne', 'b'))],
    });
  });

  it('converts an or-group', () => {
    const ast = groupNode('or', leaf('p1', 'eq', 'a'));
    const result = fromAst(ast);
    assert.deepEqual(result, {
      connector: 'or',
      children: [makeRule(leaf('p1', 'eq', 'a'))],
    });
  });

  it('recursively converts nested groups', () => {
    const inner = groupNode('or', leaf('p2', 'eq', 'b'));
    const ast = groupNode('and', leaf('p1', 'eq', 'a'), inner);
    const result = fromAst(ast);
    assert.deepEqual(result, {
      connector: 'and',
      children: [
        makeRule(leaf('p1', 'eq', 'a')),
        {
          kind: 'group',
          group: {
            connector: 'or',
            children: [makeRule(leaf('p2', 'eq', 'b'))],
          },
        },
      ],
    });
  });
});

describe('toAst', () => {
  it('returns null for an empty root', () => {
    const root: Group = { connector: 'and', children: [] };
    assert.equal(toAst(root), null);
  });

  it('converts a simple root', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = toAst(root);
    assert.deepEqual(result, groupNode('and', leaf('p1', 'eq', 'a')));
  });

  it('converts an or root', () => {
    const root = makeGroup('or', makeRule(leaf('p1', 'eq', 'a')));
    const result = toAst(root);
    assert.deepEqual(result, groupNode('or', leaf('p1', 'eq', 'a')));
  });

  it('drops empty nested groups', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')), {
      kind: 'group',
      group: { connector: 'and', children: [] },
    });
    const result = toAst(root);
    assert.deepEqual(result, groupNode('and', leaf('p1', 'eq', 'a')));
  });

  it('returns null when all children are empty nested groups', () => {
    const root = makeGroup('and', {
      kind: 'group',
      group: { connector: 'and', children: [] },
    });
    assert.equal(toAst(root), null);
  });

  it('keeps a root with exactly one rule as a group form', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = toAst(root);
    assert.ok(result !== null && 'and' in result);
    assert.equal(result.and.length, 1);
  });

  it('round trips a nested example', () => {
    const ast = groupNode('and', leaf('p1', 'eq', 'a'), groupNode('or', leaf('p2', 'ne', 'b')));
    const root = fromAst(ast);
    const back = toAst(root);
    assert.deepEqual(back, ast);
  });

  it('round trips an or root', () => {
    const ast = groupNode('or', leaf('p1', 'eq', 'a'), groupNode('and', leaf('p2', 'ne', 'b')));
    const root = fromAst(ast);
    const back = toAst(root);
    assert.deepEqual(back, ast);
  });
});

describe('addRule', () => {
  it('appends a rule to the root group', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = addRule(root, [], leaf('p2', 'ne', 'b'));
    assert.equal(result.children.length, 2);
    assert.deepEqual(result.children[1], makeRule(leaf('p2', 'ne', 'b')));
  });

  it('appends a rule to a nested group', () => {
    const inner = makeGroup('or', makeRule(leaf('p2', 'eq', 'b')));
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')), { kind: 'group', group: inner });
    const result = addRule(root, [1], leaf('p3', 'gt', 'c'));
    const nested = result.children[1] as Item & { kind: 'group' };
    assert.equal(nested.group.children.length, 2);
  });

  it('returns root unchanged when at max children', () => {
    const children: Item[] = Array.from({ length: MAX_CHILDREN }, (_, i) =>
      makeRule(leaf(`p${i}`, 'eq', i)),
    );
    const root = makeGroup('and', ...children);
    const result = addRule(root, [], leaf('px', 'eq', 'x'));
    assert.equal(result.children.length, MAX_CHILDREN);
  });

  it('returns root unchanged for invalid path', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = addRule(root, [99], leaf('p2', 'eq', 'b'));
    assert.equal(result.children.length, 1);
  });

  it('returns root unchanged when path points to a rule', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = addRule(root, [0], leaf('p2', 'eq', 'b'));
    assert.equal(result.children.length, 1);
  });

  it('does not mutate the input', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const original = structuredClone(root);
    addRule(root, [], leaf('p2', 'eq', 'b'));
    assert.deepEqual(root, original);
  });
});

describe('addGroup', () => {
  it('appends a new group to the root', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = addGroup(root, [], 'or', leaf('p2', 'ne', 'b'));
    assert.equal(result.children.length, 2);
    const newGroup = result.children[1] as Item & { kind: 'group' };
    assert.equal(newGroup.group.connector, 'or');
    assert.equal(newGroup.group.children.length, 1);
  });

  it('returns root unchanged when at max children', () => {
    const children: Item[] = Array.from({ length: MAX_CHILDREN }, (_, i) =>
      makeRule(leaf(`p${i}`, 'eq', i)),
    );
    const root = makeGroup('and', ...children);
    const result = addGroup(root, [], 'or', leaf('px', 'eq', 'x'));
    assert.equal(result.children.length, MAX_CHILDREN);
  });

  it('returns root unchanged when depth would exceed MAX_DEPTH', () => {
    let root: Group = { connector: 'and', children: [] };
    const g3 = makeGroup('and', makeRule(leaf('p3', 'eq', 'c')));
    const g2 = makeGroup('and', { kind: 'group', group: g3 });
    const g1 = makeGroup('and', { kind: 'group', group: g2 });
    root = { connector: 'and', children: [{ kind: 'group', group: g1 }] };
    const result = addGroup(root, [0, 0, 0], 'or', leaf('px', 'eq', 'x'));
    assert.equal(
      (result.children[0] as Item & { kind: 'group' }).group.children.length,
      1,
    );
  });

  it('returns root unchanged for invalid path', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = addGroup(root, [99], 'or', leaf('p2', 'eq', 'b'));
    assert.equal(result.children.length, 1);
  });

  it('does not mutate the input', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const original = structuredClone(root);
    addGroup(root, [], 'or', leaf('p2', 'eq', 'b'));
    assert.deepEqual(root, original);
  });
});

describe('removeAt', () => {
  it('removes a rule from the root', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')), makeRule(leaf('p2', 'eq', 'b')));
    const result = removeAt(root, [1]);
    assert.equal(result.children.length, 1);
    assert.deepEqual(result.children[0], makeRule(leaf('p1', 'eq', 'a')));
  });

  it('removes a group from the root', () => {
    const inner = makeGroup('or', makeRule(leaf('p2', 'eq', 'b')));
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')), { kind: 'group', group: inner });
    const result = removeAt(root, [1]);
    assert.equal(result.children.length, 1);
  });

  it('removes a nested rule', () => {
    const inner = makeGroup('or', makeRule(leaf('p2', 'eq', 'b')), makeRule(leaf('p3', 'eq', 'c')));
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')), { kind: 'group', group: inner });
    const result = removeAt(root, [1, 0]);
    const nested = result.children[1] as Item & { kind: 'group' };
    assert.equal(nested.group.children.length, 1);
  });

  it('prunes empty ancestors up to the root', () => {
    const inner = makeGroup('and', makeRule(leaf('p2', 'eq', 'b')));
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')), { kind: 'group', group: inner });
    const result = removeAt(root, [1, 0]);
    assert.equal(result.children.length, 1);
    assert.deepEqual(result.children[0], makeRule(leaf('p1', 'eq', 'a')));
  });

  it('keeps the root even when empty', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = removeAt(root, [0]);
    assert.equal(result.children.length, 0);
  });

  it('returns root unchanged for path []', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = removeAt(root, []);
    assert.equal(result.children.length, 1);
  });

  it('returns root unchanged for invalid path', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = removeAt(root, [99]);
    assert.equal(result.children.length, 1);
  });

  it('returns root unchanged for path through a rule', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = removeAt(root, [0, 0]);
    assert.equal(result.children.length, 1);
  });

  it('returns root unchanged for negative index', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = removeAt(root, [-1]);
    assert.equal(result.children.length, 1);
  });

  it('does not mutate the input', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')), makeRule(leaf('p2', 'eq', 'b')));
    const original = structuredClone(root);
    removeAt(root, [1]);
    assert.deepEqual(root, original);
  });
});

describe('updateRule', () => {
  it('updates a rule at the root', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = updateRule(root, [0], { op: 'ne' });
    const rule = (result.children[0] as Item & { kind: 'rule' }).rule;
    assert.equal(rule.op, 'ne');
    assert.equal(rule.propertyId, 'p1');
  });

  it('updates a nested rule', () => {
    const inner = makeGroup('or', makeRule(leaf('p2', 'eq', 'b')));
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')), { kind: 'group', group: inner });
    const result = updateRule(root, [1, 0], { value: 'new' });
    const nested = result.children[1] as Item & { kind: 'group' };
    const rule = nested.group.children[0] as Item & { kind: 'rule' };
    assert.equal(rule.rule.value, 'new');
  });

  it('removes value key when patch sets value to undefined', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = updateRule(root, [0], { value: undefined });
    const rule = (result.children[0] as Item & { kind: 'rule' }).rule;
    assert.equal('value' in rule, false);
  });

  it('returns root unchanged for invalid path', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = updateRule(root, [99], { op: 'ne' });
    assert.equal(result.children.length, 1);
  });

  it('returns root unchanged when path points to a group', () => {
    const inner = makeGroup('or', makeRule(leaf('p2', 'eq', 'b')));
    const root = makeGroup('and', { kind: 'group', group: inner });
    const result = updateRule(root, [0], { op: 'ne' });
    assert.equal(result.children.length, 1);
  });

  it('does not mutate the input', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const original = structuredClone(root);
    updateRule(root, [0], { op: 'ne' });
    assert.deepEqual(root, original);
  });
});

describe('setConnector', () => {
  it('changes the root connector', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = setConnector(root, [], 'or');
    assert.equal(result.connector, 'or');
  });

  it('changes a nested group connector', () => {
    const inner = makeGroup('and', makeRule(leaf('p2', 'eq', 'b')));
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')), { kind: 'group', group: inner });
    const result = setConnector(root, [1], 'or');
    const nested = result.children[1] as Item & { kind: 'group' };
    assert.equal(nested.group.connector, 'or');
  });

  it('returns root unchanged for invalid path', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = setConnector(root, [99], 'or');
    assert.equal(result.connector, 'and');
  });

  it('returns root unchanged when path points to a rule', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = setConnector(root, [0], 'or');
    assert.equal(result.connector, 'and');
  });

  it('does not mutate the input', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const original = structuredClone(root);
    setConnector(root, [], 'or');
    assert.deepEqual(root, original);
  });
});

describe('ungroup', () => {
  it('flattens a group into its parent', () => {
    const inner = makeGroup('or', makeRule(leaf('p2', 'eq', 'b')), makeRule(leaf('p3', 'eq', 'c')));
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')), { kind: 'group', group: inner });
    const result = ungroup(root, [1]);
    assert.equal(result.children.length, 3);
    assert.deepEqual(result.children[0], makeRule(leaf('p1', 'eq', 'a')));
    assert.deepEqual(result.children[1], makeRule(leaf('p2', 'eq', 'b')));
    assert.deepEqual(result.children[2], makeRule(leaf('p3', 'eq', 'c')));
  });

  it('returns root unchanged for path []', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = ungroup(root, []);
    assert.equal(result.children.length, 1);
  });

  it('returns root unchanged when path points to a rule', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = ungroup(root, [0]);
    assert.equal(result.children.length, 1);
  });

  it('returns root unchanged for invalid path', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = ungroup(root, [99]);
    assert.equal(result.children.length, 1);
  });

  it('returns root unchanged when parent would exceed MAX_CHILDREN', () => {
    const children: Item[] = Array.from({ length: MAX_CHILDREN - 1 }, (_, i) =>
      makeRule(leaf(`p${i}`, 'eq', i)),
    );
    const inner = makeGroup('and', makeRule(leaf('px', 'eq', 'x')), makeRule(leaf('py', 'eq', 'y')));
    const root = makeGroup('and', ...children, { kind: 'group', group: inner });
    const result = ungroup(root, [MAX_CHILDREN - 1]);
    assert.equal(result.children.length, MAX_CHILDREN);
  });

  it('does not mutate the input', () => {
    const inner = makeGroup('or', makeRule(leaf('p2', 'eq', 'b')));
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')), { kind: 'group', group: inner });
    const original = structuredClone(root);
    ungroup(root, [1]);
    assert.deepEqual(root, original);
  });
});

describe('duplicateAt', () => {
  it('duplicates a rule', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = duplicateAt(root, [0]);
    assert.equal(result.children.length, 2);
    assert.deepEqual(result.children[0], result.children[1]);
  });

  it('duplicates a group', () => {
    const inner = makeGroup('or', makeRule(leaf('p2', 'eq', 'b')));
    const root = makeGroup('and', { kind: 'group', group: inner });
    const result = duplicateAt(root, [0]);
    assert.equal(result.children.length, 2);
  });

  it('returns root unchanged for path []', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = duplicateAt(root, []);
    assert.equal(result.children.length, 1);
  });

  it('returns root unchanged for invalid path', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = duplicateAt(root, [99]);
    assert.equal(result.children.length, 1);
  });

  it('returns root unchanged when at max children', () => {
    const children: Item[] = Array.from({ length: MAX_CHILDREN }, (_, i) =>
      makeRule(leaf(`p${i}`, 'eq', i)),
    );
    const root = makeGroup('and', ...children);
    const result = duplicateAt(root, [0]);
    assert.equal(result.children.length, MAX_CHILDREN);
  });

  it('produces a deep copy', () => {
    const inner = makeGroup('or', makeRule(leaf('p2', 'eq', 'b')));
    const root = makeGroup('and', { kind: 'group', group: inner });
    const result = duplicateAt(root, [0]);
    const orig = result.children[0] as Item & { kind: 'group' };
    const dup = result.children[1] as Item & { kind: 'group' };
    (dup.group.children[0] as Item & { kind: 'rule' }).rule.value = 'mutated';
    assert.equal((orig.group.children[0] as Item & { kind: 'rule' }).rule.value, 'b');
  });

  it('does not mutate the input', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const original = structuredClone(root);
    duplicateAt(root, [0]);
    assert.deepEqual(root, original);
  });
});

describe('countRules', () => {
  it('returns 0 for an empty root', () => {
    assert.equal(countRules({ connector: 'and', children: [] }), 0);
  });

  it('counts rules in a flat root', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')), makeRule(leaf('p2', 'eq', 'b')));
    assert.equal(countRules(root), 2);
  });

  it('counts rules in nested groups', () => {
    const inner = makeGroup('or', makeRule(leaf('p2', 'eq', 'b')), makeRule(leaf('p3', 'eq', 'c')));
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')), { kind: 'group', group: inner });
    assert.equal(countRules(root), 3);
  });
});

describe('depthOf', () => {
  it('returns 1 for an empty root', () => {
    assert.equal(depthOf({ connector: 'and', children: [] }), 1);
  });

  it('returns 1 for a flat root', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    assert.equal(depthOf(root), 1);
  });

  it('returns 2 when a group is inside the root', () => {
    const inner = makeGroup('or', makeRule(leaf('p2', 'eq', 'b')));
    const root = makeGroup('and', { kind: 'group', group: inner });
    assert.equal(depthOf(root), 2);
  });

  it('returns 3 for two levels of nesting', () => {
    const innermost = makeGroup('and', makeRule(leaf('p3', 'eq', 'c')));
    const middle = makeGroup('or', { kind: 'group', group: innermost });
    const root = makeGroup('and', { kind: 'group', group: middle });
    assert.equal(depthOf(root), 3);
  });

  it('returns the max depth', () => {
    const inner1 = makeGroup('and', makeRule(leaf('p2', 'eq', 'b')));
    const inner2 = makeGroup('or', makeRule(leaf('p3', 'eq', 'c')), makeRule(leaf('p4', 'eq', 'd')));
    const root = makeGroup('and', { kind: 'group', group: inner1 }, { kind: 'group', group: inner2 });
    assert.equal(depthOf(root), 2);
  });
});

describe('canAddRule', () => {
  it('returns true for an empty root', () => {
    assert.equal(canAddRule({ connector: 'and', children: [] }, []), true);
  });

  it('returns true when under max children', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    assert.equal(canAddRule(root, []), true);
  });

  it('returns false when at max children', () => {
    const children: Item[] = Array.from({ length: MAX_CHILDREN }, (_, i) =>
      makeRule(leaf(`p${i}`, 'eq', i)),
    );
    const root = makeGroup('and', ...children);
    assert.equal(canAddRule(root, []), false);
  });

  it('returns false for invalid path', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    assert.equal(canAddRule(root, [99]), false);
  });

  it('returns false when path points to a rule', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    assert.equal(canAddRule(root, [0]), false);
  });

  it('returns true for a nested group under max', () => {
    const inner = makeGroup('or', makeRule(leaf('p2', 'eq', 'b')));
    const root = makeGroup('and', { kind: 'group', group: inner });
    assert.equal(canAddRule(root, [0]), true);
  });
});

describe('canAddGroup', () => {
  it('returns true for an empty root', () => {
    assert.equal(canAddGroup({ connector: 'and', children: [] }, []), true);
  });

  it('returns false when at max children', () => {
    const children: Item[] = Array.from({ length: MAX_CHILDREN }, (_, i) =>
      makeRule(leaf(`p${i}`, 'eq', i)),
    );
    const root = makeGroup('and', ...children);
    assert.equal(canAddGroup(root, []), false);
  });

  it('returns false when depth would exceed MAX_DEPTH', () => {
    let root: Group = { connector: 'and', children: [] };
    const g3 = makeGroup('and', makeRule(leaf('p3', 'eq', 'c')));
    const g2 = makeGroup('and', { kind: 'group', group: g3 });
    const g1 = makeGroup('and', { kind: 'group', group: g2 });
    root = { connector: 'and', children: [{ kind: 'group', group: g1 }] };
    assert.equal(canAddGroup(root, [0, 0, 0]), false);
  });

  it('returns true when depth is within limit', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    assert.equal(canAddGroup(root, []), true);
  });

  it('returns false for invalid path', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    assert.equal(canAddGroup(root, [99]), false);
  });
});

describe('summarize', () => {
  it('returns empty string for no rules', () => {
    assert.equal(summarize({ connector: 'and', children: [] }), '');
  });

  it('returns "1 rule" for one rule', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    assert.equal(summarize(root), '1 rule');
  });

  it('returns "N rules" for multiple rules', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')), makeRule(leaf('p2', 'eq', 'b')));
    assert.equal(summarize(root), '2 rules');
  });

  it('counts rules through nested groups', () => {
    const inner = makeGroup('or', makeRule(leaf('p2', 'eq', 'b')), makeRule(leaf('p3', 'eq', 'c')));
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')), { kind: 'group', group: inner });
    assert.equal(summarize(root), '3 rules');
  });
});

describe('coverage - internal branches', () => {
  it('mapGroup returns null for out-of-range index', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = setConnector(root, [99], 'or');
    assert.equal(result.connector, 'and');
  });

  it('mapGroup returns null when path passes through a rule', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = setConnector(root, [0, 0], 'or');
    assert.equal(result.connector, 'and');
  });

  it('mapGroup recursive call returns null for invalid nested path', () => {
    const inner = makeGroup('or', makeRule(leaf('p2', 'eq', 'b')));
    const root = makeGroup('and', { kind: 'group', group: inner });
    // Path [0, 0] is valid (rule inside group), but [0, 0, 0] would pass through the rule
    const result = setConnector(root, [0, 0, 0], 'or');
    assert.equal(result.connector, 'and');
  });

  it('mapItem returns root unchanged when path is empty', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = updateRule(root, [], { op: 'ne' });
    assert.deepEqual(result, root);
  });

  it('pruneEmptyUp returns root when path is empty', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = removeAt(root, []);
    assert.equal(result.children.length, 1);
  });

  it('ungroup returns root unchanged when parent is null', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = ungroup(root, [99, 0]);
    assert.equal(result.children.length, 1);
  });

  it('duplicateAt returns root unchanged when parent is null', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = duplicateAt(root, [99, 0]);
    assert.equal(result.children.length, 1);
  });

  it('removeAt prunes empty ancestor through multiple levels', () => {
    const rule2 = makeRule(leaf('p3', 'eq', 'c'));
    const groupB = makeGroup('and', rule2);
    const groupA = makeGroup('and', { kind: 'group', group: groupB });
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')), { kind: 'group', group: groupA });
    const result = removeAt(root, [1, 0, 0]);
    assert.equal(result.children.length, 1);
    assert.deepEqual(result.children[0], makeRule(leaf('p1', 'eq', 'a')));
  });

  it('toAst round trips a deep nested example', () => {
    const leaf1 = leaf('p1', 'eq', 'a');
    const leaf2 = leaf('p2', 'ne', 'b');
    const leaf3 = leaf('p3', 'gt', 'c');
    const innerOr = groupNode('or', leaf2);
    const middleAnd = groupNode('and', leaf1, innerOr);
    const outerOr = groupNode('or', middleAnd, leaf3);
    const root = fromAst(outerOr);
    const back = toAst(root);
    assert.deepEqual(back, outerOr);
  });

  it('addRule with path through a rule returns unchanged', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = addRule(root, [0, 0], leaf('p2', 'eq', 'b'));
    assert.equal(result.children.length, 1);
  });

  it('addGroup with path through a rule returns unchanged', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = addGroup(root, [0], 'or', leaf('p2', 'eq', 'b'));
    assert.equal(result.children.length, 1);
  });

  it('updateRule with path through a rule returns unchanged', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = updateRule(root, [0, 0], { op: 'ne' });
    assert.equal(result.children.length, 1);
  });

  it('summarize with zero rules returns empty string', () => {
    assert.equal(summarize({ connector: 'and', children: [] }), '');
  });

  it('depthOf with deeply nested groups', () => {
    let root: Group = { connector: 'and', children: [] };
    const g3 = makeGroup('and', makeRule(leaf('p4', 'eq', 'd')));
    const g2 = makeGroup('or', { kind: 'group', group: g3 });
    const g1 = makeGroup('and', { kind: 'group', group: g2 });
    root = { connector: 'and', children: [{ kind: 'group', group: g1 }] };
    assert.equal(depthOf(root), 4);
  });

  it('canAddGroup at exactly MAX_DEPTH returns false', () => {
    const g3 = makeGroup('and', makeRule(leaf('p3', 'eq', 'c')));
    const g2 = makeGroup('or', { kind: 'group', group: g3 });
    const g1 = makeGroup('and', { kind: 'group', group: g2 });
    const root = makeGroup('and', { kind: 'group', group: g1 });
    assert.equal(canAddGroup(root, [0, 0, 0]), false);
  });

  it('canAddGroup at depth 3 returns true', () => {
    const g2 = makeGroup('and', makeRule(leaf('p3', 'eq', 'c')));
    const g1 = makeGroup('or', { kind: 'group', group: g2 });
    const root = makeGroup('and', { kind: 'group', group: g1 });
    assert.equal(canAddGroup(root, [0, 0]), true);
  });

  it('removeAt at root child makes root empty', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = removeAt(root, [0]);
    assert.equal(result.children.length, 0);
  });
});

describe('coverage - remaining branches', () => {
  it('mapGroup handles negative index', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = setConnector(root, [-1], 'or');
    assert.equal(result.connector, 'and');
  });

  it('mapItem handles negative index', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = updateRule(root, [-1], { op: 'ne' });
    assert.equal(result.children.length, 1);
  });

  it('removeAndPrune handles empty path', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = removeAt(root, []);
    assert.equal(result.children.length, 1);
  });

  it('duplicateAt handles path through a rule', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = duplicateAt(root, [0, 0]);
    assert.equal(result.children.length, 1);
  });

  it('removeAt with negative index returns unchanged', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = removeAt(root, [-1]);
    assert.equal(result.children.length, 1);
  });

  it('updateRule with negative index returns unchanged', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = updateRule(root, [-1], { op: 'ne' });
    assert.equal(result.children.length, 1);
  });

  it('setConnector with negative index returns unchanged', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = setConnector(root, [-1], 'or');
    assert.equal(result.connector, 'and');
  });

  it('addRule with negative index returns unchanged', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = addRule(root, [-1], leaf('p2', 'eq', 'b'));
    assert.equal(result.children.length, 1);
  });

  it('addGroup with negative index returns unchanged', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = addGroup(root, [-1], 'or', leaf('p2', 'eq', 'b'));
    assert.equal(result.children.length, 1);
  });

  it('ungroup with negative index returns unchanged', () => {
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')));
    const result = ungroup(root, [-1]);
    assert.equal(result.children.length, 1);
  });

  it('updateRule updates a rule at depth 2 with sibling rules and a group child', () => {
    const deep = makeGroup('or', makeRule(leaf('p3', 'eq', 'c')), makeRule(leaf('p4', 'ne', 'd')));
    const mid = makeGroup('and', makeRule(leaf('p2', 'eq', 'b')), { kind: 'group', group: deep });
    const root = makeGroup('and', makeRule(leaf('p1', 'eq', 'a')), { kind: 'group', group: mid });
    const result = updateRule(root, [1, 1, 1], { value: 'updated' });
    const midOut = (result.children[1] as Item & { kind: 'group' }).group;
    const deepOut = (midOut.children[1] as Item & { kind: 'group' }).group;
    assert.equal((deepOut.children[0] as Item & { kind: 'rule' }).rule.value, 'c');
    assert.equal((deepOut.children[1] as Item & { kind: 'rule' }).rule.value, 'updated');
  });

  it('updateRule preserves sibling group child when updating a rule', () => {
    const inner = makeGroup('or', makeRule(leaf('p2', 'eq', 'b')));
    const root = makeGroup('and', { kind: 'group', group: inner }, makeRule(leaf('p1', 'eq', 'a')));
    const result = updateRule(root, [1], { op: 'ne' });
    assert.equal((result.children[0] as Item & { kind: 'group' }).group.connector, 'or');
    assert.equal((result.children[1] as Item & { kind: 'rule' }).rule.op, 'ne');
  });
});
