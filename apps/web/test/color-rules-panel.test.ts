import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_COLOR_RULES, type ColorRule, type FilterOp } from '@jotbury/shared';
import {
  addColorRule,
  changeColorRuleOp,
  changeColorRuleProperty,
  colorRuleProperties,
  moveColorRule,
  newColorRule,
  removeColorRule,
  updateColorRuleColor,
  updateColorRuleTarget,
  updateColorRuleValue,
  type ColorRulePropSummary,
} from '../src/databases/color-rules-panel.ts';

const props: ColorRulePropSummary[] = [
  { id: 'p-rollup', type: 'rollup' },
  { id: 'p-title', type: 'title' },
  { id: 'p-num', type: 'number' },
  { id: 'p-rel', type: 'relation' },
  { id: 'p-check', type: 'checkbox' },
];

const defaultValue = (prop: ColorRulePropSummary, op: FilterOp) => {
  if (op === 'is_empty' || op === 'is_not_empty') return undefined;
  if (prop.type === 'number') return 0;
  if (prop.type === 'checkbox') return true;
  return '';
};

test('colorRuleProperties filters out properties without usable ops', () => {
  const usable = colorRuleProperties(props);
  assert.deepEqual(usable.map((p) => p.id), ['p-title', 'p-num', 'p-rel', 'p-check']);
});

test('newColorRule picks first usable property, first op, default value, blue, row', () => {
  const rule = newColorRule(props, defaultValue);
  assert.deepEqual(rule, {
    when: { propertyId: 'p-title', op: 'eq', value: '' },
    color: 'blue',
    target: 'row',
  });
  assert.equal(newColorRule([{ id: 'r', type: 'rollup' }], defaultValue), null);
});

test('newColorRule omits value key when defaultValue returns undefined', () => {
  const rule = newColorRule([{ id: 'p-rel', type: 'relation' }], defaultValue);
  assert.deepEqual(rule, {
    when: { propertyId: 'p-rel', op: 'is_empty' },
    color: 'blue',
    target: 'row',
  });
  assert.equal('value' in rule!.when, false);
});

test('addColorRule appends to end and respects MAX_COLOR_RULES', () => {
  const once = addColorRule([], props, defaultValue);
  assert.equal(once.length, 1);
  assert.equal(once[0]?.when.propertyId, 'p-title');

  const full: ColorRule[] = Array.from({ length: MAX_COLOR_RULES }, (_, i) => ({
    when: { propertyId: 'p-title', op: 'eq', value: `v${i}` },
    color: 'gray',
    target: 'row',
  }));
  const after = addColorRule(full, props, defaultValue);
  assert.equal(after.length, MAX_COLOR_RULES);
  assert.notEqual(after, full);

  assert.deepEqual(addColorRule([], [{ id: 'r', type: 'rollup' }], defaultValue), []);
});

test('changeColorRuleProperty resets op and value, preserves color and target, leaves other rules alone', () => {
  const other: ColorRule = { when: { propertyId: 'p-title', op: 'eq', value: 'keep' }, color: 'gray', target: 'row' };
  const rules: ColorRule[] = [
    { when: { propertyId: 'p-title', op: 'contains', value: 'hello' }, color: 'red', target: 'property' },
    other,
  ];
  const next = changeColorRuleProperty(rules, 0, 'p-num', props, defaultValue);
  assert.deepEqual(next, [
    { when: { propertyId: 'p-num', op: 'eq', value: 0 }, color: 'red', target: 'property' },
    other,
  ]);
  // Unknown property or out-of-range index leaves rules unchanged (new array copy)
  assert.deepEqual(changeColorRuleProperty(rules, 0, 'missing', props, defaultValue), rules);
  assert.deepEqual(changeColorRuleProperty(rules, 0, 'p-rollup', props, defaultValue), rules);
  assert.deepEqual(changeColorRuleProperty(rules, 5, 'p-num', props, defaultValue), rules);
});

test('changeColorRuleOp resets value, leaves other rules alone, and ignores invalid ops', () => {
  const other: ColorRule = { when: { propertyId: 'p-title', op: 'eq', value: 'keep' }, color: 'blue', target: 'row' };
  const rules: ColorRule[] = [
    { when: { propertyId: 'p-num', op: 'eq', value: 42 }, color: 'green', target: 'row' },
    other,
  ];
  const toEmpty = changeColorRuleOp(rules, 0, 'is_empty', props, defaultValue);
  assert.deepEqual(toEmpty, [
    { when: { propertyId: 'p-num', op: 'is_empty' }, color: 'green', target: 'row' },
    other,
  ]);
  assert.equal('value' in toEmpty[0]!.when, false);

  const toGt = changeColorRuleOp(toEmpty, 0, 'gt', props, defaultValue);
  assert.deepEqual(toGt, [
    { when: { propertyId: 'p-num', op: 'gt', value: 0 }, color: 'green', target: 'row' },
    other,
  ]);

  // Relation only allows is_empty / is_not_empty
  const relRules: ColorRule[] = [
    { when: { propertyId: 'p-rel', op: 'is_empty' }, color: 'pink', target: 'row' },
  ];
  assert.deepEqual(changeColorRuleOp(relRules, 0, 'eq', props, defaultValue), relRules);
  assert.deepEqual(changeColorRuleOp(relRules, 3, 'is_not_empty', props, defaultValue), relRules);
});

test('updateColorRuleValue, updateColorRuleColor, updateColorRuleTarget update only target rule', () => {
  const rules: ColorRule[] = [
    { when: { propertyId: 'p-title', op: 'eq', value: 'a' }, color: 'blue', target: 'row' },
    { when: { propertyId: 'p-title', op: 'eq', value: 'b' }, color: 'gray', target: 'property' },
  ];

  const withVal = updateColorRuleValue(rules, 0, 'updated');
  assert.equal(withVal[0]?.when.value, 'updated');
  assert.equal(withVal[1]?.when.value, 'b');

  const clearedVal = updateColorRuleValue(withVal, 0, undefined);
  assert.equal('value' in clearedVal[0]!.when, false);

  const withColor = updateColorRuleColor(rules, 1, 'purple');
  assert.equal(withColor[0]?.color, 'blue');
  assert.equal(withColor[1]?.color, 'purple');

  const withTarget = updateColorRuleTarget(rules, 0, 'property');
  assert.equal(withTarget[0]?.target, 'property');
  assert.equal(withTarget[1]?.target, 'property');

  assert.deepEqual(updateColorRuleValue(rules, 9, 'x'), rules);
  assert.deepEqual(updateColorRuleColor(rules, 9, 'red'), rules);
  assert.deepEqual(updateColorRuleTarget(rules, 9, 'row'), rules);
});

test('moveColorRule reorders items and guards invalid indices', () => {
  const r0: ColorRule = { when: { propertyId: 'p-title', op: 'eq', value: '0' }, color: 'red', target: 'row' };
  const r1: ColorRule = { when: { propertyId: 'p-title', op: 'eq', value: '1' }, color: 'blue', target: 'row' };
  const r2: ColorRule = { when: { propertyId: 'p-title', op: 'eq', value: '2' }, color: 'green', target: 'row' };
  const rules = [r0, r1, r2];

  assert.deepEqual(moveColorRule(rules, 2, 0), [r2, r0, r1]);
  assert.deepEqual(moveColorRule(rules, 0, 2), [r1, r2, r0]);
  assert.deepEqual(moveColorRule(rules, 1, 1), rules);
  assert.deepEqual(moveColorRule(rules, -1, 0), rules);
  assert.deepEqual(moveColorRule(rules, 0, 3), rules);
  // Input not mutated
  assert.deepEqual(rules, [r0, r1, r2]);
});

test('removeColorRule removes rule at index and guards invalid indices', () => {
  const r0: ColorRule = { when: { propertyId: 'p-title', op: 'eq', value: '0' }, color: 'red', target: 'row' };
  const r1: ColorRule = { when: { propertyId: 'p-title', op: 'eq', value: '1' }, color: 'blue', target: 'row' };
  assert.deepEqual(removeColorRule([r0, r1], 0), [r1]);
  assert.deepEqual(removeColorRule([r0, r1], 1), [r0]);
  assert.deepEqual(removeColorRule([r0, r1], -1), [r0, r1]);
  assert.deepEqual(removeColorRule([r0, r1], 2), [r0, r1]);
});
