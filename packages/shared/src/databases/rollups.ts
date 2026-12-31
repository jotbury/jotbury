import type { RollupConfig, RollupFn } from './property-types.ts';

interface PropertyLike {
  type: string;
  config?: unknown;
}

const NUMBERS = ['number', 'autonumber', 'formula:number'];
const DATES = ['date', 'created_time', 'last_edited_time', 'formula:date'];

/** What a calculation can work with. Counting the links needs no property, counting values takes any. Showing
 * the values takes any but a checkbox: the empty ones are left out, and one that is not ticked is like an empty one. */
const FITTING: Record<RollupFn, readonly string[] | 'any' | 'shown' | 'none'> = {
  count: 'none',
  count_values: 'any',
  percent_done: ['status'],
  percent_checked: ['checkbox'],
  sum: NUMBERS,
  min: NUMBERS,
  max: NUMBERS,
  earliest: DATES,
  latest: DATES,
  show_unique: 'shown',
};

/** The properties of the related database that make sense for a calculation. A rollup of a rollup is never worked out. */
export function rollupProperties<P extends PropertyLike>(fn: RollupFn, properties: readonly P[]): P[] {
  const fitting = FITTING[fn];
  if (fitting === 'none') return [];
  return properties.filter((p) => {
    if (fitting === 'any') return p.type !== 'rollup';
    if (fitting === 'shown') return p.type !== 'rollup' && p.type !== 'checkbox';
    const result = p.type === 'formula' ? `:${(p.config as { resultType?: string } | undefined)?.resultType}` : '';
    return fitting.includes(p.type + result);
  });
}

/** True for a rollup that needs a property and has none: it has no result to show. */
export function rollupMissesProperty(config: Partial<RollupConfig>): boolean {
  return config.fn !== undefined && FITTING[config.fn] !== 'none' && !config.targetPropertyId;
}
