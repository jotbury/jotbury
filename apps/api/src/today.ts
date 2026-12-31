// Which day it is where a person is. The web app names its time zone in every request (x-time-zone, apps/web/src/api.ts).
// Without one it is the day in UTC: for API keys, MCP, jobs and an older browser tab, and for everything that is worked out
// once and stored for all (formulas), because the date of one person must not get to the others.

import type { FastifyRequest } from 'fastify';
import type { FilterResolveContext } from '@jotbury/shared';

const DAY_MS = 86_400_000;
/** The longest names of the time zone database have about 30 characters. */
const MAX_ZONE_LENGTH = 64;

/** The time zone a request names, as this server writes it; undefined when there is none, or none that the server knows. */
export function timeZoneOf(req: Pick<FastifyRequest, 'headers'>): string | undefined {
  const name = req.headers['x-time-zone'];
  if (typeof name !== 'string' || name.length > MAX_ZONE_LENGTH || !/^[a-z]/i.test(name)) return undefined;
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: name }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

/** What the clocks in the zone show at a moment, as if they showed UTC. */
function clockIn(timeZone: string): (ms: number) => number {
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
  });
  return (ms) => {
    const at = Object.fromEntries(format.formatToParts(ms).map((p) => [p.type, Number(p.value)]));
    return Date.UTC(at.year, at.month - 1, at.day, at.hour, at.minute, at.second);
  };
}

/** The date in the zone, in UTC without one: YYYY-MM-DD. The only place of the server that works out what day it is for somebody. */
export function todayIn(timeZone: string | undefined, nowMs = Date.now()): string {
  return new Date(timeZone ? clockIn(timeZone)(nowMs) : nowMs).toISOString().slice(0, 10);
}

/** The moment a day begins in the zone, in UTC without one: midnight, or the first moment after it where the clocks skip midnight. */
export function startOfDayIn(day: string, timeZone = 'UTC'): string {
  const clock = clockIn(timeZone);
  const midnight = Date.parse(day);
  // With the difference to UTC of the day before and of the day after: they are not the same when the clocks change.
  const starts = [midnight - DAY_MS, midnight + DAY_MS].map((ms) => midnight - (clock(ms) - ms));
  return new Date(Math.min(...starts.filter((ms) => clock(ms) >= midnight))).toISOString();
}

/** Who looks at a view, what "today" is for them, and when a day begins there. */
export function filterContext(userId: string, timeZone: string | undefined): FilterResolveContext {
  return { userId, today: todayIn(timeZone), startOfDay: (day) => startOfDayIn(day, timeZone) };
}
