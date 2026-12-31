import { isComputedPropertyType, type PropertyType } from './property-types.ts';
import type { FilterNode, FilterOp } from './schema.ts';

/** The one cell value that meets a condition, or undefined when several do, when none does, or when it is empty. */
function onlyValue(type: PropertyType, op: FilterOp, value: unknown): unknown {
  if (value === undefined || value === null || value === '') return undefined;
  if (op === 'eq') return type === 'date' ? { start: value } : value;
  if ((op !== 'in' && op !== 'has_any') || !Array.isArray(value) || value.length !== 1) return undefined;
  return op === 'in' ? value[0] : value;
}

/**
 * What a new row must hold to be shown by a filter, as far as that is certain: the values of the "is" conditions that all
 * have to be met. Nothing is taken from an "or" group, a negation or a range, nor for a property the app fills in itself,
 * and nothing when two conditions want different values.
 */
export function valuesDemandedBy(
  filter: FilterNode | undefined,
  propertiesById: ReadonlyMap<string, { type: PropertyType }>,
): Record<string, unknown> {
  const wanted = new Map<string, unknown[]>();
  const collect = (node: FilterNode) => {
    if ('and' in node) return node.and.forEach(collect);
    if ('or' in node) return;
    const type = propertiesById.get(node.propertyId)?.type;
    if (type === undefined || isComputedPropertyType(type)) return;
    const value = onlyValue(type, node.op, node.value);
    if (value !== undefined) wanted.set(node.propertyId, [...(wanted.get(node.propertyId) ?? []), value]);
  };
  if (filter) collect(filter);
  const agreed = [...wanted].filter(([, values]) => values.every((v) => JSON.stringify(v) === JSON.stringify(values[0])));
  return Object.fromEntries(agreed.map(([id, values]) => [id, values[0]]));
}
