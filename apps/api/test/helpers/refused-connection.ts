/**
 * Run as a process of its own by refused-connection.test.ts: <preview|image|webhook> <url>.
 * The network refuses every connection in the same moment, as when there is no way to the address. Nothing leaves the
 * machine: the connect call of Node's own sockets is replaced. Prints how the function ended, as one line of JSON.
 * `node --test` starts every file under test/, this one without arguments: then it does nothing.
 */
import dns from 'node:dns/promises';

const [what, url] = process.argv.slice(2);
type Internal = { binding(name: string): unknown };
const { TCP } = (process as never as Internal).binding('tcp_wrap') as { TCP: { prototype: Record<string, unknown> } };
const { UV_ENETUNREACH } = (process as never as Internal).binding('uv') as { UV_ENETUNREACH: number };
const connects: string[] = [];
for (const connect of ['connect', 'connect6']) {
  TCP.prototype[connect] = (_req: unknown, address: string, port: number) => {
    connects.push(`${address} ${port}`);
    return UV_ENETUNREACH;
  };
}

// Every time limit the function sets for itself; those of a second or more are its own.
const limits: Array<NodeJS.Timeout & { _destroyed?: boolean }> = [];
const { setTimeout: realSetTimeout } = globalThis;
globalThis.setTimeout = ((run: () => void, ms: number) => {
  const timer = realSetTimeout(run, ms);
  if (ms >= 1000) limits.push(timer);
  return timer;
}) as typeof setTimeout;

const address = process.env.REFUSED_ADDRESS ?? '1.1.1.1';
const answer = [{ address, family: address.includes(':') ? (6 as const) : (4 as const) }];
const dnsLookup = async () => answer;
dns.lookup = dnsLookup as never;

const run: Record<string, () => Promise<unknown>> = {
  preview: async () => (await import('../../src/linkpreview/ssrf.ts')).safeFetchHtml(url!),
  image: async () => {
    const image = await import('../../src/images/remote-fetch.ts');
    image.setRemoteDnsLookupForTest(dnsLookup);
    image.setAllowedTestImageOrigin(new URL(url!).protocol === 'http:' ? new URL(url!).origin : null);
    return image.fetchRemoteImage(url!);
  },
  webhook: async () =>
    (await import('../../src/webhooks/ssrf.ts')).deliverHttpRequest({ url: url!, body: '{}', headers: {}, ssrfOptions: { dnsLookup } }),
};

if (what) {
  const ended = await run[what]!().then(
    (value) => ({ value: JSON.parse(JSON.stringify(value).replace(/ - Local \([^)]*\)/, '')) as unknown }),
    (err: Error & { code?: string }) => ({ error: err.name, constructor: err.constructor.name, code: err.code, message: err.message }),
  );
  await new Promise((later) => realSetTimeout(later, 50)); // an error nobody listens for would end the process here
  console.log(JSON.stringify({ ended, connects, limits: limits.length, running: limits.filter((t) => !t._destroyed).length }));
}
