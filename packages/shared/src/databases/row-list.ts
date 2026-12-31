// The part of an ordered list a browser has loaded, and what happens to it when an item is dropped or more are loaded.
// A drop names one other item, never the whole list: the browser may hold only the first rows, or those a search shows.

/** Where a dropped item goes: directly after `beforeId`, or directly before `afterId` (the names the API uses). */
export type DropSpot = { beforeId: string; afterId?: undefined } | { afterId: string; beforeId?: undefined };

/** Dragged down, an item lands after the one it is dropped on; dragged up, before it. Null: there is nothing to move. */
export function dropSpot(ids: readonly string[], movedId: string, targetId: string): DropSpot | null {
  const from = ids.indexOf(movedId);
  const to = ids.indexOf(targetId);
  if (from === -1 || to === -1 || from === to) return null;
  return from < to ? { beforeId: targetId } : { afterId: targetId };
}

/** The list with one item moved to that spot, every other item in its place; as it was when one of the two has gone. */
export function moveItem<T extends { id: string }>(items: readonly T[], movedId: string, spot: DropSpot): T[] {
  const moved = items.filter((item) => item.id === movedId);
  const next = items.filter((item) => item.id !== movedId);
  const target = next.findIndex((item) => item.id === (spot.beforeId ?? spot.afterId));
  if (moved.length === 0 || target === -1) return [...items];
  next.splice(spot.beforeId === undefined ? target : target + 1, 0, ...moved);
  return next;
}

/**
 * The loaded rows plus the next page of them, each row once. `late` names rows this browser put at its own end although
 * the server has rows in between that are not loaded yet, such as a new one: they stay last until their page arrives.
 */
export function appendRowPage<T extends { id: string }>(loaded: readonly T[], page: readonly T[], late: ReadonlySet<string>): T[] {
  const arrived = new Set(page.map((row) => row.id));
  const rest = loaded.filter((row) => !arrived.has(row.id));
  return [...rest.filter((row) => !late.has(row.id)), ...page, ...rest.filter((row) => late.has(row.id))];
}
