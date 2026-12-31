// Who may use how much of the thread that serves everybody (review 2026-12-22, LE-2). What a page of its size normally
// costs is free. Only what goes beyond is counted, per person and minute, over all their pages. Whoever has used it up is
// asked to come back to live editing in a minute; until then the browser saves over REST. Nobody is suspended for it: an
// honest person can get here with a great deal of text from hours offline. What the server has received of it by then waits
// in the room, and is tried once more when the minute is over (rooms.ts, setAside). If that is too much as well, its text
// goes into the page history (late-edits.ts).

const PERIOD_MS = 60_000;
/** The most an honest browser was seen to need in one go is 0.5 s: 3,000 lines written offline, put into the same place as
 *  3,000 lines of somebody else. In milliseconds of the machine the limits were measured on (work-limit.ts slowness). */
export const EXTRA_WORK_MS = 1_000;
/** Everybody whose name is kept has used extra work within a minute. */
const MAX_NAMES = 10_000;

interface Used {
  ms: number;
  /** When it is forgotten. */
  until: number;
  /** Used up: no live editing until then. */
  resting: boolean;
}

const used = new Map<string, Used>();

function current(who: string): Used | undefined {
  const entry = used.get(who);
  if (entry && entry.until <= Date.now()) used.delete(who);
  return used.get(who);
}

/** Milliseconds of extra work that `who` has left. */
export function extraWorkLeft(who: string): number {
  return Math.max(0, EXTRA_WORK_MS - (current(who)?.ms ?? 0));
}

export function useExtraWork(who: string, ms: number): void {
  if (ms <= 0) return;
  const entry = current(who) ?? { ms: 0, until: Date.now() + PERIOD_MS, resting: false };
  entry.ms += ms;
  used.set(who, entry);
  if (used.size > MAX_NAMES) used.delete(used.keys().next().value!);
  if (entry.ms >= EXTRA_WORK_MS) restFromLive(who);
}

/** No live editing for `who` for a minute from now. */
export function restFromLive(who: string): void {
  used.set(who, { ms: EXTRA_WORK_MS, until: Date.now() + PERIOD_MS, resting: true });
}

/** Seconds until `who` may edit live again, 0 when they may now. */
export function restingFor(who: string): number {
  const entry = current(who);
  return entry?.resting ? Math.ceil((entry.until - Date.now()) / 1000) : 0;
}

/** Everybody starts anew (clearCollabTicketState). */
export function forgetWork(): void {
  used.clear();
}
