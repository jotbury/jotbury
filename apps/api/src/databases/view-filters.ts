// Row ids in the filter of a saved view (pen-test finding L-1, second part). A condition on a relation holds the ids of the
// rows to look for, and everybody who can open the database gets the view's settings. So, as in a relation cell
// (relation-links.ts): ids of rows the caller cannot read are left out of what they get, and stay when they save the view.
//
// A condition whose ids are all left out stays, with an empty list. It looks the same whether the rows are hidden, deleted
// or never existed. It does not change which rows anybody sees: a hidden row never matched for this caller anyway, and
// the condition keeps working, from storage, for people who can read those rows.

import { isDeepStrictEqual } from 'node:util';
import type { Prisma } from '@prisma/client';
import type { ViewConfig, ViewFilterLeaf, ViewFilterNode, ViewPropertySummary } from '@jotbury/shared';
import { mergeSentLinks, readableRowIds, withoutGoneRows } from './relation-links.ts';

const ROW_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

const filterOf = (config: unknown) => (config as { filter?: ViewFilterNode | null } | null)?.filter;

interface Condition {
  leaf: ViewFilterLeaf;
  /** Where it stands in the filter. */
  path: string;
}

/** The conditions that can hold row ids: those on a relation, or on a property that is gone, which may have been one. */
function rowConditions(config: unknown, properties: readonly ViewPropertySummary[]): Condition[] {
  const filter = filterOf(config);
  const typeById = new Map(properties.map((p) => [p.id, p.type]));
  const visit = (node: ViewFilterNode, path: string): Condition[] => {
    if ('and' in node) return node.and.flatMap((n, i) => visit(n, `${path}/${i}`));
    if ('or' in node) return node.or.flatMap((n, i) => visit(n, `${path}/${i}`));
    return (typeById.get(node.propertyId) ?? 'relation') === 'relation' ? [{ leaf: node, path }] : [];
  };
  return filter ? visit(filter, '') : [];
}

/** The filter with some conditions replaced. */
function replaceConditions(node: ViewFilterNode, by: ReadonlyMap<ViewFilterLeaf, ViewFilterLeaf>): ViewFilterNode {
  if ('and' in node) return { and: node.and.map((n) => replaceConditions(n, by)) };
  if ('or' in node) return { or: node.or.map((n) => replaceConditions(n, by)) };
  return by.get(node) ?? node;
}

/** What a condition looks for, as a list. Anything that is not text (a $me token) cannot be a row id. */
function wanted({ leaf }: Condition): string[] {
  const list = Array.isArray(leaf.value) ? leaf.value : [leaf.value];
  return list.filter((v): v is string => typeof v === 'string');
}

/** Of what these conditions look for, all that the caller may be shown: rows they can read, and text that is no row id. */
async function showable(tx: Prisma.TransactionClient, conditions: readonly Condition[]): Promise<Set<string>> {
  const all = conditions.flatMap(wanted);
  const readable = await readableRowIds(tx, all.filter((v) => ROW_ID.test(v)));
  return new Set(all.filter((v) => !ROW_ID.test(v) || readable.has(v)));
}

/** Saved views as the caller may see them. Every answer that holds a view goes through here. */
export async function shownViews<V extends { databaseId: string; config: Prisma.JsonValue }>(
  tx: Prisma.TransactionClient,
  views: readonly V[],
): Promise<V[]> {
  const filtered = views.filter((v) => filterOf(v.config));
  if (filtered.length === 0) return [...views];
  const properties = (await tx.databaseProperty.findMany({
    where: { databaseId: { in: filtered.map((v) => v.databaseId) } },
    select: { id: true, type: true },
  })) as ViewPropertySummary[];
  const conditions = views.map((v) => rowConditions(v.config, properties));
  const show = await showable(tx, conditions.flat());
  return views.map((view, i) => {
    const changed = new Map<ViewFilterLeaf, ViewFilterLeaf>();
    for (const c of conditions[i]) {
      const list = wanted(c);
      const kept = list.filter((v) => show.has(v));
      if (kept.length < list.length) changed.set(c.leaf, { ...c.leaf, value: kept });
    }
    if (changed.size === 0) return view;
    const filter = replaceConditions(filterOf(view.config)!, changed);
    return { ...view, config: { ...(view.config as Prisma.JsonObject), filter: filter as unknown as Prisma.JsonObject } };
  });
}

/**
 * The settings to store when a caller saves `sent` over `stored` (null for a new view). A client sends the whole filter back as it was shown, so
 * the ids left out of it are put back into the condition they came from: the one on the same property that is most like
 * the sent one (same list as shown, then same operator, then same place). Taking a condition away, or changing it to one
 * that looks for nothing ("is empty"), takes its hidden ids away too. Ids the caller cannot read, and ids of rows that
 * are gone, are not stored.
 */
export async function filterToStore(
  tx: Prisma.TransactionClient,
  properties: readonly ViewPropertySummary[],
  stored: unknown,
  sent: ViewConfig,
): Promise<ViewConfig> {
  const looks = (c: Condition) => c.leaf.value !== undefined && c.leaf.value !== null;
  const before = rowConditions(stored, properties).filter(looks);
  const now = rowConditions(sent, properties).filter(looks);
  if (now.length === 0) return sent;
  const show = await showable(tx, [...before, ...now]);
  const living = new Set(await withoutGoneRows(tx, before.flatMap(wanted), show));

  const shown = (c: Condition) => wanted(c).filter((v) => show.has(v));
  const likeness = (a: Condition, b: Condition) =>
    a.leaf.propertyId !== b.leaf.propertyId
      ? 0
      : (isDeepStrictEqual(shown(a), shown(b)) ? 4 : 0) + (a.leaf.op === b.leaf.op ? 2 : 0) + (a.path === b.path ? 1 : 0);
  const from = new Map<Condition, Condition>();
  const free = new Set(before);
  // 4 alone is left out: two conditions of which only the shown list agrees are most often both empty lists.
  for (const score of [7, 6, 5, 3, 2, 1]) {
    for (const c of now) {
      if (from.has(c)) continue;
      const match = [...free].find((b) => likeness(c, b) === score);
      if (match) {
        from.set(c, match);
        free.delete(match);
      }
    }
  }

  const changed = new Map<ViewFilterLeaf, ViewFilterLeaf>();
  for (const c of now) {
    const old = from.get(c);
    const next = mergeSentLinks(old ? wanted(old).filter((v) => living.has(v)) : [], show, shown(c));
    if (Array.isArray(c.leaf.value) || !isDeepStrictEqual(next, [c.leaf.value])) {
      changed.set(c.leaf, { ...c.leaf, value: next });
    }
  }
  return { ...sent, filter: replaceConditions(sent.filter!, changed) };
}
