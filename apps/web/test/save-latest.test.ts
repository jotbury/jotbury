import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { saveLatest } from '../src/save-latest.ts';

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A text field whose saves the test answers one by one; `log` holds what was sent and what the page was told. */
function writer(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const log: string[] = [];
  const answers: Array<(error?: unknown) => void> = [];
  let text = '';
  const { changed, online } = saveLatest(
    () => {
      log.push(`send ${text}`);
      return new Promise((resolve, reject) => answers.push((error) => (error === undefined ? resolve() : reject(error as Error))));
    },
    { saving: () => log.push('saving'), saved: () => log.push('saved'), refused: () => log.push('refused') },
  );
  return {
    /** What happened since the last call. */
    seen: () => log.splice(0),
    type(value: string) {
      text = value;
      changed();
    },
    online,
    async answer(error?: unknown) {
      answers.shift()!(error);
      await settle();
    },
    async pass(ms: number) {
      t.mock.timers.tick(ms);
      await settle();
    },
  };
}

test('a text is saved once, 0.6 seconds after the last change', async (t) => {
  const w = writer(t);
  w.type('a');
  await w.pass(500);
  w.type('ab');
  await w.pass(599);
  assert.deepEqual(w.seen(), ['saving', 'saving']);
  await w.pass(1);
  assert.deepEqual(w.seen(), ['send ab']);
  await w.answer();
  await w.pass(60_000);
  assert.deepEqual(w.seen(), ['saved']);
});

test('one save at a time: what changed meanwhile is sent after it, and is not called saved before', async (t) => {
  const w = writer(t);
  w.type('a');
  await w.pass(600);
  w.type('ab');
  await w.pass(10_000);
  assert.deepEqual(w.seen(), ['saving', 'send a', 'saving']);
  await w.answer();
  await w.pass(600);
  assert.deepEqual(w.seen(), ['send ab']);
  await w.answer();
  assert.deepEqual(w.seen(), ['saved']);
});

for (const status of [503, 429]) {
  test(`${status} with Retry-After: tried again by itself, after longer and longer waits, until it is saved`, async (t) => {
    const w = writer(t);
    const error = { status, retryAfterMs: 2000 };
    w.type('a');
    await w.pass(600);
    for (const wait of [2000, 2000, 4000, 8000, 15_000, 15_000]) {
      w.seen();
      await w.answer(error);
      await w.pass(wait - 1);
      assert.deepEqual(w.seen(), [], `not within ${wait} ms`);
      await w.pass(1);
      assert.deepEqual(w.seen(), ['send a']);
    }
    await w.answer();
    assert.deepEqual(w.seen(), ['saved']);
    // The next failure starts with the short wait again.
    w.type('ab');
    await w.pass(600);
    await w.answer(error);
    await w.pass(2000);
    assert.deepEqual(w.seen(), ['saving', 'send ab', 'send ab']);
  });
}

test('it waits as long as the server asked, also when something is typed, and then sends the newest text', async (t) => {
  const w = writer(t);
  w.type('a');
  await w.pass(600);
  await w.answer({ status: 503, retryAfterMs: 5000 });
  await w.pass(3000);
  w.type('ab');
  await w.pass(1999);
  assert.deepEqual(w.seen(), ['saving', 'send a', 'saving']);
  await w.pass(1);
  assert.deepEqual(w.seen(), ['send ab']);
});

for (const [what, error] of [
  ['no network', new TypeError('Failed to fetch')],
  ['an error that says nothing', null],
  ['503 without Retry-After, as from a proxy whose server is down', { status: 503, retryAfterMs: null }],
  ...[500, 502].map((status) => [String(status), { status, retryAfterMs: 1000 }] as const),
] as const) {
  test(`${what}: tried again by itself, soon at first and then every 30 seconds, until it is saved`, async (t) => {
    const w = writer(t);
    w.type('a');
    await w.pass(600);
    for (const wait of [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]) {
      w.seen();
      await w.answer(error);
      await w.pass(wait - 1);
      assert.deepEqual(w.seen(), [], `not within ${wait} ms`);
      await w.pass(1);
      assert.deepEqual(w.seen(), ['send a']);
    }
    await w.pass(600_000);
    assert.deepEqual(w.seen(), [], 'never two at once');
    await w.answer();
    await w.pass(600_000);
    assert.deepEqual(w.seen(), ['saved']);
  });
}

test('without a network, what is typed is sent after the usual pause, also during a long wait and after a save that failed', async (t) => {
  const w = writer(t);
  const lost = new TypeError('Failed to fetch');
  w.type('a');
  await w.pass(600);
  for (const wait of [1000, 2000, 4000, 8000, 16_000]) {
    await w.answer(lost);
    await w.pass(wait);
  }
  await w.answer(lost);
  w.seen();
  w.type('ab');
  await w.pass(600);
  assert.deepEqual(w.seen(), ['saving', 'send ab']);
  w.type('abc');
  await w.answer(lost);
  await w.pass(600);
  assert.deepEqual(w.seen(), ['saving', 'send abc']);
});

test('the browser is online again: what waits is sent at once', async (t) => {
  const w = writer(t);
  const lost = new TypeError('Failed to fetch');
  w.online();
  await w.pass(600_000);
  assert.deepEqual(w.seen(), [], 'nothing was typed');
  w.type('a');
  await w.pass(600);
  for (const wait of [1000, 2000, 4000]) {
    await w.answer(lost);
    await w.pass(wait);
  }
  await w.answer(lost);
  w.seen();
  w.online();
  await w.pass(0);
  assert.deepEqual(w.seen(), ['send a']);
  w.online();
  await w.pass(600_000);
  assert.deepEqual(w.seen(), [], 'never two at once');
  await w.answer(lost);
  await w.pass(1000);
  assert.deepEqual(w.seen(), ['send a'], 'the save that the change of network broke off is repeated soon');
  await w.answer();
  w.online();
  await w.pass(600_000);
  assert.deepEqual(w.seen(), ['saved']);
});

test('the browser is online again, and the server had asked for a longer wait: that is waited for', async (t) => {
  const w = writer(t);
  w.type('a');
  await w.pass(600);
  await w.answer({ status: 503, retryAfterMs: 5000 });
  w.online();
  await w.pass(4999);
  assert.deepEqual(w.seen(), ['saving', 'send a']);
  await w.pass(1);
  assert.deepEqual(w.seen(), ['send a']);
});

for (const [what, error] of [
  ['503 that asks for hours', { status: 503, retryAfterMs: 20 * 3_600_000 }],
  ...[400, 403, 404, 409, 413].map((status) => [String(status), { status, retryAfterMs: 1000 }] as const),
] as const) {
  const refused = what === '400' || what === '413';
  test(`${what}: not sent again until the text changes, and ${refused ? 'called refused' : 'not called saved'}`, async (t) => {
    const w = writer(t);
    w.type('a');
    await w.pass(600);
    await w.answer(error);
    w.online();
    await w.pass(600_000);
    assert.deepEqual(w.seen(), ['saving', 'send a', ...(refused ? ['refused'] : [])]);
    w.type('ab');
    await w.pass(600);
    assert.deepEqual(w.seen(), ['saving', 'send ab']);
  });
}

test('what was typed during a save that failed is sent, and that text is not called refused', async (t) => {
  const w = writer(t);
  w.type('a');
  await w.pass(600);
  w.type('ab');
  await w.answer({ status: 413 });
  await w.pass(600);
  assert.deepEqual(w.seen(), ['saving', 'send a', 'saving', 'send ab']);
});

test('asked to wait for hours: that is said instead of "Saving…", and the next change is sent', async (t) => {
  const w = writer(t);
  w.type('a');
  await w.pass(600);
  await w.answer(Object.assign(new Error('429'), { status: 429, retryAfterMs: 20 * 3_600_000 }));
  await w.pass(3_600_000);
  assert.deepEqual(w.seen(), ['saving', 'send a', 'refused']);
  w.type('ab');
  await w.pass(600);
  await w.answer();
  assert.deepEqual(w.seen(), ['saving', 'send ab', 'saved']);
});

test('the wait of a limit per minute is waited for, and a refusal without a time is said', async (t) => {
  const w = writer(t);
  w.type('a');
  await w.pass(600);
  await w.answer(Object.assign(new Error('429'), { status: 429, retryAfterMs: 60_000 }));
  await w.pass(60_000);
  await w.answer(Object.assign(new Error('429'), { status: 429, retryAfterMs: null }));
  assert.deepEqual(w.seen(), ['saving', 'send a', 'send a', 'refused']);
});
