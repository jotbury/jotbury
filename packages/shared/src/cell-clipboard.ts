import { parseDateInput } from './databases/parse-date-input.ts';
import type { PropertyType } from './databases/property-types.ts';
import {
  parseIsoDateToEpochMs,
  validateCellValue,
  type DateValue,
  type FileRefValue,
} from './databases/values.ts';

export interface ClipboardProperty {
  id: string;
  type: PropertyType;
  config: unknown;
}

export type CoerceClipboardResult =
  | { ok: true; value: unknown }
  | { ok: false; skip?: true };

function escapeTsvCell(raw: string): string {
  if (/[\t\r\n"]/.test(raw)) {
    return `"${raw.replace(/"/g, '""')}"`;
  }
  return raw;
}

export function buildTsv(rows: readonly (readonly string[])[]): string {
  return rows.map((row) => row.map(escapeTsvCell).join('\t')).join('\n');
}

export function parseTsv(text: string): string[][] {
  if (text.length === 0) return [];
  const normalized = text.replace(/\r\n/g, '\n').replace(/\n$/, '');
  if (normalized.length === 0) return [];

  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (normalized[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"' && cell.length === 0) {
      inQuotes = true;
    } else if (ch === '\t') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }

  row.push(cell);
  rows.push(row);
  return rows;
}

interface OptionLike {
  id: string;
  name: string;
}

function getOptions(config: unknown): OptionLike[] {
  const opts = (config as { options?: unknown } | undefined)?.options;
  if (!Array.isArray(opts)) return [];
  return opts.filter(
    (o): o is OptionLike =>
      Boolean(o) &&
      typeof o === 'object' &&
      typeof (o as OptionLike).id === 'string' &&
      typeof (o as OptionLike).name === 'string',
  );
}

function dateText(value: unknown): string {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return '';
  const dv = value as Partial<DateValue>;
  if (typeof dv.start !== 'string') return '';
  return typeof dv.end === 'string' && dv.end ? `${dv.start} -> ${dv.end}` : dv.start;
}

export function formatCellForClipboard(
  prop: ClipboardProperty,
  value: unknown,
  membersById?: ReadonlyMap<string, string>,
  relationTitles?: ReadonlyMap<string, string>,
): string {
  if (value === null || value === undefined) return '';

  switch (prop.type) {
    case 'title':
    case 'text':
    case 'url':
    case 'email':
    case 'phone':
    case 'created_time':
    case 'last_edited_time':
      return typeof value === 'string' ? value : '';

    case 'number':
    case 'autonumber':
      return typeof value === 'number' && Number.isFinite(value) ? String(value) : '';

    case 'checkbox':
      return value === true ? 'true' : 'false';

    case 'select':
    case 'status': {
      if (typeof value !== 'string') return '';
      const opt = getOptions(prop.config).find((o) => o.id === value);
      return opt ? opt.name : '';
    }

    case 'multi_select': {
      if (!Array.isArray(value)) return '';
      const opts = getOptions(prop.config);
      const names: string[] = [];
      for (const id of value) {
        if (typeof id !== 'string') continue;
        const opt = opts.find((o) => o.id === id);
        if (opt) names.push(opt.name);
      }
      return names.join(', ');
    }

    case 'date':
      return dateText(value);

    case 'person': {
      if (!Array.isArray(value)) return '';
      return value
        .filter((id): id is string => typeof id === 'string')
        .map((id) => membersById?.get(id) ?? id)
        .join(', ');
    }

    case 'created_by':
    case 'last_edited_by':
      return typeof value === 'string' ? (membersById?.get(value) ?? value) : '';

    case 'files': {
      if (!Array.isArray(value)) return '';
      return value
        .filter((f): f is FileRefValue => Boolean(f) && typeof f === 'object' && typeof (f as FileRefValue).name === 'string')
        .map((f) => f.name)
        .join(', ');
    }

    case 'relation': {
      if (!Array.isArray(value)) return '';
      return value
        .filter((id): id is string => typeof id === 'string')
        .map((id) => relationTitles?.get(id) ?? id)
        .join(', ');
    }

    case 'formula':
    case 'rollup': {
      if (typeof value === 'string') return value;
      if (typeof value === 'number' && Number.isFinite(value)) return String(value);
      if (typeof value === 'boolean') return value ? 'true' : 'false';
      // The dates of a rollup that shows values are the only objects in a list.
      if (Array.isArray(value)) return value.map((v) => (typeof v === 'object' ? dateText(v) : String(v))).join(', ');
      return '';
    }
  }
}

export function coerceClipboardValue(
  prop: ClipboardProperty,
  rawText: string,
  options: { today: string },
): CoerceClipboardResult {
  const trimmed = rawText.trim();

  switch (prop.type) {
    case 'files':
    case 'relation':
    case 'person':
    case 'formula':
    case 'rollup':
    case 'autonumber':
    case 'created_time':
    case 'last_edited_time':
    case 'created_by':
    case 'last_edited_by':
      return { ok: false, skip: true };

    case 'title': {
      const cleaned = rawText.replace(/[\r\n]+/g, ' ');
      const res = validateCellValue({ type: 'title', config: prop.config }, cleaned);
      return res.ok ? { ok: true, value: res.value } : { ok: false };
    }

    case 'text':
    case 'url':
    case 'email':
    case 'phone': {
      if (trimmed === '') return { ok: true, value: null };
      const res = validateCellValue({ type: prop.type, config: prop.config }, trimmed);
      return res.ok ? { ok: true, value: res.value } : { ok: false };
    }

    case 'number': {
      if (trimmed === '') return { ok: true, value: null };
      const n = Number(trimmed);
      if (!Number.isFinite(n)) return { ok: false };
      return { ok: true, value: n };
    }

    case 'checkbox': {
      const lower = trimmed.toLowerCase();
      if (lower === 'true' || lower === '1' || lower === 'yes' || lower === 'checked' || lower === 'x') {
        return { ok: true, value: true };
      }
      if (lower === 'false' || lower === '0' || lower === 'no' || lower === 'unchecked' || lower === '') {
        return { ok: true, value: false };
      }
      return { ok: false };
    }

    case 'select':
    case 'status': {
      if (trimmed === '') return { ok: true, value: null };
      const lower = trimmed.toLowerCase();
      const match = getOptions(prop.config).find((o) => o.name.toLowerCase() === lower);
      return match ? { ok: true, value: match.id } : { ok: false };
    }

    case 'multi_select': {
      if (trimmed === '') return { ok: true, value: [] };
      const opts = getOptions(prop.config);
      const parts = trimmed
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      const ids: string[] = [];
      for (const part of parts) {
        const match = opts.find((o) => o.name.toLowerCase() === part.toLowerCase());
        if (!match) return { ok: false };
        ids.push(match.id);
      }
      return { ok: true, value: ids };
    }

    case 'date': {
      if (trimmed === '') return { ok: true, value: null };
      if (parseIsoDateToEpochMs(trimmed) !== null) {
        return { ok: true, value: { start: trimmed } };
      }
      const parsed = parseDateInput(trimmed, options);
      if (parsed === null) return { ok: false };
      return { ok: true, value: { start: parsed } };
    }
  }
}
