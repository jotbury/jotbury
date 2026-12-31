import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Failures, sendTitle } from '../src/title-saves.ts';

/** A server that answers when told to. A request that is called back fails, as fetch does. */
function server() {
  const sent: { title: string; answer: (value: string) => void; refuse: (error: Error) => void }[] = [];
  return {
    sent,
    titles: () => sent.map((s) => s.title),
    save: (title: string, address = '/pages/1') =>
      sendTitle(
        address,
        title,
        (signal) =>
          new Promise<string>((answer, refuse) => {
            signal.addEventListener('abort', () => refuse(new Error('called back')));
            sent.push({ title, answer, refuse });
          }),
      ),
  };
}

test('a title is sent, and the answer comes back', async () => {
  const { sent, save } = server();
  const saving = save('Plan');
  sent[0].answer('stored');
  assert.equal(await saving, 'stored');
});

test('a title that is on its way already is not sent twice; once it has arrived it can be sent again', async () => {
  const { sent, save, titles } = server();
  const first = save('Plan');
  assert.equal(await save('Plan'), null);
  assert.deepEqual(titles(), ['Plan']);
  sent[0].answer('stored');
  assert.equal(await first, 'stored');
  const again = save('Plan');
  assert.deepEqual(titles(), ['Plan', 'Plan']);
  sent[1].answer('stored');
  assert.equal(await again, 'stored');
});

test('a newer title calls the older one back, and nobody hears of a failure', async () => {
  const { sent, save, titles } = server();
  const older = save('Pl');
  const newer = save('Plan');
  assert.equal(await older, null);
  assert.equal(await save('Plan'), null, 'the newer one is still known to be on its way');
  assert.deepEqual(titles(), ['Pl', 'Plan']);
  sent[1].answer('stored');
  assert.equal(await newer, 'stored');
});

test('an older title that had arrived all the same is reported as stored', async () => {
  const { sent, save } = server();
  const older = save('Pl');
  sent[0].answer('stored Pl');
  const newer = save('Plan');
  sent[1].answer('stored Plan');
  assert.deepEqual(await Promise.all([older, newer]), ['stored Pl', 'stored Plan']);
});

test('a refused title is an error, and the same title can be sent again', async () => {
  const { sent, save } = server();
  const first = save('Plan');
  sent[0].refuse(new Error('no network'));
  await assert.rejects(first, /no network/);
  const again = save('Plan');
  sent[1].answer('stored');
  assert.equal(await again, 'stored');
});

test('titles of different pages do not touch each other', async () => {
  const { sent, save } = server();
  const both = [save('Plan', '/pages/1'), save('Plan', '/pages/2')];
  assert.equal(sent.length, 2);
  for (const s of sent) s.answer('stored');
  assert.deepEqual(await Promise.all(both), ['stored', 'stored']);
});

const answer = (status?: number) => Object.assign(new Error('not saved'), status === undefined ? {} : { status });

test('what the server refuses is known as refused, and told once, until something else is typed', () => {
  for (const status of [400, 403, 404, 409, 499]) {
    const failures = new Failures();
    assert.equal(failures.refused('Plan'), false);
    assert.equal(failures.add('Plan', answer(status)), true, 'told the first time');
    assert.equal(failures.refused('Plan'), true, String(status));
    assert.equal(failures.add('Plan', answer(status)), false, 'and not again');
    assert.equal(failures.refused('Plan B'), false);
    assert.equal(failures.add('Plan B', answer(status)), true);
  }
});

test('no connection, a busy server or too many requests are no refusal: told once, and once more when a refusal follows', () => {
  for (const status of [undefined, 429, 500, 503]) {
    const failures = new Failures();
    assert.equal(failures.add('Plan', answer(status)), true);
    assert.equal(failures.refused('Plan'), false, String(status));
    assert.equal(failures.add('Plan', answer(status)), false);
    assert.equal(failures.add('Plan', answer(409)), true);
    assert.equal(failures.refused('Plan'), true);
  }
});
