import { test as base, expect } from '@playwright/test';

// Every test is its own visitor. The API limits strangers per client address (300 requests a minute) and, for a connection
// that arrives from loopback (the Cloudflare tunnel in production, the SSH tunnel to the staging instance), takes that
// address from the CF-Connecting-IP header (apps/api/src/client-ip.ts). Without this header the whole suite is one
// visitor and, against an instance that has rate limiting on (staging does; the local NODE_ENV=test server does not),
// the later tests are answered with 429 once the suite has made 300 requests inside a minute. The address comes from
// the documentation range 203.0.113.0/24, which is never routable.
export const test = base.extend({
  extraHTTPHeaders: async ({}, use) => {
    const host = 1 + Math.floor(Math.random() * 254);
    await use({ 'cf-connecting-ip': `203.0.113.${host}` });
  },
});

export { expect };
