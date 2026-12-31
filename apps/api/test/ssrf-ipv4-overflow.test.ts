// Pure unit test (no database): IPv4 literal parts too large for a safe integer are rejected in every notation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseIpv4Literal } from '../src/webhooks/ssrf.ts';

test('parseIpv4Literal rejects hex, octal and decimal parts that overflow a safe integer', () => {
  assert.equal(parseIpv4Literal('0xffffffffffffffffffff'), null);
  assert.equal(parseIpv4Literal('07777777777777777777777'), null);
  assert.equal(parseIpv4Literal('99999999999999999999'), null);
});

test('parseIpv4Literal still accepts a normal hex, octal and decimal single-number literal', () => {
  assert.equal(parseIpv4Literal('0x7f000001'), 2130706433);
  assert.equal(parseIpv4Literal('017700000001'), 2130706433);
  assert.equal(parseIpv4Literal('2130706433'), 2130706433);
});
