// A page that could not be read is not an empty page (2026-12-22): its text is unknown, so nothing may be typed over it
// and nothing saved for it. The read is repeated until it succeeds or the page is left.

const FIRST_DELAY_MS = 1_000;
const MAX_DELAY_MS = 15_000;
/** When the server names the moment to come back, every tab of a person hears the same one: they come back spread over this. */
const SPREAD_MS = 5_000;

/** How long to wait before trying again after `failures` failures in a row; never sooner than the server asked for. */
export function retryDelayMs(failures: number, error: unknown): number {
  const asked = (error as { retryAfterMs?: unknown } | null | undefined)?.retryAfterMs;
  const delay = Math.min(MAX_DELAY_MS, FIRST_DELAY_MS * 2 ** (failures - 1));
  return typeof asked === 'number' ? Math.max(delay, asked) : delay;
}

/**
 * False when the server has understood and says no: the sign-in has ended, the page is gone. True for everything that may
 * pass by itself: no network, an answer that got lost, a server that is starting or busy, too many requests.
 */
export function mayPass(error: unknown): boolean {
  const status = (error as { status?: unknown } | null | undefined)?.status;
  return typeof status !== 'number' || status < 400 || status === 408 || status === 429 || status >= 500;
}

/**
 * Calls `read` until it succeeds, then `onLoaded` once. `onFailed` runs after each failure. An `onLoaded` that throws
 * (a page this version of the app cannot show) is a failure too. The returned function stops it: nothing is called after.
 */
export function readUntilLoaded<T>(read: () => Promise<T>, onLoaded: (value: T) => void, onFailed: (error: unknown) => void): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  const attempt = async (): Promise<void> => {
    try {
      const value = await read();
      if (!stopped) onLoaded(value);
    } catch (error) {
      await null; // a `read` that throws at once: whoever called has nothing to stop it with yet
      if (stopped) return;
      failures += 1;
      onFailed(error);
      const asked = typeof (error as { retryAfterMs?: unknown } | null | undefined)?.retryAfterMs === 'number';
      const spread = asked ? Math.random() * SPREAD_MS : 0;
      if (!stopped) timer = setTimeout(() => void attempt(), retryDelayMs(failures, error) + spread);
    }
  };
  void attempt();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

/**
 * Calls `read` until it succeeds or the server says no. What a start of Jotbury asks for goes through here: only what failed
 * is asked again. `onFailed` runs after each failure and is told whether it was the last one, a no: only that may be taken
 * for "you are signed out" or "this is not shared with you".
 */
export function readWhilePossible<T>(
  read: () => Promise<T>,
  onLoaded: (value: T) => void,
  onFailed: (saidNo: boolean) => void,
): () => void {
  const stop = readUntilLoaded(read, onLoaded, (error) => {
    const saidNo = !mayPass(error);
    if (saidNo) stop();
    onFailed(saidNo);
  });
  return stop;
}

/** The same as a promise. Rejects when the server says no, and after a failure when the answer is not `wanted` any more. */
export function readWhileWanted<T>(read: () => Promise<T>, wanted: () => boolean): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = readUntilLoaded(read, resolve, (error) => {
      if (mayPass(error) && wanted()) return;
      stop();
      reject(error as Error);
    });
  });
}
