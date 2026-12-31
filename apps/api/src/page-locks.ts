// One global lock order for every write that changes what a page shows (2026-12-17).
//
// The rule: before a transaction writes a page or anything under it (row values, blocks, a row page's title or
// position, a database's properties or views), it holds that page's row lock, and it took all the page locks it
// planned in ONE statement, in the global order, with FOR NO KEY UPDATE. The global order (page_lock_key in rls.sql)
// is: database row pages first, then every other page, each by id in byte order (COLLATE "C"); row pages come first
// because anything that writes a row holds it before the stamp reaches the page hosting its database. The page that hosts a
// database is added for every database row, because the commit-time "Edited" stamp (stamp_touched_pages in rls.sql)
// marks it too. The stamp then only meets pages this transaction already holds, and takes them in the same order.
//
// Why that is enough: page locks are only ever waited for in ascending order, and a lock on a value or block row
// is only ever taken while its page is held, so no transaction can wait for a row that a waiter of its own holds.
//
// A writer that discovers a page only after its first lock (a link that a concurrent save added, a row that a
// concurrent import committed) calls ensurePagesLocked before it writes there. Pages above every key it holds keep
// the order and are waited for normally; a page below would break the order, so it is taken with NOWAIT and, when
// another transaction holds it, the save answers 409 (nothing written, nothing waited for) instead of deadlocking.
import type { Prisma } from '@prisma/client';

export class PageLockConflictError extends Error {
  readonly statusCode = 409;
  constructor() {
    super('another save is changing a linked page; reload and try again');
  }
}

/** A page to move or copy is somewhere else now, or not every page moved although that was allowed a moment ago. */
export class PageMovedConflictError extends Error {
  readonly statusCode = 409;
  constructor() {
    super('the page changed while it was being moved; reload and try again');
  }
}

/**
 * One tree move at a time per workspace. Take it first, before any page lock and before reading where pages are: then
 * whoever waits here holds nothing, so it cannot be part of a deadlock, and what is read next includes the move before.
 * page_loop_guard in rls.sql takes the same lock when a page or a database gets a new place, for a writer that did not.
 */
export async function lockPageTree(tx: Prisma.TransactionClient, workspaceId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('jotbury:page-tree:' || ${workspaceId}, 0))`;
}

/** The database refused a write because it would put a page inside itself (page_loop_guard in rls.sql). */
export function isPageLoopError(e: unknown): boolean {
  return e instanceof Error && e.message.includes('page_loop');
}

interface Ledger {
  held: Set<string>;
  max: string | null;
}

const ledgers = new WeakMap<object, Ledger>();

function ledgerOf(tx: object): Ledger {
  let l = ledgers.get(tx);
  if (!l) {
    l = { held: new Set(), max: null };
    ledgers.set(tx, l);
  }
  return l;
}

/** Byte-order comparison of two lock keys, the same order as COLLATE "C" in the database. */
function byteLess(a: string, b: string): boolean {
  return Buffer.compare(Buffer.from(a), Buffer.from(b)) < 0;
}

/**
 * Lock the given pages (and the page hosting each database row among them) in the global order, unless this transaction
 * already holds them. With `databaseIds`, also every database's hosting page and all of its row pages (a write to a
 * whole column). Call it before the first write; call it again for pages found later. `workspaceId` bounds what can
 * be locked to a workspace the caller belongs to (as member or guest).
 */
export async function ensurePagesLocked(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  ids: Iterable<string | null | undefined>,
  databaseIds: readonly string[] = [],
): Promise<void> {
  const ledger = ledgerOf(tx);
  const missing = [...new Set([...ids].filter((id): id is string => typeof id === 'string' && !ledger.held.has(id)))];
  if (missing.length === 0 && databaseIds.length === 0) return;
  const rows = await tx.$queryRaw<Array<{ locked: string[] | null }>>`
    SELECT public.lock_pages_for_write(${workspaceId}, ${missing}::text[], ${[...databaseIds]}::text[], ${ledger.max}::text) AS locked
  `;
  const locked = rows[0].locked;
  if (locked === null) throw new PageLockConflictError();
  for (const key of locked) {
    ledger.held.add(key.slice(1)); // a key is '0' (database row) or '1' (any other page) followed by the id
    if (ledger.max === null || byteLess(ledger.max, key)) ledger.max = key;
  }
  // A requested id that is not a page of this workspace (deleted meanwhile, or never there) counts as handled: the
  // write that follows finds nothing, or fails, on its own.
  for (const id of missing) ledger.held.add(id);
}

/** An ordered list of pages: the rows of a database, or the pages under one parent (null: the top level). */
export type PageList = { workspaceId: string } & ({ databaseId: string } | { databaseId?: undefined; parentId: string | null });

/**
 * Give every page of a list a new position in its present order, pages the caller cannot see included (renumber_pages in
 * rls.sql). Locks them all in the global order; answers 409, like any late lock, when this transaction already holds a
 * higher page and one of them is busy.
 */
export async function renumberPages(tx: Prisma.TransactionClient, list: PageList): Promise<void> {
  const ledger = ledgerOf(tx);
  const parentId = list.databaseId === undefined ? list.parentId : null;
  const rows = await tx.$queryRaw<Array<{ top: string | null }>>`
    SELECT public.renumber_pages(${list.workspaceId}, ${parentId}, ${list.databaseId ?? null}, ${ledger.max}::text) AS top
  `;
  if (rows[0].top === null) throw new PageLockConflictError();
  ledger.max = rows[0].top; // the highest page held by now, whichever call took it
}

/** The pages hosting these databases (what a property, view or name write marks as edited). */
export async function ensureDatabaseHostsLocked(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  databaseIds: readonly string[],
): Promise<void> {
  const hosts = await tx.database.findMany({ where: { id: { in: [...databaseIds] } }, select: { pageId: true } });
  await ensurePagesLocked(tx, workspaceId, hosts.map((h) => h.pageId));
}

/** Pages this transaction created: no other transaction can see them, so they need no lock. */
export function markPagesCreated(tx: object, ids: Iterable<string>): void {
  const ledger = ledgerOf(tx);
  for (const id of ids) ledger.held.add(id);
}
