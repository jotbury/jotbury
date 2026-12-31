// The one place that makes positions: the keys that hold the manual order of pages, blocks, database rows, properties,
// views and favourites.
//
// Postgres sorts text by the language rules of the database (its collation), not by character codes, and which rules
// production has is not something the code can know. So a key made here is a number written with a fixed count of
// digits: equally long digit strings sort by their value under every collation, and a longer string sorts after its own
// beginning. Letters are never made any more (keys up to 2026-12-22 were letters, and 'a' sorts before 'V' in one
// database and after it in another), but they stay valid: a new key may be an old key plus digits.
//
// What this file returns for a place between two existing keys are candidates. Only the database can compare an old key
// the way it sorts it, so apps/api/src/ordering.ts lets it pick the first one that fits, and renumbers the list when
// none does. Nothing outside the database may compare two positions.

/** Characters a position from an API caller may contain. */
export const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz';

// renumber_pages in rls.sql writes the same keys: change DIGITS, MIDDLE and STEP in both (order-lists.test.ts compares them).
//
// Twelve digits, because the version before 2026-12-22 renumbers a list, wrongly, as soon as a key is longer than 16
// characters, and makes every appended key one character longer. After a rollback these keys leave it four appends.
const DIGITS = 12;
const SPACE = 10n ** BigInt(DIGITS);
const MIDDLE = SPACE / 2n;
/**
 * The gap left between neighbours: 19 inserts fit at one spot before a key grows by a second block of digits, about 60
 * before the list is renumbered. Half a million items can be appended to a list before the last key grows.
 */
const STEP = 10n ** 6n;

const digits = (n: bigint): string => n.toString().padStart(DIGITS, '0');

/** A key as made here: anything, then a full block of digits. Null for the older keys made of letters. */
function numbered(key: string): { prefix: string; n: bigint } | null {
  const m = /^(.*?)(\d{12})$/s.exec(key);
  return m ? { prefix: m[1], n: BigInt(m[2]) } : null;
}

/** A key directly after everything that sorts up to `last`; the first key of an empty list when there is none. */
export function positionAfter(last: string | null | undefined): string {
  if (last == null) return digits(MIDDLE);
  const key = numbered(last);
  return key && key.n + STEP < SPACE ? key.prefix + digits(key.n + STEP) : last + digits(MIDDLE);
}

/** Keys that may lie between two neighbours (null: there is none on that side), best first. The database picks one. */
export function positionsBetween(before: string | null, after: string | null): string[] {
  if (after === null) return [positionAfter(before)];
  const next = numbered(after);
  if (before === null) {
    const lower = next ? [next.n > STEP ? next.n - STEP : next.n / 2n].map((n) => next.prefix + digits(n)) : [];
    return [...lower, digits(MIDDLE / 10n)];
  }
  const own = numbered(before);
  const candidates: string[] = [];
  if (own && next && own.prefix === next.prefix) candidates.push(own.prefix + digits((own.n + next.n) / 2n));
  if (next && next.prefix === before) candidates.push(before + digits(next.n / 2n));
  return [...candidates, positionAfter(before), before + digits(MIDDLE)];
}

/** `count` new keys in ascending order, with equal gaps and room on both sides: a whole list renumbered. */
export function positionsFor(count: number): string[] {
  const first = MIDDLE - (BigInt(count) / 2n) * STEP;
  return Array.from({ length: count }, (_, i) => digits(first + BigInt(i) * STEP));
}
