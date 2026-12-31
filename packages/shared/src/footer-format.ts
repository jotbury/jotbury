import type { PropertyType } from './databases/property-types.ts';
import type { FooterKind } from './databases/views.ts';

const BASE_FOOTER_KINDS: readonly FooterKind[] = [
  'count',
  'count_values',
  'count_empty',
  'percent_filled',
  'percent_empty',
];

const NUMERIC_FOOTER_KINDS: readonly FooterKind[] = [
  ...BASE_FOOTER_KINDS,
  'sum',
  'average',
  'min',
  'max',
];

const DATE_FOOTER_KINDS: readonly FooterKind[] = [
  ...BASE_FOOTER_KINDS,
  'earliest',
  'latest',
];

export const FOOTER_KIND_LABELS: Record<FooterKind, string> = {
  count: 'Count',
  count_values: 'Count values',
  count_empty: 'Count empty',
  percent_filled: 'Percent filled',
  percent_empty: 'Percent empty',
  sum: 'Sum',
  average: 'Average',
  min: 'Min',
  max: 'Max',
  earliest: 'Earliest',
  latest: 'Latest',
};

const NUMERIC_ROLLUP_FNS = new Set([
  'count',
  'count_values',
  'percent_done',
  'percent_checked',
  'sum',
  'min',
  'max',
]);

export function getValidFooterKinds(
  propertyType: PropertyType,
  config?: unknown,
): FooterKind[] {
  if (propertyType === 'number' || propertyType === 'autonumber') {
    return [...NUMERIC_FOOTER_KINDS];
  }
  if (
    propertyType === 'date' ||
    propertyType === 'created_time' ||
    propertyType === 'last_edited_time'
  ) {
    return [...DATE_FOOTER_KINDS];
  }
  if (propertyType === 'formula') {
    const rt = (config as { resultType?: unknown } | undefined)?.resultType;
    if (rt === 'number') return [...NUMERIC_FOOTER_KINDS];
    if (rt === 'date') return [...DATE_FOOTER_KINDS];
  }
  if (propertyType === 'rollup') {
    const fn = (config as { fn?: unknown } | undefined)?.fn;
    if (typeof fn === 'string' && NUMERIC_ROLLUP_FNS.has(fn)) {
      return [...NUMERIC_FOOTER_KINDS];
    }
    if (fn === 'earliest' || fn === 'latest') {
      return [...DATE_FOOTER_KINDS];
    }
  }
  return [...BASE_FOOTER_KINDS];
}

function prefixForKind(kind: FooterKind, propertyType?: PropertyType): string {
  switch (kind) {
    case 'count':
      return 'Count';
    case 'count_values':
      return propertyType === 'files' ? 'Files' : 'Values';
    case 'count_empty':
      return 'Empty';
    case 'percent_empty':
      return 'Empty';
    case 'percent_filled':
      return propertyType === 'checkbox' || propertyType === 'status' ? 'Done' : 'Filled';
    case 'sum':
      return 'Sum';
    case 'average':
      return 'Average';
    case 'min':
      return 'Min';
    case 'max':
      return 'Max';
    case 'earliest':
      return 'Earliest';
    case 'latest':
      return 'Latest';
  }
}

function formatFooterDate(
  iso: string,
  locale?: string,
  currentYear = new Date().getFullYear(),
): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const sameYear = d.getUTCFullYear() === currentYear;
  return new Intl.DateTimeFormat(locale, {
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
    timeZone: 'UTC',
  }).format(d);
}

export function formatFooterValue(
  kind: FooterKind,
  value: number | string | null | undefined,
  options?: {
    propertyType?: PropertyType;
    truncated?: boolean;
    locale?: string;
    currentYear?: number;
  },
): string {
  const prefix = prefixForKind(kind, options?.propertyType);
  const suffix = options?.truncated ? '…' : '';

  if (value === null || value === undefined) {
    return `${prefix}: —${suffix}`;
  }

  const locale = options?.locale;

  if (kind === 'percent_filled' || kind === 'percent_empty') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return `${prefix}: —${suffix}`;
    }
    const pct = new Intl.NumberFormat(locale, {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    }).format(value);
    return `${prefix}: ${pct}%${suffix}`;
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return `${prefix}: —${suffix}`;
    }
    const formatted = new Intl.NumberFormat(locale, {
      maximumFractionDigits: kind === 'average' ? 2 : 6,
    }).format(value);
    return `${prefix}: ${formatted}${suffix}`;
  }

  return `${prefix}: ${formatFooterDate(value, locale, options?.currentYear)}${suffix}`;
}
