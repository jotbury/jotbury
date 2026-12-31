import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fieldAfter, TypedTitle } from '../src/typed-title.ts';

test('nothing typed: nothing to send, and a title that arrives may be shown', () => {
  const typed = new TypedTitle();
  assert.equal(typed.waiting, false);
  assert.equal(typed.toSend('Plan'), null);
  typed.stored('Plan');
  typed.drop();
  assert.equal(typed.waiting, false);
});

test('typed text waits until it is stored', () => {
  const typed = new TypedTitle();
  typed.type('Plan', '');
  typed.type(' Plan B ', '');
  assert.equal(typed.waiting, true);
  assert.equal(typed.toSend(''), 'Plan B');
  assert.equal(typed.waiting, true);
  typed.stored('Plan B');
  assert.equal(typed.waiting, false);
  assert.equal(typed.toSend('Plan B'), null);
});

test('what was typed while a save was on its way still waits', () => {
  const typed = new TypedTitle();
  typed.type('Plan', '');
  assert.equal(typed.toSend(''), 'Plan');
  typed.type('Plan B', '');
  typed.stored('Plan');
  assert.equal(typed.waiting, true);
  assert.equal(typed.toSend('Plan'), 'Plan B');
});

test('a text that was sent and is not stored is sent again, also when it is typed back to what was there', () => {
  const typed = new TypedTitle();
  typed.type('Plan B', 'Plan');
  assert.equal(typed.toSend('Plan'), 'Plan B');
  assert.equal(typed.toSend('Plan'), 'Plan B');
  typed.type('Plan', 'Plan');
  assert.equal(typed.toSend('Plan'), 'Plan', '"Plan B" may be on its way');
});

test('typed back to what it was: the new title of somebody else is not undone', () => {
  const typed = new TypedTitle();
  typed.type('Plan B', 'Plan ');
  typed.type('Plan', 'Their title');
  assert.equal(typed.toSend('Their title'), null);
  assert.equal(typed.waiting, false);
});

test('typed the very title that is stored by now: nothing to send', () => {
  const typed = new TypedTitle();
  typed.type('Their title', 'Plan');
  assert.equal(typed.toSend('Their title '), null);
  assert.equal(typed.waiting, false);
});

test('an emptied title: sent when the person is done with it, not when the page closes in the middle of typing', () => {
  const typed = new TypedTitle();
  typed.type(' ', 'Plan');
  assert.equal(typed.toSend('Plan', { closing: true }), null);
  assert.equal(typed.waiting, true);
  assert.equal(typed.toSend('Plan'), '');
  typed.type('Plan B', 'Plan');
  assert.equal(typed.toSend('Plan', { closing: true }), 'Plan B');
});

test('Escape gives the text up', () => {
  const typed = new TypedTitle();
  typed.type('Plan B', 'Plan');
  typed.drop();
  assert.equal(typed.waiting, false);
  assert.equal(typed.toSend('Plan'), null);
});

test('a stored title does not take away the space just typed at the end of the field', () => {
  assert.equal(fieldAfter('Plan for ', 'Plan for'), 'Plan for ');
  assert.equal(fieldAfter('Plan', 'Their\ntitle'), 'Their title');
});

const refusal = Object.assign(new Error('Page not found'), { status: 404 });

test('a title the server has refused stays in the field and is not sent again until it is changed, or sent with Enter', () => {
  const typed = new TypedTitle();
  typed.retry(); // Enter without anything typed
  typed.type('Plan B', 'Plan');
  assert.equal(typed.toSend('Plan'), 'Plan B');
  assert.equal(typed.failed('Plan B', refusal), true);
  assert.equal(typed.toSend('Plan'), null);
  assert.equal(typed.toSend('Plan', { closing: true }), null);
  assert.equal(typed.waiting, true, 'it stays in the field');
  typed.retry();
  assert.equal(typed.toSend('Plan'), 'Plan B');
  assert.equal(typed.failed('Plan B', refusal), true, 'and is told so again');
  typed.type('Plan C', 'Plan');
  assert.equal(typed.toSend('Plan', { closing: true }), 'Plan C');
});

test('a title that did not get through is sent again by leaving, and told once', () => {
  const typed = new TypedTitle();
  typed.type('Plan B', 'Plan');
  for (const told of [true, false]) {
    assert.equal(typed.toSend('Plan', { closing: true }), 'Plan B');
    assert.equal(typed.failed('Plan B', new TypeError('Failed to fetch')), told);
  }
});

test('a title given up while it was on its way: a failure is told, and typed again it is sent', () => {
  const typed = new TypedTitle();
  typed.type('Plan B', 'Plan');
  typed.toSend('Plan');
  typed.drop();
  assert.equal(typed.failed('Plan B', refusal), true);
  typed.type('Plan B', 'Plan');
  assert.equal(typed.toSend('Plan', { closing: true }), 'Plan B');
});

test('typed back after a refusal: the new title of somebody else is not undone', () => {
  for (const [error, sends] of [[refusal, null], [new TypeError('Failed to fetch'), 'Plan']] as const) {
    const typed = new TypedTitle();
    typed.type('Plan B', 'Plan');
    typed.toSend('Plan');
    typed.failed('Plan B', error);
    typed.type('Plan', 'Plan');
    assert.equal(typed.toSend('Their title'), sends);
  }
});

const lost = new TypeError('Failed to fetch');
const conflict = Object.assign(new Error('Could not save that change.'), { status: 409 });

test('a title that could not be saved goes only over what the person knows: the one typed over, and what they sent since', () => {
  const typed = new TypedTitle();
  assert.equal(typed.expected, undefined);
  typed.type('Plan B', ' Plan');
  typed.toSend('Plan');
  assert.equal(typed.expected, undefined, 'the first try goes over whatever is stored');
  typed.failed('Plan B', lost);
  typed.type('Plan C', 'Plan');
  typed.toSend('Plan');
  assert.deepEqual(typed.expected, ['Plan', 'Plan B', 'Plan C'], 'the answer to "Plan B" may have been lost');
  typed.failed('Plan C', refusal);
  assert.deepEqual(typed.expected, ['Plan', 'Plan B'], 'what is refused is not stored');
  typed.retry();
  assert.deepEqual(typed.expected, ['Plan', 'Plan B'], 'Enter does not go over the title of somebody else unseen');
});

test('once the person has been told that a new title stays, what they send next is meant', () => {
  for (const next of ['Plan B', 'Plan C']) {
    const typed = new TypedTitle();
    typed.type('Plan B', 'Plan');
    typed.toSend('Plan');
    assert.equal(typed.failed('Plan B', lost), true);
    typed.toSend('Plan');
    assert.equal(typed.failed('Plan B', conflict), true);
    assert.equal(typed.toSend('Plan', { closing: true }), null);
    if (next === 'Plan B') typed.retry();
    else typed.type(next, 'Plan');
    assert.equal(typed.toSend('Plan'), next);
    assert.equal(typed.expected, undefined);
  }
});

test('of more titles than the server takes, it gets the one typed over and the newest', () => {
  const typed = new TypedTitle();
  const send = (title: string) => {
    typed.type(title, 'Plan');
    typed.toSend('Plan');
    typed.failed(title, lost);
  };
  for (let i = 0; i < 120; i++) send(`Plan ${i}`);
  send('Plan 0');
  assert.deepEqual(typed.expected, ['Plan', ...Array.from({ length: 98 }, (_, i) => `Plan ${i + 22}`), 'Plan 0']);
});
