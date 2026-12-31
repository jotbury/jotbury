/**
 * Pure column ordering helpers for database table views.
 */

export function pinTitleFirst(
  orderedIds: readonly string[],
  titlePropId?: string | null,
): string[] {
  if (!titlePropId) return [...orderedIds];
  const idx = orderedIds.indexOf(titlePropId);
  if (idx <= 0) return [...orderedIds];
  const next = orderedIds.filter((id) => id !== titlePropId);
  next.unshift(titlePropId);
  return next;
}

export function moveColumn(
  orderedIds: readonly string[],
  fromIndex: number,
  toIndex: number,
  titlePropId?: string | null,
): string[] {
  if (orderedIds.length === 0) return [];
  if (fromIndex < 0 || fromIndex >= orderedIds.length) return [...orderedIds];

  const clampedTo = Math.max(0, Math.min(toIndex, orderedIds.length - 1));
  const titleLocked = Boolean(titlePropId && orderedIds[0] === titlePropId);

  if (titleLocked && fromIndex === 0) {
    return [...orderedIds];
  }
  const targetIndex = titleLocked && clampedTo === 0 ? 1 : clampedTo;
  if (fromIndex === targetIndex) {
    return [...orderedIds];
  }

  const next = [...orderedIds];
  const [moved] = next.splice(fromIndex, 1);
  next.splice(targetIndex, 0, moved!);
  return pinTitleFirst(next, titlePropId);
}

export function nudgeColumn(
  orderedIds: readonly string[],
  propId: string,
  direction: 'left' | 'right',
  titlePropId?: string | null,
): string[] {
  const fromIndex = orderedIds.indexOf(propId);
  if (fromIndex === -1) return [...orderedIds];
  const delta = direction === 'left' ? -1 : 1;
  return moveColumn(orderedIds, fromIndex, fromIndex + delta, titlePropId);
}

export function reorderVisibleColumns(
  allOrderedIds: readonly string[],
  visibleOrderedIds: readonly string[],
  fromVisibleIndex: number,
  toVisibleIndex: number,
  titlePropId?: string | null,
): string[] {
  const nextVisible = moveColumn(
    visibleOrderedIds,
    fromVisibleIndex,
    toVisibleIndex,
    titlePropId,
  );
  const visibleSet = new Set(visibleOrderedIds);
  let vi = 0;
  const merged = allOrderedIds.map((id) =>
    visibleSet.has(id) ? nextVisible[vi++]! : id,
  );
  return pinTitleFirst(merged, titlePropId);
}
