// How long a request that queries the rows of a database may take, and how many heavy ones run at once.
//
// Every such request starts as an ordinary one: 5 s, in Postgres as well as here. If it turns out to read a live formula,
// whose value has to be worked out for every row first (live-columns.ts), it starts again as a heavy one. That may take
// longer, so only a few run at once, fewer still for one user, and a request waits for its turn before it takes a
// database connection. So whoever asks for many of them waits for their own, and nobody else's page load does.

import type { Prisma } from '@prisma/client';
import { logWarn } from '../log.ts';
import { withIdentity } from '../middleware/auth.ts';

/**
 * No statement runs longer, in Postgres too: a transaction that has timed out here leaves its last statement running
 * there. The longest one of a heavy request takes about 1.4 s for 50,000 rows.
 */
const STATEMENT_TIMEOUT_MS = 5000;
const HEAVY = { timeout: 25_000 };
/**
 * A heavy request that could not end this long after it came in is not started any more: the gateway in front of the app
 * gives up after 100 s. Waiting costs nobody else anything, so it is long enough for a page with many views of a large
 * database, which asks for the rows and the footer of each at once.
 */
const REQUEST_MS = 90_000;

/** The request was stopped, and may work later or with a simpler filter: a 503 with this message. */
export class RowQueryStoppedError extends Error {}

/** Thrown inside withRowQuery by a query that finds it has live formulas to work out: it is run again when it is its turn. */
export class HeavyQueryError extends Error {}

/**
 * Turns for heavy work: `atOnce` in all and `perUser` for one user. A free turn goes to whoever has the fewest running,
 * and among those to who has waited longest.
 */
export class Turns {
  private readonly running: string[] = [];
  private readonly waiting: Array<{ user: string; start: () => void }> = [];
  private readonly atOnce: number;
  private readonly perUser: number;

  constructor(atOnce: number, perUser: number) {
    this.atOnce = atOnce;
    this.perUser = perUser;
  }

  async take<T>(user: string, work: () => Promise<T>, waitMs: number): Promise<T> {
    const tooLate = () => new RowQueryStoppedError('too many large requests at once, try again in a moment');
    if (waitMs <= 0) throw tooLate();
    await new Promise<void>((resolve, reject) => {
      const turn = { user, start: () => (clearTimeout(timer), resolve()) };
      const timer = setTimeout(() => {
        this.waiting.splice(this.waiting.indexOf(turn), 1);
        reject(tooLate());
      }, waitMs);
      this.waiting.push(turn);
      this.next();
    });
    try {
      return await work();
    } finally {
      this.running.splice(this.running.indexOf(user), 1);
      this.next();
    }
  }

  private next(): void {
    if (this.running.length >= this.atOnce) return;
    const runningOf = (user: string) => this.running.filter((u) => u === user).length;
    const [turn] = this.waiting.filter((t) => runningOf(t.user) < this.perUser).sort((a, b) => runningOf(a.user) - runningOf(b.user));
    if (!turn) return;
    this.waiting.splice(this.waiting.indexOf(turn), 1);
    this.running.push(turn.user);
    turn.start();
  }
}

const heavyTurns = new Turns(4, 2);

/** When a request that comes in now has to be done. One that calls withRowQuery more than once passes the same to each. */
export const requestDeadline = (): number => performance.now() + REQUEST_MS;

/** Postgres stopped a statement (57014), or the transaction ran out of time or found no free connection (P2028). */
function ranOutOfTime(err: unknown): boolean {
  const { code, meta, message } = err as { code?: string; meta?: { code?: string }; message?: string };
  return code === 'P2028' || meta?.code === '57014' || String(message).includes('code: "57014"');
}

/** Run a read of a database's rows as `userId`. `heavy` tells `query` whether it may work out live formulas (see above). */
export async function withRowQuery<T>(
  userId: string,
  query: (tx: Prisma.TransactionClient, heavy: boolean) => Promise<T>,
  deadline = requestDeadline(),
): Promise<T> {
  const run = (heavy: boolean) =>
    withIdentity(
      userId,
      async (tx) => {
        await tx.$executeRaw`SELECT set_config('statement_timeout', ${String(STATEMENT_TIMEOUT_MS)}, true)`;
        return query(tx, heavy);
      },
      heavy ? HEAVY : undefined,
    );
  try {
    return await run(false).catch((err: unknown) => {
      if (err instanceof HeavyQueryError) return heavyTurns.take(userId, () => run(true), deadline - performance.now() - HEAVY.timeout);
      throw err;
    });
  } catch (err) {
    if (!ranOutOfTime(err)) throw err;
    logWarn({ msg: 'row query stopped: out of time', code: (err as { code?: string }).code });
    throw new RowQueryStoppedError('this took too long and was stopped: try again, or use fewer or simpler filters and sorts');
  }
}
