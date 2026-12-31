import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mayPass, readUntilLoaded, readWhilePossible, readWhileWanted, retryDelayMs } from '../src/read-until-loaded.ts';

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Answers in turn; an Error is a failed read. */
function reader(t: TestContext, answers: unknown[]) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const log: string[] = [];
  const start = (onLoaded: (value: unknown) => void = () => {}) =>
    readUntilLoaded(
      async () => {
        const answer = answers.shift();
        log.push('read');
        if (answer instanceof Error) throw answer;
        return answer;
      },
      (value) => {
        onLoaded(value);
        log.push(`loaded ${String(value)}`);
      },
      () => log.push('failed'),
    );
  return { log, start };
}

test('waits longer after each failure, up to a limit, and never less than the server asked for', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 60].map((n) => retryDelayMs(n, new Error('x'))), [1000, 2000, 4000, 8000, 15000, 15000, 15000]);
  assert.equal(retryDelayMs(1, { retryAfterMs: 20_000 }), 20_000);
  assert.equal(retryDelayMs(3, { retryAfterMs: 10 }), 4000);
  for (const error of [null, undefined, 'x', { retryAfterMs: null }]) assert.equal(retryDelayMs(1, error), 1000);
});

test('a read that succeeds is loaded once', async (t) => {
  const { log, start } = reader(t, ['page']);
  start();
  await settle();
  t.mock.timers.tick(60_000);
  await settle();
  assert.deepEqual(log, ['read', 'loaded page']);
});

test('a failed read is repeated until it succeeds', async (t) => {
  const { log, start } = reader(t, [new Error('429'), new Error('network'), 'page']);
  start();
  await settle();
  assert.deepEqual(log, ['read', 'failed']);
  t.mock.timers.tick(999);
  await settle();
  assert.equal(log.length, 2, 'not before the wait is over');
  t.mock.timers.tick(1);
  await settle();
  t.mock.timers.tick(2000);
  await settle();
  assert.deepEqual(log, ['read', 'failed', 'read', 'failed', 'read', 'loaded page']);
});

test('a page that cannot be shown is a failure too', async (t) => {
  const { log, start } = reader(t, ['broken', 'page']);
  start((value) => {
    if (value === 'broken') throw new Error('cannot show it');
  });
  await settle();
  assert.deepEqual(log, ['read', 'failed']);
  t.mock.timers.tick(1000);
  await settle();
  assert.deepEqual(log, ['read', 'failed', 'read', 'loaded page']);
});

test('nothing happens after it is stopped: not after an answer, a failure or during the wait', async (t) => {
  const { log, start } = reader(t, ['page', new Error('x'), new Error('x')]);
  start()();
  start()();
  await settle();
  assert.deepEqual(log, ['read', 'read']);
  const stop = start();
  await settle();
  stop();
  t.mock.timers.tick(60_000);
  await settle();
  assert.deepEqual(log, ['read', 'read', 'read', 'failed']);
});

const refused = (status: number, retryAfterMs?: number) => Object.assign(new Error(String(status)), { status, retryAfterMs });

test('only an answer that says no is one: not a lost connection, a server that is busy or starting, or too many requests', () => {
  for (const error of [undefined, null, 'x', new TypeError('failed to fetch'), refused(0), refused(200), refused(408), refused(429), refused(500), refused(503)])
    assert.equal(mayPass(error), true, String(error));
  for (const status of [400, 401, 403, 404, 410]) assert.equal(mayPass(refused(status)), false, String(status));
});

test('when the server names the moment to come back, the tabs of a person come back one after the other', async (t) => {
  const random = t.mock.method(Math, 'random', () => 0.5);
  const { log, start } = reader(t, [refused(429, 20_000), refused(503), 'page']);
  start();
  await settle();
  t.mock.timers.tick(22_499);
  await settle();
  assert.deepEqual(log, ['read', 'failed'], 'twenty seconds and half of the five over which they are spread');
  t.mock.timers.tick(1);
  await settle();
  assert.deepEqual(log, ['read', 'failed', 'read', 'failed']);
  t.mock.timers.tick(2000);
  await settle();
  assert.equal(log.at(-1), 'loaded page', 'no moment named: the usual wait');
  assert.equal(random.mock.callCount(), 1);
});

/** Like `reader`, for the two that end when the server says no. */
function asked(t: TestContext, ...answers: unknown[]) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const log: string[] = [];
  const read = async () => {
    log.push('read');
    const answer = answers.shift();
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const later = async () => {
    t.mock.timers.tick(60_000);
    await settle();
  };
  return { log, read, later };
}

test('a start that is refused for now is repeated; "no" ends it, and only that is told as one', async (t) => {
  const { log, read, later } = asked(t, refused(429), new TypeError('failed to fetch'), refused(401), 'never asked for');
  readWhilePossible(read, (value) => log.push(`loaded ${String(value)}`), (saidNo) => log.push(saidNo ? 'no' : 'not now'));
  await settle();
  await later();
  assert.deepEqual(log, ['read', 'not now', 'read', 'not now']);
  await later();
  await later();
  assert.deepEqual(log.slice(4), ['read', 'no']);
});

test('a start that was refused for now loads what it asked for, and nothing once it is stopped', async (t) => {
  const { log, read, later } = asked(t, refused(429), 'page', refused(401));
  const start = () => readWhilePossible(read, (value) => log.push(`loaded ${String(value)}`), () => log.push('failed'));
  start();
  await settle();
  await later();
  assert.deepEqual(log, ['read', 'failed', 'read', 'loaded page']);
  start()();
  await settle();
  assert.deepEqual(log.slice(4), ['read'], 'the next person in this tab hears nothing of it');
});

test('as a promise: waits as long as the answer is wanted, and rejects with what the server said', async (t) => {
  const { log, read, later } = asked(t, refused(429), 'page', refused(404), refused(429), refused(503), 'never asked for');
  let wanted = true;
  const ask = async () => {
    readWhileWanted(read, () => wanted).then(
      (value) => log.push(`loaded ${String(value)}`),
      (error: Error) => log.push(`refused ${error.message}`),
    );
    await settle();
    return log.splice(0);
  };
  assert.deepEqual(await ask(), ['read']);
  await later();
  assert.deepEqual(log.splice(0), ['read', 'loaded page']);
  assert.deepEqual(await ask(), ['read', 'refused 404']);
  assert.deepEqual(await ask(), ['read']);
  wanted = false;
  await later();
  await later();
  assert.deepEqual(log, ['read', 'refused 503'], 'another page was opened meanwhile');
});

test('a read that throws at once, without a promise, is asked again, or ends with its no', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const log: string[] = [];
  const answers = [refused(404), refused(503), refused(404), refused(404)];
  const read = (): Promise<string> => {
    log.push('read');
    throw answers.shift()!;
  };
  const possible = () => readWhilePossible(read, () => log.push('loaded'), (saidNo) => log.push(saidNo ? 'no' : 'not now'));
  possible();
  await settle();
  assert.deepEqual(log.splice(0), ['read', 'no'], 'there is nothing to stop it with before the function has returned');
  possible();
  await settle();
  t.mock.timers.tick(1000);
  await settle();
  assert.deepEqual(log.splice(0), ['read', 'not now', 'read', 'no']);
  readWhileWanted(read, () => true).catch((error: Error) => log.push(`refused ${error.message}`));
  await settle();
  assert.deepEqual(log, ['read', 'refused 404']);
});
