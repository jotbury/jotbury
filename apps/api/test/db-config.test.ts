// Pure unit test (no database): connection settings resolved from the environment.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveDbConfig, WORKER_PLACEHOLDER_URL } from '../src/db-config.ts';

test('test mode with no URLs falls back to the local test database for all three roles', () => {
  const c = resolveDbConfig({ NODE_ENV: 'test' });
  assert.equal(c.appUrl, 'postgresql://notion_test_user@127.0.0.1:5432/notion_test');
  assert.equal(c.authUrl, 'postgresql://notion_auth_user@127.0.0.1:5432/notion_test');
  assert.equal(c.workerUrl, 'postgresql://notion_worker_user@127.0.0.1:5432/notion_test');
  assert.equal(c.workerClientUrl, c.workerUrl);
  assert.deepEqual(c.prismaLog, []);
});

test('configured URLs win over the test defaults', () => {
  const c = resolveDbConfig({
    NODE_ENV: 'test',
    APP_DATABASE_URL: 'postgresql://a/x',
    AUTH_DATABASE_URL: 'postgresql://b/x',
    WORKER_DATABASE_URL: 'postgresql://c/x',
  });
  assert.deepEqual([c.appUrl, c.authUrl, c.workerUrl, c.workerClientUrl], ['postgresql://a/x', 'postgresql://b/x', 'postgresql://c/x', 'postgresql://c/x']);
});

test('outside test mode nothing is defaulted and the worker client gets the never-queried placeholder', () => {
  const c = resolveDbConfig({ NODE_ENV: 'production', APP_DATABASE_URL: 'postgresql://a/x' });
  assert.equal(c.appUrl, 'postgresql://a/x');
  assert.equal(c.authUrl, undefined);
  assert.equal(c.workerUrl, undefined);
  assert.equal(c.workerClientUrl, WORKER_PLACEHOLDER_URL);
  assert.equal(resolveDbConfig({}).appUrl, undefined);
});

test('PRISMA_LOG turns on warn and error logging', () => {
  assert.deepEqual(resolveDbConfig({ PRISMA_LOG: '1' }).prismaLog, ['warn', 'error']);
  assert.deepEqual(resolveDbConfig({ PRISMA_LOG: '' }).prismaLog, []);
  assert.deepEqual(resolveDbConfig({}).prismaLog, []);
});
