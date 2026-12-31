import { BlockList, isIP } from 'node:net';
import { normalizeIP } from '@fastify/rate-limit';
import type { FastifyRequest } from 'fastify';

export type ClientIpRequest = Pick<FastifyRequest, 'ip' | 'headers'> & {
  socket?: { remoteAddress?: string } | null;
};

function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

/** Loopback and private addresses, where a reverse proxy of ours can stand. An IPv4 rule holds for its IPv6 form, too. */
const NEAR = new BlockList();
for (const [net, bits] of [['127.0.0.0', 8], ['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16]] as const) NEAR.addSubnet(net, bits);
NEAR.addAddress('::1', 'ipv6');
NEAR.addSubnet('fc00::', 7, 'ipv6');

/**
 * The address that the outermost of our `hops` proxies was called from: each proxy adds one at the right of
 * X-Forwarded-For. What stands further left is whatever the visitor wrote, so it is never looked at.
 */
function forwardedFor(req: ClientIpRequest, hops: number): string | undefined {
  const peer = req.socket?.remoteAddress ?? '';
  const header = req.headers['x-forwarded-for'];
  if (!header || !isIP(peer) || !NEAR.check(peer, isIP(peer) === 6 ? 'ipv6' : 'ipv4')) return undefined;
  let rest = Array.isArray(header) ? header.join(',') : header;
  for (let i = 1; i < hops; i++) {
    const comma = rest.lastIndexOf(',');
    if (comma < 0) return undefined;
    rest = rest.slice(0, comma);
  }
  const entry = rest.slice(rest.lastIndexOf(',') + 1).trim();
  return isIP(entry) ? entry : undefined;
}

/** JOTBURY_PROXY_HOPS as a number, 0 when it is not in use. */
export function proxyHops(): number {
  const hops = process.env.JOTBURY_PROXY_HOPS ?? '';
  return /^[1-5]$/.test(hops) ? Number(hops) : 0;
}

/**
 * Resolve the effective client IP for access logs and rate limiting.
 *
 * Behind cloudflared every request arrives from loopback, so req.ip is 127.0.0.1 for all
 * visitors. Trust CF-Connecting-IP ONLY when the TCP peer is loopback AND the header value
 * parses as a valid IPv4 or IPv6 address; otherwise ignore the header and return req.ip.
 *
 * With JOTBURY_PROXY_HOPS (1 to 5: how many reverse proxies stand in front, as with the app in Docker) the address comes
 * from X-Forwarded-For instead, see forwardedFor, and CF-Connecting-IP is not read.
 */
export function getClientIp(req: ClientIpRequest): string {
  const hops = proxyHops();
  if (hops) return forwardedFor(req, hops) ?? req.ip;
  if (isLoopbackAddress(req.socket?.remoteAddress)) {
    const cf = req.headers['cf-connecting-ip'];
    if (typeof cf === 'string') {
      const candidate = cf.trim();
      if (candidate.length > 0 && isIP(candidate) !== 0) {
        return candidate;
      }
    }
  }
  return req.ip;
}

/** The address in one spelling, and IPv4 written as IPv6 as that IPv4 address. What is no address stays the text it is. */
export const sameAddress = (ip: string): string => (isIP(ip) === 0 ? ip : normalizeIP(ip, 128));

/**
 * Who shares an address: for IPv4 the address, as a household or office has one of them; for IPv6 the first 64 bits, which
 * is what they get there, with 2^64 addresses to use one after the other.
 */
export const sameNetwork = (ip: string): string => (isIP(ip) === 0 ? ip : normalizeIP(ip, 64));
