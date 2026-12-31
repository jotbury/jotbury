// Notion REST API client (v2022-06-28) using global fetch.
// Enforces <= 3 req/s rate limit, 429 Retry-After, and 5xx/network retries.
// Never logs or includes NOTION_TOKEN in any error message.

import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { DEFAULT_MAX_AUDIO_BYTES, DEFAULT_MAX_FILE_BYTES, DEFAULT_MAX_VIDEO_BYTES, MAX_UPLOAD_BYTES } from '../limits.ts';
import {
  resolveAndValidateTarget,
  type SsrfError,
  type ResolvedWebhookTarget,
  type SsrfOptions,
} from '../webhooks/ssrf.ts';
import type { NotionBlock, NotionDatabase, NotionPage } from './types.ts';

export const NOTION_API_VERSION = '2022-06-28';
export const DEFAULT_NOTION_API_URL = 'https://api.notion.com';
export const MAX_RETRIES = 5;
export const MAX_FILE_REDIRECTS = 5;
export const MAX_FILE_URL_LENGTH = 16 * 1024;
export const DEFAULT_MAX_DOWNLOAD_BYTES = Math.max(
  DEFAULT_MAX_VIDEO_BYTES,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_AUDIO_BYTES,
  MAX_UPLOAD_BYTES,
);
const FILE_DOWNLOAD_TIMEOUT_MS = 30_000;

export interface NotionClientOptions {
  token: string;
  baseUrl?: string;
  /** Minimum interval between requests in ms (default 340ms => <= 3 req/s). */
  minIntervalMs?: number;
  /** Base backoff delay in ms for retries (default 250ms). */
  retryBaseDelayMs?: number;
  /** Custom sleep function (for tests). */
  sleep?: (ms: number) => Promise<void>;
  /** Custom fetch implementation (defaults to globalThis.fetch). */
  fetchFn?: typeof fetch;
  /** Maximum file download size in bytes (defaults to Jotbury's largest accepted attachment size). */
  maxFileBytes?: number;
  /** All files together. One more after that is refused (`TOO_BIG`). */
  maxTotalBytes?: number;
  /** Idle timeout for one file download request. */
  fileTimeoutMs?: number;
  /** Optional SSRF options (e.g. custom dnsLookup for tests). */
  ssrfOptions?: SsrfOptions;
}

export class NotionApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'NotionApiError';
    this.status = status;
    this.code = code;
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterMs(headerVal: string | null): number | null {
  if (!headerVal) return null;
  const trimmed = headerVal.trim();
  const secs = Number(trimmed);
  if (Number.isFinite(secs) && secs >= 0) {
    return Math.ceil(secs * 1000);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return null;
}

/** The limit of a whole export: it ends the export, and is never only noted down like the failure of one page. */
export const tooBig = (what: string): NotionApiError => new NotionApiError(0, 'TOO_BIG', `${what} is over the limit`);

/** The error codes that Notion documents, for a request that is refused. */
const NOTION_CODES = new Set([
  'invalid_json', 'invalid_request_url', 'invalid_request', 'invalid_grant', 'validation_error', 'missing_version',
  'unauthorized', 'restricted_resource', 'object_not_found', 'conflict_error',
]);

export class NotionClient {
  private readonly token: string;
  private readonly baseUrl: string;
  private readonly minIntervalMs: number;
  private readonly retryBaseDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly fetchFn: typeof fetch;
  private readonly maxFileBytes: number;
  private readonly maxTotalBytes: number;
  private downloadedBytes = 0;
  private readonly ssrfOptions?: SsrfOptions;
  private readonly fileTimeoutMs: number;
  private readonly allowedTestFileOrigin: string | null;
  private lastRequestAt = 0;
  private queue: Promise<void> = Promise.resolve();

  constructor(opts: NotionClientOptions) {
    if (!opts.token || opts.token.trim().length === 0) {
      throw new Error('NOTION_TOKEN is required');
    }
    this.token = opts.token.trim();
    this.baseUrl = (opts.baseUrl ?? DEFAULT_NOTION_API_URL).replace(/\/+$/, '');
    this.minIntervalMs = opts.minIntervalMs ?? 340;
    this.retryBaseDelayMs = opts.retryBaseDelayMs ?? 250;
    this.sleep = opts.sleep ?? defaultSleep;
    this.fetchFn = opts.fetchFn ?? globalThis.fetch;
    this.maxFileBytes = opts.maxFileBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES;
    this.maxTotalBytes = opts.maxTotalBytes ?? Infinity;
    this.ssrfOptions = opts.ssrfOptions;
    this.fileTimeoutMs = opts.fileTimeoutMs ?? FILE_DOWNLOAD_TIMEOUT_MS;
    if (process.env.NODE_ENV === 'test' && opts.baseUrl && opts.baseUrl.trim().length > 0) {
      try {
        this.allowedTestFileOrigin = new URL(this.baseUrl).origin;
      } catch {
        this.allowedTestFileOrigin = null;
      }
    } else {
      this.allowedTestFileOrigin = null;
    }
  }

  private scheduleSlot(): Promise<void> {
    const prev = this.queue;
    let release!: () => void;
    this.queue = new Promise<void>((resolve) => {
      release = resolve;
    });
    return prev.then(async () => {
      try {
        if (this.minIntervalMs > 0) {
          const elapsed = Date.now() - this.lastRequestAt;
          if (elapsed < this.minIntervalMs) {
            await this.sleep(this.minIntervalMs - elapsed);
          }
        }
        this.lastRequestAt = Date.now();
      } finally {
        release();
      }
    });
  }

  private async requestWithRetry<T>(url: string, init: RequestInit): Promise<T> {
    // Each attempt returns, throws, or retries while attempt < MAX_RETRIES.
    const run = async (attempt: number): Promise<T> => {
      await this.scheduleSlot();
      let res: Response;
      try {
        // Never on to another address: the key goes to Notion and nowhere else.
        res = await this.fetchFn(url, { ...init, redirect: 'error' });
      } catch (err) {
        if (attempt < MAX_RETRIES) {
          await this.sleep(this.retryBaseDelayMs * Math.pow(2, attempt));
          return run(attempt + 1);
        }
        const msg = err instanceof Error ? err.message : 'network error';
        throw new NotionApiError(0, 'NETWORK_ERROR', msg.replaceAll(this.token, '[REDACTED]'));
      }

      if (res.status === 429) {
        const waitMs = parseRetryAfterMs(res.headers.get('Retry-After')) ?? this.retryBaseDelayMs * Math.pow(2, attempt + 1);
        if (attempt < MAX_RETRIES) {
          await this.sleep(waitMs);
          return run(attempt + 1);
        }
        throw new NotionApiError(429, 'RATE_LIMITED', 'Notion API rate limit exceeded');
      }

      if (res.status >= 500) {
        if (attempt < MAX_RETRIES) {
          await this.sleep(this.retryBaseDelayMs * Math.pow(2, attempt));
          return run(attempt + 1);
        }
        throw new NotionApiError(res.status, 'SERVER_ERROR', `Notion API returned HTTP ${res.status}`);
      }

      if (!res.ok) {
        let code = `HTTP_${res.status}`;
        let msg = `Notion API error HTTP ${res.status}`;
        try {
          const body = (await res.json()) as { code?: string; message?: string };
          // Notion's own words only: the code is kept in files and logs, where nothing else may get to.
          if (typeof body.code === 'string' && NOTION_CODES.has(body.code)) code = body.code;
          if (typeof body.message === 'string') msg = body.message;
        } catch {
          // ignore parse error
        }
        throw new NotionApiError(res.status, code, msg.replaceAll(this.token, '[REDACTED]'));
      }

      return (await res.json()) as T;
    };
    return run(0);
  }

  private apiHeaders(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.token}`,
      'Notion-Version': NOTION_API_VERSION,
      'Content-Type': 'application/json',
    };
  }

  async searchAll(filterValue?: 'page' | 'database', maxItems = Infinity): Promise<Array<NotionPage | NotionDatabase>> {
    const results: Array<NotionPage | NotionDatabase> = [];
    let cursor: string | undefined;
    do {
      const body: Record<string, unknown> = { page_size: 100 };
      if (filterValue) body.filter = { property: 'object', value: filterValue };
      if (cursor) body.start_cursor = cursor;
      const res = await this.requestWithRetry<{
        results: Array<NotionPage | NotionDatabase>;
        has_more: boolean;
        next_cursor: string | null;
      }>(
        `${this.baseUrl}/v1/search`,
        {
          method: 'POST',
          headers: this.apiHeaders(),
          body: JSON.stringify(body),
        },
      );
      results.push(...res.results);
      if (results.length > maxItems) throw tooBig('the list');
      cursor = res.has_more && res.next_cursor ? res.next_cursor : undefined;
    } while (cursor);
    return results;
  }

  async getDatabase(databaseId: string): Promise<NotionDatabase> {
    return this.requestWithRetry<NotionDatabase>(
      `${this.baseUrl}/v1/databases/${encodeURIComponent(databaseId)}`,
      { method: 'GET', headers: this.apiHeaders() },
    );
  }

  async queryDatabase(databaseId: string, limitRows?: number): Promise<NotionPage[]> {
    const results: NotionPage[] = [];
    let cursor: string | undefined;
    do {
      const remaining = limitRows !== undefined ? Math.max(0, limitRows - results.length) : 100;
      if (limitRows !== undefined && remaining <= 0) break;
      const body: Record<string, unknown> = { page_size: Math.min(100, remaining) };
      if (cursor) body.start_cursor = cursor;
      const res = await this.requestWithRetry<{
        results: NotionPage[];
        has_more: boolean;
        next_cursor: string | null;
      }>(
        `${this.baseUrl}/v1/databases/${encodeURIComponent(databaseId)}/query`,
        {
          method: 'POST',
          headers: this.apiHeaders(),
          body: JSON.stringify(body),
        },
      );
      for (const page of res.results) {
        results.push(page);
        if (limitRows !== undefined && results.length >= limitRows) {
          return results;
        }
      }
      cursor = res.has_more && res.next_cursor ? res.next_cursor : undefined;
    } while (cursor);
    return results;
  }

  async getPage(pageId: string): Promise<NotionPage> {
    return this.requestWithRetry<NotionPage>(
      `${this.baseUrl}/v1/pages/${encodeURIComponent(pageId)}`,
      { method: 'GET', headers: this.apiHeaders() },
    );
  }

  async getPagePropertyItems(pageId: string, propId: string): Promise<unknown[]> {
    const items: unknown[] = [];
    let cursor: string | undefined;
    do {
      const qs = new URLSearchParams({ page_size: '100' });
      if (cursor) qs.set('start_cursor', cursor);
      const res = await this.requestWithRetry<{
        object: string;
        results?: unknown[];
        has_more?: boolean;
        next_cursor?: string | null;
      }>(
        `${this.baseUrl}/v1/pages/${encodeURIComponent(pageId)}/properties/${encodeURIComponent(propId)}?${qs.toString()}`,
        { method: 'GET', headers: this.apiHeaders() },
      );
      if (Array.isArray(res.results)) {
        items.push(...res.results);
      }
      cursor = res.has_more && res.next_cursor ? res.next_cursor : undefined;
    } while (cursor);
    return items;
  }

  async getBlockChildrenRecursive(blockId: string): Promise<NotionBlock[]> {
    const children: NotionBlock[] = [];
    let cursor: string | undefined;
    do {
      const qs = new URLSearchParams({ page_size: '100' });
      if (cursor) qs.set('start_cursor', cursor);
      const res = await this.requestWithRetry<{
        results: NotionBlock[];
        has_more: boolean;
        next_cursor: string | null;
      }>(
        `${this.baseUrl}/v1/blocks/${encodeURIComponent(blockId)}/children?${qs.toString()}`,
        { method: 'GET', headers: this.apiHeaders() },
      );
      for (const blk of res.results) {
        if (blk.has_children && blk.type !== 'child_page' && blk.type !== 'child_database') {
          blk.children = await this.getBlockChildrenRecursive(blk.id);
        }
        children.push(blk);
      }
      cursor = res.has_more && res.next_cursor ? res.next_cursor : undefined;
    } while (cursor);
    return children;
  }

  private async validateFileUrl(rawUrl: string): Promise<ResolvedWebhookTarget> {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new NotionApiError(0, 'INVALID_URL', 'Invalid file URL');
    }

    // Tests only: the explicit fake-server origin, and only when it is an IP literal.
    const rawHost = parsed.hostname.replace(/^\[|\]$/g, '');
    const family = net.isIP(rawHost);
    if (process.env.NODE_ENV === 'test' && parsed.origin === this.allowedTestFileOrigin && family !== 0) {
      return { url: parsed, pinnedAddress: rawHost, pinnedFamily: family as 4 | 6 };
    }

    if (parsed.protocol !== 'https:') {
      throw new NotionApiError(0, 'SSRF_BLOCKED', 'File URL must use https');
    }

    try {
      return await resolveAndValidateTarget(parsed.href, {
        ...this.ssrfOptions,
        allowLoopbackForTest: false,
        maxUrlLength: MAX_FILE_URL_LENGTH,
        ignoreAllowHosts: true,
      });
    } catch (err) {
      // The guard only throws SsrfError.
      throw new NotionApiError(0, 'SSRF_BLOCKED', (err as SsrfError).message);
    }
  }

  private fetchPinnedOnce(target: ResolvedWebhookTarget): Promise<{
    statusCode: number;
    headers: http.IncomingHttpHeaders;
    bytes: Buffer;
    contentType: string | null;
    redirectLocation: string | null;
  }> {
    // Connect only to the address that was validated, whatever DNS says now.
    const pinnedLookup: net.LookupFunction = (_hostname, _options, callback) => {
      // Never at once: a connection that is refused in the same moment fails before anybody listens, and ends the program.
      process.nextTick(callback, null, target.pinnedAddress, target.pinnedFamily);
    };
    const tooLarge = () => new NotionApiError(0, 'FILE_TOO_LARGE', 'File exceeds maximum allowed size');

    return new Promise((resolve, reject) => {
      const onError = (err: Error) => {
        reject(new NotionApiError(0, 'NETWORK_ERROR', err.message.replaceAll(this.token, '[REDACTED]')));
      };

      const requestOpts: https.RequestOptions & { autoSelectFamily: boolean } = {
        protocol: target.url.protocol,
        hostname: target.url.hostname.replace(/^\[|\]$/g, ''),
        port: target.url.port,
        path: `${target.url.pathname}${target.url.search}`,
        method: 'GET',
        timeout: this.fileTimeoutMs,
        lookup: pinnedLookup,
        autoSelectFamily: false,
      };

      const transport = target.url.protocol === 'https:' ? https : http;
      const clientReq = transport.request(requestOpts, (res) => {
        const statusCode = res.statusCode!;
        const finish = (bytes: Buffer, redirectLocation: string | null) => {
          const contentType = res.headers['content-type'] ?? null;
          resolve({ statusCode, headers: res.headers, bytes, contentType, redirectLocation });
        };
        const abort = () => {
          reject(tooLarge());
          clientReq.destroy();
        };

        // Bodies of redirects and retryable errors are never read.
        if ((statusCode >= 300 && statusCode < 400) || statusCode === 429 || statusCode >= 500) {
          finish(Buffer.alloc(0), res.headers.location ?? null);
          res.destroy();
          return;
        }

        if (Number(res.headers['content-length']) > this.maxFileBytes) {
          abort();
          return;
        }

        const chunks: Buffer[] = [];
        let totalBytes = 0;
        res.on('data', (chunk: Buffer) => {
          totalBytes += chunk.length;
          if (totalBytes > this.maxFileBytes) abort();
          else chunks.push(chunk);
        });
        res.on('end', () => finish(Buffer.concat(chunks), null));
        res.on('error', onError);
      });

      clientReq.on('timeout', () => clientReq.destroy(new Error('File download timed out')));
      clientReq.on('error', onError);
      clientReq.end();
    });
  }

  async downloadFile(url: string): Promise<{ bytes: Buffer; contentType: string | null }> {
    if (this.downloadedBytes >= this.maxTotalBytes) throw tooBig('the size of all files');
    const file = await this.downloadOne(url);
    this.countBytes(file.bytes.length);
    return file;
  }

  /** Counts what is kept of Notion, files and text alike, and ends the export when that is more than `maxTotalBytes`. */
  countBytes(bytes: number): void {
    this.downloadedBytes += bytes;
    if (this.downloadedBytes > this.maxTotalBytes) throw tooBig('the size of all files');
  }

  private async downloadOne(url: string): Promise<{ bytes: Buffer; contentType: string | null }> {
    let currentUrl = url;
    let redirects = 0;
    let attempt = 0;

    while (true) {
      const target = await this.validateFileUrl(currentUrl);
      await this.scheduleSlot();
      let res: Awaited<ReturnType<NotionClient['fetchPinnedOnce']>>;
      try {
        res = await this.fetchPinnedOnce(target);
      } catch (err) {
        if (err instanceof NotionApiError && (err.code === 'FILE_TOO_LARGE' || err.code === 'SSRF_BLOCKED')) {
          throw err;
        }
        if (attempt < MAX_RETRIES) {
          await this.sleep(this.retryBaseDelayMs * Math.pow(2, attempt));
          attempt++;
          continue;
        }
        throw err;
      }

      if (res.statusCode >= 300 && res.statusCode < 400) {
        if (!res.redirectLocation) {
          throw new NotionApiError(res.statusCode, 'REDIRECT_ERROR', 'Redirect missing Location header');
        }
        if (redirects >= MAX_FILE_REDIRECTS) {
          throw new NotionApiError(res.statusCode, 'TOO_MANY_REDIRECTS', 'Too many redirects');
        }
        try {
          currentUrl = new URL(res.redirectLocation, currentUrl).toString();
        } catch {
          throw new NotionApiError(0, 'INVALID_URL', 'Invalid redirect URL');
        }
        redirects++;
        attempt = 0;
        continue;
      }

      if (res.statusCode === 429) {
        const retryHeader = typeof res.headers['retry-after'] === 'string' ? res.headers['retry-after'] : null;
        const waitMs = parseRetryAfterMs(retryHeader) ?? this.retryBaseDelayMs * Math.pow(2, attempt + 1);
        if (attempt < MAX_RETRIES) {
          await this.sleep(waitMs);
          attempt++;
          continue;
        }
        throw new NotionApiError(429, 'RATE_LIMITED', 'Notion API rate limit exceeded');
      }

      if (res.statusCode >= 500) {
        if (attempt < MAX_RETRIES) {
          await this.sleep(this.retryBaseDelayMs * Math.pow(2, attempt));
          attempt++;
          continue;
        }
        throw new NotionApiError(res.statusCode, 'SERVER_ERROR', `Notion API returned HTTP ${res.statusCode}`);
      }

      if (res.statusCode < 200 || res.statusCode >= 300) {
        throw new NotionApiError(res.statusCode, `HTTP_${res.statusCode}`, `Notion file download error HTTP ${res.statusCode}`);
      }

      return { bytes: res.bytes, contentType: res.contentType };
    }
  }
}
