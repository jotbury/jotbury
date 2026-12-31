// The Notion import runs beside people who write. It may write over a page, a row or a table only as long as that is what it
// has looked at, and what it remembers of it has to be what its own write left there. Both hold only in the transaction that
// writes, while it has the lock on the page (page-locks.ts), so the services that write let the import look there.
import type { Prisma } from '@prisma/client';

export interface WriteWatch {
  /** With the lock, before anything is written. When it throws, nothing is. */
  before?(tx: Prisma.TransactionClient): Promise<void>;
  /** When everything is written, still with the lock. */
  after(tx: Prisma.TransactionClient): Promise<void>;
}

/** A transaction that somebody may look at when it is done. Without a watch it is what it was. */
export const watched =
  <T>(watch: WriteWatch | undefined, write: (tx: Prisma.TransactionClient) => Promise<T>) =>
  async (tx: Prisma.TransactionClient): Promise<T> => {
    const done = await write(tx);
    await watch?.after(tx);
    return done;
  };
