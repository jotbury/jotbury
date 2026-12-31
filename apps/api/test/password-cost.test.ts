// The tests hash passwords with little work (test/helpers/cheap-passwords.mjs). These check what the app itself does,
// each in a process of its own that is started the way the app is: without that helper.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const API_DIR = path.join(import.meta.dirname, '..');
const run = promisify(execFile);

/** Runs `code` in a new process, with NODE_ENV as given and nothing preloaded, and answers what it printed. */
async function printed(code: string, nodeEnv: string, ...flags: string[]): Promise<string> {
  const env = { ...process.env, NODE_ENV: nodeEnv, NODE_OPTIONS: '' };
  const { stdout } = await run(process.execPath, [...flags, '--input-type=module', '-e', code], { cwd: API_DIR, env });
  return stdout.trim();
}

const HASH = `import { hashPassword, verifyPassword } from './src/auth/password.ts';
const hash = await hashPassword('some words');
console.log(JSON.stringify([hash, await verifyPassword(hash, 'some words'), await verifyPassword(hash, 'other words')]));`;

test('the app hashes a password with 64 MB, three rounds and four threads, as much work as for an email nobody has', async () => {
  for (const nodeEnv of ['production', 'test']) {
    const [hash, right, wrong] = JSON.parse(await printed(HASH, nodeEnv)) as [string, boolean, boolean];
    assert.match(hash, /^\$argon2id\$v=19\$m=65536,t=3,p=4\$/, nodeEnv);
    assert.deepEqual([right, wrong], [true, false]);
    // Sign-in with an unknown email checks a fixed hash: were its cost another one, the time would tell who has an account.
    const service = readFileSync(path.join(API_DIR, 'src/auth/service.ts'), 'utf8');
    const fixed = /DUMMY_PASSWORD_HASH =\s*'([^']+)'/.exec(service)![1];
    assert.equal(fixed.split('$').slice(0, 4).join('$'), hash.split('$').slice(0, 4).join('$'));
  }
});

test('the helper that makes hashing cheap refuses to run outside tests, and only the test script names it', async () => {
  const helper = './test/helpers/cheap-passwords.mjs';
  const [cheap, right, wrong] = JSON.parse(await printed(HASH, 'test', '--import', helper)) as [string, boolean, boolean];
  assert.match(cheap, /^\$argon2id\$v=19\$m=1024,t=2,p=1\$/);
  assert.deepEqual([right, wrong], [true, false]);
  await assert.rejects(printed(HASH, 'production', '--import', helper), /for tests only/);
  const { scripts } = JSON.parse(readFileSync(path.join(API_DIR, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
  assert.deepEqual(Object.keys(scripts).filter((name) => scripts[name].includes('cheap-passwords')), ['test']);
});
