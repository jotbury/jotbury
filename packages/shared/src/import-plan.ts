export const MAX_IMPORT_PAGES = 1_000;
export const MAX_IMPORT_IMAGES = 200;
export const IMPORT_CONCURRENCY = 4;
export const IMPORT_MAX_RETRIES = 5;

export const MAX_ZIP_ENTRIES = 1_500;
export const MAX_ZIP_ENTRY_BYTES = 25 * 1024 * 1024; // 25 MB
export const MAX_ZIP_EXPANDED_BYTES = 200 * 1024 * 1024; // 200 MB
export const MAX_STANDALONE_MD_BYTES = 5 * 1024 * 1024; // 5 MB

const NESTED_ARCHIVE_RE = /\.(zip|tar|gz|tgz|bz2|xz|7z|rar)$/i;

export interface ImportPagePlan {
  /** Key identifying this node in the plan. */
  key: string;
  /** Parent key, or null for root pages. */
  parentKey: string | null;
  title: string;
  /** Original path inside the zip or filename. */
  sourcePath: string;
  /** Raw markdown text (empty for virtual folder-only pages). */
  markdown: string;
  depth: number;
}

export function isUnsafeZipPath(rawPath: string): boolean {
  if (!rawPath || /[\u0000-\u001f\u007f]/.test(rawPath)) return true;
  if (rawPath.includes('\\')) return true;
  if (rawPath.startsWith('/') || /^[A-Za-z]:/.test(rawPath)) return true;
  const segments = rawPath.split('/');
  // Allow trailing slash on directory entries (last segment empty), reject '.' or '..' anywhere.
  return segments.some((seg, idx) => {
    if (seg === '..' || seg === '.') return true;
    if (seg === '' && idx < segments.length - 1) return false;
    return false;
  });
}

export function isNestedArchivePath(rawPath: string): boolean {
  return NESTED_ARCHIVE_RE.test(rawPath);
}

export function validateStandaloneFileSize(name: string, sizeBytes: number): void {
  if (!Number.isFinite(sizeBytes) || sizeBytes < 0) {
    throw new Error(`Invalid file size for "${name}".`);
  }
  if (sizeBytes > MAX_STANDALONE_MD_BYTES) {
    throw new Error(`File "${name}" exceeds maximum size (5 MB).`);
  }
}

export interface ZipEntryMeta {
  name: string;
  originalSize?: number;
  size?: number;
}

/**
 * Creates a pre-inflation filter for `fflate.unzipSync(data, { filter })`.
 * Throws immediately before inflation when entry count, per-entry size,
 * running total size, unsafe path, or nested archive limits are violated.
 */
export function createZipEntryFilter(): (file: ZipEntryMeta) => boolean {
  let entryCount = 0;
  let runningTotal = 0;

  return (file: ZipEntryMeta): boolean => {
    entryCount++;
    if (entryCount > MAX_ZIP_ENTRIES) {
      throw new Error(`Archive exceeds maximum entry limit (${MAX_ZIP_ENTRIES}).`);
    }

    if (isUnsafeZipPath(file.name)) {
      throw new Error(`Unsafe archive entry path: ${file.name}`);
    }

    if (isNestedArchivePath(file.name)) {
      throw new Error(`Nested archives are not supported: ${file.name}`);
    }

    const orig = file.originalSize;
    if (typeof orig !== 'number' || !Number.isFinite(orig) || orig < 0) {
      throw new Error(`Malformed archive entry size for "${file.name}".`);
    }
    if (orig > MAX_ZIP_ENTRY_BYTES) {
      throw new Error(`Archive entry "${file.name}" exceeds maximum size (25 MB).`);
    }

    runningTotal += orig;
    if (runningTotal > MAX_ZIP_EXPANDED_BYTES) {
      throw new Error('Archive exceeds maximum expanded size (200 MB).');
    }

    // Skip OS metadata and directory entries before inflation.
    if (file.name.endsWith('/')) return false;
    const parts = file.name.split('/');
    if (parts[0] === '__MACOSX') return false;
    const base = parts[parts.length - 1];
    if (base === '.DS_Store' || base === 'Thumbs.db') return false;

    return true;
  };
}

export function parseRetryAfterMs(headerValue: string | null | undefined, nowMs = Date.now()): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const secs = Number(trimmed);
    return Number.isFinite(secs) && secs >= 0 ? secs * 1000 : null;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - nowMs);
  }
  return null;
}

export interface RetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function getErrorRetryInfo(err: unknown): { retryable: boolean; retryAfterMs: number | null } {
  if (!err || typeof err !== 'object') return { retryable: false, retryAfterMs: null };
  const rec = err as { status?: unknown; retryAfterMs?: unknown };
  const status = typeof rec.status === 'number' ? rec.status : null;
  const retryable = status === 429 || status === 503;
  const retryAfterMs =
    typeof rec.retryAfterMs === 'number' && Number.isFinite(rec.retryAfterMs) && rec.retryAfterMs >= 0
      ? rec.retryAfterMs
      : null;
  return { retryable, retryAfterMs };
}

export async function withRetry<T>(fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const maxRetries = opts.maxRetries ?? IMPORT_MAX_RETRIES;
  const baseDelayMs = opts.baseDelayMs ?? 250;
  const maxDelayMs = opts.maxDelayMs ?? 15_000;
  const sleep = opts.sleep ?? defaultSleep;

  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      const { retryable, retryAfterMs } = getErrorRetryInfo(err);
      if (!retryable || attempt >= maxRetries) {
        throw err;
      }
      const expDelay = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
      const delay = retryAfterMs !== null ? Math.min(maxDelayMs * 4, Math.max(expDelay, retryAfterMs)) : expDelay;
      attempt++;
      await sleep(delay);
    }
  }
}

export function createConcurrencyLimiter(maxConcurrent = IMPORT_CONCURRENCY): <T>(task: () => Promise<T>) => Promise<T> {
  let active = 0;
  const queue: Array<() => void> = [];

  return async function run<T>(task: () => Promise<T>): Promise<T> {
    if (active >= maxConcurrent) {
      await new Promise<void>((resolve) => queue.push(resolve));
    }
    active++;
    try {
      return await task();
    } finally {
      active--;
      const next = queue.shift();
      if (next) next();
    }
  };
}

export interface ImportPageOutcome {
  pageId: string;
  imagesUploaded: number;
  warnings: string[];
}

export interface ImportExecutionResult {
  pagesCreated: number;
  imagesUploaded: number;
  firstPageId: string | null;
  warnings: string[];
  errors: string[];
  failedKeys: Set<string>;
}

export interface ExecuteImportHandlers {
  /**
   * Create the page, upload its images, and write its doc block.
   * Must clean up (delete) the created page if a subsequent step fails before throwing.
   */
  importPage: (page: ImportPagePlan, parentId: string | null) => Promise<ImportPageOutcome>;
  onProgress?: (completed: number, total: number, title: string) => void;
  concurrency?: number;
}

/**
 * Executes an import plan level-by-level with bounded concurrency.
 * - Never treats a missing or failed parent as root.
 * - Propagates parent failures to all descendants without creating them.
 * - Counts only fully completed pages.
 */
export async function executeImportPlan(
  pages: ImportPagePlan[],
  handlers: ExecuteImportHandlers,
): Promise<ImportExecutionResult> {
  const createdIds = new Map<string, string>();
  const failedKeys = new Set<string>();
  const warnings: string[] = [];
  const errors: string[] = [];
  let pagesCreated = 0;
  let imagesUploaded = 0;
  let firstPageId: string | null = null;
  let processed = 0;

  const limit = createConcurrencyLimiter(handlers.concurrency ?? IMPORT_CONCURRENCY);

  // Group pages by depth so parents always complete before children.
  const byDepth = new Map<number, ImportPagePlan[]>();
  const depths: number[] = [];
  for (const page of pages) {
    let bucket = byDepth.get(page.depth);
    if (!bucket) {
      bucket = [];
      byDepth.set(page.depth, bucket);
      depths.push(page.depth);
    }
    bucket.push(page);
  }
  depths.sort((a, b) => a - b);

  for (const depth of depths) {
    const levelPages = byDepth.get(depth) ?? [];
    await Promise.all(
      levelPages.map((item) =>
        limit(async () => {
          processed++;
          handlers.onProgress?.(processed, pages.length, item.title);

          let parentId: string | null = null;
          if (item.parentKey !== null) {
            if (failedKeys.has(item.parentKey)) {
              failedKeys.add(item.key);
              errors.push(`${item.sourcePath}: skipped because parent page failed to import`);
              return;
            }
            const resolvedParent = createdIds.get(item.parentKey);
            if (!resolvedParent) {
              failedKeys.add(item.key);
              errors.push(`${item.sourcePath}: missing parent page (${item.parentKey})`);
              return;
            }
            parentId = resolvedParent;
          }

          try {
            const outcome = await handlers.importPage(item, parentId);
            createdIds.set(item.key, outcome.pageId);
            if (!firstPageId) firstPageId = outcome.pageId;
            pagesCreated++;
            imagesUploaded += outcome.imagesUploaded;
            if (outcome.warnings.length > 0) {
              warnings.push(...outcome.warnings);
            }
          } catch (err) {
            failedKeys.add(item.key);
            const reason = err instanceof Error ? err.message : 'failed to import';
            errors.push(`${item.sourcePath}: ${reason}`);
          }
        }),
      ),
    );
  }

  return {
    pagesCreated,
    imagesUploaded,
    firstPageId,
    warnings,
    errors,
    failedKeys,
  };
}
