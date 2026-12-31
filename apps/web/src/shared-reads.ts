// Several parts of the screen show the same page and the same people, and each asks for them itself. Opening one page asked
// for that page six times and for the members four times, and twenty tabs that start together used up what one person may
// ask for in a minute (2026-12-23). Here such questions become one.

/** So long after it was asked, a question that is still on its way is shared. One that hangs must not hold up later ones. */
const SAME_MOMENT_MS = 2_000;

export interface SharedReads {
  /**
   * The answer to `key` for whoever holds `token`: of a question that is on its way, or of one asked less than `maxAgeMs`
   * ago, or else `ask()`. A question that failed is not remembered.
   */
  read<T>(token: string | null, key: string, ask: () => Promise<T>, maxAgeMs?: number): Promise<T>;
  /** Something was written: what was asked before may be out of date, also what is still on its way. */
  forget(): void;
}

export function createSharedReads(): SharedReads {
  const reads = new Map<string, { at: number; running: boolean; answer: Promise<unknown> }>();
  let owner: string | null = null;
  return {
    read<T>(token: string | null, key: string, ask: () => Promise<T>, maxAgeMs = 0): Promise<T> {
      if (token !== owner) reads.clear(); // never an answer that somebody else was given
      owner = token;
      const known = reads.get(key);
      const goodFor = known?.running ? Math.max(SAME_MOMENT_MS, maxAgeMs) : maxAgeMs;
      if (known && Math.abs(Date.now() - known.at) < goodFor) return known.answer as Promise<T>;
      const answer = ask();
      const read = { at: Date.now(), running: true, answer };
      reads.set(key, read);
      answer.then(
        () => (read.running = false),
        () => {
          if (reads.get(key) === read) reads.delete(key);
        },
      );
      return answer;
    },
    forget: () => reads.clear(),
  };
}
