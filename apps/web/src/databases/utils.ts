import type {
  DateValue,
  FilterOp,
  NumberConfig,
  PropertyType,
  RollupConfig,
  RollupFn,
  SelectColor,
  SelectConfig,
  SelectOption,
  StatusConfig,
  StatusGroup,
  StatusOption,
  ViewConfig,
  ViewType,
} from '@jotbury/shared';
import type {
  DatabaseProperty,
  WorkspaceRole,
} from '../api.ts';

/** What the menu calls a calculation of a rollup. */
export function rollupFnLabel(fn: RollupFn): string {
  return fn === 'show_unique' ? 'show unique values' : fn.replace(/_/g, ' ');
}

/** How long a search box waits after a key before it asks the server. */
export const SEARCH_PAUSE_MS = 250;

export function canEditRole(role: WorkspaceRole | undefined): boolean {
  return role === 'owner' || role === 'admin' || role === 'editor';
}

export const PROPERTY_TYPE_LABELS: Record<PropertyType, string> = {
  title: 'Title',
  text: 'Text',
  number: 'Number',
  select: 'Select',
  multi_select: 'Multi-select',
  status: 'Status',
  date: 'Date',
  person: 'Person',
  checkbox: 'Checkbox',
  url: 'URL',
  email: 'Email',
  phone: 'Phone',
  files: 'Files',
  relation: 'Relation',
  formula: 'Formula',
  autonumber: 'Autonumber',
  rollup: 'Rollup',
  created_time: 'Created time',
  last_edited_time: 'Last edited time',
  created_by: 'Created by',
  last_edited_by: 'Last edited by',
};

export const VIEW_TYPE_LABELS: Record<ViewType, string> = {
  table: 'Table',
  board: 'Board',
  timeline: 'Timeline',
  calendar: 'Calendar',
  list: 'List',
  gallery: 'Gallery',
};

export const STATUS_GROUP_LABELS: Record<StatusGroup, string> = {
  not_started: 'To-do',
  in_progress: 'In progress',
  done: 'Complete',
};

export const FILTER_OP_LABELS: Record<FilterOp, string> = {
  eq: 'is',
  ne: 'is not',
  contains: 'contains',
  is_empty: 'is empty',
  is_not_empty: 'is not empty',
  gt: '>',
  gte: '>=',
  lt: '<',
  lte: '<=',
  before: 'is before',
  after: 'is after',
  on_or_before: 'is on or before',
  on_or_after: 'is on or after',
  in: 'is any of',
  has_any: 'contains',
  has_none: 'does not contain',
};

export const SELECT_COLOR_LABELS: Record<SelectColor, string> = {
  default: 'Default',
  gray: 'Gray',
  brown: 'Brown',
  orange: 'Orange',
  yellow: 'Yellow',
  green: 'Green',
  blue: 'Blue',
  purple: 'Purple',
  pink: 'Pink',
  red: 'Red',
};

export function getSelectOptions(prop: DatabaseProperty): SelectOption[] {
  const cfg = prop.config as Partial<SelectConfig> | undefined;
  return Array.isArray(cfg?.options) ? cfg.options : [];
}

export function getStatusOptions(prop: DatabaseProperty): StatusOption[] {
  const cfg = prop.config as Partial<StatusConfig> | undefined;
  return Array.isArray(cfg?.options) ? cfg.options : [];
}

export function findOption(
  prop: DatabaseProperty,
  optionId: unknown,
): SelectOption | StatusOption | undefined {
  if (typeof optionId !== 'string') return undefined;
  if (prop.type === 'status') {
    return getStatusOptions(prop).find((o) => o.id === optionId);
  }
  return getSelectOptions(prop).find((o) => o.id === optionId);
}

export function isDateValue(v: unknown): v is DateValue {
  return (
    typeof v === 'object' &&
    v !== null &&
    !Array.isArray(v) &&
    typeof (v as { start?: unknown }).start === 'string'
  );
}

export function toIsoDatePart(iso: string): string {
  return iso.slice(0, 10);
}

export function todayIso(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function parseUtcDate(isoDate: string): Date {
  const [y, m, d] = toIsoDatePart(isoDate).split('-').map(Number);
  return new Date(Date.UTC(y || 2026, (m || 1) - 1, d || 1));
}

export function addDaysIso(isoDate: string, deltaDays: number): string {
  const d = parseUtcDate(isoDate);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

export function diffDaysIso(startIso: string, endIso: string): number {
  const a = parseUtcDate(startIso).getTime();
  const b = parseUtcDate(endIso).getTime();
  return Math.round((b - a) / 86_400_000);
}

const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function formatDateShort(iso: string): string {
  const part = toIsoDatePart(iso);
  const [y, m, d] = part.split('-').map(Number);
  if (!y || !m || !d) return iso;
  const currentYear = new Date().getFullYear();
  const monthLabel = MONTH_SHORT[m - 1] ?? String(m);
  return y === currentYear ? `${monthLabel} ${d}` : `${monthLabel} ${d}, ${y}`;
}

// A value that carries a time always shows it (the time is part of the value). `_includeTime` is the column
// setting and is kept for callers; it no longer hides a time that is stored.
export function formatDateWithOptionalTime(iso: string, _includeTime = false): string {
  if (!iso.includes('T')) {
    return formatDateShort(iso);
  }
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return formatDateShort(iso);
  const currentYear = new Date().getFullYear();
  const dateStr = d.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: d.getFullYear() === currentYear ? undefined : 'numeric',
  });
  const timeStr = d.toLocaleTimeString(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  });
  return `${dateStr}, ${timeStr}`;
}

export function toLocalTimePart(iso: string): string {
  if (!iso.includes('T')) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function combineDateAndTimeIso(datePart: string, timePart: string): string {
  if (!timePart) return datePart;
  const [y, m, day] = datePart.split('-').map(Number);
  const [hh, mm] = timePart.split(':').map(Number);
  if (!y || !m || !day || hh === undefined || mm === undefined || Number.isNaN(hh) || Number.isNaN(mm)) {
    return datePart;
  }
  const local = new Date(y, m - 1, day, hh, mm, 0, 0);
  const offsetMin = -local.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const absMin = Math.abs(offsetMin);
  const offH = String(Math.floor(absMin / 60)).padStart(2, '0');
  const offM = String(absMin % 60).padStart(2, '0');
  return `${datePart}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00${sign}${offH}:${offM}`;
}

export function formatDateRange(val: DateValue, includeTime = false): string {
  const start = formatDateWithOptionalTime(val.start, includeTime);
  if (val.end && (val.end !== val.start)) {
    if (!val.start.includes('T') && toIsoDatePart(val.end) === toIsoDatePart(val.start)) {
      return start;
    }
    return `${start} \u2192 ${formatDateWithOptionalTime(val.end, includeTime)}`;
  }
  return start;
}

export function formatTimestamp(iso: unknown): string {
  if (typeof iso !== 'string' || !iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

export function formatNumberValue(val: unknown, config: unknown): string {
  if (typeof val !== 'number' || !Number.isFinite(val)) return '';
  const cfg = (config ?? {}) as Partial<NumberConfig>;
  const precision = typeof cfg.precision === 'number' ? cfg.precision : undefined;
  if (cfg.format === 'percent') {
    const pct = val * 100;
    return `${precision !== undefined ? pct.toFixed(precision) : Math.round(pct * 100) / 100}%`;
  }
  if (cfg.format === 'currency') {
    const cur = cfg.currency || '$';
    return `${cur}${val.toLocaleString(undefined, {
      minimumFractionDigits: precision ?? 2,
      maximumFractionDigits: precision ?? 2,
    })}`;
  }
  return precision !== undefined ? val.toFixed(precision) : val.toLocaleString();
}

/** Read-only, a list (the function "show unique values") separated by commas. */
export function formatRollupValue(val: unknown, config: unknown): string {
  if (val === null || val === undefined) return '';
  if (Array.isArray(val)) return val.map((v) => (isDateValue(v) ? formatDateRange(v) : formatRollupValue(v, null))).join(', ');
  const cfg = (config ?? {}) as Partial<RollupConfig>;
  if ((cfg.fn === 'percent_done' || cfg.fn === 'percent_checked') && typeof val === 'number') {
    return `${Math.round(val * 100)}%`;
  }
  if ((cfg.fn === 'earliest' || cfg.fn === 'latest') && typeof val === 'string') {
    return formatDateShort(val);
  }
  if (typeof val === 'number') {
    return Number.isInteger(val) ? String(val) : val.toFixed(2);
  }
  return String(val);
}

export function isSafeLinkUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'mailto:';
  } catch {
    return false;
  }
}

export function getOrderedProperties(
  properties: readonly DatabaseProperty[],
  config: ViewConfig | undefined,
): DatabaseProperty[] {
  const order = config?.propertyOrder;
  if (!order || order.length === 0) {
    return [...properties];
  }
  const byId = new Map(properties.map((p) => [p.id, p]));
  const result: DatabaseProperty[] = [];
  const seen = new Set<string>();
  for (const id of order) {
    const prop = byId.get(id);
    if (prop && !seen.has(id)) {
      result.push(prop);
      seen.add(id);
    }
  }
  for (const prop of properties) {
    if (!seen.has(prop.id)) {
      result.push(prop);
    }
  }
  return result;
}

export function getVisibleProperties(
  properties: readonly DatabaseProperty[],
  config: ViewConfig | undefined,
): DatabaseProperty[] {
  const ordered = getOrderedProperties(properties, config);
  const vis = config?.visibleProperties;
  if (!vis || vis.length === 0) {
    return ordered;
  }
  const visSet = new Set(vis);
  // Always keep title property visible in table views.
  const filtered = ordered.filter((p) => p.type === 'title' || visSet.has(p.id));
  return filtered.length > 0 ? filtered : ordered;
}

export function getMonthGrid(year: number, monthIndex: number): Array<{ iso: string; day: number; inMonth: boolean }> {
  const first = new Date(Date.UTC(year, monthIndex, 1));
  const startDow = first.getUTCDay(); // 0 = Sun
  const startDate = new Date(Date.UTC(year, monthIndex, 1 - startDow));
  const cells: Array<{ iso: string; day: number; inMonth: boolean }> = [];
  for (let i = 0; i < 42; i++) {
    const d = new Date(startDate.getTime() + i * 86_400_000);
    cells.push({
      iso: d.toISOString().slice(0, 10),
      day: d.getUTCDate(),
      inMonth: d.getUTCMonth() === monthIndex,
    });
  }
  // Drop trailing week if all 7 days are in the next month.
  if (cells.slice(35).every((c) => !c.inMonth)) {
    return cells.slice(0, 35);
  }
  return cells;
}

export function memberInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}
