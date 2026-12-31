// The words of somebody who is asked "Keep mine or load theirs?" reach the server while the question is open.
import { afterEach, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { type Answer, KeptWords } from '../src/kept-words.ts';

beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 }));
afterEach(() => mock.timers.reset());

/** Lets every answer that is there arrive. */
const answers = () => new Promise((resolve) => setImmediate(resolve));
async function after(ms: number): Promise<void> {
  mock.timers.tick(ms);
  await answers();
}

function question(answer: () => Answer | Promise<Answer> = () => 'kept') {
  const screen = { text: 'one' };
  const sent: string[] = [];
  const closings: boolean[] = [];
  const words = new KeptWords(
    'id',
    async (content, as, closing) => {
      assert.equal(as, 'id');
      sent.push(content);
      closings.push(closing);
      return answer();
    },
    (content) => content.length < 10,
  );
  return { words, screen, sent, closings, open: () => words.open(() => screen.text) };
}

test('the words are sent when the question opens, and again when more is typed, at most every 3 seconds', async () => {
  const q = question();
  q.words.changed();
  await q.words.now();
  await after(10_000);
  assert.deepEqual(q.sent, [], 'no question, nothing to keep');
  q.open();
  await answers();
  assert.deepEqual(q.sent, ['one']);
  for (let n = 1; n <= 40; n++) {
    q.screen.text = `t${n}`;
    q.words.changed();
    await after(200);
  }
  assert.deepEqual(q.sent, ['one', 't15', 't30'], 'typing without a pause does not put it off');
  await after(3_000);
  assert.deepEqual(q.sent.slice(3), ['t40']);
  await after(60_000);
  assert.equal(q.sent.length, 4, 'nothing new, nothing sent');
  q.screen.text = 'later';
  q.words.changed();
  await after(599);
  assert.equal(q.sent.length, 4);
  await after(1);
  assert.deepEqual(q.sent.slice(4), ['later'], 'after a pause it is sent soon');
});

test('a save says that there may be a second copy only after a question, or once a text was kept', () => {
  const asked = question();
  assert.equal(asked.words.used, false);
  asked.words.changed();
  assert.equal(asked.words.used, false);
  asked.open();
  asked.words.answered();
  assert.equal(asked.words.used, true);
  const frozen = question();
  frozen.words.has('one');
  assert.equal(frozen.words.used, true);
});

test('what the server has kept with the refused save is not sent again', async () => {
  const q = question();
  q.words.has('one');
  q.open();
  await after(10_000);
  assert.deepEqual(q.sent, []);
  q.screen.text = 'two';
  await q.words.now();
  assert.deepEqual(q.sent, ['two']);
});

test('a failed try is repeated, later each time, with what is on the screen then', async () => {
  let failing = true;
  const q = question(() => {
    if (failing) throw new Error('no network');
    return 'kept';
  });
  q.open();
  await answers();
  assert.equal(q.sent.length, 1);
  q.words.changed();
  await after(999);
  assert.equal(q.sent.length, 1);
  await after(1);
  assert.equal(q.sent.length, 2);
  await after(1_999);
  assert.equal(q.sent.length, 2);
  failing = false;
  q.screen.text = 'two';
  await after(1);
  assert.deepEqual(q.sent, ['one', 'one', 'two']);
  await after(60_000);
  assert.equal(q.sent.length, 3);
});

test('a text that the server will not take is not sent again, the next one is; a server that keeps nothing is not asked again', async () => {
  let answer: Answer = 'no';
  const q = question(() => answer);
  q.open();
  await after(60_000);
  assert.deepEqual(q.sent, ['one']);
  answer = 'never';
  q.screen.text = 'two';
  await q.words.now();
  q.screen.text = 'three';
  q.words.changed();
  await after(60_000);
  q.words.closing();
  assert.deepEqual(q.sent, ['one', 'two']);
});

test('one at a time, so that an older text never comes last; the tab that goes does not wait, and sends what gets through', async () => {
  const waiting: Array<(answer: Answer) => void> = [];
  const q = question(() => new Promise((resolve) => waiting.push(resolve)));
  q.open();
  await answers();
  q.screen.text = 'two';
  const second = q.words.now();
  await answers();
  assert.deepEqual(q.sent, ['one']);
  waiting[0]('kept');
  await answers();
  assert.deepEqual(q.sent, ['one', 'two']);
  waiting[1]('kept');
  await second;
  q.words.closing();
  assert.equal(q.sent.length, 2, 'all of it is there');
  q.screen.text = 'three';
  q.words.closing();
  assert.deepEqual(q.sent.slice(2), ['three']);
  assert.deepEqual(q.closings, [false, false, true]);
  q.screen.text = 'far too long for it';
  q.words.closing();
  assert.equal(q.sent.length, 3);
});

test('a tab that goes and gets an error stays quiet', async () => {
  const q = question(() => {
    throw new Error('gone');
  });
  q.words.closing();
  assert.deepEqual(q.sent, []);
  q.open();
  await answers();
  q.words.closing();
  await answers();
  assert.deepEqual(q.closings, [false, true]);
});

test('"Keep mine" ends it; "Load their version" and leaving send what was on the screen until it is kept', async () => {
  const mine = question();
  mine.open();
  await answers();
  mine.screen.text = 'two';
  mine.words.changed();
  mine.words.answered();
  await after(60_000);
  assert.deepEqual(mine.sent, ['one']);
  mine.words.left();
  await after(60_000);
  assert.deepEqual(mine.sent, ['one']);

  let failing = true;
  const theirs = question(() => {
    if (failing) throw new Error('no network');
    return 'kept';
  });
  theirs.open();
  await answers();
  theirs.screen.text = 'last one';
  theirs.words.left();
  theirs.screen.text = 'their version';
  await answers();
  failing = false;
  await after(15_000);
  assert.deepEqual(theirs.sent, ['one', 'last one', 'last one']);
  assert.deepEqual(theirs.closings, [false, true, true], 'the tab may close right after it');

  const large = question();
  large.open();
  await answers();
  large.screen.text = 'far too long for it';
  large.words.left();
  await answers();
  assert.deepEqual(large.closings, [false, false]);
});
