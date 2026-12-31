import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { pinnedLookup } from '../pinned-lookup.ts';
import { MAX_UPLOAD_BYTES } from './service.ts';
import { resolveAndValidateTarget, type DnsLookupFn, type ResolvedWebhookTarget } from '../webhooks/ssrf.ts';

export const MAX_REMOTE_IMAGE_REDIRECTS = 3;
export const REMOTE_FETCH_TIMEOUT_MS = 15_000;
const MAX_REMOTE_IMAGE_URL_LENGTH = 2048;

export type RemoteImageErrorCode =
  | 'invalid_url'
  | 'blocked'
  | 'too_large'
  | 'timeout'
  | 'fetch_failed'
  | 'bad_status'
  | 'busy';

export class RemoteImageError extends Error {
  readonly code: RemoteImageErrorCode;

  constructor(code: RemoteImageErrorCode, message: string) {
    super(message);
    this.name = 'RemoteImageError';
    this.code = code;
  }
}

export type RemoteFetcherForTest = (rawUrl: string) => Promise<Buffer>;

let remoteFetcherForTest: RemoteFetcherForTest | null = null;
let allowedTestOrigin: string | null = null;
let timeoutMsForTest: number | null = null;
let dnsLookupForTest: DnsLookupFn | null = null;

// Global cap on simultaneous remote downloads (each can hold up to the image size cap in memory plus a socket).
export const DEFAULT_MAX_REMOTE_FETCHES_IN_FLIGHT = 8;
let maxInFlight = DEFAULT_MAX_REMOTE_FETCHES_IN_FLIGHT;
let inFlight = 0;

/** Test-only seam (active only when NODE_ENV === 'test'): replaces the network fetch step. */
export function setRemoteFetcherForTest(fn: RemoteFetcherForTest | null): void {
  if (process.env.NODE_ENV === 'test') {
    remoteFetcherForTest = fn;
  }
}

/** Test-only seam (active only when NODE_ENV === 'test'): allows one local IP-literal origin. */
export function setAllowedTestImageOrigin(origin: string | null): void {
  if (process.env.NODE_ENV === 'test') {
    allowedTestOrigin = origin;
  }
}

/** Test-only seam (active only when NODE_ENV === 'test'): replaces DNS resolution. */
export function setRemoteDnsLookupForTest(fn: DnsLookupFn | null): void {
  if (process.env.NODE_ENV === 'test') {
    dnsLookupForTest = fn;
  }
}

/** Test-only seam (active only when NODE_ENV === 'test'): overrides the in-flight download cap. */
export function setRemoteMaxInFlightForTest(n: number): void {
  if (process.env.NODE_ENV === 'test') {
    maxInFlight = n;
  }
}

/** Test-only seam (active only when NODE_ENV === 'test'): overrides total fetch timeout in ms. */
export function setRemoteFetchTimeoutForTest(ms: number | null): void {
  if (process.env.NODE_ENV === 'test') {
    timeoutMsForTest = ms;
  }
}

async function validateTarget(rawUrl: string): Promise<ResolvedWebhookTarget> {
  if (
    typeof rawUrl !== 'string' ||
    rawUrl.length === 0 ||
    rawUrl.length > MAX_REMOTE_IMAGE_URL_LENGTH ||
    /[\x00-\x1f\x7f\s]/.test(rawUrl)
  ) {
    throw new RemoteImageError('invalid_url', 'Invalid image URL');
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new RemoteImageError('invalid_url', 'Invalid image URL');
  }

  // Tests only: allow one explicit local IP-literal test server origin.
  const rawHost = parsed.hostname.replace(/^\[|\]$/g, '');
  const family = net.isIP(rawHost);
  if (process.env.NODE_ENV === 'test' && parsed.origin === allowedTestOrigin && family !== 0) {
    return { url: parsed, pinnedAddress: rawHost, pinnedFamily: family as 4 | 6 };
  }

  if (parsed.protocol !== 'https:') {
    throw new RemoteImageError('blocked', 'Image URL must use https');
  }

  if (parsed.username !== '' || parsed.password !== '') {
    throw new RemoteImageError('blocked', 'Image URL must not contain credentials');
  }

  // Images come from public web servers only: the default https port, 443 or 8443, whatever the webhook policy says.
  if (!['', '443', '8443'].includes(parsed.port)) {
    throw new RemoteImageError('blocked', 'Image URL is not allowed');
  }

  try {
    return await resolveAndValidateTarget(parsed.href, {
      allowLoopbackForTest: false,
      ignoreAllowHosts: true,
      ...(dnsLookupForTest ? { dnsLookup: dnsLookupForTest } : {}),
    });
  } catch {
    throw new RemoteImageError('blocked', 'Image URL is not allowed');
  }
}

interface FetchOnceResult {
  statusCode: number;
  bytes: Buffer;
  redirectLocation: string | null;
}

export function buildRequestOptions(
  target: ResolvedWebhookTarget,
  timeoutMs: number,
): https.RequestOptions & { autoSelectFamily: boolean } {
  const rawHost = target.url.hostname.replace(/^\[|\]$/g, '');
  const isHttps = target.url.protocol === 'https:';
  return {
    protocol: target.url.protocol,
    hostname: rawHost,
    port: target.url.port || undefined,
    path: `${target.url.pathname}${target.url.search}`,
    method: 'GET',
    headers: {
      Host: target.url.host,
    },
    timeout: timeoutMs,
    lookup: pinnedLookup(target.pinnedAddress, target.pinnedFamily),
    autoSelectFamily: false,
    ...(isHttps && net.isIP(rawHost) === 0 ? { servername: rawHost } : {}),
  };
}

function fetchPinnedOnce(target: ResolvedWebhookTarget, timeoutMs: number): Promise<FetchOnceResult> {
  const isHttps = target.url.protocol === 'https:';

  return new Promise((resolve, reject) => {
    let settled = false;
    const finishOk = (result: FetchOnceResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      resolve(result);
    };
    const finishErr = (err: RemoteImageError) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      reject(err);
    };

    const requestOpts = buildRequestOptions(target, timeoutMs);

    const transport = isHttps ? https : http;
    const clientReq = transport.request(requestOpts, (res) => {
      const statusCode = res.statusCode ?? 0;

      if (statusCode >= 300 && statusCode < 400) {
        const location = typeof res.headers.location === 'string' ? res.headers.location : null;
        res.destroy();
        finishOk({ statusCode, bytes: Buffer.alloc(0), redirectLocation: location });
        return;
      }

      const contentLength = Number(res.headers['content-length']);
      if (Number.isFinite(contentLength) && contentLength > MAX_UPLOAD_BYTES) {
        clientReq.destroy();
        finishErr(new RemoteImageError('too_large', 'Image exceeds maximum allowed size'));
        return;
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      res.on('data', (chunk: Buffer) => {
        totalBytes += chunk.length;
        if (totalBytes > MAX_UPLOAD_BYTES) {
          clientReq.destroy();
          finishErr(new RemoteImageError('too_large', 'Image exceeds maximum allowed size'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => finishOk({ statusCode, bytes: Buffer.concat(chunks), redirectLocation: null }));
      res.on('error', () => finishErr(new RemoteImageError('fetch_failed', 'Image download failed')));
    });

    // Let the socket inactivity timeout (timeoutMs) fire first on idle sockets;
    // hardTimer caps trickling responses just after timeoutMs.
    const hardTimer = setTimeout(() => {
      clientReq.destroy();
      finishErr(new RemoteImageError('timeout', 'Image download timed out'));
    }, timeoutMs + 50);
    hardTimer.unref();

    clientReq.on('timeout', () => {
      clientReq.destroy();
      finishErr(new RemoteImageError('timeout', 'Image download timed out'));
    });
    clientReq.on('error', () => {
      finishErr(new RemoteImageError('fetch_failed', 'Image download failed'));
    });
    clientReq.end();
  });
}

// Bounds how long name resolution may take: it counts against the same total deadline as the download.
function withDeadline<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new RemoteImageError('timeout', 'Image download timed out')), Math.max(ms, 0));
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

export async function fetchRemoteImage(rawUrl: string): Promise<Buffer> {
  if (process.env.NODE_ENV === 'test' && remoteFetcherForTest !== null) {
    return remoteFetcherForTest(rawUrl);
  }
  if (inFlight >= maxInFlight) {
    throw new RemoteImageError('busy', 'Too many image downloads in progress');
  }
  inFlight++;
  try {
    return await downloadFollowingRedirects(rawUrl);
  } finally {
    inFlight--;
  }
}

async function downloadFollowingRedirects(rawUrl: string): Promise<Buffer> {

  const totalTimeoutMs =
    process.env.NODE_ENV === 'test' && timeoutMsForTest !== null
      ? timeoutMsForTest
      : REMOTE_FETCH_TIMEOUT_MS;
  const deadline = Date.now() + totalTimeoutMs;

  let currentUrl = rawUrl;
  let redirects = 0;

  while (true) {
    const target = await withDeadline(validateTarget(currentUrl), deadline - Date.now());
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new RemoteImageError('timeout', 'Image download timed out');
    }

    const res = await fetchPinnedOnce(target, remainingMs);

    if (res.statusCode >= 300 && res.statusCode < 400) {
      if (!res.redirectLocation) {
        throw new RemoteImageError('bad_status', 'Redirect missing Location header');
      }
      if (redirects >= MAX_REMOTE_IMAGE_REDIRECTS) {
        throw new RemoteImageError('fetch_failed', 'Too many redirects');
      }
      try {
        currentUrl = new URL(res.redirectLocation, currentUrl).toString();
      } catch {
        throw new RemoteImageError('invalid_url', 'Invalid redirect URL');
      }
      redirects++;
      continue;
    }

    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new RemoteImageError('bad_status', 'Remote server returned an error');
    }

    return res.bytes;
  }
}
