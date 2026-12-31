// A new row in a filtered view (audit 2026-12-22): the row gets the values the filter demands, so that it stays in the view.

import type { Prisma } from '@prisma/client';
import { resolveViewFilter, storedViewConfigSchema, valuesDemandedBy, type RelationConfig, type UnsavedView } from '@jotbury/shared';
import { filterContext } from '../today.ts';
import { canWritePageById } from './page-access.ts';
import type { DbPropertyRecord } from './values.ts';
import { withUnsaved } from './views.ts';

/**
 * Whether linking `rowId` does no more than add a link. A two-way link is also written on the linked row: the caller must
 * be able to write that row, and where it allows one link only, it would be taken away from the row that has it now.
 */
async function onlyAddsLink(tx: Prisma.TransactionClient, prop: DbPropertyRecord, rowId: string): Promise<boolean> {
  const backId = (prop.config as Partial<RelationConfig>).backPropertyId;
  const back = backId ? await tx.databaseProperty.findFirst({ where: { id: backId, workspaceId: prop.workspaceId }, select: { config: true } }) : null;
  if (!back) return true; // one-way; the other side being out of the caller's reach is checked when the value is saved
  return (back.config as Partial<RelationConfig>).limit !== 'one' && (await canWritePageById(tx, rowId));
}

/**
 * The values that the filter of a view demands of a new row, leaving out what the caller gave. They are the view's wish,
 * not the caller's: the row is made without a value that turns out not to fit. A view that is not there (any more), or not
 * of this database, asks for nothing. `unsaved`: the caller has changed its filter for themselves (withUnsaved).
 */
export async function valuesForView(
  tx: Prisma.TransactionClient,
  userId: string,
  db: { id: string; pageId: string },
  viewId: string,
  properties: readonly DbPropertyRecord[],
  given: { title?: string; values?: Record<string, unknown> },
  timeZone?: string,
  unsaved?: UnsavedView,
): Promise<Record<string, unknown>> {
  const view = await tx.databaseView.findFirst({ where: { id: viewId, databaseId: db.id }, select: { config: true } });
  const config = storedViewConfigSchema.safeParse(view?.config);
  if (!config.success) return {};
  const { filter: wanted } = await withUnsaved(tx, userId, { pageId: db.pageId, properties }, config.data, unsaved);
  const open = new Map(properties.filter((p) => !(p.type === 'title' && given.title) && !Object.hasOwn(given.values ?? {}, p.id)).map((p) => [p.id, p]));
  const filter = resolveViewFilter(wanted, filterContext(userId, timeZone), open);
  const values = valuesDemandedBy(filter, open);
  for (const prop of open.values()) {
    if (prop.type !== 'relation' || !(prop.id in values)) continue;
    const [rowId] = values[prop.id] as string[];
    if (!(await onlyAddsLink(tx, prop, rowId))) delete values[prop.id];
  }
  return values;
}
