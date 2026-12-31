import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { pinnedLookup } from '../pinned-lookup.ts';
import { scrub } from '../log.ts';

export const MAX_URL_LENGTH = 2048;
export const MAX_RESPONSE_BYTES = 64 * 1024;
export const DELIVERY_TIMEOUT_MS = 5_000;

export class SsrfError extends Error {
  constructor(message: string) {
    super(message);
  }
}

export interface DnsAddress {
  address: string;
  family: 4 | 6;
}

export type DnsLookupFn = (hostname: string) => Promise<DnsAddress[]>;

export interface SsrfOptions {
  dnsLookup?: DnsLookupFn;
  allowLoopbackForTest?: boolean;
  /** Longer limit for non-webhook downloads (signed storage URLs exceed the webhook limit). */
  maxUrlLength?: number;
  /** WEBHOOK_ALLOW_HOSTS restricts webhook receivers only; other callers of this guard set this. */
  ignoreAllowHosts?: boolean;
}

/** Well-known non-HTTP service ports a webhook must never be pointed at. */
export const BLOCKED_TARGET_PORTS: ReadonlySet<number> = new Set([
  7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 79, 87, 95, 101, 102, 110, 111, 113, 115,
  117, 119, 123, 135, 137, 138, 139, 143, 161, 162, 179, 389, 427, 445, 465, 512, 513, 514, 515, 526, 530, 531,
  532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1080, 1433, 1521, 1723, 2049, 2181, 2375, 2376,
  3128, 3306, 3389, 4369, 5060, 5061, 5432, 5672, 5900, 5984, 6000, 6379, 6667, 8500, 9042, 9092, 9200, 9300,
  11211, 15672, 27017, 27018,
]);

function isLoopbackAllowedForTest(opts?: SsrfOptions): boolean {
  if (process.env.NODE_ENV !== 'test') return false;
  return opts?.allowLoopbackForTest === true || process.env.WEBHOOK_ALLOW_LOOPBACK_FOR_TEST === '1';
}

function parseIpv4Part(part: string): number | null {
  if (part.length === 0) return null;
  if (/^0[xX][0-9a-fA-F]+$/.test(part)) {
    const val = Number.parseInt(part.slice(2), 16);
    return Number.isSafeInteger(val) && val >= 0 ? val : null;
  }
  if (/^0[0-7]+$/.test(part)) {
    const val = Number.parseInt(part, 8);
    return Number.isSafeInteger(val) && val >= 0 ? val : null;
  }
  if (/^(0|[1-9][0-9]*)$/.test(part)) {
    const val = Number.parseInt(part, 10);
    return Number.isSafeInteger(val) && val >= 0 ? val : null;
  }
  return null;
}

/**
 * Parse an IPv4 literal in dotted-quad, shortened (127.1), decimal (2130706433),
 * octal (0177.0.0.1), or hex (0x7f000001) notation into a 32-bit unsigned integer.
 * Returns null if the input is not an IPv4 literal.
 */
export function parseIpv4Literal(input: string): number | null {
  const s = input.trim();
  if (s.length === 0 || s.length > 64) return null;
  const parts = s.split('.');
  if (parts.length < 1 || parts.length > 4) return null;

  const nums: number[] = [];
  for (const part of parts) {
    const n = parseIpv4Part(part);
    if (n === null) return null;
    nums.push(n);
  }

  if (nums.length === 1) {
    if (nums[0] > 0xffffffff) return null;
    return nums[0] >>> 0;
  }
  if (nums.length === 2) {
    if (nums[0] > 0xff || nums[1] > 0xffffff) return null;
    return ((nums[0] << 24) | nums[1]) >>> 0;
  }
  if (nums.length === 3) {
    if (nums[0] > 0xff || nums[1] > 0xff || nums[2] > 0xffff) return null;
    return ((nums[0] << 24) | (nums[1] << 16) | nums[2]) >>> 0;
  }
  if (nums[0] > 0xff || nums[1] > 0xff || nums[2] > 0xff || nums[3] > 0xff) return null;
  return ((nums[0] << 24) | (nums[1] << 16) | (nums[2] << 8) | nums[3]) >>> 0;
}

function formatIpv4(n: number): string {
  return `${(n >>> 24) & 0xff}.${(n >>> 16) & 0xff}.${(n >>> 8) & 0xff}.${n & 0xff}`;
}

function parseDottedQuadStrict(s: string): number | null {
  const parts = s.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^(0|[1-9][0-9]*)$/.test(part)) return null;
    const n = Number.parseInt(part, 10);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return ((nums[0] << 24) | (nums[1] << 16) | (nums[2] << 8) | nums[3]) >>> 0;
}

/** Parse an IPv6 literal (with optional brackets, zone id, or embedded IPv4) into 8 16-bit groups. */
export function parseIpv6Groups(raw: string): Uint16Array | null {
  let s = raw.trim().toLowerCase();
  if (s.startsWith('[') && s.endsWith(']')) {
    s = s.slice(1, -1);
  }
  const zoneIdx = s.indexOf('%');
  if (zoneIdx !== -1) {
    s = s.slice(0, zoneIdx);
  }
  if (!s.includes(':')) return null;

  // Handle embedded dotted-quad IPv4 suffix (e.g. ::ffff:127.0.0.1).
  const lastColon = s.lastIndexOf(':');
  const tail = s.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseDottedQuadStrict(tail);
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    s = `${s.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const dblParts = s.split('::');
  if (dblParts.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (side === '') return [];
    const segs = side.split(':');
    const out: number[] = [];
    for (const seg of segs) {
      if (!/^[0-9a-f]{1,4}$/.test(seg)) return null;
      out.push(Number.parseInt(seg, 16));
    }
    return out;
  };

  if (dblParts.length === 1) {
    const groups = parseSide(dblParts[0]);
    if (!groups || groups.length !== 8) return null;
    return Uint16Array.from(groups);
  }

  const left = parseSide(dblParts[0]);
  const right = parseSide(dblParts[1]);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;

  const out = new Uint16Array(8);
  for (let i = 0; i < left.length; i++) out[i] = left[i];
  for (let i = 0; i < right.length; i++) out[left.length + missing + i] = right[i];
  return out;
}

function isBlockedIpv4Number(n: number, allowLoopback: boolean): boolean {
  const first = (n >>> 24) & 0xff;
  // 127.0.0.0/8 (loopback)
  if (first === 127) return !allowLoopback;
  // 0.0.0.0/8 (unspecified / "this network")
  if (first === 0) return true;
  // 10.0.0.0/8 (RFC 1918 private)
  if (first === 10) return true;
  // 100.64.0.0/10 (RFC 6598 CGNAT)
  if (((n & 0xffc00000) >>> 0) === 0x64400000) return true;
  // 169.254.0.0/16 (link-local + cloud metadata 169.254.169.254)
  if (((n >>> 16) & 0xffff) === 0xa9fe) return true;
  // 172.16.0.0/12 (RFC 1918 private)
  if (((n & 0xfff00000) >>> 0) === 0xac100000) return true;
  // 192.0.0.0/24 (IETF protocol assignments)
  if (((n >>> 8) & 0xffffff) === 0xc00000) return true;
  // 192.0.2.0/24 (TEST-NET-1)
  if (((n >>> 8) & 0xffffff) === 0xc00002) return true;
  // 192.168.0.0/16 (RFC 1918 private)
  if (((n >>> 16) & 0xffff) === 0xc0a8) return true;
  // 198.18.0.0/15 (benchmarking)
  if (((n & 0xfffe0000) >>> 0) === 0xc6120000) return true;
  // 198.51.100.0/24 (TEST-NET-2)
  if (((n >>> 8) & 0xffffff) === 0xc63364) return true;
  // 203.0.113.0/24 (TEST-NET-3)
  if (((n >>> 8) & 0xffffff) === 0xcb0071) return true;
  // 224.0.0.0/4 (multicast) and 240.0.0.0/4 (reserved + 255.255.255.255 broadcast)
  if ((n >>> 28) >= 0xe) return true;
  return false;
}

function isBlockedIpv6Groups(g: Uint16Array, allowLoopback: boolean): boolean {
  const allZeroPrefix6 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
  // ::/128 (unspecified)
  if (allZeroPrefix6 && g[6] === 0 && g[7] === 0) return true;
  // ::1/128 (loopback)
  if (allZeroPrefix6 && g[6] === 0 && g[7] === 1) return !allowLoopback;
  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    const v4 = ((g[6] << 16) | g[7]) >>> 0;
    return isBlockedIpv4Number(v4, allowLoopback);
  }
  // ::ffff:0:0:0/96 (IPv4-translated IPv6)
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
    const v4 = ((g[6] << 16) | g[7]) >>> 0;
    return isBlockedIpv4Number(v4, allowLoopback);
  }
  // ::/96 (deprecated IPv4-compatible IPv6)
  if (allZeroPrefix6) {
    const v4 = ((g[6] << 16) | g[7]) >>> 0;
    return isBlockedIpv4Number(v4, allowLoopback);
  }
  // 64:ff9b::/96 and 64:ff9b:1::/48 (NAT64)
  if (g[0] === 0x0064 && g[1] === 0xff9b) {
    if ((g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) || g[2] === 0x0001) {
      return true;
    }
  }
  // 100::/64 (discard-only)
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
  // 2001::/32 (Teredo) and 2001:db8::/32 (documentation)
  if (g[0] === 0x2001 && (g[1] === 0 || g[1] === 0x0db8)) return true;
  // 2002::/16 (6to4)
  if (g[0] === 0x2002) return true;
  // fc00::/7 (Unique Local Address / private IPv6, includes fd00:ec2::254 AWS metadata)
  if ((g[0] & 0xfe00) === 0xfc00) return true;
  // fe80::/10 (link-local)
  if ((g[0] & 0xffc0) === 0xfe80) return true;
  // fec0::/10 (deprecated site-local)
  if ((g[0] & 0xffc0) === 0xfec0) return true;
  // ff00::/8 (multicast)
  if ((g[0] & 0xff00) === 0xff00) return true;
  return false;
}

/**
 * Check whether an IP string (IPv4 including decimal/octal/hex/shortened literals,
 * or IPv6 including IPv4-mapped forms) belongs to any blocked range.
 */
export function isBlockedIp(ip: string, allowLoopback = false): boolean {
  const trimmed = ip.trim();
  if (trimmed.length === 0) return true;

  const v6 = parseIpv6Groups(trimmed);
  if (v6 !== null) {
    return isBlockedIpv6Groups(v6, allowLoopback);
  }

  const v4 = parseIpv4Literal(trimmed);
  if (v4 !== null) {
    return isBlockedIpv4Number(v4, allowLoopback);
  }

  // Unparseable IP-like string fails closed.
  return true;
}

function getAllowedHosts(): string[] | null {
  const raw = process.env.WEBHOOK_ALLOW_HOSTS;
  if (!raw || raw.trim() === '') return null;
  const hosts = raw
    .split(',')
    .map((h) => h.trim().toLowerCase().replace(/\.$/, ''))
    .filter(Boolean);
  return hosts.length > 0 ? hosts : null;
}

function matchesAllowedHost(hostname: string, allowList: string[]): boolean {
  for (const entry of allowList) {
    if (entry.startsWith('*.')) {
      const suffix = entry.slice(1); // '.example.com'
      if (hostname.endsWith(suffix) && hostname.length > suffix.length) {
        return true;
      }
    } else if (hostname === entry) {
      return true;
    }
  }
  return false;
}

function stripBrackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

async function defaultDnsLookup(hostname: string): Promise<DnsAddress[]> {
  const results = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return results.map((r) => ({
    address: r.address,
    family: r.family === 6 ? 6 : 4,
  }));
}

export interface ResolvedWebhookTarget {
  url: URL;
  pinnedAddress: string;
  pinnedFamily: 4 | 6;
}

/**
 * Validate a webhook URL and resolve + verify its target IP addresses against SSRF rules.
 * Checks protocol (https only unless WEBHOOK_ALLOW_HTTP=1), optional WEBHOOK_ALLOW_HOSTS,
 * literal IP forms (decimal/octal/hex/IPv6/IPv4-mapped), and DNS resolution.
 */
export async function resolveAndValidateTarget(
  rawUrl: string,
  opts?: SsrfOptions,
): Promise<ResolvedWebhookTarget> {
  const maxLength = opts?.maxUrlLength ?? MAX_URL_LENGTH;
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > maxLength) {
    throw new SsrfError(`webhook URL must be between 1 and ${maxLength} characters`);
  }
  if (/[\x00-\x1f\x7f\s]/.test(rawUrl)) {
    throw new SsrfError('webhook URL contains invalid characters');
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SsrfError('invalid webhook URL');
  }

  const allowHttp = process.env.WEBHOOK_ALLOW_HTTP === '1';
  if (parsed.protocol !== 'https:' && !(allowHttp && parsed.protocol === 'http:')) {
    throw new SsrfError('webhook URL must use https');
  }

  if (parsed.username !== '' || parsed.password !== '') {
    throw new SsrfError('webhook URL must not contain credentials');
  }

  // Port policy. The URL parser drops a scheme-default port, so '' means 443 (https) or 80 (http).
  // Well-known non-web service ports are refused always (SSH, SMTP, Redis, databases, ...), even in
  // test mode. Outside WEBHOOK_ALLOW_HTTP=1 only 443 and 8443 are reachable; with it (dev/test), any
  // other non-denied port is allowed so local receivers on ephemeral ports work.
  if (parsed.port !== '') {
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535 || BLOCKED_TARGET_PORTS.has(port)) {
      throw new SsrfError('webhook target port is not allowed');
    }
    if (!allowHttp && port !== 443 && port !== 8443) {
      throw new SsrfError('webhook target port is not allowed');
    }
  }

  const normalizedHost = stripBrackets(parsed.hostname.toLowerCase()).replace(/\.$/, '');
  if (!normalizedHost) {
    throw new SsrfError('webhook URL must include a hostname');
  }

  const allowLoopback = isLoopbackAllowedForTest(opts);

  if (
    !allowLoopback &&
    (normalizedHost === 'localhost' ||
      normalizedHost.endsWith('.localhost') ||
      normalizedHost === 'metadata.google.internal' ||
      normalizedHost === 'metadata')
  ) {
    throw new SsrfError('webhook target host is not allowed');
  }

  const allowList = opts?.ignoreAllowHosts ? null : getAllowedHosts();
  if (allowList && !matchesAllowedHost(normalizedHost, allowList)) {
    throw new SsrfError('webhook target host is not in WEBHOOK_ALLOW_HOSTS');
  }

  // Direct IPv6 literal check.
  const v6 = parseIpv6Groups(normalizedHost);
  if (v6 !== null) {
    if (isBlockedIpv6Groups(v6, allowLoopback)) {
      throw new SsrfError('webhook target IP is in a blocked range');
    }
    return { url: parsed, pinnedAddress: normalizedHost, pinnedFamily: 6 };
  }

  // Direct IPv4 literal check (covers dotted-quad, decimal, octal, hex, shortened).
  const v4 = parseIpv4Literal(normalizedHost);
  if (v4 !== null) {
    if (isBlockedIpv4Number(v4, allowLoopback)) {
      throw new SsrfError('webhook target IP is in a blocked range');
    }
    return { url: parsed, pinnedAddress: formatIpv4(v4), pinnedFamily: 4 };
  }

  // Hostname: resolve DNS ourselves and reject if ANY returned address is blocked.
  const lookupFn = opts?.dnsLookup ?? defaultDnsLookup;
  let addresses: DnsAddress[];
  try {
    addresses = await lookupFn(normalizedHost);
  } catch {
    throw new SsrfError('webhook target hostname could not be resolved');
  }

  if (!addresses || addresses.length === 0) {
    throw new SsrfError('webhook target hostname resolved to no addresses');
  }

  for (const addr of addresses) {
    if (isBlockedIp(addr.address, allowLoopback)) {
      throw new SsrfError('webhook target resolved to a blocked IP range');
    }
  }

  const chosen = addresses[0];
  return {
    url: parsed,
    pinnedAddress: chosen.address,
    pinnedFamily: chosen.family,
  };
}

/** Validate a webhook URL on create/update without performing a network request. */
export async function validateWebhookUrl(rawUrl: string, opts?: SsrfOptions): Promise<void> {
  await resolveAndValidateTarget(rawUrl, opts);
}

export interface DeliveryHttpRequest {
  url: string;
  body: string;
  headers: Record<string, string>;
  timeoutMs?: number;
  ssrfOptions?: SsrfOptions;
}

export interface DeliveryHttpResult {
  ok: boolean;
  statusCode: number | null;
  error: string | null;
}

/**
 * Send a single outbound webhook POST request with full SSRF protection:
 * - Resolves DNS and validates all IPs right before connecting.
 * - Pins the validated IP in the socket lookup callback (prevents DNS rebinding).
 * - Never follows HTTP redirects (3xx is treated as failure).
 * - Enforces a strict timeout (default 5s).
 * - Caps response body read at 64 KB and scrubs any error to a single line.
 */
export async function deliverHttpRequest(req: DeliveryHttpRequest): Promise<DeliveryHttpResult> {
  let target: ResolvedWebhookTarget;
  try {
    target = await resolveAndValidateTarget(req.url, req.ssrfOptions);
  } catch (err) {
    return {
      ok: false,
      statusCode: null,
      error: scrub(err instanceof Error ? err.message : 'ssrf check failed', 200),
    };
  }

  const timeoutMs = req.timeoutMs ?? DELIVERY_TIMEOUT_MS;
  const isHttps = target.url.protocol === 'https:';
  const port = target.url.port ? Number(target.url.port) : isHttps ? 443 : 80;
  const bodyBuf = Buffer.from(req.body, 'utf8');
  const rawHost = stripBrackets(target.url.hostname);

  return new Promise<DeliveryHttpResult>((resolve) => {
    let settled = false;
    const finish = (result: DeliveryHttpResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      resolve(result);
    };

    const requestOpts: https.RequestOptions = {
      protocol: target.url.protocol,
      hostname: rawHost,
      port,
      path: `${target.url.pathname}${target.url.search}`,
      method: 'POST',
      headers: {
        ...req.headers,
        'Content-Length': String(bodyBuf.length),
      },
      timeout: timeoutMs,
      lookup: pinnedLookup(target.pinnedAddress, target.pinnedFamily),
      ...(isHttps && net.isIP(rawHost) === 0 ? { servername: rawHost } : {}),
    };

    const clientReq = (isHttps ? https : http).request(requestOpts, (res) => {
      const statusCode = res.statusCode ?? null;

      // Never follow redirects.
      if (statusCode !== null && statusCode >= 300 && statusCode < 400) {
        res.destroy();
        finish({
          ok: false,
          statusCode,
          error: `redirect rejected (HTTP ${statusCode})`,
        });
        return;
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;

      res.on('data', (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (totalBytes < MAX_RESPONSE_BYTES) {
          const remaining = MAX_RESPONSE_BYTES - totalBytes;
          chunks.push(buf.length <= remaining ? buf : buf.subarray(0, remaining));
        }
        totalBytes += buf.length;
        if (totalBytes >= MAX_RESPONSE_BYTES) {
          res.destroy();
        }
      });

      const onComplete = () => {
        if (statusCode !== null && statusCode >= 200 && statusCode < 300) {
          finish({ ok: true, statusCode, error: null });
          return;
        }
        const bodyText = Buffer.concat(chunks).toString('utf8');
        const scrubbedLine = scrub(bodyText, 200);
        const errMsg = scrubbedLine
          ? `HTTP ${statusCode ?? 'unknown'}: ${scrubbedLine}`
          : `HTTP ${statusCode ?? 'unknown'}`;
        finish({ ok: false, statusCode, error: errMsg });
      };

      res.on('end', onComplete);
      res.on('close', onComplete);
      res.on('error', (err) => {
        finish({
          ok: false,
          statusCode,
          error: scrub(err.message || 'response error', 200),
        });
      });
    });

    const hardTimer = setTimeout(() => {
      clientReq.destroy(new Error('request timed out'));
      finish({ ok: false, statusCode: null, error: 'request timed out' });
    }, timeoutMs);
    hardTimer.unref();

    clientReq.on('timeout', () => {
      clientReq.destroy(new Error('request timed out'));
      finish({ ok: false, statusCode: null, error: 'request timed out' });
    });

    clientReq.on('error', (err) => {
      finish({
        ok: false,
        statusCode: null,
        error: scrub(err.message || 'network error', 200),
      });
    });

    clientReq.end(bodyBuf);
  });
}
