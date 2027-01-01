/**
 * Pure column ordering helpers for database table views.
 */

export function moveColumn(
  orderedIds: readonly string[],
  fromIndex: number,
  toIndex: number,
): string[] {
  if (orderedIds.length === 0) return [];
  if (fromIndex < 0 || fromIndex >= orderedIds.length) return [...orderedIds];

  const clampedTo = Math.max(0, Math.min(toIndex, orderedIds.length - 1));
  if (fromIndex === clampedTo) {
    return [...orderedIds];
  }

  const next = [...orderedIds];
  const [moved] = next.splice(fromIndex, 1);
  next.splice(clampedTo, 0, moved!);
  return next;
}

export function nudgeColumn(
  orderedIds: readonly string[],
  propId: string,
  direction: 'left' | 'right',
): string[] {
  const fromIndex = orderedIds.indexOf(propId);
  if (fromIndex === -1) return [...orderedIds];
  const delta = direction === 'left' ? -1 : 1;
  return moveColumn(orderedIds, fromIndex, fromIndex + delta);
}

export function reorderVisibleColumns(
  allOrderedIds: readonly string[],
  visibleOrderedIds: readonly string[],
  fromVisibleIndex: number,
  toVisibleIndex: number,
): string[] {
  const nextVisible = moveColumn(
    visibleOrderedIds,
    fromVisibleIndex,
    toVisibleIndex,
  );
  const visibleSet = new Set(visibleOrderedIds);
  let vi = 0;
  return allOrderedIds.map((id) =>
    visibleSet.has(id) ? nextVisible[vi++]! : id,
  );
}
