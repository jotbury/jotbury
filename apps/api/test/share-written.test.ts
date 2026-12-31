// The counter of what is written through one public link in a minute (src/share/written.ts), without a server or a database.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { countWritten, linksCounted } from '../src/share/written.ts';

const MB = 1_000_000;
const taken = (r: ReturnType<typeof countWritten>) => 'takeBack' in r;

test('30 MB in the minute that begins with the first save, then the seconds until it is over', () => {
  const link = randomUUID();
  for (let i = 0; i < 30; i++) assert.ok(taken(countWritten(link, MB, 1000 + i)));
  assert.deepEqual(countWritten(link, 1, 1000), { retryAfter: 60 });
  assert.deepEqual(countWritten(link, 1, 31_500), { retryAfter: 30 });
  assert.deepEqual(countWritten(link, 1, 60_999), { retryAfter: 1 });
  assert.ok(taken(countWritten(link, 30 * MB, 61_000)), 'the next minute has the full amount');
  assert.deepEqual(countWritten(link, 1, 61_000), { retryAfter: 60 });
  assert.ok(taken(countWritten(randomUUID(), MB, 61_000)), 'another link has its own');
});

test('a save that was not stored is taken back, in its own minute only', () => {
  const link = randomUUID();
  const first = countWritten(link, 20 * MB, 200_000);
  assert.ok(taken(countWritten(link, 10 * MB, 200_001)));
  assert.ok('takeBack' in first);
  first.takeBack();
  assert.ok(taken(countWritten(link, 20 * MB, 200_002)));
  assert.ok(!taken(countWritten(link, 1, 200_003)));

  const late = countWritten(link, 30 * MB, 260_000);
  assert.ok(taken(countWritten(link, 30 * MB, 320_000)));
  assert.ok('takeBack' in late);
  late.takeBack();
  assert.ok(!taken(countWritten(link, 1, 320_001)), 'what was taken back belonged to the minute before');
});

test('only links that were written through in the last minute are remembered, and none that does not exist', () => {
  for (let i = 0; i < 1000; i++) countWritten(randomUUID(), 1, 500_000 + i);
  assert.equal(linksCounted(), 1000);
  for (let i = 0; i < 1000; i++) {
    const r = countWritten(`no such link ${i}`, MB, 501_000);
    assert.ok('takeBack' in r);
    r.takeBack();
  }
  assert.equal(linksCounted(), 1000);
  countWritten(randomUUID(), 1, 560_499);
  assert.equal(linksCounted(), 501, 'the first 500 minutes are over');
  countWritten(randomUUID(), 1, 700_000);
  assert.equal(linksCounted(), 1);
});
