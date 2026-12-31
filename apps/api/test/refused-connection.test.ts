// The network refuses a connection in the same moment (no way to the address). That must end as the ordinary error of
// whoever fetches, and never end the server. Each case is a process of its own, because the fault ended the process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { pinnedLookup } from '../src/pinned-lookup.ts';

const child = fileURLToPath(new URL('./helpers/refused-connection.ts', import.meta.url));

function refused(what: string, url: string, address = '1.1.1.1') {
  const { status, stdout, stderr } = spawnSync(process.execPath, ['--max-old-space-size=256', child, what, url], {
    env: { ...process.env, NODE_ENV: 'test', WEBHOOK_ALLOW_HTTP: '1', REFUSED_ADDRESS: address },
    encoding: 'utf8',
    timeout: 20_000,
    killSignal: 'SIGKILL',
  });
  assert.equal(status, 0, `the process ended: ${stderr.slice(0, 600)}`);
  return JSON.parse(stdout.trim().split('\n').at(-1)!);
}

const preview = { error: 'Error', constructor: 'PreviewFetchError', message: 'failed to fetch target page' };
const image = { error: 'RemoteImageError', constructor: 'RemoteImageError', code: 'fetch_failed', message: 'Image download failed' };
const webhook = (at: string) => ({ value: { ok: false, statusCode: null, error: `connect ENETUNREACH ${at}` } });

// An http image can only come from an address, never from a name, and only in tests.
const CASES: Array<[what: string, url: string, address: string, port: number, ended: unknown]> = [
  ['preview', 'https://preview.example/', '1.1.1.1', 443, preview],
  ['preview', 'http://preview.example/', '1.1.1.1', 80, preview],
  ['preview', 'https://preview6.example/', '2606:4700::1111', 443, preview],
  ['image', 'https://image.example/a.png', '1.1.1.1', 443, image],
  ['image', 'http://1.1.1.1/a.png', '1.1.1.1', 80, image],
  ['image', 'https://image6.example/a.png', '2606:4700::1111', 443, image],
  ['webhook', 'https://hook.example/', '1.1.1.1', 443, webhook('1.1.1.1:443')],
  ['webhook', 'http://hook.example/', '1.1.1.1', 80, webhook('1.1.1.1:80')],
  ['webhook', 'https://hook6.example/', '2606:4700::1111', 443, webhook('2606:4700::1111:443')],
];
for (const [what, url, address, port, ended] of CASES) {
  test(`${what} ${url} refused at once (${address}): its ordinary error, one attempt at the checked address, no time limit left`, () => {
    const result = refused(what, url, address);
    assert.deepEqual(result.ended, ended);
    assert.deepEqual(result.connects, [`${address} ${port}`]);
    assert.ok(result.limits > 0, 'the time limit was seen');
    assert.equal(result.running, 0, 'time limits still running');
  });
}

test('the checked address is given a moment later, once, in the form that is asked for', async () => {
  const lookup = pinnedLookup('2606:4700::1111', 6);
  for (const [options, expected] of [
    [{}, [null, '2606:4700::1111', 6]],
    [{ all: true }, [null, [{ address: '2606:4700::1111', family: 6 }]]],
  ] as const) {
    const answers: unknown[] = [];
    lookup('another.example', options, (...answer) => answers.push(answer));
    assert.equal(answers.length, 0, 'not in the same moment');
    await new Promise(setImmediate);
    assert.deepEqual(answers, [expected]);
  }
});
