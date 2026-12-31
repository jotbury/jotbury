// Jotbury — database CSV export/import (Stream S6).
//
// Export: GET /databases/:id/export.csv — every row, properties in position
// order, RFC 4180 quoting, CRLF line endings. Cells that begin with = + - @
// tab or CR are prefixed with a single quote (formula-injection defence for
// spreadsheet consumers).
//
// Import: POST /databases/:id/import.csv — multipart file or text body,
// 5 MB / 20 000 row caps. ?dryRun=1 returns columns + a type guess + the first
// 20 rows. The real import takes a mapping { csvColumn -> propertyId |
// 'new:<type>:<name>' | null }, creates missing properties/select options,
// coerces and validates every value with the SAME validators the row API uses,
// and creates the rows in one all-or-nothing transaction. Row errors are
// reported by line number before anything is written.

import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { parse as parseCsv } from 'csv-parse/sync';
import type { Prisma } from '@prisma/client';
import {
  positionAfter,
  parseIsoDateToEpochMs,
  validateCellValue,
  validatePropertyConfig,
  type PropertyType,
  type RollupConfig,
  type SelectConfig,
  type StatusConfig,
} from '@jotbury/shared';
import { withIdentity } from '../middleware/auth.ts';
import { ensurePagesLocked, markPagesCreated } from '../page-locks.ts';
import { audit, AUDIT_ACTIONS } from '../audit.ts';
import { NotFoundError, requireRole } from '../permissions.ts';
import { BadRequestError } from './service.ts';
import {
  computeRollupValue,
  hydratePageValues,
  liveFormulaState,
  loadRollupContext,
  upsertRowValue,
  type DbPropertyRecord,
} from './values.ts';
import { linkIds } from './relation-links.ts';
import { allocateAutonumber, recomputeFormulasForRows } from './formula.ts';
import { ConflictError, hashIdempotencyRequest } from './idempotency.ts';
import {
  buildInheritedPageData,
  BULK_WRITE,
  requireDatabaseUnlocked,
  requireRowWriteAccess,
  resolveInheritedPageScope,
} from './page-access.ts';

export const CSV_MAX_BYTES = 5 * 1024 * 1024;
export const CSV_MAX_ROWS = 20_000;
export const CSV_EXPORT_MAX_ROWS = 50_000;
export const CSV_EXPORT_PAGE_SIZE = 500;

export class PayloadTooLargeError extends Error {
  readonly statusCode = 413;
  constructor(message: string) {
    super(message);
  }
}

class CsvValidationFailedError extends Error {
  readonly result: CsvImportResult;
  constructor(result: CsvImportResult) {
    super('CSV validation failed');
    this.result = result;
  }
}

// Property types that `new:<type>:<name>` may create during an import.
const IMPORT_NEW_TYPES = new Set<PropertyType>([
  'text',
  'number',
  'select',
  'multi_select',
  'status',
  'date',
  'checkbox',
  'url',
  'email',
  'phone',
]);

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

function rfc4180Cell(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

/** Formula-injection defence: neutralise spreadsheet formula triggers, including after leading whitespace. */
function guardFormulaInjection(value: string): string {
  if (value.length === 0) return value;
  if (/^[\t\r]/.test(value)) return `'${value}`;
  const trimmed = value.replace(/^[ \t\r\n]+/, '');
  if (trimmed.length > 0 && ['=', '+', '-', '@'].includes(trimmed[0])) {
    return `'${value}`;
  }
  return value;
}

function csvString(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map((v) => csvString(v)).join(', ');
  if (typeof value === 'object') {
    const o = value as Record<string, unknown>;
    if (typeof o.start === 'string') {
      return typeof o.end === 'string' ? `${o.start}/${o.end}` : o.start;
    }
    if (typeof o.error === 'string') return `Error: ${o.error}`;
  }
  return '';
}

async function formatCsvBatch(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  properties: DbPropertyRecord[],
  pages: Array<{
    id: string;
    workspaceId: string;
    databaseId: string | null;
    title: string;
    icon: string | null;
    position: string;
    createdBy: string | null;
    createdAt: Date;
    updatedBy: string | null;
    updatedAt: Date;
  }>,
): Promise<string> {
  const stored =
    pages.length > 0
      ? await tx.databaseRowValue.findMany({
          where: { pageId: { in: pages.map((p) => p.id) } },
          select: { pageId: true, propertyId: true, value: true },
        })
      : [];
  const valueByKey = new Map<string, unknown>();
  for (const r of stored) valueByKey.set(`${r.pageId}:${r.propertyId}`, r.value);

  // Member names for person / created_by / last_edited_by.
  const memberIds = new Set<string>();
  for (const p of pages) {
    if (p.createdBy) memberIds.add(p.createdBy);
    if (p.updatedBy) memberIds.add(p.updatedBy);
  }
  for (const r of stored) {
    if (Array.isArray(r.value)) {
      for (const v of r.value) if (typeof v === 'string') memberIds.add(v);
    }
  }
  const members =
    memberIds.size > 0
      ? await tx.workspaceMember.findMany({
          where: { workspaceId, userId: { in: [...memberIds] } },
          select: { userId: true, user: { select: { name: true } } },
        })
      : [];
  const memberName = new Map<string, string>();
  for (const m of members) memberName.set(m.userId, m.user.name);

  const rollupCtx = await loadRollupContext(tx, properties, pages, valueByKey);
  // A formula over a rollup or a relation is worked out for the exporting user (the stored value is the writer's); see planLiveFormulas.
  const live = liveFormulaState(properties);
  const liveFormulaIds = new Set(live?.plan.map((f) => f.prop.id));

  const optionName = (config: unknown, id: string): string => {
    const opts = (config as Partial<SelectConfig | StatusConfig> | undefined)?.options;
    if (!Array.isArray(opts)) return id;
    for (const o of opts) if (o && o.id === id) return o.name;
    return id;
  };

  const lines: string[] = [];
  for (const page of pages) {
    const cells: string[] = [];
    const liveValues = live ? hydratePageValues(properties, page, valueByKey, rollupCtx, live) : null;
    for (const prop of properties) {
      let cell: string;
      switch (prop.type) {
        case 'formula':
          cell = csvString(liveFormulaIds.has(prop.id) ? liveValues![prop.id] : valueByKey.get(`${page.id}:${prop.id}`));
          break;
        case 'title':
          cell = page.title;
          break;
        case 'select':
        case 'status': {
          const raw = valueByKey.get(`${page.id}:${prop.id}`);
          cell = typeof raw === 'string' ? optionName(prop.config, raw) : '';
          break;
        }
        case 'multi_select': {
          const raw = valueByKey.get(`${page.id}:${prop.id}`);
          const ids = Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [];
          cell = ids.map((id) => optionName(prop.config, id)).join(', ');
          break;
        }
        case 'person': {
          const raw = valueByKey.get(`${page.id}:${prop.id}`);
          const ids = Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [];
          cell = ids.map((id) => memberName.get(id) ?? id).join(', ');
          break;
        }
        case 'files': {
          const raw = valueByKey.get(`${page.id}:${prop.id}`);
          const items = Array.isArray(raw) ? raw : [];
          cell = items
            .map((item) =>
              item && typeof item === 'object' && typeof (item as { name?: unknown }).name === 'string'
                ? (item as { name: string }).name
                : '',
            )
            .filter((n) => n.length > 0)
            .join(', ');
          break;
        }
        case 'relation': {
          // Only the linked rows the exporting user can read; the others are not even counted (see relation-links.ts).
          const linked = linkIds(valueByKey.get(`${page.id}:${prop.id}`)).flatMap((id) => rollupCtx.targetPagesById.get(id) ?? []);
          cell = linked.map((row) => row.title).join(', ');
          break;
        }
        case 'autonumber': {
          const raw = valueByKey.get(`${page.id}:${prop.id}`);
          const n = typeof raw === 'number' ? raw : null;
          const prefix = (prop.config as { prefix?: string } | undefined)?.prefix ?? '';
          cell = n === null ? '' : `${prefix}${n}`;
          break;
        }
        case 'rollup': {
          const cfg = prop.config as Partial<RollupConfig>;
          const relVal =
            typeof cfg.relationPropertyId === 'string'
              ? valueByKey.get(`${page.id}:${cfg.relationPropertyId}`)
              : [];
          const relatedIds = Array.isArray(relVal)
            ? relVal.filter((x): x is string => typeof x === 'string')
            : [];
          const targetProp =
            typeof cfg.targetPropertyId === 'string'
              ? (rollupCtx.targetPropsById.get(cfg.targetPropertyId) ?? null)
              : null;
          const v = cfg.fn
            ? computeRollupValue(cfg.fn, relatedIds, targetProp, rollupCtx.targetPagesById, rollupCtx.targetValuesByKey, rollupCtx.shownNames)
            : null;
          cell = csvString(v);
          break;
        }
        case 'created_by':
          cell = page.createdBy ? (memberName.get(page.createdBy) ?? page.createdBy) : '';
          break;
        case 'last_edited_by':
          cell = page.updatedBy ? (memberName.get(page.updatedBy) ?? page.updatedBy) : '';
          break;
        case 'created_time':
          cell = page.createdAt.toISOString();
          break;
        case 'last_edited_time':
          cell = page.updatedAt.toISOString();
          break;
        default: {
          const raw = valueByKey.get(`${page.id}:${prop.id}`);
          cell = csvString(raw);
          break;
        }
      }
      cells.push(rfc4180Cell(guardFormulaInjection(cell)));
    }
    lines.push(cells.join(','));
  }

  return lines.length > 0 ? lines.join('\r\n') + '\r\n' : '';
}

export async function* databaseCsvChunks(
  userId: string,
  db: { id: string; workspaceId: string; properties: DbPropertyRecord[] },
): AsyncGenerator<string> {
  yield db.properties.map((p) => rfc4180Cell(guardFormulaInjection(p.name))).join(',') + '\r\n';
  let cursor: { position: string; id: string } | null = null;
  for (;;) {
    const batch = await withIdentity(userId, async (tx) => {
      const rows = await tx.page.findMany({
        where: {
          databaseId: db.id,
          isArchived: false,
          deletedAt: null, // a row in the trash keeps isArchived false
          ...(cursor
            ? {
                OR: [
                  { position: { gt: cursor.position } },
                  { position: cursor.position, id: { gt: cursor.id } },
                ],
              }
            : {}),
        },
        orderBy: [{ position: 'asc' }, { id: 'asc' }],
        take: CSV_EXPORT_PAGE_SIZE,
        select: {
          id: true,
          workspaceId: true,
          databaseId: true,
          title: true,
          icon: true,
          position: true,
          createdBy: true,
          createdAt: true,
          updatedBy: true,
          updatedAt: true,
        },
      });
      if (rows.length === 0) return { chunk: '', nextCursor: null as { position: string; id: string } | null };
      const chunk = await formatCsvBatch(tx, db.workspaceId, db.properties, rows);
      const last = rows[rows.length - 1];
      const nextCursor = rows.length === CSV_EXPORT_PAGE_SIZE ? { position: last.position, id: last.id } : null;
      return { chunk, nextCursor };
    });
    if (batch.chunk) yield batch.chunk;
    if (!batch.nextCursor) break;
    cursor = batch.nextCursor;
  }
}

export async function exportDatabaseCsvStream(
  userId: string,
  databaseId: string,
): Promise<{ filename: string; stream: Readable }> {
  const meta = await withIdentity(userId, async (tx) => {
    const db = await tx.database.findFirst({
      where: { id: databaseId },
      include: { properties: { orderBy: [{ position: 'asc' }, { id: 'asc' }] } },
    });
    if (!db) throw new NotFoundError();
    const total = await tx.page.count({ where: { databaseId: db.id, isArchived: false, deletedAt: null } });
    if (total > CSV_EXPORT_MAX_ROWS) {
      throw new PayloadTooLargeError(`CSV export exceeds ${CSV_EXPORT_MAX_ROWS} rows`);
    }
    const properties: DbPropertyRecord[] = db.properties.map((p) => ({
      ...p,
      type: p.type as PropertyType,
    }));
    const filename = `jotbury-${db.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'database'}.csv`;
    return { id: db.id, workspaceId: db.workspaceId, properties, filename };
  });

  return { filename: meta.filename, stream: Readable.from(databaseCsvChunks(userId, meta)) };
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

export interface CsvColumnGuess {
  column: string;
  suggestedType: PropertyType;
}

export interface CsvImportDryRun {
  dryRun: true;
  columns: string[];
  suggestions: CsvColumnGuess[];
  rows: string[][];
  totalRows: number;
}

export interface CsvImportRowError {
  line: number;
  column?: string;
  property?: string;
  error: string;
}

export interface CsvImportResult {
  dryRun: false;
  imported: number;
  newProperties: number;
  newOptions: number;
  errors: CsvImportRowError[];
}

function guessColumnType(values: string[]): PropertyType {
  const nonEmpty = values.filter((v) => v.trim() !== '');
  if (nonEmpty.length === 0) return 'text';
  let all = (re: RegExp) => nonEmpty.every((v) => re.test(v.trim()));
  if (all(/^\d{4}-\d{2}-\d{2}([T].*)?$/)) return 'date';
  if (all(/^[^\s@]+@[^\s@]+\.[^\s@]+$/)) return 'email';
  if (all(/^(https?:\/\/|mailto:)/i)) return 'url';
  if (all(/^[+\d][\d ()\-.]*$/)) return 'phone';
  if (all(/^(-?\d+(\.\d+)?)(%?)$/)) return 'number';
  if (all(/^(true|false|yes|no|1|0)$/i)) return 'checkbox';
  return 'text';
}

function parseCsvText(text: string): string[][] {
  let records: string[][];
  try {
    records = parseCsv(text, {
      bom: true,
      relax_column_count: true,
      skip_empty_lines: true,
      trim: false,
    });
  } catch (e) {
    throw new BadRequestError(`CSV parse error: ${e instanceof Error ? e.message : 'invalid CSV'}`);
  }
  if (records.length === 0) throw new BadRequestError('CSV is empty');
  if (records.length - 1 > CSV_MAX_ROWS) {
    throw new BadRequestError(`CSV exceeds ${CSV_MAX_ROWS} data rows`);
  }
  return records;
}

export type CsvImportMapping = Record<string, string | null>;

interface PreparedImport {
  columns: string[];
  dataRows: string[][];
  mapping: CsvImportMapping;
}

async function resolveMapping(
  tx: Prisma.TransactionClient,
  db: { id: string; workspaceId: string; pageId: string },
  prep: PreparedImport,
): Promise<{
  properties: Map<string, DbPropertyRecord>;
  titlePropertyId: string | null;
  newPropertyNames: string[];
}> {
  const existing = (
    await tx.databaseProperty.findMany({ where: { databaseId: db.id } })
  ).map((p) => ({ ...p, type: p.type as PropertyType }));
  const propsById = new Map<string, DbPropertyRecord>(existing.map((p) => [p.id, p]));
  const newPropertyNames: string[] = [];

  // First pass: create missing properties (before any row work).
  for (const [column, target] of Object.entries(prep.mapping)) {
    if (target === null || target === undefined) continue;
    if (!target.startsWith('new:')) {
      if (!propsById.has(target)) {
        throw new BadRequestError(`mapping for column "${column}" references unknown property`);
      }
      continue;
    }
    const [, rawType, ...rest] = target.split(':');
    const name = rest.join(':');
    if (!IMPORT_NEW_TYPES.has(rawType as PropertyType)) {
      throw new BadRequestError(`cannot create a new property of type "${rawType}" from CSV`);
    }
    if (name.trim().length === 0 || name.trim().length > 100) {
      throw new BadRequestError(`new property name for column "${column}" is invalid`);
    }
    if (existing.some((p) => p.name === name)) {
      throw new BadRequestError(`property named "${name}" already exists`);
    }
    const pos = (
      await tx.databaseProperty.findFirst({
        where: { databaseId: db.id },
        orderBy: { position: 'desc' },
        select: { position: true },
      })
    )?.position;
    const created = await tx.databaseProperty.create({
      data: {
        databaseId: db.id,
        workspaceId: db.workspaceId,
        name,
        type: rawType as PropertyType,
        config: {},
        position: positionAfter(pos),
      },
    });
    const rec = { ...created, type: rawType as PropertyType };
    propsById.set(created.id, rec);
    newPropertyNames.push(name);
  }

  const titleProp = existing.find((p) => p.type === 'title') ?? null;
  return {
    properties: propsById,
    titlePropertyId: titleProp?.id ?? null,
    newPropertyNames,
  };
}

interface CoercedRow {
  title: string | null;
  values: Record<string, unknown>;
}

function coerceValue(
  prop: DbPropertyRecord,
  raw: string,
  ensureOption: (prop: DbPropertyRecord, name: string) => { id: string } | { error: string },
): { value: unknown } | { skip: true } | { error: string } {
  const t = raw.trim();
  if (t === '') return { skip: true };

  switch (prop.type) {
    case 'title':
    case 'text':
    case 'url':
    case 'email':
    case 'phone': {
      const check = validateCellValue({ type: prop.type, config: prop.config }, t);
      return check.ok ? { value: check.value } : { error: check.error };
    }
    case 'number': {
      const n = Number(t);
      if (!Number.isFinite(n)) return { error: 'not a number' };
      return { value: n };
    }
    case 'checkbox': {
      const lower = t.toLowerCase();
      if (['true', 'yes', '1', 'x'].includes(lower)) return { value: true };
      if (['false', 'no', '0'].includes(lower)) return { value: false };
      return { error: 'not a boolean (use true/false, yes/no, 1/0)' };
    }
    case 'date': {
      const [startPart, endPart] = t.split('/');
      const startMs = parseIsoDateToEpochMs(startPart.trim());
      if (startMs === null) return { error: 'not a valid ISO date (YYYY-MM-DD)' };
      if (endPart !== undefined) {
        const endMs = parseIsoDateToEpochMs(endPart.trim());
        if (endMs === null) return { error: 'not a valid date range (START/END)' };
        if (endMs < startMs) return { error: 'date range end is before start' };
        return { value: { start: startPart.trim(), end: endPart.trim() } };
      }
      return { value: { start: startPart.trim() } };
    }
    case 'select':
    case 'status': {
      const opt = ensureOption(prop, t);
      return 'error' in opt ? { error: opt.error } : { value: opt.id };
    }
    case 'multi_select': {
      const names = t.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
      if (names.length === 0) return { skip: true };
      const ids: string[] = [];
      for (const n of names) {
        const opt = ensureOption(prop, n);
        if ('error' in opt) return { error: opt.error };
        ids.push(opt.id);
      }
      const check = validateCellValue({ type: prop.type, config: prop.config }, ids);
      return check.ok ? { value: check.value } : { error: check.error };
    }
    default:
      return { error: `column type "${prop.type}" cannot be imported` };
  }
}

/**
 * Create a select/status option by name if it does not exist (additive:
 * reads the whole config, validates length/cap, appends, writes it back).
 */
function makeOptionEnsurer(newOptions: { count: number }, changedPropIds: Set<string>) {
  return (prop: DbPropertyRecord, rawName: string): { id: string } | { error: string } => {
    const name = rawName.trim();
    if (name.length === 0 || name.length > 100) {
      return { error: 'option name must be 1..100 characters' };
    }
    const cfg = (prop.config as Partial<SelectConfig & StatusConfig>) ?? {};
    const options = Array.isArray(cfg.options) ? cfg.options : [];
    const exact = options.find((o) => o && o.name === name);
    if (exact) return { id: exact.id };
    const ci = options.find((o) => o && o.name.toLowerCase() === name.toLowerCase());
    if (ci) return { id: ci.id };
    if (options.length >= 200) {
      return { error: 'property cannot have more than 200 options' };
    }
    const id = randomUUID();
    const option =
      prop.type === 'status'
        ? { id, name, color: 'default', group: 'not_started' }
        : { id, name, color: 'default' };
    prop.config = { ...cfg, options: [...options, option] };
    changedPropIds.add(prop.id);
    newOptions.count += 1;
    return { id };
  };
}

export async function importDatabaseCsv(
  userId: string,
  databaseId: string,
  text: string,
  opts: { dryRun: boolean; mapping?: CsvImportMapping | null; idempotencyKey?: string },
): Promise<CsvImportDryRun | CsvImportResult> {
  // Role + page-write gate first, for the dry run as well: only writers may use the import endpoint.
  await withIdentity(userId, async (tx) => {
    const gate = await tx.database.findFirst({ where: { id: databaseId } });
    if (!gate) throw new NotFoundError();
    await requireRole(tx, userId, gate.workspaceId, 'content.write');
    await requireRowWriteAccess(tx, userId, gate.pageId);
  });
  const records = parseCsvText(text);
  const columns = (records[0] ?? []).map((c) => c.trim());
  if (columns.length === 0 || columns.every((c) => c === '')) {
    throw new BadRequestError('CSV has no header row');
  }
  const dataRows = records.slice(1);

  if (opts.dryRun) {
    const suggestions: CsvColumnGuess[] = columns.map((column, i) => ({
      column,
      suggestedType: guessColumnType(dataRows.map((r) => r[i] ?? '')),
    }));
    return {
      dryRun: true,
      columns,
      suggestions,
      rows: dataRows.slice(0, 20).map((r) => r.map((c) => c ?? '')),
      totalRows: dataRows.length,
    };
  }

  const mapping = opts.mapping ?? {};
  for (const key of Object.keys(mapping)) {
    if (!columns.includes(key)) {
      throw new BadRequestError(`mapping references unknown CSV column "${key}"`);
    }
  }

  try {
    return await withIdentity(userId, async (tx) => {
      const db = await tx.database.findFirst({ where: { id: databaseId } });
      if (!db) throw new NotFoundError();
      await requireRole(tx, userId, db.workspaceId, 'content.write');
      await requireRowWriteAccess(tx, userId, db.pageId);

      const idempotencyKey = opts.idempotencyKey;
      let idemRequestHash: string | null = null;
      if (idempotencyKey) {
        idemRequestHash = hashIdempotencyRequest({ databaseId, mapping, csv: text });
        await tx.$executeRawUnsafe(
          `DELETE FROM public.import_idempotency_keys
            WHERE workspace_id = $1
              AND key = $2
              AND created_at <= (now() AT TIME ZONE 'UTC') - interval '24 hours'`,
          db.workspaceId,
          idempotencyKey,
        );
        const existing = await tx.importIdempotencyKey.findUnique({
          where: { workspaceId_key: { workspaceId: db.workspaceId, key: idempotencyKey } },
        });
        if (existing) {
          if (existing.requestHash !== idemRequestHash) {
            throw new ConflictError('idempotency key reused with different request parameters');
          }
          return existing.result as unknown as CsvImportResult;
        }
      }

      // An import only adds rows (and columns): it locks the database's page before its first write, and the rows it
      // creates are its own (page-locks.ts).
      await ensurePagesLocked(tx, db.workspaceId, [db.pageId]);
      const hostScope = await resolveInheritedPageScope(tx, db.workspaceId, db.pageId, { requireWrite: false });

      const prep: PreparedImport = { columns, dataRows, mapping };
      // A locked database takes new rows but no new columns (and, below, no new options).
      if (Object.values(mapping).some((t) => t?.startsWith('new:'))) await requireDatabaseUnlocked(tx, db.pageId);
      const { properties, titlePropertyId, newPropertyNames } = await resolveMapping(tx, db, prep);
      const newOptions = { count: 0 };
      const changedOptionPropIds = new Set<string>();
      const ensureOption = makeOptionEnsurer(newOptions, changedOptionPropIds);

      // Coerce + validate every row BEFORE writing anything (all-or-nothing).
      const errors: CsvImportRowError[] = [];
      const coerced: CoercedRow[] = [];
      for (let i = 0; i < dataRows.length; i++) {
        const row = dataRows[i];
        const line = i + 2; // 1-based, header is line 1
        const values: Record<string, unknown> = {};
        let title: string | null = null;
        let rowOk = true;
        for (let ci = 0; ci < columns.length; ci++) {
          const column = columns[ci];
          const target = mapping[column];
          if (target === null || target === undefined) continue;
          let prop: DbPropertyRecord | undefined;
          if (target.startsWith('new:')) {
            const name = target.split(':').slice(2).join(':');
            prop = [...properties.values()].find((p) => p.name === name);
          } else {
            prop = properties.get(target);
          }
          if (!prop) {
            errors.push({ line, column, error: 'mapped property not found' });
            rowOk = false;
            continue;
          }
          const raw = row[ci] ?? '';
          const res = coerceValue(prop, raw, ensureOption);
          if ('skip' in res) continue;
          if ('error' in res) {
            errors.push({ line, column, property: prop.name, error: res.error });
            rowOk = false;
            continue;
          }
          if (prop.type === 'title') {
            title = typeof res.value === 'string' ? res.value : '';
          } else {
            values[prop.id] = res.value;
          }
        }
        if (rowOk) coerced.push({ title, values });
      }

      if (errors.length > 0) {
        // Throw so the transaction rolls back any properties created by resolveMapping.
        throw new CsvValidationFailedError({
          dryRun: false,
          imported: 0,
          newProperties: 0,
          newOptions: 0,
          errors: errors.slice(0, 200),
        });
      }

      if (changedOptionPropIds.size > 0) await requireDatabaseUnlocked(tx, db.pageId);

      // Validate and persist option config changes (new options created during coercion).
      for (const propId of changedOptionPropIds) {
        const p = properties.get(propId);
        if (!p) continue;
        const cfgCheck = validatePropertyConfig(p.type, p.config);
        if (!cfgCheck.ok) {
          throw new BadRequestError(`${p.name}: ${cfgCheck.error}`);
        }
        await tx.databaseProperty.update({
          where: { id: p.id },
          data: { config: cfgCheck.config as Prisma.InputJsonValue },
        });
      }

      // Create all rows in this one transaction with inherited visibility/teamspace scope.
      const lastRow = await tx.page.findFirst({
        where: { databaseId: db.id, isArchived: false },
        orderBy: { position: 'desc' },
        select: { position: true },
      });
      let lastPos: string | null = lastRow?.position ?? null;
      const createdRowIds: string[] = [];

      for (const cr of coerced) {
        const position = positionAfter(lastPos);
        lastPos = position;
        const rowPage = await tx.page.create({
          data: buildInheritedPageData({
            workspaceId: db.workspaceId,
            parentId: null,
            databaseId: db.id,
            title: cr.title ?? '',
            icon: null,
            position,
            userId,
            scope: hostScope,
          }),
        });
        createdRowIds.push(rowPage.id);
        markPagesCreated(tx, [rowPage.id]);
        for (const [propId, value] of Object.entries(cr.values)) {
          await upsertRowValue(tx, db.workspaceId, rowPage.id, propId, value);
        }
        for (const p of properties.values()) {
          if (p.type === 'autonumber') {
            const n = await allocateAutonumber(tx, db.id, db.workspaceId);
            await upsertRowValue(tx, db.workspaceId, rowPage.id, p.id, n);
          }
        }
      }

      const allProps = [...properties.values()];
      if (createdRowIds.length > 0 && allProps.some((p) => p.type === 'formula')) {
        await recomputeFormulasForRows(tx, db, allProps, createdRowIds);
      }

      await audit(
        {
          workspaceId: db.workspaceId,
          actorUserId: userId,
          action: AUDIT_ACTIONS.DATABASE_CSV_IMPORT,
          targetType: 'database',
          targetId: db.id,
          meta: {
            rows: coerced.length,
            newProperties: newPropertyNames.length,
            newOptions: newOptions.count,
          },
        },
        tx,
        { strict: true },
      );

      void titlePropertyId;
      const result: CsvImportResult = {
        dryRun: false,
        imported: coerced.length,
        newProperties: newPropertyNames.length,
        newOptions: newOptions.count,
        errors: [],
      };

      if (idempotencyKey && idemRequestHash) {
        await tx.$executeRawUnsafe(
          `INSERT INTO public.import_idempotency_keys (workspace_id, key, request_hash, result)
           VALUES ($1, $2, $3, $4::jsonb)
           ON CONFLICT (workspace_id, key) DO NOTHING`,
          db.workspaceId,
          idempotencyKey,
          idemRequestHash,
          JSON.stringify(result),
        );
      }

      return result;
    }, BULK_WRITE);
  } catch (err) {
    if (err instanceof CsvValidationFailedError) {
      return err.result;
    }
    throw err;
  }
}
