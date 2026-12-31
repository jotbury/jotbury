import {
  MAX_COLOR_RULES,
  colorRuleOps,
  type ColorRule,
  type FilterOp,
  type PropertyType,
  type StoredColorName,
  type ViewFilterValue,
} from '@jotbury/shared';

export interface ColorRulePropSummary {
  id: string;
  type: PropertyType;
}

export type DefaultValueFn<P extends ColorRulePropSummary> = (
  prop: P,
  op: FilterOp,
) => ViewFilterValue | undefined;

export function colorRuleProperties<P extends ColorRulePropSummary>(
  properties: readonly P[],
): P[] {
  return properties.filter((p) => colorRuleOps(p.type).length > 0);
}

function buildWhen(
  propertyId: string,
  op: FilterOp,
  value: ViewFilterValue | undefined,
): ColorRule['when'] {
  return value === undefined ? { propertyId, op } : { propertyId, op, value };
}

export function newColorRule<P extends ColorRulePropSummary>(
  properties: readonly P[],
  defaultValue: DefaultValueFn<P>,
): ColorRule | null {
  const usable = colorRuleProperties(properties);
  const first = usable[0];
  if (!first) return null;
  const op = colorRuleOps(first.type)[0]!;
  return {
    when: buildWhen(first.id, op, defaultValue(first, op)),
    color: 'blue',
    target: 'row',
  };
}

export function addColorRule<P extends ColorRulePropSummary>(
  rules: readonly ColorRule[],
  properties: readonly P[],
  defaultValue: DefaultValueFn<P>,
): ColorRule[] {
  if (rules.length >= MAX_COLOR_RULES) return [...rules];
  const created = newColorRule(properties, defaultValue);
  if (!created) return [...rules];
  return [...rules, created];
}

export function changeColorRuleProperty<P extends ColorRulePropSummary>(
  rules: readonly ColorRule[],
  index: number,
  propertyId: string,
  properties: readonly P[],
  defaultValue: DefaultValueFn<P>,
): ColorRule[] {
  const current = rules[index];
  if (!current) return [...rules];
  const prop = colorRuleProperties(properties).find((p) => p.id === propertyId);
  if (!prop) return [...rules];
  const op = colorRuleOps(prop.type)[0]!;
  return rules.map((rule, i) =>
    i === index
      ? { ...rule, when: buildWhen(prop.id, op, defaultValue(prop, op)) }
      : rule,
  );
}

export function changeColorRuleOp<P extends ColorRulePropSummary>(
  rules: readonly ColorRule[],
  index: number,
  op: FilterOp,
  properties: readonly P[],
  defaultValue: DefaultValueFn<P>,
): ColorRule[] {
  const current = rules[index];
  if (!current) return [...rules];
  const prop = colorRuleProperties(properties).find((p) => p.id === current.when.propertyId);
  if (!prop || !colorRuleOps(prop.type).includes(op)) return [...rules];
  return rules.map((rule, i) =>
    i === index
      ? { ...rule, when: buildWhen(prop.id, op, defaultValue(prop, op)) }
      : rule,
  );
}

export function updateColorRuleValue(
  rules: readonly ColorRule[],
  index: number,
  value: ViewFilterValue | undefined,
): ColorRule[] {
  if (!rules[index]) return [...rules];
  return rules.map((rule, i) =>
    i === index
      ? { ...rule, when: buildWhen(rule.when.propertyId, rule.when.op, value) }
      : rule,
  );
}

export function updateColorRuleColor(
  rules: readonly ColorRule[],
  index: number,
  color: StoredColorName,
): ColorRule[] {
  if (!rules[index]) return [...rules];
  return rules.map((rule, i) => (i === index ? { ...rule, color } : rule));
}

export function updateColorRuleTarget(
  rules: readonly ColorRule[],
  index: number,
  target: ColorRule['target'],
): ColorRule[] {
  if (!rules[index]) return [...rules];
  return rules.map((rule, i) => (i === index ? { ...rule, target } : rule));
}

export function moveColorRule(
  rules: readonly ColorRule[],
  fromIndex: number,
  toIndex: number,
): ColorRule[] {
  if (
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= rules.length ||
    toIndex >= rules.length ||
    fromIndex === toIndex
  ) {
    return [...rules];
  }
  const next = [...rules];
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved);
  return next;
}

export function removeColorRule(
  rules: readonly ColorRule[],
  index: number,
): ColorRule[] {
  if (index < 0 || index >= rules.length) return [...rules];
  return rules.filter((_, i) => i !== index);
}
