// Stage `export`: Notion REST -> local bundle directory (no Jotbury DB access).
// Creates <out> with mode 0700 and all files with mode 0600.
// Resumable by last_edited_time, downloads expiring Notion files, paginates >25 property items.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ensurePrivateDir,
  isValidExportedFileName,
  isValidNotionId,
  readJsonIfExists,
  readLinkedViews,
  safeBundleFilePath,
  safeNotionJsonPath,
  writeFileAtomic,
  writeJsonAtomic,
} from './io.ts';
import { listContents } from './bundle-check.ts';
import { NotionApiError, NotionClient, tooBig } from './notion-client.ts';
import { reasonOf } from './reason.ts';
import type {
  DownloadedFileRecord,
  ExportManifest,
  ExportedDatabaseBundle,
  ExportedPageBundle,
  NotionBlock,
  NotionDatabase,
  NotionFileRef,
  NotionPage,
  NotionPagePropertyValue,
} from './types.ts';

export interface ExportOptions {
  outDir: string;
  token: string;
  apiUrl?: string;
  only?: string[];
  limitRows?: number;
  /** Override client options (e.g. minIntervalMs/retryBaseDelayMs for tests). */
  minIntervalMs?: number;
  retryBaseDelayMs?: number;
  maxFileBytes?: number;
  /** Over one of these the export ends with `TOO_BIG`: all files together, and pages and rows together. */
  maxTotalBytes?: number;
  maxItems?: number;
  /** After each page or row: how many have been read. */
  onProgress?: (done: number) => void;
}

export interface ExportResult {
  databasesExported: number;
  databasesSkipped: number;
  pagesExported: number;
  pagesSkipped: number;
  rowsExported: number;
  rowsSkipped: number;
  filesDownloaded: number;
  filesSkipped: number;
  /** `reason`: see FailureRecord. */
  failedIds: Array<{ id: string; code: string; reason?: string }>;
}

const isTooBig = (err: unknown): boolean => err instanceof NotionApiError && err.code === 'TOO_BIG';

/** Notes down a failure. One that is about the whole export goes on and ends it. */
const failed = (id: string, err: unknown, content?: unknown): ExportResult['failedIds'][number] => {
  if (isTooBig(err)) throw err;
  return { id, code: err instanceof NotionApiError ? err.code : 'EXPORT_ERROR', reason: reasonOf(err, content) };
};

const PAGINATABLE_PROP_TYPES = new Set(['title', 'rich_text', 'relation', 'people']);

export function fileUrlKey(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    return `${u.origin}${u.pathname}`;
  } catch {
    return rawUrl;
  }
}

function safeFileExt(urlOrName: string, contentType: string | null): string {
  const fromName = path.extname(urlOrName.split('?')[0]!).toLowerCase();
  if (/^\.[a-z0-9]{1,10}$/.test(fromName)) return fromName;
  if (contentType) {
    const mime = contentType.split(';')[0]?.trim().toLowerCase();
    const map: Record<string, string> = {
      'image/png': '.png',
      'image/jpeg': '.jpg',
      'image/gif': '.gif',
      'image/webp': '.webp',
      'application/pdf': '.pdf',
      'video/mp4': '.mp4',
      'video/webm': '.webm',
      'audio/mpeg': '.mp3',
      'audio/ogg': '.ogg',
      'audio/wav': '.wav',
      'text/plain': '.txt',
      'text/csv': '.csv',
      'application/zip': '.zip',
    };
    if (mime && map[mime]) return map[mime];
  }
  return '.bin';
}

function originalNameFromUrl(rawUrl: string, explicitName?: string): string {
  if (explicitName && explicitName.trim().length > 0) return explicitName.trim();
  try {
    const u = new URL(rawUrl);
    const base = path.basename(u.pathname);
    return base && base !== '/' ? decodeURIComponent(base) : 'file';
  } catch {
    return 'file';
  }
}

function unwrapPropertyItem(propType: string, item: unknown): unknown {
  if (item && typeof item === 'object' && !Array.isArray(item)) {
    const rec = item as Record<string, unknown>;
    if (rec.object === 'property_item' && propType in rec) {
      return rec[propType];
    }
  }
  return item;
}

async function hydrateTruncatedProperties(client: NotionClient, page: NotionPage): Promise<void> {
  for (const propVal of Object.values(page.properties)) {
    if (!propVal || !propVal.has_more || !PAGINATABLE_PROP_TYPES.has(propVal.type)) continue;
    const rawItems = await client.getPagePropertyItems(page.id, propVal.id);
    const unwrapped = rawItems.map((it) => unwrapPropertyItem(propVal.type, it));
    (propVal as NotionPagePropertyValue)[propVal.type] = unwrapped;
    propVal.has_more = false;
  }
}

async function downloadNotionFile(
  client: NotionClient,
  manifest: ExportManifest,
  filesDir: string,
  url: string,
  explicitName: string | undefined,
  result: ExportResult,
): Promise<void> {
  const key = fileUrlKey(url);
  const existing = manifest.files[key];
  if (existing && isValidExportedFileName(existing.localName)) {
    const existingPath = safeBundleFilePath(filesDir, existing.localName);
    if (fs.existsSync(existingPath)) {
      result.filesSkipped++;
      return;
    }
  }
  let downloaded: Awaited<ReturnType<NotionClient['downloadFile']>>;
  try {
    downloaded = await client.downloadFile(url);
  } catch (err) {
    // An oversized attachment must not drop the whole page that holds it.
    if (!(err instanceof NotionApiError) || err.code !== 'FILE_TOO_LARGE') throw err;
    result.failedIds.push(failed('[file]', err));
    return;
  }
  const { bytes, contentType } = downloaded;
  const origName = originalNameFromUrl(url, explicitName);
  const ext = safeFileExt(origName, contentType);
  const localName = `${crypto.randomUUID()}${ext}`;
  writeFileAtomic(safeBundleFilePath(filesDir, localName), bytes, 0o600);
  const record: DownloadedFileRecord = {
    localName,
    originalName: origName,
    mime: contentType ? contentType.split(';')[0]!.trim() : null,
    sizeBytes: bytes.length,
  };
  manifest.files[key] = record;
  result.filesDownloaded++;
}

async function collectAndDownloadBlockFiles(
  client: NotionClient,
  manifest: ExportManifest,
  filesDir: string,
  blocks: NotionBlock[],
  result: ExportResult,
): Promise<void> {
  for (const blk of blocks) {
    const payload = blk[blk.type] as Record<string, unknown> | undefined;
    if (payload && typeof payload === 'object') {
      if (payload.type === 'file') {
        const fileObj = payload.file as { url?: string } | undefined;
        if (fileObj?.url) {
          await downloadNotionFile(
            client,
            manifest,
            filesDir,
            fileObj.url,
            typeof payload.name === 'string' ? payload.name : undefined,
            result,
          );
        }
      }
    }
    if (Array.isArray(blk.children) && blk.children.length > 0) {
      await collectAndDownloadBlockFiles(client, manifest, filesDir, blk.children, result);
    }
  }
}

/** The wide pictures that Notion offers for the top of a page. They are on its own site; any other address is somebody else's. */
const NOTION_GALLERY = /^https:\/\/(?:www\.notion\.so|app\.notion\.com)\/images\/page-cover\//;

async function collectAndDownloadPageFiles(
  client: NotionClient,
  manifest: ExportManifest,
  filesDir: string,
  page: NotionPage,
  result: ExportResult,
): Promise<void> {
  if (page.icon?.type === 'file' && page.icon.file?.url) {
    await downloadNotionFile(client, manifest, filesDir, page.icon.file.url, 'icon', result);
  }
  if (page.cover?.type === 'file' && page.cover.file?.url) {
    await downloadNotionFile(client, manifest, filesDir, page.cover.file.url, 'cover', result);
  } else if (NOTION_GALLERY.test(page.cover?.external?.url ?? '')) {
    // One that cannot be had is not worth the page: the import counts it (`cover_dropped`).
    await downloadNotionFile(client, manifest, filesDir, page.cover!.external!.url, 'cover', result).catch(() => undefined);
  }
  for (const propVal of Object.values(page.properties)) {
    if (propVal?.type === 'files' && Array.isArray(propVal.files)) {
      for (const f of propVal.files as NotionFileRef[]) {
        if (f.type === 'file' && f.file?.url) {
          await downloadNotionFile(client, manifest, filesDir, f.file.url, f.name, result);
        }
      }
    }
  }
}

async function resolveSyncedBlocks(
  client: NotionClient,
  manifest: ExportManifest,
  filesDir: string,
  blocks: NotionBlock[],
  syncedDir: string,
  seenSynced: Set<string>,
  result: ExportResult,
): Promise<void> {
  for (const blk of blocks) {
    if (blk.type === 'synced_block') {
      const sb = blk.synced_block as { synced_from?: { block_id?: string } | null } | undefined;
      const sourceId = sb?.synced_from?.block_id;
      if (sourceId && !seenSynced.has(sourceId)) {
        seenSynced.add(sourceId);
        if (!isValidNotionId(sourceId)) {
          result.failedIds.push({ id: '[invalid]', code: 'INVALID_ID' });
          continue;
        }
        // Read anew by every export: a change in it does not change the time of the pages that show it.
        const targetPath = safeNotionJsonPath(syncedDir, sourceId);
        try {
          const children = await client.getBlockChildrenRecursive(sourceId);
          await collectAndDownloadBlockFiles(client, manifest, filesDir, children, result);
          await resolveSyncedBlocks(client, manifest, filesDir, children, syncedDir, seenSynced, result);
          writeJsonAtomic(targetPath, children, 0o600);
          client.countBytes(fs.statSync(targetPath).size);
        } catch (err) {
          result.failedIds.push(failed(sourceId, err)); // the pages that show it go on, with what was read last time
        }
      }
    }
    if (Array.isArray(blk.children) && blk.children.length > 0) {
      await resolveSyncedBlocks(client, manifest, filesDir, blk.children, syncedDir, seenSynced, result);
    }
  }
}

const columnsIn = (page: NotionPage): string =>
  JSON.stringify(
    Object.entries(page.properties)
      .map(([name, value]) => {
        const chosen = value?.type === 'select' || value?.type === 'status' || value?.type === 'multi_select' ? value[value.type] : null;
        return [name, value?.type, ...[chosen ?? []].flat().map((option) => [option.id, option.name])];
      })
      .sort(),
  );

export async function exportNotionBundle(opts: ExportOptions): Promise<ExportResult> {
  const outDir = path.resolve(opts.outDir);
  const filesDir = path.join(outDir, 'files');
  const dbsDir = path.join(outDir, 'databases');
  const pagesDir = path.join(outDir, 'pages');
  const rowsDir = path.join(outDir, 'rows');
  const syncedDir = path.join(outDir, 'synced');

  ensurePrivateDir(outDir);
  ensurePrivateDir(filesDir);
  ensurePrivateDir(dbsDir);
  ensurePrivateDir(pagesDir);
  ensurePrivateDir(rowsDir);
  ensurePrivateDir(syncedDir);

  const manifestPath = path.join(outDir, 'manifest.json');
  const manifest: ExportManifest = readJsonIfExists<ExportManifest>(manifestPath) ?? {
    version: 1,
    exportedAt: new Date().toISOString(),
    databaseIds: [],
    pageIds: [],
    rowIds: [],
    lastEdited: {},
    files: {},
  };

  const client = new NotionClient({
    token: opts.token,
    baseUrl: opts.apiUrl,
    minIntervalMs: opts.minIntervalMs,
    retryBaseDelayMs: opts.retryBaseDelayMs,
    maxFileBytes: opts.maxFileBytes,
    maxTotalBytes: opts.maxTotalBytes,
  });

  const result: ExportResult = {
    databasesExported: 0,
    databasesSkipped: 0,
    pagesExported: 0,
    pagesSkipped: 0,
    rowsExported: 0,
    rowsSkipped: 0,
    filesDownloaded: 0,
    filesSkipped: 0,
    failedIds: [],
  };

  const databases: NotionDatabase[] = [];
  const standalonePages: NotionPage[] = [];

  if (opts.only && opts.only.length > 0) {
    for (const targetId of opts.only) {
      if (!isValidNotionId(targetId)) {
        result.failedIds.push({ id: '[invalid]', code: 'INVALID_ID' });
        continue;
      }
      try {
        const db = await client.getDatabase(targetId);
        databases.push(db);
      } catch (err) {
        if (err instanceof NotionApiError && (err.status === 404 || err.status === 400)) {
          try {
            const page = await client.getPage(targetId);
            standalonePages.push(page);
          } catch (pageErr) {
            result.failedIds.push(failed(targetId, pageErr));
          }
        } else {
          result.failedIds.push(failed(targetId, err));
        }
      }
    }
  } else {
    const all = await client.searchAll();
    for (const item of all) {
      if (item.object === 'database') {
        databases.push(item);
      } else if (item.object === 'page') {
        // Database rows are exported via queryDatabase below so limitRows & schema stay together.
        if (item.parent.type !== 'database_id') {
          standalonePages.push(item);
        }
      }
    }
  }

  // Notion has answered, and from here on the folder changes. When this run is stopped the import takes nothing from it.
  if (fs.existsSync(manifestPath)) {
    const { contents: _, ...before } = manifest;
    writeJsonAtomic(manifestPath, { ...before, unfinished: true }, 0o600);
  }

  /** Notion knows nothing of these, so it is not asked. The import shows the table they belong to. */
  const linkedViews = new Set(readLinkedViews(outDir).map((v) => v.view));
  const seenSynced = new Set<string>();
  const seenSyncedInScan = new Set<string>();
  const seenInvalidChildIds = new Set<string>();
  const visitedDbIds = new Set<string>();
  const visitedPageIds = new Set<string>();
  const dbIdSet = new Set(manifest.databaseIds);
  const pageIdSet = new Set(manifest.pageIds);
  const rowIdSet = new Set(manifest.rowIds);

  type PendingChild = { id: string; kind: 'page' | 'database'; parentPageId: string };
  const childQueue: PendingChild[] = [];

  const scanBlocksForChildren = (blocks: NotionBlock[], parentPageId: string): void => {
    for (const blk of blocks) {
      if (blk.type === 'child_page' || blk.type === 'child_database') {
        if (!isValidNotionId(blk.id)) {
          const key = String(blk.id);
          if (!seenInvalidChildIds.has(key)) {
            seenInvalidChildIds.add(key);
            result.failedIds.push({ id: '[invalid]', code: 'INVALID_ID' });
          }
        } else {
          childQueue.push({
            id: blk.id,
            kind: blk.type === 'child_page' ? 'page' : 'database',
            parentPageId,
          });
        }
      } else if (blk.type === 'synced_block') {
        const sb = blk.synced_block as { synced_from?: { block_id?: string } | null } | undefined;
        const sourceId = sb?.synced_from?.block_id;
        if (sourceId && isValidNotionId(sourceId) && !seenSyncedInScan.has(sourceId)) {
          seenSyncedInScan.add(sourceId);
          const syncedBlocks = readJsonIfExists<NotionBlock[]>(safeNotionJsonPath(syncedDir, sourceId));
          if (syncedBlocks) {
            scanBlocksForChildren(syncedBlocks, parentPageId);
          }
        }
      }
      if (Array.isArray(blk.children) && blk.children.length > 0) {
        scanBlocksForChildren(blk.children, parentPageId);
      }
    }
  };

  // Notion tells when something was edited in whole minutes only. What is edited again in the minute it is read in would look
  // unchanged from then on, so what was edited just now gets a time that no later answer has: the next run copies it again.
  const readAt = Date.now();
  const markJustEdited = (item: { last_edited_time: string }): void => {
    if (Date.parse(item.last_edited_time) >= readAt - 120_000) item.last_edited_time += ` read ${readAt}`;
  };

  const maxItems = opts.maxItems ?? Infinity;
  let itemsRead = 0;

  const exportPageOrRow = async (
    page: NotionPage,
    targetDir: string,
    isRow: boolean,
  ): Promise<NotionBlock[] | null> => {
    if (!isValidNotionId(page.id)) {
      result.failedIds.push({ id: '[invalid]', code: 'INVALID_ID' });
      return null;
    }
    if (++itemsRead > maxItems) throw tooBig('the number of pages and rows');
    opts.onProgress?.(itemsRead);
    const outFile = safeNotionJsonPath(targetDir, page.id);
    const existingBundle = readJsonIfExists<ExportedPageBundle>(outFile);
    const unchanged = manifest.lastEdited[page.id] === page.last_edited_time && existingBundle !== null;
    // A column that got another name or type, or an option that did, does not change the time of the rows. Their cells are
    // read again all the same.
    if (unchanged && columnsIn(existingBundle.page) === columnsIn(page)) {
      await resolveSyncedBlocks(client, manifest, filesDir, existingBundle.blocks, syncedDir, seenSynced, result);
      if (isRow) result.rowsSkipped++;
      else result.pagesSkipped++;
      return existingBundle.blocks;
    }
    markJustEdited(page);
    const failuresBefore = result.failedIds.length;
    try {
      await hydrateTruncatedProperties(client, page);
      await collectAndDownloadPageFiles(client, manifest, filesDir, page, result);
      const blocks = unchanged ? existingBundle.blocks : await client.getBlockChildrenRecursive(page.id);
      await collectAndDownloadBlockFiles(client, manifest, filesDir, blocks, result);
      await resolveSyncedBlocks(client, manifest, filesDir, blocks, syncedDir, seenSynced, result);
      const bundle: ExportedPageBundle = { page, blocks };
      writeJsonAtomic(outFile, bundle, 0o600);
      client.countBytes(fs.statSync(outFile).size);
      const oversized = result.failedIds.slice(failuresBefore).filter((f) => f.code === 'FILE_TOO_LARGE');
      for (const failure of oversized) failure.id = page.id;
      // Left unmarked when a file was skipped, so a rerun reports it again.
      if (oversized.length === 0) manifest.lastEdited[page.id] = page.last_edited_time;
      if (isRow) {
        rowIdSet.add(page.id);
        result.rowsExported++;
      } else {
        pageIdSet.add(page.id);
        result.pagesExported++;
      }
      return blocks;
    } catch (err) {
      result.failedIds.push(failed(page.id, err, page));
      return null;
    }
  };

  const exportDatabase = async (db: NotionDatabase): Promise<void> => {
    if (!isValidNotionId(db.id)) {
      result.failedIds.push({ id: '[invalid]', code: 'INVALID_ID' });
      return;
    }
    const dbFile = safeNotionJsonPath(dbsDir, db.id);
    const existingDb = readJsonIfExists<ExportedDatabaseBundle>(dbFile);
    let rowIds: string[] = existingDb?.rowIds ?? [];

    const dbUnchanged = manifest.lastEdited[db.id] === db.last_edited_time && existingDb !== null;
    if (dbUnchanged) {
      result.databasesSkipped++;
    } else {
      result.databasesExported++;
      markJustEdited(db);
    }

    try {
      // One more than may still be read: that one ends the export, before a table of any size is in memory.
      const rows = await client.queryDatabase(db.id, opts.limitRows ?? (opts.maxItems === undefined ? undefined : maxItems - itemsRead + 1));
      rowIds = [];
      for (const row of rows) {
        if (isValidNotionId(row.id)) {
          rowIds.push(row.id);
          if (visitedPageIds.has(row.id)) continue;
          visitedPageIds.add(row.id);
        }
        const rowBlocks = await exportPageOrRow(row, rowsDir, true);
        if (rowBlocks) {
          scanBlocksForChildren(rowBlocks, row.id);
        }
      }
      const dbBundle: ExportedDatabaseBundle = { database: db, rowIds };
      writeJsonAtomic(dbFile, dbBundle, 0o600);
      manifest.lastEdited[db.id] = db.last_edited_time;
      dbIdSet.add(db.id);
    } catch (err) {
      result.failedIds.push(failed(db.id, err, db));
    }
  };

  for (const db of databases) {
    if (isValidNotionId(db.id)) {
      if (visitedDbIds.has(db.id)) continue;
      visitedDbIds.add(db.id);
    }
    await exportDatabase(db);
  }

  for (const page of standalonePages) {
    if (isValidNotionId(page.id)) {
      if (visitedPageIds.has(page.id)) continue;
      visitedPageIds.add(page.id);
    }
    const blocks = await exportPageOrRow(page, pagesDir, false);
    if (blocks) {
      scanBlocksForChildren(blocks, page.id);
    }
  }

  // A child that search had already listed keeps Notion's parent; a `block_id` parent (column, toggle) is one the
  // importer cannot resolve, so point it at the containing page.
  const adoptBlockParent = <T extends { parent: NotionPage['parent'] }>(
    file: string,
    pick: (bundle: never) => T,
    parentPageId: string,
  ): void => {
    const bundle = readJsonIfExists<never>(file);
    if (bundle === null) return;
    const item = pick(bundle);
    if (item.parent.type !== 'block_id') return;
    item.parent = { type: 'page_id', page_id: parentPageId };
    writeJsonAtomic(file, bundle, 0o600);
  };

  while (childQueue.length > 0) {
    const item = childQueue.shift()!;
    if (item.kind === 'page') {
      if (visitedPageIds.has(item.id)) {
        adoptBlockParent(
          safeNotionJsonPath(pagesDir, item.id),
          (b: ExportedPageBundle) => b.page,
          item.parentPageId,
        );
        continue;
      }
      visitedPageIds.add(item.id);
      try {
        const page = await client.getPage(item.id);
        page.parent = { type: 'page_id', page_id: item.parentPageId };
        const blocks = await exportPageOrRow(page, pagesDir, false);
        if (blocks) {
          scanBlocksForChildren(blocks, page.id);
        }
      } catch (err) {
        result.failedIds.push(failed(item.id, err));
      }
    } else {
      if (linkedViews.has(item.id)) continue;
      if (visitedDbIds.has(item.id)) {
        adoptBlockParent(
          safeNotionJsonPath(dbsDir, item.id),
          (b: ExportedDatabaseBundle) => b.database,
          item.parentPageId,
        );
        continue;
      }
      visitedDbIds.add(item.id);
      try {
        const db = await client.getDatabase(item.id);
        db.parent = { type: 'page_id', page_id: item.parentPageId };
        await exportDatabase(db);
      } catch (err) {
        result.failedIds.push(failed(item.id, err));
      }
    }
  }

  // What was here before and Notion did not name this time. An export of one part, or one that could not read something, says
  // nothing about the rest: then the list only gets shorter. The rows of a table that is gone are gone with it.
  const notFound = new Set(result.failedIds.filter((f) => f.code === 'object_not_found').map((f) => f.id));
  const isGone = (id: string) => notFound.has(id) || !(visitedDbIds.has(id) || visitedPageIds.has(id));
  const whole = !opts.only?.length && opts.limitRows === undefined && result.failedIds.length === notFound.size;
  const goneTables = [...dbIdSet].filter(isGone);
  const rowsOfGoneTables = new Set(goneTables.flatMap((id) => readJsonIfExists<ExportedDatabaseBundle>(safeNotionJsonPath(dbsDir, id))?.rowIds ?? []));
  manifest.gone = whole
    ? [...goneTables, ...[...pageIdSet, ...rowIdSet].filter((id) => isGone(id) && !rowsOfGoneTables.has(id))]
    : (manifest.gone ?? []).filter(isGone);

  manifest.exportedAt = new Date().toISOString();
  manifest.databaseIds = [...dbIdSet];
  manifest.pageIds = [...pageIdSet];
  manifest.rowIds = [...rowIdSet];
  // An export of one part says nothing about what the rest could not get.
  const earlier = opts.only?.length || opts.limitRows !== undefined ? (manifest.notGiven ?? []) : [];
  const now = result.failedIds.map(({ id, code }) => ({ id, code }));
  manifest.notGiven = [...earlier.filter(({ id }) => !visitedDbIds.has(id) && !visitedPageIds.has(id)), ...now];
  delete manifest.unfinished;
  listContents(outDir, manifest);
  writeJsonAtomic(manifestPath, manifest, 0o600);

  return result;
}
