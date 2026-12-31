// Atomic file and directory helpers with strict permissions (0700 dirs, 0600 files).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const NOTION_ID_RE = /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const EXPORTED_FILE_NAME_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9]{1,10}$/i;

export function isValidNotionId(id: unknown): id is string {
  return typeof id === 'string' && NOTION_ID_RE.test(id);
}

export function assertValidNotionId(id: unknown): string {
  if (!isValidNotionId(id)) {
    throw new Error('Invalid Notion ID');
  }
  return id;
}

export function safeNotionJsonPath(baseDir: string, id: unknown): string {
  const validId = assertValidNotionId(id);
  // The pattern above admits no separators or dots, so the result stays inside baseDir.
  return path.resolve(baseDir, `${validId}.json`);
}

export function isValidExportedFileName(fileName: unknown): fileName is string {
  return typeof fileName === 'string' && EXPORTED_FILE_NAME_RE.test(fileName);
}

export function safeBundleFilePath(baseDir: string, fileName: unknown): string {
  if (!isValidExportedFileName(fileName)) {
    throw new Error('Invalid bundle filename');
  }
  return path.resolve(baseDir, fileName);
}

export function ensurePrivateDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  fs.chmodSync(dirPath, 0o700);
}

export function writeFileAtomic(filePath: string, data: string | Buffer, mode = 0o600): void {
  const dir = path.dirname(filePath);
  ensurePrivateDir(dir);
  const tmpPath = path.join(dir, `.tmp-${process.pid}-${crypto.randomUUID()}`);
  try {
    fs.writeFileSync(tmpPath, data, { mode });
    fs.chmodSync(tmpPath, mode);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export function writeJsonAtomic(filePath: string, value: unknown, mode = 0o600): void {
  writeFileAtomic(filePath, JSON.stringify(value, null, 2) + '\n', mode);
}

export function readJsonIfExists<T>(filePath: string): T | null {
  if (!fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, 'utf8');
  return JSON.parse(raw) as T;
}

/**
 * A linked view: a block on a page of Notion that shows a table which lies elsewhere. Notion's API says of it only "not found",
 * so somebody has to say which table it shows. With `calendarBy` (the name of a column in Notion) that table gets such a
 * calendar in Jotbury, with `filledIn` only of the rows that have something in that column.
 */
export interface LinkedView {
  view: string;
  table: string;
  name?: string;
  calendarBy?: string;
  filledIn?: string;
}
export const LINKED_VIEWS_FILE = 'linked-views.json';
/** The command leaves out of what it prints whatever stands between quotation marks (reason.ts), so there are none here. */
export const linkedViewsInvalid = (entry: number, why: string): Error =>
  Object.assign(new Error(`${LINKED_VIEWS_FILE}, entry ${entry}: ${why}`), { code: 'linked_views_invalid' });

/** What somebody has written down beside the export about its linked views. Nothing is guessed: a wrong entry stops the run. */
export function readLinkedViews(dir: string): LinkedView[] {
  let list: unknown;
  try {
    list = readJsonIfExists<unknown>(path.join(dir, LINKED_VIEWS_FILE)) ?? [];
  } catch {
    throw linkedViewsInvalid(1, 'the file is no JSON (a comma or a quotation mark too many or too few)');
  }
  if (!Array.isArray(list)) throw linkedViewsInvalid(1, 'the file has to be a list of entries, in square brackets');
  const seen = new Set<string>();
  return list.map((item: Partial<Record<string, unknown>> | null, i) => {
    const { view, table, ...more } = item ?? {};
    if (!isValidNotionId(view) || !isValidNotionId(table)) throw linkedViewsInvalid(i + 1, 'view and table have to be ids of Notion');
    if (Object.entries(more).some(([key, v]) => !['name', 'calendarBy', 'filledIn'].includes(key) || typeof v !== 'string' || !v.trim())) {
      throw linkedViewsInvalid(i + 1, 'beside view and table there are only name, calendarBy and filledIn, each with a text');
    }
    if (more.filledIn && !more.calendarBy) throw linkedViewsInvalid(i + 1, 'filledIn needs calendarBy');
    const [viewId, tableId] = [view, table].map((id) => id.replaceAll('-', '').toLowerCase().replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-'));
    if (seen.has(viewId)) throw linkedViewsInvalid(i + 1, 'this view is there twice');
    seen.add(viewId);
    return { ...more, view: viewId, table: tableId };
  });
}

/**
 * The warnings that mean something is missing in Jotbury: words, a file, a value or a link. An import with one of them is not
 * complete, and says so. The other kinds are about how something looks or works in Jotbury, or keep it in another form.
 */
const LOSSES: ReadonlySet<string> = new Set([
  'cell_link_dropped',
  'cell_not_taken',
  'column_not_in_table',
  'column_type_differs',
  'child_database_missing',
  'child_page_missing',
  'cover_file_dropped',
  'database_out_of_sight',
  'date_time_stripped',
  'file_missing',
  'invalid_bookmark_url',
  'invalid_date_dropped',
  'link_dropped',
  'not_given_by_notion',
  'option_not_in_table',
  'page_out_of_sight',
  'page_with_guest',
  'person_without_account',
  'relation_row_missing',
  'relation_target_invalid',
  'relation_target_missing',
  'row_file_missing',
  'row_held_back',
  'row_made_in_jotbury_meanwhile', // not missing: there twice, perhaps
  'row_file_upload_failed',
  'title_cut',
  'unresolved_link_to_page',
  'unsupported_block',
  'unsupported_embed',
  'unsupported_property',
]);
export const isLoss = (kind: string): boolean => LOSSES.has(kind);

/** " (kind=2, other=1)" for a line of counts, or nothing: which kinds there are, never an id or a title. */
export function byKind(counts: Record<string, number>): string {
  const kinds = Object.entries(counts).sort(([a], [b]) => a.localeCompare(b));
  return kinds.length > 0 ? ` (${kinds.map(([kind, n]) => `${kind}=${n}`).join(', ')})` : '';
}
