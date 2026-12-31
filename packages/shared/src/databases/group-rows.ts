export interface GroupRowLike {
  id: string;
  values: Record<string, unknown>;
}

export interface GroupPropertyLike {
  id: string;
  type: string;
  config?: unknown;
}

export interface GroupHeaderInput {
  key: string | null;
  label: string;
  color?: string | null;
  /** All rows of the group on the server, loaded or not. */
  count?: number;
}

export interface GroupMemberInput {
  userId: string;
  user: { name: string };
}

export interface RowGroup<TRow extends GroupRowLike> {
  key: string | null;
  label: string;
  color: string;
  rows: TRow[];
  /** The rows of the group, those that are not loaded yet included. */
  count: number;
}

function pushToBucket<TRow extends GroupRowLike>(
  byKey: Map<string | null, TRow[]>,
  key: string | null,
  row: TRow,
): void {
  const existing = byKey.get(key);
  if (existing) {
    existing.push(row);
  } else {
    byKey.set(key, [row]);
  }
}

function readOptions(config: unknown): Array<{ id: string; name: string; color?: string }> {
  if (!config || typeof config !== 'object') return [];
  const raw = (config as { options?: unknown }).options;
  return Array.isArray(raw) ? raw : [];
}

/** What a board is grouped by: the property chosen in the view, else the first status, else the first select. */
export function boardGroupProperty<P extends GroupPropertyLike>(properties: readonly P[], chosenId: string | undefined): P | null {
  return (
    properties.find((p) => p.id === chosenId) ??
    properties.find((p) => p.type === 'status') ??
    properties.find((p) => p.type === 'select') ??
    null
  );
}

function bucketRows<TRow extends GroupRowLike>(groupProp: GroupPropertyLike, rows: readonly TRow[]): Map<string | null, TRow[]> {
  const byKey = new Map<string | null, TRow[]>();
  for (const row of rows) {
    const raw = row.values[groupProp.id];
    if (groupProp.type === 'checkbox') {
      pushToBucket(byKey, raw === true ? 'true' : 'false', row);
    } else if (groupProp.type === 'person') {
      const arr = Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [];
      if (arr.length === 0) {
        pushToBucket(byKey, null, row);
      } else {
        for (const uid of arr) {
          pushToBucket(byKey, uid, row);
        }
      }
    } else {
      const k = typeof raw === 'string' && raw.length > 0 ? raw : null;
      pushToBucket(byKey, k, row);
    }
  }
  return byKey;
}

/**
 * Buckets rows into ordered groups for BoardView and grouped TableView.
 *
 * `groups` carries the server's count of every group as it was when `countedRows` were the loaded rows. What the server
 * counted and the browser did not have then is still to be loaded; the count of a group is that number plus the rows it
 * has now, so it stays right while rows are added, moved and removed here. A group that the server leaves out because
 * nothing it counted is in it comes after the others as soon as a row here is in it.
 */
export function groupRows<TRow extends GroupRowLike>(opts: {
  groupProp: GroupPropertyLike | null;
  rows: readonly TRow[];
  countedRows?: readonly TRow[];
  groups?: readonly GroupHeaderInput[] | null;
  members?: readonly GroupMemberInput[];
  hideEmpty?: boolean;
}): { visibleGroups: RowGroup<TRow>[]; hiddenGroups: RowGroup<TRow>[] } {
  const { groupProp, rows, countedRows = rows, groups, members = [], hideEmpty = false } = opts;
  if (!groupProp) {
    return { visibleGroups: [], hiddenGroups: [] };
  }

  const byKey = bucketRows(groupProp, rows);
  let baseHeaders: Array<{ key: string | null; label: string; color: string; count?: number }> = [];
  if (groupProp.type === 'status') {
    for (const opt of readOptions(groupProp.config)) {
      baseHeaders.push({ key: opt.id, label: opt.name, color: opt.color ?? 'default' });
    }
    baseHeaders.push({ key: null, label: 'No status', color: 'gray' });
  } else if (groupProp.type === 'select') {
    for (const opt of readOptions(groupProp.config)) {
      baseHeaders.push({ key: opt.id, label: opt.name, color: opt.color ?? 'default' });
    }
    baseHeaders.push({ key: null, label: 'Uncategorized', color: 'gray' });
  } else if (groupProp.type === 'checkbox') {
    baseHeaders.push({ key: 'true', label: 'Checked', color: 'green' });
    baseHeaders.push({ key: 'false', label: 'Unchecked', color: 'gray' });
  } else if (groupProp.type === 'person') {
    for (const m of members) {
      baseHeaders.push({ key: m.userId, label: m.user.name, color: 'default' });
    }
    baseHeaders.push({ key: null, label: 'Unassigned', color: 'gray' });
  }
  if (groups && groups.length > 0) {
    const counted = new Set(groups.map((g) => g.key));
    const leftOut = baseHeaders.filter((h) => byKey.has(h.key) && !counted.has(h.key));
    baseHeaders = [
      ...groups.map((g) => ({ key: g.key, label: g.label, color: g.color ?? 'default', count: g.count })),
      ...leftOut,
    ];
  }

  const countedByKey = bucketRows(groupProp, countedRows);
  const allGroups: RowGroup<TRow>[] = baseHeaders.map((h) => {
    const groupedRows = byKey.get(h.key) ?? [];
    const notLoaded = Math.max(0, (h.count ?? 0) - (countedByKey.get(h.key)?.length ?? 0));
    return { ...h, rows: groupedRows, count: groupedRows.length + notLoaded };
  });

  const visibleGroups = hideEmpty ? allGroups.filter((g) => g.count > 0) : allGroups;
  const hiddenGroups = hideEmpty ? allGroups.filter((g) => g.count === 0) : [];
  return { visibleGroups, hiddenGroups };
}

/**
 * Returns the property value to assign when creating or moving a row into a group.
 */
export function groupValueForKey(propType: string, key: string | null): unknown {
  if (propType === 'checkbox') return key === 'true';
  if (propType === 'person') return key ? [key] : [];
  return key;
}
