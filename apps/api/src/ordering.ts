// The manual order of rows and pages: finding a position for one item next to another.
//
// One operation, "put this item directly after (or before) that one", is all a drag or a duplicate needs. It names the
// item and its neighbour, so it is the same whatever part of the list the browser has loaded, filtered or sorted, and it
// writes one page. Every comparison of two positions is made by the database, with the collation it sorts lists by;
// packages/shared/src/position.ts only proposes keys. When none fits (equal, very long or oddly sorting older positions)
// the whole list is renumbered once in its present order, and then one does.
import type { Prisma } from '@prisma/client';
import { positionsBetween, positionsFor } from '@jotbury/shared';
import { refusedWrite } from './databases/page-access.ts';
import { ensurePagesLocked, renumberPages, type PageList } from './page-locks.ts';

/** The order pages are listed in; rows of a database: position, then id. Both match renumber_pages in rls.sql. */
export const PAGE_ORDER = [{ position: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }] satisfies Prisma.PageOrderByWithRelationInput[];

/** Longer keys are not made: the list is renumbered instead, which also shortens what older versions left behind. */
const MAX_KEY_LENGTH = 64;

/** Where an item goes: directly after or before another item of the list, or (null) to the end. */
export type Spot = { side: 'after' | 'before'; id: string } | null;

/** The spot a request means by its anchors. With both, they are the two sides of one gap: the item below it decides. */
export function spotOf(input: { beforeId?: string | null; afterId?: string | null }): Spot {
  if (input.afterId) return { side: 'before', id: input.afterId };
  return input.beforeId ? { side: 'after', id: input.beforeId } : null;
}

/**
 * A free position for that spot among the pages the caller can see, trashed and archived ones included; null when there
 * is none. Pages the caller cannot see are not taken into account: they keep their place, and the answer cannot tell
 * that they exist.
 */
async function findPosition(tx: Prisma.TransactionClient, list: PageList, spot: Spot, movingId: string | null): Promise<string | null> {
  const params: unknown[] = [];
  const param = (value: unknown) => `$${params.push(value)}::text`;
  const rows = list.databaseId !== undefined;
  const inList = rows
    ? `p.database_id = ${param(list.databaseId)}`
    : `p.workspace_id = ${param(list.workspaceId)} AND p.database_id IS NULL AND p.parent_id IS NOT DISTINCT FROM ${param(list.parentId)}`;
  // The order the lists are read in. The first column alone narrows the search through pages_database_id_position_idx.
  const key = (alias: string) => (rows ? `(${alias}.position, ${alias}.id)` : `(${alias}.position, ${alias}.created_at, ${alias}.id)`);
  const others = `SELECT p.position FROM pages p WHERE ${inList} AND p.id <> ${param(movingId ?? '')}`;
  const nearest = (side: 'after' | 'before', anchor: string) => {
    const [op, direction] = side === 'after' ? ['>', 'ASC'] : ['<', 'DESC'];
    const order = rows ? `p.position ${direction}, p.id ${direction}` : `p.position ${direction}, p.created_at ${direction}, p.id ${direction}`;
    return `(${others} AND ${key('p')} ${op} (SELECT ${key('a').slice(1, -1)} FROM pages a WHERE a.id = ${anchor}) ORDER BY ${order} LIMIT 1)`;
  };
  let before: string;
  let after: string;
  if (spot === null) {
    before = `(${others} ORDER BY p.position DESC LIMIT 1)`;
    after = 'NULL::text';
  } else {
    const anchor = param(spot.id);
    const own = `(SELECT a.position FROM pages a WHERE a.id = ${anchor})`;
    before = spot.side === 'after' ? own : nearest('before', anchor);
    after = spot.side === 'after' ? nearest('after', anchor) : own;
  }
  const [neighbours] = await tx.$queryRawUnsafe<Array<{ before: string | null; after: string | null }>>(
    `SELECT ${before} AS before, ${after} AS after`,
    ...params,
  );
  const candidates = positionsBetween(neighbours.before, neighbours.after).filter((c) => c.length <= MAX_KEY_LENGTH);
  const [fit] = await tx.$queryRaw<Array<{ position: string }>>`
    SELECT c.position FROM unnest(${candidates}::text[]) WITH ORDINALITY AS c(position, n)
     WHERE (${neighbours.before}::text IS NULL OR c.position > ${neighbours.before}::text)
       AND (${neighbours.after}::text IS NULL OR c.position < ${neighbours.after}::text)
     ORDER BY c.n LIMIT 1
  `;
  return fit?.position ?? null;
}

/**
 * The position for a row at that spot. Locks `pageIds`, and with them the page hosting the database, which every writer
 * of a row's position holds: two people moving rows take turns, and each sees where the other one left them. The first
 * look, without a lock, only tells whether the rows will have to be renumbered, so that they can all be locked in order.
 */
export async function placeRow(
  tx: Prisma.TransactionClient,
  list: PageList & { databaseId: string },
  spot: Spot,
  movingId: string | null,
  pageIds: readonly string[],
): Promise<string> {
  const room = await findPosition(tx, list, spot, movingId);
  await ensurePagesLocked(tx, list.workspaceId, pageIds, room === null ? [list.databaseId] : []);
  return settle(tx, list, spot, movingId);
}

/**
 * The position for a page at that spot under its parent. Pages have no hosting page to take turns on, so moves under one
 * parent take turns on an advisory lock, always before any page lock. The caller locks the page it moves afterwards.
 */
export async function placePage(
  tx: Prisma.TransactionClient,
  list: PageList & { databaseId?: undefined },
  spot: Spot,
  movingId: string | null,
): Promise<string> {
  await takeTurn(tx, `jotbury:page-order:${list.workspaceId}:${list.parentId ?? ''}`);
  return settle(tx, list, spot, movingId);
}

/** Wait until no other transaction holds this turn, and hold it until this one ends. */
export async function takeTurn(tx: Prisma.TransactionClient, turn: string): Promise<void> {
  await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtextextended(${turn}, 0))) AS l`;
}

async function settle(tx: Prisma.TransactionClient, list: PageList, spot: Spot, movingId: string | null): Promise<string> {
  const position = await findPosition(tx, list, spot, movingId);
  if (position !== null) return position;
  await renumberPages(tx, list).catch(refusedWrite); // the caller's role may be gone since they began to wait
  return (await findPosition(tx, list, spot, movingId))!; // after a renumbering there is room between any two neighbours
}

/**
 * These rows trade places among themselves, so that they come in this order; every other row (not loaded, filtered out,
 * hidden) stays where it is. A sort that is removed leaves its order behind this way, and a browser tab opened before
 * 2026-12-22 sends every row it has loaded when one is dropped.
 * `ids` are distinct rows of this database. One that is deleted by now, or that the caller cannot see any more, is left out.
 * False: the caller may not write one of them.
 * `edited` false: "Last edited" of the rows stays as it is, as in a renumbering, because nobody has worked on them.
 */
export async function arrangeRows(
  tx: Prisma.TransactionClient,
  list: PageList & { databaseId: string },
  ids: readonly string[],
  hostPageId: string,
  { edited } = { edited: true },
): Promise<boolean> {
  // Equal positions are one place, not two, so such rows cannot trade places before the list is renumbered. One pass over
  // the database: a join of its rows with themselves checks the caller's rights once per pair under a bad estimate.
  const tied = async () => {
    const found = await tx.$queryRaw<unknown[]>`
      SELECT p.position FROM pages p WHERE p.database_id = ${list.databaseId} GROUP BY p.position HAVING count(*) > 1 LIMIT 1`;
    return found.length > 0;
  };
  await ensurePagesLocked(tx, list.workspaceId, [hostPageId, ...ids], (await tied()) ? [list.databaseId] : []);
  if (await tied()) await renumberPages(tx, list).catch(refusedWrite);
  const places = await tx.page.findMany({
    where: { id: { in: [...ids] } },
    orderBy: [{ position: 'asc' }, { id: 'asc' }],
    select: { id: true, position: true },
  });
  const now = new Map(places.map((p) => [p.id, p.position]));
  const changes = ids.filter((id) => now.has(id)).map((id, i) => [id, places[i].position] as const).filter(([id, position]) => now.get(id) !== position);
  const stamps = (on: boolean) => tx.$executeRaw`SELECT set_config('jotbury.renumbering', ${on ? '' : '1'}, true)`; // rls.sql, block 29
  if (!edited) await stamps(false);
  const written = await tx.$executeRaw`
    UPDATE pages p SET position = ${JSON.stringify(Object.fromEntries(changes))}::jsonb ->> p.id
     WHERE p.id = ANY(${changes.map(([id]) => id)}::text[])`.catch(refusedWrite); // the page of a row can be locked
  if (!edited) await stamps(true);
  return written === changes.length;
}

/** The items of a short list whose position changes when it is written in this order. */
export function renumbered(all: ReadonlyArray<{ id: string; position: string }>, orderedIds: readonly string[]): Array<{ id: string; position: string }> {
  const now = new Map(all.map((item) => [item.id, item.position]));
  const positions = positionsFor(orderedIds.length);
  return orderedIds.map((id, i) => ({ id, position: positions[i] })).filter((item) => now.get(item.id) !== item.position);
}

/**
 * Positions for the copies of these items, given in the order they are read in, one or more lists together. A copy has a
 * new id, so items whose positions are equal, which their ids keep in order, would change places if it took them over.
 */
export function positionsForCopies<T extends { id: string }>(items: readonly T[], listOf: (item: T) => string | null): Map<string, string> {
  const lists = new Map(items.map((item) => [listOf(item), [] as string[]]));
  for (const item of items) lists.get(listOf(item))!.push(item.id);
  return new Map([...lists.values()].flatMap((ids) => positionsFor(ids.length).map((position, i) => [ids[i], position] as const)));
}

/**
 * Where a page of a list ended: its last item. Positions made before 2026-12-22 grew by a character with every new item
 * and a cursor travels in the URL, so of a long one only the beginning is kept (`cut`) and the id stands in for it.
 */
export interface ListCursor {
  position: string;
  cut?: boolean;
  id: string;
}

export function listCursor(last: { position: string; id: string }): ListCursor {
  const { id, position } = last;
  return position.length > MAX_KEY_LENGTH ? { position: position.slice(0, MAX_KEY_LENGTH), cut: true, id } : { position, id };
}

/** One page of a list read in order of position, then id. */
export interface ListPage {
  take: number;
  cursor: ListCursor | null;
}

/**
 * The items after a cursor, for a Prisma filter: the database compares, not the server. `current` is where the cursor's
 * item is now, which differs when the list was renumbered since: everything after either place is returned, so an item
 * may come twice, but none is left out.
 */
export function afterCursor(cursor: ListCursor, current: string | undefined) {
  const places = cursor.cut && current !== undefined ? [current] : [cursor.position, current ?? cursor.position];
  return places.flatMap((position) => [{ position: { gt: position } }, { position, id: { gt: cursor.id } }]);
}

/** A short list held in memory, with one item moved to that spot. The anchor must be another item of the list. */
export function moveInList(ids: readonly string[], movingId: string, spot: Spot): string[] {
  const next = ids.filter((id) => id !== movingId);
  const at = spot === null ? next.length : next.indexOf(spot.id) + (spot.side === 'after' ? 1 : 0);
  next.splice(at, 0, movingId);
  return next;
}
