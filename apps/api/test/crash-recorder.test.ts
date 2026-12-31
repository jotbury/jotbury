import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// The recorder that watches this very run (package.json "test") is Python, and so are its tests: the pure parts and the
// launcher, on any system. A missing python3 or a skipped test fails here. The live parts: crash-recorder/linux_check.py.
test('crash recorder: pure parts and launcher', () => {
  const file = fileURLToPath(new URL('./crash-recorder/recorder_test.py', import.meta.url));
  const run = spawnSync('python3', ['-B', file], { encoding: 'utf8' });
  assert.match(run.error?.message ?? run.stderr, /^Ran \d+ tests in .*\n\nOK\n$/m);
  assert.equal(run.status, 0);
});
