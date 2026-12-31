// Jotbury — server-side formula evaluation for databases (Stream S6).
//
// Formula property values are STORED (like number/text cells) so SQL sorts,
// filters and cursors keep working. They are recomputed inside the writing
// transaction whenever a dependency changes, when a formula's expression
// changes, and when a formula property is created. Per-cell evaluation errors
// are stored as { error: "<message>" } markers that the UI renders as
// "Error: <message>".

import { ConflictError } from './idempotency.ts';
import type { Prisma } from '@prisma/client';
import {
  evaluateFormula,
  parseFormula,
  propertyTypeToFormulaType,
  parseIsoDateToEpochMs,
  validateFormulaExpression,
  type FormulaEvalContext,
  type FormulaNode,
  type FormulaPropertySpec,
  type FormulaResult,
  type FormulaType,
  type FormulaValue,
  type RollupConfig,
  type SelectConfig,
  type StatusConfig,
} from '@jotbury/shared';
import { BadRequestError, NotFoundError } from './service.ts';
import { requireRole } from '../permissions.ts';
import { withIdentity } from '../middleware/auth.ts';
import {
  computeRollupValue,
  hydratePageValues,
  liveFormulaState,
  loadRollupContext,
  shownTexts,
  upsertRowValue,
  type DbPropertyRecord,
  type RollupContext,
  type RowPageRecord,
} from './values.ts';
import { ensureDatabaseHostsLocked } from '../page-locks.ts';
import { storableText } from '../storable-text.ts';
import { todayIn } from '../today.ts';
import { editablePageIds } from './page-access.ts';
import { linkIds, withoutGoneRows } from './relation-links.ts';

// ---------------------------------------------------------------------------
// Validation helpers (property create/update + the /formula/validate endpoint)
// ---------------------------------------------------------------------------

export function formulaSpecsFromProperties(properties: readonly DbPropertyRecord[]): FormulaPropertySpec[] {
  return properties.map((p) => ({ name: p.name, type: propertyTypeToFormulaType(p.type, p.config) }));
}

/**
 * Validate an expression against the database's current properties.
 * Throws BadRequestError with the engine's message (and position) on failure.
 */
export const ROLLUP_FORMULA_RECOMPUTE_LIMIT = 500;

export function validateFormulaForProperties(
  properties: readonly DbPropertyRecord[],
  expression: string,
  opts?: { allowVolatile?: boolean },
): { resultType: FormulaType; deps: string[] } {
  const allowVolatile = opts?.allowVolatile ?? false;
  const res = validateFormulaExpression(expression, formulaSpecsFromProperties(properties), {
    allowVolatile,
  });
  if (!res.ok) {
    const where = typeof res.position === 'number' ? ` (at position ${res.position})` : '';
    throw new BadRequestError(`formula: ${res.error}${where}`);
  }
  return { resultType: res.resultType, deps: res.deps };
}

/** Stored property config keeps a coarse result type: every list<...> is saved as 'list'. */
export function storedResultType(rt: FormulaType): string {
  return rt.startsWith('list<') ? 'list' : rt;
}

/**
 * Detect a dependency cycle among formula properties, including a pending
 * (not yet saved) formula property. Returns the cycle as a list of property
 * names, or null when acyclic.
 */
export function findFormulaCycle(
  properties: readonly DbPropertyRecord[],
  pending: { id: string; name?: string; deps: string[] } | null,
): string[] | null {
  // `properties` must not contain the pending property's saved row (callers
  // filter it out when updating); the pending node replaces it.
  const others = pending ? properties.filter((p) => p.id !== pending.id) : properties;
  const nameById = new Map<string, string>(others.map((p) => [p.name, p.id]));
  const label = new Map<string, string>(others.map((p) => [p.id, p.name]));
  const isFormula = new Set<string>(others.filter((p) => p.type === 'formula').map((p) => p.id));
  if (pending) {
    isFormula.add(pending.id);
    label.set(pending.id, pending.name ?? '(new formula)');
    if (pending.name) nameById.set(pending.name, pending.id);
  }

  // Edges: formula property -> formula properties it references.
  const edges = new Map<string, string[]>();
  const addFormula = (id: string, depNames: string[]): void => {
    const deps: string[] = [];
    for (const dn of depNames) {
      const depId = nameById.get(dn);
      if (depId && isFormula.has(depId)) deps.push(depId);
    }
    edges.set(id, deps);
  };
  for (const p of others) {
    if (p.type !== 'formula') continue;
    const expr = (p.config as { expression?: string } | undefined)?.expression;
    if (typeof expr !== 'string') continue;
    const parsed = parseFormula(expr);
    if (parsed.ok) addFormula(p.id, parsed.deps);
  }
  if (pending) addFormula(pending.id, pending.deps);

  // DFS from every node; a cycle is reported the first time one is found.
  const state = new Map<string, 0 | 1 | 2>(); // 0 unseen, 1 in-stack, 2 done
  const stackPath: string[] = [];
  const cycle: string[] = [];

  const visit = (id: string): boolean => {
    state.set(id, 1);
    stackPath.push(id);
    for (const dep of edges.get(id) ?? []) {
      const st = state.get(dep) ?? 0;
      if (st === 1) {
        const at = stackPath.indexOf(dep);
        cycle.push(...stackPath.slice(at), dep);
        return true;
      }
      if (st === 0 && visit(dep)) return true;
    }
    state.set(id, 2);
    stackPath.pop();
    return false;
  };

  for (const id of [...edges.keys()]) {
    if ((state.get(id) ?? 0) === 0 && visit(id)) {
      return cycle.map((cid) => label.get(cid) ?? cid);
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Value conversion: stored cell values <-> engine values
// ---------------------------------------------------------------------------

function optionNameById(config: unknown, id: string): string | null {
  const opts = (config as Partial<SelectConfig | StatusConfig> | undefined)?.options;
  if (!Array.isArray(opts)) return null;
  for (const o of opts) {
    if (o && o.id === id) return o.name;
  }
  return null;
}

function toEngineValue(
  prop: DbPropertyRecord,
  raw: unknown,
  page: RowPageRecord,
): FormulaValue | FormulaValue[] | null {
  switch (prop.type) {
    case 'title':
      return page.title;
    case 'text':
    case 'url':
    case 'email':
    case 'phone':
      return typeof raw === 'string' ? raw : null;
    case 'number':
    case 'autonumber':
      return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
    case 'select':
    case 'status':
      return typeof raw === 'string' ? (optionNameById(prop.config, raw) ?? raw) : null;
    case 'multi_select': {
      if (!Array.isArray(raw)) return [];
      const out: string[] = [];
      for (const id of raw) {
        if (typeof id === 'string') out.push(optionNameById(prop.config, id) ?? id);
      }
      return out;
    }
    case 'person':
    case 'relation':
    case 'created_by':
    case 'last_edited_by': {
      if (prop.type === 'created_by' || prop.type === 'last_edited_by') {
        return typeof raw === 'string' ? raw : null;
      }
      if (!Array.isArray(raw)) return [];
      return raw.filter((x): x is string => typeof x === 'string');
    }
    case 'files': {
      if (!Array.isArray(raw)) return [];
      const out: string[] = [];
      for (const item of raw) {
        if (item && typeof item === 'object' && typeof (item as { name?: unknown }).name === 'string') {
          out.push((item as { name: string }).name);
        }
      }
      return out;
    }
    case 'checkbox':
      return raw === true;
    case 'date': {
      if (raw && typeof raw === 'object') {
        const d = raw as { start?: unknown };
        if (typeof d.start === 'string') return parseIsoDateToEpochMs(d.start);
      }
      return null;
    }
    case 'created_time':
      return page.createdAt.getTime();
    case 'last_edited_time':
      return page.updatedAt.getTime();
    default:
      return null;
  }
}

/** Convert an engine result to the stored JSONB representation. */
function toStoredValue(result: FormulaResult, resultType: FormulaType): Prisma.InputJsonValue {
  if (Array.isArray(result)) {
    return result.map((v) => (v === null ? '' : v)) as Prisma.InputJsonValue;
  }
  if (result === null) return null as unknown as Prisma.InputJsonValue;
  if (resultType === 'date') return new Date(result as number).toISOString();
  if (typeof result === 'string') return storableText(result); // substring() can cut an emoji in half
  return result as Prisma.InputJsonValue;
}

// ---------------------------------------------------------------------------
// Recompute
// ---------------------------------------------------------------------------

interface FormulaOrderEntry {
  prop: DbPropertyRecord;
  ast: FormulaNode | null;
}

/**
 * Topologically order formula properties by their dependencies.
 * Throws BadRequestError if a cycle exists (defensive: cycles are rejected
 * at configuration time).
 */
function orderFormulaProperties(properties: readonly DbPropertyRecord[]): FormulaOrderEntry[] {
  const formulaProps = properties.filter((p) => p.type === 'formula');
  const byName = new Map(formulaProps.map((p) => [p.name, p.id]));
  const parsed = new Map<string, FormulaNode | null>();
  const depsOf = new Map<string, string[]>();
  for (const p of formulaProps) {
    const expr = (p.config as { expression?: string } | undefined)?.expression;
    if (typeof expr !== 'string') {
      parsed.set(p.id, null);
      depsOf.set(p.id, []);
      continue;
    }
    const r = parseFormula(expr);
    parsed.set(p.id, r.ok ? r.ast : null);
    depsOf.set(
      p.id,
      r.ok ? r.deps.filter((d) => byName.has(d)).map((d) => byName.get(d)!) : [],
    );
  }

  const order: FormulaOrderEntry[] = [];
  const state = new Map<string, 0 | 1 | 2>();
  const visit = (id: string): void => {
    const st = state.get(id) ?? 0;
    if (st === 2) return;
    if (st === 1) throw new BadRequestError('formula dependency cycle detected');
    state.set(id, 1);
    for (const dep of depsOf.get(id) ?? []) visit(dep);
    state.set(id, 2);
    const prop = formulaProps.find((p) => p.id === id)!;
    order.push({ prop, ast: parsed.get(id) ?? null });
  };
  for (const p of formulaProps) visit(p.id);
  return order;
}

/**
 * Recompute all formula properties for the given rows, storing results (or
 * { error } markers) in database_row_values. Must run inside the writing
 * transaction. Returns nothing; the caller's final hydrateRows picks up the
 * stored values.
 */
export async function recomputeFormulasForRows(
  tx: Prisma.TransactionClient,
  db: { id: string; workspaceId: string },
  properties: readonly DbPropertyRecord[],
  pageIds: readonly string[],
): Promise<void> {
  const formulaProps = properties.filter((p) => p.type === 'formula');
  if (formulaProps.length === 0 || pageIds.length === 0) return;

  const ordered = orderFormulaProperties(properties);
  if (ordered.length === 0) return;

  const pages = await tx.page.findMany({
    where: { id: { in: [...pageIds] } },
    select: {
      id: true,
      workspaceId: true,
      databaseId: true,
      title: true,
      icon: true,
      position: true,
      createdBy: true,
      createdAt: true,
      updatedBy: true,
      updatedAt: true,
    },
  });
  if (pages.length === 0) return;

  const stored = await tx.databaseRowValue.findMany({
    where: { pageId: { in: [...pageIds] } },
    select: { pageId: true, propertyId: true, value: true },
  });
  const valueByKey = new Map<string, unknown>();
  for (const r of stored) valueByKey.set(`${r.pageId}:${r.propertyId}`, r.value);

  const rollupCtx = await loadRollupContext(tx, properties, pages, valueByKey);
  // The stored value counts every link, for whoever can read them all, but not one to a row that was deleted for good.
  const cells = pages.flatMap((page) => properties.filter((p) => p.type === 'relation').map((p) => `${page.id}:${p.id}`));
  const living = new Set(await withoutGoneRows(tx, cells.flatMap((key) => linkIds(valueByKey.get(key))), rollupCtx.targetPagesById));
  for (const key of cells) valueByKey.set(key, linkIds(valueByKey.get(key)).filter((id) => living.has(id)));
  const nameById = new Map(properties.map((p) => [p.name, p]));
  const nowMs = Date.now();
  const todayMs = Date.parse(todayIn(undefined, nowMs)); // stored for everybody, so never the date of the person who saves
  // Freshly computed formula values (topological order guarantees a dependency
  // is computed before its dependents read it).
  const fresh = new Map<string, Map<string, FormulaValue | FormulaValue[] | null>>();

  for (const page of pages) {
    const pageFresh = new Map<string, FormulaValue | FormulaValue[] | null>();
    fresh.set(page.id, pageFresh);

    for (const entry of ordered) {
      const fp = entry.prop;
      if (!entry.ast) {
        await upsertRowValue(tx, db.workspaceId, page.id, fp.id, {
          error: 'Formula is missing its expression',
        } as Prisma.InputJsonValue);
        pageFresh.set(fp.id, null);
        continue;
      }

      const ctx: FormulaEvalContext = {
        nowMs,
        todayMs,
        resolveProp: (name: string): FormulaResult | undefined => {
          const dep = nameById.get(name);
          if (!dep) return null;
          if (dep.type === 'formula') {
            const val = pageFresh.get(dep.id) ?? null;
            if (val === null && propertyTypeToFormulaType(dep.type, dep.config).startsWith('list<')) {
              return [];
            }
            return val;
          }
          if (dep.type === 'rollup') {
            return rollupEngineValue(dep, page, rollupCtx, valueByKey);
          }
          const raw = valueByKey.get(`${page.id}:${dep.id}`);
          if (raw === undefined && dep.type !== 'title') {
            // An unset list-typed cell behaves as an empty list so length()/sum() work.
            return propertyTypeToFormulaType(dep.type, dep.config).startsWith('list<') ? [] : null;
          }
          return toEngineValue(dep, raw, page);
        },
      };

      const res = evaluateFormula(entry.ast, ctx);
      if (res.ok) {
        const resultType = formulaResultTypeOf(fp);
        const storedValue = toStoredValue(res.value, resultType);
        await upsertRowValue(tx, db.workspaceId, page.id, fp.id, storedValue);
        pageFresh.set(fp.id, res.value);
      } else {
        await upsertRowValue(tx, db.workspaceId, page.id, fp.id, {
          error: res.error,
        } as Prisma.InputJsonValue);
        pageFresh.set(fp.id, null);
      }
    }
  }
}

function formulaResultTypeOf(prop: DbPropertyRecord): FormulaType {
  const rt = (prop.config as { resultType?: string } | undefined)?.resultType;
  if (rt === 'string') return 'string';
  if (rt === 'boolean') return 'boolean';
  if (rt === 'date') return 'date';
  if (rt === 'list') return 'list<string>';
  return 'number';
}

function rollupEngineValue(
  prop: DbPropertyRecord,
  page: RowPageRecord,
  ctx: RollupContext,
  valueByKey: Map<string, unknown>,
): FormulaValue | FormulaValue[] | null {
  const cfg = prop.config as Partial<RollupConfig>;
  if (typeof cfg.relationPropertyId !== 'string' || !cfg.fn) return null;
  const relVal = valueByKey.get(`${page.id}:${cfg.relationPropertyId}`);
  const relatedIds = Array.isArray(relVal) ? relVal.filter((x): x is string => typeof x === 'string') : [];
  const targetProp =
    typeof cfg.targetPropertyId === 'string' ? (ctx.targetPropsById.get(cfg.targetPropertyId) ?? null) : null;
  const v = computeRollupValue(cfg.fn, relatedIds, targetProp, ctx.targetPagesById, ctx.targetValuesByKey, ctx.shownNames);
  if (v === null) return null;
  if (Array.isArray(v)) return shownTexts(v);
  if (typeof v === 'string') {
    // earliest/latest return ISO strings; the engine works in epoch ms.
    const ms = parseIsoDateToEpochMs(v);
    return ms;
  }
  return v;
}

// ---------------------------------------------------------------------------
// Autonumber
// ---------------------------------------------------------------------------

/**
 * Largest autonumber Jotbury hands out or accepts from an import: 2^31 - 1. The counter column is a bigint, but a value
 * past Number.MAX_SAFE_INTEGER would round when converted for JSON (two rows getting the same number). 2^31 - 1 is far
 * above any real row count, exact in every number type the app and its clients use (JS, JSON, 32-bit integers), and
 * leaves headroom so the conversion can never round.
 */
export const MAX_AUTONUMBER = 2_147_483_647;

/**
 * Allocate the next autonumber for a database. Atomic: the counter row is
 * upserted with last_value + 1 in a single statement, so concurrent inserts
 * in the same or different transactions never get the same number.
 */
export async function allocateAutonumber(
  tx: Prisma.TransactionClient,
  databaseId: string,
  workspaceId: string,
): Promise<number> {
  const rows = await tx.$queryRaw<{ last_value: bigint }[]>`
    INSERT INTO database_counters (database_id, workspace_id, last_value)
    VALUES (${databaseId}, ${workspaceId}, 1)
    ON CONFLICT (database_id)
    DO UPDATE SET last_value = database_counters.last_value + 1
      WHERE database_counters.last_value < ${MAX_AUTONUMBER}::bigint
    RETURNING last_value
  `;
  // No row back means the counter is already at (or, if written outside Jotbury, past) the limit: the increment is skipped
  // in SQL, so it can neither overflow bigint nor go past MAX_AUTONUMBER. Throwing rolls the whole row create back.
  if (rows.length === 0) {
    throw new ConflictError(`autonumber limit reached for this database (${MAX_AUTONUMBER})`);
  }
  return Number(rows[0].last_value);
}

/**
 * Backfill autonumber values for rows that exist before the property is
 * created, in creation order (created_at, id). Runs inside the
 * create-property transaction; the counter ends at the highest assigned value.
 */
export async function backfillAutonumber(
  tx: Prisma.TransactionClient,
  db: { id: string; workspaceId: string },
  propId: string,
): Promise<void> {
  const rows = await tx.page.findMany({
    where: { databaseId: db.id, isArchived: false },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true },
  });
  if (rows.length === 0) return;
  let n = 0;
  for (const r of rows) {
    n += 1;
    await upsertRowValue(tx, db.workspaceId, r.id, propId, n);
  }
  await tx.$executeRaw`
    INSERT INTO database_counters (database_id, workspace_id, last_value)
    VALUES (${db.id}, ${db.workspaceId}, ${n}::bigint)
    ON CONFLICT (database_id)
    DO UPDATE SET last_value = GREATEST(database_counters.last_value, ${n}::bigint)
  `;
}


// ---------------------------------------------------------------------------
// POST /databases/:id/formula/validate
// ---------------------------------------------------------------------------

export interface FormulaValidateResponse {
  ok: boolean;
  resultType?: string;
  preview?: unknown;
  error?: string;
  position?: number;
}

function storedFormulaToEngineValue(
  prop: DbPropertyRecord,
  raw: unknown,
): FormulaValue | FormulaValue[] | null {
  const ft = propertyTypeToFormulaType(prop.type, prop.config);
  const emptyVal = ft.startsWith('list<') ? [] : null;
  if (raw === undefined || raw === null) return emptyVal;
  if (typeof raw === 'object' && !Array.isArray(raw) && typeof (raw as { error?: unknown }).error === 'string') {
    return emptyVal;
  }
  if (ft === 'date') {
    return typeof raw === 'string' ? parseIsoDateToEpochMs(raw) : null;
  }
  if (ft.startsWith('list<')) {
    return Array.isArray(raw) ? (raw as FormulaValue[]) : [];
  }
  if (typeof raw === 'number' || typeof raw === 'string' || typeof raw === 'boolean') {
    return raw;
  }
  return null;
}

/**
 * When target row(s) in `targetDatabaseId` change (or are deleted), find any
 * source databases with rollups pointing at `targetDatabaseId` and formulas
 * depending on those rollups, and recompute affected source rows in the same
 * transaction (up to ROLLUP_FORMULA_RECOMPUTE_LIMIT = 500 rows per write).
 * Beyond 500 rows, mark the dependent formula properties as `stale: true` so
 * reads recompute lazily.
 *
 * Rows and columns that the caller cannot edit are left as they are (row-level security refuses the write). These are all
 * formulas over a relation or a rollup, and nothing reads their stored values: live-columns.ts and values.ts work them
 * out for every reader.
 */
export async function recomputeDependentRollupFormulas(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  targetDatabaseId: string,
  targetPageIds: readonly string[],
  extraAffectedPageIds?: ReadonlySet<string>,
): Promise<void> {
  if (targetPageIds.length === 0) return;

  const relProps = await tx.databaseProperty.findMany({
    where: { workspaceId, type: 'relation' },
    select: { id: true, databaseId: true, config: true },
  });
  const matchingRelByDb = new Map<string, string[]>();
  for (const rp of relProps) {
    const cfg = rp.config as { targetDatabaseId?: unknown } | null;
    if (cfg?.targetDatabaseId === targetDatabaseId) {
      const list = matchingRelByDb.get(rp.databaseId) ?? [];
      list.push(rp.id);
      matchingRelByDb.set(rp.databaseId, list);
    }
  }
  if (matchingRelByDb.size === 0) return;

  for (const [sourceDbId, relPropIds] of matchingRelByDb) {
    const sourcePropsRaw = await tx.databaseProperty.findMany({
      where: { databaseId: sourceDbId },
      orderBy: [{ position: 'asc' }, { id: 'asc' }],
    });
    const sourceProps: DbPropertyRecord[] = sourcePropsRaw.map((p) => ({
      ...p,
      type: p.type as import('@jotbury/shared').PropertyType,
    }));

    const relIdSet = new Set(relPropIds);
    const dirtyNames = new Set<string>();
    for (const p of sourceProps) {
      if (relIdSet.has(p.id)) {
        dirtyNames.add(p.name);
        continue;
      }
      if (p.type !== 'rollup') continue;
      const rcfg = p.config as Partial<RollupConfig> | null;
      if (typeof rcfg?.relationPropertyId === 'string' && relIdSet.has(rcfg.relationPropertyId)) {
        dirtyNames.add(p.name);
      }
    }

    // Collect formula properties that depend (directly or transitively) on affected rollups or relations.
    const formulaProps = sourceProps.filter((p) => p.type === 'formula');
    if (formulaProps.length === 0) continue;

    const dependentFormulaIds = new Set<string>();
    let added = true;
    while (added) {
      added = false;
      for (const fp of formulaProps) {
        if (dependentFormulaIds.has(fp.id)) continue;
        const expr = (fp.config as { expression?: string } | undefined)?.expression;
        if (typeof expr !== 'string') continue;
        const parsed = parseFormula(expr);
        if (parsed.ok && parsed.deps.some((d) => dirtyNames.has(d))) {
          dependentFormulaIds.add(fp.id);
          dirtyNames.add(fp.name);
          added = true;
        }
      }
    }
    if (dependentFormulaIds.size === 0) continue;

    const extraList = extraAffectedPageIds ? [...extraAffectedPageIds] : [];
    const rows = await tx.$queryRawUnsafe<Array<{ page_id: string }>>(
      `SELECT DISTINCT p.id AS page_id
       FROM pages p
       WHERE p.workspace_id = $1
         AND p.database_id = $2
         AND p.deleted_at IS NULL
         AND (
           p.id = ANY($5::text[])
           OR EXISTS (
             SELECT 1 FROM database_row_values v
             WHERE v.page_id = p.id
               AND v.workspace_id = $1
               AND v.property_id = ANY($3::text[])
               AND jsonb_typeof(v.value) = 'array'
               AND EXISTS (
                 SELECT 1 FROM jsonb_array_elements_text(v.value) AS el
                 WHERE el = ANY($4::text[])
               )
           )
         )
       LIMIT $6`,
      workspaceId,
      sourceDbId,
      relPropIds,
      [...targetPageIds],
      extraList,
      ROLLUP_FORMULA_RECOMPUTE_LIMIT + 1,
    );
    if (rows.length === 0) continue;

    if (rows.length <= ROLLUP_FORMULA_RECOMPUTE_LIMIT) {
      const editable = await editablePageIds(tx, rows.map((r) => r.page_id));
      await recomputeFormulasForRows(tx, { id: sourceDbId, workspaceId }, sourceProps, [...editable]);
    } else {
      await ensureDatabaseHostsLocked(tx, workspaceId, [sourceDbId]);
      for (const fp of formulaProps) {
        if (!dependentFormulaIds.has(fp.id)) continue;
        const cfg = (fp.config && typeof fp.config === 'object' ? fp.config : {}) as Record<string, unknown>;
        if (cfg.stale === true) continue;
        await tx.databaseProperty.updateMany({
          where: { id: fp.id },
          data: { config: { ...cfg, stale: true } as Prisma.InputJsonValue },
        });
      }
    }
  }
}

function formulaStoredToDisplay(raw: unknown): unknown {
  if (raw === undefined) return null;
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && typeof (raw as { error?: unknown }).error === 'string') {
    return `Error: ${(raw as { error: string }).error}`;
  }
  return raw;
}

export async function validateFormulaRequest(
  userId: string,
  databaseId: string,
  input: { expression: string; rowId?: string },
  timeZone?: string,
): Promise<FormulaValidateResponse> {
  return withIdentity(userId, async (tx) => {
    const db = await tx.database.findFirst({ where: { id: databaseId } });
    if (!db) throw new NotFoundError();
    await requireRole(tx, userId, db.workspaceId, 'content.write');

    const props = (
      await tx.databaseProperty.findMany({
        where: { databaseId },
        orderBy: [{ position: 'asc' }, { id: 'asc' }],
      })
    ).map((p) => ({ ...p, type: p.type as import('@jotbury/shared').PropertyType }));

    let resultType: string;
    try {
      const v = validateFormulaForProperties(props, input.expression, { allowVolatile: true });
      resultType = v.resultType;
    } catch (e) {
      if (e instanceof BadRequestError) {
        const m = /^formula: (.*)$/.exec(e.message);
        const msg = m ? m[1] : e.message;
        const posMatch = /\(at position (\d+)\)$/.exec(msg);
        return {
          ok: false,
          error: posMatch ? msg.replace(/ \(at position \d+\)$/, '') : msg,
          position: posMatch ? Number(posMatch[1]) : undefined,
        };
      }
      throw e;
    }

    // Live preview against the given row, or the first row of the database.
    let pageId = input.rowId;
    if (!pageId) {
      const first = await tx.page.findFirst({
        where: { databaseId, isArchived: false },
        orderBy: [{ position: 'asc' }, { id: 'asc' }],
        select: { id: true },
      });
      pageId = first?.id;
    }
    if (!pageId) {
      return { ok: true, resultType, preview: null };
    }

    const parsed = parseFormula(input.expression);
    if (!parsed.ok) return { ok: false, resultType, error: parsed.error, position: parsed.position };

    const page = await tx.page.findFirst({
      where: { id: pageId, databaseId },
      select: {
        id: true,
        workspaceId: true,
        databaseId: true,
        title: true,
        icon: true,
        position: true,
        createdBy: true,
        createdAt: true,
        updatedBy: true,
        updatedAt: true,
      },
    });
    if (!page) return { ok: true, resultType, preview: null };

    const stored = await tx.databaseRowValue.findMany({
      where: { pageId: page.id },
      select: { pageId: true, propertyId: true, value: true },
    });
    const valueByKey = new Map<string, unknown>();
    for (const r of stored) valueByKey.set(`${r.pageId}:${r.propertyId}`, r.value);
    const rollupCtx = await loadRollupContext(tx, props, [page], valueByKey);
    const nameById = new Map(props.map((p) => [p.name, p]));
    const nowMs = Date.now();
    const todayMs = Date.parse(todayIn(timeZone, nowMs));
    // A relation shows only the rows this user can read, and a formula over a rollup or a relation is worked out for
    // them: its stored value is whoever last saved the row's.
    const live = liveFormulaState(props);
    const shown = hydratePageValues(props, page, valueByKey, rollupCtx, live);
    const liveIds = new Set(live?.plan.map((f) => f.prop.id));

    const res = evaluateFormula(parsed.ast, {
      nowMs,
      todayMs,
      resolveProp: (name: string): FormulaResult | undefined => {
        const dep = nameById.get(name);
        if (!dep) return null;
        if (dep.type === 'formula') {
          return storedFormulaToEngineValue(
            dep,
            liveIds.has(dep.id) ? shown[dep.id] : valueByKey.get(`${page.id}:${dep.id}`),
          );
        }
        if (dep.type === 'rollup') return rollupEngineValue(dep, page, rollupCtx, valueByKey);
        const raw = dep.type === 'relation' ? shown[dep.id] : valueByKey.get(`${page.id}:${dep.id}`);
        if (raw === undefined) {
          return propertyTypeToFormulaType(dep.type, dep.config).startsWith('list<') ? [] : null;
        }
        return toEngineValue(dep, raw, page);
      },
    });

    const preview = res.ok
      ? formulaStoredToDisplay(toStoredValue(res.value, resultType as FormulaType))
      : `Error: ${res.error}`;
    return { ok: true, resultType, preview };
  });
}
