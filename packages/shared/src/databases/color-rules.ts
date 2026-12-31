// Conditional colour: rules of a view that colour a row, or one cell of it, when a condition is met. As in Notion, the
// highest rule that is met wins, and a rule belongs to one view. The browser works them out from the values that the person
// has been sent anyway, so a rule tells nobody anything new. A condition means the same as in a filter (compileFilterLeaf
// in the API), but for one that is not filled in yet: that one colours nothing.

import type { StoredColorName } from '../editor-format.ts';
import type { PropertyType } from './property-types.ts';
import { ALLOWED_OPS_BY_TYPE, type FilterLeaf, type FilterNode, type FilterOp } from './schema.ts';
import { parseIsoDateToEpochMs, type DateValue } from './values.ts';
import { colorRuleFits, resolveViewFilter, type ColorRule, type FilterResolveContext } from './views.ts';

export interface ColorRuleProperty {
  id: string;
  type: PropertyType;
}

export interface ColoredRow {
  title: string;
  createdAt: string;
  updatedAt: string;
  createdBy: string | null;
  updatedBy: string | null;
  values: Record<string, unknown>;
}

export interface RowColors {
  row: StoredColorName | null;
  /** By property id. */
  cells: Record<string, StoredColorName>;
}

/** The operators of a rule on this kind of property: those of a filter, without the ones that would hold ids of rows. */
export function colorRuleOps(type: PropertyType): readonly FilterOp[] {
  return ALLOWED_OPS_BY_TYPE[type].filter((op) => colorRuleFits(type, op));
}

/** The rules that still fit the properties: one may be deleted, or changed to another type, after a rule was made. */
export function usableColorRules(rules: readonly ColorRule[] | undefined, properties: readonly ColorRuleProperty[]): ColorRule[] {
  const typeById = new Map(properties.map((p) => [p.id, p.type]));
  return (rules ?? []).filter(({ when }) => {
    const type = typeById.get(when.propertyId);
    return type !== undefined && colorRuleOps(type).includes(when.op);
  });
}

/** What a row holds for a property. */
function held(row: ColoredRow, { id, type }: ColorRuleProperty): unknown {
  switch (type) {
    case 'title':
      return row.title;
    case 'created_time':
      return row.createdAt;
    case 'last_edited_time':
      return row.updatedAt;
    case 'created_by':
      return row.createdBy;
    case 'last_edited_by':
      return row.updatedBy;
    case 'date':
      return (row.values[id] as DateValue | null | undefined)?.start;
    default:
      return row.values[id];
  }
}

const isNothing = (value: unknown): boolean =>
  value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0);

function leafIsMet({ op, value: wanted }: FilterLeaf, has: unknown): boolean {
  if (op === 'is_empty') return isNothing(has);
  if (op === 'is_not_empty') return !isNothing(has);
  if (isNothing(wanted)) return false;
  switch (op) {
    case 'eq':
    case 'ne':
      if (typeof wanted === 'boolean') return ((has === true) === wanted) === (op === 'eq'); // no value is "no"
      return (has === wanted || isSameMoment(has, wanted)) === (op === 'eq');
    case 'contains':
      return typeof has === 'string' && has.toLowerCase().includes(String(wanted).toLowerCase());
    case 'in':
      return (wanted as string[]).includes(has as string);
    case 'has_any':
    case 'has_none':
      return (Array.isArray(has) && has.some((v) => (wanted as string[]).includes(v))) === (op === 'has_any');
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte':
      return typeof has === 'number' && inOrder(op, has, wanted as number);
    default: {
      const [mine, theirs] = [momentOf(has), momentOf(wanted)];
      return mine !== null && theirs !== null && inOrder(op, mine, theirs);
    }
  }
}

function inOrder(op: FilterOp, a: number, b: number): boolean {
  if (op === 'lt' || op === 'before') return a < b;
  if (op === 'gt' || op === 'after') return a > b;
  return op === 'lte' || op === 'on_or_before' ? a <= b : a >= b;
}

const momentOf = (value: unknown): number | null => (typeof value === 'string' ? parseIsoDateToEpochMs(value) : null);

/** The same day or time in two ways of writing it. */
function isSameMoment(a: unknown, b: unknown): boolean {
  const moment = momentOf(a);
  return moment !== null && moment === momentOf(b);
}

function nodeIsMet(node: FilterNode, has: unknown): boolean {
  if ('and' in node) return node.and.every((n) => nodeIsMet(n, has));
  if ('or' in node) return node.or.some((n) => nodeIsMet(n, has));
  return leafIsMet(node, has);
}

/** Works out the colours of rows. `rules` as usableColorRules gives them. */
export function rowColorer(
  rules: readonly ColorRule[],
  properties: readonly ColorRuleProperty[],
  ctx: FilterResolveContext,
): (row: ColoredRow) => RowColors {
  const byId = new Map(properties.map((p) => [p.id, p]));
  const ready = rules.map((rule) => ({ rule, property: byId.get(rule.when.propertyId)!, node: resolveViewFilter(rule.when, ctx, byId)! }));
  return (row) => {
    const colors: RowColors = { row: null, cells: {} };
    for (const { rule, property, node } of ready) {
      if (rule.target === 'row' ? colors.row : colors.cells[property.id]) continue; // a higher rule has it
      if (!nodeIsMet(node, held(row, property))) continue;
      if (rule.target === 'row') colors.row = rule.color;
      else colors.cells[property.id] = rule.color;
    }
    return colors;
  };
}
