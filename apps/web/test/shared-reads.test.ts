import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createSharedReads } from '../src/shared-reads.ts';

/** What has been answered by now, so that a test in which nothing is answered fails and does not wait for ever. */
const now = (answer: Promise<unknown>) =>
  Promise.race([answer, new Promise((resolve) => void setImmediate(resolve, 'no answer'))]).catch((error: Error) => error.message);

/** A server that numbers its answers; `answer` lets the open questions have theirs. */
function server(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const reads = createSharedReads();
  const open: Array<{ resolve: (value: string) => void; reject: (error: Error) => void }> = [];
  let asked = 0;
  const ask = () => new Promise<string>((resolve, reject) => open.push({ resolve, reject }));
  return {
    reads,
    asked: () => asked,
    get: (key: string, maxAgeMs?: number, token = 'ann') =>
      reads.read(token, key, () => {
        asked += 1;
        return ask();
      }, maxAgeMs),
    answer: () => open.splice(0).forEach(({ resolve }) => resolve(`answer ${asked}`)),
    fail: () => open.splice(0).forEach(({ reject }) => reject(new Error('429'))),
    wait: (ms: number) => t.mock.timers.tick(ms),
  };
}

test('the same question at the same time is asked once, another one for itself', async (t) => {
  const { get, answer, asked } = server(t);
  const all = [get('/pages/1'), get('/pages/1'), get('/pages/2')];
  assert.equal(asked(), 2);
  answer();
  assert.deepEqual(await Promise.all(all.map(now)), ['answer 2', 'answer 2', 'answer 2']);
  void get('/pages/1');
  assert.equal(asked(), 3, 'an answer that is here is not given again, unless its age is said to do');
});

test('an answer is used again up to the age that is said to do, counted from the question', async (t) => {
  const { get, answer, asked, wait } = server(t);
  const first = get('/pages/1');
  wait(1500);
  answer();
  await now(first);
  wait(499);
  assert.equal(await now(get('/pages/1', 2000)), 'answer 1');
  wait(1);
  void get('/pages/1', 2000);
  assert.equal(asked(), 2);
});

test('a question that hangs is not waited for by those who ask later', async (t) => {
  const { get, answer, asked, wait } = server(t);
  void get('/pages/1');
  wait(1999);
  void get('/pages/1');
  assert.equal(asked(), 1);
  wait(1);
  const later = get('/pages/1');
  assert.equal(asked(), 2);
  void get('/pages/2', 30_000);
  wait(29_999);
  void get('/pages/2', 30_000);
  assert.equal(asked(), 3, 'where an older answer will do, so will one that is that late');
  answer();
  assert.equal(await now(later), 'answer 3');
});

test('a clock that is set back makes no answer young', async (t) => {
  const { get, answer, asked } = server(t);
  const first = get('/pages/1');
  answer();
  await now(first);
  t.mock.timers.setTime(500_000);
  void get('/pages/1', 2000);
  assert.equal(asked(), 2);
});

test('after something was written nothing read before is given, also when its answer is still on the way', async (t) => {
  const { get, answer, asked, reads } = server(t);
  const before = get('/pages/1');
  reads.forget();
  const after = get('/pages/1', 2000);
  assert.equal(asked(), 2);
  answer();
  await now(Promise.all([before, after]));
  reads.forget();
  void get('/pages/1', 2000);
  assert.equal(asked(), 3);
});

test('a question that failed is asked again, and does not take a newer one with it', async (t) => {
  const { get, fail, answer, asked, reads } = server(t);
  const both = [get('/pages/1', 2000), get('/pages/1', 2000)].map(now);
  fail();
  assert.deepEqual(await Promise.all(both), ['429', '429']);
  const old = now(get('/pages/1', 2000));
  assert.equal(asked(), 2);
  reads.forget();
  fail();
  const newer = get('/pages/1', 2000);
  assert.equal(await old, '429');
  answer();
  assert.equal(await now(newer), 'answer 3');
  assert.equal(await now(get('/pages/1', 2000)), 'answer 3');
});

test('nobody is given what somebody else was answered', async (t) => {
  const { get, answer, asked } = server(t);
  const ann = get('/pages/1', 2000);
  answer();
  await now(ann);
  void get('/pages/1', 2000, 'ben');
  assert.equal(asked(), 2);
  void get('/pages/1', 2000);
  assert.equal(asked(), 3, 'also not after the first one is back');
});
