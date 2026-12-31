import { logError, logInfo } from './log.ts';

// What the server process does on SIGTERM and SIGINT (server.ts). Tests close app instances with app.close() alone and
// go on using the shared database clients, so ending those belongs here and not in buildApp's onClose hook.

export interface ShutdownSteps {
  /** Stops the HTTP server; its onClose hooks end the sign-outs that wait, save the open live-editing rooms and end the webhook worker. */
  closeApp: () => Promise<unknown>;
  /** Saves the open live-editing rooms by itself: only used when closeApp failed or took too long. */
  saveRooms: () => Promise<unknown>;
  closePools: () => Promise<unknown>;
  exit: (code: number) => void;
}

export interface ShutdownLimits {
  closeAppMs: number;
  saveRoomsMs: number;
  closePoolsMs: number;
}

// The three together must end well inside the 30 s after which systemd kills the process: TimeoutStopSec=30 in
// the systemd units of a deployment. Change one, check the other.
// Measured 2026-12-22: a stop with an editor connected takes 27 ms in all, saving 25 open pages of 40 kB 79 ms, closing
// the pools 6 ms. closeApp gets the most because it also waits for requests in flight, such as a large upload.
export const SHUTDOWN_LIMITS: ShutdownLimits = { closeAppMs: 15_000, saveRoomsMs: 6_000, closePoolsMs: 3_000 };

/** Runs one step; false when it failed or was not done in time (it is then left behind, never waited for again). */
async function finished(step: string, run: () => Promise<unknown>, limitMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`not done after ${limitMs} ms`)), limitMs);
  });
  let ok = true;
  try {
    await Promise.race([run(), late]);
  } catch (err) {
    ok = false;
    logError({ msg: 'shutdown step failed', step, err: String(err) });
  }
  clearTimeout(timer);
  return ok;
}

/**
 * The signal handler: close the app, then the database pools, then exit. Exit code 0 only when every step finished.
 *
 * A second signal changes nothing. It must not cut the first shutdown short: a service manager and a wrapper such as
 * `pnpm start` can each pass on the same stop request, and rooms may still be saving. The wait is bounded either way.
 */
export function createShutdown(
  steps: ShutdownSteps,
  limits: ShutdownLimits = SHUTDOWN_LIMITS,
): (signal: string) => Promise<void> {
  let running: Promise<void> | null = null;
  const run = async (signal: string): Promise<void> => {
    logInfo({ msg: 'shutting down', signal });
    const appClosed = await finished('close app', steps.closeApp, limits.closeAppMs);
    if (!appClosed) await finished('save rooms', steps.saveRooms, limits.saveRoomsMs);
    const poolsClosed = await finished('close database pools', steps.closePools, limits.closePoolsMs);
    steps.exit(appClosed && poolsClosed ? 0 : 1);
  };
  return (signal) => (running ??= run(signal));
}
