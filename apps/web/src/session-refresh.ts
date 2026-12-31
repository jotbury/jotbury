// The browser's sign-in session: the access/refresh token pair, its renewal and its end (bug 2026-12-17: the web app
// never called /auth/refresh, so 15 minutes after sign-in every request failed with "unauthorized", first seen as an
// empty Trash; then reviews of the fix). Kept free of DOM globals so node --test can drive it with fakes.
//
// Invariants:
//  - The pair lives under ONE storage key, so it is always read and written together (never A's access with B's refresh).
//  - Sign-in, rotation and the session-end clear run under one lock: navigator.locks across tabs, plus an in-tab
//    queue. The comparison that decides each write is made inside that lock and re-made synchronously right before
//    the write, so nothing (not even a write that does not take the lock) can land between the check and the write.
//  - Sign-out never deletes the stored pair directly (another tab may have just signed in). It records the ended
//    session (account + session id) under its own key in one synchronous write, so it holds even when the page
//    navigates away at once; every reader treats a pair of an ended session as signed out, so a rotation that lands
//    after the sign-out cannot bring it back. The stale pair is then removed under the lock if it is still that session.
//  - "Log out" waits a moment for what is not saved yet. When it will be over is noted at the click, under a third key: a
//    tab that is gone by then has still signed out. Whoever reads the stored pair after that time ends the session, and
//    the server, told at the click as well, ends it by itself.
//  - A refused request is resent only with a token of the same account and session as the one that was refused, and a
//    rotation that answers for another account (a mixed legacy pair) is discarded and ends the session.
//  - This tab remembers which session its UI shows and only ever hands out a token of that session; when the stored
//    pair disappears or becomes another account or session (another tab signed out or in), the tab is told to show its
//    signed-out state, never someone else's data.

export const SESSION_KEY = 'jotbury.session';
export const LEGACY_ACCESS_KEY = 'jotbury.accessToken';
export const LEGACY_REFRESH_KEY = 'jotbury.refreshToken';
export const SESSION_LOCK = 'jotbury.session';
export const ENDED_KEY = 'jotbury.session.ended';
export const ENDING_KEY = 'jotbury.session.ending';
const ENDED_KEEP = 10;
/** How long to wait before each repeat of a renewal that got no answer. */
const REPEAT_AFTER_MS = [1000, 3000];

/** Session `id` was told at `from` to end, and is over at `to` whatever became of the tab. Both in ms. */
interface Ending {
  id: string;
  from: number;
  to: number;
}

// A 401 from these means the credentials sent in the body were refused, not that the session expired.
const NO_REFRESH_PATHS = new Set([
  '/auth/login',
  '/auth/register',
  '/auth/refresh',
  '/auth/logout',
  '/auth/accept-invite',
  '/auth/forgot-password',
  '/auth/reset-password',
]);

export function shouldRefreshAfter401(path: string): boolean {
  return !NO_REFRESH_PATHS.has(path.split('?')[0]!);
}

export interface TokenStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface LockManagerLike {
  request<T>(name: string, callback: () => Promise<T>): Promise<T>;
}

export interface SessionDeps {
  base: string;
  storage: TokenStore;
  fetch: (input: string, init: RequestInit) => Promise<Response>;
  // navigator.locks when the browser has it. Without it only this tab is serialised (the in-tab queue).
  locks?: LockManagerLike;
}

export interface TokenPair {
  access: string;
  refresh: string;
}

function claims(token: string): { sub?: unknown; sid?: unknown } | null {
  try {
    const part = token.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(part.padEnd(Math.ceil(part.length / 4) * 4, '='))) as { sub?: unknown; sid?: unknown };
  } catch {
    return null;
  }
}

/**
 * True only when both access tokens name the same account AND the same session (refresh-token family). Every token the
 * server issues since the 2026-11-30 pen test carries a session id; a token without one never matches another token.
 */
export function sameSession(a: string, b: string): boolean {
  const x = claims(a);
  const y = claims(b);
  return typeof x?.sub === 'string' && typeof x.sid === 'string' && x.sub === y?.sub && x.sid === y.sid;
}

// Which account and session a token belongs to, for "is this still the session my UI shows". A token without a
// session id (issued before sessions existed) is identified by its account alone.
function identity(token: string): string | null {
  const c = claims(token);
  if (typeof c?.sub !== 'string') return null;
  return `${c.sub}\u0000${typeof c.sid === 'string' ? c.sid : ''}`;
}

// Same account, and the same session when the first token has one (a pre-session token is matched on its account).
function sameAccount(a: string, b: string): boolean {
  const x = claims(a);
  const y = claims(b);
  return typeof x?.sub === 'string' && x.sub === y?.sub && (typeof x.sid !== 'string' || x.sid === y.sid);
}

function parsePair(raw: string | null): TokenPair | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as { access?: unknown; refresh?: unknown };
    return typeof v.access === 'string' && typeof v.refresh === 'string' ? { access: v.access, refresh: v.refresh } : null;
  } catch {
    return null;
  }
}

// `from` is the access token this tab rotated away from; null when it found a newer token already stored.
type Renewal = { from: string | null; to: string } | null;

export function createSession(deps: SessionDeps) {
  const { storage } = deps;
  let tabIdentity: string | null = null;
  /** The session that this tab ends itself, once what is open is saved. */
  let endingHere: string | null = null;
  const endedListeners = new Set<() => void>();
  let queue: Promise<unknown> = Promise.resolve();
  let inflight: Promise<Renewal> | null = null;

  function endedSessions(): string[] {
    try {
      const v = JSON.parse(storage.getItem(ENDED_KEY) ?? '[]') as unknown;
      return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
    } catch {
      return [];
    }
  }

  function markEnded(id: string): void {
    try {
      storage.setItem(ENDED_KEY, JSON.stringify([...endedSessions().filter((x) => x !== id), id].slice(-ENDED_KEEP)));
    } catch {
      // The storage is full. Then the pair itself goes at once: without it a rotation under way writes nothing back.
      removeIfSession(id);
    }
  }

  function noted(): Ending | null {
    try {
      const v = JSON.parse(storage.getItem(ENDING_KEY) ?? 'null') as Partial<Ending> | null;
      return typeof v?.id === 'string' && typeof v.from === 'number' && typeof v.to === 'number' ? (v as Ending) : null;
    } catch {
      return null;
    }
  }

  // The tab that was to end a session is gone and the time is over: whoever comes next ends it. A time that has not begun
  // yet is over as well, because the clock was set back.
  function endOverdue(): void {
    const note = noted();
    if (note && note.id !== endingHere && (Date.now() < note.from || Date.now() >= note.to)) end(note.id, true);
  }

  // Another tab ends the session that this one shows. This tab goes at the same time, whatever becomes of the other.
  function endInTime(): void {
    const note = noted();
    if (note && note.id === tabIdentity && note.id !== endingHere) {
      setTimeout(() => handleStorageChange(ENDING_KEY), note.to - Date.now());
    }
  }

  // The stored pair, unless it belongs to a session that was signed out (then it is only waiting to be removed).
  function readPair(): TokenPair | null {
    endOverdue();
    const pair = parsePair(storage.getItem(SESSION_KEY));
    if (!pair) return null;
    const id = identity(pair.access);
    return id !== null && endedSessions().includes(id) ? null : pair;
  }

  // Removes the stored pair if it (still) belongs to session `id`; never touches another session's pair.
  function removeIfSession(id: string): void {
    const raw = parsePair(storage.getItem(SESSION_KEY));
    if (raw && identity(raw.access) === id) storage.removeItem(SESSION_KEY);
  }

  function writePair(pair: TokenPair): void {
    storage.setItem(SESSION_KEY, JSON.stringify(pair));
  }

  function ended(): void {
    tabIdentity = null;
    endedListeners.forEach((listener) => listener());
  }

  // One writer at a time: the in-tab queue, and inside it the cross-tab lock when the browser has one.
  function locked<T>(fn: () => Promise<T>): Promise<T> {
    const run = () => (deps.locks ? deps.locks.request(SESSION_LOCK, fn) : fn());
    const result = queue.then(run, run);
    queue = result.catch(() => undefined);
    return result;
  }

  /** Moves a pair stored under the two pre-2026-12-18 keys to the single key, so signed-in users stay signed in. */
  function migrateLegacy(): void {
    const access = storage.getItem(LEGACY_ACCESS_KEY);
    const refresh = storage.getItem(LEGACY_REFRESH_KEY);
    if (access === null && refresh === null) return;
    if (!readPair() && access && refresh) writePair({ access, refresh });
    storage.removeItem(LEGACY_ACCESS_KEY);
    storage.removeItem(LEGACY_REFRESH_KEY);
  }

  /** Page load: the UI of this tab shows whatever session is stored now. */
  function adoptStored(): void {
    const pair = readPair();
    tabIdentity = pair ? identity(pair.access) : null;
    endInTime();
  }

  /**
   * The token for this tab's requests: only a token of the session this tab's screen shows. If storage now holds
   * another account or session (another tab signed in or out and this tab's storage event has not arrived yet), the tab
   * is sent to its signed-out state and gets no token. A tab that has not signed in gets none either.
   */
  function getAccessToken(): string | null {
    if (tabIdentity === null) return null;
    const pair = readPair();
    if (pair && identity(pair.access) === tabIdentity) return pair.access;
    tabIdentity = null;
    // Told after the current call stack (this can run while React renders).
    queueMicrotask(() => endedListeners.forEach((listener) => listener()));
    return null;
  }

  /** Login, register, invite accept, password change: this tab now shows this session. */
  function signIn(access: string, refresh: string): Promise<void> {
    return locked(async () => {
      const id = identity(access);
      // A sign-in makes its session live even if a session with the same id was ended before.
      if (id !== null && endedSessions().includes(id)) {
        storage.setItem(ENDED_KEY, JSON.stringify(endedSessions().filter((x) => x !== id)));
      }
      if (noted()?.id === id) storage.removeItem(ENDING_KEY);
      writePair({ access, refresh });
      tabIdentity = id;
    });
  }

  /**
   * Ends THIS tab's session: clears the stored pair only while it is still the session this tab shows (another tab may
   * have signed in since), and with `notifyServer` asks the server to end it too (best effort, never awaited).
   * Synchronous on purpose (see the invariants above).
   */
  function signOut(opts: { notifyServer?: boolean } = {}): void {
    const id = tabIdentity;
    tabIdentity = null;
    if (id !== null) end(id, opts.notifyServer === true);
  }

  /** "Log out" was clicked: the session of this tab is over in `ms`, also when the tab does not live to see it. */
  function signOutWithin(ms: number): void {
    if (tabIdentity === null || endingHere === tabIdentity) return;
    endingHere = tabIdentity;
    const from = Date.now();
    try {
      storage.setItem(ENDING_KEY, JSON.stringify({ id: tabIdentity, from, to: from + ms } satisfies Ending));
    } catch {
      // The storage is full. This tab and the server end the session all the same.
    }
    // A browser that is killed right now has not written that to the disk yet: so the server knows it as well.
    tellServer(tabIdentity, parsePair(storage.getItem(SESSION_KEY)), ms);
  }

  /** The server ends session `id`, at once or in `inMs`. It does so for any token of that session. */
  function tellServer(id: string, pair: TokenPair | null, inMs?: number): void {
    if (!pair || identity(pair.access) !== id) return;
    void deps
      .fetch(`${deps.base}/auth/logout`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ refreshToken: pair.refresh, inMs }),
        keepalive: true, // the tab may close right after "Log out"
      })
      .catch(() => undefined);
  }

  /** Session `id` is over in this browser, and on the server as well. */
  function end(id: string, notifyServer: boolean): void {
    const pair = parsePair(storage.getItem(SESSION_KEY));
    markEnded(id);
    if (noted()?.id === id) storage.removeItem(ENDING_KEY);
    if (endingHere === id) endingHere = null;
    void locked(async () => removeIfSession(id));
    if (notifyServer) tellServer(id, pair);
  }

  /** A `storage` event from another tab: if the session this tab shows is gone or replaced, sign this tab out. */
  function handleStorageChange(key: string | null): void {
    if (key !== SESSION_KEY && key !== ENDED_KEY && key !== ENDING_KEY && key !== null) return;
    if (tabIdentity === null) return;
    const pair = readPair();
    if (!pair || identity(pair.access) !== tabIdentity) ended();
    else if (key === ENDING_KEY) endInTime();
  }

  function onSessionEnded(listener: () => void): () => void {
    endedListeners.add(listener);
    return () => endedListeners.delete(listener);
  }

  /** One renewal: its status, and the two tokens if they came; null when no answer to use arrived. */
  async function askForPair(refreshToken: string): Promise<{ status: number; pair?: TokenPair } | null> {
    try {
      const res = await deps.fetch(`${deps.base}/auth/refresh`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ refreshToken }),
      });
      if (res.status >= 500) return null;
      if (!res.ok) return { status: res.status };
      const { accessToken: access, refreshToken: refresh } = (await res.json()) as Record<string, unknown>;
      return typeof access === 'string' && typeof refresh === 'string' ? { status: res.status, pair: { access, refresh } } : null;
    } catch {
      return null;
    }
  }

  // Runs inside the lock: what is read, compared and written cannot change underneath it.
  async function renew(staleAccessToken: string): Promise<{ renewal: Renewal; refused: boolean }> {
    const pair = readPair();
    if (!pair) return { renewal: null, refused: false };
    // Renewed by another request or tab, or a different sign-in: the caller decides whether it may use it.
    if (pair.access !== staleAccessToken) return { renewal: { from: null, to: pair.access }, refused: false };
    // The server may have renewed although its answer got lost. It accepts the same token once more, but only for some
    // seconds (REPEAT_RENEWAL_MS in apps/api/src/auth/service.ts): after that a used token is a stolen one and ends
    // every session of the account. The next request of the page may be too late for that, so ask again here.
    let answer = await askForPair(pair.refresh);
    for (const ms of REPEAT_AFTER_MS) {
      if (answer) break;
      await new Promise((resolve) => setTimeout(resolve, ms));
      if (readPair()?.refresh !== pair.refresh) return { renewal: null, refused: false }; // signed out, or in again
      answer = await askForPair(pair.refresh);
    }
    if (answer?.status === 401 || answer?.status === 403) {
      // Definitive: the session is over. Clear it only if it is still the one sent (re-read right before the clear).
      if (readPair()?.refresh !== pair.refresh) return { renewal: null, refused: false };
      storage.removeItem(SESSION_KEY);
      return { renewal: null, refused: true };
    }
    // Network trouble, a server error or too many requests: keep the session, the next request tries again.
    if (!answer?.pair) return { renewal: null, refused: false };
    const { access, refresh } = answer.pair;
    // Signed out or replaced while the refresh was in flight: never bring the old session back (re-read right before
    // the write, with no await in between).
    if (readPair()?.refresh !== pair.refresh) return { renewal: null, refused: false };
    // The refresh token answered for another account (a legacy pair mixed by an old tab): keep nothing of it.
    if (!sameAccount(staleAccessToken, access)) {
      const id = identity(staleAccessToken);
      if (id !== null) markEnded(id);
      storage.removeItem(SESSION_KEY);
      void deps
        .fetch(`${deps.base}/auth/logout`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ refreshToken: refresh }),
        })
        .catch(() => undefined);
      return { renewal: null, refused: true };
    }
    writePair({ access, refresh });
    // A pre-session token comes back with a session id: still the session this tab shows.
    if (tabIdentity === identity(staleAccessToken)) tabIdentity = identity(access);
    return { renewal: { from: staleAccessToken, to: access }, refused: false };
  }

  /**
   * Returns the access token to resend a 401'd request with, or null when the request must fail with its 401. The
   * token returned always belongs to the same account and session as `staleAccessToken`. Single-flight per tab; the
   * server treats a spent refresh token as theft, but for one repeat soon after, and ends every session of the account.
   */
  async function refresh(staleAccessToken: string): Promise<string | null> {
    if (!inflight) {
      inflight = locked(() => renew(staleAccessToken))
        .then(({ renewal, refused }) => {
          // Told after the lock is released, so a listener may start another session write.
          if (refused) ended();
          return renewal;
        })
        .finally(() => {
          inflight = null;
        });
    }
    const renewal = await inflight;
    if (!renewal) return null;
    // Rotated from this very token: the same session by construction. Otherwise the claims must match.
    return renewal.from === staleAccessToken || sameSession(staleAccessToken, renewal.to) ? renewal.to : null;
  }

  return {
    migrateLegacy,
    adoptStored,
    getAccessToken,
    signIn,
    signOut,
    signOutWithin,
    refresh,
    handleStorageChange,
    onSessionEnded,
  };
}
