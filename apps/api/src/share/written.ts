// How much is written through one public link in a minute, whoever writes and from however many addresses. The limits per
// address do not stop a sender with many of them, and the limit on the page history (rls.sql, section 38) only counts
// what stays: each save also leaves the text that it replaces in the files of the database until that is cleared away.
//
// Eight people who type on a page of 50,000 words save 25 MB in a minute at most (measured 2026-12-22).

const PER_MINUTE = 30_000_000;
const MINUTE = 60_000;

/** The links written through in the last minute, in the order in which their minutes end. In the memory of this server. */
const minutes = new Map<string, { bytes: number; ends: number }>();

/**
 * Counts a save of so many bytes, before it is made: many at once must not all find room. When there is none, in how many
 * seconds there will be (1 to 60); otherwise how to take the save back if it is not stored, as for a link that does not exist.
 */
export function countWritten(link: string, bytes: number, now = performance.now()): { retryAfter: number } | { takeBack: () => void } {
  for (const [other, { ends }] of minutes) {
    if (ends > now) break;
    minutes.delete(other);
  }
  const minute = minutes.get(link) ?? { bytes: 0, ends: now + MINUTE };
  if (minute.bytes + bytes > PER_MINUTE) return { retryAfter: Math.ceil((minute.ends - now) / 1000) };
  minute.bytes += bytes;
  minutes.set(link, minute);
  return {
    takeBack: () => {
      minute.bytes -= bytes;
      if (minute.bytes === 0 && minutes.get(link) === minute) minutes.delete(link);
    },
  };
}

export const linksCounted = (): number => minutes.size;
