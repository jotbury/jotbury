import { mayPass, retryDelayMs } from './read-until-loaded.ts';

/** How long typing must pause before it is saved. */
const PAUSE_MS = 600;
/** The longest wait after which a save is repeated by itself. The limits per minute ask for 60 seconds at most. */
const LONGEST_WAIT_MS = 120_000;

/** The longest pause between two tries when the server did not say when to come back. */
const REPEAT_MS = 30_000;

/** Whether the server asks for another try soon: 503 and 429 with Retry-After. */
function askedToRepeat(error: unknown): boolean {
  const { status, retryAfterMs } = (error ?? {}) as { status?: unknown; retryAfterMs?: unknown };
  return (status === 503 || status === 429) && typeof retryAfterMs === 'number' && retryAfterMs <= LONGEST_WAIT_MS;
}

/** Whether the save failed without a word about when to come back: no network, a lost answer, a server that is away. */
function gotNowhere(error: unknown): boolean {
  const { status, retryAfterMs } = (error ?? {}) as { status?: unknown; retryAfterMs?: unknown };
  return mayPass(error) && status !== 429 && !(status === 503 && typeof retryAfterMs === 'number');
}

/**
 * Saves a text while it is being written. Call `changed` after every change, and `online` when the browser has a network
 * again. `send` stores the text as it is at that moment, so the newest is always the one sent, and never two at once.
 * A save that did not get through is repeated by itself, after 1, 2, 4, 8 and 16 seconds and then every 30. For that `send`
 * has to refuse (409) once somebody else has written since, or a text from ten minutes ago would replace theirs.
 * `saved` is called only when `send` has succeeded and nothing has changed since; `refused` when the server does not take
 * the text for what it contains (400, 413: too large, above all) or not before hours have passed (429): the next change is
 * what is sent next.
 */
export function saveLatest(send: () => Promise<void>, on: { saving: () => void; saved: () => void; refused: () => void }) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sending = false;
  let unsaved = false; // changed since the last save began, or to be repeated
  let failures = 0;
  let notBefore = 0;

  function plan(ms = PAUSE_MS): void {
    clearTimeout(timer);
    timer = setTimeout(() => void save(), Math.max(ms, notBefore - Date.now()));
  }

  async function save(): Promise<void> {
    sending = true;
    unsaved = false;
    let repeatIn: number | undefined;
    try {
      await send();
      failures = 0;
      if (!unsaved) on.saved();
    } catch (error) {
      if (askedToRepeat(error)) {
        failures += 1;
        notBefore = Date.now() + retryDelayMs(failures, error);
        unsaved = true;
      } else if (gotNowhere(error)) {
        failures += 1;
        // What was typed meanwhile does not wait for that.
        if (!unsaved) repeatIn = Math.min(REPEAT_MS, 1000 * 2 ** (failures - 1));
        unsaved = true;
      }
      const { status } = (error ?? {}) as { status?: unknown };
      if (!unsaved && (status === 400 || status === 413 || status === 429)) on.refused();
    }
    sending = false;
    if (unsaved) plan(repeatIn);
  }

  return {
    changed(): void {
      unsaved = true;
      on.saving();
      if (!sending) plan();
    },
    online(): void {
      failures = 0; // a save that the change of network has just broken off is repeated soon
      if (unsaved && !sending) plan(0);
    },
  };
}
