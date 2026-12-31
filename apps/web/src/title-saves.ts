/** The server said no, and would again. Anything else may pass: no connection, or a server that is busy. */
export function refusedForGood(error: unknown): boolean {
  const { status = 0 } = error as { status?: number };
  return status >= 400 && status < 500 && status !== 429;
}

/**
 * The text that could not be saved. The person is told so once, and once more if the server then refuses it: that one is not
 * sent again until it is changed. Whoever presses Enter sends it themselves: that is a new start, with a new `Failures`.
 */
export class Failures {
  private last: { text: string; refused: boolean } | null = null;

  /** The server said no to `text`, and would again. */
  refused(text: string): boolean {
    return this.last?.text === text && this.last.refused;
  }

  /** `text` could not be saved. Answers whether to tell the person. */
  add(text: string, error: unknown): boolean {
    const refused = refusedForGood(error);
    const told = this.last?.text === text && this.last.refused === refused;
    this.last = { text, refused };
    return !told;
  }
}

const onTheirWay = new Map<string, { title: string; abort: AbortController }>();

/**
 * Sends a new title to `address` with `send`. One title at a time per address, and the newest wins: an older one that is
 * still on its way is called back, so that it cannot arrive last. The answer is null when this title is on its way
 * already, or when it was called back: whoever sent the other one hears how that went.
 */
export async function sendTitle<T>(address: string, title: string, send: (signal: AbortSignal) => Promise<T>): Promise<T | null> {
  const older = onTheirWay.get(address);
  if (older?.title === title) return null;
  older?.abort.abort();
  const own = { title, abort: new AbortController() };
  onTheirWay.set(address, own);
  const arrived = () => {
    if (onTheirWay.get(address) === own) onTheirWay.delete(address);
  };
  return send(own.abort.signal).then(
    (answer) => {
      arrived();
      return answer;
    },
    (error: unknown) => {
      arrived();
      if (own.abort.signal.aborted) return null;
      throw error;
    },
  );
}
