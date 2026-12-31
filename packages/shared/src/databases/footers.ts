import type { PropertyType } from './property-types.ts';
import { parseIsoDateToEpochMs } from './values.ts';
import type { FooterKind } from './views.ts';

const NUMERIC_PROPERTY_TYPES: ReadonlySet<PropertyType> = new Set<PropertyType>([
  'number',
  'autonumber',
]);

const DATE_PROPERTY_TYPES: ReadonlySet<PropertyType> = new Set<PropertyType>([
  'date',
  'created_time',
  'last_edited_time',
]);

const DYNAMIC_PROPERTY_TYPES: ReadonlySet<PropertyType> = new Set<PropertyType>([
  'formula',
  'rollup',
]);

function isFilledValue(propertyType: PropertyType, value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (propertyType === 'checkbox') return value === true;
  if (typeof value === 'string') return value.length > 0;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'boolean') return true;
  if (value instanceof Date) return Number.isFinite(value.getTime());
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if ('error' in obj) return false;
    if ('start' in obj) return typeof obj.start === 'string' && obj.start.length > 0;
    return Object.keys(obj).length > 0;
  }
  return false;
}

function round1Decimal(n: number): number {
  return Math.round(n * 10) / 10;
}

function extractNumbers(values: readonly unknown[]): number[] {
  const out: number[] = [];
  for (const v of values) {
    if (typeof v === 'number' && Number.isFinite(v)) {
      out.push(v);
    }
  }
  return out;
}

function extractDateEpochMs(value: unknown, preferEnd: boolean): number | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === 'string') {
    return parseIsoDateToEpochMs(value);
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as { start?: unknown; end?: unknown };
    const candidate = preferEnd && typeof obj.end === 'string' ? obj.end : obj.start;
    if (typeof candidate === 'string') {
      return parseIsoDateToEpochMs(candidate);
    }
  }
  return null;
}

function computeDateExtreme(values: readonly unknown[], mode: 'min' | 'max'): string | null {
  const preferEnd = mode === 'max';
  let bestMs: number | null = null;
  for (const v of values) {
    const ms = extractDateEpochMs(v, preferEnd);
    if (ms === null) continue;
    if (bestMs === null || (mode === 'min' ? ms < bestMs : ms > bestMs)) {
      bestMs = ms;
    }
  }
  return bestMs === null ? null : new Date(bestMs).toISOString();
}

export function computeFooter(
  kind: FooterKind,
  propertyType: PropertyType,
  values: readonly unknown[],
): number | string | null {
  if (kind === 'count') {
    return values.length;
  }

  if (
    kind === 'count_values' ||
    kind === 'count_empty' ||
    kind === 'percent_empty' ||
    kind === 'percent_filled'
  ) {
    let filled = 0;
    for (const v of values) {
      if (isFilledValue(propertyType, v)) filled++;
    }
    if (kind === 'count_values') return filled;
    const empty = values.length - filled;
    if (kind === 'count_empty') return empty;
    if (values.length === 0) return null;
    if (kind === 'percent_empty') return round1Decimal((empty / values.length) * 100);
    return round1Decimal((filled / values.length) * 100);
  }

  if (kind === 'sum' || kind === 'average') {
    if (!NUMERIC_PROPERTY_TYPES.has(propertyType) && !DYNAMIC_PROPERTY_TYPES.has(propertyType)) {
      return null;
    }
    const nums = extractNumbers(values);
    if (nums.length === 0) return null;
    const sum = nums.reduce((acc, n) => acc + n, 0);
    return kind === 'sum' ? sum : sum / nums.length;
  }

  if (kind === 'earliest' || kind === 'latest') {
    if (!DATE_PROPERTY_TYPES.has(propertyType) && !DYNAMIC_PROPERTY_TYPES.has(propertyType)) {
      return null;
    }
    return computeDateExtreme(values, kind === 'earliest' ? 'min' : 'max');
  }

  // kind === 'min' || kind === 'max'
  if (NUMERIC_PROPERTY_TYPES.has(propertyType)) {
    const nums = extractNumbers(values);
    if (nums.length === 0) return null;
    return kind === 'min' ? Math.min(...nums) : Math.max(...nums);
  }
  if (DATE_PROPERTY_TYPES.has(propertyType)) {
    return computeDateExtreme(values, kind);
  }
  if (DYNAMIC_PROPERTY_TYPES.has(propertyType)) {
    const nums = extractNumbers(values);
    if (nums.length > 0) {
      return kind === 'min' ? Math.min(...nums) : Math.max(...nums);
    }
    return computeDateExtreme(values, kind);
  }
  return null;
}
