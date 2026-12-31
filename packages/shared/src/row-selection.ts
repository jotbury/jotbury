export const MAX_BULK_UPDATE_ROWS = 100;

export function toggleRowSelection(selected: ReadonlySet<string>, rowId: string): Set<string> {
  const next = new Set(selected);
  if (next.has(rowId)) {
    next.delete(rowId);
  } else {
    next.add(rowId);
  }
  return next;
}

export function selectRowRange(
  selected: ReadonlySet<string>,
  orderedRowIds: readonly string[],
  anchorId: string | null,
  targetId: string,
): Set<string> {
  const targetIdx = orderedRowIds.indexOf(targetId);
  if (targetIdx === -1) {
    return new Set(selected);
  }
  const next = new Set(selected);
  const anchorIdx = anchorId === null ? -1 : orderedRowIds.indexOf(anchorId);
  if (anchorIdx === -1) {
    next.add(targetId);
    return next;
  }
  const start = Math.min(anchorIdx, targetIdx);
  const end = Math.max(anchorIdx, targetIdx);
  for (let i = start; i <= end; i += 1) {
    next.add(orderedRowIds[i]!);
  }
  return next;
}

export function areAllRowsSelected(
  selected: ReadonlySet<string>,
  orderedRowIds: readonly string[],
): boolean {
  return orderedRowIds.length > 0 && orderedRowIds.every((id) => selected.has(id));
}

export function selectAllRows(
  selected: ReadonlySet<string>,
  orderedRowIds: readonly string[],
): Set<string> {
  if (orderedRowIds.length === 0 || areAllRowsSelected(selected, orderedRowIds)) {
    return new Set();
  }
  return new Set(orderedRowIds);
}

export function pruneRowSelection(
  selected: ReadonlySet<string>,
  visibleRowIds: readonly string[],
): Set<string> {
  const visibleSet = new Set(visibleRowIds);
  const next = new Set<string>();
  for (const id of selected) {
    if (visibleSet.has(id)) {
      next.add(id);
    }
  }
  return next;
}

export function orderedSelectedIds(
  selected: ReadonlySet<string>,
  orderedRowIds: readonly string[],
): string[] {
  return orderedRowIds.filter((id) => selected.has(id));
}
