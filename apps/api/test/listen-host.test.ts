// Run-6 item jotbury.deploy.host-default-all-interfaces: with HOST unset the API must bind loopback, not 0.0.0.0.
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveListenHost } from '../src/listen-host.ts';

test('listen host defaults to loopback when HOST is unset', () => {
  assert.equal(resolveListenHost({}), '127.0.0.1');
});

test('listen host honours an explicit HOST', () => {
  assert.equal(resolveListenHost({ HOST: '10.0.0.5' }), '10.0.0.5');
});
