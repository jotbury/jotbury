import type { Prisma } from '@prisma/client';
import {
  MAX_FILTER_DEPTH,
  filterAstSchema,
  sortSpecSchema,
  type FilterNode,
  type RelationConfig,
  type RollupConfig,
  type SortItem,
} from '@jotbury/shared';
import { withIdentity } from '../middleware/auth.ts';
import {
  ConnectionScopeError,
  getAllowedSubtreePageIds,
  isPageInConnectionScope,
  type ConnectionRuntimeRecord,
} from '../connections/service.ts';
import { BadRequestError } from './service.ts';
import type { HydratedRow } from './values.ts';

export interface MinimalProperty {
  id: string;
  name: string;
  type: string;
  config: unknown;
}

export interface V1HydratedRow extends HydratedRow {
  properties: Record<string, unknown>;
}

/**
 * Resolve a `values` map keyed by property ID or property name into a map keyed strictly by property ID.
 * When `opts.isPageScoped` is true, rejects any value keyed to an omitted property or a rollup/formula property
 * with `ConnectionScopeError` (`403 out_of_scope`).
 */
export function resolveValuesKeysToIds(
  values: Record<string, unknown>,
  properties: readonly MinimalProperty[],
  opts?: { omittedPropIds?: ReadonlySet<string>; isPageScoped?: boolean },
): Record<string, unknown> {
  const byId = new Map(properties.map((p) => [p.id, p]));
  const byName = new Map(properties.map((p) => [p.name, p]));
  const resolved: Record<string, unknown> = {};

  for (const [key, val] of Object.entries(values)) {
    const prop = byId.get(key) ?? byName.get(key);
    if (!prop) {
      throw new BadRequestError(`unknown property "${key}"`);
    }
    if (opts?.omittedPropIds?.has(prop.id)) {
      throw new ConnectionScopeError('Write references a property outside this connection’s allowed scope.');
    }
    if (opts?.isPageScoped && (prop.type === 'rollup' || prop.type === 'formula')) {
      throw new ConnectionScopeError(`Page-scoped connections cannot write to ${prop.type} properties.`);
    }
    if (Object.prototype.hasOwnProperty.call(resolved, prop.id)) {
      throw new BadRequestError(`duplicate property "${prop.name}"`);
    }
    resolved[prop.id] = val;
  }

  return resolved;
}

/**
 * resolveValuesKeysToIds for a caller that may not read the schema (a write-only key: databases:write without
 * databases:read, and every MCP write key). Whether a property NAME exists, and what type it has, must not show in the
 * answer, so a value keyed by name is never refused here: a name that matches no property (or one outside the
 * connection's scope, or a property already addressed by id or by an earlier name) is skipped, and a name that matches
 * goes into `skipInvalid`, which tells the row write to drop its value if it does not fit (applyCellValues). Values keyed
 * by property id keep every error of resolveValuesKeysToIds: ids are not guessable.
 */
export function resolveValuesForWriteOnly(
  values: Record<string, unknown>,
  properties: readonly MinimalProperty[],
  opts?: { omittedPropIds?: ReadonlySet<string>; isPageScoped?: boolean },
): { values: Record<string, unknown>; skipInvalid: Set<string> } {
  const byId = new Map(properties.map((p) => [p.id, p]));
  const byName = new Map(properties.map((p) => [p.name, p]));
  const idKeyed: Record<string, unknown> = {};
  const nameKeyed: Array<[string, unknown]> = [];
  for (const [key, val] of Object.entries(values)) {
    if (byId.has(key)) idKeyed[key] = val;
    else nameKeyed.push([key, val]);
  }
  // Ids first, so a name that addresses a property again is the one skipped, whatever order the keys came in.
  const resolved = resolveValuesKeysToIds(idKeyed, properties, opts);
  const skipInvalid = new Set<string>();
  for (const [name, val] of nameKeyed) {
    const prop = byName.get(name);
    if (!prop || opts?.omittedPropIds?.has(prop.id) || Object.prototype.hasOwnProperty.call(resolved, prop.id)) continue;
    resolved[prop.id] = val;
    skipInvalid.add(prop.id);
  }
  return { values: resolved, skipInvalid };
}

/**
 * Refuse creating relation, rollup, or formula properties from a page-scoped connection.
 */
export function assertPropertyTypeAllowedForConnection(
  conn: ConnectionRuntimeRecord | undefined,
  type: string,
): void {
  if (!conn || conn.scope !== 'pages') return;
  if (type === 'relation' || type === 'rollup' || type === 'formula') {
    throw new ConnectionScopeError(`Page-scoped connections cannot create ${type} properties.`);
  }
}

function resolvePropertyRef(
  ref: unknown,
  byId: Map<string, MinimalProperty>,
  byName: Map<string, MinimalProperty>,
  kind: 'filter' | 'sort',
): string {
  if (typeof ref !== 'string' || ref.length === 0) {
    throw new BadRequestError(`invalid ${kind} property reference`);
  }
  const prop = byId.get(ref) ?? byName.get(ref);
  if (!prop) {
    throw new BadRequestError(`unknown ${kind} property "${ref}"`);
  }
  return prop.id;
}

function resolveFilterNodeRefs(
  node: unknown,
  byId: Map<string, MinimalProperty>,
  byName: Map<string, MinimalProperty>,
  depth: number,
  omittedPropIds?: ReadonlySet<string>,
): unknown {
  if (depth > MAX_FILTER_DEPTH + 2) {
    throw new BadRequestError('filter nesting depth exceeds maximum');
  }
  if (!node || typeof node !== 'object' || Array.isArray(node)) {
    throw new BadRequestError('invalid filter node');
  }
  const obj = node as Record<string, unknown>;
  if ('and' in obj || 'or' in obj) {
    const out: Record<string, unknown> = {};
    if ('and' in obj) {
      if (!Array.isArray(obj.and)) throw new BadRequestError('filter "and" must be an array');
      out.and = obj.and.map((c) => resolveFilterNodeRefs(c, byId, byName, depth + 1, omittedPropIds));
    }
    if ('or' in obj) {
      if (!Array.isArray(obj.or)) throw new BadRequestError('filter "or" must be an array');
      out.or = obj.or.map((c) => resolveFilterNodeRefs(c, byId, byName, depth + 1, omittedPropIds));
    }
    return out;
  }

  // Leaf node: accept `propertyId` (UUID or name) or `property` (name or UUID).
  const hasPropertyId = 'propertyId' in obj && obj.propertyId !== undefined;
  const hasProperty = 'property' in obj && obj.property !== undefined;
  if (hasPropertyId && hasProperty) {
    throw new BadRequestError('filter leaf must not specify both propertyId and property');
  }
  const ref = hasPropertyId ? obj.propertyId : obj.property;
  const resolvedId = resolvePropertyRef(ref, byId, byName, 'filter');
  if (omittedPropIds?.has(resolvedId)) {
    throw new ConnectionScopeError('Filter references a property outside this connection’s allowed scope.');
  }

  const leaf: Record<string, unknown> = { ...obj, propertyId: resolvedId };
  delete leaf.property;
  return leaf;
}

/**
 * Resolve property names/IDs in `filter` and `sorts` against the database's properties,
 * then validate with `filterAstSchema` and `sortSpecSchema`.
 */
export function resolveFilterAndSorts(
  rawFilter: unknown,
  rawSorts: unknown,
  properties: readonly MinimalProperty[],
  omittedPropIds?: ReadonlySet<string>,
): { filter?: FilterNode; sorts?: SortItem[] } {
  const byId = new Map(properties.map((p) => [p.id, p]));
  const byName = new Map(properties.map((p) => [p.name, p]));

  let filter: FilterNode | undefined;
  if (rawFilter !== undefined) {
    const resolvedFilter = resolveFilterNodeRefs(rawFilter, byId, byName, 1, omittedPropIds);
    const parsedFilter = filterAstSchema.safeParse(resolvedFilter);
    if (!parsedFilter.success) {
      throw new BadRequestError(parsedFilter.error.issues[0]?.message ?? 'invalid filter');
    }
    filter = parsedFilter.data;
  }

  let sorts: SortItem[] | undefined;
  if (rawSorts !== undefined) {
    if (!Array.isArray(rawSorts)) {
      throw new BadRequestError('sorts must be an array');
    }
    const resolvedSorts = rawSorts.map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new BadRequestError('invalid sort item');
      }
      const obj = item as Record<string, unknown>;
      const hasPropertyId = 'propertyId' in obj && obj.propertyId !== undefined;
      const hasProperty = 'property' in obj && obj.property !== undefined;
      if (hasPropertyId && hasProperty) {
        throw new BadRequestError('sort item must not specify both propertyId and property');
      }
      const ref = hasPropertyId ? obj.propertyId : obj.property;
      const resolvedId = resolvePropertyRef(ref, byId, byName, 'sort');
      if (omittedPropIds?.has(resolvedId)) {
        throw new ConnectionScopeError('Sort references a property outside this connection’s allowed scope.');
      }
      const out: Record<string, unknown> = { ...obj, propertyId: resolvedId };
      delete out.property;
      return out;
    });
    const parsedSorts = sortSpecSchema.safeParse(resolvedSorts);
    if (!parsedSorts.success) {
      throw new BadRequestError(parsedSorts.error.issues[0]?.message ?? 'invalid sorts');
    }
    sorts = parsedSorts.data;
  }

  return { filter, sorts };
}

/**
 * Compute relation and rollup property IDs whose target database is outside `allowedPageIds`.
 */
export async function getOutOfScopeRelationRollupIds(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  allowedPageIds: ReadonlySet<string>,
  properties: readonly MinimalProperty[],
): Promise<Set<string>> {
  const omitted = new Set<string>();
  const relationProps = properties.filter((p) => p.type === 'relation');
  if (relationProps.length === 0) return omitted;

  const targetDbIds = new Set<string>();
  for (const rp of relationProps) {
    const cfg = rp.config as Partial<RelationConfig> | undefined;
    if (typeof cfg?.targetDatabaseId === 'string') {
      targetDbIds.add(cfg.targetDatabaseId);
    }
  }

  const targetDbs =
    targetDbIds.size > 0
      ? await tx.database.findMany({
          where: { id: { in: [...targetDbIds] }, workspaceId },
          select: { id: true, pageId: true },
        })
      : [];
  const targetDbPageById = new Map(targetDbs.map((d) => [d.id, d.pageId]));

  for (const rp of relationProps) {
    const cfg = rp.config as Partial<RelationConfig> | undefined;
    const targetPageId = typeof cfg?.targetDatabaseId === 'string'
      ? targetDbPageById.get(cfg.targetDatabaseId)
      : undefined;
    if (!targetPageId || !allowedPageIds.has(targetPageId)) {
      omitted.add(rp.id);
    }
  }

  for (const prop of properties) {
    if (prop.type !== 'rollup') continue;
    const cfg = prop.config as Partial<RollupConfig> | undefined;
    if (typeof cfg?.relationPropertyId !== 'string' || omitted.has(cfg.relationPropertyId)) {
      omitted.add(prop.id);
    }
  }

  // A rollup that shows the values of a relation or a formula of the linked rows shows what these read in a third table,
  // which may be outside. Reading the linked table itself, such a connection may not get them either.
  const shown = properties.flatMap((p) => {
    const cfg = p.config as Partial<RollupConfig>;
    return p.type === 'rollup' && cfg.fn === 'show_unique' && cfg.targetPropertyId ? [{ id: p.id, target: cfg.targetPropertyId }] : [];
  });
  if (shown.length > 0) {
    const readers = await tx.databaseProperty.findMany({
      where: { id: { in: shown.map((s) => s.target) }, workspaceId, type: { in: ['relation', 'formula'] } },
      select: { id: true },
    });
    for (const s of shown) if (readers.some((r) => r.id === s.target)) omitted.add(s.id);
  }

  // Formula values can be computed from omitted relation/rollup properties; omit all formulas when any property is omitted.
  if (omitted.size > 0) {
    for (const prop of properties) {
      if (prop.type === 'formula') {
        omitted.add(prop.id);
      }
    }
  }

  return omitted;
}

export async function getOmittedPropIdsForConnection(
  userId: string,
  conn: ConnectionRuntimeRecord | undefined,
  properties: readonly MinimalProperty[],
): Promise<Set<string> | undefined> {
  if (!conn || conn.scope !== 'pages') return undefined;
  return withIdentity(userId, async (tx) => {
    const allowed = await getAllowedSubtreePageIds(tx, conn.workspaceId, conn.pageIds);
    return getOutOfScopeRelationRollupIds(tx, conn.workspaceId, allowed, properties);
  });
}

/**
 * Format a hydrated row for /v1 and MCP: includes `values` (keyed by property ID)
 * and `properties` (keyed by property name), omitting any out-of-scope relation/rollup IDs.
 */
export function formatV1Row(
  row: HydratedRow,
  properties: readonly MinimalProperty[],
  omittedPropIds?: ReadonlySet<string>,
): V1HydratedRow {
  const values: Record<string, unknown> = {};
  const propertiesMap: Record<string, unknown> = {};

  for (const prop of properties) {
    if (omittedPropIds?.has(prop.id)) continue;
    const val = row.values[prop.id] ?? null;
    values[prop.id] = val;
    propertiesMap[prop.name] = val;
  }

  return {
    ...row,
    values,
    properties: propertiesMap,
  };
}

/**
 * What a row write hands back to a caller that may not read rows (a key without databases:read, every MCP write key):
 * the row's identity and the version for the next expectedVersion, never a title, an icon or a cell. Otherwise an empty
 * update would read back every cell, including formulas and rollups computed from other rows.
 */
export function formatV1RowWriteResult(row: Pick<HydratedRow, 'id' | 'databaseId' | 'version' | 'updatedAt'>) {
  return { id: row.id, databaseId: row.databaseId, version: row.version, updatedAt: row.updatedAt };
}

export async function checkDatabaseConnectionScope(
  conn: ConnectionRuntimeRecord | undefined,
  databaseId: string,
): Promise<'ok' | 'not_found' | 'out_of_scope'> {
  if (!conn || conn.scope !== 'pages') return 'ok';
  return withIdentity(conn.createdBy, async (tx) => {
    const db = await tx.database.findFirst({
      where: { id: databaseId, workspaceId: conn.workspaceId },
      select: { id: true, pageId: true },
    });
    if (!db) return 'not_found';
    const hostPage = await tx.page.findFirst({
      where: { id: db.pageId, workspaceId: conn.workspaceId, deletedAt: null },
      select: { id: true },
    });
    if (!hostPage) return 'not_found';
    const inScope = await isPageInConnectionScope(tx, conn.workspaceId, conn.pageIds, db.pageId);
    return inScope ? 'ok' : 'out_of_scope';
  });
}

export async function checkRowConnectionScope(
  conn: ConnectionRuntimeRecord | undefined,
  rowId: string,
): Promise<'ok' | 'not_found' | 'out_of_scope'> {
  if (!conn || conn.scope !== 'pages') return 'ok';
  return withIdentity(conn.createdBy, async (tx) => {
    const page = await tx.page.findFirst({
      where: { id: rowId, workspaceId: conn.workspaceId, deletedAt: null },
      select: { id: true, databaseId: true },
    });
    if (!page || !page.databaseId) return 'not_found';
    const db = await tx.database.findFirst({
      where: { id: page.databaseId, workspaceId: conn.workspaceId },
      select: { pageId: true },
    });
    if (!db) return 'not_found';
    const inScope = await isPageInConnectionScope(tx, conn.workspaceId, conn.pageIds, db.pageId);
    return inScope ? 'ok' : 'out_of_scope';
  });
}

export async function filterDatabasesForConnectionScope<T extends { pageId: string }>(
  userId: string,
  conn: ConnectionRuntimeRecord | undefined,
  databases: readonly T[],
): Promise<T[]> {
  if (!conn || conn.scope !== 'pages') return [...databases];
  const allowed = await withIdentity(userId, (tx) =>
    getAllowedSubtreePageIds(tx, conn.workspaceId, conn.pageIds),
  );
  return databases.filter((d) => allowed.has(d.pageId));
}
