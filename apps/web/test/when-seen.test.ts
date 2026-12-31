import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { whenSeen } from '../src/when-seen.ts';

const page = Object.assign(new EventTarget(), { hidden: false });
Object.assign(globalThis, { document: page });
const show = (hidden: boolean) => {
  page.hidden = hidden;
  page.dispatchEvent(new Event('visibilitychange'));
};
let log: string[];
const run = () => {
  log.push('run');
  return () => void log.push('end');
};
beforeEach(() => {
  log = [];
  page.hidden = false;
});

test('a tab that can be seen asks at once', () => {
  const stop = whenSeen(run);
  show(true);
  show(false);
  assert.deepEqual(log, ['run']);
  stop();
  assert.deepEqual(log, ['run', 'end']);
});

test('a tab in the background asks when it is looked at, and only the first time', () => {
  page.hidden = true;
  const stop = whenSeen(run);
  show(true);
  assert.deepEqual(log, []);
  show(false);
  show(true);
  show(false);
  assert.deepEqual(log, ['run']);
  stop();
  assert.deepEqual(log, ['run', 'end']);
});

test('a tab that has gone on to another page before it was looked at does not ask', () => {
  page.hidden = true;
  whenSeen(run)();
  show(false);
  assert.deepEqual(log, []);
});
