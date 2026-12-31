import { useEffect, useLayoutEffect, useRef } from 'react';
import { saveBeforeSignOut, saveThenSignOut } from './sign-out.ts';

/** Calls `save` before "Log out" ends the session, which waits for what `save` returns (sign-out.ts). */
export function useSaveBeforeSignOut(save: () => unknown): void {
  const latest = useRef(save);
  latest.current = save;
  useEffect(() => saveBeforeSignOut(() => latest.current()), []);
}

/**
 * Calls `save` when the person leaves, perhaps in the middle of typing: the tab is closed, refreshed or no longer on the
 * screen, this part of the page makes way for another, or the person signs out. It is often called more than once for one
 * goodbye.
 */
export function useSaveBeforeLeaving(save: () => unknown): void {
  const latest = useRef(save);
  latest.current = save;
  useSaveBeforeSignOut(save);
  useEffect(() => {
    const leaving = () => latest.current();
    const hidden = () => {
      if (document.visibilityState === 'hidden') leaving();
    };
    window.addEventListener('pagehide', leaving);
    document.addEventListener('visibilitychange', hidden);
    return () => {
      window.removeEventListener('pagehide', leaving);
      document.removeEventListener('visibilitychange', hidden);
      leaving();
    };
  }, []);
}

/** The browser asks before the tab is closed, reloaded or left. The question and its words are its own. */
function askFirst(event: BeforeUnloadEvent): void {
  event.preventDefault();
  event.returnValue = true; // what browsers before 2023 look at
}

/**
 * While `unsaved`, the browser asks before the tab is closed, reloaded or left: what is typed would be lost. Set in the
 * same step as what the page shows, so "Saved" on the screen means no question.
 */
export function useAskBeforeLeaving(unsaved: boolean): void {
  useLayoutEffect(() => {
    if (!unsaved) return;
    window.addEventListener('beforeunload', askFirst);
    return () => window.removeEventListener('beforeunload', askFirst);
  }, [unsaved]);
}

/** The same where only that moment tells: `sends` is called then, and is true when it has sent words that are not stored yet. */
export function useSendAndAskBeforeLeaving(sends: () => boolean): void {
  const latest = useRef(sends);
  latest.current = sends;
  useLayoutEffect(() => {
    const ask = (event: BeforeUnloadEvent) => {
      if (latest.current()) askFirst(event);
    };
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
  }, []);
}

/** Jotbury itself opens another address. What is open is stored first, as for "Log out", so the browser has nothing to ask. */
export function openAddress(url: string): void {
  saveThenSignOut(() => window.location.assign(url));
}
