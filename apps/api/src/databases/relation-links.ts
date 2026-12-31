// What a caller may see and change in a relation cell (pen-test finding L-1, owner decision 2026-12-20).
//
// A relation cell stores the ids of the rows it links to, and the caller may be unable to read some of them. Those links
// are left out of everything the caller gets, with no sign that they exist, and stay as they are through everything the
// caller saves. "Can read" is always row-level security's answer: a query on `pages` in the caller's own transaction.
//
// A row that was deleted for good can leave links to it behind. (A row in the trash still exists, and its links must be
// there when it is restored.) Such a dead link is not a hidden one: nobody could ever see or remove it. So a save drops it
// and a formula ignores it. Which of the two a cell held is known here and in SQL, and is never part of an answer.

import type { Prisma } from '@prisma/client';
import type { FilterOp } from '@jotbury/shared';
import { logWarn } from '../log.ts';

/** The row ids in a stored relation cell. */
export function linkIds(cell: unknown): string[] {
  return Array.isArray(cell) ? cell.filter((x): x is string => typeof x === 'string') : [];
}

/** Of `ids`, those of the rows the caller can read, in one query. */
export async function readableRowIds(tx: Prisma.TransactionClient, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await tx.page.findMany({ where: { id: { in: [...new Set(ids)] } }, select: { id: true } });
  return new Set(rows.map((r) => r.id));
}

/**
 * Whether the database can tell a row that is gone from one the caller cannot read: `page_is_gone` (rls.sql, block 34).
 * The app can start a few minutes before rls.sql is applied, and a call to a function that is not there would abort the
 * caller's transaction. Until then every link the caller cannot read counts as hidden.
 */
async function goneRowsKnown(tx: Prisma.TransactionClient): Promise<boolean> {
  const [{ ready }] = await tx.$queryRaw<{ ready: boolean }[]>`SELECT to_regprocedure('public.page_is_gone(text)') IS NOT NULL AS ready`;
  if (!ready) logWarn({ msg: 'page_is_gone is missing: apply prisma/rls.sql' });
  return ready;
}

/** `ids` in their order, without those of rows that were deleted for good. `readable`: those the caller can read. */
export async function withoutGoneRows(
  tx: Prisma.TransactionClient,
  ids: readonly string[],
  readable: { has(id: string): boolean },
): Promise<string[]> {
  const unread = ids.filter((id) => !readable.has(id));
  if (unread.length === 0 || !(await goneRowsKnown(tx))) return [...ids];
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT t.id FROM unnest(${unread}::text[]) AS t(id) WHERE public.page_is_gone(t.id)`;
  const gone = new Set(rows.map((r) => r.id));
  return ids.filter((id) => !gone.has(id));
}

/** What a save starts from: the links in a stored cell that lead somewhere, and which of them the caller can read. */
export async function livingLinks(
  tx: Prisma.TransactionClient,
  stored: readonly string[],
): Promise<{ links: string[]; readable: Set<string> }> {
  const readable = await readableRowIds(tx, stored);
  return { links: await withoutGoneRows(tx, stored, readable), readable };
}

/**
 * The cell to store when a caller saves `sent`, the whole list as they see it, over `stored`. Every link they cannot
 * read keeps its place; the places of the links they can read take `sent` in order, and what is left of it follows.
 */
export function mergeSentLinks(stored: readonly string[], readable: ReadonlySet<string>, sent: readonly string[]): string[] {
  const rest = [...sent];
  const kept = stored.flatMap((id) => (readable.has(id) ? rest.splice(0, 1) : [id]));
  return [...kept, ...rest];
}

/**
 * SQL of a filter on a relation cell of row `p`: it looks only at the links the caller can read, so neither the ids nor
 * the emptiness of a cell can be tested against a hidden link. With `idsParam` (has_any, has_none) only links to those
 * ids count. The readability check is a scalar subquery on purpose: it stays one primary-key lookup per link, where a
 * join could turn into a scan of every page.
 */
export function relationFilterSql(op: FilterOp, propParam: string, idsParam?: string): string {
  const wanted = idsParam ? `link.id = ANY(${idsParam}) AND ` : '';
  const exists =
    `EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'array' ` +
    `AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(v.value) AS link(id) WHERE ${wanted}(SELECT rp.id FROM pages rp WHERE rp.id = link.id) IS NOT NULL))`;
  return op === 'is_empty' || op === 'has_none' ? `NOT ${exists}` : exists;
}
