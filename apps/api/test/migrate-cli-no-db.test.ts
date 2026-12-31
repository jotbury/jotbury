import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('export CLI starts with no database settings', () => {
  const script = fileURLToPath(new URL('../scripts/notion-migrate-cli.ts', import.meta.url));
  const env = { PATH: process.env.PATH ?? '' };
  const run = spawnSync(process.execPath, [script, 'export', '--out', 'unused'], { env, encoding: 'utf8' });
  assert.doesNotMatch(run.stderr, /PrismaClient/);
  assert.match(run.stdout + run.stderr, /NOTION_TOKEN/);
  assert.equal(run.status, 1);
});
