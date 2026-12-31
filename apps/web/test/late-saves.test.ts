import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import {
  forgetLateSave, forgetLateSaves, keepSaving, LATE_ANSWER_MS, lateSaveFirst, lateWords, outlivesTab, sendLateSaves, sendLateSavesClosing, type Save,
} from '../src/late-saves.ts';
import { ENDED_KEY, SESSION_KEY, createSession, type SessionDeps } from '../src/session-refresh.ts';
import { signedOut } from '../src/sign-out.ts';

/** Answers of the server, in this order; the last one from then on. */
function save(...answers: Array<'taken' | number>) {
  const calls: boolean[] = [];
  return {
    calls,
    save: async (closing: boolean) => {
      const answer = answers[Math.min(calls.push(closing), answers.length) - 1];
      if (answer !== 'taken') throw Object.assign(new Error('no'), { status: answer });
    },
  };
}
/** What is on the screen plays no part here. */
const words = () => ({}) as NonNullable<ReturnType<typeof lateWords>>;
const keep = (pageId: string, send: Save) => keepSaving(pageId, send, words());
/** The answer of `promise`, once it has one. */
function answerOf<T>(promise: Promise<T>) {
  const seen: { answer?: T } = {};
  void promise.then((answer) => (seen.answer = answer));
  return seen;
}
const settle = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
};
const pass = async (ms: number) => {
  await settle();
  mock.timers.tick(ms);
  await settle();
};

beforeEach(() => mock.timers.enable({ apis: ['setTimeout'] }));
afterEach(() => {
  forgetLateSaves();
  mock.timers.reset();
});

test('words that the server takes are sent once', async () => {
  const late = save('taken');
  keep('page', late.save);
  await pass(60_000);
  assert.deepEqual(late.calls, [false]);
  await sendLateSaves();
  sendLateSavesClosing();
  assert.equal(await lateSaveFirst('page'), true);
  assert.equal(lateWords('page'), null);
  assert.equal(late.calls.length, 1, 'nothing waits any more');
});

test('without an answer, with a server that is busy or a session that could not be renewed they are sent again, later each time, until it takes them', async () => {
  const late = save(0, 429, 401, 'taken');
  keep('page', late.save);
  await settle();
  assert.equal(late.calls.length, 1);
  await pass(999);
  assert.equal(late.calls.length, 1);
  await pass(1);
  assert.equal(late.calls.length, 2);
  await pass(2_000);
  assert.equal(late.calls.length, 3);
  await pass(4_000);
  assert.equal(late.calls.length, 4);
  await pass(600_000);
  assert.equal(late.calls.length, 4);
});

test('words that the server refuses are not sent again, and are gone', async () => {
  for (const status of [400, 403, 404, 413]) {
    const late = save(status);
    keep('page', late.save);
    await pass(600_000);
    assert.equal(late.calls.length, 1, String(status));
    assert.equal(lateWords('page'), null);
  }
});

test('words that are refused because the page has changed are not sent again, and stay until the page is opened again', async () => {
  const late = save(0, 409);
  const mine = words();
  keepSaving('page', late.save, mine);
  await pass(1_000);
  await pass(600_000);
  sendLateSavesClosing();
  await sendLateSaves();
  assert.equal(late.calls.length, 2);
  assert.equal(await lateSaveFirst('page'), false, 'at once');
  assert.equal(late.calls.length, 2);
  assert.ok(lateWords('page') === mine);
  forgetLateSave('page');
  assert.equal(lateWords('page'), null);
});

test('two tries on their way, and the one that was refused is answered first: the words are stored, nothing waits', async () => {
  const answers: Array<(status?: number) => void> = [];
  keep('page', () => new Promise((taken, no) => void answers.push((status) => (status ? no(Object.assign(new Error('no'), { status })) : taken(null)))));
  sendLateSavesClosing();
  answers[1](409);
  await settle();
  assert.ok(lateWords('page') !== null);
  answers[0]();
  await settle();
  assert.equal(lateWords('page'), null);
});

test('whoever comes back to the page has the words sent at once, and the page waits until the server has them', async () => {
  const [late, others] = [save(0, 'taken'), save(0)];
  keep('page', late.save);
  keep('other page', others.save);
  await settle();
  assert.equal(await lateSaveFirst('page'), true);
  assert.deepEqual([late.calls.length, others.calls.length], [2, 1]);
  await pass(1_000);
  assert.equal(late.calls.length, 2, 'the try that was planned is gone');
  assert.equal(await lateSaveFirst('a page without words that wait'), true);
});

test('whoever comes back while the words are on their way: they are not sent twice, and the page waits for the answer', async () => {
  let calls = 0;
  let taken = () => {};
  keep('page', () => new Promise<void>((resolve) => ((calls += 1), (taken = resolve))));
  const [read, live] = [answerOf(lateSaveFirst('page')), answerOf(lateSaveFirst('page'))];
  await pass(LATE_ANSWER_MS - 1);
  assert.deepEqual([calls, read, live], [1, {}, {}]);
  taken();
  await settle();
  assert.deepEqual([calls, read, live], [1, { answer: true }, { answer: true }]);
});

test('no answer in time: the page opens, and has the words from then on', async () => {
  const late = save(503);
  const mine = words();
  keepSaving('page', late.save, mine);
  await settle();
  const first = answerOf(lateSaveFirst('page'));
  await pass(LATE_ANSWER_MS - 1);
  assert.deepEqual(first, {});
  await pass(1);
  assert.deepEqual(first, { answer: false });
  const again = answerOf(lateSaveFirst('page'));
  await settle();
  assert.deepEqual(again, { answer: false }, 'the page waits only once');
  assert.ok(lateWords('page') === mine);
  forgetLateSave('page');
  assert.equal(lateWords('page'), null);
  const calls = late.calls.length;
  await pass(600_000);
  assert.equal(late.calls.length, calls);
});

test('a save is wanted until the page has the words on the screen again, or newer ones wait', async () => {
  const asked: Array<() => boolean> = [];
  const hangs: Save = (_closing, wanted) => {
    asked.push(wanted);
    return new Promise(() => {});
  };
  keep('page', hangs);
  assert.equal(asked[0](), true);
  keep('page', hangs);
  assert.deepEqual(asked.map((wanted) => wanted()), [false, true]);
  forgetLateSave('page');
  assert.deepEqual(asked.map((wanted) => wanted()), [false, false]);
});

test('the server refuses the words while the page waits: it opens without them, or has them if the page has changed', async () => {
  for (const status of [403, 409]) {
    const late = save(0, status);
    keep('page', late.save);
    await settle();
    assert.equal(await lateSaveFirst('page'), status === 403);
    assert.equal(lateWords('page') === null, status === 403);
  }
});

test('whoever leaves Jotbury has everything sent once more, with requests that outlive the tab when it is closing', async () => {
  const [one, two] = [save(0, 'taken'), save(500)];
  keep('one', one.save);
  keep('two', two.save);
  await settle();
  sendLateSavesClosing();
  await settle();
  assert.deepEqual([one.calls, two.calls], [[false, true], [false, true]]);
  await pass(2_000);
  assert.deepEqual(two.calls, [false, true, false], 'the tab is still there: it goes on');
  await sendLateSaves();
  assert.deepEqual(two.calls, [false, true, false, false]);
});

test('the tab is closed while the words are on their way: they are sent again, because that request goes with the tab', () => {
  const calls: boolean[] = [];
  keep('page', (closing) => new Promise(() => void calls.push(closing)));
  sendLateSavesClosing();
  assert.deepEqual(calls, [false, true]);
});

test('newer words of the same page take the place of older ones', async () => {
  const [older, newer] = [save(0), save(0, 'taken')];
  keep('page', older.save);
  await settle();
  keep('page', newer.save);
  await pass(1_000);
  assert.equal(older.calls.length, 1);
  assert.equal(newer.calls.length, 2);
});

test('after a sign-out nothing is sent, also when the answer to an earlier try comes after it', async () => {
  const late = save(0);
  keep('page', late.save);
  await settle();
  forgetLateSaves();
  await pass(600_000);
  assert.equal(late.calls.length, 1);

  for (const comes of [0, 'taken'] as const) {
    let answer = () => {};
    let calls = 0;
    keep('page', () => {
      calls += 1;
      return new Promise((taken, no) => (answer = () => (comes === 'taken' ? taken(null) : no(new Error('no answer')))));
    });
    forgetLateSaves();
    const next = save(0);
    keep('page', next.save);
    answer();
    await pass(1_000);
    assert.equal(calls, 1);
    assert.equal(next.calls.length, 2, 'and what waits for the same page by then goes on');
  }
});

const access = (sub: string, sid: string) => `h.${Buffer.from(JSON.stringify({ sub, sid })).toString('base64url')}.s`;
const OLIVE = JSON.stringify({ access: access('olive', 'one'), refresh: 'fake' });
const CLEO = { access: access('cleo', 'two'), refresh: 'fake too' };
/** A tab as api.ts and App.tsx set it up: what sends the words asks for the token of its session, and renews it after a 401. */
function tabWithLateWords(renewal: SessionDeps['fetch']) {
  const stored = new Map([[SESSION_KEY, OLIVE]]);
  const storage = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  };
  const newTab = () => {
    const session = createSession({ base: '/api', fetch: renewal, storage });
    session.adoptStored();
    return session;
  };
  const session = newTab();
  session.onSessionEnded(signedOut);
  /** Whether each try had a token. */
  const tries: boolean[] = [];
  let status = 503;
  keep('page', async () => {
    const current = session.getAccessToken();
    tries.push(current !== null);
    if (status === 401 && current) await session.refresh(current);
    throw Object.assign(new Error('no'), { status });
  });
  return {
    session, tries, stored, newTab,
    /** The server does not accept the token any more. */
    refuse: () => void (status = 401),
  };
}
type Tab = ReturnType<typeof tabWithLateWords>;
const noRequest: SessionDeps['fetch'] = async () => {
  throw new Error('no request expected');
};
/** Nothing waits, and nothing is sent from now on. */
async function hasStopped(tab: Tab) {
  await settle();
  assert.equal(lateWords('page'), null);
  const tries = tab.tries.length;
  await pass(600_000);
  assert.equal(tab.tries.length, tries);
}

test('the session ends in another tab, by "Log out" there or a new sign-in: this tab hears of it and stops sending', async () => {
  const elsewhere: Array<(tab: Tab) => string> = [
    (tab) => (tab.stored.delete(SESSION_KEY), SESSION_KEY),
    (tab) => (tab.newTab().signOut(), ENDED_KEY),
    (tab) => (tab.stored.set(SESSION_KEY, JSON.stringify(CLEO)), SESSION_KEY),
  ];
  for (const change of elsewhere) {
    const tab = tabWithLateWords(noRequest);
    await settle();
    tab.session.handleStorageChange(change(tab));
    await hasStopped(tab);
    assert.equal(tab.tries.length, 1);
  }
});

test('another person has signed in elsewhere, and this tab finds out only when it sends: without their token, and never again', async () => {
  const tab = tabWithLateWords(noRequest);
  await settle();
  tab.stored.set(SESSION_KEY, JSON.stringify(CLEO));
  await pass(1_000);
  assert.deepEqual(tab.tries, [true, false]);
  await hasStopped(tab);
});

test('the server ends the session (new password, account disabled, signed out everywhere): it does not renew it, and nothing is sent again', async () => {
  for (const status of [401, 403]) {
    const tab = tabWithLateWords(async () => new Response('{}', { status }));
    await settle();
    tab.refuse();
    await pass(1_000);
    await hasStopped(tab);
    assert.equal(tab.tries.length, 2);
  }
});

test('the session is renewed for somebody else: it ends, and nothing is sent again', async () => {
  const theirs = JSON.stringify({ accessToken: CLEO.access, refreshToken: CLEO.refresh });
  const tab = tabWithLateWords(async () => new Response(theirs));
  await settle();
  tab.refuse();
  await pass(1_000);
  await hasStopped(tab);
});

test('the session could not be renewed just now: the words are sent again', async () => {
  const tab = tabWithLateWords(async () => new Response('{}', { status: 503 }));
  await settle();
  tab.refuse();
  // Before each answer the session may try to renew itself more than once, and that takes time too.
  for (let seconds = 0; seconds < 60 && tab.tries.length < 3; seconds++) await pass(1_000);
  assert.equal(tab.tries.length, 3);
  assert.ok(lateWords('page') !== null);
});

test('a save outlives the tab as long as it is not larger than 60 KB as it is sent', () => {
  const limit = 60 * 1024 - 2; // the quotes around the text
  assert.equal(outlivesTab('x'.repeat(limit)), true);
  assert.equal(outlivesTab('x'.repeat(limit + 1)), false);
  // Sent as two bytes each: a letter with an accent, and a quote in a text that is put in quotes itself.
  for (const letter of ['é', '"']) {
    assert.equal(outlivesTab(letter.repeat(limit / 2)), true);
    assert.equal(outlivesTab(letter.repeat(limit / 2 + 1)), false);
  }
});
