export const MIN_COLUMN_WIDTH = 80;
export const MAX_COLUMN_WIDTH = 720;

const TYPE_DEFAULTS: Record<string, number> = {
  title: 260,
  text: 220,
  number: 120,
  checkbox: 80,
  select: 160,
  multi_select: 200,
  status: 150,
  date: 170,
  person: 170,
  url: 220,
  email: 220,
  phone: 150,
  files: 200,
  relation: 200,
  rollup: 150,
  formula: 170,
  autonumber: 110,
  created_time: 170,
  last_edited_time: 170,
  created_by: 150,
  last_edited_by: 150,
};

export function defaultColumnWidth(type: string): number {
  // Own keys only: a type string such as 'constructor' or 'toString' must not resolve to something on Object.prototype.
  return Object.hasOwn(TYPE_DEFAULTS, type) ? TYPE_DEFAULTS[type] : 170;
}

export function clampColumnWidth(width: number): number {
  const rounded = Math.round(width);
  if (!Number.isFinite(rounded)) {
    return 170;
  }
  return Math.min(MAX_COLUMN_WIDTH, Math.max(MIN_COLUMN_WIDTH, rounded));
}

export function autoFitWidth(
  type: string,
  headerLabel: string,
  samples: readonly string[],
  measure: (text: string) => number,
): number {
  const rawHeader = measure(headerLabel);
  const headerWidth = (Number.isFinite(rawHeader) ? rawHeader : 0) + 52;

  let contentWidth = 0;
  const limit = Math.min(samples.length, 50);
  for (let i = 0; i < limit; i++) {
    const sample = samples[i];
    if (sample === '') {
      continue;
    }
    const m = measure(sample);
    const measured = Number.isFinite(m) ? m : 0;
    const w = measured + 28;
    if (w > contentWidth) {
      contentWidth = w;
    }
  }

  let result = Math.max(headerWidth, contentWidth);
  const lower = Math.min(defaultColumnWidth(type), 120);
  if (result < lower) {
    result = lower;
  }
  const upper = type === 'title' ? MAX_COLUMN_WIDTH : 480;
  if (result > upper) {
    result = upper;
  }

  return clampColumnWidth(result);
}
