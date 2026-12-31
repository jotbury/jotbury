import type { Prisma } from '@prisma/client';
import {
  MAX_TEXT_LENGTH,
  evaluateFormula,
  parseFormula,
  parseIsoDateToEpochMs,
  propertyTypeToFormulaType,
  type FormulaNode,
  type FormulaResult,
  type FormulaType,
  type FormulaValue,
  type PropertyType,
  type RollupConfig,
  type RollupFn,
  type SelectConfig,
  type StatusConfig,
} from '@jotbury/shared';
import { ensurePagesLocked } from '../page-locks.ts';
import { cutText } from '../storable-text.ts';
import { todayIn } from '../today.ts';
import { linkIds } from './relation-links.ts';

export async function upsertRowValue(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  pageId: string,
  propertyId: string,
  value: unknown,
): Promise<void> {
  // Normally a no-op: the writer locked this row's page up front. A row found later is locked here, before its
  // value row, so the global page lock order holds (see page-locks.ts).
  await ensurePagesLocked(tx, workspaceId, [pageId]);
  if (value === null) {
    await tx.databaseRowValue.deleteMany({ where: { pageId, propertyId } });
    return;
  }
  const json = value as Prisma.InputJsonValue;
  await tx.databaseRowValue.upsert({
    where: { pageId_propertyId: { pageId, propertyId } },
    create: { pageId, propertyId, workspaceId, value: json },
    update: { value: json },
  });
}

export interface DbPropertyRecord {
  id: string;
  databaseId: string;
  workspaceId: string;
  name: string;
  type: PropertyType;
  config: unknown;
  position: string;
  createdAt: Date;
}

export interface RowPageRecord {
  id: string;
  workspaceId: string;
  databaseId: string | null;
  title: string;
  icon: string | null;
  position: string;
  createdBy: string | null;
  createdAt: Date;
  updatedBy: string | null;
  updatedAt: Date;
}

/** A row page as returned to callers: also carries pages.row_version, which moves by one for every committed change. */
export type HydratableRowPage = RowPageRecord & { rowVersion: number };

export interface HydratedRow {
  id: string;
  databaseId: string;
  workspaceId: string;
  title: string;
  icon: string | null;
  position: string;
  createdBy: string | null;
  createdAt: string;
  updatedBy: string | null;
  updatedAt: string;
  /** Row version for the opt-in expectedVersion check; see RowPageRecord.rowVersion. */
  version: number;
  values: Record<string, unknown>;
}

interface TargetPageInfo {
  id: string;
  title: string;
  createdAt: Date;
  updatedAt: Date;
  createdBy: string | null;
  updatedBy: string | null;
}

function isNonEmptyValue(val: unknown): boolean {
  if (val === null || val === undefined) return false;
  if (typeof val === 'string') return val.length > 0;
  if (Array.isArray(val)) return val.length > 0;
  if (typeof val === 'object') {
    const obj = val as Record<string, unknown>;
    if ('start' in obj) return typeof obj.start === 'string' && obj.start.length > 0;
    return Object.keys(obj).length > 0;
  }
  return true;
}

function getTargetPropertyValue(
  targetPage: TargetPageInfo,
  targetProp: DbPropertyRecord,
  storedValues: Map<string, unknown>,
): unknown {
  switch (targetProp.type) {
    case 'title':
      return targetPage.title;
    case 'created_time':
      return targetPage.createdAt.toISOString();
    case 'last_edited_time':
      return targetPage.updatedAt.toISOString();
    case 'created_by':
      return targetPage.createdBy;
    case 'last_edited_by':
      return targetPage.updatedBy;
    default:
      return storedValues.get(`${targetPage.id}:${targetProp.id}`) ?? null;
  }
}

/** One value of a rollup that shows values. Times are dates here, and everything else that is not a number is text. */
export type ShownValue = string | number | { start: string; end?: string | null };

/** The text of a shown value, as in a CSV file. */
function shownText(value: ShownValue): string {
  if (typeof value !== 'object') return String(value);
  return value.end ? `${value.start}/${value.end}` : value.start;
}

/** What a formula or the search box reads of a rollup that shows values. */
export function shownTexts(values: readonly unknown[]): string[] {
  return (values as ShownValue[]).map(shownText);
}

/** What one linked row's cell shows, a list as its single values. */
function shownInCell(prop: DbPropertyRecord, raw: unknown, names: ReadonlyMap<string, string>): ShownValue[] {
  if (raw === null) return [];
  const values = [raw].flat();
  switch (prop.type) {
    case 'select':
    case 'status':
    case 'multi_select': {
      const { options = [] } = prop.config as Partial<SelectConfig>;
      return values.flatMap((id) => options.find((o) => o.id === id)?.name ?? []);
    }
    case 'person':
    case 'created_by':
    case 'last_edited_by':
      return values.map((id) => names.get(id as string) ?? 'Member'); // as the cell of somebody who has left
    case 'relation':
      return values.flatMap((id) => names.get(id as string) ?? []);
    case 'files':
      return values.map((file) => (file as { name: string }).name);
    case 'created_time':
    case 'last_edited_time':
      return [{ start: raw as string }];
    case 'autonumber':
      return [`${(prop.config as { prefix?: string }).prefix ?? ''}${raw}`];
    case 'formula':
      if (values.some((v) => typeof v === 'object')) return []; // an error
      if ((prop.config as { resultType?: string }).resultType === 'date') return [{ start: raw as string }];
      return values.map((v) => (typeof v === 'number' ? v : String(v)));
    case 'checkbox':
    case 'rollup':
      return []; // not offered, see rollupProperties
    default:
      return values as ShownValue[];
  }
}

/**
 * The distinct values of a column in the linked rows, in the order of the links, without the empty ones. Together they
 * have at most as many characters as a text cell; what comes after that is left out.
 */
function uniqueValues(
  pages: readonly TargetPageInfo[],
  prop: DbPropertyRecord,
  storedValues: Map<string, unknown>,
  names: ReadonlyMap<string, string>,
): ShownValue[] {
  const seen = new Set<string>();
  const unique: ShownValue[] = [];
  let room = MAX_TEXT_LENGTH;
  for (const page of pages) {
    for (const value of shownInCell(prop, getTargetPropertyValue(page, prop, storedValues), names)) {
      const text = shownText(value);
      if (text.trim() === '' || seen.has(text)) continue;
      if (room <= 0) return unique;
      seen.add(text);
      unique.push(typeof value === 'string' ? cutText(value, room) : value);
      room -= text.length;
    }
  }
  return unique;
}

/**
 * Pure rollup computation for a single row given its related target page ids and
 * pre-fetched target row/value maps.
 *
 * `percent_done` and `percent_checked` return a share in [0, 1] (0 when no related rows).
 * `show_unique` returns a list; `names` has the names of the people and the titles of the rows in it.
 */
export function computeRollupValue(
  fn: RollupFn,
  targetPageIds: readonly string[],
  targetProp: DbPropertyRecord | null,
  targetPagesById: Map<string, TargetPageInfo>,
  targetValuesByKey: Map<string, unknown>,
  names: ReadonlyMap<string, string>,
): number | string | ShownValue[] | null {
  // Only count target rows that exist and are visible under RLS.
  const visibleTargets: TargetPageInfo[] = [];
  for (const id of targetPageIds) {
    const page = targetPagesById.get(id);
    if (page) visibleTargets.push(page);
  }

  if (fn === 'count') {
    return visibleTargets.length;
  }

  if (fn === 'show_unique') return targetProp ? uniqueValues(visibleTargets, targetProp, targetValuesByKey, names) : [];

  if (visibleTargets.length === 0) {
    if (fn === 'count_values' || fn === 'percent_done' || fn === 'percent_checked' || fn === 'sum') {
      return 0;
    }
    return null;
  }

  if (!targetProp) {
    if (fn === 'count_values') return visibleTargets.length;
    if (fn === 'percent_done' || fn === 'percent_checked' || fn === 'sum') return 0;
    return null;
  }

  switch (fn) {
    case 'count_values': {
      let count = 0;
      for (const page of visibleTargets) {
        const val = getTargetPropertyValue(page, targetProp, targetValuesByKey);
        if (isNonEmptyValue(val)) count++;
      }
      return count;
    }

    case 'percent_done': {
      if (targetProp.type !== 'status') return 0;
      const cfg = targetProp.config as Partial<StatusConfig> | undefined;
      const doneOptionIds = new Set<string>();
      if (Array.isArray(cfg?.options)) {
        for (const opt of cfg.options) {
          if (opt && opt.group === 'done') doneOptionIds.add(opt.id);
        }
      }
      if (doneOptionIds.size === 0) return 0;
      let done = 0;
      for (const page of visibleTargets) {
        const val = getTargetPropertyValue(page, targetProp, targetValuesByKey);
        if (typeof val === 'string' && doneOptionIds.has(val)) done++;
      }
      return done / visibleTargets.length;
    }

    case 'percent_checked': {
      if (targetProp.type !== 'checkbox') return 0;
      let checked = 0;
      for (const page of visibleTargets) {
        const val = getTargetPropertyValue(page, targetProp, targetValuesByKey);
        if (val === true) checked++;
      }
      return checked / visibleTargets.length;
    }

    case 'sum':
    case 'min':
    case 'max': {
      const nums: number[] = [];
      for (const page of visibleTargets) {
        const val = getTargetPropertyValue(page, targetProp, targetValuesByKey);
        if (typeof val === 'number' && Number.isFinite(val)) {
          nums.push(val);
        }
      }
      if (nums.length === 0) return fn === 'sum' ? 0 : null;
      if (fn === 'sum') return nums.reduce((acc, n) => acc + n, 0);
      if (fn === 'min') return Math.min(...nums);
      return Math.max(...nums);
    }

    case 'earliest':
    case 'latest': {
      let bestStr: string | null = null;
      let bestMs: number | null = null;
      for (const page of visibleTargets) {
        const val = getTargetPropertyValue(page, targetProp, targetValuesByKey);
        let candidate: string | null = null;
        if (targetProp.type === 'date' && val && typeof val === 'object') {
          const d = val as { start?: unknown; end?: unknown };
          if (fn === 'latest' && typeof d.end === 'string') {
            candidate = d.end;
          } else if (typeof d.start === 'string') {
            candidate = d.start;
          }
        } else if (typeof val === 'string') {
          candidate = val;
        }
        if (!candidate) continue;
        const ms = parseIsoDateToEpochMs(candidate);
        if (ms === null) continue;
        if (
          bestMs === null ||
          (fn === 'earliest' && ms < bestMs) ||
          (fn === 'latest' && ms > bestMs)
        ) {
          bestMs = ms;
          bestStr = candidate;
        }
      }
      return bestStr;
    }

    default:
      return null;
  }
}

/** How many databases deep a rollup over a formula over a rollup ... is followed; past it the value reads as empty. */
export const MAX_FORMULA_CHAIN_DEPTH = 4;

/**
 * A rollup whose target is a formula must read what that formula shows THIS reader, not the value stored by whoever
 * last saved the target row (which may come from rows the reader cannot see). Target formulas that read a rollup
 * themselves are worked out for the reader here, one batch per target database, and replace the stored values in
 * `targetValuesByKey`. Past MAX_FORMULA_CHAIN_DEPTH (this also ends any cycle between databases) they read as empty.
 */
async function overlayLiveTargetFormulas(
  tx: Prisma.TransactionClient,
  targetPages: readonly (RowPageRecord & { id: string })[],
  targetPropsById: Map<string, DbPropertyRecord>,
  targetValuesByKey: Map<string, unknown>,
  depth: number,
): Promise<void> {
  const formulaTargets = [...targetPropsById.values()].filter((p) => p.type === 'formula');
  if (formulaTargets.length === 0) return;
  const databaseIds = [...new Set(formulaTargets.map((p) => p.databaseId))];
  const allProps = (
    await tx.databaseProperty.findMany({
      where: { databaseId: { in: databaseIds } },
      orderBy: [{ position: 'asc' }, { id: 'asc' }],
    })
  ).map((p) => ({ ...p, type: p.type as PropertyType }));

  for (const databaseId of databaseIds) {
    const props = allProps.filter((p) => p.databaseId === databaseId);
    const targeted = new Set(formulaTargets.filter((p) => p.databaseId === databaseId).map((p) => p.id));
    const liveTargets = planLiveFormulas(props).filter((f) => targeted.has(f.prop.id));
    if (liveTargets.length === 0) continue;
    const pages = targetPages.filter((p) => p.databaseId === databaseId);
    if (pages.length === 0) continue;

    if (depth >= MAX_FORMULA_CHAIN_DEPTH) {
      for (const page of pages) for (const f of liveTargets) targetValuesByKey.delete(`${page.id}:${f.prop.id}`);
      continue;
    }
    const stored = await tx.databaseRowValue.findMany({
      where: { pageId: { in: pages.map((p) => p.id) } },
      select: { pageId: true, propertyId: true, value: true },
    });
    const valueByKey = new Map<string, unknown>();
    for (const r of stored) valueByKey.set(`${r.pageId}:${r.propertyId}`, r.value);
    const ctx = await loadRollupContext(tx, props, pages, valueByKey, depth + 1);
    const live = liveFormulaState(props);
    for (const page of pages) {
      const values = hydratePageValues(props, page, valueByKey, ctx, live);
      for (const f of liveTargets) targetValuesByKey.set(`${page.id}:${f.prop.id}`, values[f.prop.id] ?? null);
    }
  }
}

export interface RollupContext {
  /** Every linked row the reader can read. A link that is not here is not shown (see relation-links.ts). */
  targetPagesById: Map<string, TargetPageInfo>;
  targetPropsById: Map<string, DbPropertyRecord>;
  targetValuesByKey: Map<string, unknown>;
  /** For rollups that show values: the names of people, and the titles of the rows that the linked rows link to. */
  shownNames: Map<string, string>;
}

/**
 * The stored cells of `propertyIds` in the rows `pageIds`. One look-up by primary key per row, and OFFSET 0 keeps it that
 * way: with a long list of rows the planner may read a whole column instead, and row-level security then checks every
 * cell of it (0.16 ms each), each time.
 */
export async function cellsOf(
  tx: Prisma.TransactionClient,
  pageIds: readonly string[],
  propertyIds: readonly string[],
): Promise<Array<{ pageId: string; propertyId: string; value: unknown }>> {
  return tx.$queryRaw`
    SELECT v.page_id AS "pageId", v.property_id AS "propertyId", v.value
      FROM unnest(${pageIds}::text[]) AS t(id)
     CROSS JOIN LATERAL (
       SELECT * FROM database_row_values WHERE page_id = t.id AND property_id = ANY(${propertyIds}::text[]) OFFSET 0
     ) v`;
}

/** The names of the people whom the rollups that show values show, as far as the reader can see them. */
async function shownPeople(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  rollups: readonly PropMetaLike[],
  targetPages: readonly TargetPageInfo[],
  targetPropsById: Map<string, DbPropertyRecord>,
  targetValuesByKey: Map<string, unknown>,
): Promise<Map<string, string>> {
  const ids = new Set<string>();
  for (const { config } of rollups) {
    const { fn, targetPropertyId } = config as RollupConfig;
    const prop = targetPropsById.get(targetPropertyId!);
    if (fn !== 'show_unique' || !prop || !['person', 'created_by', 'last_edited_by'].includes(prop.type)) continue;
    for (const page of targetPages) {
      for (const id of [getTargetPropertyValue(page, prop, targetValuesByKey)].flat()) if (typeof id === 'string') ids.add(id);
    }
  }
  if (ids.size === 0) return new Map();
  const members = await tx.workspaceMember.findMany({
    where: { workspaceId, userId: { in: [...ids] } },
    select: { userId: true, user: { select: { name: true } } },
  });
  return new Map(members.map((m) => [m.userId, m.user.name]));
}

/**
 * Batch-load the rows these rows link to, as far as the reader can read them, and all rollup target data in O(1)
 * queries (no N+1). Used by hydrateRows and by the formula engine (Stream S6) when a formula reads a rollup property.
 */
export async function loadRollupContext(
  tx: Prisma.TransactionClient,
  properties: readonly PropMetaLike[],
  pages: readonly RowPageRecord[],
  valueByKey: Map<string, unknown>,
  depth = 0,
): Promise<RollupContext> {
  const rollupProps = properties.filter((p) => p.type === 'rollup');
  const targetPagesById = new Map<string, TargetPageInfo>();
  const targetPropsById = new Map<string, DbPropertyRecord>();
  const targetValuesByKey = new Map<string, unknown>();
  const shownNames = new Map<string, string>();

  const linkedFrom = (propIds: Iterable<string>): string[] => {
    const ids = new Set<string>();
    for (const propId of propIds) {
      for (const page of pages) for (const id of linkIds(valueByKey.get(`${page.id}:${propId}`))) ids.add(id);
    }
    return [...ids];
  };
  const linkedIds = linkedFrom(properties.filter((p) => p.type === 'relation').map((p) => p.id));

  if (linkedIds.length > 0) {
    const linkedPages = await tx.page.findMany({
      where: { id: { in: linkedIds } },
      select: {
        id: true,
        workspaceId: true,
        databaseId: true,
        title: true,
        icon: true,
        position: true,
        createdAt: true,
        updatedAt: true,
        createdBy: true,
        updatedBy: true,
      },
    });
    for (const lp of linkedPages) targetPagesById.set(lp.id, lp);

    const allTargetPropIds = new Set<string>();
    const rolledUpRelationIds = new Set<string>();
    for (const rp of rollupProps) {
      const cfg = rp.config as Partial<RollupConfig>;
      if (typeof cfg.targetPropertyId === 'string') allTargetPropIds.add(cfg.targetPropertyId);
      if (typeof cfg.relationPropertyId === 'string') rolledUpRelationIds.add(cfg.relationPropertyId);
    }
    const targetPageIdList = linkedFrom(rolledUpRelationIds);
    const targetPropIdList = [...allTargetPropIds];

    if (targetPageIdList.length > 0) {
      const rolledUp = new Set(targetPageIdList);
      const targetPages = linkedPages.filter((lp) => rolledUp.has(lp.id));

      if (targetPropIdList.length > 0) {
        const tProps = await tx.databaseProperty.findMany({
          where: { id: { in: targetPropIdList } },
        });
        for (const tp of tProps) {
          targetPropsById.set(tp.id, { ...tp, type: tp.type as PropertyType });
        }

        const tVals = await cellsOf(tx, targetPageIdList, targetPropIdList);
        for (const tv of tVals) {
          targetValuesByKey.set(`${tv.pageId}:${tv.propertyId}`, tv.value);
        }

        // A rollup over a relation of the linked rows counts only the links the reader can read, too.
        const targetLinks = tVals.filter((tv) => targetPropsById.get(tv.propertyId)?.type === 'relation');
        if (targetLinks.length > 0) {
          const ids = [...new Set(targetLinks.flatMap((tv) => linkIds(tv.value)))];
          for (const row of await tx.page.findMany({ where: { id: { in: ids } }, select: { id: true, title: true } })) {
            shownNames.set(row.id, row.title);
          }
        }
        for (const tv of targetLinks) {
          targetValuesByKey.set(`${tv.pageId}:${tv.propertyId}`, linkIds(tv.value).filter((id) => shownNames.has(id)));
        }

        const people = await shownPeople(tx, pages[0].workspaceId, rollupProps, targetPages, targetPropsById, targetValuesByKey);
        for (const [id, name] of people) shownNames.set(id, name);

        await overlayLiveTargetFormulas(tx, targetPages, targetPropsById, targetValuesByKey, depth);
      }
    }
  }

  return { targetPagesById, targetPropsById, targetValuesByKey, shownNames };
}

/**
 * Batches all row-value reads and all rollup target reads into O(1) queries (no N+1).
 */
export async function hydrateRows(
  tx: Prisma.TransactionClient,
  properties: readonly DbPropertyRecord[],
  pages: readonly HydratableRowPage[],
  /** Filled with the titles of the rows the relation cells link to: the cells' own links, so only rows the reader can read. */
  linkTitles: Record<string, string> = {},
): Promise<HydratedRow[]> {
  if (pages.length === 0) return [];

  const pageIds = pages.map((p) => p.id);
  const storedRows = await tx.databaseRowValue.findMany({
    where: { pageId: { in: pageIds } },
    select: { pageId: true, propertyId: true, value: true },
  });

  const valueByKey = new Map<string, unknown>();
  for (const r of storedRows) {
    valueByKey.set(`${r.pageId}:${r.propertyId}`, r.value);
  }

  const rollupContext = await loadRollupContext(tx, properties, pages, valueByKey);
  const live = liveFormulaState(properties);
  for (const target of rollupContext.targetPagesById.values()) linkTitles[target.id] = target.title;

  return pages.map((page) => {
    const values = hydratePageValues(properties, page, valueByKey, rollupContext, live);

    return {
      id: page.id,
      databaseId: page.databaseId!,
      workspaceId: page.workspaceId,
      title: page.title,
      icon: page.icon,
      position: page.position,
      createdBy: page.createdBy,
      createdAt: page.createdAt.toISOString(),
      updatedBy: page.updatedBy,
      updatedAt: page.updatedAt.toISOString(),
      version: page.rowVersion,
      values,
    };
  });
}

/** The formulas to evaluate for the reader rather than read from storage, with the clock they share. */
export interface LiveFormulaState {
  plan: LiveFormula[];
  clock: LiveFormulaClock;
}

export function liveFormulaState(properties: readonly PropMetaLike[]): LiveFormulaState | null {
  const plan = planLiveFormulas(properties);
  return plan.length > 0 ? { plan, clock: liveFormulaClock(properties) } : null;
}

/** One row's cell values as the reader sees them: rollups from the rows the reader can see, live formulas evaluated for them. */
export function hydratePageValues(
  properties: readonly PropMetaLike[],
  page: RowPageRecord,
  valueByKey: Map<string, unknown>,
  rollupContext: RollupContext,
  live: LiveFormulaState | null,
): Record<string, unknown> {
  const { targetPagesById, targetPropsById, targetValuesByKey, shownNames } = rollupContext;
  const values: Record<string, unknown> = {};
  for (const prop of properties) {
    switch (prop.type) {
      case 'title':
        values[prop.id] = page.title;
        break;
      case 'created_time':
        values[prop.id] = page.createdAt.toISOString();
        break;
      case 'last_edited_time':
        values[prop.id] = page.updatedAt.toISOString();
        break;
      case 'created_by':
        values[prop.id] = page.createdBy;
        break;
      case 'last_edited_by':
        values[prop.id] = page.updatedBy;
        break;
      case 'rollup': {
        const cfg = prop.config as Partial<RollupConfig>;
        const relVal =
          typeof cfg.relationPropertyId === 'string'
            ? valueByKey.get(`${page.id}:${cfg.relationPropertyId}`)
            : [];
        const relatedIds = Array.isArray(relVal)
          ? relVal.filter((x): x is string => typeof x === 'string')
          : [];
        const targetProp =
          typeof cfg.targetPropertyId === 'string'
            ? (targetPropsById.get(cfg.targetPropertyId) ?? null)
            : null;
        values[prop.id] = cfg.fn
          ? computeRollupValue(cfg.fn, relatedIds, targetProp, targetPagesById, targetValuesByKey, shownNames)
          : null;
        break;
      }
      case 'checkbox': {
        const raw = valueByKey.get(`${page.id}:${prop.id}`);
        values[prop.id] = raw === true;
        break;
      }
      case 'formula':
      case 'autonumber':
      case 'phone': {
        // Stored scalars (formula results incl. { error: "..." } markers) pass
        // through untouched; the UI renders them by type.
        const raw = valueByKey.get(`${page.id}:${prop.id}`);
        values[prop.id] = raw === undefined ? null : raw;
        break;
      }
      case 'relation':
        // Links to rows the reader cannot read are left out, without a trace (see relation-links.ts).
        values[prop.id] = linkIds(valueByKey.get(`${page.id}:${prop.id}`)).filter((id) => targetPagesById.has(id));
        break;
      case 'multi_select':
      case 'person':
      case 'files': {
        const raw = valueByKey.get(`${page.id}:${prop.id}`);
        values[prop.id] = Array.isArray(raw) ? raw : [];
        break;
      }
      default: {
        const raw = valueByKey.get(`${page.id}:${prop.id}`);
        values[prop.id] = raw === undefined ? null : raw;
        break;
      }
    }
  }

  if (live) {
    evaluateLiveFormulas(live.plan, live.clock, page, values);
  }
  return values;
}

function hydratedValueToEngine(
  prop: PropMetaLike,
  raw: unknown,
  page: RowPageRecord,
): FormulaValue | FormulaValue[] | null {
  const ft = propertyTypeToFormulaType(prop.type, prop.config);
  const emptyVal = ft.startsWith('list<') ? [] : null;
  if (raw === undefined || raw === null) return emptyVal;
  if (prop.type === 'select' || prop.type === 'status') {
    const opts = (prop.config as Partial<SelectConfig | StatusConfig> | undefined)?.options;
    if (typeof raw === 'string' && Array.isArray(opts)) {
      const hit = opts.find((o) => o && o.id === raw);
      return hit ? hit.name : raw;
    }
    return null;
  }
  if (prop.type === 'multi_select') {
    if (!Array.isArray(raw)) return [];
    const opts = (prop.config as Partial<SelectConfig> | undefined)?.options;
    return raw
      .filter((id): id is string => typeof id === 'string')
      .map((id) => (Array.isArray(opts) ? (opts.find((o) => o && o.id === id)?.name ?? id) : id));
  }
  if (prop.type === 'files') {
    // A files cell holds { name, ... } objects; a formula sees their names (as when it is evaluated at write time).
    if (!Array.isArray(raw)) return [];
    return raw
      .map((item) => (item && typeof item === 'object' ? (item as { name?: unknown }).name : undefined))
      .filter((n): n is string => typeof n === 'string');
  }
  if (prop.type === 'date') {
    const d = raw as { start?: unknown };
    return typeof d?.start === 'string' ? parseIsoDateToEpochMs(d.start) : null;
  }
  if (prop.type === 'created_time') return page.createdAt.getTime();
  if (prop.type === 'last_edited_time') return page.updatedAt.getTime();
  if (prop.type === 'rollup' || prop.type === 'formula') {
    if (typeof raw === 'object' && !Array.isArray(raw) && typeof (raw as { error?: unknown }).error === 'string') {
      return emptyVal;
    }
    if (ft === 'date') return typeof raw === 'string' ? parseIsoDateToEpochMs(raw) : null;
    if (prop.type === 'rollup' && Array.isArray(raw)) return shownTexts(raw);
    if (ft.startsWith('list<')) return Array.isArray(raw) ? (raw as FormulaValue[]) : [];
  }
  if (Array.isArray(raw)) return raw.filter((x): x is string => typeof x === 'string');
  if (typeof raw === 'number' || typeof raw === 'string' || typeof raw === 'boolean') return raw;
  return emptyVal;
}

/** What the live-formula helpers need to know about a property. */
export type PropMetaLike = Pick<DbPropertyRecord, 'id' | 'name' | 'type' | 'config'>;

/** A formula that must be evaluated for the reader at read time. */
export interface LiveFormula {
  prop: PropMetaLike;
  ast: FormulaNode;
}

/**
 * The formulas whose stored value is only right for whoever wrote it, in dependency order: those that read a rollup or a
 * relation (directly or through another formula), and those flagged `stale` by a bulk write. A rollup counts, and a
 * relation lists, only the target rows the READER can see, but a stored formula value was computed from the WRITER's
 * rows, so serving it would hand a reader data from a database they cannot open. These formulas are evaluated again for
 * each reader, from that reader's rollup and relation values, and never served from storage: not in a cell, and not in
 * a filter, a sort or a footer (live-columns.ts).
 */
export function planLiveFormulas(properties: readonly PropMetaLike[]): LiveFormula[] {
  const byName = new Map(properties.map((p) => [p.name, p]));
  const parsed = new Map<string, { ast: FormulaNode; deps: string[] }>();
  for (const p of properties) {
    if (p.type !== 'formula') continue;
    const expr = (p.config as { expression?: string } | undefined)?.expression;
    if (typeof expr !== 'string') continue;
    const r = parseFormula(expr);
    if (r.ok) parsed.set(p.id, { ast: r.ast, deps: r.deps });
  }

  const isLive = new Map<string, boolean>();
  const order: LiveFormula[] = [];
  const visit = (prop: PropMetaLike): boolean => {
    const known = isLive.get(prop.id);
    if (known !== undefined) return known;
    isLive.set(prop.id, false); // a dependency cycle (refused when configured) reads as "nothing more to add"
    const { ast, deps } = parsed.get(prop.id)!;
    let live = (prop.config as { stale?: boolean }).stale === true;
    for (const name of deps) {
      const dep = byName.get(name);
      // review 2026-12-21: a dependency that is gone (a delete that raced a formula create) fails closed.
      if (!dep || dep.type === 'rollup' || dep.type === 'relation' || (parsed.has(dep.id) && visit(dep))) live = true;
    }
    isLive.set(prop.id, live);
    if (live) order.push({ prop, ast });
    return live;
  };
  for (const p of properties) if (parsed.has(p.id)) visit(p);
  return order;
}

export interface LiveFormulaClock {
  byName: Map<string, PropMetaLike>;
  nowMs: number;
  todayMs: number;
}

function liveFormulaClock(properties: readonly PropMetaLike[]): LiveFormulaClock {
  const nowMs = Date.now();
  return {
    byName: new Map(properties.map((p) => [p.name, p])),
    nowMs,
    todayMs: Date.parse(todayIn(undefined, nowMs)), // in UTC: a rollup hands these values on to formulas that are stored
  };
}

function evaluateLiveFormulas(
  plan: readonly LiveFormula[],
  clock: LiveFormulaClock,
  page: RowPageRecord,
  values: Record<string, unknown>,
): void {
  for (const { prop, ast } of plan) {
    const cfg = prop.config as { resultType?: string } | undefined;
    const res = evaluateFormula(ast, {
      nowMs: clock.nowMs,
      todayMs: clock.todayMs,
      resolveProp: (name: string): FormulaResult | undefined => {
        const dep = clock.byName.get(name);
        if (!dep) return null;
        return hydratedValueToEngine(dep, values[dep.id], page);
      },
    });
    if (res.ok) {
      const rt = (cfg?.resultType ?? 'number') as FormulaType;
      if (Array.isArray(res.value)) {
        values[prop.id] = res.value.map((v) => (v === null ? '' : v));
      } else if (res.value === null) {
        values[prop.id] = null;
      } else if (rt === 'date') {
        values[prop.id] = new Date(res.value as number).toISOString();
      } else {
        values[prop.id] = res.value;
      }
    } else {
      values[prop.id] = { error: res.error };
    }
  }
}
