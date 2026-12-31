import { forgetLateSaves } from './late-saves.ts';

// "Log out" stores what is open first. Until 2026-12-22 it ended the session at once, and what was typed in the last moment
// was refused by the server without a message.

/** How long "Log out" waits at most, in ms. Without a connection nothing can be stored, and the session ends all the same. */
export const SIGN_OUT_WAIT_MS = 3_000;

const savers = new Set<() => unknown>();
const changes = new Set<Promise<unknown>>();
let sent = 0;
let failed = 0;
let ending: { stop: () => void } | null = null;
let signOuts = 0;

/** `save` is called before the session ends, which waits for what it returns. The returned function takes it back. */
export function saveBeforeSignOut(save: () => unknown): () => void {
  savers.add(save);
  return () => void savers.delete(save);
}

/** A change is on its way to the server: the session does not end before the `answer`, whatever it is. */
export function changeSent(answer: Promise<unknown>): void {
  changes.add(answer);
  sent += 1;
  const answered = () => void changes.delete(answer);
  answer.then(answered, () => {
    failed += 1;
    answered();
  });
}

/**
 * Calls `signOut` once everything that is open is stored, or could not be. After SIGN_OUT_WAIT_MS it is called in any case,
 * and at once when the tab goes meanwhile. A second click neither shortens nor prolongs that.
 */
export function saveThenSignOut(signOut: () => void): void {
  if (ending) return;
  const own = {
    stop: () => {
      ending = null;
      clearTimeout(timer);
      window.removeEventListener('pagehide', end);
    },
  };
  const end = () => {
    if (ending !== own) return;
    own.stop();
    signOut();
  };
  const timer = setTimeout(end, SIGN_OUT_WAIT_MS);
  window.addEventListener('pagehide', end);
  ending = own;
  const saveAll = async () => {
    // The page stays on the screen until then. What is typed on it meanwhile is saved in the next round.
    for (let [sentBefore, failedBefore] = [-1, failed]; sent !== sentBefore && failed === failedBefore; ) {
      sentBefore = sent;
      await Promise.allSettled([...savers].map(async (save) => save()));
      while (changes.size > 0) await Promise.allSettled(changes);
    }
  };
  void saveAll().then(end);
}

/**
 * The session has ended, however it came to that. Nothing of this person is sent any more, and a "Log out" that still waits
 * must not end the session of the next one.
 */
export function signedOut(): void {
  signOuts += 1;
  changes.clear();
  ending?.stop();
  forgetLateSaves();
}

/**
 * The returned function tells whether the person who is signed in now still is. A save that had to wait asks it right before
 * it is sent: afterwards it would go out in the name of whoever has signed in on this computer meanwhile.
 */
export function untilSignOut(): () => boolean {
  const then = signOuts;
  return () => signOuts === then;
}
