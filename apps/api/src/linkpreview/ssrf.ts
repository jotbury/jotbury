import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { pinnedLookup } from '../pinned-lookup.ts';

export class InvalidPreviewUrlError extends Error {
  constructor(msg = 'invalid url') {
    super(msg);
  }
}

export class SsrfBlockedError extends Error {
  constructor(msg = 'url target is not allowed') {
    super(msg);
  }
}

export class NonHtmlError extends Error {
  constructor() {
    super('target did not return text/html');
  }
}

export class PreviewTooLargeError extends Error {
  constructor() {
    super('target page exceeds 1 MB limit');
  }
}

export class PreviewTimeoutError extends Error {
  constructor() {
    super('target page timed out');
  }
}

export class PreviewFetchError extends Error {
  constructor(msg = 'failed to fetch target page') {
    super(msg);
  }
}

// Test-only origin allowlist for local HTTP server integration tests (never active outside NODE_ENV=test).
let testAllowedOrigin: string | null = null;
export function setTestAllowedPreviewOrigin(origin: string | null): void {
  if (process.env.NODE_ENV !== 'test') return;
  testAllowedOrigin = origin;
}

function isAllowedTestOrigin(u: URL): boolean {
  return process.env.NODE_ENV === 'test' && testAllowedOrigin !== null && u.origin === testAllowedOrigin;
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let out = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    out = (out << 8) | n;
  }
  return out >>> 0;
}

function inCidr4(ipInt: number, baseStr: string, prefixLen: number): boolean {
  const base = ipv4ToInt(baseStr);
  if (base === null) return false;
  const mask = prefixLen === 0 ? 0 : (~0 << (32 - prefixLen)) >>> 0;
  return (ipInt & mask) === (base & mask);
}

export function isBlockedIpv4(ip: string): boolean {
  const n = ipv4ToInt(ip);
  if (n === null) return true;
  return (
    inCidr4(n, '0.0.0.0', 8) || // "this" network
    inCidr4(n, '10.0.0.0', 8) || // RFC1918
    inCidr4(n, '100.64.0.0', 10) || // CGNAT RFC6598
    inCidr4(n, '127.0.0.0', 8) || // loopback
    inCidr4(n, '169.254.0.0', 16) || // link-local & cloud metadata
    inCidr4(n, '172.16.0.0', 12) || // RFC1918
    inCidr4(n, '192.0.0.0', 24) || // IETF protocol assignments
    inCidr4(n, '192.0.2.0', 24) || // TEST-NET-1
    inCidr4(n, '192.88.99.0', 24) || // 6to4 relay anycast (RFC 7526)
    inCidr4(n, '192.168.0.0', 16) || // RFC1918
    inCidr4(n, '198.18.0.0', 15) || // benchmarking
    inCidr4(n, '198.51.100.0', 24) || // TEST-NET-2
    inCidr4(n, '203.0.113.0', 24) || // TEST-NET-3
    inCidr4(n, '224.0.0.0', 4) || // multicast
    inCidr4(n, '240.0.0.0', 4) || // reserved / broadcast
    inCidr4(n, '255.255.255.255', 32) // limited broadcast
  );
}

function expandIpv6(ip: string): number[] | null {
  const zoneIdx = ip.indexOf('%');
  const clean = zoneIdx === -1 ? ip : ip.slice(0, zoneIdx);
  const halves = clean.split('::');
  if (halves.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const v4 = ipv4ToInt(tok);
        if (v4 === null) return null;
        out.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(tok)) return null;
        out.push(parseInt(tok, 16));
      }
    }
    return out;
  };

  const left = parseSide(halves[0]);
  if (left === null) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parseSide(halves[1]);
  if (right === null) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function groupsToIpv4(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

export function isBlockedIp(rawIp: string): boolean {
  const ip = rawIp.trim().replace(/^\[|\]$/g, '');
  const ver = net.isIP(ip);
  if (ver === 4) return isBlockedIpv4(ip);
  if (ver !== 6) return true;

  const g = expandIpv6(ip);
  if (!g) return true;

  // IPv4-mapped ::ffff:0:0/96: allowed ONLY when the embedded IPv4 is allowed.
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    return isBlockedIpv4(groupsToIpv4(g[6], g[7]));
  }

  // Allowlist: only global unicast 2000::/3 is acceptable.
  // This blocks ::/128, ::1, ::/96, ::ffff:0:0:0/96 (IPv4-translated),
  // 64:ff9b::/96 & 64:ff9b:1::/48 (NAT64), 100::/64, fc00::/7, fe80::/10,
  // fec0::/10 (site-local), ff00::/8, etc.
  if ((g[0] & 0xe000) !== 0x2000) return true;

  // Excluded within 2000::/3:
  // 2001::/23 (IETF protocol assignments incl. Teredo 2001::/32 and ORCHID)
  if (g[0] === 0x2001 && (g[1] & 0xfe00) === 0x0000) return true;
  // 2001:db8::/32 (documentation)
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;
  // 2002::/16 (6to4): allowed only when the embedded IPv4 is allowed
  if (g[0] === 0x2002) {
    return isBlockedIpv4(groupsToIpv4(g[1], g[2]));
  }
  // 3fff::/20 (documentation)
  if (g[0] === 0x3fff && (g[1] & 0xf000) === 0x0000) return true;

  return false;
}

export function validatePreviewUrl(rawUrl: string): URL {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > 2048) {
    throw new InvalidPreviewUrlError();
  }
  let u: URL;
  try {
    u = new URL(rawUrl.trim());
  } catch {
    throw new InvalidPreviewUrlError();
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new InvalidPreviewUrlError('only http and https URLs are allowed');
  }
  if (u.username || u.password) {
    throw new InvalidPreviewUrlError('credentials in URL are not allowed');
  }
  return u;
}

export function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  if (ms <= 0) {
    promise.catch(() => {});
    return Promise.reject(new PreviewTimeoutError());
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new PreviewTimeoutError());
    }, ms);
    promise.then(
      (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

async function resolveSafeAddress(u: URL, remainingMs: number): Promise<{ address: string; family: 4 | 6 }> {
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (!host) throw new InvalidPreviewUrlError();

  if (isAllowedTestOrigin(u)) {
    const ver = net.isIP(host);
    if (ver === 4) return { address: host, family: 4 };
    if (ver === 6) return { address: host, family: 6 };
  }

  const literalVer = net.isIP(host);
  if (literalVer === 4 || literalVer === 6) {
    if (isBlockedIp(host)) throw new SsrfBlockedError();
    return { address: host, family: literalVer };
  }

  let records: Array<{ address: string; family: number }>;
  try {
    records = await withDeadline(dns.lookup(host, { all: true, verbatim: true }), remainingMs);
  } catch (e) {
    if (e instanceof PreviewTimeoutError) throw e;
    throw new PreviewFetchError('DNS resolution failed');
  }
  if (!records || records.length === 0) {
    throw new PreviewFetchError('DNS resolution returned no addresses');
  }
  for (const rec of records) {
    if (isBlockedIp(rec.address)) {
      throw new SsrfBlockedError();
    }
  }
  const first = records[0];
  return { address: first.address, family: first.family === 6 ? 6 : 4 };
}

const MAX_REDIRECTS = 3;
const TOTAL_TIMEOUT_MS = 5000;
const MAX_BODY_BYTES = 1_048_576;
const HTML_MIMES = new Set(['text/html']);
const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

function fetchOnce(
  u: URL,
  resolved: { address: string; family: 4 | 6 },
  remainingMs: number,
  maxBytes: number,
  allowedMimes: Set<string>,
  acceptHeader: string,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    if (remainingMs <= 0) {
      reject(new PreviewTimeoutError());
      return;
    }

    const isHttps = u.protocol === 'https:';
    const port = u.port ? Number(u.port) : isHttps ? 443 : 80;
    const lib = isHttps ? https : http;

    let settled = false;
    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };

    const req = lib.request(
      {
        hostname: u.hostname,
        port,
        path: `${u.pathname}${u.search}`,
        method: 'GET',
        // Pin the already-validated IP so Node never re-resolves DNS (TOCTOU safe).
        lookup: pinnedLookup(resolved.address, resolved.family),
        ...(isHttps ? { servername: u.hostname } : {}),
        headers: {
          'User-Agent': 'JotburyLinkPreview/1.0',
          Accept: acceptHeader,
          'Accept-Encoding': 'identity',
          Connection: 'close',
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve({ status, headers: res.headers, body: Buffer.alloc(0) });
          }
          return;
        }

        const ctRaw = res.headers['content-type'] ?? '';
        const ctMime = ctRaw.split(';')[0].trim().toLowerCase();
        if (!allowedMimes.has(ctMime)) {
          res.destroy();
          finishErr(new NonHtmlError());
          return;
        }

        const declaredLen = Number(res.headers['content-length']);
        if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
          res.destroy();
          finishErr(new PreviewTooLargeError());
          return;
        }

        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > maxBytes) {
            res.destroy();
            finishErr(new PreviewTooLargeError());
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({
            status,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
        res.on('error', () => finishErr(new PreviewFetchError()));
      },
    );

    const timer = setTimeout(() => {
      req.destroy();
      finishErr(new PreviewTimeoutError());
    }, remainingMs);

    req.on('error', () => finishErr(new PreviewFetchError()));
    req.end();
  });
}

async function safeFetchBuffer(
  rawUrl: string,
  opts: {
    timeoutMs: number;
    maxBytes: number;
    maxRedirects: number;
    allowedMimes: Set<string>;
    acceptHeader: string;
    httpsOnly: boolean;
  },
): Promise<{ finalUrl: string; body: Buffer }> {
  const deadline = Date.now() + opts.timeoutMs;
  let current = validatePreviewUrl(rawUrl);
  if (opts.httpsOnly && current.protocol !== 'https:' && !isAllowedTestOrigin(current)) {
    throw new InvalidPreviewUrlError('only https URLs are allowed');
  }

  for (let hop = 0; hop <= opts.maxRedirects; hop++) {
    const resolved = await resolveSafeAddress(current, deadline - Date.now());
    const res = await fetchOnce(
      current,
      resolved,
      deadline - Date.now(),
      opts.maxBytes,
      opts.allowedMimes,
      opts.acceptHeader,
    );

    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      if (hop === opts.maxRedirects) {
        throw new PreviewFetchError('too many redirects');
      }
      let nextUrl: URL;
      try {
        nextUrl = new URL(res.headers.location, current);
      } catch {
        throw new PreviewFetchError('invalid redirect URL');
      }
      try {
        current = validatePreviewUrl(nextUrl.toString());
      } catch {
        throw new PreviewFetchError('invalid redirect URL');
      }
      if (opts.httpsOnly && current.protocol !== 'https:' && !isAllowedTestOrigin(current)) {
        throw new SsrfBlockedError('redirect to non-https URL is not allowed');
      }
      continue;
    }

    if (res.status < 200 || res.status >= 400) {
      throw new PreviewFetchError(`upstream returned HTTP ${res.status}`);
    }

    return { finalUrl: current.toString(), body: res.body };
  }

  throw new PreviewFetchError('too many redirects');
}

export async function safeFetchHtml(
  rawUrl: string,
  opts: { timeoutMs?: number; maxBytes?: number; maxRedirects?: number } = {},
): Promise<{ finalUrl: string; html: string }> {
  const { finalUrl, body } = await safeFetchBuffer(rawUrl, {
    timeoutMs: opts.timeoutMs ?? TOTAL_TIMEOUT_MS,
    maxBytes: opts.maxBytes ?? MAX_BODY_BYTES,
    maxRedirects: opts.maxRedirects ?? MAX_REDIRECTS,
    allowedMimes: HTML_MIMES,
    acceptHeader: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1',
    httpsOnly: false,
  });
  return { finalUrl, html: body.toString('utf8') };
}

export async function safeFetchPreviewImage(
  rawUrl: string,
  remainingMs: number,
  maxBytes = MAX_BODY_BYTES,
): Promise<Buffer> {
  const { body } = await safeFetchBuffer(rawUrl, {
    timeoutMs: remainingMs,
    maxBytes,
    maxRedirects: MAX_REDIRECTS,
    allowedMimes: IMAGE_MIMES,
    acceptHeader: 'image/png,image/jpeg,image/gif,image/webp;q=0.9,*/*;q=0.1',
    httpsOnly: true,
  });
  return body;
}
