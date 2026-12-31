// Pure tests (no database): address forms the webhook guard must refuse, and the migrator command entry point.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isBlockedIp, parseIpv4Literal, parseIpv6Groups } from '../src/webhooks/ssrf.ts';

test('webhook guard: bracketed, translated, plain and unreadable addresses', () => {
  assert.deepEqual(parseIpv6Groups('[::1]'), parseIpv6Groups('::1'));
  assert.equal(parseIpv4Literal('1.2.65536'), null);
  assert.equal(parseIpv4Literal('256.1.1.1'), null);
  // IPv4-translated IPv6 (::ffff:0:0:0/96) is judged by the IPv4 address inside it.
  assert.equal(isBlockedIp('::ffff:0:127.0.0.1'), true);
  assert.equal(isBlockedIp('::ffff:0:8.8.8.8'), false);
  assert.equal(isBlockedIp('127.0.0.1'), true);
  assert.equal(isBlockedIp('8.8.8.8'), false);
  assert.equal(isBlockedIp(''), true);
  assert.equal(isBlockedIp('not-an-address'), true);
});

test('notion-migrate-cli: run without arguments prints usage and exits 2', () => {
  const script = fileURLToPath(new URL('../scripts/notion-migrate-cli.ts', import.meta.url));
  const run = spawnSync(process.execPath, [script], { encoding: 'utf8' });
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /usage: notion-migrate-cli/);
});

test('migrator types module holds types only', async () => {
  const types = await import('../src/migrate/types.ts');
  assert.deepEqual(Object.keys(types), []);
});
