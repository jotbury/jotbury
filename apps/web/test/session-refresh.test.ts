import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import {
  LEGACY_ACCESS_KEY,
  LEGACY_REFRESH_KEY,
  ENDED_KEY,
  ENDING_KEY,
  SESSION_KEY,
  SESSION_LOCK,
  createSession,
  sameSession,
  shouldRefreshAfter401,
  type LockManagerLike,
  type SessionDeps,
} from '../src/session-refresh.ts';
import { SIGN_OUT_WAIT_MS } from '../src/sign-out.ts';

function store(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  };
}
type Store = ReturnType<typeof store>;

const pairOf = (access: string, refresh: string) => JSON.stringify({ access, refresh });
const stored = (s: Store) => (s.getItem(SESSION_KEY) ? (JSON.parse(s.getItem(SESSION_KEY)!) as unknown) : null);
// What a page loaded now would be signed in with.
function visible(s: Pick<Store, 'getItem' | 'setItem' | 'removeItem'>): string | null {
  const later = createSession({ base: '/api', storage: s, fetch: async () => okJson({}) });
  later.adoptStored();
  return later.getAccessToken();
}

function okJson(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

// One real lock shared by several "tabs" (sessions over the same storage), like navigator.locks.
function sharedLock(): LockManagerLike & { names: string[] } {
  let chain: Promise<unknown> = Promise.resolve();
  const names: string[] = [];
  return {
    names,
    request<T>(name: string, cb: () => Promise<T>): Promise<T> {
      names.push(name);
      const p = chain.then(cb);
      chain = p.then(
        () => undefined,
        () => undefined,
      );
      return p;
    },
  };
}

const ticks = async (n = 5) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

// Access-token shaped strings: only the claims matter to the client.
function jwt(claims: Record<string, unknown>, n = 0): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${enc({ alg: 'HS256', typ: 'JWT' })}.${enc({ ...claims, n })}.sig`;
}
const A1 = jwt({ sub: 'user-a', sid: 'sess-a' }, 1);
const A2 = jwt({ sub: 'user-a', sid: 'sess-a' }, 2);
const A3 = jwt({ sub: 'user-a', sid: 'sess-a' }, 3);
const B1 = jwt({ sub: 'user-b', sid: 'sess-b' }, 1);

function tab(s: Store, fetch: SessionDeps['fetch'], locks?: LockManagerLike) {
  const session = createSession({ base: '/api', storage: s, fetch, locks });
  session.adoptStored();
  let ended = 0;
  session.onSessionEnded(() => ended++);
  return { session, ended: () => ended };
}

const never: SessionDeps['fetch'] = async () => {
  throw new Error('no network expected');
};

test('shouldRefreshAfter401: session routes refresh, credential routes do not', () => {
  assert.equal(shouldRefreshAfter401('/workspaces/w1/trash'), true);
  assert.equal(shouldRefreshAfter401('/auth/me'), true);
  assert.equal(shouldRefreshAfter401('/pages?workspaceId=w1'), true);
  for (const p of ['/auth/login', '/auth/register', '/auth/refresh', '/auth/logout', '/auth/accept-invite']) {
    assert.equal(shouldRefreshAfter401(p), false, p);
  }
  assert.equal(shouldRefreshAfter401('/auth/forgot-password'), false);
  assert.equal(shouldRefreshAfter401('/auth/reset-password?x=1'), false);
});

test('sameSession: same account and session only; no session id or unreadable token never matches', () => {
  assert.equal(sameSession(A1, A2), true);
  assert.equal(sameSession(A1, jwt({ sub: 'user-b', sid: 'sess-a' })), false);
  assert.equal(sameSession(A1, jwt({ sub: 'user-a', sid: 'sess-other' })), false);
  assert.equal(sameSession(jwt({ sub: 'user-a' }), jwt({ sub: 'user-a' })), false);
  assert.equal(sameSession(jwt({ sid: 'sess-a' }), jwt({ sid: 'sess-a' })), false);
  assert.equal(sameSession('garbage', A1), false);
  assert.equal(sameSession(A1, 'garbage'), false);
  assert.equal(sameSession('a.!!!.c', A1), false);
});

test('migration: the two old keys become the one key, signed-in users stay signed in', () => {
  const s = store({ [LEGACY_ACCESS_KEY]: A1, [LEGACY_REFRESH_KEY]: 'a-r' });
  const session = createSession({ base: '/api', storage: s, fetch: never });
  session.migrateLegacy();
  assert.deepEqual(stored(s), { access: A1, refresh: 'a-r' });
  assert.equal(s.getItem(LEGACY_ACCESS_KEY), null);
  assert.equal(s.getItem(LEGACY_REFRESH_KEY), null);
  session.adoptStored();
  assert.equal(session.getAccessToken(), A1);
  // Running it again (another tab loading) changes nothing.
  session.migrateLegacy();
  assert.deepEqual(stored(s), { access: A1, refresh: 'a-r' });
});

test('migration: half a pair is dropped; a session already in the new key wins', () => {
  const half = store({ [LEGACY_ACCESS_KEY]: A1 });
  createSession({ base: '/api', storage: half, fetch: never }).migrateLegacy();
  assert.equal(half.data.size, 0);
  const both = store({ [SESSION_KEY]: pairOf(B1, 'b-r'), [LEGACY_ACCESS_KEY]: A1, [LEGACY_REFRESH_KEY]: 'a-r' });
  createSession({ base: '/api', storage: both, fetch: never }).migrateLegacy();
  assert.deepEqual(stored(both), { access: B1, refresh: 'b-r' });
  assert.equal(both.data.size, 1);
});

test('an unreadable stored value counts as signed out', () => {
  for (const raw of ['not json', JSON.stringify({ access: A1 }), JSON.stringify({ access: 1, refresh: 'r' })]) {
    assert.equal(visible(store({ [SESSION_KEY]: raw })), null);
  }
});

test('renews with the stored refresh token and resends with the rotated token', async () => {
  const s = store({ [SESSION_KEY]: pairOf(A1, 'a-r') });
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const lock = sharedLock();
  const { session } = tab(
    s,
    async (url, init) => {
      calls.push({ url, init });
      return okJson({ accessToken: A2, refreshToken: 'a-r2' });
    },
    lock,
  );
  assert.equal(await session.refresh(A1), A2);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, '/api/auth/refresh');
  assert.equal(calls[0]!.init.method, 'POST');
  assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), { refreshToken: 'a-r' });
  assert.deepEqual(stored(s), { access: A2, refresh: 'a-r2' });
  assert.deepEqual(lock.names, [SESSION_LOCK]);
});

test('a legacy token without a session id renews itself and the tab keeps showing that session', async () => {
  const legacy = jwt({ sub: 'user-a' });
  const s = store({ [SESSION_KEY]: pairOf(legacy, 'a-r') });
  const t = tab(s, async () => okJson({ accessToken: A2, refreshToken: 'a-r2' }));
  assert.equal(await t.session.refresh(legacy), A2);
  t.session.handleStorageChange(SESSION_KEY);
  assert.equal(t.ended(), 0);
});

test('concurrent 401s share one refresh (a spent token presented twice ends every session)', async () => {
  const s = store({ [SESSION_KEY]: pairOf(A1, 'a-r') });
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { session } = tab(s, async () => {
    calls += 1;
    await gate;
    return okJson({ accessToken: A2, refreshToken: 'a-r2' });
  });
  // The second caller had an older token of the same session; the third is another account.
  const all = Promise.all([session.refresh(A1), session.refresh(A3), session.refresh(B1)]);
  release();
  assert.deepEqual(await all, [A2, A2, null]);
  assert.equal(calls, 1);
});

test('another tab already renewed the same session: its token, no network', async () => {
  const { session } = tab(store({ [SESSION_KEY]: pairOf(A2, 'a-r2') }), never);
  assert.equal(await session.refresh(A1), A2);
});

test('another account or another session stored: no retry, no network (review HIGH)', async () => {
  const s = store({ [SESSION_KEY]: pairOf(B1, 'b-r') });
  const { session } = tab(s, never);
  assert.equal(await session.refresh(A1), null);
  assert.deepEqual(stored(s), { access: B1, refresh: 'b-r' });
  s.setItem(SESSION_KEY, pairOf(jwt({ sub: 'user-a', sid: 'sess-new' }), 'a2-r'));
  assert.equal(await session.refresh(A1), null);
});

test('nothing stored: null, no request', async () => {
  const { session } = tab(store(), never);
  assert.equal(await session.refresh(A1), null);
});

/** Waiting takes no time from here on; the milliseconds that were asked for. */
function noWaiting(t: TestContext, meanwhile: () => void = () => {}): number[] {
  const waited: number[] = [];
  t.mock.method(globalThis, 'setTimeout', (then: () => void, ms: number) => {
    waited.push(ms);
    meanwhile();
    queueMicrotask(then);
  });
  return waited;
}
const lost = async (): Promise<Response> => {
  throw new TypeError('Failed to fetch');
};
/** Gives these answers one after the other, and notes the refresh tokens that were sent. */
function answering(...answers: Array<() => Promise<Response>>) {
  const sent: unknown[] = [];
  const fetch: SessionDeps['fetch'] = async (_url, init) => {
    sent.push((JSON.parse(init.body as string) as { refreshToken: unknown }).refreshToken);
    return answers[sent.length - 1]!(); // one too many is no answer either: the tests look at what was sent
  };
  return { sent, fetch };
}
const NO_ANSWER: [string, () => Promise<Response>][] = [
  ['a network error', lost],
  ['a server error', async () => okJson({ error: 'boom' }, 500)],
  ['a tunnel without a server', async () => new Response('<html>', { status: 502 })],
  ['an answer that was cut off', async () => new Response('{"accessTok', { status: 200 })],
  ['half a pair', async () => okJson({ accessToken: 'a-only' })],
  ['the other half', async () => okJson({ refreshToken: 'r-only' })],
];

for (const [what, answer] of NO_ANSWER) {
  test(`${what} instead of the renewed pair: asks again with the same token soon, twice at most, and keeps the session`, async (t) => {
    const waited = noWaiting(t);
    const renewed = async () => okJson({ accessToken: A2, refreshToken: 'a-r2' });
    for (const [answers, waits] of [[[answer, renewed], [1000]], [[answer, answer, renewed], [1000, 3000]]] as const) {
      waited.length = 0;
      const s = store({ [SESSION_KEY]: pairOf(A1, 'a-r') });
      const server = answering(...answers);
      const { session, ended } = tab(s, server.fetch);
      assert.equal(await session.refresh(A1), A2);
      assert.deepEqual([server.sent, waited, ended()], [answers.map(() => 'a-r'), waits, 0]);
      assert.deepEqual(stored(s), { access: A2, refresh: 'a-r2' });
    }
    const s = store({ [SESSION_KEY]: pairOf(A1, 'a-r') });
    const server = answering(answer, answer, answer);
    const { session, ended } = tab(s, server.fetch);
    assert.equal(await session.refresh(A1), null);
    assert.deepEqual([server.sent.length, stored(s), ended()], [3, { access: A1, refresh: 'a-r' }, 0]);
  });
}

test('too many requests: keeps the session and does not ask again', async (t) => {
  const waited = noWaiting(t);
  const s = store({ [SESSION_KEY]: pairOf(A1, 'a-r') });
  const { session, ended } = tab(s, answering(async () => okJson({ error: 'busy' }, 429)).fetch);
  assert.equal(await session.refresh(A1), null);
  assert.deepEqual([stored(s), waited, ended()], [{ access: A1, refresh: 'a-r' }, [], 0]);
});

test('signed out, or in as somebody else, while a lost renewal waits to be repeated: it is not', async (t) => {
  const s = store({ [SESSION_KEY]: pairOf(A1, 'a-r') });
  const server = answering(lost);
  const { session } = tab(s, server.fetch);
  noWaiting(t, () => session.signOut());
  assert.equal(await session.refresh(A1), null);
  await ticks(20);
  assert.deepEqual([server.sent, visible(s)], [['a-r'], null]);
  t.mock.restoreAll();

  const other = store({ [SESSION_KEY]: pairOf(A1, 'a-r') });
  const again = answering(lost);
  noWaiting(t, () => other.setItem(SESSION_KEY, pairOf(B1, 'b-r')));
  assert.equal(await tab(other, again.fetch).session.refresh(A1), null);
  assert.deepEqual([again.sent, stored(other)], [['a-r'], { access: B1, refresh: 'b-r' }]);
});

test('a renewal that waits to be repeated keeps the other tabs from asking with the same token', async (t) => {
  noWaiting(t);
  const s = store({ [SESSION_KEY]: pairOf(A1, 'a-r') });
  const locks = sharedLock();
  const server = answering(lost, async () => okJson({ accessToken: A2, refreshToken: 'a-r2' }));
  const [one, two] = [tab(s, server.fetch, locks), tab(s, server.fetch, locks)];
  assert.deepEqual(await Promise.all([one.session.refresh(A1), two.session.refresh(A1)]), [A2, A2]);
  assert.deepEqual(server.sent, ['a-r', 'a-r']);
});

test('refresh refused (401 or 403): the session is cleared and the tab told once (review MEDIUM)', async () => {
  for (const status of [401, 403]) {
    const s = store({ [SESSION_KEY]: pairOf(A1, 'a-r') });
    const t = tab(s, async () => okJson({ error: 'invalid refresh token' }, status));
    assert.equal(await t.session.refresh(A1), null);
    assert.equal(stored(s), null);
    assert.equal(t.ended(), 1);
  }
  // An unsubscribed listener is not called.
  const s = store({ [SESSION_KEY]: pairOf(A1, 'a-r') });
  const session = createSession({ base: '/api', storage: s, fetch: async () => okJson({}, 401) });
  let calls = 0;
  const off = session.onSessionEnded(() => calls++);
  off();
  assert.equal(await session.refresh(A1), null);
  assert.equal(calls, 0);
});

test('interleaving: a sign-in in another tab lands between reading the session and rotating it (review HIGH)', async () => {
  const s = store({ [SESSION_KEY]: pairOf(A1, 'a-r') });
  const lock = sharedLock();
  const tab2 = tab(s, never, lock);
  let signIn: Promise<void> | null = null;
  const sent: unknown[] = [];
  const tab1 = tab(
    s,
    async (_url, init) => {
      sent.push(JSON.parse(String(init.body)));
      // Tab 2 signs in as B while tab 1 is mid-rotation: it must wait for the lock.
      signIn = tab2.session.signIn(B1, 'b-r');
      await ticks();
      assert.deepEqual(stored(s), { access: A1, refresh: 'a-r' }, 'nothing written under the rotation');
      return okJson({ accessToken: A2, refreshToken: 'a-r2' });
    },
    lock,
  );
  assert.equal(await tab1.session.refresh(A1), A2);
  await signIn;
  assert.deepEqual(sent, [{ refreshToken: 'a-r' }], "only A's own refresh token was rotated");
  assert.deepEqual(stored(s), { access: B1, refresh: 'b-r' });
  // Tab 1's UI showed A: it is now told its session ended, and never adopts B.
  tab1.session.handleStorageChange(SESSION_KEY);
  assert.equal(tab1.ended(), 1);
  assert.equal(await tab1.session.refresh(A2), null);
});

test('interleaving: a sign-in in another tab lands between the refusal and the clear (review HIGH)', async () => {
  const s = store({ [SESSION_KEY]: pairOf(A1, 'a-r') });
  const lock = sharedLock();
  const tab2 = tab(s, never, lock);
  let signIn: Promise<void> | null = null;
  const tab1 = tab(
    s,
    async () => {
      signIn = tab2.session.signIn(B1, 'b-r');
      await ticks();
      return okJson({ error: 'invalid refresh token' }, 401);
    },
    lock,
  );
  assert.equal(await tab1.session.refresh(A1), null);
  await signIn;
  assert.deepEqual(stored(s), { access: B1, refresh: 'b-r' }, "B's fresh session survives A's refusal");
  assert.equal(tab1.ended(), 1);
  assert.equal(tab2.ended(), 0);
});

test('a sign-out landing while another tab holds the lock for a rotation is not undone by it', async () => {
  const s = store({ [SESSION_KEY]: pairOf(A1, 'a-r') });
  const lock = sharedLock();
  const tab2 = tab(s, never, lock);
  const tab1 = tab(
    s,
    async () => {
      tab2.session.signOut({ notifyServer: false });
      return okJson({ accessToken: A2, refreshToken: 'a-r2' });
    },
    lock,
  );
  assert.equal(await tab1.session.refresh(A1), null);
  assert.equal(stored(s), null);
});

test('without navigator.locks: a session replaced mid-refresh is neither cleared nor overwritten', async () => {
  for (const answer of [okJson({ error: 'invalid' }, 401), okJson({ accessToken: A2, refreshToken: 'a-r2' })]) {
    const s = store({ [SESSION_KEY]: pairOf(A1, 'a-r') });
    const t = tab(s, async () => {
      s.setItem(SESSION_KEY, pairOf(B1, 'b-r'));
      return answer;
    });
    assert.equal(await t.session.refresh(A1), null);
    assert.deepEqual(stored(s), { access: B1, refresh: 'b-r' });
    assert.equal(t.ended(), 0);
  }
  // Signed out mid-refresh: the old session is not brought back.
  const s = store({ [SESSION_KEY]: pairOf(A1, 'a-r') });
  const t = tab(s, async () => {
    s.data.clear();
    return okJson({ accessToken: A2, refreshToken: 'a-r2' });
  });
  assert.equal(await t.session.refresh(A1), null);
  assert.equal(stored(s), null);
});

test('without navigator.locks the tab still runs one session write at a time, and a failed write does not jam it', async () => {
  const s = store({ [SESSION_KEY]: pairOf(A1, 'a-r') });
  const order: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { session } = tab(s, async () => {
    order.push('refresh-start');
    await gate;
    order.push('refresh-end');
    return okJson({ accessToken: A2, refreshToken: 'a-r2' });
  });
  const r = session.refresh(A1);
  await ticks();
  const w = session.signIn(B1, 'b-r').then(() => order.push('sign-in'));
  await ticks();
  release();
  await Promise.all([r, w]);
  assert.deepEqual(order, ['refresh-start', 'refresh-end', 'sign-in']);

  const broken = { ...store(), setItem: () => { throw new Error('quota'); } };
  const b = createSession({ base: '/api', storage: broken, fetch: never });
  await assert.rejects(b.signIn(A1, 'a-r'), /quota/);
  await b.signOut();
});

test('sign-out ends only this tab\'s own session, and tells the server', async () => {
  const s = store();
  const calls: unknown[] = [];
  const { session } = tab(s, async (url, init) => {
    calls.push([url, JSON.parse(String(init.body))]);
    throw new TypeError('offline');
  });
  await session.signIn(A1, 'a-r');
  session.signOut({ notifyServer: true });
  // Signed out at once, with nothing to await: a navigation right after Log out cannot lose it.
  assert.equal(visible(s), null);
  assert.equal(session.getAccessToken(), null);
  await ticks();
  assert.equal(stored(s), null, 'the ended pair is removed under the lock');
  assert.deepEqual(calls, [['/api/auth/logout', { refreshToken: 'a-r' }]]);

  // Local-only clear: no request. Signing the same session in again makes it live again.
  await session.signIn(A1, 'a-r');
  assert.equal(visible(s), A1);
  session.signOut();
  assert.equal(visible(s), null);
  assert.equal(calls.length, 1);

  // Another tab signed in as B since: this tab's sign-out leaves B alone and does not log B out on the server.
  await session.signIn(A1, 'a-r');
  s.setItem(SESSION_KEY, pairOf(B1, 'b-r'));
  session.signOut({ notifyServer: true });
  await ticks();
  assert.deepEqual(stored(s), { access: B1, refresh: 'b-r' });
  assert.equal(visible(s), B1);
  assert.equal(calls.length, 1);
  // Already signed out: nothing to clear.
  session.signOut({ notifyServer: true });
  await ticks();
  assert.equal(visible(s), B1);
  // Ending a second session keeps the first one ended.
  const other = tab(s, never);
  other.session.signOut();
  await other.session.signIn(jwt({ sub: 'user-c', sid: 'sess-c' }), 'c-r');
  other.session.signOut();
  assert.equal(visible(s), null);
  assert.equal((JSON.parse(s.getItem(ENDED_KEY)!) as string[]).length, 3);
  s.setItem(SESSION_KEY, pairOf(B1, 'b-r'));
  // An unreadable list of ended sessions counts as empty.
  s.setItem(ENDED_KEY, 'not json');
  assert.equal(visible(s), B1);
  s.setItem(ENDED_KEY, '{"a":1}');
  assert.equal(visible(s), B1);
});

test('storage events: another tab signing out, or in as someone else, signs this tab out; a rotation does not', () => {
  const s = store({ [SESSION_KEY]: pairOf(A1, 'a-r') });
  const t = tab(s, never);
  t.session.handleStorageChange('some-other-key');
  s.setItem(SESSION_KEY, pairOf(A2, 'a-r2'));
  t.session.handleStorageChange(SESSION_KEY);
  assert.equal(t.ended(), 0, 'same session rotated in another tab');

  s.setItem(SESSION_KEY, pairOf(B1, 'b-r'));
  t.session.handleStorageChange(SESSION_KEY);
  assert.equal(t.ended(), 1, 'another account');
  t.session.handleStorageChange(SESSION_KEY);
  assert.equal(t.ended(), 1, 'already signed out: told once');

  const s2 = store({ [SESSION_KEY]: pairOf(A1, 'a-r') });
  const t2 = tab(s2, never);
  s2.data.clear();
  t2.session.handleStorageChange(null); // localStorage.clear() in another tab
  assert.equal(t2.ended(), 1);

  const s3 = store({ [SESSION_KEY]: pairOf(A1, 'a-r') });
  const t3 = tab(s3, never);
  s3.setItem(SESSION_KEY, pairOf('garbage', 'x'));
  t3.session.handleStorageChange(SESSION_KEY);
  assert.equal(t3.ended(), 1, 'unreadable token');

  // A tab on the sign-in screen is not signed into whoever signs in elsewhere, and is not told anything.
  const s4 = store();
  const t4 = tab(s4, never);
  s4.setItem(SESSION_KEY, pairOf(B1, 'b-r'));
  t4.session.handleStorageChange(SESSION_KEY);
  assert.equal(t4.ended(), 0);
});

// "Log out" waits for what is not saved yet, and the browser can end the tab before that (2026-12-23).
test('a tab that is gone before its "Log out" is done has signed out all the same', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  const s = store({ [SESSION_KEY]: pairOf(A1, 'a-r') });
  const calls: unknown[] = [];
  const fetch: SessionDeps['fetch'] = async (url, init) => (calls.push([url, JSON.parse(String(init.body))]), okJson({}));
  const gone = tab(s, fetch);
  const beside = tab(s, fetch);
  gone.session.signOutWithin(3_000);
  beside.session.handleStorageChange(ENDING_KEY);
  t.mock.timers.tick(1_000);
  gone.session.signOutWithin(3_000); // a second click does not prolong it
  const opened = tab(s, fetch);
  t.mock.timers.tick(1_999);
  for (const each of [gone, beside, opened]) assert.equal(each.session.getAccessToken(), A1, 'what is open can still be saved');
  assert.deepEqual([beside.ended(), opened.ended()], [0, 0]);
  // A browser that is killed now may have written nothing to the disk: the server ends the session by itself.
  assert.deepEqual(calls.splice(0), [['/api/auth/logout', { refreshToken: 'a-r', inMs: 3_000 }]]);

  t.mock.timers.tick(1);
  await ticks();
  assert.deepEqual([beside.ended(), opened.ended()], [1, 1], 'nobody had to do anything there');
  assert.equal(stored(s), null);
  assert.equal(s.getItem(ENDING_KEY), null);
  assert.deepEqual(calls, [['/api/auth/logout', { refreshToken: 'a-r' }]], 'the server is told that it is over');
  assert.equal(visible(s), null);

  // The next one to sign in is somebody else, or the same person again.
  await opened.session.signIn(jwt({ sub: 'user-a', sid: 'sess-later' }), 'later-r');
  t.mock.timers.tick(60_000);
  assert.equal(visible(s), jwt({ sub: 'user-a', sid: 'sess-later' }));
  assert.equal(opened.ended(), 1);
});

test('the time of a "Log out" is over when the browser starts again later, or its clock was set back', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  for (const now of [1_003_000, 9_000_000, 999_999]) {
    t.mock.timers.setTime(1_000_000);
    const s = store({ [SESSION_KEY]: pairOf(A1, 'a-r') });
    tab(s, never).session.signOutWithin(3_000);
    if (now < 1_000_000) t.mock.timers.reset(), t.mock.timers.enable({ apis: ['Date'], now });
    else t.mock.timers.setTime(now);
    assert.equal(visible(s), null, String(now));
    await ticks();
    assert.equal(stored(s), null, 'the pair is not kept');
  }
});

test('the tab that waits ends its session itself, however late it gets to it', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const s = store({ [SESSION_KEY]: pairOf(A1, 'a-r') });
  const calls: unknown[] = [];
  const waits = tab(s, async (_url, init) => {
    calls.push(JSON.parse(String(init.body)));
    throw new TypeError('offline');
  });
  waits.session.signOutWithin(3_000);
  t.mock.timers.setTime(1_010_000); // the tab was frozen
  assert.equal(waits.session.getAccessToken(), A1);
  assert.equal(waits.ended(), 0);
  waits.session.signOut({ notifyServer: true });
  await ticks();
  assert.deepEqual(calls, [{ refreshToken: 'a-r', inMs: 3_000 }, { refreshToken: 'a-r' }]);
  assert.equal(s.getItem(ENDING_KEY), null);
  assert.equal(stored(s), null);
  // Signed in again in the same tab, it can sign out again.
  await waits.session.signIn(A1, 'a-r');
  waits.session.signOutWithin(3_000);
  t.mock.timers.setTime(1_013_000);
  assert.equal(visible(s), null);
});

test('what is noted about one session touches no other, and what cannot be read counts as nothing', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  const s = store({ [SESSION_KEY]: pairOf(A1, 'a-r') });
  tab(s, never).session.signOutWithin(3_000);
  s.setItem(SESSION_KEY, pairOf(B1, 'b-r'));
  const timers = t.mock.method(globalThis, 'setTimeout');
  const later = tab(s, never);
  assert.equal(timers.mock.callCount(), 0);
  t.mock.timers.tick(60_000);
  await ticks();
  assert.equal(later.session.getAccessToken(), B1);
  assert.equal(later.ended(), 0);

  // The same session made live again, as after a new password.
  await tab(s, never).session.signIn(A1, 'a-r');
  tab(s, never).session.signOutWithin(3_000);
  await tab(s, never).session.signIn(A1, 'a-r');
  t.mock.timers.tick(60_000);
  assert.equal(visible(s), A1);

  tab(store(), never).session.signOutWithin(3_000); // nobody is signed in
  timers.mock.resetCalls();
  const own = JSON.stringify({ id: 'user-a\u0000sess-a' });
  for (const unreadable of ['not json', '5', '{}', '{"id":"x"}', own, own.replace('}', ',"from":1}')]) {
    s.setItem(ENDING_KEY, unreadable);
    assert.equal(visible(s), A1, unreadable);
  }
  assert.equal(timers.mock.callCount(), 0, 'a time that cannot be read would never be over');
});

test('"Log out" with a full storage: the server is told, and nobody is signed in here any more', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const s = store({ [SESSION_KEY]: pairOf(A1, 'a-r') });
  s.setItem = () => {
    throw new DOMException('full', 'QuotaExceededError');
  };
  const calls: unknown[] = [];
  let answer = (_: Response) => {};
  const fetch: SessionDeps['fetch'] = async (url, init) => {
    if (url.endsWith('/auth/refresh')) return new Promise((resolve) => (answer = resolve));
    calls.push(JSON.parse(String(init.body)));
    return okJson({});
  };
  const { session } = tab(s, fetch);
  const beside = tab(s, fetch);
  session.signOutWithin(3_000);
  assert.deepEqual(calls.splice(0), [{ refreshToken: 'a-r', inMs: 3_000 }]);
  assert.equal(session.getAccessToken(), A1, 'what is open can still be saved');

  const renewed = beside.session.refresh(A1);
  await ticks();
  session.signOut({ notifyServer: true });
  assert.deepEqual(calls, [{ refreshToken: 'a-r' }]);
  assert.equal(stored(s), null, 'at once: the page may go now');
  s.setItem = (k, v) => void s.data.set(k, v);
  answer(okJson({ accessToken: A2, refreshToken: 'a-r2' }));
  assert.equal(await renewed, null);
  assert.equal(stored(s), null, 'a renewal under way does not bring it back');
});

test('the server accepts the time that "Log out" asks for', () => {
  const server = readFileSync(new URL('../../api/src/auth/sign-out.ts', import.meta.url), 'utf8');
  const longest = Number(/MAX_SIGN_OUT_WAIT_MS = ([\d_]+);/.exec(server)![1].replaceAll('_', ''));
  assert.ok(Number.isInteger(SIGN_OUT_WAIT_MS) && SIGN_OUT_WAIT_MS > 0 && SIGN_OUT_WAIT_MS <= longest, String(longest));
});

// A storage whose reads of the session key can run a step right after the value is read: the moment another tab's
// write can land between this tab's read and its write (localStorage has no compare-and-set across tabs).
function racyStore(initial: Record<string, string>) {
  const s = store(initial);
  let hook: (() => void) | null = null;
  let reads = 0;
  return {
    ...s,
    afterRead(n: number, step: () => void) {
      reads = 0;
      hook = () => {
        reads += 1;
        if (reads === n) {
          hook = null;
          step();
        }
      };
    },
    getItem: (k: string) => {
      const v = s.getItem(k);
      if (k === SESSION_KEY && hook) hook();
      return v;
    },
  };
}

test('final round 1: the token of another account is never handed to a tab still showing this one', async () => {
  const s = store({ [SESSION_KEY]: pairOf(A1, 'a-r') });
  const t = tab(s, never);
  assert.equal(t.session.getAccessToken(), A1);
  // Another tab signed in as B; this tab's storage event has not fired yet.
  s.setItem(SESSION_KEY, pairOf(B1, 'b-r'));
  assert.equal(t.session.getAccessToken(), null);
  await ticks();
  assert.equal(t.ended(), 1, 'the tab goes to its signed-out state');
  assert.equal(t.session.getAccessToken(), null, 'and stays there until it signs in itself');
  await t.session.signIn(A2, 'a-r2');
  assert.equal(t.session.getAccessToken(), A2);
  // A rotation of this tab's own session by another tab is still used.
  s.setItem(SESSION_KEY, pairOf(A3, 'a-r3'));
  assert.equal(t.session.getAccessToken(), A3);
  // A tab that never signed in (sign-in screen) gets no token and is not told anything.
  const fresh = tab(store(), never);
  assert.equal(fresh.session.getAccessToken(), null);
});

test('final round 2a: a sign-out landing between a rotation\'s last check and its write is not undone', async () => {
  const s = racyStore({ [SESSION_KEY]: pairOf(A1, 'a-r') });
  const lock = sharedLock();
  const tab2 = tab(s, never, lock);
  const tab1 = tab(
    s,
    async () => {
      // Tab 2 signs out right after tab 1's re-check (its next read of the key), before tab 1 writes the rotation.
      s.afterRead(1, () => tab2.session.signOut());
      return okJson({ accessToken: A2, refreshToken: 'a-r2' });
    },
    lock,
  );
  await tab1.session.refresh(A1);
  await ticks(20);
  const later = tab(s, never, lock); // a page loaded afterwards
  assert.equal(later.session.getAccessToken(), null, 'the signed-out session did not come back');
  assert.equal(tab1.session.getAccessToken(), null);
});

test('final round 2b: a sign-in landing between a sign-out\'s check and its write is not deleted', async () => {
  const s = racyStore({ [SESSION_KEY]: pairOf(A1, 'a-r') });
  const lock = sharedLock();
  const tab1 = tab(s, never, lock);
  // Another tab's sign-in as B lands right after tab 1 reads the key to sign out.
  s.afterRead(1, () => s.data.set(SESSION_KEY, pairOf(B1, 'b-r')));
  tab1.session.signOut();
  await ticks(20);
  assert.deepEqual(stored(s), { access: B1, refresh: 'b-r' }, "B's fresh session survives");
  const later = tab(s, never, lock);
  assert.equal(later.session.getAccessToken(), B1);
});

test('final round 3: a mixed legacy pair (A access, B refresh) never sends or keeps B tokens as A', async () => {
  const s = store({ [LEGACY_ACCESS_KEY]: A1, [LEGACY_REFRESH_KEY]: 'b-r' });
  const calls: unknown[] = [];
  const session = createSession({
    base: '/api',
    storage: s,
    fetch: async (url, init) => {
      calls.push([url, JSON.parse(String(init.body))]);
      if (url.endsWith('/auth/logout')) throw new TypeError('offline');
      return okJson({ accessToken: B1, refreshToken: 'b-r2' });
    },
  });
  session.migrateLegacy();
  session.adoptStored();
  let ended = 0;
  session.onSessionEnded(() => ended++);
  assert.equal(await session.refresh(A1), null);
  assert.equal(session.getAccessToken(), null);
  assert.equal(ended, 1);
  const later = createSession({ base: '/api', storage: s, fetch: never });
  later.adoptStored();
  assert.equal(later.getAccessToken(), null, 'B tokens are not stored');
  // The B session the rotation created is ended on the server too (best effort).
  assert.deepEqual(calls[1], ['/api/auth/logout', { refreshToken: 'b-r2' }]);
});
