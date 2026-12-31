import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { changeSent, SIGN_OUT_WAIT_MS, saveBeforeSignOut, saveThenSignOut, signedOut, untilSignOut } from '../src/sign-out.ts';

const tab = new EventTarget();
const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
/** A promise, and the functions that settle it. */
function open() {
  let [resolve, reject] = [() => {}, (_error: Error) => {}];
  const promise = new Promise<void>((yes, no) => ([resolve, reject] = [yes, no]));
  return { promise, resolve, reject };
}

let ends = 0;
const signOut = () => void ends++;
beforeEach(() => {
  Object.assign(globalThis, { window: tab });
  ends = 0;
  mock.timers.enable({ apis: ['setTimeout'] });
});
afterEach(() => mock.timers.reset());

test('nothing is open: the session ends at once, and only once', async () => {
  saveThenSignOut(signOut);
  await settle();
  assert.equal(ends, 1);
  mock.timers.tick(SIGN_OUT_WAIT_MS);
  tab.dispatchEvent(new Event('pagehide'));
  assert.equal(ends, 1);
});

test('the session ends after the last save has its answer, also when one of them fails', async () => {
  const [one, two] = [open(), open()];
  const takeBack = [
    saveBeforeSignOut(() => one.promise),
    saveBeforeSignOut(() => two.promise),
    saveBeforeSignOut(() => {
      throw new Error('this one cannot even start');
    }),
  ];
  saveThenSignOut(signOut);
  one.reject(new Error('refused'));
  await settle();
  assert.equal(ends, 0);
  two.resolve();
  await settle();
  assert.equal(ends, 1);
  for (const back of takeBack) back();

  let asked = 0;
  saveBeforeSignOut(() => asked++)();
  saveThenSignOut(signOut);
  await settle();
  assert.deepEqual([ends, asked], [2, 0], 'what is not open any more is not asked');
});

test('changes that are on their way are waited for, also one that a save sends', async () => {
  const [before, during] = [open(), open()];
  changeSent(before.promise);
  const takeBack = saveBeforeSignOut(() => changeSent(during.promise));
  saveThenSignOut(signOut);
  before.reject(new Error('refused'));
  await settle();
  assert.equal(ends, 0);
  during.resolve();
  await settle();
  assert.equal(ends, 1);
  takeBack();
});

test('what is typed while "Log out" waits is saved as well', async () => {
  const typed = ['first', 'typed after the click', 'and after that'];
  const answers = typed.map(open);
  const saved: string[] = [];
  const takeBack = saveBeforeSignOut(() => {
    const text = typed[saved.length];
    if (!text) return;
    changeSent(answers[saved.length].promise);
    saved.push(text);
  });
  saveThenSignOut(signOut);
  for (const answer of answers) {
    await settle();
    assert.equal(ends, 0);
    answer.resolve();
  }
  await settle();
  assert.deepEqual([saved, ends], [typed, 1]);
  takeBack();
});

test('the server does not take a save: "Log out" does not send it again and again', async () => {
  let saves = 0;
  const takeBack = saveBeforeSignOut(() => {
    saves += 1;
    changeSent(Promise.reject(new Error('busy')));
  });
  saveThenSignOut(signOut);
  await settle();
  assert.deepEqual([saves, ends], [1, 1]);
  takeBack();
});

test('without an answer the session ends all the same', async () => {
  const takeBack = saveBeforeSignOut(() => new Promise(() => {}));
  saveThenSignOut(signOut);
  mock.timers.tick(SIGN_OUT_WAIT_MS - 1);
  assert.equal(ends, 0);
  mock.timers.tick(1);
  assert.equal(ends, 1);
  takeBack();
});

test('the tab is closed while something is still being stored: the session ends right then', async () => {
  const saving = open();
  const takeBack = saveBeforeSignOut(() => saving.promise);
  saveThenSignOut(signOut);
  tab.dispatchEvent(new Event('pagehide'));
  assert.equal(ends, 1);
  saving.resolve();
  await settle();
  assert.equal(ends, 1);
  takeBack();
});

test('a second click changes nothing', async () => {
  const saving = open();
  let saves = 0;
  const takeBack = saveBeforeSignOut(() => {
    saves += 1;
    return saving.promise;
  });
  saveThenSignOut(signOut);
  saveThenSignOut(signOut);
  saving.resolve();
  await settle();
  assert.deepEqual([saves, ends], [1, 1]);
  takeBack();
});

test('the server gives no answer, and the person clicks again and again: three seconds after the first click it is over', async () => {
  const takeBack = saveBeforeSignOut(() => new Promise(() => {}));
  changeSent(new Promise(() => {}));
  saveThenSignOut(signOut);
  for (let second = 1; second <= 2; second++) {
    mock.timers.tick(1_000);
    saveThenSignOut(signOut);
  }
  mock.timers.tick(999);
  assert.equal(ends, 0);
  mock.timers.tick(1);
  assert.equal(ends, 1);
  takeBack();
  signedOut();
});

test('the session ends in another way while "Log out" waits: the next person is not signed out by it', async () => {
  const [saving, change] = [open(), open()];
  const takeBack = saveBeforeSignOut(() => saving.promise);
  changeSent(change.promise);
  saveThenSignOut(signOut);
  signedOut();
  takeBack();
  // The next person has signed in, and signs out while something of theirs is being stored.
  const theirs = open();
  const takeTheirsBack = saveBeforeSignOut(() => theirs.promise);
  let nextEnds = 0;
  mock.timers.tick(1_000);
  saveThenSignOut(() => nextEnds++);
  saving.resolve();
  await settle();
  mock.timers.tick(SIGN_OUT_WAIT_MS - 1);
  assert.deepEqual([ends, nextEnds], [0, 0]);
  theirs.resolve();
  await settle();
  assert.deepEqual([ends, nextEnds], [0, 1], 'nor do they wait for a change of the person before');
  takeTheirsBack();
});

test('a save that waited knows whether the same person is still signed in', () => {
  const samePerson = untilSignOut();
  assert.equal(samePerson(), true);
  signedOut();
  assert.equal(samePerson(), false);
  assert.equal(untilSignOut()(), true);
});
