// Stage `import`: bundle directory -> Jotbury database using existing services only.
// Idempotent via <bundle>/idmap.json (written after every object).
// Never writes raw SQL for content; honours RLS, validators, and sanitizers.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Prisma } from '@prisma/client';
import {
  COMPUTED_PROPERTY_TYPES,
  coverForImage,
  MAX_FILES_ITEMS,
  MAX_MULTI_SELECT_ITEMS,
  MAX_PERSON_ITEMS,
  MAX_RELATION_ITEMS,
  MAX_TEXT_LENGTH,
  SELECT_COLORS,
  parseIsoDateToEpochMs,
  rollupProperties,
  validateCellValue,
  type PropertyType,
  type RelationConfig,
  type RollupFn,
  type SelectColor,
  type StatusGroup,
} from '@jotbury/shared';
import { withIdentity } from '../middleware/auth.ts';
import { requireRole } from '../permissions.ts';
import { createPage, updatePage } from '../pages/service.ts';
import {
  CellValueError,
  createDatabase,
  createProperty,
  getDatabase,
  propertiesReferencing,
  updateDatabase,
  updateProperty,
  createRow,
  readAutonumberCounter,
  setImportedAutonumbers,
  updateRow,
} from '../databases/service.ts';
import { MAX_AUTONUMBER } from '../databases/formula.ts';
import { ConflictError, createBlock, sanitizeDocContent, updateBlock } from '../blocks/service.ts';
import { getImageRow, uploadImage } from '../images/service.ts';
import { UnsupportedMediaTypeError, getFileRow, uploadFile } from '../files/service.ts';
import { createView, listViews } from '../databases/views.ts';
import type { DbPropertyRecord } from '../databases/values.ts';
import { makeStorable } from '../request-input.ts';
import { cutText } from '../storable-text.ts';
import { byKind, isLoss, isValidNotionId, linkedViewsInvalid, readJsonIfExists, readLinkedViews, safeNotionJsonPath, writeJsonAtomic } from './io.ts';
import { formatFailures, reasonOf } from './reason.ts';
import { buildSingleFileZip, sanitizeZipEntryName } from './zip.ts';
import { fileUrlKey } from './export.ts';
import { lockWorkspace, type WorkspaceLock } from './lock.ts';
import { isBlank, readJotburyDoc, jotburyIdFor } from './jotbury-doc.ts';
import { translateNotionFormula } from './formula-translate.ts';
import {
  iconEmoji,
  mapCellFiles,
  mapNotionBlocks,
  type BlockMapContext,
  type MediaUploader,
  type TiptapNode,
} from './blocks-map.ts';
import { checkBundle, readManifest } from './bundle-check.ts';
import type { WriteWatch } from '../write-watch.ts';
import type {
  AutonumberReport,
  DatabaseCountReport,
  DownloadedFileRecord,
  ExportManifest,
  ExportedDatabaseBundle,
  ExportedPageBundle,
  FailureRecord,
  IdMapEntry,
  IdMapFile,
  MigrationReport,
  NotionBlock,
  NotionDatabase,
  NotionFileRef,
  NotionPage,
  NotionPagePropertyValue,
  NotionPropertySchema,
  NotionRichText,
  NotionSelectOption,
  RefreshCounts,
  RefreshReport,
} from './types.ts';

export interface ImportOptions {
  bundleDir: string;
  workspaceId: string;
  asUserId: string;
  dryRun?: boolean;
  /** Adds new rows of Notion also to a table that has rows made in Jotbury, where one may be the same record. */
  addHeldBackRows?: boolean;
  /** New pages and tables at the top level are open to the workspace at once, not private to the person who imports. */
  openToWorkspace?: boolean;
  /**
   * Makes a copy of its own: the ids in Jotbury follow from this as well, so that what another import has made is neither found
   * nor touched. The dry run before it and the import get the same one.
   */
  copyId?: string;
  /** Before each page and row: once for making it and once for its text. A dry run says it, too. */
  onProgress?: (done: number, total: number) => void;
  /** Before each page, table, column and row is written. To end the import there, throw. */
  beforeWrite?: () => void;
}

/** The id map's name for the page with the descriptions of the columns. No page of Notion has it. */
const COLUMN_NOTES_ID = '00000000-0000-4000-8000-000000000001';

const VALID_SELECT_COLORS = new Set<string>(SELECT_COLORS);
const EXPORTED_FILE_NAME_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9]{1,10}$/;

function resolveSafeBundleFile(baseDir: string, fileName: string, namePattern?: RegExp): string {
  if (!fileName || fileName.includes('/') || fileName.includes('\\') || fileName === '.' || fileName === '..') {
    throw new Error(`Invalid bundle filename: ${fileName}`);
  }
  if (namePattern && !namePattern.test(fileName)) {
    throw new Error(`Invalid bundle filename format: ${fileName}`);
  }
  const resolvedBase = path.resolve(baseDir);
  const candidate = path.resolve(resolvedBase, fileName);
  const stat = fs.lstatSync(candidate);
  if (stat.isSymbolicLink()) {
    throw new Error(`Symlink rejected in bundle: ${fileName}`);
  }
  if (!stat.isFile()) {
    throw new Error(`Non-regular file rejected in bundle: ${fileName}`);
  }
  const realBase = fs.realpathSync(resolvedBase);
  const realTarget = fs.realpathSync(candidate);
  if (!realTarget.startsWith(realBase + path.sep)) {
    throw new Error(`Resolved bundle path escapes directory: ${fileName}`);
  }
  return realTarget;
}

// Callers pass fixed names or validated ids; resolveSafeBundleFile rejects anything else and symlinks.
function readSafeBundleJsonIfExists<T>(baseDir: string, fileName: string): T | null {
  const resolvedBase = path.resolve(baseDir);
  if (!fs.existsSync(resolvedBase)) return null;
  const candidate = path.resolve(resolvedBase, fileName);
  try {
    fs.lstatSync(candidate);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  const safePath = resolveSafeBundleFile(baseDir, fileName);
  const bundle = readJsonIfExists<T>(safePath);
  makeStorable(bundle, true);
  return bundle;
}

function mapSelectColor(raw: string | undefined): SelectColor {
  if (raw && VALID_SELECT_COLORS.has(raw)) return raw as SelectColor;
  return 'default';
}

function mapStatusGroup(name: string | undefined): StatusGroup {
  const lower = (name ?? '').toLowerCase();
  if (lower.includes('complete') || lower.includes('done')) return 'done';
  if (lower.includes('progress')) return 'in_progress';
  return 'not_started';
}

function mapNumberFormat(format: string | undefined): 'number' | 'percent' | 'currency' {
  if (format === 'percent') return 'percent';
  if (
    format === 'dollar' ||
    format === 'euro' ||
    format === 'pound' ||
    format === 'yen' ||
    format === 'ruble' ||
    format === 'rupee' ||
    format === 'won' ||
    format === 'yuan'
  ) {
    return 'currency';
  }
  return 'number';
}

function mapRollupFn(fn: string | undefined): RollupFn | null {
  switch (fn) {
    case 'count':
      return 'count';
    case 'count_values':
      return 'count_values';
    case 'percent_checked':
      return 'percent_checked';
    case 'sum':
      return 'sum';
    case 'min':
      return 'min';
    case 'max':
      return 'max';
    case 'earliest_date':
      return 'earliest';
    case 'latest_date':
      return 'latest';
    case 'show_unique':
      return 'show_unique';
    default:
      return null;
  }
}

/** The words as they are, spaces and line breaks at the ends included; nothing, when there is nothing else. */
function richTextPlain(items: NotionRichText[] | undefined): string {
  const words = (items ?? []).map((r) => r.plain_text ?? '').join('');
  return words.trim() && words;
}

/**
 * A value as its column in Jotbury takes it: cut where it is too much, undefined where the column does not take it at all. One
 * cell is never the reason that a row does not arrive.
 */
function fitCell(type: PropertyType, value: unknown): unknown {
  const most = type === 'person' ? MAX_PERSON_ITEMS : MAX_MULTI_SELECT_ITEMS;
  const cut = type === 'text' && typeof value === 'string' ? cutText(value, MAX_TEXT_LENGTH) : Array.isArray(value) ? value.slice(0, most) : value;
  // The options are the column's own already: here they are only counted.
  return validateCellValue({ type, config: { options: [cut].flat().map((id) => ({ id })) } }, cut).ok ? cut : undefined;
}

/** The options of a column of choices, and none for any other. */
const optionsIn = (schema: NotionPropertySchema): NotionSelectOption[] =>
  schema[schema.type as 'select' | 'multi_select' | 'status']?.options ?? [];
/** What a cell of choices holds. */
const chosenIn = (val: NotionPagePropertyValue | undefined): NotionSelectOption[] =>
  val?.type === 'select' || val?.type === 'multi_select' || val?.type === 'status' ? [val[val.type] ?? []].flat() : [];
/** Whether an option is one of these: by its id, which it keeps when it gets another name, or by its name. */
const isOneOf = (options: NotionSelectOption[], option: NotionSelectOption): boolean =>
  options.some((o) => (o.id !== undefined && o.id === option.id) || o.name === option.name);

const bareAddress = (s: string): string =>
  s.trim().replace(/^(?:https?:\/\/|mailto:|tel:)?(?:www\.)?/i, '').replace(/\/$/, '').toLowerCase();

/** A text cell of Jotbury is plain text, so the address of a link stands in brackets behind it, unless its text says it already. */
function cellText(items: NotionRichText[] = [], warn: (kind: string) => void): string {
  const plain = richTextPlain(items);
  let out = '';
  let link = ''; // the text of the link so far: Notion cuts it where bold begins or ends
  items.forEach((item, i) => {
    const text = item.plain_text ?? '';
    out += text;
    link = item.href && items[i - 1]?.href === item.href ? link + text : text;
    if (!item.href || items[i + 1]?.href === item.href || bareAddress(link) === bareAddress(item.href)) return;
    const end = out.trimEnd();
    const address = item.href.startsWith('/') ? `https://www.notion.so${item.href}` : item.href;
    out = end ? `${end} (${address})${out.slice(end.length)}` : `(${address})`;
  });
  if (!out.trim()) return '';
  if (out.length <= MAX_TEXT_LENGTH || out === plain) return out;
  warn('cell_link_dropped');
  return plain;
}

/** Somebody of whom Notion tells no more than a number: an account that is gone, or that the connection may not see. */
const isUnknownPerson = (u: { name?: string | null; person?: { email?: string } }): boolean => !u.name && !u.person?.email;

function extractPageTitle(page: NotionPage, warn: (kind: string) => void): string {
  for (const prop of Object.values(page.properties)) {
    if (prop?.type === 'title' && Array.isArray(prop.title)) {
      const whole = richTextPlain(prop.title);
      const title = cutText(whole, 500);
      if (title !== whole) warn('title_cut');
      return title;
    }
  }
  return '';
}

/** Kinds of Notion columns whose values a column of text takes, as they read. */
const READ_AS_WORDS = new Set(['people', 'select', 'status', 'multi_select', 'number', 'url', 'email', 'phone_number']);

/** How a column of Jotbury takes the values of a Notion column for which the importer would make one of the type `wanted`. */
function takes(notion: string, wanted: PropertyType, jotbury: PropertyType): 'same' | 'words' | null {
  if (jotbury === wanted || (notion === 'unique_id' && jotbury === 'number')) return 'same';
  if (jotbury === 'text' && READ_AS_WORDS.has(notion)) return 'words';
  const oneOption = wanted === 'select' || wanted === 'status';
  return oneOption && (jotbury === 'select' || jotbury === 'status' || jotbury === 'multi_select') ? 'same' : null;
}

function cellWords(val: NotionPagePropertyValue): string | null {
  const of = {
    people: () => val.people?.map((u) => u.name ?? u.person?.email ?? 'Unknown person').join(', '),
    select: () => val.select?.name,
    status: () => val.status?.name,
    multi_select: () => val.multi_select?.map((o) => o.name).join(', '),
    number: () => val.number?.toString(),
    url: () => val.url,
    email: () => val.email,
    phone_number: () => val.phone_number,
  };
  return of[val.type as keyof typeof of]() || null;
}

function formatFormulaValueAsText(val: NotionPagePropertyValue['formula']): string | null {
  if (!val) return null;
  if (val.type === 'string') return val.string ?? null;
  if (val.type === 'number') return val.number !== null && val.number !== undefined ? String(val.number) : null;
  if (val.type === 'boolean') return val.boolean !== null && val.boolean !== undefined ? String(val.boolean) : null;
  if (val.type === 'date') return val.date?.start ?? null;
  return null;
}

function normalizeNotionDate(
  d: { start: string; end?: string | null },
  warn: (kind: string) => void,
): { start: string; end?: string | null } | null {
  const fixPart = (raw: string): string | null => {
    if (parseIsoDateToEpochMs(raw) !== null) return raw;
    const dateOnly = raw.slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(dateOnly) && parseIsoDateToEpochMs(dateOnly) !== null) {
      warn('date_time_stripped');
      return dateOnly;
    }
    warn('invalid_date_dropped');
    return null;
  };
  const start = fixPart(d.start);
  if (!start) return null;
  if (d.end) {
    const end = fixPart(d.end);
    if (end && parseIsoDateToEpochMs(end)! >= parseIsoDateToEpochMs(start)!) {
      return { start, end };
    }
    if (end) warn('invalid_date_dropped');
  }
  return { start };
}

function collectDocStats(node: unknown): { text: string; nodes: number } {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) {
    return { text: '', nodes: 0 };
  }
  const rec = node as Record<string, unknown>;
  let text = typeof rec.text === 'string' ? rec.text : '';
  let nodes = typeof rec.type === 'string' ? 1 : 0;
  if (Array.isArray(rec.content)) {
    for (const child of rec.content) {
      const sub = collectDocStats(child);
      text += sub.text;
      nodes += sub.nodes;
    }
  }
  return { text, nodes };
}

export function detectDroppedContent(mappedDocJson: string, sanitizedDocJson: string): boolean {
  const mapped = collectDocStats(JSON.parse(mappedDocJson));
  const sanitized = collectDocStats(JSON.parse(sanitizedDocJson));
  return sanitized.text !== mapped.text || sanitized.nodes < mapped.nodes;
}

function errorCode(err: unknown): string {
  if (err && typeof err === 'object') {
    const rec = err as { code?: unknown; name?: unknown };
    if (typeof rec.code === 'string') return rec.code;
    if (typeof rec.name === 'string') return rec.name;
  }
  return 'IMPORT_ERROR';
}

function topoSortItems<T extends { id: string; parentId: string | null }>(items: T[]): T[] {
  const byId = new Map(items.map((it) => [it.id, it]));
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const out: T[] = [];

  const visit = (item: T) => {
    if (visited.has(item.id) || visiting.has(item.id)) return;
    visiting.add(item.id);
    if (item.parentId && byId.has(item.parentId)) {
      visit(byId.get(item.parentId)!);
    }
    visiting.delete(item.id);
    visited.add(item.id);
    out.push(item);
  };

  for (const item of items) visit(item);
  return out;
}

export async function uploadFileWithZipFallback(
  userId: string,
  pageId: string,
  rec: DownloadedFileRecord,
  bytes: Buffer,
  preferredKind: 'video' | 'audio' | 'file',
  warn: (kind: string) => void,
  uploader: typeof uploadFile = uploadFile,
) {
  try {
    return await uploader(userId, pageId, {
      bytes,
      filename: rec.originalName,
      claimedMime: rec.mime,
      preferredKind,
    });
  } catch (err) {
    if (!(err instanceof UnsupportedMediaTypeError)) {
      throw err;
    }
    const entryName = sanitizeZipEntryName(rec.originalName);
    const zipBytes = buildSingleFileZip(entryName, bytes);
    const stored = await uploader(userId, pageId, {
      bytes: zipBytes,
      filename: `${entryName}.zip`,
      claimedMime: 'application/zip',
      preferredKind: 'file',
    });
    warn('file_wrapped_in_zip');
    return stored;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Refresh rule: "Jotbury wins" (owner decision 2026-12-17). Notion stays live during the move. A refresh copies Notion changes
// into Jotbury, except where someone edited the page, row or database in Jotbury after the last copy: Jotbury is then newer,
// that object counts as cut over, and Notion never overwrites it again.
//
// How an edit in Jotbury is detected: after every run the importer reads Jotbury's state back (after all its writes have
// committed) and stores it in the id map entry. For a page or row that is `jotburyWords`, all that a person can change on it:
// a different one on the next run means that somebody else wrote to it. Where the page lies is not part of it: a refresh
// never moves anything, so a page or table that was moved into a teamspace is still refreshed (2026-12-23; the time of the
// page, which moves along, counted before and still does for entries without `jotburyWords`). A database has no reliable
// timestamp for column changes (properties carry none), so it stores `jotburySchemaHash`, a fingerprint of name, icon,
// description and property definitions, beside its time (`jotburyStamp`).
//
// The importer runs beside the server, while people work. What somebody writes during the run itself is newer than the run,
// too: each page is looked at once more right before it is written (editedMeanwhile, importPageBody), words that are still
// on their way from the live session to the page included, and the timestamp stored at the end is never that of an edit
// that came in between. Whether it was somebody or the importer who touched a page is told by `words` and `links` of
// JotburyState: the timestamp also moves when the importer writes a row that a formula or a relation of another one reads.
// A look before a write is not enough, though: somebody can write between the two. So every write over something looks again
// in its own transaction, with the lock on the page, and does nothing when it finds another state than the importer knows of
// (writeOver, writeTable). What it then knows is the state that this same transaction left behind, never one read later.
//
// Old id map entries (written before this rule) have no `jotburyStamp`. The only import time available for them is the
// id map file's own modification time, which is the end of the last import run. Rule chosen: such an entry counts as
// not edited only if Jotbury's timestamp is not later than that time; if it is later (or the time is unavailable) the
// baseline is `unknown_baseline`: skip and report, never overwrite. The entry then gets a real baseline once it is
// judged clean. Edits made in Jotbury during the last import run itself are not detectable by this fallback.
// ---------------------------------------------------------------------------------------------------------------------
/** Pages per question: row level security looks at every cell, and one question must stay far below the 5 seconds a transaction has. */
const STAMP_CHUNK = 100;

interface JotburyState {
  stamp: number;
  hash?: string;
  /** Of a table: that of the page it is shown on. */
  title?: string;
  /** Pages and rows. */
  icon?: string | null;
  cover?: string | null;
  /** Pages and rows: a hash of what a person can have changed; title, icon, look, the version of the document and what is in the cells. */
  words?: string;
  /** Rows: a hash of the links, written by hand or from the row at the other end. */
  links?: string;
  /** Pages and rows: the version of the document, 0 when there is none. */
  docVersion?: number;
  /** Thrown away in Jotbury. That is newer than anything in Notion: it stays in the trash and is no failure. */
  trashed: boolean;
}

export function emptyRefreshCounts(): RefreshCounts {
  return { copied: 0, unchanged: 0, jotbury_newer: 0, conflict: 0, unknown_baseline: 0 };
}

const sha256 = (text: string): string => crypto.createHash('sha256').update(text).digest('hex');
/** JotburyState as it is noted in the id map (IdMapEntry.jotburyWords). */
const wordsOf = (state: JotburyState): string => `${state.words}:${state.links}`;
/** See IdMapEntry.before. */
const hashes = (look: Record<string, string | null | undefined>): Record<string, string> =>
  Object.fromEntries(Object.entries(look).map(([key, value]) => [key, sha256(value ?? '')]));
/** Whether somebody has changed this since a run was stopped: it is neither what was there before that run nor what Notion has. */
const isTheirs = (entry: IdMapEntry, key: string, now: string | null | undefined, inNotion: string | null | undefined): boolean =>
  (now ?? '') !== (inNotion ?? '') && sha256(now ?? '') !== entry.before?.look[key];

export function databaseFingerprint(d: {
  name: string;
  icon: string | null;
  description: string | null;
  page: { title: string; icon: string | null } | null;
  properties: Array<{ name: string; type: string; config: unknown; position: string }>;
}): string {
  const props = [...d.properties]
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .map((p) => [p.name, p.type, p.config, p.position]);
  return sha256(JSON.stringify([d.name, d.icon, d.description, d.page?.title ?? null, d.page?.icon ?? null, props]));
}

/** Reads Jotbury's current timestamps for pages/rows (kind 'page') and databases, in committed state. */
export async function readJotburyStates(
  userId: string,
  items: Array<{ jotburyId: string; kind: 'page' | 'database' }>,
  /** The transaction that is about to write them, or has. */
  inside?: Prisma.TransactionClient,
): Promise<Map<string, JotburyState>> {
  const read = <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> => (inside ? fn(inside) : withIdentity(userId, fn));
  const out = new Map<string, JotburyState>();
  const pageIds = items.filter((i) => i.kind === 'page' && !i.jotburyId.startsWith('dry-')).map((i) => i.jotburyId);
  const dbIds = items.filter((i) => i.kind === 'database' && !i.jotburyId.startsWith('dry-')).map((i) => i.jotburyId);
  for (let i = 0; i < pageIds.length; i += STAMP_CHUNK) {
    const ids = pageIds.slice(i, i + STAMP_CHUNK);
    type Found = {
      id: string; title: string; icon: string | null; look: [cover: string | null, ...unknown[]]; pageAt: Date; deletedAt: Date | null;
      docAt: Date | null; docVersion: number | null; valuesAt: Date | null; cells: string | null; links: string | null;
    };
    const pages = await read((tx) => tx.$queryRaw<Found[]>`
      SELECT p.id, p.title, p.icon, p.updated_at AS "pageAt",
             json_build_array(p.cover, p.cover_position, p.font, p.full_width, p.small_text, p.locked) AS look, p.deleted_at AS "deletedAt",
             (SELECT max(b.updated_at) FROM blocks b WHERE b.page_id = p.id AND b.type = 'doc') AS "docAt",
             (SELECT b.version FROM blocks b WHERE b.page_id = p.id AND b.type = 'doc' AND b.deleted_at IS NULL ORDER BY b.position LIMIT 1) AS "docVersion",
             c.*
        FROM pages p, LATERAL (
          SELECT max(v.updated_at) AS "valuesAt",
                 md5(string_agg(d.id || v.value::text, ',' ORDER BY d.id) FILTER (WHERE d.type = 'relation' AND v.value <> '[]')) AS links,
                 md5(string_agg(d.id || v.value::text, ',' ORDER BY d.id) FILTER (WHERE NOT d.type = ANY(${['relation', ...COMPUTED_PROPERTY_TYPES]}))) AS cells
            FROM database_row_values v JOIN database_properties d ON d.id = v.property_id
           WHERE v.page_id = p.id) c
       WHERE p.id = ANY(${ids})`);
    for (const p of pages) {
      out.set(p.id, {
        stamp: Math.max(p.pageAt.getTime(), p.docAt?.getTime() ?? 0, p.valuesAt?.getTime() ?? 0),
        trashed: p.deletedAt !== null,
        title: p.title,
        icon: p.icon,
        cover: p.look[0],
        words: sha256(JSON.stringify([p.title, p.icon, p.look, p.docAt, p.docVersion, p.cells])),
        links: p.links ?? '',
        docVersion: p.docVersion ?? 0,
      });
    }
  }
  for (let i = 0; i < dbIds.length; i += STAMP_CHUNK) {
    const ids = dbIds.slice(i, i + STAMP_CHUNK);
    await read(async (tx) => {
      const dbs = await tx.database.findMany({
        where: { id: { in: ids } },
        select: {
          id: true,
          name: true,
          icon: true,
          description: true,
          updatedAt: true,
          page: { select: { title: true, icon: true, deletedAt: true } },
          properties: { select: { name: true, type: true, config: true, position: true } },
        },
      });
      for (const d of dbs) {
        out.set(d.id, { stamp: d.updatedAt.getTime(), hash: databaseFingerprint(d), title: d.page.title, trashed: d.page.deletedAt !== null });
      }
    });
  }
  return out;
}

/** Current stored values of the given row pages and properties, keyed `<pageId>:<propertyId>`. */
async function readRowValues(
  userId: string,
  pageIds: string[],
  propertyIds: string[],
): Promise<Map<string, unknown>> {
  const out = new Map<string, unknown>();
  for (let i = 0; i < pageIds.length; i += STAMP_CHUNK) {
    const rows = await withIdentity(userId, (tx) =>
      tx.databaseRowValue.findMany({
        where: { pageId: { in: pageIds.slice(i, i + STAMP_CHUNK) }, propertyId: { in: propertyIds } },
        select: { pageId: true, propertyId: true, value: true },
      }),
    );
    for (const r of rows) out.set(`${r.pageId}:${r.propertyId}`, r.value);
  }
  return out;
}

const sameIdSet = (a: string[], b: string[]): boolean => a.length === b.length && b.every((id) => a.includes(id));

export async function importNotionBundle(opts: ImportOptions): Promise<MigrationReport> {
  let lock: WorkspaceLock | undefined;
  try {
    return await runImport(opts, async () => {
      if (lock) await lock.check();
      else lock = await lockWorkspace(opts.workspaceId);
    });
  } finally {
    await lock?.release();
  }
}

/** Somebody has made a row in the table: see addHeldBackRows. */
class RowMadeInJotbury extends Error {}
/** Thrown in the transaction that was to write over something, which then writes nothing: somebody has changed it meanwhile. */
class EditedInJotbury extends Error {}

/** `lock` takes the workspace's lock, and from then on makes sure that it is still held. */
async function runImport(opts: ImportOptions, lock: () => Promise<void>): Promise<MigrationReport> {
  const bundleDir = path.resolve(opts.bundleDir);
  const dryRun = Boolean(opts.dryRun);
  const idFor = (notionId: string): string => jotburyIdFor(opts.workspaceId, opts.copyId ? `${opts.copyId}:${notionId}` : notionId);
  const manifest = readManifest(() => readSafeBundleJsonIfExists<ExportManifest>(bundleDir, 'manifest.json'));
  checkBundle(bundleDir, manifest);
  /** Before each thing that is written, and never where a failure is only noted: without the lock the import stops. */
  const stillLocked = async (): Promise<void> => {
    opts.beforeWrite?.();
    if (!dryRun) await lock();
  };
  await stillLocked(); // before the id map is read: the run that had it may just have written it

  const idMapPath = path.join(bundleDir, 'idmap.json');
  const existingIdMap = readSafeBundleJsonIfExists<IdMapFile>(bundleDir, 'idmap.json');
  if (existingIdMap?.workspaceId && existingIdMap.workspaceId !== opts.workspaceId) {
    throw new Error(
      `idmap.json belongs to workspace ${existingIdMap.workspaceId}, refusing to import into ${opts.workspaceId}`,
    );
  }
  const idMap: IdMapFile = existingIdMap
    ? {
        version: 1,
        workspaceId: existingIdMap.workspaceId ?? opts.workspaceId,
        importId: existingIdMap.importId ?? crypto.randomUUID(),
        entries: existingIdMap.entries ?? {},
        ...(existingIdMap.uploadedFiles ? { uploadedFiles: existingIdMap.uploadedFiles } : {}),
        ...(existingIdMap.views ? { views: existingIdMap.views } : {}),
        ...(existingIdMap.mark ? { mark: existingIdMap.mark } : {}),
      }
    : {
        version: 1,
        workspaceId: opts.workspaceId,
        importId: crypto.randomUUID(),
        entries: {},
      };

  // Verify --as-user is owner or admin of --workspace.
  const workspaceUsers = await withIdentity(opts.asUserId, async (tx) => {
    await requireRole(tx, opts.asUserId, opts.workspaceId, 'members.manage');
    return tx.workspaceMember.findMany({
      where: { workspaceId: opts.workspaceId },
      include: { user: { select: { id: true, email: true, name: true } } },
    });
  });

  // The id map and the database are put back together or not at all. With one of them older than the other this run would take
  // its own rows for ones that somebody has deleted, or its own words for somebody's.
  const markKey = { workspaceId: opts.workspaceId, key: `notion-import:${idMap.importId}` };
  const inDatabase = await withIdentity(opts.asUserId, (tx) =>
    tx.importIdempotencyKey.findUnique({ where: { workspaceId_key: markKey }, select: { requestHash: true } }));
  const markThere = inDatabase?.requestHash ?? null;
  if (markThere !== (idMap.mark ?? null) && markThere !== existingIdMap?.markBefore) {
    throw Object.assign(new Error('idmap.json and the database do not belong together: one of them is older. Nothing was written'), { code: 'idmap_of_another_database' });
  }
  /** Marks both as belonging to this run. In between the id map has the old mark as well. */
  const markRun = async (): Promise<void> => {
    const mark = crypto.randomUUID();
    writeJsonAtomic(idMapPath, { ...idMap, mark, markBefore: markThere }, 0o600);
    await withIdentity(opts.asUserId, (tx) =>
      tx.importIdempotencyKey.upsert({ where: { workspaceId_key: markKey }, create: { ...markKey, requestHash: mark, result: {} }, update: { requestHash: mark } }));
    idMap.mark = mark;
    writeJsonAtomic(idMapPath, idMap, 0o600); // from here on a run that is stopped leaves an id map behind
  };

  const usersByEmail = new Map<string, { id: string; name: string }>();
  for (const m of workspaceUsers) {
    usersByEmail.set(m.user.email.toLowerCase(), { id: m.user.id, name: m.user.name });
  }

  // Import time for old id map entries: the id map file's modification time before this run writes to it.
  const legacyCutoffMs = existingIdMap ? fs.statSync(idMapPath).mtimeMs : 0;

  const saveIdMap = (notionId: string, entry: IdMapEntry) => {
    idMap.entries[notionId] = entry;
    if (!dryRun) {
      writeJsonAtomic(idMapPath, idMap, 0o600);
    }
  };
  /** Newer in Jotbury for the next run, too. */
  const settle = (notionId: string, { jotburyStamp, createdAt }: IdMapEntry): void => {
    if (dryRun) return;
    const { unfinished: _, before: __, ...rest } = idMap.entries[notionId];
    saveIdMap(notionId, { ...rest, jotburyStamp: jotburyStamp ?? createdAt });
  };
  const saveUploadedFileMap = (key: string, storedId: string) => {
    idMap.uploadedFiles ??= {};
    idMap.uploadedFiles[key] = storedId;
    if (!dryRun) {
      writeJsonAtomic(idMapPath, idMap, 0o600);
    }
  };

  const report: MigrationReport = {
    dryRun,
    databasesListed: manifest.databaseIds.length,
    databases: [],
    pages: { notionCount: 0, jotburyCount: 0, created: 0, updated: 0, skipped: 0 },
    rows: { notionCount: 0, jotburyCount: 0, created: 0, updated: 0, skipped: 0 },
    files: { total: Object.keys(manifest.files).length, uploaded: 0, failed: 0 },
    warningsByKind: {},
    failures: [],
  };

  // The page or row that is being written. One of which something is missing in Jotbury is not done: the next run writes it
  // again, so that what is shared with the connection later finds its way onto a page that did not change in Notion.
  let writing: string | null = null;
  const incompleteIds = new Set<string>();
  const warn = (kind: string) => {
    report.warningsByKind[kind] = (report.warningsByKind[kind] ?? 0) + 1;
    if (writing && isLoss(kind)) incompleteIds.add(writing);
  };
  // Exported databases, pages and rows, loaded from the bundle below.
  const dbBundles = new Map<string, ExportedDatabaseBundle>();
  const pageBundles = new Map<string, ExportedPageBundle>();
  const rowBundles = new Map<string, ExportedPageBundle>();
  let steps = 0;
  const progress = (): void => opts.onProgress?.(++steps, 2 * (pageBundles.size + rowBundles.size));
  /** What the columns of a table are called in Jotbury, by the table's id in Notion. */
  const columnNames = new Map<string, string[]>();
  /** `id`: of the page, row, database or file, or of a column behind that of its database. */
  const fail = (id: string, kind: FailureRecord['kind'], err: unknown) => {
    const row = rowBundles.get(id);
    const databaseId = row?.page.parent.database_id ?? id.split(':')[0];
    const database = [dbBundles.get(databaseId), columnNames.get(databaseId)];
    const file = kind === 'file' && Object.values(manifest.files).filter((f) => f.localName === id);
    const reason = reasonOf(err, row, pageBundles.get(id), database, file);
    report.failures.push({ id, kind, code: errorCode(err), ...(reason && { reason }) });
  };

  for (const id of manifest.databaseIds) {
    if (!isValidNotionId(id)) {
      fail('[invalid]', 'database', new Error('Invalid Notion ID'));
      continue;
    }
    try {
      const dbsDir = path.join(bundleDir, 'databases');
      const safePath = safeNotionJsonPath(dbsDir, id);
      const b = readSafeBundleJsonIfExists<ExportedDatabaseBundle>(dbsDir, path.basename(safePath));
      if (b) {
        if (!b.database || b.database.id !== id) {
          fail(id, 'database', new Error('Database bundle id mismatch'));
          continue;
        }
        dbBundles.set(id, b);
      }
    } catch (err) {
      fail(id, 'database', err);
    }
  }

  for (const id of manifest.pageIds) {
    if (!isValidNotionId(id)) {
      fail('[invalid]', 'page', new Error('Invalid Notion ID'));
      continue;
    }
    try {
      const pagesDir = path.join(bundleDir, 'pages');
      const safePath = safeNotionJsonPath(pagesDir, id);
      const b = readSafeBundleJsonIfExists<ExportedPageBundle>(pagesDir, path.basename(safePath));
      if (b) {
        if (!b.page || b.page.id !== id) {
          fail(id, 'page', new Error('Page bundle id mismatch'));
          continue;
        }
        pageBundles.set(id, b);
      }
    } catch (err) {
      fail(id, 'page', err);
    }
  }

  // A column has no description in Jotbury. What was written about the columns in Notion stands on one page, which is imported
  // like the exported ones; its "last edited" is what it says, so it is written again when Notion says something else.
  const columnNotes = [...dbBundles.values()].flatMap(({ database }) => {
    const told = Object.entries(database.properties).filter(([, schema]) => schema.description);
    const line = (type: string, rich_text: NotionRichText[]): NotionBlock => ({ object: 'block', id: '', type, [type]: { rich_text } });
    return told.length === 0
      ? []
      : [
          line('heading_2', [{ type: 'text', plain_text: richTextPlain(database.title) || 'Untitled Database' }]),
          ...told.map(([name, schema]) =>
            line('bulleted_list_item', [
              { type: 'text', plain_text: name, annotations: { bold: true } },
              { type: 'text', plain_text: `: ${schema.description}` },
            ]),
          ),
        ];
  });
  if (columnNotes.length > 0) {
    const said = sha256(JSON.stringify(columnNotes));
    pageBundles.set(COLUMN_NOTES_ID, {
      page: {
        object: 'page',
        id: COLUMN_NOTES_ID,
        created_time: manifest.exportedAt,
        last_edited_time: said,
        parent: { type: 'workspace', workspace: true },
        properties: { title: { id: 'title', type: 'title', title: [{ type: 'text', plain_text: 'Column descriptions from Notion' }] } },
      },
      blocks: columnNotes,
    });
  }

  for (const id of manifest.rowIds) {
    if (!isValidNotionId(id)) {
      fail('[invalid]', 'row', new Error('Invalid Notion ID'));
      continue;
    }
    try {
      const rowsDir = path.join(bundleDir, 'rows');
      const safePath = safeNotionJsonPath(rowsDir, id);
      const b = readSafeBundleJsonIfExists<ExportedPageBundle>(rowsDir, path.basename(safePath));
      if (b) {
        if (!b.page || b.page.id !== id) {
          fail(id, 'row', new Error('Row bundle id mismatch'));
          continue;
        }
        rowBundles.set(id, b);
      }
    } catch (err) {
      fail(id, 'row', err);
    }
  }

  const syncedBlocks = new Map<string, NotionBlock[]>();
  const syncedDir = path.join(bundleDir, 'synced');
  if (fs.existsSync(syncedDir)) {
    for (const file of fs.readdirSync(syncedDir)) {
      if (file.endsWith('.json')) {
        const syncedId = file.slice(0, -'.json'.length);
        if (!isValidNotionId(syncedId)) {
          fail('[invalid]', 'blocks', new Error('Invalid Notion ID'));
          continue;
        }
        try {
          const safePath = safeNotionJsonPath(syncedDir, syncedId);
          const blocks = readSafeBundleJsonIfExists<NotionBlock[]>(syncedDir, path.basename(safePath));
          if (blocks) syncedBlocks.set(syncedId, blocks);
        } catch (err) {
          fail(syncedId, 'blocks', err);
        }
      }
    }
  }

  /** A hash of what the synced blocks of a page say, those in them included; undefined without any. Notion's own files have a new address each time. */
  const syncedOf = (notionId: string): string | undefined => {
    const said = new Map<string, NotionBlock[]>();
    const look = (blocks: NotionBlock[]): void => {
      for (const block of blocks) {
        const from = block.type === 'synced_block' && (block.synced_block as { synced_from?: { block_id?: string } | null } | undefined)?.synced_from?.block_id;
        const source = from && !said.has(from) && syncedBlocks.get(from);
        if (source) {
          said.set(from, source);
          look(source);
        }
        look(block.children ?? []);
      }
    };
    look((pageBundles.get(notionId) ?? rowBundles.get(notionId))!.blocks);
    if (said.size === 0) return undefined;
    return sha256(JSON.stringify([...said], (_, value: { url?: string; expiry_time?: string } | null) =>
      value?.expiry_time && value.url ? { url: fileUrlKey(value.url) } : value));
  };

  const linkedViewList = readLinkedViews(bundleDir);
  // What the export could not get is no reason to stop, and is named. What was copied before and is gone from Notion is named as that.
  const said = new Set([...linkedViewList.map((v) => v.view), ...(manifest.gone ?? [])]);
  const notGiven = (manifest.notGiven ?? []).filter(({ id }) => !said.has(id));
  notGiven.forEach(() => warn('not_given_by_notion'));
  /** The names that the tables on the pages have there. */
  const linkedTitles = new Map<string, string>();
  const readTitles = (blocks: NotionBlock[]): void => {
    for (const blk of blocks) {
      if (blk.type === 'child_database') linkedTitles.set(blk.id, String((blk.child_database as { title?: string } | undefined)?.title ?? ''));
      readTitles(blk.children ?? []);
    }
  };
  if (linkedViewList.length > 0) for (const blocks of [...[...pageBundles.values(), ...rowBundles.values()].map((b) => b.blocks), ...syncedBlocks.values()]) readTitles(blocks);
  for (const [i, { view, table, calendarBy, filledIn }] of linkedViewList.entries()) {
    const columns = dbBundles.get(table)?.database.properties;
    if (!columns) throw linkedViewsInvalid(i + 1, `table ${table} is no table of this export`);
    if (dbBundles.has(view)) throw linkedViewsInvalid(i + 1, `view ${view} is a table of its own in this export`);
    if (!linkedTitles.has(view)) throw linkedViewsInvalid(i + 1, `view ${view} is on no page of this export`);
    if (calendarBy && !['date', 'created_time', 'last_edited_time'].includes(columns[calendarBy]?.type)) {
      throw linkedViewsInvalid(i + 1, 'the table has no column of dates with the name in calendarBy');
    }
    if (filledIn && !columns[filledIn]) throw linkedViewsInvalid(i + 1, 'the table has no column with the name in filledIn');
  }

  // What an earlier run made and could not write into the id map any more is found again by its id (jotburyIdFor). When it
  // was stopped in that moment it is finished now. When the whole id map is gone nobody can tell what was edited in Jotbury
  // since: then nothing is done.
  const missing = [
    ...[...pageBundles.keys()].map((notionId) => ({ notionId, kind: 'page' as const, databaseId: undefined })),
    ...[...dbBundles].flatMap(([databaseId, b]) => b.rowIds.map((notionId) => ({ notionId, kind: 'row' as const, databaseId }))),
    ...[...dbBundles.keys()].map((notionId) => ({ notionId, kind: 'database' as const, databaseId: undefined })),
  ].filter(({ notionId }) => !idMap.entries[notionId]);
  for (let i = 0; i < missing.length; i += STAMP_CHUNK) {
    const part = missing.slice(i, i + STAMP_CHUNK);
    const where = { id: { in: part.map((m) => idFor(m.notionId)) }, workspaceId: opts.workspaceId };
    const [pages, databases] = await withIdentity(opts.asUserId, async (tx) => [
      await tx.page.findMany({ where, select: { id: true, createdAt: true } }),
      await tx.database.findMany({ where, select: { id: true, createdAt: true, pageId: true } }),
    ] as const);
    const made = new Map([...pages, ...databases].map((m): [string, { id: string; createdAt: Date; pageId?: string }] => [m.id, m]));
    for (const { notionId, kind, databaseId } of part) {
      const m = made.get(idFor(notionId));
      if (!m) continue;
      idMap.entries[notionId] = {
        jotburyId: m.id,
        kind,
        notionId,
        createdAt: m.createdAt.toISOString(),
        ...(databaseId ? { databaseId } : {}),
        ...(m.pageId ? { hostingPageId: m.pageId } : {}),
        unfinished: 0,
      };
    }
  }
  const here = Object.keys(idMap.entries).length;
  if (!existingIdMap && here > 0) {
    throw Object.assign(new Error(`idmap.json is missing, and Jotbury has ${here} pages, rows and tables of this export already. Nothing was written. Put idmap.json back`), { code: 'idmap_missing' });
  }
  if (!dryRun) await markRun();

  // Jotbury's committed state before this run writes anything: the basis for "was it edited in Jotbury?".
  const jotburyStates = await readJotburyStates(
    opts.asUserId,
    [
      ...[...pageBundles.keys(), ...rowBundles.keys()].map((id) => ({ id, kind: 'page' as const })),
      ...[...dbBundles.keys()].map((id) => ({ id, kind: 'database' as const })),
    ].flatMap(({ id, kind }) => {
      const e = idMap.entries[id];
      return e ? [{ jotburyId: e.jotburyId, kind }] : [];
    }),
  );
  // A run that was stopped marks more than it gets to. What nobody has written on since is an object like any other again; the
  // links may have come from the row at the other end, which `linksBefore` tells.
  const linksBefore = new Map<string, Record<string, string[] | null>>();
  for (const [notionId, entry] of Object.entries(idMap.entries)) {
    if (entry.unfinished === undefined) continue;
    if (entry.kind === 'row') linksBefore.set(notionId, entry.before?.links ?? {});
    const now = jotburyStates.get(entry.jotburyId);
    if (!now?.words || entry.jotburyWords?.split(':')[0] !== now.words) continue;
    delete entry.unfinished;
    delete entry.before;
    entry.jotburyWords = wordsOf(now);
  }
  /** Whether a page with this id is there that the importing account does not see: then the id is taken. The try is undone. */
  const isHidden = (id: string): Promise<boolean> =>
    withIdentity(opts.asUserId, async (tx) => {
      const author = { createdBy: opts.asUserId, updatedBy: opts.asUserId };
      await tx.$executeRaw`SAVEPOINT is_the_id_taken`;
      const made = await tx.page.createMany({ data: [{ id, workspaceId: opts.workspaceId, title: '', visibility: 'private', ...author }], skipDuplicates: true });
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT is_the_id_taken`;
      return made.count === 0;
    });
  if (jotburyStates.size === 0) {
    const known = [...pageBundles.keys(), ...dbBundles.keys(), ...rowBundles.keys()].flatMap((id) => idMap.entries[id] ?? []);
    let hidden = false;
    for (const e of known) hidden ||= await isHidden(e.hostingPageId ?? e.jotburyId);
    // Not "somebody deleted it all": the database was put back to a copy from before the import, or is another one.
    if (known.length > 0 && !hidden) {
      throw Object.assign(new Error('nothing of what idmap.json lists is in this workspace'), { code: 'idmap_of_another_database' });
    }
  }
  const keptNotionIds = new Set<string>();
  const refreshPages = emptyRefreshCounts();
  const refreshDbs = new Map<string, RefreshCounts>();
  const conflictJotburyIds: string[] = [];
  const heldBackRows: RefreshReport['heldBackRows'] = [];
  const unknownBaselineJotburyIds: string[] = [];

  /** Jotbury's version stays: tallies it, and records it so that later steps (relations, formula fallbacks, bodies) skip it. */
  const keep = (counts: RefreshCounts, notionId: string, entry: IdMapEntry, notionChanged: boolean): void => {
    keptNotionIds.add(notionId);
    if (notionChanged) {
      counts.conflict++;
      conflictJotburyIds.push(entry.jotburyId);
    } else {
      counts.jotbury_newer++;
    }
  };
  /** Keeps what is in Jotbury's trash, and says so. Nothing is written to it and nothing is put under it. */
  const keepTrashed = (counts: RefreshCounts, notionId: string, entry: IdMapEntry, notionChanged: boolean): boolean => {
    if (!jotburyStates.get(entry.jotburyId)?.trashed) return false;
    keep(counts, notionId, entry, notionChanged);
    deletedInJotbury.add(notionId);
    invalidIds.add(notionId);
    return true;
  };

  /** What somebody has deleted in Jotbury, for good or not: nothing is missing when a link to it finds nothing. */
  const deletedInJotbury = new Set<string>();
  const outOfSight: RefreshReport['outOfSight'] = [];
  const withGuest: string[] = [];
  /** Notion ids of what the importing account does not see, with the rows of such a table. */
  const unseen = new Set<string>();
  const leaveUnseen = (kind: 'page' | 'database', notionId: string, jotburyId: string | null): void => {
    warn(`${kind}_out_of_sight`);
    const rowIds = kind === 'database' ? dbBundles.get(notionId)!.rowIds : [];
    const changed = rowIds.filter((id) => idMap.entries[id] && rowBundles.has(id) && changedInNotion(idMap.entries[id], rowBundles.get(id)!.page.last_edited_time));
    const rows = kind === 'database' ? { newRows: rowIds.filter((id) => !idMap.entries[id]).length, changedRows: changed.length } : {};
    outOfSight.push({ kind, notionId, jotburyId, ...rows });
    for (const id of [notionId, ...rowIds]) unseen.add(id);
    invalidIds.add(notionId);
  };
  /** What is new in Notion under something out of sight waits until that can be seen. */
  const waits = (kind: 'page' | 'database', item: NotionPage | NotionDatabase): boolean => {
    if (!item.parent.page_id || !unseen.has(item.parent.page_id)) return false;
    leaveUnseen(kind, item.id, null);
    return true;
  };

  /**
   * Deleted for good: it does not come back, and is no failure. Or put where the importing account does not see it: that is
   * said, and nothing is done. An entry with an id that the importer would not have given says neither: verification refuses it.
   */
  const isGone = async (kind: 'page' | 'database' | 'row', notionId: string, entry: IdMapEntry): Promise<boolean> => {
    if (jotburyStates.has(entry.jotburyId) || entry.kind !== kind || entry.jotburyId !== idFor(notionId)) return false;
    // A row is seen by whoever sees its table.
    if (kind !== 'row' && (await isHidden(entry.hostingPageId ?? entry.jotburyId))) {
      leaveUnseen(kind, notionId, entry.jotburyId);
      return true;
    }
    warn(`${kind}_deleted_in_jotbury`);
    deletedInJotbury.add(notionId);
    invalidIds.add(notionId);
    return true;
  };

  const changedInNotion = (entry: IdMapEntry, edited: string): boolean =>
    entry.unfinished !== undefined || entry.lastEditedTime !== edited || entry.synced !== syncedOf(entry.notionId!);

  /**
   * True when the object must be left alone because Jotbury is newer (or its baseline is unknown). */
  const holdBack = (counts: RefreshCounts, notionId: string, entry: IdMapEntry, notionChanged: boolean): boolean => {
    if (entry.unfinished !== undefined) return false; // the half copy of a run that was stopped: importItem and tableIsTheirs look closer
    const cur = jotburyStates.get(entry.jotburyId);
    let edited: boolean;
    if (entry.jotburyWords) {
      edited = !cur || wordsOf(cur) !== entry.jotburyWords;
    } else if (entry.jotburyStamp) {
      edited =
        !cur ||
        cur.stamp > Date.parse(entry.jotburyStamp) ||
        (entry.jotburySchemaHash !== undefined && cur.hash !== entry.jotburySchemaHash);
    } else if (cur && cur.stamp <= legacyCutoffMs) {
      return false;
    } else {
      keptNotionIds.add(notionId);
      counts.unknown_baseline++;
      unknownBaselineJotburyIds.push(entry.jotburyId);
      return true;
    }
    if (edited) keep(counts, notionId, entry, notionChanged);
    return edited;
  };

  // Provenance & workspace verification helpers for idmap entries.
  const invalidIds = new Set<string>();
  const verifyPageEntry = async (notionId: string, entry: IdMapEntry): Promise<boolean> => {
    if (entry.jotburyId.startsWith('dry-')) return true;
    if (entry.kind !== 'page' || entry.notionId !== notionId || typeof entry.createdAt !== 'string') {
      return false;
    }
    const row = await withIdentity(opts.asUserId, (tx) =>
      tx.page.findFirst({
        where: { id: entry.jotburyId, workspaceId: opts.workspaceId, deletedAt: null },
        select: { id: true, workspaceId: true, databaseId: true, createdAt: true },
      }),
    );
    return Boolean(
      row &&
        row.workspaceId === opts.workspaceId &&
        row.databaseId === null &&
        row.createdAt.toISOString() === entry.createdAt,
    );
  };
  const verifyDatabaseEntry = async (notionId: string, entry: IdMapEntry): Promise<boolean> => {
    if (entry.jotburyId.startsWith('dry-')) return true;
    if (entry.kind !== 'database' || entry.notionId !== notionId || typeof entry.createdAt !== 'string') {
      return false;
    }
    const row = await withIdentity(opts.asUserId, (tx) =>
      tx.database.findFirst({
        where: { id: entry.jotburyId, workspaceId: opts.workspaceId },
        select: { id: true, workspaceId: true, pageId: true, createdAt: true },
      }),
    );
    return Boolean(
      row &&
        row.workspaceId === opts.workspaceId &&
        row.createdAt.toISOString() === entry.createdAt &&
        (!entry.hostingPageId || entry.hostingPageId === row.pageId),
    );
  };
  const verifyRowEntry = async (
    notionId: string,
    notionDbId: string,
    jotburyDbId: string,
    entry: IdMapEntry,
  ): Promise<boolean> => {
    if (entry.jotburyId.startsWith('dry-')) return true;
    if (
      entry.kind !== 'row' ||
      entry.notionId !== notionId ||
      entry.databaseId !== notionDbId ||
      typeof entry.createdAt !== 'string'
    ) {
      return false;
    }
    const row = await withIdentity(opts.asUserId, (tx) =>
      tx.page.findFirst({
        where: { id: entry.jotburyId, workspaceId: opts.workspaceId, deletedAt: null },
        select: { id: true, workspaceId: true, databaseId: true, createdAt: true },
      }),
    );
    return Boolean(
      row &&
        row.workspaceId === opts.workspaceId &&
        row.databaseId === jotburyDbId &&
        row.createdAt.toISOString() === entry.createdAt,
    );
  };
  const verifyPropertyEntry = async (
    notionPropId: string,
    notionDbId: string,
    jotburyDbId: string,
    entry: IdMapEntry,
  ): Promise<boolean> => {
    if (
      entry.kind !== 'property' ||
      entry.notionId !== notionPropId ||
      entry.databaseId !== notionDbId ||
      typeof entry.createdAt !== 'string'
    ) {
      return false;
    }
    const row = await withIdentity(opts.asUserId, (tx) =>
      tx.databaseProperty.findFirst({
        where: { id: entry.jotburyId, databaseId: jotburyDbId, workspaceId: opts.workspaceId },
        select: { id: true, workspaceId: true, databaseId: true, createdAt: true },
      }),
    );
    return Boolean(
      row &&
        row.workspaceId === opts.workspaceId &&
        row.databaseId === jotburyDbId &&
        row.createdAt.toISOString() === entry.createdAt,
    );
  };

  /** The column of an id map entry, if it is still there. One that was deleted in Jotbury stays deleted and is no failure. */
  const columnThere = async (
    kind: FailureRecord['kind'],
    notionPropId: string,
    notionDbId: string,
    jotburyDbId: string,
    entry: IdMapEntry,
    mapKey: string,
  ): Promise<boolean> => {
    if (await verifyPropertyEntry(notionPropId, notionDbId, jotburyDbId, entry)) return true;
    const gone = !(await withIdentity(opts.asUserId, (tx) =>
      tx.databaseProperty.findFirst({ where: { id: entry.jotburyId }, select: { id: true } }),
    ));
    if (gone && keptNotionIds.has(notionDbId)) warn('column_deleted_in_jotbury');
    else fail(mapKey, kind, new Error('idmap verification failed'));
    return false;
  };

  const noteColumn = (databaseId: string, notionPropId: string, column: { id: string; createdAt: Date }, optionIds: Record<string, string> = {}): void => {
    if (dryRun) return;
    saveIdMap(`${databaseId}:${notionPropId}`, {
      jotburyId: column.id,
      kind: 'property',
      databaseId,
      notionId: notionPropId,
      createdAt: column.createdAt.toISOString(),
      ...(Object.keys(optionIds).length > 0 ? { optionIds } : {}),
    });
  };
  /** Columns that a dry run would have made. */
  const dryColumns = new Map<string, DbPropertyRecord[]>();
  /** The columns that a table has in Jotbury now. */
  const readColumns = async (databaseId: string): Promise<DbPropertyRecord[]> => {
    const { jotburyId } = idMap.entries[databaseId];
    const there = jotburyId.startsWith('dry-') ? [] : (await getDatabase(opts.asUserId, jotburyId)).properties;
    columnNames.set(databaseId, there.map((p) => p.name));
    return [...there.map((p) => ({ ...p, type: p.type as PropertyType })), ...(dryColumns.get(databaseId) ?? [])];
  };
  const lookAtTable = async (jotburyId: string) => {
    const { name, icon, description, properties } = await getDatabase(opts.asUserId, jotburyId);
    const title = (await readJotburyStates(opts.asUserId, [{ jotburyId, kind: 'database' }])).get(jotburyId)?.title;
    return { look: { name, title, icon, description }, columns: properties };
  };
  /** Notes that a table is being changed. A run that was stopped in between finds its own changes there, and nobody's edit. */
  const beginTable = async (databaseId: string): Promise<void> => {
    const entry = idMap.entries[databaseId];
    if (entry.unfinished !== undefined || keptNotionIds.has(databaseId)) return;
    const { look, columns } = await lookAtTable(entry.jotburyId);
    saveIdMap(databaseId, { ...entry, unfinished: 0, before: { look: hashes({ ...look, ...Object.fromEntries(columns.map((c) => [c.id, c.name])) }) } });
  };
  /** Whether somebody has given a table that a stopped run was changing, or a column of it, another name, icon or description since. */
  const tableIsTheirs = async (db: NotionDatabase, entry: IdMapEntry, inNotion: { name: string; icon: string | null; description: string | null }): Promise<boolean> => {
    if (entry.unfinished === undefined) return false;
    const { look, columns } = await lookAtTable(entry.jotburyId);
    const wanted = { ...inNotion, title: inNotion.name };
    return (
      (Object.keys(wanted) as Array<keyof typeof wanted>).some((key) => isTheirs(entry, key, look[key], wanted[key])) ||
      Object.entries(db.properties).some(([name, schema]) => {
        const column = columns.find((c) => c.id === idMap.entries[`${db.id}:${schema.id}`]?.jotburyId);
        // One whose name was taken got the next free number, and keeps it.
        return column && isTheirs(entry, column.id, column.name, name) && !columns.some((c) => c.name === name);
      })
    );
  };
  /** Makes a column, and with `backIn` the one at the other end. When a name is taken by a column of somebody else it gets the next free number. */
  const makeColumn = async (
    databaseId: string,
    input: { name: string; type: PropertyType; config: Record<string, unknown> },
    backIn?: { databaseId: string; name?: string },
  ): Promise<DbPropertyRecord & { backProperty?: { id: string; createdAt: Date } | null }> => {
    if (dryRun) {
      const [column, backProperty] = [{ in: databaseId, ...input }, ...(backIn ? [{ ...input, in: backIn.databaseId, name: backIn.name ?? '' }] : [])].map((c) => {
        const made = { ...c, id: `dry-${c.in}:${c.name}`, databaseId: c.in, workspaceId: opts.workspaceId, position: '', createdAt: new Date() };
        dryColumns.set(c.in, [...(dryColumns.get(c.in) ?? []), made]);
        return made;
      });
      return { ...column, backProperty };
    }
    await beginTable(databaseId);
    if (backIn) await beginTable(backIn.databaseId);
    const { jotburyId } = idMap.entries[databaseId];
    const wanted = { ...input, ...(backIn ? { createBack: true, ...(backIn.name ? { backName: backIn.name } : {}) } : {}) };
    const made = await writeTables([...new Set([jotburyId, ...(backIn ? [idMap.entries[backIn.databaseId].jotburyId] : [])])], (watch) =>
      createProperty(opts.asUserId, jotburyId, wanted, undefined, { numberTakenNames: true }, watch));
    return { ...made, type: made.type as PropertyType };
  };

  const columnsLeft = new Map<string, RefreshReport['columnsLeft'][number]>();
  const leaveColumn = (databaseId: string, schema: { id: string; type: string }, column: { id: string; type: PropertyType }): void =>
    void columnsLeft.set(`${databaseId}:${schema.id}`, { databaseId, jotburyId: column.id, inNotion: schema.type, inJotbury: column.type });
  /** Cells that are not in Jotbury as they are in Notion, by column. See RefreshReport.cells. */
  const cells = new Map<string, RefreshReport['cells'][number]>();
  const noteCell = (what: RefreshReport['cells'][number]['what'], databaseId: string, columnId: string, jotburyId: string, rowId: string): void => {
    warn(what);
    const key = `${what}:${databaseId}:${columnId}`;
    const noted = cells.get(key) ?? { what, databaseId, columnId, jotburyId, notionIds: [] };
    cells.set(key, noted);
    if (!noted.notionIds.includes(rowId)) noted.notionIds.push(rowId);
  };
  /**
   * The column of Jotbury that a column of Notion goes into: the one it was copied to, or one with its name that belongs to no
   * other column of Notion (a run that was stopped made it, or somebody). It is what it is in Jotbury: when it cannot take what
   * Notion has (`fits`), it is left alone and named, and the rest of the row is written.
   */
  const findColumn = async (
    kind: FailureRecord['kind'],
    databaseId: string,
    name: string,
    schema: { id: string; type: string },
    columns: DbPropertyRecord[],
    fits: (column: DbPropertyRecord) => boolean,
  ): Promise<DbPropertyRecord | null | 'left'> => {
    const mapKey = `${databaseId}:${schema.id}`;
    const entry = idMap.entries[mapKey];
    if (entry && !(await columnThere(kind, schema.id, databaseId, idMap.entries[databaseId].jotburyId, entry, mapKey))) return 'left';
    const taken = new Set(Object.values(idMap.entries).flatMap((e) => (e.kind === 'property' && e.databaseId === databaseId ? [e.jotburyId] : [])));
    const column = columns.find((c) => (entry ? c.id === entry.jotburyId : c.name === name && !taken.has(c.id)));
    if (!column) return null;
    if (!fits(column)) {
      warn('column_type_differs');
      leaveColumn(databaseId, schema, column);
      return 'left';
    }
    if (!entry) noteColumn(databaseId, schema.id, column);
    return column;
  };
  const stateOf = async (jotburyId: string, tx?: Prisma.TransactionClient): Promise<JotburyState | undefined> =>
    (await readJotburyStates(opts.asUserId, [{ jotburyId, kind: 'page' }], tx)).get(jotburyId);
  const isAsKnown = (jotburyId: string, now: JotburyState): boolean => {
    const known = jotburyStates.get(jotburyId)!;
    return now.words === known.words && now.links === known.links && now.hash === known.hash;
  };
  /** Pages, rows and tables that this run has made, by their ids in Jotbury. */
  const madeNow = new Set<string>();
  /** Makes something. Its first state is the one it was made in, not what somebody has made of it a moment later. */
  const makeNew = async <T>(jotburyId: string, kind: 'page' | 'database', make: (watch: WriteWatch) => Promise<T>): Promise<T> => {
    let states = new Map<string, JotburyState>();
    const made = await make({ after: async (tx) => void (states = await readJotburyStates(opts.asUserId, [{ jotburyId, kind }], tx)) });
    for (const [id, state] of states) jotburyStates.set(id, state);
    madeNow.add(jotburyId);
    return made;
  };
  /**
   * Writes over a page or row, if it is what the importer knows of; else it throws EditedInJotbury and nothing is written. On one
   * that this run has made there is more to put, whatever somebody has changed there: only what they have written themselves
   * is not written over (`isFree`). `relations`: the rows at the other end are written along.
   */
  const writeOver = async (
    jotburyId: string,
    write: (watch: WriteWatch) => Promise<unknown>,
    isFree: (now: JotburyState, tx: Prisma.TransactionClient) => boolean | Promise<boolean> = () => true,
    relations?: Record<string, unknown>,
  ): Promise<void> => {
    const known: string[] = [];
    let states = new Map<string, JotburyState>();
    await write({
      before: async (tx) => {
        const now = await stateOf(jotburyId, tx);
        const asKnown = !!now && !now.trashed && isAsKnown(jotburyId, now);
        if (!asKnown && !(now && !now.trashed && madeNow.has(jotburyId) && (await isFree(now, tx)))) throw new EditedInJotbury();
        if (asKnown) known.push(jotburyId);
        if (!relations) return;
        // The ones that lose the link, and the ones that get it.
        const before = await tx.databaseRowValue.findMany({ where: { pageId: jotburyId, propertyId: { in: Object.keys(relations) } }, select: { value: true } });
        const ends = [...new Set([...before.map((c) => c.value), ...Object.values(relations)].flat() as string[])].filter((id) => id !== jotburyId && jotburyStates.has(id));
        const there = await readJotburyStates(opts.asUserId, ends.map((id) => ({ jotburyId: id, kind: 'page' })), tx);
        for (const [id, state] of there) if (isAsKnown(id, state)) known.push(id);
      },
      after: async (tx) => void (states = await readJotburyStates(opts.asUserId, known.map((id) => ({ jotburyId: id, kind: 'page' })), tx)),
    });
    for (const [id, state] of states) jotburyStates.set(id, state);
  };
  /** Whether nobody has put anything into these cells of a row that this run has made. */
  const areEmpty = (jotburyId: string, values: Record<string, unknown>) => async (_: JotburyState, tx: Prisma.TransactionClient): Promise<boolean> =>
    (await tx.databaseRowValue.count({ where: { pageId: jotburyId, propertyId: { in: Object.keys(values) } } })) === 0;
  /**
   * Changes tables. What is added (a column) goes in beside what somebody does there. With `over` it writes over something:
   * then a table that is not what the importer knows of is not written (EditedInJotbury), nor a column that has other options.
   */
  const writeTables = async <T>(jotburyIds: string[], write: (watch: WriteWatch) => Promise<T>, over?: { column?: DbPropertyRecord; anyTable?: boolean }): Promise<T> => {
    const read = (tx: Prisma.TransactionClient, ids: string[]) => readJotburyStates(opts.asUserId, ids.map((jotburyId) => ({ jotburyId, kind: 'database' })), tx);
    let known: string[] = [];
    let states = new Map<string, JotburyState>();
    const done = await write({
      before: async (tx) => {
        known = [...(await read(tx, jotburyIds))].filter(([id, now]) => isAsKnown(id, now)).map(([id]) => id);
        if (!over) return;
        if (known.length === 0 && !over.anyTable) throw new EditedInJotbury();
        if (!over.column) return;
        const now = await tx.databaseProperty.findFirst({ where: { id: over.column.id }, select: { config: true } });
        if (!isDeepStrictEqual(now?.config, over.column.config)) throw new EditedInJotbury();
      },
      after: async (tx) => void (states = await read(tx, known)),
    });
    for (const [id, state] of states) jotburyStates.set(id, state);
    return done;
  };
  /** Whether somebody has written on a page or row since the importer last looked at it, or is typing on it now. */
  const editedMeanwhile = async (jotburyId: string): Promise<boolean> => {
    const now = await stateOf(jotburyId);
    return !now || now.trashed || !isAsKnown(jotburyId, now) || (await readJotburyDoc(opts.asUserId, jotburyId)).unsaved;
  };

  /** Writes what is different, and nothing when nothing is: a run without news leaves every "edited" time as it is. */
  const writeRow = async (jotburyId: string, values: Record<string, unknown>, named?: { title: string; icon: string | null }): Promise<void> => {
    const now = await readRowValues(opts.asUserId, [jotburyId], Object.keys(values));
    const state = named && (await stateOf(jotburyId));
    const same =
      Object.entries(values).every(([propId, value]) => isDeepStrictEqual(now.get(`${jotburyId}:${propId}`) ?? null, value ?? null)) &&
      (!named || (state?.title === named.title && state.icon === named.icon));
    if (!same) await writeOver(jotburyId, (watch) => updateRow(opts.asUserId, jotburyId, { ...named, values }, undefined, watch), areEmpty(jotburyId, values));
  };

  const notionIdOf = new Map(Object.entries(idMap.entries).map(([notionId, e]) => [e.jotburyId, notionId]));
  /** What a run that was stopped had begun to write. */
  const halfDone = new Set([...notionIdOf.values()].filter((id) => idMap.entries[id].unfinished !== undefined));
  /** Pages and rows on which somebody has written since a run was stopped: that stays, and the rest of Notion goes beside it. */
  const spared = new Set<string>();
  /** Somebody has written on a row while a cell of it was to be written. An unchanged row has no turn of its own any more (importItem). */
  const leaveRow = (rowId: string, databaseId: string): void => {
    if (changedPageOrRowIds.has(rowId)) return void spared.add(rowId);
    const counts = refreshDbs.get(databaseId)!;
    counts.unchanged--;
    keep(counts, rowId, idMap.entries[rowId], false);
    settle(rowId, idMap.entries[rowId]);
  };
  /** Tables whose name and description this run has copied. */
  const tablesCopied = new Set<string>();
  /** Somebody has changed a table while a column of it was to be written: from here on it is one that was changed in Jotbury. */
  const keepTable = (databaseId: string): void => {
    if (keptNotionIds.has(databaseId)) return;
    const counts = refreshDbs.get(databaseId)!;
    const changed = tablesCopied.has(databaseId);
    counts[changed ? 'copied' : 'unchanged']--;
    keep(counts, databaseId, idMap.entries[databaseId], changed);
    settle(databaseId, idMap.entries[databaseId]);
    saveIdMap(databaseId, { ...idMap.entries[databaseId], jotburySchemaHash: jotburyStates.get(idMap.entries[databaseId].jotburyId)!.hash });
  };
  /** Which of these cells somebody has written since: they are newer than the last copy, and not what Notion has. */
  const newerCells = async (entry: IdMapEntry, values: Record<string, unknown>): Promise<string[]> => {
    const since = entry.jotburyStamp ? Date.parse(entry.jotburyStamp) : 0;
    const cells = await withIdentity(opts.asUserId, (tx) =>
      tx.databaseRowValue.findMany({
        where: { pageId: entry.jotburyId, propertyId: { in: Object.keys(values) } },
        select: { propertyId: true, value: true, updatedAt: true },
      }),
    );
    return cells.filter((c) => c.updatedAt.getTime() > since && !isDeepStrictEqual(c.value, values[c.propertyId])).map((c) => c.propertyId);
  };
  /** Takes out of what is to be written whatever somebody has written since a run was stopped. */
  const spareCells = async (notionId: string, values: Record<string, unknown>): Promise<void> => {
    if (!halfDone.has(notionId)) return;
    for (const propId of await newerCells(idMap.entries[notionId], values)) {
      delete values[propId];
      spared.add(notionId);
    }
  };
  /**
   * Whether somebody has changed the links of a row since a run was stopped. What that run had written, from either end, is
   * between what was there before it and what Notion has.
   */
  const linksAreTheirs = (notionId: string, propId: string, now: string[], inNotion: string[]): boolean => {
    const links = linksBefore.get(notionId);
    if (!links) return false;
    const before = links[propId] ?? [];
    return now.some((id) => !before.includes(id) && !inNotion.includes(id)) || before.some((id) => inNotion.includes(id) && !now.includes(id));
  };
  /** Notes that these pages and rows are being written, before they are: see IdMapEntry.unfinished. */
  const begin = async (jotburyIds: string[]): Promise<void> => {
    const begun = [...new Set(jotburyIds)].flatMap((jotburyId) => {
      const notionId = notionIdOf.get(jotburyId);
      const known = jotburyStates.get(jotburyId);
      return !notionId || !known || idMap.entries[notionId].unfinished !== undefined || keptNotionIds.has(notionId) ? [] : [{ jotburyId, notionId, known }];
    });
    if (begun.length === 0) return;
    const cells = await withIdentity(opts.asUserId, (tx) =>
      tx.databaseRowValue.findMany({
        where: { pageId: { in: begun.map((b) => b.jotburyId) }, property: { type: 'relation' } },
        select: { pageId: true, propertyId: true, value: true },
      }),
    );
    for (const { jotburyId, notionId, known } of begun) {
      const { title, icon, cover, docVersion } = known;
      const links = Object.fromEntries(cells.filter((c) => c.pageId === jotburyId).map((c) => [c.propertyId, c.value as string[] | null]));
      idMap.entries[notionId] = { ...idMap.entries[notionId], unfinished: docVersion, before: { look: hashes({ title, icon, cover }), links } };
    }
    writeJsonAtomic(idMapPath, idMap, 0o600);
  };

  // Relation values only ever target database rows.
  const verifyRelationTarget = async (notionId: string, entry: IdMapEntry): Promise<boolean> => {
    if (entry.jotburyId.startsWith('dry-')) return entry.kind === 'row';
    if (entry.kind !== 'row' || entry.notionId !== notionId || typeof entry.createdAt !== 'string') {
      return false;
    }
    const row = await withIdentity(opts.asUserId, (tx) =>
      tx.page.findFirst({
        where: { id: entry.jotburyId, workspaceId: opts.workspaceId, deletedAt: null },
        select: { id: true, workspaceId: true, createdAt: true },
      }),
    );
    return Boolean(row && row.workspaceId === opts.workspaceId && row.createdAt.toISOString() === entry.createdAt);
  };

  // Track Jotbury parent id resolution for pages, databases, and rows.
  const resolveParentJotburyPageId = async (
    parent: NotionPage['parent'] | NotionDatabase['parent'],
  ): Promise<{ jotburyId: string; isRow: boolean } | null> => {
    if (parent.type === 'page_id' && parent.page_id) {
      if (invalidIds.has(parent.page_id)) return null;
      const entry = idMap.entries[parent.page_id];
      if (!entry) return null;
      if (entry.kind === 'row') {
        const dbEntry = entry.databaseId ? idMap.entries[entry.databaseId] : undefined;
        if (!dbEntry || !(await verifyRowEntry(parent.page_id, entry.databaseId!, dbEntry.jotburyId, entry))) {
          invalidIds.add(parent.page_id);
          return null;
        }
        return { jotburyId: entry.jotburyId, isRow: true };
      }
      if (!(await verifyPageEntry(parent.page_id, entry))) {
        invalidIds.add(parent.page_id);
        return null;
      }
      return { jotburyId: entry.jotburyId, isRow: false };
    }
    if (parent.type === 'database_id' && parent.database_id) {
      if (invalidIds.has(parent.database_id)) return null;
      const entry = idMap.entries[parent.database_id];
      if (!entry) return null;
      if (!(await verifyDatabaseEntry(parent.database_id, entry))) {
        invalidIds.add(parent.database_id);
        return null;
      }
      return entry.hostingPageId ? { jotburyId: entry.hostingPageId, isRow: false } : null;
    }
    return null;
  };

  // Step 1-3: Pages, Databases, non-relation Properties, and Rows (in parent-dependency waves).
  type TreeItem =
    | { kind: 'page'; id: string; parentId: string | null; bundle: ExportedPageBundle }
    | { kind: 'database'; id: string; parentId: string | null; bundle: ExportedDatabaseBundle };

  const treeItems: TreeItem[] = [];
  for (const [id, bundle] of pageBundles) {
    const p = bundle.page.parent;
    const parentId = p.type === 'page_id' ? (p.page_id ?? null) : p.type === 'database_id' ? (p.database_id ?? null) : null;
    treeItems.push({ kind: 'page', id, parentId, bundle });
  }
  for (const [id, bundle] of dbBundles) {
    const p = bundle.database.parent;
    const parentId = p.type === 'page_id' ? (p.page_id ?? null) : null;
    treeItems.push({ kind: 'database', id, parentId, bundle });
  }

  const sortedTree = topoSortItems(treeItems);
  report.pages.notionCount = manifest.pageIds.length + (columnNotes.length > 0 ? 1 : 0);

  const changedPageOrRowIds = new Set<string>();
  const createdRowIds = new Set<string>();
  /** Title and cells of what is in Jotbury already: written together with the body, right after the last look. False: failed. */
  const ownWrites = new Map<string, () => Promise<boolean>>();
  /** What those will write. */
  const own = new Map<string, { named: { title: string; icon: string | null }; values: Record<string, unknown> }>();
  /** Rows (Jotbury ids) whose relations this run has written, from either end. */

  const titleOf = (page: NotionPage): string => extractPageTitle(page, warn);

  const noCover = (cover: NotionFileRef): void => warn(cover.type === 'file' ? 'cover_file_dropped' : 'cover_dropped');

  /** The icon as an emoji. */
  const iconOf = (item: Pick<NotionPage, 'icon'>): string | null => {
    const emoji = iconEmoji(item.icon, warn);
    return emoji && cutText(emoji, 16);
  };
  /** The same for a table. Its wide picture is not copied: it is counted. */
  const tableIconOf = (db: NotionDatabase): string | null => {
    if (db.cover) noCover(db.cover);
    return iconOf(db);
  };

  interface MappedPropInfo {
    notionPropId: string;
    jotburyPropId: string;
    jotburyType: PropertyType;
    optionByName: Map<string, string>;
    /** By its id in Notion, which it keeps when it gets another name. */
    optionById: Map<string, string>;
    /** A column of words in Jotbury for something else in Notion: people by name, an option by its name, a number. */
    asWords: boolean;
    extraPropId?: string;
  }
  const dbPropMap = new Map<string, Map<string, MappedPropInfo>>();

  const importPageItem = async (item: Extract<TreeItem, { kind: 'page' }>) => {
    const page = item.bundle.page;
    writing = page.id;
    await stillLocked();
    progress();
    const existing = idMap.entries[page.id];
    const parentRes = await resolveParentJotburyPageId(page.parent);
    const parentJotburyId = parentRes?.jotburyId ?? null;

    if (existing) {
      const notionChanged = changedInNotion(existing, page.last_edited_time);
      const trashed = (await isGone('page', page.id, existing)) || keepTrashed(refreshPages, page.id, existing, notionChanged);
      if (!trashed && !(await verifyPageEntry(page.id, existing))) {
        fail(page.id, 'page', new Error('idmap verification failed'));
        invalidIds.add(page.id);
        return;
      }
      if (trashed || holdBack(refreshPages, page.id, existing, notionChanged)) {
        report.pages.skipped++;
        report.pages.jotburyCount++;
        return;
      }
      if (!notionChanged) {
        refreshPages.unchanged++;
        report.pages.skipped++;
        report.pages.jotburyCount++;
        return;
      }
      const values = { title: titleOf(page) || 'Untitled', icon: iconOf(page) };
      own.set(page.id, { named: values, values: {} });
      ownWrites.set(page.id, async () => {
        try {
          const now = await stateOf(existing.jotburyId);
          if (now?.title !== values.title || now.icon !== values.icon) {
            await writeOver(existing.jotburyId, (watch) => updatePage(opts.asUserId, existing.jotburyId, values, undefined, {}, watch));
          }
          return true;
        } catch (err) {
          if (err instanceof EditedInJotbury) throw err;
          refreshPages.copied--;
          report.pages.updated--;
          report.pages.jotburyCount--;
          fail(page.id, 'page', err);
          return false;
        }
      });
      changedPageOrRowIds.add(page.id);
      refreshPages.copied++;
      report.pages.updated++;
      report.pages.jotburyCount++;
    } else if (waits('page', page)) {
      report.pages.skipped++;
      report.pages.jotburyCount++;
    } else {
      try {
        const title = titleOf(page) || 'Untitled';
        const icon = iconOf(page);
        if (!dryRun) {
          const id = idFor(page.id);
          const visibility = opts.openToWorkspace ? 'workspace' : 'private';
          const created = await makeNew(id, 'page', (watch) =>
            createPage(opts.asUserId, opts.workspaceId, { title, icon, parentId: parentJotburyId, visibility }, undefined, undefined, id, watch));
          saveIdMap(page.id, {
            jotburyId: created.id,
            kind: 'page',
            notionId: page.id,
            createdAt: created.createdAt.toISOString(),
            unfinished: 0,
          });
        } else {
          idMap.entries[page.id] = { jotburyId: `dry-${page.id}`, kind: 'page', notionId: page.id };
        }
        changedPageOrRowIds.add(page.id);
        refreshPages.copied++;
        report.pages.created++;
        report.pages.jotburyCount++;
      } catch (err) {
        fail(page.id, 'page', err);
      }
    }
  };

  const importDbItem = async (item: Extract<TreeItem, { kind: 'database' }>) => {
    const db = item.bundle.database;
    writing = null;
    await stillLocked();
    const existing = idMap.entries[db.id];
    const name = richTextPlain(db.title).trim() || 'Untitled Database';
    const description = richTextPlain(db.description).trim() || null;
    const parentRes = await resolveParentJotburyPageId(db.parent);
    const counts = emptyRefreshCounts();
    refreshDbs.set(db.id, counts);

    if (existing) {
      const notionChanged = existing.lastEditedTime !== db.last_edited_time;
      if ((await isGone('database', db.id, existing)) || keepTrashed(counts, db.id, existing, notionChanged)) return;
      if (!(await verifyDatabaseEntry(db.id, existing))) {
        fail(db.id, 'database', new Error('idmap verification failed'));
        invalidIds.add(db.id);
        return;
      }
      if (holdBack(counts, db.id, existing, notionChanged)) return;
      if (await tableIsTheirs(db, existing, { name, icon: tableIconOf(db), description })) {
        keep(counts, db.id, existing, true);
        settle(db.id, existing);
        return;
      }
      if (!notionChanged) {
        counts.unchanged++;
      } else {
        try {
          if (!dryRun) {
            await beginTable(db.id);
            await writeTables([existing.jotburyId], (watch) => updateDatabase(opts.asUserId, existing.jotburyId, { name, icon: tableIconOf(db), description }, undefined, watch), {});
            saveIdMap(db.id, { ...idMap.entries[db.id], lastEditedTime: db.last_edited_time });
          }
          counts.copied++;
          tablesCopied.add(db.id);
        } catch (err) {
          if (err instanceof EditedInJotbury) {
            keep(counts, db.id, existing, true);
            settle(db.id, existing);
          } else fail(db.id, 'database', err);
        }
      }
    } else if (!waits('database', db)) {
      try {
        const icon = tableIconOf(db);
        if (!dryRun) {
          const id = idFor(db.id);
          const created = (await makeNew(id, 'database', (watch) => createDatabase(opts.asUserId, opts.workspaceId, {
            name,
            icon,
            description,
            // Jotbury does not allow a database under a row page; keep that rule and place it at the root. The row
            // body still links to it through its databaseView block.
            parentId: parentRes?.isRow ? null : (parentRes?.jotburyId ?? null),
          }, undefined, undefined, id, !opts.openToWorkspace, watch))) as { id: string; pageId: string; createdAt: Date };
          saveIdMap(db.id, {
            jotburyId: created.id,
            kind: 'database',
            lastEditedTime: db.last_edited_time,
            hostingPageId: created.pageId,
            notionId: db.id,
            createdAt: created.createdAt.toISOString(),
            unfinished: 0,
          });
        } else {
          idMap.entries[db.id] = {
            jotburyId: `dry-${db.id}`,
            kind: 'database',
            hostingPageId: `dry-host-${db.id}`,
            notionId: db.id,
          };
        }
        counts.copied++;
      } catch (err) {
        fail(db.id, 'database', err);
      }
    }
  };

  const importDbProperties = async (dbId: string, bundle: ExportedDatabaseBundle) => {
    const dbEntry = idMap.entries[dbId];
    if (!dbEntry || invalidIds.has(dbId)) return;
    const propMap = new Map<string, MappedPropInfo>();
    dbPropMap.set(dbId, propMap);

    const columns = await readColumns(dbId);
    const titleProp = columns.find((p) => p.type === 'title');
    // What has another name in Notion now takes it over, the last one of a chain first. Not in a table that was changed in
    // Jotbury, and not when a formula or another column there has the say about the name.
    let renamed = keptNotionIds.has(dbId)
      ? []
      : Object.entries(bundle.database.properties).flatMap(([name, schema]) => {
          const column = columns.find((c) => c.id === idMap.entries[`${dbId}:${schema.id}`]?.jotburyId);
          return column && column.name !== name ? [{ name, column }] : [];
        });
    for (let before = -1; renamed.length > 0 && renamed.length !== before; ) {
      before = renamed.length;
      const waiting: typeof renamed = [];
      for (const r of renamed) {
        try {
          const usedBy = await withIdentity(opts.asUserId, (tx) => propertiesReferencing(tx, dbEntry.jotburyId, r.column.name));
          if (usedBy.length > 0 || columns.some((c) => c.name === r.name)) {
            waiting.push(r);
            continue;
          }
          if (!dryRun) {
            await beginTable(dbId);
            await writeTables([dbEntry.jotburyId], (watch) => updateProperty(opts.asUserId, dbEntry.jotburyId, r.column.id, { name: r.name }, undefined, watch), {});
          }
          r.column.name = r.name;
        } catch (err) {
          if (err instanceof EditedInJotbury) keepTable(dbId);
          else fail(dbId, 'property', err);
        }
        if (keptNotionIds.has(dbId)) break;
      }
      renamed = keptNotionIds.has(dbId) ? [] : waiting;
    }
    for (const _ of renamed) warn('column_name_kept');

    // Pre-scan rows to determine if `people` properties have any unmatched users.
    const peopleAllMatched = new Map<string, boolean>();
    for (const [propName, schema] of Object.entries(bundle.database.properties)) {
      if (schema.type !== 'people') continue;
      let allMatched = true;
      for (const rowId of bundle.rowIds) {
        const row = rowBundles.get(rowId)?.page;
        const val = row?.properties[propName];
        if (val?.type === 'people' && Array.isArray(val.people)) {
          for (const u of val.people) {
            if (isUnknownPerson(u)) continue;
            const email = u.person?.email?.toLowerCase();
            if (!email || !usersByEmail.has(email)) {
              allMatched = false;
              break;
            }
          }
        }
        if (!allMatched) break;
      }
      peopleAllMatched.set(schema.id, allMatched);
    }

    // Columns that rows have and their table does not list. One is Notion's own: the e-mail address of the person in a people column
    // (`people:email`), a rollup that Notion gives without anything in it. Any other was made while the export ran.
    const listed = new Set(Object.values(bundle.database.properties).map((s) => s.id));
    for (const rowId of bundle.rowIds) {
      for (const { id, type } of Object.values(rowBundles.get(rowId)?.page.properties ?? {})) {
        if (listed.has(id)) continue;
        if (type !== 'rollup') noteCell('column_not_in_table', dbId, id, '', rowId);
        else {
          listed.add(id);
          warn('rollup_unsupported');
        }
      }
    }

    for (const [propName, schema] of Object.entries(bundle.database.properties)) {
      if (schema.type === 'relation' || schema.type === 'rollup' || schema.type === 'formula') {
        continue;
      }

      const mapKey = `${dbId}:${schema.id}`;
      const existingMapEntry = idMap.entries[mapKey];

      if (schema.type === 'title') {
        if (existingMapEntry && !(await columnThere('property', schema.id, dbId, dbEntry.jotburyId, existingMapEntry, mapKey))) continue;
        if (!existingMapEntry && titleProp && !dryRun && titleProp.name !== propName) {
          await writeTables([dbEntry.jotburyId], (watch) => updateProperty(opts.asUserId, dbEntry.jotburyId, titleProp.id, { name: propName }, undefined, watch), {})
            .catch((err: unknown) => {
              if (!(err instanceof EditedInJotbury)) throw err;
              keepTable(dbId);
            });
        }
        // Every table has one from the start, but for the tables of a dry run.
        const column = titleProp ?? (await makeColumn(dbId, { name: propName, type: 'title', config: {} }));
        if (!existingMapEntry) noteColumn(dbId, schema.id, column);
        propMap.set(schema.id, {
          notionPropId: schema.id,
          jotburyPropId: column.id,
          jotburyType: 'title',
          optionByName: new Map(),
          optionById: new Map(),
          asWords: false,
        });
        continue;
      }

      if (schema.type === 'button') {
        warn('button_dropped'); // it does something in Notion and holds nothing
        continue;
      }

      let jotburyType: PropertyType | null = null;
      let config: Record<string, unknown> = {};
      const optionByName = new Map<string, string>();
      let optionById = new Map<string, string>();
      const createdOptionIds: Record<string, string> = {};
      // An option that was deleted in Notion while the export ran, or made then, is in rows and not in the table. Its name is
      // known, so it is made in Jotbury, and the rows with it are named (buildRowValues).
      const strays: NotionSelectOption[] = [];
      for (const rowId of bundle.rowIds) {
        for (const option of chosenIn(rowBundles.get(rowId)?.page.properties[propName])) {
          if (option.name && !isOneOf([...optionsIn(schema), ...strays], option)) strays.push(option);
        }
      }

      switch (schema.type) {
        case 'rich_text':
          jotburyType = 'text';
          break;
        case 'number':
          jotburyType = 'number';
          config = { format: mapNumberFormat(schema.number?.format) };
          break;
        case 'select':
        case 'multi_select': {
          jotburyType = schema.type;
          const options = [...optionsIn(schema), ...strays].map((o) => {
            const optId = crypto.randomUUID();
            optionByName.set(o.name, optId);
            if (o.id) createdOptionIds[o.id] = optId;
            return { id: optId, name: o.name, color: mapSelectColor(o.color) };
          });
          config = { options };
          break;
        }
        case 'status': {
          jotburyType = 'status';
          const groupByOptId = new Map<string, StatusGroup>();
          for (const g of schema.status?.groups ?? []) {
            const mappedGroup = mapStatusGroup(g.name);
            for (const oid of g.option_ids ?? []) {
              groupByOptId.set(oid, mappedGroup);
            }
          }
          const options = [...optionsIn(schema), ...strays].map((o) => {
            const optId = crypto.randomUUID();
            optionByName.set(o.name, optId);
            if (o.id) createdOptionIds[o.id] = optId;
            const group = (o.id ? groupByOptId.get(o.id) : undefined) ?? 'not_started';
            return { id: optId, name: o.name, color: mapSelectColor(o.color), group };
          });
          config = { options };
          break;
        }
        case 'date': {
          jotburyType = 'date';
          let includeTime = false;
          for (const rowId of bundle.rowIds) {
            const val = rowBundles.get(rowId)?.page.properties[propName];
            if (val?.type === 'date' && val.date && (val.date.start?.includes('T') || val.date.end?.includes('T'))) {
              includeTime = true;
              break;
            }
          }
          config = { includeTime };
          break;
        }
        case 'checkbox':
          jotburyType = 'checkbox';
          break;
        case 'url':
          jotburyType = 'url';
          break;
        case 'email':
          jotburyType = 'email';
          break;
        case 'phone_number':
          jotburyType = 'phone';
          break;
        case 'people':
          jotburyType = 'person';
          break;
        case 'files':
          jotburyType = 'files'; // filled with the bodies, when the row to store a file on is there (importPageBody)
          break;
        case 'unique_id':
          // Notion shows a prefixed auto ID as PREFIX-N; Jotbury shows prefix + number, so the dash goes into the prefix.
          // A prefix too long for Jotbury fails the column (createProperty validation) rather than being cut short.
          jotburyType = 'autonumber';
          config = schema.unique_id?.prefix ? { prefix: `${schema.unique_id.prefix}-` } : {};
          break;
        case 'created_time':
          jotburyType = 'created_time';
          break;
        case 'last_edited_time':
          jotburyType = 'last_edited_time';
          break;
        case 'created_by':
          jotburyType = 'created_by';
          break;
        case 'last_edited_by':
          jotburyType = 'last_edited_by';
          break;
        default:
          warn('unsupported_property');
          break;
      }

      if (!jotburyType) continue;

      try {
        const wanted = jotburyType;
        const currentProp = await findColumn('property', dbId, propName, schema, columns, (c) => takes(schema.type, wanted, c.type) !== null);
        if (currentProp === 'left') continue;
        if (currentProp) jotburyType = currentProp.type;
        else if (schema.type === 'people' && !peopleAllMatched.get(schema.id)) jotburyType = 'text';
        const asWords = takes(schema.type, wanted, jotburyType) === 'words';
        if (asWords && schema.type === 'people') warn('people_fallback_text');
        // A database imported before unique_id became autonumber has it as a plain number column: keep writing numbers
        // there (a column's type cannot change to autonumber).
        if (schema.type === 'unique_id' && jotburyType === 'number') warn('unique_id_legacy_number');

        let jotburyPropId: string;
        if (currentProp) {
          jotburyPropId = currentProp.id;
        } else {
          const created = await makeColumn(dbId, { name: propName, type: jotburyType, config: asWords ? {} : config });
          jotburyPropId = created.id;
          noteColumn(dbId, schema.id, created, createdOptionIds);
          optionById = new Map(Object.entries(createdOptionIds));
        }

        // Reconcile select/multi_select/status options on rerun: keep existing Jotbury option IDs,
        // add missing, rename changed, and never remove existing options.
        const hasOptions = currentProp?.type === 'select' || currentProp?.type === 'multi_select' || currentProp?.type === 'status';
        // Again when somebody has changed the table in between, with the options it has then.
        for (let column = hasOptions ? currentProp : null; column; ) {
          const { config: optionsNow } = column;
          const existingOpts = (
            (optionsNow as {
              options?: Array<{ id: string; name: string; color?: SelectColor; group?: StatusGroup }>;
            })?.options ?? []
          ).map((o) => ({ ...o }));
          const existingById = new Map(existingOpts.map((o) => [o.id, o]));
          const existingByOptName = new Map(existingOpts.map((o) => [o.name, o]));
          const savedOptMap = idMap.entries[mapKey]?.optionIds ?? {};
          const nextSavedOptMap: Record<string, string> = { ...savedOptMap };

          const groupByOptId = new Map<string, StatusGroup>();
          if (schema.type === 'status') {
            for (const g of schema.status?.groups ?? []) {
              const mappedGroup = mapStatusGroup(g.name);
              for (const oid of g.option_ids ?? []) {
                groupByOptId.set(oid, mappedGroup);
              }
            }
          }
          // One of the strays that Jotbury has already stays as it is there.
          const isNew = (o: NotionSelectOption) => !existingByOptName.has(o.name) && !existingById.has(savedOptMap[o.id ?? '']);
          const rawOpts = [...optionsIn(schema), ...strays.filter(isNew)];

          // In a database that was edited in Jotbury the options keep the name, colour and group they have there.
          const jotburyNewer = keptNotionIds.has(dbId);
          const idByNotionName = new Map<string, string>();
          let configChanged = false;
          for (const no of rawOpts) {
            const matched =
              (no.id && savedOptMap[no.id] ? existingById.get(savedOptMap[no.id]) : undefined) ??
              existingByOptName.get(no.name);
            if (matched && jotburyNewer) {
              idByNotionName.set(no.name, matched.id);
              if (no.id) nextSavedOptMap[no.id] = matched.id;
            } else if (matched) {
              if (matched.name !== no.name) {
                existingByOptName.delete(matched.name);
                matched.name = no.name;
                existingByOptName.set(no.name, matched);
                configChanged = true;
              }
              const nextColor = mapSelectColor(no.color);
              if (no.color && matched.color !== nextColor) {
                matched.color = nextColor;
                configChanged = true;
              }
              if (column.type === 'status') {
                const nextGroup = (no.id ? groupByOptId.get(no.id) : undefined) ?? matched.group ?? 'not_started';
                if (matched.group !== nextGroup) {
                  matched.group = nextGroup;
                  configChanged = true;
                }
              }
              if (no.id) nextSavedOptMap[no.id] = matched.id;
            } else {
              const newId = crypto.randomUUID();
              const newOpt =
                column.type === 'status'
                  ? {
                      id: newId,
                      name: no.name,
                      color: mapSelectColor(no.color),
                      group: (no.id ? groupByOptId.get(no.id) : undefined) ?? 'not_started',
                    }
                  : { id: newId, name: no.name, color: mapSelectColor(no.color) };
              existingOpts.push(newOpt);
              existingById.set(newId, newOpt);
              existingByOptName.set(no.name, newOpt);
              if (no.id) nextSavedOptMap[no.id] = newId;
              configChanged = true;
            }
          }

          if (configChanged && !dryRun) {
            await beginTable(dbId);
            try {
              const config = { options: existingOpts };
              await writeTables([dbEntry.jotburyId], (watch) => updateProperty(opts.asUserId, dbEntry.jotburyId, jotburyPropId, { config }, undefined, watch), { column, anyTable: jotburyNewer });
            } catch (err) {
              if (!(err instanceof EditedInJotbury)) throw err;
              keepTable(dbId);
              column = (await readColumns(dbId)).find((c) => c.id === jotburyPropId)!;
              continue;
            }
          }
          if (!dryRun && idMap.entries[mapKey]) {
            const prevJson = JSON.stringify(idMap.entries[mapKey].optionIds ?? {});
            const nextJson = JSON.stringify(nextSavedOptMap);
            if (prevJson !== nextJson) {
              saveIdMap(mapKey, { ...idMap.entries[mapKey], optionIds: nextSavedOptMap });
            }
          }
          optionByName.clear();
          for (const o of existingOpts) {
            optionByName.set(o.name, o.id);
          }
          for (const [name, optionId] of idByNotionName) optionByName.set(name, optionId);
          optionById = new Map(Object.entries(nextSavedOptMap).filter(([, optionId]) => existingById.has(optionId)));
          break;
        }

        // Preserve original Notion timestamps for created_time / last_edited_time.
        let extraPropId: string | undefined;
        if (schema.type === 'created_time' || schema.type === 'last_edited_time') {
          const extraName = schema.type === 'created_time' ? 'Created (Notion)' : 'Edited (Notion)';
          const extra = { id: `${schema.id}:notion_ts`, type: schema.type };
          const found = await findColumn('property', dbId, extraName, extra, columns, (c) => c.type === 'date');
          if (found === null) {
            const created = await makeColumn(dbId, { name: extraName, type: 'date', config: { includeTime: true } });
            noteColumn(dbId, extra.id, created);
            extraPropId = created.id;
          } else if (found !== 'left') {
            extraPropId = found.id;
          }
        }

        propMap.set(schema.id, {
          notionPropId: schema.id,
          jotburyPropId,
          jotburyType,
          optionByName,
          optionById,
          asWords,
          extraPropId,
        });
      } catch (err) {
        fail(`${dbId}:${schema.id}`, 'property', err);
      }
    }
  };

  // Step 3: Rows (with non-relation cell values).
  const buildRowValues = (
    dbSchema: NotionDatabase,
    row: NotionPage,
    propMap: Map<string, MappedPropInfo>,
  ): Record<string, unknown> => {
    const values: Record<string, unknown> = {};
    for (const [propName, propSchema] of Object.entries(dbSchema.properties)) {
      const info = propMap.get(propSchema.id);
      if (!info) {
        if (columnsLeft.has(`${dbSchema.id}:${propSchema.id}`)) incompleteIds.add(row.id); // the next run looks at it again
        continue;
      }
      const val = row.properties[propName];
      if (!val) continue;
      const note = (what: RefreshReport['cells'][number]['what']) => noteCell(what, dbSchema.id, propSchema.id, info.jotburyPropId, row.id);
      /** The value goes into the cell as far as the column takes it. Where it takes nothing of it, the cell stays as it is. */
      const put = (value: unknown) => {
        const fit = fitCell(info.jotburyType, value);
        if (!isDeepStrictEqual(fit, value)) note('cell_not_taken');
        if (fit !== undefined) values[info.jotburyPropId] = fit;
      };
      if (info.asWords) {
        put(cellWords(val));
        continue;
      }

      switch (propSchema.type) {
        case 'title':
          break; // handled via row title
        case 'rich_text':
          put(cellText(val.rich_text, warn) || null);
          break;
        case 'number':
          values[info.jotburyPropId] = typeof val.number === 'number' ? val.number : null;
          break;
        case 'unique_id':
          // An autonumber column is read-only to row writes: importDbRows sets it through setImportedAutonumbers.
          if (info.jotburyType === 'number') {
            values[info.jotburyPropId] = typeof val.unique_id?.number === 'number' ? val.unique_id.number : null;
          }
          break;
        case 'select':
        case 'status':
        case 'multi_select': {
          const ids = chosenIn(val).flatMap((option) => {
            const optionId = info.optionById.get(option.id ?? '') ?? info.optionByName.get(option.name);
            if (!optionId) note('cell_not_taken'); // without a name there is nothing to make
            else if (!isOneOf(optionsIn(propSchema), option)) note('option_not_in_table');
            return optionId ?? [];
          });
          put(info.jotburyType === 'multi_select' ? ids : (ids[0] ?? null));
          break;
        }
        case 'date':
          put(val.date ? normalizeNotionDate(val.date, warn) : null);
          break;
        case 'checkbox':
          values[info.jotburyPropId] = Boolean(val.checkbox);
          break;
        case 'url':
          put(val.url?.trim() || null);
          break;
        case 'email':
          put(val.email?.trim() || null);
          break;
        case 'phone_number':
          put(val.phone_number?.trim() || null);
          break;
        case 'people': {
          const list = Array.isArray(val.people) ? val.people : [];
          if (list.some(isUnknownPerson)) warn('person_unknown');
          const ids = list.map((u) => (u.person?.email ? usersByEmail.get(u.person.email.toLowerCase())?.id : undefined));
          if (list.some((u, i) => !ids[i] && !isUnknownPerson(u))) {
            // Somebody without an account. A cell that is there already stays as it is, a new one gets the others.
            warn('person_without_account');
            leaveColumn(dbSchema.id, propSchema, { id: info.jotburyPropId, type: 'person' });
            if (idMap.entries[row.id]) break;
          }
          put(ids.filter((id): id is string => Boolean(id)));
          break;
        }
        case 'created_time':
          if (info.extraPropId && typeof val.created_time === 'string') {
            values[info.extraPropId] = normalizeNotionDate({ start: val.created_time }, warn);
          }
          break;
        case 'last_edited_time':
          if (info.extraPropId && typeof val.last_edited_time === 'string') {
            values[info.extraPropId] = normalizeNotionDate({ start: val.last_edited_time }, warn);
          }
          break;
        default:
          break;
      }
    }
    return values;
  };

  /** Rows of Jotbury that an import made: this one or an earlier one. */
  const importedRows = new Set(Object.values(idMap.entries).filter((e) => e.kind === 'row').map((e) => e.jotburyId));
  const inTable = (databaseId: string) => ({ databaseId, deletedAt: null, isArchived: false });
  const rowsInJotbury = async (databaseId: string): Promise<string[]> =>
    databaseId.startsWith('dry-')
      ? []
      : (await withIdentity(opts.asUserId, (tx) => tx.page.findMany({ where: inTable(databaseId), select: { id: true } }))).map((p) => p.id);
  const madeInJotbury = async (databaseId: string): Promise<number> =>
    (await rowsInJotbury(databaseId)).filter((id) => !importedRows.has(id)).length;
  const holdRowBack = (databaseId: string, rowId: string): void => {
    warn('row_held_back');
    const held = heldBackRows.find((h) => h.databaseId === databaseId);
    if (held) held.notionIds.push(rowId);
    else heldBackRows.push({ databaseId, madeInJotbury: 0, notionIds: [rowId] });
  };
  /** After everything: which rows really are in each table, and why there are not as many as in Notion. */
  const countRows = async (dbReport: DatabaseCountReport): Promise<void> => {
    if (!dbReport.jotburyId || deletedInJotbury.has(dbReport.notionId) || dbReport.outOfSight) return;
    const rowIds = dbBundles.get(dbReport.notionId)!.rowIds;
    const there = new Set(await rowsInJotbury(dbReport.jotburyId));
    if (dryRun) for (const id of rowIds) if (createdRowIds.has(id)) there.add(idMap.entries[id].jotburyId);
    const made = [...there].filter((id) => !importedRows.has(id) && !id.startsWith('dry-')).length;
    const held = heldBackRows.find((h) => h.databaseId === dbReport.notionId);
    const gone = [...goneRows].filter(([, databaseId]) => databaseId === dbReport.notionId).length;
    const deleted = rowIds.filter((id) => idMap.entries[id] && !there.has(idMap.entries[id].jotburyId)).length;
    if (held) held.madeInJotbury = made;
    // One was made after this run had added its last row: it may be the same as one of those.
    else if (made > 0 && !opts.addHeldBackRows && rowIds.some((id) => createdRowIds.has(id))) warn('row_made_in_jotbury_meanwhile');
    Object.assign(dbReport, {
      jotburyRows: there.size,
      ...(made > 0 ? { madeInJotbury: made } : {}),
      ...(held ? { heldBack: held.notionIds.length } : {}),
      ...(deleted > 0 ? { deletedInJotbury: deleted } : {}),
      ...(gone > 0 ? { goneFromNotion: gone } : {}),
      match: made === 0 && there.size + deleted - gone === dbReport.notionRows,
    });
    report.rows.jotburyCount += there.size;
  };

  const importDbRows = async (dbId: string, bundle: ExportedDatabaseBundle) => {
    const dbEntry = idMap.entries[dbId];
    const propMap = dbPropMap.get(dbId);
    const dbReport: DatabaseCountReport = {
      notionId: dbId,
      jotburyId: dbEntry?.jotburyId ?? null,
      notionRows: bundle.rowIds.length,
      jotburyRows: 0,
      match: false,
    };
    report.databases.push(dbReport);
    if (deletedInJotbury.has(dbId)) {
      // Deleted with its rows: none of them is missing.
      dbReport.deletedInJotbury = dbReport.notionRows;
      dbReport.match = true;
      for (const key of ['notionCount', 'skipped'] as const) report.rows[key] += dbReport.notionRows;
      return;
    }
    if (unseen.has(dbId)) {
      dbReport.outOfSight = true;
      for (const key of ['notionCount', 'skipped'] as const) report.rows[key] += dbReport.notionRows;
      return;
    }
    if (!dbEntry || invalidIds.has(dbId) || !propMap) return;
    // importDbItem registered it before any row work; a database it could not register returned above.
    const dbCounts = refreshDbs.get(dbId)!;

    // Notion unique_id columns imported as autonumber: collect each imported row's Notion number, set them all after
    // the rows are written (the row create gives every new row a counter number first; that one is replaced here).
    const autoProps = Object.entries(bundle.database.properties)
      .filter(([, s]) => s.type === 'unique_id' && propMap.get(s.id)?.jotburyType === 'autonumber')
      .map(([name, s]) => ({
        name,
        notionPropId: s.id,
        jotburyPropId: propMap.get(s.id)!.jotburyPropId,
        assignments: [] as Array<{ rowId: string; value: number }>,
      }));
    const noteAutonumbers = (row: NotionPage, jotburyRowId: string) => {
      for (const ap of autoProps) {
        const n = row.properties[ap.name]?.unique_id?.number;
        if (typeof n === 'number') ap.assignments.push({ rowId: jotburyRowId, value: n });
      }
    };

    // A job that writes to both makes one record in Notion and in Jotbury. Which of the new rows of Notion that is nobody can
    // tell here, so with rows made in Jotbury in the table none is added: the owner looks, and says so (addHeldBackRows).
    let holding = !opts.addHeldBackRows && bundle.rowIds.some((id) => !idMap.entries[id]) && (await madeInJotbury(dbEntry.jotburyId)) > 0;
    /** The row was put at the end, with the table held for this one transaction: a row made since the last one is right before it. */
    const nothingBefore = async (tx: Prisma.TransactionClient, id: string): Promise<void> => {
      const last = await tx.page.findFirst({
        where: { ...inTable(dbEntry.jotburyId), id: { not: id } },
        orderBy: { position: 'desc' },
        select: { id: true },
      });
      if (last && !importedRows.has(last.id)) throw new RowMadeInJotbury();
    };

    for (const rowId of bundle.rowIds) {
      report.rows.notionCount++;
      const rowBundle = rowBundles.get(rowId);
      if (!rowBundle && notGiven.some((n) => n.id === rowId)) {
        dbReport.notGiven = (dbReport.notGiven ?? 0) + 1;
        continue;
      }
      if (!rowBundle) {
        fail(rowId, 'row', new Error('missing row bundle'));
        continue;
      }
      const row = rowBundle.page;
      writing = row.id;
      await stillLocked();
      progress();
      const existing = idMap.entries[row.id];

      if (existing) {
        const notionChanged = changedInNotion(existing, row.last_edited_time);
        const trashed = (await isGone('row', row.id, existing)) || keepTrashed(dbCounts, row.id, existing, notionChanged);
        if (!trashed && !(await verifyRowEntry(row.id, dbId, dbEntry.jotburyId, existing))) {
          fail(row.id, 'row', new Error('idmap verification failed'));
          invalidIds.add(row.id);
          continue;
        }
        const held = trashed || holdBack(dbCounts, row.id, existing, notionChanged);
        if (held || !notionChanged) {
          if (!held) dbCounts.unchanged++;
          if (jotburyStates.has(existing.jotburyId)) noteAutonumbers(row, existing.jotburyId);
          report.rows.skipped++;
          continue;
        }
        try {
          const values = buildRowValues(bundle.database, row, propMap);
          const named = { title: titleOf(row), icon: iconOf(row) };
          own.set(row.id, { named, values });
          ownWrites.set(row.id, async () => {
            try {
              await writeRow(existing.jotburyId, values, named);
              return true;
            } catch (err) {
              if (err instanceof EditedInJotbury) throw err;
              dbCounts.copied--;
              report.rows.updated--;
              fail(row.id, 'row', err);
              return false;
            }
          });
          noteAutonumbers(row, existing.jotburyId);
          changedPageOrRowIds.add(row.id);
          dbCounts.copied++;
          report.rows.updated++;
        } catch (err) {
          fail(row.id, 'row', err);
        }
      } else if (holding) {
        holdRowBack(dbId, row.id);
      } else {
        try {
          const values = buildRowValues(bundle.database, row, propMap);
          const title = titleOf(row);
          const icon = iconOf(row);
          if (!dryRun) {
            const id = idFor(row.id);
            const created = await makeNew(id, 'page', (watch) => createRow(
              opts.asUserId, dbEntry.jotburyId, { title, icon, values }, undefined, undefined,
              opts.addHeldBackRows ? undefined : { fingerprint: null, write: nothingBefore }, id, watch,
            ));
            importedRows.add(created.id);
            saveIdMap(row.id, {
              jotburyId: created.id,
              kind: 'row',
              databaseId: dbId,
              notionId: row.id,
              createdAt: created.createdAt,
              unfinished: 0,
            });
          } else {
            idMap.entries[row.id] = {
              jotburyId: `dry-${row.id}`,
              kind: 'row',
              databaseId: dbId,
              notionId: row.id,
            };
          }
          noteAutonumbers(row, idMap.entries[row.id].jotburyId);
          changedPageOrRowIds.add(row.id);
          createdRowIds.add(row.id);
          dbCounts.copied++;
          report.rows.created++;
        } catch (err) {
          holding = err instanceof RowMadeInJotbury;
          if (holding) holdRowBack(dbId, row.id);
          else fail(row.id, 'row', err);
        }
      }
    }

    // The number Jotbury gives the next row after `last`, or exhausted when the counter is at the limit.
    const nextAfter = (last: number) =>
      last >= MAX_AUTONUMBER ? { next: null, exhausted: true } : { next: last + 1, exhausted: false };
    const summaries: AutonumberReport[] = [];
    for (const ap of autoProps) {
      const nums = ap.assignments.map((a) => a.value);
      const max = nums.length > 0 ? Math.max(...nums) : null;
      const summary: AutonumberReport = {
        notionPropId: ap.notionPropId,
        rows: nums.length,
        min: nums.length > 0 ? Math.min(...nums) : null,
        max,
        ...nextAfter(max ?? 0),
      };
      if (dryRun) {
        // A database already in Jotbury may have handed out numbers past the import (Jotbury-made rows), up to the limit.
        if (!dbEntry.jotburyId.startsWith('dry-')) {
          const counter = await readAutonumberCounter(opts.asUserId, dbEntry.jotburyId);
          Object.assign(summary, nextAfter(Math.max(counter, max ?? 0)));
        }
      } else {
        try {
          const res = await setImportedAutonumbers(opts.asUserId, dbEntry.jotburyId, ap.jotburyPropId, ap.assignments);
          Object.assign(summary, nextAfter(res.lastValue));
        } catch (err) {
          fail(`${dbId}:${ap.notionPropId}`, 'property', err);
        }
      }
      summaries.push(summary);
    }
    if (summaries.length > 0) dbReport.autonumbers = summaries;
  };

  const pendingItemIds = new Set(sortedTree.map((it) => it.id));
  const pendingRowIds = new Set<string>();
  for (const bundle of dbBundles.values()) {
    for (const rowId of bundle.rowIds) {
      pendingRowIds.add(rowId);
    }
  }

  let remainingTree = sortedTree;
  while (remainingTree.length > 0) {
    const ready = remainingTree.filter(
      (it) => !it.parentId || (!pendingItemIds.has(it.parentId) && !pendingRowIds.has(it.parentId)),
    );
    const batch = ready.length > 0 ? ready : [remainingTree[0]];
    for (const item of batch) {
      pendingItemIds.delete(item.id);
      if (item.kind === 'page') {
        await importPageItem(item);
      } else {
        await importDbItem(item);
        await importDbProperties(item.id, item.bundle);
        await importDbRows(item.id, item.bundle);
        for (const rowId of item.bundle.rowIds) {
          pendingRowIds.delete(rowId);
        }
      }
    }
    const processedIds = new Set(batch.map((it) => it.id));
    remainingTree = remainingTree.filter((it) => !processedIds.has(it.id));
  }

  // Step 4: Relations (two-way preserved).
  writing = null;
  const createdDualRelations = new Set<string>();
  const noteOtherEnd = (dbId: string, notionPropId: string, jotburyPropId: string): void =>
    void dbPropMap.get(dbId)?.set(notionPropId, { notionPropId, jotburyPropId, jotburyType: 'relation', optionByName: new Map(), optionById: new Map(), asWords: false });
  for (const [dbId, bundle] of dbBundles) {
    const dbEntry = idMap.entries[dbId];
    const propMap = dbPropMap.get(dbId);
    if (!dbEntry || invalidIds.has(dbId) || !propMap) continue;

    let columns: DbPropertyRecord[] | undefined;
    for (const [propName, schema] of Object.entries(bundle.database.properties)) {
      if (schema.type !== 'relation' || !schema.relation) continue;
      const mapKey = `${dbId}:${schema.id}`;
      if (createdDualRelations.has(mapKey)) continue;
      await stillLocked();

      const targetNotionDbId = schema.relation.database_id;
      if (deletedInJotbury.has(targetNotionDbId) || unseen.has(targetNotionDbId)) continue;
      const targetDbEntry = idMap.entries[targetNotionDbId];
      if (
        !targetDbEntry ||
        invalidIds.has(targetNotionDbId) ||
        !(await verifyDatabaseEntry(targetNotionDbId, targetDbEntry))
      ) {
        if (targetDbEntry) invalidIds.add(targetNotionDbId);
        warn('relation_target_missing');
        continue;
      }

      const synced = schema.relation.type === 'dual_property' ? schema.relation.dual_property : undefined;

      try {
        columns ??= await readColumns(dbId);
        const found = await findColumn('relation', dbId, propName, schema, columns, (c) =>
          c.type === 'relation' && (c.config as Partial<RelationConfig>).targetDatabaseId === targetDbEntry.jotburyId);
        if (found === 'left') continue;
        let column = found;
        if (!column) {
          const back = schema.relation.type === 'dual_property' ? { databaseId: targetNotionDbId, name: synced?.synced_property_name } : undefined;
          const made = await makeColumn(dbId, { name: propName, type: 'relation', config: { targetDatabaseId: targetDbEntry.jotburyId, limit: 'many' } }, back);
          noteColumn(dbId, schema.id, made);
          if (made.backProperty && synced?.synced_property_id) {
            // The column at the other end was made along with this one. A rollup over there reads it.
            createdDualRelations.add(`${targetNotionDbId}:${synced.synced_property_id}`);
            noteOtherEnd(targetNotionDbId, synced.synced_property_id, made.backProperty.id);
            noteColumn(targetNotionDbId, synced.synced_property_id, made.backProperty);
          }
          column = made;
        }
        const jotburyPropId = column.id;
        propMap.set(schema.id, {
          notionPropId: schema.id,
          jotburyPropId,
          jotburyType: 'relation',
          optionByName: new Map(),
          optionById: new Map(),
          asWords: false,
        });
      } catch (err) {
        fail(mapKey, 'relation', err);
      }
    }
  }

  // Populate relation values on rows.
  const rowJotburyIds = (rowIds: string[]) => rowIds.flatMap((id) => (idMap.entries[id] ? [idMap.entries[id].jotburyId] : []));
  const failedRowWriteIds = new Set<string>();
  for (const [dbId, bundle] of dbBundles) {
    const dbEntry = idMap.entries[dbId];
    const propMap = dbPropMap.get(dbId);
    if (!dbEntry || !propMap || invalidIds.has(dbId)) continue;
    // Only write what differs from Jotbury, so a refresh with nothing new writes nothing (and moves no timestamps).
    const relPropIds = [...propMap.values()].filter((i) => i.jotburyType === 'relation').map((i) => i.jotburyPropId);
    const currentRel = dryRun
      ? new Map<string, unknown>()
      : await readRowValues(
          opts.asUserId,
          rowJotburyIds(bundle.rowIds),
          relPropIds,
        );
    for (const rowId of bundle.rowIds) {
      if (invalidIds.has(rowId) || keptNotionIds.has(rowId)) continue;
      const rowBundle = rowBundles.get(rowId);
      const rowEntry = idMap.entries[rowId];
      if (!rowBundle || !rowEntry) continue;
      writing = rowId;
      // One that a stopped run had only marked, as the other end of a link, says no more about its links than before.
      const changed = changedPageOrRowIds.has(rowId) && rowEntry.lastEditedTime !== rowBundle.page.last_edited_time;
      const relValues: Record<string, unknown> = {};
      for (const [propName, schema] of Object.entries(bundle.database.properties)) {
        if (schema.type !== 'relation') continue;
        const info = propMap.get(schema.id);
        if (!info) {
          // The links stay as they are until the column fits, or its table can be seen.
          if (columnsLeft.has(`${dbId}:${schema.id}`) || (schema.relation && unseen.has(schema.relation.database_id))) incompleteIds.add(rowId);
          continue;
        }
        const val = rowBundle.page.properties[propName];
        if (val?.type === 'relation' && Array.isArray(val.relation)) {
          const targetIds: string[] = [];
          for (const r of val.relation) {
            if (invalidIds.has(r.id)) continue;
            // A row that did not change is not exported again. What it says about its links may be old: the row on the
            // other side was changed and has said it anew. Only a row that has just arrived can be missing here.
            if (!changed && !createdRowIds.has(r.id)) continue;
            const targetEntry = idMap.entries[r.id];
            if (!targetEntry) {
              warn('relation_row_missing');
              continue;
            }
            if (!(await verifyRelationTarget(r.id, targetEntry))) {
              // Only the link is dropped: the target may still be a page whose body must import.
              warn('relation_target_invalid');
              continue;
            }
            targetIds.push(targetEntry.jotburyId);
          }
          if (targetIds.length > MAX_RELATION_ITEMS) {
            noteCell('cell_not_taken', dbId, schema.id, info.jotburyPropId, rowId);
            targetIds.length = MAX_RELATION_ITEMS;
          }
          const current = (currentRel.get(`${rowEntry.jotburyId}:${info.jotburyPropId}`) ?? []) as string[];
          const next = changed ? targetIds : [...new Set([...current, ...targetIds])];
          // No links in Notion: none in Jotbury. Links to rows that did not come along say nothing about the ones that are here.
          const known = targetIds.length > 0 || val.relation.length === 0;
          // Writing the rows at the other end has put the links into this cell already, in the order those rows came.
          const same = changed ? isDeepStrictEqual(current, next) : sameIdSet(current, next);
          if (changed && linksAreTheirs(rowId, info.jotburyPropId, current, next)) spared.add(rowId);
          else if (known && !same) relValues[info.jotburyPropId] = next;
        }
      }
      if (Object.keys(relValues).length > 0 && !dryRun) {
        await stillLocked();
        // The rows at the other end are written along with it, those that lose the link as well.
        const ends = Object.entries(relValues).flatMap(([propId, next]) => [
          ...((currentRel.get(`${rowEntry.jotburyId}:${propId}`) ?? []) as string[]),
          ...(next as string[]),
        ]);
        await begin([rowEntry.jotburyId, ...ends]);
        const { jotburyId } = rowEntry;
        const link = (values: Record<string, unknown>) =>
          writeOver(jotburyId, (watch) => updateRow(opts.asUserId, jotburyId, { values }, undefined, watch), (now) => now.links === jotburyStates.get(jotburyId)!.links, values);
        const failed = (err: unknown): void => {
          if (err instanceof EditedInJotbury) return leaveRow(rowId, dbId);
          failedRowWriteIds.add(rowId);
          fail(rowId, 'relation', err);
        };
        await link(relValues).catch(async (err: unknown) => {
          if (!(err instanceof CellValueError)) return failed(err);
          // A column that is refused does not take the links in the others with it.
          for (const [propId, next] of Object.entries(relValues)) await link({ [propId]: next }).catch(failed);
        });
      }
    }
  }

  // Step 5: Rollups and Formulas.
  writing = null;
  for (const [dbId, bundle] of dbBundles) {
    const dbEntry = idMap.entries[dbId];
    const propMap = dbPropMap.get(dbId);
    if (!dbEntry || invalidIds.has(dbId) || !propMap) continue;

    let columns = await readColumns(dbId);
    // Rollups first (formulas may depend on rollups).
    for (const [propName, schema] of Object.entries(bundle.database.properties)) {
      if (schema.type !== 'rollup' || !schema.rollup) continue;
      await stillLocked();
      const mapKey = `${dbId}:${schema.id}`;
      if ((await findColumn('rollup', dbId, propName, schema, columns, (c) => c.type === 'rollup')) !== null) continue;

      const relPropId = schema.rollup.relation_property_id;
      const relInfo = relPropId ? propMap.get(relPropId) : undefined;
      const fn = mapRollupFn(schema.rollup.function);
      const relSchema = Object.values(bundle.database.properties).find((p) => p.id === relPropId);
      const targetNotionDbId = relSchema?.relation?.database_id;
      const targetPropMap = targetNotionDbId ? dbPropMap.get(targetNotionDbId) : undefined;
      const target = targetPropMap?.get(schema.rollup.rollup_property_id ?? '');
      const showsNothing = fn === 'show_unique' && (!target || rollupProperties(fn, [{ type: target.jotburyType }]).length === 0);
      if (!relInfo || !fn || showsNothing) {
        warn('rollup_unsupported');
        continue;
      }

      try {
        const created = await makeColumn(dbId, {
          name: propName,
          type: 'rollup',
          config: {
            relationPropertyId: relInfo.jotburyPropId,
            targetPropertyId: fn === 'count' ? null : (target?.jotburyPropId ?? null),
            fn,
          },
        });
        noteColumn(dbId, schema.id, created);
      } catch (err) {
        fail(mapKey, 'rollup', err);
      }
    }

    // Formulas.
    columns = await readColumns(dbId);
    // A column can have another name in Jotbury, and its name in Notion can be that of somebody else's column there.
    const names = new Map(
      Object.entries(bundle.database.properties).flatMap(([name, { id }]) => {
        const column = columns.find((c) => c.id === (propMap.get(id)?.jotburyPropId ?? idMap.entries[`${dbId}:${id}`]?.jotburyId));
        return column ? [[name, column.name] as const] : [];
      }),
    );
    for (const [propName, schema] of Object.entries(bundle.database.properties)) {
      if (schema.type !== 'formula') continue;
      await stillLocked();
      const mapKey = `${dbId}:${schema.id}`;
      const translated = translateNotionFormula(schema.formula?.expression, columns, names);

      try {
        // One that was kept as text once goes on as text, also when Jotbury could work it out by now.
        const found = await findColumn('formula', dbId, propName, schema, columns, (c) => c.type === 'text' || (c.type === 'formula' && translated.ok));
        if (found === 'left') continue;
        let column = found;
        if (!column) {
          column = await makeColumn(
            dbId,
            translated.ok
              ? { name: propName, type: 'formula', config: { expression: translated.expression } }
              : { name: propName, type: 'text', config: {} },
          );
          noteColumn(dbId, schema.id, column);
          columns.push(column);
          names.set(propName, column.name);
        }
        if (column.type === 'text') {
          warn('formula_fallback');
          if (dryRun) continue;
          const jotburyPropId = column.id;
          const currentText = await readRowValues(
            opts.asUserId,
            rowJotburyIds(bundle.rowIds),
            [jotburyPropId],
          );
          for (const rowId of bundle.rowIds) {
            if (invalidIds.has(rowId) || keptNotionIds.has(rowId)) continue;
            const rowBundle = rowBundles.get(rowId);
            const rowEntry = idMap.entries[rowId];
            if (!rowBundle || !rowEntry) continue;
            const val = rowBundle.page.properties[propName];
            if (!val) continue;
            const words = formatFormulaValueAsText(val.formula);
            const textVal = fitCell('text', words);
            if (textVal !== words) noteCell('cell_not_taken', dbId, schema.id, jotburyPropId, rowId);
            if ((currentText.get(`${rowEntry.jotburyId}:${jotburyPropId}`) ?? null) !== textVal) {
              try {
                const cell = { [jotburyPropId]: textVal };
                await spareCells(rowId, cell);
                if (!(jotburyPropId in cell)) continue;
                await begin([rowEntry.jotburyId]);
                await writeOver(rowEntry.jotburyId, (watch) => updateRow(opts.asUserId, rowEntry.jotburyId, { values: cell }, undefined, watch), areEmpty(rowEntry.jotburyId, cell));
              } catch (rowErr) {
                if (rowErr instanceof EditedInJotbury) {
                  leaveRow(rowId, dbId);
                  continue;
                }
                failedRowWriteIds.add(rowId);
                fail(rowId, 'formula', rowErr);
              }
            }
          }
        }
      } catch (err) {
        fail(mapKey, 'formula', err);
      }
    }
  }

  // The tables that linked views belong to, with the calendar of each. It is made once: somebody may have changed or deleted it.
  const linkedViews = new Map<string, { databaseId: string; viewId: string | null }>();
  const missingTables = new Set<string>();
  for (const linked of linkedViewList) {
    const table = idMap.entries[linked.table];
    if (!table) continue;
    let viewId: string | null = null;
    const { calendarBy, filledIn } = linked;
    if (!dryRun && calendarBy && !invalidIds.has(linked.table)) {
      await stillLocked();
      try {
        const there = await listViews(opts.asUserId, table.jotburyId);
        viewId = there.find((v) => v.id === idMap.views?.[linked.view])?.id ?? null;
        if (!idMap.views?.[linked.view]) {
          const name = (linked.name ?? (linkedTitles.get(linked.view) || 'Calendar')).slice(0, 100);
          const columnOf = (inNotion: string) => dbPropMap.get(linked.table)?.get(dbBundles.get(linked.table)!.database.properties[inNotion].id);
          const noted = Object.values(idMap.views ?? {});
          const day = columnOf(calendarBy);
          const filled = filledIn && columnOf(filledIn)?.jotburyPropId;
          // The same name and kind: made by a run that was stopped before it had noted it.
          viewId = there.find((v) => v.type === 'calendar' && v.name === name && !noted.includes(v.id))?.id ?? (await createView(opts.asUserId, table.jotburyId, {
            name,
            type: 'calendar',
            config: {
              v: 1,
              calendar: { datePropertyId: day?.extraPropId ?? day?.jotburyPropId ?? '', showWeekends: true },
              ...(filled ? { filter: { propertyId: filled, op: 'is_not_empty' } } : {}),
            },
          })).id;
          idMap.views = { ...idMap.views, [linked.view]: viewId };
          writeJsonAtomic(idMapPath, idMap, 0o600);
        }
      } catch (err) {
        fail(linked.view, 'database', err);
      }
    }
    linkedViews.set(linked.view, { databaseId: table.jotburyId, viewId });
  }

  // Step 6: Page bodies (standalone pages + database rows).
  const importPageBody = async (
    jotburyPageId: string,
    page: NotionPage,
    blocks: NotionBlock[],
    /** For a row: its database, whose columns of files are filled here. */
    ofDatabase?: string,
  ): Promise<'done' | 'incomplete' | 'kept'> => {
    const filesDir = path.join(bundleDir, 'files');
    let bodyFileFailures = 0;
    const media: MediaUploader = {
      async uploadImage(rec: DownloadedFileRecord): Promise<string | null> {
        if (dryRun) {
          report.files.uploaded++;
          return `dry-img-${rec.localName}`;
        }
        try {
          const safePath = resolveSafeBundleFile(filesDir, rec.localName, EXPORTED_FILE_NAME_RE);
          const cacheKey = `${jotburyPageId}:image:${rec.localName}`;
          const cachedId = idMap.uploadedFiles?.[cacheKey];
          if (cachedId) {
            const existingImg = await getImageRow(opts.asUserId, cachedId);
            if (existingImg && existingImg.pageId === jotburyPageId && existingImg.workspaceId === opts.workspaceId) {
              report.files.uploaded++;
              return existingImg.id;
            }
          }
          const bytes = fs.readFileSync(safePath);
          const stored = await uploadImage(opts.asUserId, jotburyPageId, bytes);
          saveUploadedFileMap(cacheKey, stored.id);
          report.files.uploaded++;
          return stored.id;
        } catch (err) {
          bodyFileFailures++;
          report.files.failed++;
          fail(rec.localName, 'file', err);
          return null;
        }
      },
      async uploadFile(
        rec: DownloadedFileRecord,
        preferredKind: 'video' | 'audio' | 'file',
      ): Promise<string | null> {
        if (dryRun) {
          report.files.uploaded++;
          return `dry-file-${rec.localName}`;
        }
        try {
          const safePath = resolveSafeBundleFile(filesDir, rec.localName, EXPORTED_FILE_NAME_RE);
          const cacheKey = `${jotburyPageId}:file:${rec.localName}`;
          const cachedId = idMap.uploadedFiles?.[cacheKey];
          if (cachedId) {
            const existingFile = await getFileRow(opts.asUserId, cachedId);
            if (existingFile && existingFile.pageId === jotburyPageId && existingFile.workspaceId === opts.workspaceId) {
              report.files.uploaded++;
              return existingFile.id;
            }
          }
          const bytes = fs.readFileSync(safePath);
          const stored = await uploadFileWithZipFallback(
            opts.asUserId,
            jotburyPageId,
            rec,
            bytes,
            preferredKind,
            warn,
          );
          saveUploadedFileMap(cacheKey, stored.id);
          report.files.uploaded++;
          return stored.id;
        } catch (err) {
          bodyFileFailures++;
          report.files.failed++;
          fail(rec.localName, 'file', err);
          return null;
        }
      },
    };

    const ctx: BlockMapContext = {
      manifest,
      idMap,
      usersByNotionIdOrEmail: usersByEmail,
      syncedBlocks,
      media,
      warn,
      fileUrlKey,
      linkedViews,
      missingTable: (notionId) => void missingTables.add(notionId),
    };

    const docContent: TiptapNode[] = await mapNotionBlocks(blocks, ctx);

    const cells: Record<string, unknown> = {};
    for (const [name, value] of ofDatabase ? Object.entries(page.properties) : []) {
      if (value?.type !== 'files' || !Array.isArray(value.files)) continue;
      const schema = dbBundles.get(ofDatabase!)?.database.properties[name];
      const column = schema && dbPropMap.get(ofDatabase!)?.get(schema.id);
      const { refs, blocks: below } = await mapCellFiles(name, value.files, column ? MAX_FILES_ITEMS : 0, ctx);
      if (column && (refs.length > 0 || !createdRowIds.has(page.id))) cells[column.jotburyPropId] = refs;
      if (below.length > 0) noteCell('file_on_page', ofDatabase!, value.id, column?.jotburyPropId ?? '', page.id);
      docContent.push(...below);
    }

    // The wide picture at the top. Which part of it is seen Notion does not say; Jotbury shows the middle.
    const coverUrl = page.cover?.file?.url ?? page.cover?.external?.url;
    const picture = coverUrl === undefined ? undefined : manifest.files[fileUrlKey(coverUrl)];
    const imageId = picture?.mime?.startsWith('image/') ? await media.uploadImage(picture) : null;
    if (page.cover && !imageId) noCover(page.cover);
    const cover = imageId && coverForImage(imageId);

    const result = bodyFileFailures === 0 ? 'done' : 'incomplete';
    if (dryRun) return result;
    await spareCells(page.id, cells);
    /** Of a page that this run has made, what somebody has changed there meanwhile stays, and the rest goes beside it. */
    const besideTheirs = async (write: Promise<unknown>): Promise<void> => {
      await write.catch((err: unknown) => {
        if (!(err instanceof EditedInJotbury) || !madeNow.has(jotburyPageId)) throw err;
        spared.add(page.id);
      });
    };
    if (Object.keys(cells).length > 0) await besideTheirs(writeRow(jotburyPageId, cells));
    const now = await readJotburyDoc(opts.asUserId, jotburyPageId);
    const half = halfDone.has(page.id) ? idMap.entries[page.id] : undefined;
    if (half && (now.cover || half.before) && isTheirs(half, 'cover', now.cover, cover)) spared.add(page.id);
    else if ((cover || !page.cover) && now.cover !== cover) {
      await besideTheirs(writeOver(jotburyPageId, (watch) => updatePage(opts.asUserId, jotburyPageId, { cover }, undefined, {}, watch), (state) => !state.cover));
    }
    if (docContent.length === 0) {
      if (!now.id) return result;
      docContent.push({ type: 'paragraph' }); // emptied in Notion since the last import
    }

    const docJson = JSON.stringify({ type: 'doc', content: docContent });
    const sanitizedJson = sanitizeDocContent('doc', docJson)!;
    if (detectDroppedContent(docJson, sanitizedJson)) {
      warn('content-dropped');
      fail(page.id, 'blocks', { code: 'content-dropped' });
      return 'incomplete';
    }
    if (now.unsaved) return 'kept';
    if (now.content === sanitizedJson) return result; // also what a run wrote that was stopped right after it
    if (now.version !== idMap.entries[page.id].unfinished && !isBlank(now.content)) return 'kept';
    try {
      await writeOver(jotburyPageId, (watch) =>
        now.id
          ? updateBlock(opts.asUserId, now.id, { content: sanitizedJson, baseVersion: now.version }, { program: true }, watch)
          : createBlock(opts.asUserId, jotburyPageId, { type: 'doc', content: sanitizedJson }, { program: true }, watch));
    } catch (err) {
      if (err instanceof ConflictError) return 'kept'; // written on in this very moment
      if (String(err).includes('guest_clean_doc')) {
        // The database refuses it (rls.sql, guest_clean_doc_guard): a guest would see names and titles of other pages.
        warn('page_with_guest');
        withGuest.push(jotburyPageId);
        return 'incomplete';
      }
      throw err;
    }
    return result;
  };

  /** Title, cells and body of one page or row, unless somebody has written on it in Jotbury while this run was under way. */
  const importItem = async (notionId: string, bundle: ExportedPageBundle, counts: RefreshCounts, tally: { updated: number; skipped: number }): Promise<void> => {
    const entry = idMap.entries[notionId];
    writing = notionId;
    await stillLocked();
    progress();
    const inJotbury = !madeNow.has(entry.jotburyId) && !entry.jotburyId.startsWith('dry-');
    const notCopied = (): void => {
      counts.copied--;
      if (!inJotbury) return;
      tally.updated--;
      tally.skipped++;
    };
    const leave = (): void => {
      notCopied();
      keep(counts, notionId, entry, entry.lastEditedTime !== bundle.page.last_edited_time || entry.synced !== syncedOf(notionId));
      settle(notionId, entry);
    };
    let begun = false;
    try {
      if (inJotbury && !halfDone.has(notionId) && (await editedMeanwhile(entry.jotburyId))) return leave();
      begun = true;
      if (halfDone.has(notionId)) {
        const { named, values } = own.get(notionId)!;
        const now = (await stateOf(entry.jotburyId))!;
        if (!isAsKnown(entry.jotburyId, now)) spared.add(notionId); // since this run has begun
        jotburyStates.set(entry.jotburyId, now);
        const { title, icon } = now;
        await spareCells(notionId, values);
        if (isTheirs(entry, 'title', title, named.title)) {
          named.title = title!;
          spared.add(notionId);
        }
        if (isTheirs(entry, 'icon', icon, named.icon)) {
          named.icon = icon!;
          spared.add(notionId);
        }
      }
      if (!dryRun) {
        await begin([entry.jotburyId]);
        const write = ownWrites.get(notionId);
        if (write && !(await write())) return;
      }
      const body = await importPageBody(entry.jotburyId, bundle.page, bundle.blocks, entry.databaseId);
      if (body === 'kept' || spared.has(notionId)) return leave();
      if (dryRun) return;
      const state = jotburyStates.get(entry.jotburyId)!; // as the importer has left it: somebody may have written on it since
      const { unfinished: _, before: __, ...rest } = idMap.entries[notionId];
      const synced = syncedOf(notionId);
      const done = body === 'done' && !incompleteIds.has(notionId) && !failedRowWriteIds.has(notionId);
      saveIdMap(notionId, {
        ...rest,
        ...(done ? { lastEditedTime: bundle.page.last_edited_time, synced } : {}),
        jotburyStamp: new Date(state.stamp).toISOString(),
        jotburyWords: wordsOf(state),
        importedAt: new Date().toISOString(),
      });
    } catch (err) {
      if (err instanceof EditedInJotbury) return leave();
      if (!begun) notCopied();
      fail(notionId, 'blocks', err);
    }
  };

  for (const [pageId, bundle] of pageBundles) {
    const entry = idMap.entries[pageId];
    if (!entry || invalidIds.has(pageId) || !changedPageOrRowIds.has(pageId)) continue;
    await importItem(pageId, bundle, refreshPages, report.pages);
  }

  for (const [rowId, bundle] of rowBundles) {
    const entry = idMap.entries[rowId];
    if (!entry || invalidIds.has(rowId) || !changedPageOrRowIds.has(rowId)) continue;
    await importItem(rowId, bundle, refreshDbs.get(entry.databaseId!)!, report.rows);
  }

  writing = null;
  // What an earlier import copied and the export did not find any more stays in Jotbury, and is named: it may also be that it is
  // no longer shared with the connection, so nobody throws it away here.
  const goneRows = new Map<string, string>();
  const gone: RefreshReport['gone'] = [];
  const goneEntries = (manifest.gone ?? []).flatMap((id) => (idMap.entries[id] ? [idMap.entries[id]] : []));
  if (goneEntries.length > 0) {
    const pageOf = (e: IdMapEntry) => e.hostingPageId ?? e.jotburyId;
    const alive = new Set((await withIdentity(opts.asUserId, (tx) =>
      tx.page.findMany({ where: { id: { in: goneEntries.map(pageOf) }, deletedAt: null }, select: { id: true } }))).map((p) => p.id));
    for (const kind of ['page', 'database', 'row'] as const) {
      const jotburyIds = goneEntries.filter((e) => e.kind === kind && alive.has(pageOf(e))).map(pageOf);
      if (jotburyIds.length > 0) gone.push({ kind, jotburyIds });
      jotburyIds.forEach(() => warn('gone_from_notion'));
    }
    for (const e of goneEntries) {
      if (e.kind === 'row' && alive.has(e.jotburyId) && !dbBundles.get(e.databaseId!)?.rowIds.includes(e.notionId!)) goneRows.set(e.jotburyId, e.databaseId!);
    }
  }
  for (const dbReport of report.databases) await countRows(dbReport);
  report.refresh = {
    pages: refreshPages,
    databases: Object.fromEntries(refreshDbs),
    conflictJotburyIds,
    unknownBaselineJotburyIds,
    heldBackRows,
    columnsLeft: [...columnsLeft.values()],
    cells: [...cells.values()],
    outOfSight,
    missingTables: [...missingTables],
    withGuest,
    notGiven,
    gone,
  };

  if (!dryRun) {
    await stillLocked();
    // Of everything that is not held back: the state the importer has left it in, or has found it in. One that somebody has
    // written on since is not read again: that is newer than what was copied. Held-back objects keep their old baseline, so
    // they stay "Jotbury newer" until the owner decides otherwise.
    const importedAt = new Date().toISOString();
    for (const notionId of [...pageBundles.keys(), ...rowBundles.keys(), ...dbBundles.keys()]) {
      const state = !invalidIds.has(notionId) && !keptNotionIds.has(notionId) && jotburyStates.get(idMap.entries[notionId]?.jotburyId);
      if (!state) continue;
      const { unfinished: _, before: __, ...entry } = idMap.entries[notionId];
      idMap.entries[notionId] = {
        ...entry,
        jotburyStamp: new Date(state.stamp).toISOString(),
        ...(state.words ? { jotburyWords: wordsOf(state) } : {}),
        ...(state.hash ? { jotburySchemaHash: state.hash } : {}),
        importedAt,
      };
    }
    writeJsonAtomic(idMapPath, idMap, 0o600);
    writeJsonAtomic(path.join(bundleDir, 'report.json'), report, 0o600);
  }

  return report;
}

/** What is said of the cells of a column. */
const CELLS: Record<RefreshReport['cells'][number]['what'], string> = {
  cell_not_taken: 'cells that Jotbury does not take whole',
  option_not_in_table: 'options that the table does not have in Notion, made in Jotbury',
  file_on_page: 'files of cells that are on the page of the row',
  column_not_in_table: 'columns that rows have and their table does not list, not copied',
};

/** Counts-only refresh lines: pages, then one line per Notion database id. */
export function formatRefreshSummary(report: MigrationReport): string[] {
  const line = (label: string, c: RefreshCounts) =>
    `${label}: copied=${c.copied} unchanged=${c.unchanged} jotbury_newer=${c.jotbury_newer} conflict=${c.conflict} unknown_baseline=${c.unknown_baseline}`;
  const r = report.refresh ?? { pages: emptyRefreshCounts(), databases: {}, conflictJotburyIds: [], unknownBaselineJotburyIds: [], heldBackRows: [], columnsLeft: [], cells: [], outOfSight: [], missingTables: [], withGuest: [], notGiven: [], gone: [] };
  return [
    line('pages', r.pages),
    ...Object.entries(r.databases).map(([id, c]) => line(`database ${id}`, c)),
    ...(r.conflictJotburyIds.length > 0 ? [`conflicts (jotbury ids): ${r.conflictJotburyIds.join(' ')}`] : []),
    ...(r.unknownBaselineJotburyIds.length > 0 ? [`unknown_baseline (jotbury ids): ${r.unknownBaselineJotburyIds.join(' ')}`] : []),
    ...r.heldBackRows.map(
      (h) => `rows held back (database ${h.databaseId}): made_in_jotbury=${h.madeInJotbury} held_back=${h.notionIds.length} (notion ids): ${h.notionIds.join(' ')}`,
    ),
    ...r.columnsLeft.map((c) => `column left alone (database ${c.databaseId}): ${c.inNotion} in Notion, ${c.inJotbury} in Jotbury (jotbury id): ${c.jotburyId}`),
    ...r.cells.map((c) => {
      const column = `column ${c.columnId} of database ${c.databaseId}${!c.jotburyId || c.jotburyId.startsWith('dry-') ? '' : ` (jotbury id ${c.jotburyId})`}`;
      const rows = `rows=${c.notionIds.length} (notion ids): ${c.notionIds.join(' ')}`;
      return `${CELLS[c.what]}, ${column}: ${rows}`;
    }),
    ...r.outOfSight.map((o) => {
      const rows = o.newRows === undefined ? '' : `new_rows=${o.newRows} changed_rows=${o.changedRows} `;
      return o.jotburyId
        ? `cannot open ${o.kind} ${o.notionId} (jotbury id ${o.jotburyId}): ${rows}not copied`
        : `${o.kind} ${o.notionId} is not made: the page it belongs under cannot be opened`;
    }),
    ...(r.outOfSight.length > 0
      ? ['What cannot be opened was moved in Jotbury to where the person this runs as does not see it. That person has to be a member of the teamspace it is in; then run this again.']
      : []),
    ...r.gone.map((g) => `not in Notion any more (or not shared any more), still in Jotbury, ${g.kind}s=${g.jotburyIds.length} (jotbury ids): ${g.jotburyIds.join(' ')}`),
    ...(r.withGuest.length > 0
      ? [`pages with a guest that keep the text they have (jotbury ids): ${r.withGuest.join(' ')}. The new text in Notion has a mention or a link to a page, and a page with a guest holds neither. Take the guest off and run this again, or leave the text as it is`]
      : []),
    ...formatFailures(r.notGiven).map((l) => l.replace(/^failed/, 'not given by Notion when it was exported:')),
    ...(r.missingTables.length > 0
      ? [`tables on pages that are not in the export (notion ids): ${r.missingTables.join(' ')}. Not shared with the connection, or a linked view of a table that is there: name it in linked-views.json`]
      : []),
    ...formatFailures(report.failures),
  ];
}

export function formatCountsSummary(report: MigrationReport): string {
  const dbParts = report.databases
    .map((d) => {
      const why = Object.entries({ made_in_jotbury: d.madeInJotbury, held_back: d.heldBack, deleted_in_jotbury: d.deletedInJotbury, not_given: d.notGiven, gone_from_notion: d.goneFromNotion, out_of_sight: d.outOfSight }).filter(([, n]) => n);
      return `${d.notionId}:notion=${d.notionRows},jotbury=${d.jotburyRows},${why.map(([k, n]) => `${k}=${n},`).join('')}match=${d.match}`;
    })
    .join('; ');
  const warnCount = Object.values(report.warningsByKind).reduce((a, b) => a + b, 0);
  return [
    `mode=${report.dryRun ? 'dry-run' : 'apply'}`,
    `databases=${report.databases.length}/${report.databasesListed}`,
    `pages=${report.pages.jotburyCount}/${report.pages.notionCount} (created=${report.pages.created},updated=${report.pages.updated},skipped=${report.pages.skipped})`,
    `rows=${report.rows.jotburyCount}/${report.rows.notionCount} (created=${report.rows.created},updated=${report.rows.updated},skipped=${report.rows.skipped})`,
    `files=${report.files.uploaded}/${report.files.total} (failed=${report.files.failed})`,
    `warnings=${warnCount}${byKind(report.warningsByKind)}`,
    `failures=${report.failures.length}`,
    ...(dbParts ? [`db_counts=[${dbParts}]`] : []),
  ].join(' ');
}

/** Whether something of Notion is missing in Jotbury afterwards, though nothing went wrong while it was written. */
export const isIncomplete = (report: MigrationReport): boolean => Object.keys(report.warningsByKind).some(isLoss);

export function hasImportFailures(report: MigrationReport): boolean {
  if (report.failures.length > 0) return true;
  if (report.pages.notionCount !== report.pages.jotburyCount || report.databases.length !== report.databasesListed) return true;
  // Fewer rows of Notion in the table than there should be, and nobody has said why.
  return report.databases.some((d) => !d.outOfSight && d.jotburyRows - (d.madeInJotbury ?? 0) + (d.heldBack ?? 0) + (d.deletedInJotbury ?? 0) + (d.notGiven ?? 0) - (d.goneFromNotion ?? 0) < d.notionRows);
}
