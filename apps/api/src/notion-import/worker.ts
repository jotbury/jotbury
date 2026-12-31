// Child process for "From Notion" imports: runs one task, reports over IPC, disconnects DB pools, exits.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  NotionImportFailure,
  NotionImportFindings,
  NotionImportItem,
  NotionImportLink,
  NotionImportMissed,
  NotionImportNote,
  NotionImportStatus,
} from '@jotbury/shared';
import { closeDatabasePools } from '../db.ts';
import { cutText } from '../storable-text.ts';
import { exportNotionBundle } from '../migrate/export.ts';
import { importNotionBundle } from '../migrate/import.ts';
import { isValidNotionId, readJsonIfExists, safeNotionJsonPath, writeJsonAtomic } from '../migrate/io.ts';
import { NotionApiError, NotionClient } from '../migrate/notion-client.ts';
import type {
  ExportedDatabaseBundle,
  ExportedPageBundle,
  IdMapFile,
  MigrationReport,
  NotionDatabase,
  NotionIcon,
  NotionPage,
  NotionRichText,
} from '../migrate/types.ts';

export type WorkerTask =
  | { do: 'list'; key: string }
  | { do: 'read'; key: string; ids: string[]; dir: string; workspaceId: string; userId: string; copyId: string }
  | { do: 'import'; ids: string[]; dir: string; workspaceId: string; userId: string; copyId: string };

export type WorkerAnswer = { progress: number; total?: number } | { status: NotionImportStatus };

const MAX_LIST_ITEMS = 10_000;
const MAX_READ_ITEMS = 20_000;
const MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_TITLE_LEN = 200;
const MAX_MISSED = 100;
const PROGRESS_INTERVAL_MS = 250;

class StopRequestedError extends Error {
  constructor() {
    super('stopped');
    this.name = 'StopRequestedError';
  }
}

function notionApiUrl(): string | undefined {
  return process.env.NODE_ENV === 'test' && process.env.NOTION_API_URL ? process.env.NOTION_API_URL : undefined;
}

function richTextPlain(items: NotionRichText[] | undefined): string {
  return (items ?? []).map((r) => r.plain_text ?? '').join('');
}

function itemTitle(raw: string): string {
  const trimmed = raw.trim();
  return cutText(trimmed.length > 0 ? trimmed : 'Untitled', MAX_TITLE_LEN);
}

function pageTitle(page: NotionPage): string {
  for (const prop of Object.values(page.properties)) {
    if (prop?.type === 'title' && Array.isArray(prop.title)) {
      return itemTitle(richTextPlain(prop.title));
    }
  }
  return 'Untitled';
}

function databaseTitle(db: NotionDatabase): string {
  return itemTitle(richTextPlain(db.title));
}

function emojiIcon(icon: NotionIcon | null | undefined): string | null {
  return icon?.type === 'emoji' && typeof icon.emoji === 'string' && icon.emoji.length > 0 ? icon.emoji : null;
}

export function mapFailureCode(err: unknown): NotionImportFailure {
  if (err instanceof StopRequestedError) return 'stopped';
  if (err instanceof NotionApiError) {
    if (err.status === 401 || err.code === 'unauthorized') return 'bad_key';
    if (err.code === 'TOO_BIG') return 'too_big';
    if (err.code === 'NETWORK_ERROR' || err.code === 'RATE_LIMITED' || err.code === 'SERVER_ERROR') {
      return 'notion_unreachable';
    }
    return 'failed';
  }
  if (err && typeof err === 'object') {
    const code = (err as { code?: unknown }).code;
    if (code === 'import_already_running') return 'import_already_running';
    if (code === 'TOO_BIG') return 'too_big';
    if (code === 'unauthorized' || code === 'HTTP_401') return 'bad_key';
    if (code === 'NETWORK_ERROR' || code === 'RATE_LIMITED' || code === 'SERVER_ERROR') {
      return 'notion_unreachable';
    }
  }
  return 'failed';
}

function mapExportCodeToFailure(code: string): NotionImportFailure | null {
  if (code === 'unauthorized' || code === 'HTTP_401') return 'bad_key';
  if (code === 'NETWORK_ERROR' || code === 'RATE_LIMITED' || code === 'SERVER_ERROR') return 'notion_unreachable';
  return null;
}

function checkStop(signal?: AbortSignal): void {
  if (signal?.aborted) throw new StopRequestedError();
}

function createProgressSender(answer: (msg: WorkerAnswer) => void): (done: number, total?: number) => void {
  let lastSentAt = 0;
  return (done: number, total?: number) => {
    const now = Date.now();
    if (now - lastSentAt < PROGRESS_INTERVAL_MS) return;
    lastSentAt = now;
    answer(total !== undefined ? { progress: done, total } : { progress: done });
  };
}

interface BundleObjectInfo {
  kind: 'page' | 'table' | 'row';
  title: string;
  icon: string | null;
}

function lookupBundleObject(dir: string, id: string): BundleObjectInfo | null {
  if (!isValidNotionId(id)) return null;
  const pageBundle = readJsonIfExists<ExportedPageBundle>(safeNotionJsonPath(path.join(dir, 'pages'), id));
  if (pageBundle?.page) {
    return { kind: 'page', title: pageTitle(pageBundle.page), icon: emojiIcon(pageBundle.page.icon) };
  }
  const dbBundle = readJsonIfExists<ExportedDatabaseBundle>(safeNotionJsonPath(path.join(dir, 'databases'), id));
  if (dbBundle?.database) {
    return { kind: 'table', title: databaseTitle(dbBundle.database), icon: emojiIcon(dbBundle.database.icon) };
  }
  const rowBundle = readJsonIfExists<ExportedPageBundle>(safeNotionJsonPath(path.join(dir, 'rows'), id));
  if (rowBundle?.page) {
    return { kind: 'row', title: pageTitle(rowBundle.page), icon: emojiIcon(rowBundle.page.icon) };
  }
  return null;
}

function notesFromReport(warningsByKind: Record<string, number>): NotionImportNote[] {
  return Object.entries(warningsByKind)
    .filter(([, count]) => count > 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([kind, count]) => ({ kind, count }));
}

interface ExportFailureEntry {
  id: string;
  code: string;
  reason?: string;
}

function buildMissed(
  dir: string,
  exportFailures: ExportFailureEntry[],
  report: MigrationReport,
): { missed: NotionImportMissed[]; missedMore: number } {
  const all: NotionImportMissed[] = [];
  for (const f of exportFailures) {
    const info = lookupBundleObject(dir, f.id);
    all.push({
      kind: info ? info.kind : 'item',
      title: info ? info.title : null,
      code: f.code,
    });
  }
  for (const f of report.failures) {
    const info = lookupBundleObject(dir, f.id);
    all.push({
      kind: f.kind,
      title: info ? info.title : null,
      code: f.code,
    });
  }
  return {
    missed: all.slice(0, MAX_MISSED),
    missedMore: Math.max(0, all.length - MAX_MISSED),
  };
}

function findingsFromReport(
  dir: string,
  exportFailures: ExportFailureEntry[],
  report: MigrationReport,
  mode: 'preview' | 'done',
): NotionImportFindings {
  const { missed, missedMore } = buildMissed(dir, exportFailures, report);
  return {
    counts:
      mode === 'preview'
        ? {
            pages: report.pages.jotburyCount,
            tables: report.databases.length,
            rows: report.rows.jotburyCount,
            files: report.files.total,
          }
        : {
            pages: report.pages.created,
            tables: report.databases.length,
            rows: report.rows.created,
            files: report.files.uploaded,
          },
    notes: notesFromReport(report.warningsByKind),
    missed,
    missedMore,
  };
}

function readMissedJson(dir: string): ExportFailureEntry[] {
  const data = readJsonIfExists<unknown>(path.join(dir, 'missed.json'));
  if (!Array.isArray(data)) return [];
  return data.filter(
    (entry): entry is ExportFailureEntry =>
      Boolean(entry) &&
      typeof entry === 'object' &&
      typeof (entry as { id?: unknown }).id === 'string' &&
      typeof (entry as { code?: unknown }).code === 'string',
  );
}

function buildLinks(dir: string, chosenIds: string[]): NotionImportLink[] {
  const idMap = readJsonIfExists<IdMapFile>(path.join(dir, 'idmap.json'));
  if (!idMap?.entries) return [];
  const links: NotionImportLink[] = [];
  for (const id of chosenIds) {
    const entry = idMap.entries[id];
    if (!entry) continue;
    const info = lookupBundleObject(dir, id);
    links.push({
      pageId: entry.hostingPageId ?? entry.jotburyId,
      title: info?.title ?? 'Untitled',
      icon: info?.icon ?? null,
      kind: entry.kind === 'database' ? 'table' : 'page',
    });
  }
  return links;
}

export async function runTask(
  task: WorkerTask,
  answer: (msg: WorkerAnswer) => void,
  signal?: AbortSignal,
): Promise<NotionImportStatus> {
  const apiUrl = notionApiUrl();
  const testClientOpts = apiUrl ? { minIntervalMs: 0, retryBaseDelayMs: 0 } : {};
  const sendProgress = createProgressSender(answer);

  if (task.do === 'list') {
    try {
      checkStop(signal);
      const client = new NotionClient({ token: task.key, baseUrl: apiUrl, ...testClientOpts });
      const raw = await client.searchAll(undefined, MAX_LIST_ITEMS);
      checkStop(signal);

      const kept = raw.filter((item) => {
        if (item.archived || item.in_trash) return false;
        if (item.object === 'page' && item.parent.type === 'database_id') return false;
        return true;
      });

      const keptIds = new Set(kept.map((item) => item.id));
      const items: NotionImportItem[] = kept.map((item) => {
        const parentId =
          item.parent.type === 'page_id' && item.parent.page_id && keptIds.has(item.parent.page_id)
            ? item.parent.page_id
            : null;
        if (item.object === 'database') {
          return {
            id: item.id,
            kind: 'table',
            title: databaseTitle(item),
            icon: emojiIcon(item.icon),
            parentId,
          };
        }
        return {
          id: item.id,
          kind: 'page',
          title: pageTitle(item),
          icon: emojiIcon(item.icon),
          parentId,
        };
      });

      if (items.length === 0) {
        return { job: '', step: 'failed', during: 'listing', code: 'nothing_shared' };
      }
      return { job: '', step: 'choose', items };
    } catch (err) {
      return { job: '', step: 'failed', during: 'listing', code: mapFailureCode(err) };
    }
  }

  if (task.do === 'read') {
    try {
      checkStop(signal);
      const exported = await exportNotionBundle({
        outDir: task.dir,
        token: task.key,
        apiUrl,
        only: task.ids,
        maxTotalBytes: MAX_TOTAL_BYTES,
        maxItems: MAX_READ_ITEMS,
        onProgress: (done) => {
          checkStop(signal);
          sendProgress(done);
        },
        ...testClientOpts,
      });
      checkStop(signal);

      writeJsonAtomic(path.join(task.dir, 'missed.json'), exported.failedIds, 0o600);

      // What is there, not what was tried: a table counts as exported before its rows are read.
      if (['pages', 'databases'].every((kind) => fs.readdirSync(path.join(task.dir, kind)).length === 0)) {
        let code: NotionImportFailure = 'nothing_read';
        for (const f of exported.failedIds) {
          const mapped = mapExportCodeToFailure(f.code);
          if (mapped === 'bad_key') {
            code = 'bad_key';
            break;
          }
          if (mapped === 'notion_unreachable') code = 'notion_unreachable';
        }
        return { job: '', step: 'failed', during: 'reading', code };
      }

      const report = await importNotionBundle({
        bundleDir: task.dir,
        workspaceId: task.workspaceId,
        asUserId: task.userId,
        copyId: task.copyId,
        dryRun: true,
        onProgress: () => {
          checkStop(signal);
        },
      });
      checkStop(signal);

      const findings = findingsFromReport(task.dir, exported.failedIds, report, 'preview');
      return { job: '', step: 'preview', ...findings };
    } catch (err) {
      return { job: '', step: 'failed', during: 'reading', code: mapFailureCode(err) };
    }
  }

  try {
    checkStop(signal);
    const exportFailures = readMissedJson(task.dir);
    const report = await importNotionBundle({
      bundleDir: task.dir,
      workspaceId: task.workspaceId,
      asUserId: task.userId,
      copyId: task.copyId,
      beforeWrite: () => checkStop(signal),
      onProgress: (done, total) => {
        checkStop(signal);
        sendProgress(done, total);
      },
    });
    checkStop(signal);

    const findings = findingsFromReport(task.dir, exportFailures, report, 'done');
    const links = buildLinks(task.dir, task.ids);
    return { job: '', step: 'done', links, ...findings };
  } catch (err) {
    return { job: '', step: 'failed', during: 'importing', code: mapFailureCode(err) };
  }
}

if (process.send && process.argv[1] === fileURLToPath(import.meta.url)) {
  const send = (msg: WorkerAnswer): void => {
    process.send?.(msg);
  };
  const stopController = new AbortController();
  /** The server says 'stop' also when it has the last answer. Before that this process stays: its end could overtake the answer. */
  let release = (): void => {};
  const released = new Promise<void>((ok) => (release = ok));
  let started = false;

  process.on('disconnect', () => {
    stopController.abort();
    process.exit(1);
  });

  process.on('message', (msg: unknown) => {
    if (msg === 'stop') {
      stopController.abort();
      release();
      return;
    }
    if (started) return;
    started = true;
    const task = msg as WorkerTask;
    void (async () => {
      try {
        const status = await runTask(task, send, stopController.signal);
        send({ status });
      } finally {
        await closeDatabasePools().catch(() => {});
        await released;
        process.exit(0);
      }
    })();
  });
}
