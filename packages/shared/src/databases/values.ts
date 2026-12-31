import {
  isComputedPropertyType,
  type PropertyType,
  type RelationConfig,
  type SelectConfig,
  type StatusConfig,
} from './property-types.ts';

export const MAX_TEXT_LENGTH = 10_000;
export const MAX_TITLE_LENGTH = 500;
export const MAX_URL_LENGTH = 2048;
export const MAX_EMAIL_LENGTH = 320;
export const MAX_PHONE_LENGTH = 50;
export const MAX_MULTI_SELECT_ITEMS = 100;
export const MAX_PERSON_ITEMS = 50;
export const MAX_RELATION_ITEMS = 500;
export const MAX_FILES_ITEMS = 10;
export const MAX_FILE_NAME_LENGTH = 200;

export interface FileRefValue {
  fileId: string;
  name: string;
}

export interface DateValue {
  start: string;
  end?: string | null;
}

export type CellValue =
  | string
  | number
  | boolean
  | null
  | string[]
  | FileRefValue[]
  | DateValue;

export interface PropertyDescriptor {
  type: PropertyType;
  config: unknown;
}

export type ValidationResult<T = CellValue> =
  | { ok: true; value: T }
  | { ok: false; error: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Email cells hold any text (like Notion); only a real address becomes a mailto link. */
export function isLinkableEmail(raw: string): boolean {
  return EMAIL_RE.test(raw);
}
const UNSAFE_URL_SCHEME_RE = /^(?:javascript|data|vbscript|file|blob):/i;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})$/;

export function isValidUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

/** A day of the calendar, without a time of day. */
export function isIsoDay(input: string): boolean {
  return ISO_DATE_RE.test(input) && parseIsoDateToEpochMs(input) !== null;
}

/**
 * Parse an ISO 8601 date (`YYYY-MM-DD`) or datetime (`YYYY-MM-DDTHH:mm(:ss(.sss)?)?(Z|±HH:mm)`)
 * into epoch milliseconds, verifying calendar validity (e.g. rejects 2026-02-30).
 * Returns null if invalid.
 */
export function parseIsoDateToEpochMs(input: string): number | null {
  if (typeof input !== 'string') return null;

  const dateMatch = ISO_DATE_RE.exec(input);
  if (dateMatch) {
    const year = Number(dateMatch[1]);
    const month = Number(dateMatch[2]);
    const day = Number(dateMatch[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    const ms = Date.UTC(year, month - 1, day);
    const d = new Date(ms);
    if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
      return null;
    }
    return ms;
  }

  const dtMatch = ISO_DATETIME_RE.exec(input);
  if (dtMatch) {
    const year = Number(dtMatch[1]);
    const month = Number(dtMatch[2]);
    const day = Number(dtMatch[3]);
    const hour = Number(dtMatch[4]);
    const minute = Number(dtMatch[5]);
    const second = dtMatch[6] !== undefined ? Number(dtMatch[6]) : 0;
    if (
      month < 1 ||
      month > 12 ||
      day < 1 ||
      day > 31 ||
      hour > 23 ||
      minute > 59 ||
      second > 59
    ) {
      return null;
    }
    // Check calendar date validity independently of timezone offset.
    const cal = new Date(Date.UTC(year, month - 1, day));
    if (cal.getUTCFullYear() !== year || cal.getUTCMonth() !== month - 1 || cal.getUTCDate() !== day) {
      return null;
    }
    const tz = dtMatch[8];
    if (tz !== 'Z') {
      const tzH = Number(tz.slice(1, 3));
      const tzM = Number(tz.slice(4, 6));
      if (tzH > 23 || tzM > 59) return null;
    }
    const ms = Date.parse(input);
    return Number.isFinite(ms) ? ms : null;
  }

  return null;
}

function dedupeStrings(arr: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const s of arr) {
    if (!seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}

function getOptionIdSet(config: unknown): Set<string> {
  const opts = (config as SelectConfig | StatusConfig | undefined)?.options;
  if (!Array.isArray(opts)) return new Set();
  const ids = new Set<string>();
  for (const opt of opts) {
    if (opt && typeof opt === 'object' && typeof opt.id === 'string') {
      ids.add(opt.id);
    }
  }
  return ids;
}

export function validateCellValue(
  prop: PropertyDescriptor,
  raw: unknown,
  /**
   * The links that a relation cell shows this person now. There can be more of them than one save may set (somebody else
   * added links to rows that they could not see): a list that adds nothing to them is within the limits.
   */
  linked: ReadonlySet<unknown> = new Set(),
): ValidationResult {
  if (isComputedPropertyType(prop.type)) {
    return { ok: false, error: `property of type "${prop.type}" is read-only` };
  }

  switch (prop.type) {
    case 'title': {
      if (raw === null) return { ok: true, value: '' };
      if (typeof raw !== 'string') return { ok: false, error: 'title must be a string' };
      if (raw.length > MAX_TITLE_LENGTH) {
        return { ok: false, error: `title exceeds ${MAX_TITLE_LENGTH} characters` };
      }
      return { ok: true, value: raw };
    }

    case 'text': {
      if (raw === null) return { ok: true, value: null };
      if (typeof raw !== 'string') return { ok: false, error: 'text must be a string or null' };
      if (raw.length > MAX_TEXT_LENGTH) {
        return { ok: false, error: `text exceeds ${MAX_TEXT_LENGTH} characters` };
      }
      return { ok: true, value: raw };
    }

    case 'number': {
      if (raw === null) return { ok: true, value: null };
      if (typeof raw !== 'number' || !Number.isFinite(raw)) {
        return { ok: false, error: 'number must be a finite number or null' };
      }
      return { ok: true, value: raw };
    }

    case 'select':
    case 'status': {
      if (raw === null) return { ok: true, value: null };
      if (typeof raw !== 'string') {
        return { ok: false, error: `${prop.type} must be an option id string or null` };
      }
      const allowed = getOptionIdSet(prop.config);
      if (!allowed.has(raw)) {
        return { ok: false, error: `unknown option id for ${prop.type}` };
      }
      return { ok: true, value: raw };
    }

    case 'multi_select': {
      if (raw === null) return { ok: true, value: [] };
      if (!Array.isArray(raw)) return { ok: false, error: 'multi_select must be an array of option ids' };
      if (raw.length > MAX_MULTI_SELECT_ITEMS) {
        return { ok: false, error: `multi_select exceeds ${MAX_MULTI_SELECT_ITEMS} items` };
      }
      const allowed = getOptionIdSet(prop.config);
      const ids: string[] = [];
      for (const item of raw) {
        if (typeof item !== 'string' || !allowed.has(item)) {
          return { ok: false, error: 'multi_select contains unknown option id' };
        }
        ids.push(item);
      }
      return { ok: true, value: dedupeStrings(ids) };
    }

    case 'date': {
      if (raw === null) return { ok: true, value: null };
      if (typeof raw !== 'object' || Array.isArray(raw)) {
        return { ok: false, error: 'date must be an object { start, end? } or null' };
      }
      const obj = raw as Record<string, unknown>;
      const keys = Object.keys(obj);
      for (const k of keys) {
        if (k !== 'start' && k !== 'end') {
          return { ok: false, error: `unexpected key "${k}" in date value` };
        }
      }
      if (typeof obj.start !== 'string') {
        return { ok: false, error: 'date.start must be an ISO date or datetime string' };
      }
      const startMs = parseIsoDateToEpochMs(obj.start);
      if (startMs === null) {
        return { ok: false, error: 'date.start is not a valid ISO date or datetime' };
      }
      if (obj.end === undefined || obj.end === null) {
        return { ok: true, value: { start: obj.start } };
      }
      if (typeof obj.end !== 'string') {
        return { ok: false, error: 'date.end must be an ISO date or datetime string or null' };
      }
      const endMs = parseIsoDateToEpochMs(obj.end);
      if (endMs === null) {
        return { ok: false, error: 'date.end is not a valid ISO date or datetime' };
      }
      if (endMs < startMs) {
        return { ok: false, error: 'date.end must be on or after date.start' };
      }
      return { ok: true, value: { start: obj.start, end: obj.end } };
    }

    case 'person': {
      if (raw === null) return { ok: true, value: [] };
      if (!Array.isArray(raw)) return { ok: false, error: 'person must be an array of user ids' };
      if (raw.length > MAX_PERSON_ITEMS) {
        return { ok: false, error: `person exceeds ${MAX_PERSON_ITEMS} items` };
      }
      const ids: string[] = [];
      for (const item of raw) {
        if (!isValidUuid(item)) {
          return { ok: false, error: 'person items must be valid user UUIDs' };
        }
        ids.push(item);
      }
      return { ok: true, value: dedupeStrings(ids) };
    }

    case 'checkbox': {
      if (typeof raw !== 'boolean') {
        return { ok: false, error: 'checkbox must be a boolean' };
      }
      return { ok: true, value: raw };
    }

    case 'url': {
      if (raw === null) return { ok: true, value: null };
      if (typeof raw !== 'string') return { ok: false, error: 'url must be a string or null' };
      const trimmed = raw.trim();
      if (trimmed.length === 0 || trimmed.length > MAX_URL_LENGTH) {
        return { ok: false, error: `url must be 1..${MAX_URL_LENGTH} characters` };
      }
      if (/[\r\n]/.test(trimmed)) {
        return { ok: false, error: 'url must not contain line breaks' };
      }
      // Notion accepts any text in a link field. Jotbury keeps the text and only the web view decides
      // whether it is a safe link; schemes that run code or read local data are never stored.
      if (UNSAFE_URL_SCHEME_RE.test(trimmed)) {
        return { ok: false, error: 'url scheme is not allowed' };
      }
      return { ok: true, value: trimmed };
    }

    case 'email': {
      if (raw === null) return { ok: true, value: null };
      if (typeof raw !== 'string') return { ok: false, error: 'email must be a string or null' };
      const trimmed = raw.trim();
      if (trimmed.length === 0 || trimmed.length > MAX_EMAIL_LENGTH) {
        return { ok: false, error: `email must be 1..${MAX_EMAIL_LENGTH} characters` };
      }
      if (/[\r\n]/.test(trimmed)) {
        return { ok: false, error: 'email must not contain line breaks' };
      }
      return { ok: true, value: trimmed };
    }

    case 'phone': {
      if (raw === null) return { ok: true, value: null };
      if (typeof raw !== 'string') return { ok: false, error: 'phone must be a string or null' };
      const trimmed = raw.trim();
      if (trimmed.length === 0) return { ok: true, value: null };
      if (trimmed.length > MAX_PHONE_LENGTH) {
        return { ok: false, error: `phone exceeds ${MAX_PHONE_LENGTH} characters` };
      }
      if (/\r|\n/.test(trimmed)) {
        return { ok: false, error: 'phone must not contain line breaks' };
      }
      // Loose international validation: starts with a digit or +, digits with optional
      // spaces, parentheses, dots and dashes; 2..15 digits in total.
      if (!/^[+\d][\d ()\-.]*$/.test(trimmed)) {
        return { ok: false, error: 'phone contains invalid characters' };
      }
      const digitCount = trimmed.replace(/\D/g, '').length;
      if (digitCount < 2 || digitCount > 15) {
        return { ok: false, error: 'phone must contain 2 to 15 digits' };
      }
      return { ok: true, value: trimmed };
    }

    case 'relation': {
      if (raw === null) return { ok: true, value: [] };
      if (!Array.isArray(raw)) return { ok: false, error: 'relation must be an array of page ids' };
      const adds = raw.some((id) => !linked.has(id));
      if (raw.length > MAX_RELATION_ITEMS && adds) {
        return { ok: false, error: `relation exceeds ${MAX_RELATION_ITEMS} items` };
      }
      const ids: string[] = [];
      for (const item of raw) {
        if (!isValidUuid(item)) {
          return { ok: false, error: 'relation items must be valid page UUIDs' };
        }
        ids.push(item);
      }
      const unique = dedupeStrings(ids);
      const limit = (prop.config as Partial<RelationConfig> | undefined)?.limit ?? 'many';
      if (limit === 'one' && unique.length > 1 && adds) {
        return { ok: false, error: 'relation property allows at most one linked row' };
      }
      return { ok: true, value: unique };
    }

    case 'files': {
      if (raw === null) return { ok: true, value: [] };
      if (!Array.isArray(raw)) return { ok: false, error: 'files must be an array of { fileId, name }' };
      if (raw.length > MAX_FILES_ITEMS) {
        return { ok: false, error: `files exceeds ${MAX_FILES_ITEMS} items` };
      }
      const seen = new Set<string>();
      const out: FileRefValue[] = [];
      for (const item of raw) {
        if (item === null || typeof item !== 'object' || Array.isArray(item)) {
          return { ok: false, error: 'files items must be objects { fileId, name }' };
        }
        const obj = item as Record<string, unknown>;
        for (const k of Object.keys(obj)) {
          if (k !== 'fileId' && k !== 'name') {
            return { ok: false, error: `unexpected key "${k}" in files item` };
          }
        }
        if (!isValidUuid(obj.fileId)) {
          return { ok: false, error: 'files items must have a valid fileId UUID' };
        }
        if (typeof obj.name !== 'string') {
          return { ok: false, error: 'files items must have a name string' };
        }
        const trimmedName = obj.name.trim();
        if (trimmedName.length === 0 || trimmedName.length > MAX_FILE_NAME_LENGTH) {
          return { ok: false, error: `files item name must be 1..${MAX_FILE_NAME_LENGTH} characters` };
        }
        if (!seen.has(obj.fileId)) {
          seen.add(obj.fileId);
          out.push({ fileId: obj.fileId, name: trimmedName });
        }
      }
      return { ok: true, value: out };
    }

    default:
      return { ok: false, error: `unsupported property type` };
  }
}
