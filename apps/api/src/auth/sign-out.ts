import { closeSessionSockets } from '../collab/invalidate.ts';
import { appAuthPrisma } from '../db.ts';
import { logError } from '../log.ts';
import { logout, sessionIsLive } from './service.ts';
import { hashRefreshToken } from './tokens.ts';

// "Log out" in the web app stores the last words first, and a browser that is killed meanwhile tells the server nothing any
// more. So it tells the server at the click when the session is over at the latest, and the server ends it then by itself.

/** A sign-out may wait so long at most, in ms. The web app asks for less: SIGN_OUT_WAIT_MS in apps/web/src/sign-out.ts. */
export const MAX_SIGN_OUT_WAIT_MS = 5_000;
/** The time between two tries while the database is away. */
const TRY_AGAIN_MS = 2_000;

interface Waiting {
  sessionId: string;
  token: string;
  timer?: NodeJS.Timeout;
  failed?: boolean;
}

/** The sessions that will end, by their id. Each has one timer, however often its end is asked for. */
const waiting = new Map<string, Waiting>();

async function endNow(rawRefreshToken: string, sessionId: string): Promise<void> {
  await logout(rawRefreshToken);
  closeSessionSockets(sessionId, 'signed out');
  clearTimeout(waiting.get(sessionId)?.timer);
  waiting.delete(sessionId);
}

/** Never rejects, because nobody waits for it. While the database is away it is tried again. */
async function endWaiting(own: Waiting): Promise<void> {
  try {
    await endNow(own.token, own.sessionId);
  } catch (err) {
    if (!own.failed) logError({ msg: 'a sign-out failed and is tried again', err: String(err) });
    own.failed = true;
    endLater(own, TRY_AGAIN_MS);
  }
}

function endLater(own: Waiting, ms: number): void {
  clearTimeout(own.timer);
  own.timer = setTimeout(() => void endWaiting(own), ms).unref();
}

/**
 * Ends the session of a refresh token, at once or in `inMs`. Until then it works as before. The first time that was asked
 * for counts: a later one never puts it off, and a sign-out at once always comes first.
 *
 * Returns whether this is a sign-out of its own, and not the rest of one that is known already.
 */
export async function signOut(rawRefreshToken: string, inMs = 0): Promise<boolean> {
  const stored = await appAuthPrisma.refreshToken.findUnique({
    where: { tokenHash: hashRefreshToken(rawRefreshToken) },
    select: { sessionId: true },
  });
  const sessionId = stored?.sessionId ?? null;
  // An unknown token, or one from before there were sessions: nothing waits.
  if (sessionId === null) {
    await logout(rawRefreshToken);
    return true;
  }
  // In this order: a session that does not wait any more is over by the time the database is asked.
  const known = waiting.has(sessionId) || !(await sessionIsLive(sessionId));
  if (inMs === 0) {
    await endNow(rawRefreshToken, sessionId);
    return !known;
  }
  if (known || waiting.has(sessionId)) return false;
  const own = { sessionId, token: rawRefreshToken };
  waiting.set(sessionId, own);
  endLater(own, inMs);
  return true;
}

/** The server stops: what still waits is done now, while there is a database. */
export async function endWaitingSignOuts(): Promise<void> {
  await Promise.all([...waiting.values()].map(endWaiting));
}
