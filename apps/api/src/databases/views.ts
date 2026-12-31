import { isDeepStrictEqual } from 'node:util';
import type { Prisma } from '@prisma/client';
import {
  ALLOWED_OPS_BY_TYPE,
  positionAfter,
  boardGroupProperty,
  collectViewReferencedPropertyIds,
  parseIsoDateToEpochMs,
  resolveViewFilter,
  validateViewConfig,
  storedViewConfigSchema,
  viewDateProperties,
  type FilterLeaf,
  type FilterNode,
  type PropertyType,
  type RemoveSortInput,
  type SelectConfig,
  type StatusConfig,
  type UnsavedView,
  type ViewConfig,
  type ViewPropertySummary,
  type ViewType,
} from '@jotbury/shared';
import { withIdentity } from '../middleware/auth.ts';
import { ensurePagesLocked } from '../page-locks.ts';
import { arrangeRows, moveInList, renumbered, spotOf } from '../ordering.ts';
import { audit, AUDIT_ACTIONS } from '../audit.ts';
import { BULK_WRITE, requireDatabaseUnlocked, requirePageWriteAccess } from './page-access.ts';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  listRows,
  orderedRowIds,
  requestedOrder,
  toPropertyRecord,
  type RequestMeta,
} from './service.ts';
import { NO_LIVE_COLUMNS, loadLiveColumns, readLiveColumn, type LiveColumns } from './live-columns.ts';
import { findRowsInPeriod, type RowPeriod } from './row-period.ts';
import { requestDeadline, withRowQuery } from './row-query.ts';
import { findRowsContaining, inBothLists } from './row-search.ts';
import type { HydratedRow } from './values.ts';
import { filterToStore, shownViews } from './view-filters.ts';
import { relationFilterSql } from './relation-links.ts';
import { checkStoredTitle } from '../expected-title.ts';
import { filterContext } from '../today.ts';

export { BadRequestError, ForbiddenError, NotFoundError };

export interface ViewGroupHeader {
  key: string | null;
  label: string;
  color?: string;
  group?: string;
  count: number;
}

type ViewFilter = NonNullable<ViewConfig['filter']>;

function pruneFilter(node: ViewFilter, live: ReadonlySet<string>): ViewFilter | null {
  if ('and' in node || 'or' in node) {
    const children = 'and' in node ? node.and : node.or;
    const kept = children.map((c) => pruneFilter(c, live)).filter((c): c is ViewFilter => c !== null);
    if (kept.length === 0) return null;
    return 'and' in node ? { and: kept } : { or: kept };
  }
  return live.has(node.propertyId) ? node : null;
}

/**
 * A saved view may reference properties that were deleted afterwards. Querying must degrade
 * gracefully: dead references are ignored (never a 400/500) while the stored config is untouched.
 * Ad-hoc row queries (GET /databases/:id/rows) keep strict validation; only saved views are pruned.
 */
export function pruneDeadViewReferences(config: ViewConfig, liveIds: ReadonlySet<string>): ViewConfig {
  const out: ViewConfig = { ...config };
  const keep = (ids: string[] | undefined) => ids?.filter((id) => liveIds.has(id));
  if (out.visibleProperties) out.visibleProperties = keep(out.visibleProperties);
  if (out.propertyOrder) out.propertyOrder = keep(out.propertyOrder);
  if (out.propertyWidths) {
    out.propertyWidths = Object.fromEntries(Object.entries(out.propertyWidths).filter(([id]) => liveIds.has(id)));
  }
  if (out.filter) out.filter = pruneFilter(out.filter, liveIds);
  if (out.sorts) out.sorts = out.sorts.filter((sp) => liveIds.has(sp.propertyId));
  if (out.groupBy && !liveIds.has(out.groupBy.propertyId)) out.groupBy = null;
  if (out.board?.cardProperties) {
    out.board = { ...out.board, cardProperties: keep(out.board.cardProperties) };
  }
  if (out.timeline) {
    const t = out.timeline;
    if (!liveIds.has(t.startPropertyId)) delete out.timeline;
    else if (t.endPropertyId && !liveIds.has(t.endPropertyId)) out.timeline = { ...t, endPropertyId: null };
  }
  if (out.calendar && !liveIds.has(out.calendar.datePropertyId)) delete out.calendar;
  return out;
}

/**
 * The settings of a view with what this person has changed for themselves (unsavedViewSchema), for one read. Only for
 * somebody who may change the view: others could ask about values that they are not shown. Like in a saved view, a column
 * that is gone is left out.
 */
export async function withUnsaved(
  tx: Prisma.TransactionClient,
  userId: string,
  db: { pageId: string; properties: ReadonlyArray<{ id: string; type: string }> },
  config: ViewConfig,
  unsaved: UnsavedView | undefined,
): Promise<ViewConfig> {
  if (!unsaved) return config;
  await requirePageWriteAccess(tx, userId, db.pageId);
  await requireDatabaseUnlocked(tx, db.pageId);
  const properties = db.properties as readonly ViewPropertySummary[];
  const own = pruneDeadViewReferences({ v: 1, ...unsaved }, new Set(properties.map((p) => p.id)));
  const checked = validateViewConfig('table', own, properties);
  if (!checked.ok) throw new BadRequestError(checked.error);
  return { ...config, ...checked.config };
}

export interface ListViewRowsResult {
  view: {
    id: string;
    databaseId: string;
    workspaceId: string;
    name: string;
    type: string;
    config: Prisma.JsonValue;
    position: string;
    createdBy: string;
    createdAt: Date;
    updatedAt: Date;
  };
  items: HydratedRow[];
  nextCursor: string | null;
  groups: ViewGroupHeader[] | null;
  /** Titles of the rows the relation cells of `items` link to, by row id. */
  linkTitles: Record<string, string>;
  /** Asked for the rows without a date: how many there are in all, on every page. */
  total: number | null;
}

function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, '\\$&');
}

class SqlBuilder {
  readonly params: unknown[] = [];
  /** What the reader sees in the live formulas this query reads. */
  liveColumns: LiveColumns = NO_LIVE_COLUMNS;

  param(value: unknown): string {
    this.params.push(value);
    return `$${this.params.length}`;
  }

  /** As text: the database library drops the last digit of a long decimal, and "equals" then misses the value. */
  number(value: unknown): string {
    return `${this.param(String(value))}::text::double precision`;
  }
}

interface PropMeta {
  id: string;
  name: string;
  type: PropertyType;
  config: unknown;
}

function compileGroupFilterLeaf(
  leaf: FilterLeaf,
  propertiesById: Map<string, PropMeta>,
  sql: SqlBuilder,
): string {
  return readLiveColumn(compileStoredGroupFilterLeaf(leaf, propertiesById, sql), leaf.propertyId, sql.liveColumns);
}

function compileStoredGroupFilterLeaf(
  leaf: FilterLeaf,
  propertiesById: Map<string, PropMeta>,
  sql: SqlBuilder,
): string {
  const prop = propertiesById.get(leaf.propertyId);
  if (!prop) throw new BadRequestError(`unknown filter property "${leaf.propertyId}"`);

  const allowed = ALLOWED_OPS_BY_TYPE[prop.type];
  if (!allowed.includes(leaf.op)) {
    throw new BadRequestError(`operator "${leaf.op}" is not supported for property type "${prop.type}"`);
  }

  const op = leaf.op;
  const val = leaf.value;

  if (prop.type === 'title') {
    if (op === 'is_empty') return `(p.title = '')`;
    if (op === 'is_not_empty') return `(p.title <> '')`;
    if (typeof val !== 'string') throw new BadRequestError('title filter value must be a string');
    if (op === 'eq') return `(p.title = ${sql.param(val)})`;
    if (op === 'ne') return `(p.title <> ${sql.param(val)})`;
    if (op === 'contains') return `(p.title ILIKE ${sql.param(`%${escapeLike(val)}%`)} ESCAPE '\\')`;
  }

  if (prop.type === 'created_time' || prop.type === 'last_edited_time') {
    const col = prop.type === 'created_time' ? 'p.created_at' : 'p.updated_at';
    if (op === 'is_empty') return 'FALSE';
    if (op === 'is_not_empty') return 'TRUE';
    const ms = typeof val === 'string' ? parseIsoDateToEpochMs(val) : null;
    if (ms === null) throw new BadRequestError('date filter value must be a valid ISO date or datetime');
    // The columns hold UTC without saying so, and so may the value. Postgres would read both in the time zone of the database.
    const p = `(${sql.param(new Date(ms).toISOString())}::timestamptz AT TIME ZONE 'UTC')`;
    if (op === 'eq') return `(${col} = ${p})`;
    if (op === 'ne') return `(${col} <> ${p})`;
    if (op === 'before') return `(${col} < ${p})`;
    if (op === 'after') return `(${col} > ${p})`;
    if (op === 'on_or_before') return `(${col} <= ${p})`;
    if (op === 'on_or_after') return `(${col} >= ${p})`;
  }

  if (prop.type === 'created_by' || prop.type === 'last_edited_by') {
    const col = prop.type === 'created_by' ? 'p.created_by' : 'p.updated_by';
    if (op === 'is_empty') return `(${col} IS NULL)`;
    if (op === 'is_not_empty') return `(${col} IS NOT NULL)`;
    if (op === 'eq') {
      if (typeof val !== 'string') throw new BadRequestError('user filter value must be a string');
      return `(${col} = ${sql.param(val)})`;
    }
    if (op === 'ne') {
      if (typeof val !== 'string') throw new BadRequestError('user filter value must be a string');
      return `(${col} IS DISTINCT FROM ${sql.param(val)})`;
    }
    if (op === 'in') {
      if (!Array.isArray(val)) throw new BadRequestError('in filter value must be an array');
      return `(${col} = ANY(${sql.param(val)}::text[]))`;
    }
  }

  const propParam = sql.param(prop.id);

  switch (prop.type) {
    case 'text':
    case 'url':
    case 'email':
    case 'phone': {
      if (op === 'is_empty') {
        return `NOT EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'string' AND v.value #>> '{}' <> '')`;
      }
      if (op === 'is_not_empty') {
        return `EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'string' AND v.value #>> '{}' <> '')`;
      }
      if (typeof val !== 'string') throw new BadRequestError(`${prop.type} filter value must be a string`);
      if (op === 'eq') {
        return `EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND v.value @> to_jsonb(${sql.param(val)}::text))`;
      }
      if (op === 'ne') {
        return `NOT EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND v.value @> to_jsonb(${sql.param(val)}::text))`;
      }
      if (op === 'contains') {
        return `EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'string' AND (v.value #>> '{}') ILIKE ${sql.param(`%${escapeLike(val)}%`)} ESCAPE '\\')`;
      }
      break;
    }

    case 'number':
    case 'autonumber': {
      if (op === 'is_empty') {
        return `NOT EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'number')`;
      }
      if (op === 'is_not_empty') {
        return `EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'number')`;
      }
      if (typeof val !== 'number' || !Number.isFinite(val)) {
        throw new BadRequestError('number filter value must be a finite number');
      }
      const vParam = sql.number(val);
      if (op === 'ne') {
        return `NOT EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'number' AND (v.value #>> '{}')::double precision = ${vParam})`;
      }
      const cmp = op === 'eq' ? '=' : op === 'gt' ? '>' : op === 'gte' ? '>=' : op === 'lt' ? '<' : '<=';
      return `EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'number' AND (v.value #>> '{}')::double precision ${cmp} ${vParam})`;
    }

    case 'select':
    case 'status': {
      if (op === 'is_empty') {
        return `NOT EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'string' AND v.value #>> '{}' <> '')`;
      }
      if (op === 'is_not_empty') {
        return `EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'string' AND v.value #>> '{}' <> '')`;
      }
      if (op === 'eq') {
        if (typeof val !== 'string') throw new BadRequestError(`${prop.type} filter value must be a string`);
        return `EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND v.value @> to_jsonb(${sql.param(val)}::text))`;
      }
      if (op === 'ne') {
        if (typeof val !== 'string') throw new BadRequestError(`${prop.type} filter value must be a string`);
        return `NOT EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND v.value @> to_jsonb(${sql.param(val)}::text))`;
      }
      if (op === 'in') {
        if (!Array.isArray(val)) throw new BadRequestError('in filter value must be an array');
        return `EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'string' AND (v.value #>> '{}') = ANY(${sql.param(val)}::text[]))`;
      }
      break;
    }

    case 'multi_select':
    case 'person':
    case 'files': {
      if (op === 'is_empty') {
        return `NOT EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'array' AND jsonb_array_length(v.value) > 0)`;
      }
      if (op === 'is_not_empty') {
        return `EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'array' AND jsonb_array_length(v.value) > 0)`;
      }
      if (!Array.isArray(val)) throw new BadRequestError(`${op} filter value must be an array of strings`);
      const arrParam = `${sql.param(val)}::text[]`;
      if (op === 'has_any') {
        return `EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'array' AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(v.value) AS el WHERE el = ANY(${arrParam})))`;
      }
      if (op === 'has_none') {
        return `NOT EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'array' AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(v.value) AS el WHERE el = ANY(${arrParam})))`;
      }
      break;
    }

    case 'relation': {
      if (op === 'is_empty' || op === 'is_not_empty') return relationFilterSql(op, propParam);
      if (!Array.isArray(val)) throw new BadRequestError(`${op} filter value must be an array of strings`);
      return relationFilterSql(op, propParam, `${sql.param(val)}::text[]`);
    }

    case 'checkbox': {
      if (typeof val !== 'boolean') throw new BadRequestError('checkbox filter value must be a boolean');
      const wantTrue = op === 'eq' ? val : !val;
      if (wantTrue) {
        return `EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND v.value = 'true'::jsonb)`;
      }
      return `NOT EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND v.value = 'true'::jsonb)`;
    }

    case 'date': {
      if (op === 'is_empty') {
        return `NOT EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'object' AND (v.value ->> 'start') IS NOT NULL)`;
      }
      if (op === 'is_not_empty') {
        return `EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'object' AND (v.value ->> 'start') IS NOT NULL)`;
      }
      if (typeof val !== 'string' || parseIsoDateToEpochMs(val) === null) {
        throw new BadRequestError('date filter value must be a valid ISO date or datetime');
      }
      const dParam = `${sql.param(val)}::timestamptz`;
      if (op === 'ne') {
        return `NOT EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'object' AND (v.value ->> 'start') IS NOT NULL AND (v.value ->> 'start')::timestamptz = ${dParam})`;
      }
      const cmp =
        op === 'eq'
          ? '='
          : op === 'before'
            ? '<'
            : op === 'after'
              ? '>'
              : op === 'on_or_before'
                ? '<='
                : '>=';
      return `EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'object' AND (v.value ->> 'start') IS NOT NULL AND (v.value ->> 'start')::timestamptz ${cmp} ${dParam})`;
    }

    case 'formula': {
      const rt = (prop.config as { resultType?: string } | undefined)?.resultType ?? 'number';
      if (op === 'is_empty') {
        return `NOT EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam})`;
      }
      if (op === 'is_not_empty') {
        return `EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam})`;
      }
      if (rt === 'number') {
        if (typeof val !== 'number' || !Number.isFinite(val)) {
          throw new BadRequestError('formula (number) filter value must be a finite number');
        }
        const vParam = sql.number(val);
        if (op === 'ne') {
          return `NOT EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'number' AND (v.value #>> '{}')::double precision = ${vParam})`;
        }
        const cmp = op === 'eq' ? '=' : op === 'gt' ? '>' : op === 'gte' ? '>=' : op === 'lt' ? '<' : '<=';
        return `EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'number' AND (v.value #>> '{}')::double precision ${cmp} ${vParam})`;
      }
      if (rt === 'string') {
        if (typeof val !== 'string') throw new BadRequestError('formula (string) filter value must be a string');
        if (op === 'ne') {
          return `NOT EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'string' AND (v.value #>> '{}') = ${sql.param(val)})`;
        }
        if (op === 'eq') {
          return `EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'string' AND (v.value #>> '{}') = ${sql.param(val)})`;
        }
        if (op === 'contains') {
          return `EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'string' AND (v.value #>> '{}') ILIKE ${sql.param(`%${escapeLike(val)}%`)} ESCAPE '\\')`;
        }
      }
      if (rt === 'boolean') {
        if (typeof val !== 'boolean') throw new BadRequestError('formula (boolean) filter value must be a boolean');
        const wantTrue = op === 'eq' ? val : !val;
        if (wantTrue) {
          return `EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND v.value = 'true'::jsonb)`;
        }
        return `NOT EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND v.value = 'true'::jsonb)`;
      }
      if (rt === 'date') {
        if (typeof val !== 'string' || parseIsoDateToEpochMs(val) === null) {
          throw new BadRequestError('formula (date) filter value must be a valid ISO date or datetime');
        }
        const dParam = `${sql.param(val)}::timestamptz`;
        if (op === 'ne') {
          return `NOT EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'string' AND (v.value #>> '{}')::timestamptz = ${dParam})`;
        }
        const cmp =
          op === 'eq'
            ? '='
            : op === 'before'
              ? '<'
              : op === 'after'
                ? '>'
                : op === 'on_or_before'
                  ? '<='
                  : '>=';
        return `EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'string' AND (v.value #>> '{}')::timestamptz ${cmp} ${dParam})`;
      }
    }

    default:
      break;
  }

  throw new BadRequestError(`unsupported filter operator "${op}" for property type "${prop.type}"`);
}

function compileGroupFilterNode(
  node: FilterNode,
  propertiesById: Map<string, PropMeta>,
  sql: SqlBuilder,
): string {
  if ('and' in node) {
    return `(${node.and.map((c) => compileGroupFilterNode(c, propertiesById, sql)).join(' AND ')})`;
  }
  if ('or' in node) {
    return `(${node.or.map((c) => compileGroupFilterNode(c, propertiesById, sql)).join(' OR ')})`;
  }
  return compileGroupFilterLeaf(node, propertiesById, sql);
}

/** The rows of a view as a WHERE clause over `sql.liveColumns.from`: its filter, and only `rowIds` when they are given. */
async function viewRowsWhere(
  tx: Prisma.TransactionClient,
  sql: SqlBuilder,
  databaseId: string,
  workspaceId: string,
  propertiesById: Map<string, PropMeta>,
  resolvedFilter: FilterNode | undefined,
  rowIds: readonly string[] | null,
  heavy: boolean,
): Promise<string> {
  sql.liveColumns = await loadLiveColumns(tx, databaseId, [...propertiesById.values()], { filter: resolvedFilter }, (v) => sql.param(v), heavy);
  const whereClauses: string[] = [
    `p.database_id = ${sql.param(databaseId)}`,
    `p.workspace_id = ${sql.param(workspaceId)}`,
    `p.is_archived = false`,
    `p.deleted_at IS NULL`,
  ];
  if (rowIds) whereClauses.push(`p.id = ANY(${sql.param(rowIds)}::text[])`);
  if (resolvedFilter) whereClauses.push(compileGroupFilterNode(resolvedFilter, propertiesById, sql));
  return whereClauses.join(' AND ');
}

/**
 * Compute per-group row counts directly in SQL (never fetches all rows into memory).
 * IS NOT DISTINCT FROM: see readLiveColumn (live-columns.ts).
 */
async function computeSqlGroupHeaders(
  tx: Prisma.TransactionClient,
  databaseId: string,
  workspaceId: string,
  groupBy: NonNullable<ViewConfig['groupBy']>,
  propertiesById: Map<string, PropMeta>,
  resolvedFilter: FilterNode | undefined,
  rowIds: readonly string[] | null,
  heavy: boolean,
): Promise<ViewGroupHeader[]> {
  const groupProp = propertiesById.get(groupBy.propertyId);
  if (!groupProp) return [];

  const sql = new SqlBuilder();
  const where = await viewRowsWhere(tx, sql, databaseId, workspaceId, propertiesById, resolvedFilter, rowIds, heavy);
  const propParam = sql.param(groupProp.id);
  let query: string;

  if (groupProp.type === 'select' || groupProp.type === 'status') {
    query = `
      SELECT
        (SELECT v.value #>> '{}'
         FROM database_row_values v
         WHERE v.page_id = p.id
           AND v.property_id IS NOT DISTINCT FROM ${propParam}
           AND jsonb_typeof(v.value) = 'string') AS group_key,
        COUNT(*)::int AS count
      FROM ${sql.liveColumns.from}
      WHERE ${where}
      GROUP BY 1
    `;
  } else if (groupProp.type === 'checkbox') {
    query = `
      SELECT
        CASE WHEN EXISTS (
          SELECT 1 FROM database_row_values v
          WHERE v.page_id = p.id
            AND v.property_id IS NOT DISTINCT FROM ${propParam}
            AND v.value = 'true'::jsonb
        ) THEN 'true' ELSE 'false' END AS group_key,
        COUNT(*)::int AS count
      FROM ${sql.liveColumns.from}
      WHERE ${where}
      GROUP BY 1
    `;
  } else if (groupProp.type === 'person') {
    query = `
      SELECT
        u.person_id AS group_key,
        COUNT(*)::int AS count
      FROM ${sql.liveColumns.from}
      LEFT JOIN LATERAL (
        SELECT jsonb_array_elements_text(v.value) AS person_id
        FROM database_row_values v
        WHERE v.page_id = p.id
          AND v.property_id IS NOT DISTINCT FROM ${propParam}
          AND jsonb_typeof(v.value) = 'array'
          AND jsonb_array_length(v.value) > 0
      ) u ON true
      WHERE ${where}
      GROUP BY 1
    `;
  } else {
    return [];
  }

  const rawCounts = await tx.$queryRawUnsafe<Array<{ group_key: string | null; count: number }>>(
    query,
    ...sql.params,
  );
  const countMap = new Map<string | null, number>();
  for (const r of rawCounts) {
    countMap.set(r.group_key, Number(r.count));
  }

  let headers: ViewGroupHeader[] = [];

  if (groupProp.type === 'status') {
    const cfg = (groupProp.config ?? {}) as Partial<StatusConfig>;
    for (const opt of cfg.options ?? []) {
      headers.push({
        key: opt.id,
        label: opt.name,
        color: opt.color,
        group: opt.group,
        count: countMap.get(opt.id) ?? 0,
      });
    }
    const emptyCount = countMap.get(null) ?? 0;
    if (emptyCount > 0 || !groupBy.hideEmpty) {
      headers.push({ key: null, label: 'No status', count: emptyCount });
    }
  } else if (groupProp.type === 'select') {
    const cfg = (groupProp.config ?? {}) as Partial<SelectConfig>;
    for (const opt of cfg.options ?? []) {
      headers.push({
        key: opt.id,
        label: opt.name,
        color: opt.color,
        count: countMap.get(opt.id) ?? 0,
      });
    }
    const emptyCount = countMap.get(null) ?? 0;
    if (emptyCount > 0 || !groupBy.hideEmpty) {
      headers.push({ key: null, label: 'Uncategorized', count: emptyCount });
    }
  } else if (groupProp.type === 'checkbox') {
    headers = [
      { key: 'true', label: 'Checked', count: countMap.get('true') ?? 0 },
      { key: 'false', label: 'Unchecked', count: countMap.get('false') ?? 0 },
    ];
  } else if (groupProp.type === 'person') {
    const userIds = [...countMap.keys()].filter((k): k is string => typeof k === 'string');
    const users =
      userIds.length > 0
        ? await tx.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } })
        : [];
    const nameById = new Map(users.map((u) => [u.id, u.name]));
    for (const uid of userIds) {
      headers.push({
        key: uid,
        label: nameById.get(uid) ?? 'Member',
        count: countMap.get(uid) ?? 0,
      });
    }
    const unassigned = countMap.get(null) ?? 0;
    if (unassigned > 0 || !groupBy.hideEmpty) {
      headers.push({ key: null, label: 'Unassigned', count: unassigned });
    }
  }

  if (groupBy.hideEmpty) {
    headers = headers.filter((h) => h.count > 0);
  }
  if (groupBy.sortGroups === 'asc') {
    headers.sort((a, b) => a.label.localeCompare(b.label));
  } else if (groupBy.sortGroups === 'desc') {
    headers.sort((a, b) => b.label.localeCompare(a.label));
  }

  return headers;
}

// ============================================================================
// Views CRUD & Query
// ============================================================================

export async function listViews(userId: string, databaseId: string) {
  return withIdentity(userId, async (tx) => {
    const db = await tx.database.findFirst({ where: { id: databaseId }, select: { id: true } });
    if (!db) throw new NotFoundError();
    const views = await tx.databaseView.findMany({
      where: { databaseId },
      orderBy: [{ position: 'asc' }, { id: 'asc' }],
    });
    return shownViews(tx, views);
  });
}

export async function createView(
  userId: string,
  databaseId: string,
  input: { name: string; type: ViewType; config?: ViewConfig },
  meta?: RequestMeta,
) {
  return withIdentity(userId, async (tx) => {
    const db = await tx.database.findFirst({
      where: { id: databaseId },
      include: { properties: { select: { id: true, type: true } } },
    });
    if (!db) throw new NotFoundError();
    await requirePageWriteAccess(tx, userId, db.pageId);
    await requireDatabaseUnlocked(tx, db.pageId);
    await ensurePagesLocked(tx, db.workspaceId, [db.pageId]); // a view write marks the database's page

    const propSummaries = db.properties.map((p) => ({ id: p.id, type: p.type as PropertyType }));
    const cfgCheck = validateViewConfig(input.type, input.config, propSummaries);
    if (!cfgCheck.ok) {
      throw new BadRequestError(cfgCheck.error);
    }
    const config = await filterToStore(tx, propSummaries, null, cfgCheck.config);

    const last = await tx.databaseView.findFirst({
      where: { databaseId },
      orderBy: { position: 'desc' },
      select: { position: true },
    });
    const position = positionAfter(last?.position);

    const view = await tx.databaseView.create({
      data: {
        databaseId,
        workspaceId: db.workspaceId,
        name: input.name,
        type: input.type,
        config: config as Prisma.InputJsonValue,
        position,
        createdBy: userId,
      },
    });

    await audit(
      {
        workspaceId: db.workspaceId,
        actorUserId: userId,
        action: AUDIT_ACTIONS.VIEW_CREATE,
        targetType: 'database_view',
        targetId: view.id,
        ip: meta?.ip,
        requestId: meta?.requestId,
        meta: {
          databaseId,
          type: input.type,
          propertyIds: collectViewReferencedPropertyIds(cfgCheck.config),
        },
      },
      tx,
      { strict: true },
    );

    return view; // its filter was sent by the caller, without the ids they cannot read
  });
}

export async function updateView(
  userId: string,
  viewId: string,
  /** `merge`: only these settings, put into the ones that are stored by now. */
  input: { name?: string; type?: ViewType; config?: ViewConfig; merge?: Omit<ViewConfig, 'v'>; expectedTitles?: string[] },
  meta?: RequestMeta,
) {
  return withIdentity(userId, async (tx) => {
    const view = await tx.databaseView.findFirst({ where: { id: viewId } });
    if (!view) throw new NotFoundError();

    const db = await tx.database.findFirst({
      where: { id: view.databaseId },
      include: { properties: { select: { id: true, type: true } } },
    });
    if (!db) throw new NotFoundError();
    await requirePageWriteAccess(tx, userId, db.pageId);
    await requireDatabaseUnlocked(tx, db.pageId);
    await ensurePagesLocked(tx, db.workspaceId, [db.pageId]); // a view write marks the database's page

    // Read again under the lock: somebody else may have saved the view since, with ids that this caller cannot read.
    const current = await tx.databaseView.findFirst({ where: { id: viewId } });
    if (!current) throw new NotFoundError();
    if (input.expectedTitles) checkStoredTitle(current.name, input.expectedTitles, input.name);
    const stored = current.config;

    const nextType = input.type ?? (current.type as ViewType);
    const propSummaries = db.properties.map((p) => ({ id: p.id, type: p.type as PropertyType }));
    const kept = { v: 1, ...(stored as Prisma.JsonObject | null) } as ViewConfig;
    const cfgCheck = input.merge
      ? validateViewConfig(
          nextType,
          { ...pruneDeadViewReferences(kept, new Set(propSummaries.map((p) => p.id))), ...input.merge },
          propSummaries,
          storedViewConfigSchema,
        )
      : input.config !== undefined
        ? validateViewConfig(nextType, input.config, propSummaries)
        : validateViewConfig(nextType, stored, propSummaries, storedViewConfigSchema);
    if (!cfgCheck.ok) {
      throw new BadRequestError(cfgCheck.error);
    }
    let config: ViewConfig | undefined;
    if (input.merge) {
      config = { ...kept, ...input.merge };
      if (input.merge.filter) config = await filterToStore(tx, propSummaries, stored, config);
    } else if (input.config !== undefined) {
      config = await filterToStore(tx, propSummaries, stored, cfgCheck.config);
    }

    const updated = await tx.databaseView.update({
      where: { id: viewId },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.type !== undefined ? { type: input.type } : {}),
        ...(config ? { config: config as Prisma.InputJsonValue } : {}),
      },
    });

    await audit(
      {
        workspaceId: db.workspaceId,
        actorUserId: userId,
        action: AUDIT_ACTIONS.VIEW_UPDATE,
        targetType: 'database_view',
        targetId: view.id,
        ip: meta?.ip,
        requestId: meta?.requestId,
        meta: {
          databaseId: db.id,
          type: nextType,
          propertyIds: collectViewReferencedPropertyIds(cfgCheck.config),
        },
      },
      tx,
      { strict: true },
    );

    return (await shownViews(tx, [updated]))[0];
  });
}

export async function deleteView(userId: string, viewId: string, meta?: RequestMeta) {
  return withIdentity(userId, async (tx) => {
    const view = await tx.databaseView.findFirst({ where: { id: viewId } });
    if (!view) throw new NotFoundError();

    const db = await tx.database.findFirst({ where: { id: view.databaseId } });
    if (!db) throw new NotFoundError();
    await requirePageWriteAccess(tx, userId, db.pageId);
    await requireDatabaseUnlocked(tx, db.pageId);
    await ensurePagesLocked(tx, db.workspaceId, [db.pageId]); // a view write marks the database's page

    const count = await tx.databaseView.count({ where: { databaseId: db.id } });
    if (count <= 1) {
      throw new BadRequestError('cannot delete the last view of a database');
    }

    await tx.databaseView.delete({ where: { id: viewId } });

    await audit(
      {
        workspaceId: db.workspaceId,
        actorUserId: userId,
        action: AUDIT_ACTIONS.VIEW_DELETE,
        targetType: 'database_view',
        targetId: viewId,
        ip: meta?.ip,
        requestId: meta?.requestId,
        meta: { databaseId: db.id, type: view.type },
      },
      tx,
      { strict: true },
    );

    return { ok: true };
  });
}

export async function reorderViews(
  userId: string,
  databaseId: string,
  input:
    | { viewId: string; beforeId?: string | null; afterId?: string | null }
    | { orderedIds: string[] },
) {
  return withIdentity(userId, async (tx) => {
    const db = await tx.database.findFirst({ where: { id: databaseId } });
    if (!db) throw new NotFoundError();
    await requirePageWriteAccess(tx, userId, db.pageId);
    await requireDatabaseUnlocked(tx, db.pageId);
    await ensurePagesLocked(tx, db.workspaceId, [db.pageId]); // a view write marks the database's page

    const inOrder = { where: { databaseId }, orderBy: [{ position: 'asc' as const }, { id: 'asc' as const }] };
    const all = await tx.databaseView.findMany(inOrder);
    const ordered = requestedOrder(
      'view',
      all.map((v) => v.id),
      'orderedIds' in input ? input : { ...input, movingId: input.viewId },
    );
    for (const { id, position } of renumbered(all, ordered)) await tx.databaseView.update({ where: { id }, data: { position } });
    return { views: await shownViews(tx, await tx.databaseView.findMany(inOrder)) };
  });
}

/**
 * A view as its rows are read: references to properties that are gone left out, its filter as it is for this reader today,
 * with what they have changed in it for themselves.
 */
async function openView(tx: Prisma.TransactionClient, userId: string, viewId: string, timeZone: string | undefined, unsaved: UnsavedView | undefined) {
  const db = await tx.database.findFirst({
    where: { views: { some: { id: viewId } } },
    include: { views: { where: { id: viewId } }, properties: { orderBy: [{ position: 'asc' }, { id: 'asc' }] } },
  });
  if (!db) throw new NotFoundError();
  const [view] = db.views;

  const parsedConfig = storedViewConfigSchema.safeParse(view.config ?? { v: 1 });
  if (!parsedConfig.success) {
    throw new BadRequestError('stored view config is invalid');
  }
  const saved = pruneDeadViewReferences(parsedConfig.data, new Set(db.properties.map((p) => p.id)));
  const config = await withUnsaved(tx, userId, db, saved, unsaved);

  const propMetaMap = new Map<string, PropMeta>(
    db.properties.map((p) => [
      p.id,
      { id: p.id, name: p.name, type: p.type as PropertyType, config: p.config },
    ]),
  );

  const resolvedFilter = resolveViewFilter(config.filter, filterContext(userId, timeZone), propMetaMap);
  return { view, db, config, propMetaMap, resolvedFilter };
}

const SORT_CHANGED = 'somebody else has changed the sort of this view: look at it again and drop the row once more';

/**
 * "Remove the sort", after a row was dropped in a sorted view. The order the view shows becomes the order of its rows, with
 * the row where it was dropped, and the view is not sorted any more: both or neither. The rows of the view trade places
 * among themselves; those its filter leaves out, or the caller cannot see, keep their place.
 *
 * With `unsaved`, the caller has another filter or sort than the saved one: the rows get the order that they see, and the
 * view stays as it is saved, for them to go on without a sort.
 */
export async function removeSort(userId: string, viewId: string, input: RemoveSortInput, meta?: RequestMeta) {
  const { db, ids } = await withRowQuery(userId, async (tx, heavy) => {
    const { db, config, resolvedFilter } = await openView(tx, userId, viewId, meta?.timeZone, input.unsaved);
    const order = { sort: config.sorts, filter: resolvedFilter };
    return { db, ids: await orderedRowIds(tx, db, db.properties.map(toPropertyRecord), order, heavy) };
  });

  return withIdentity(userId, async (tx) => {
    // The lock first: it takes the right to write from most people, who would then be told of rows they cannot change.
    await requireDatabaseUnlocked(tx, db.pageId);
    await requirePageWriteAccess(tx, userId, db.pageId);

    const spot = spotOf(input)!;
    if (input.pageId === spot.id || !ids.includes(input.pageId) || !ids.includes(spot.id)) {
      throw new ConflictError('this row is not in the view any more: look at it again');
    }
    const ordered = moveInList(ids, input.pageId, spot);
    const list = { workspaceId: db.workspaceId, databaseId: db.id };
    if (!(await arrangeRows(tx, list, ordered, db.pageId, { edited: false }))) throw new ForbiddenError();

    // Read under the lock. It is the sort the caller has seen and said yes to, not one that somebody else has set since.
    const view = await tx.databaseView.findFirst({ where: { id: viewId } });
    if (!view) throw new NotFoundError();
    const { sorts, ...config } = { ...(view.config as Prisma.JsonObject | null) };
    if (!isDeepStrictEqual(input.unsaved?.sorts ?? sorts, input.sorts)) throw new ConflictError(SORT_CHANGED);
    if (input.unsaved) return (await shownViews(tx, [view]))[0];
    const updated = await tx.databaseView.update({ where: { id: viewId }, data: { config } });

    await audit(
      {
        workspaceId: db.workspaceId,
        actorUserId: userId,
        action: AUDIT_ACTIONS.VIEW_UPDATE,
        targetType: 'database_view',
        targetId: viewId,
        ip: meta?.ip,
        requestId: meta?.requestId,
        meta: { databaseId: db.id, type: view.type, propertyIds: collectViewReferencedPropertyIds(config as unknown as ViewConfig) },
      },
      tx,
      { strict: true },
    );
    return (await shownViews(tx, [updated]))[0];
  }, BULK_WRITE);
}

export async function listViewRows(
  userId: string,
  viewId: string,
  /** `ids`: only these rows, as far as they meet the filter and the search. `unsaved`: see withUnsaved. */
  opts: {
    limit?: number;
    cursor?: string;
    search?: string;
    ids?: readonly string[];
    period?: RowPeriod;
    timeZone?: string;
    unsaved?: UnsavedView;
  } = {},
): Promise<ListViewRowsResult> {
  const deadline = requestDeadline();
  const prepared = await withRowQuery(userId, async (tx, heavy) => {
    const { view, db, config, propMetaMap, resolvedFilter } = await openView(tx, userId, viewId, opts.timeZone, opts.unsaved);

    // Searched once, for the rows and the counts of the groups.
    const found = opts.search === undefined ? null : await findRowsContaining(tx, db, db.properties.map(toPropertyRecord), opts.search, heavy);
    let rowIds = inBothLists(opts.ids ?? null, found);

    if (opts.period) {
      const viewType = view.type as ViewType;
      if (viewType !== 'calendar' && viewType !== 'timeline') throw new BadRequestError('only a calendar or a timeline has a period');
      const dates = viewDateProperties(viewType, config, db.properties);
      const inPeriod = dates ? await findRowsInPeriod(tx, db.id, dates, opts.period, viewType === 'timeline') : [];
      rowIds = inBothLists(inPeriod, rowIds);
      let total: number | null = null;
      if (opts.period === 'undated') {
        const sql = new SqlBuilder();
        const where = await viewRowsWhere(tx, sql, db.id, db.workspaceId, propMetaMap, resolvedFilter, rowIds, heavy);
        const [counted] = await tx.$queryRawUnsafe<Array<{ count: number }>>(`SELECT COUNT(*)::int AS count FROM ${sql.liveColumns.from} WHERE ${where}`, ...sql.params);
        total = counted.count;
      }
      return { view: (await shownViews(tx, [view]))[0], config, resolvedFilter, groups: null, rowIds, total };
    }

    // A board always has groups: without a usable choice of its own it falls back like the board in the browser.
    let groupBy = config.groupBy;
    if (!groupBy && view.type === 'board') {
      const fallback = boardGroupProperty(db.properties, undefined);
      if (fallback) groupBy = { propertyId: fallback.id };
    }
    let groups: ViewGroupHeader[] | null = null;
    if (groupBy) {
      groups = await computeSqlGroupHeaders(
        tx,
        db.id,
        db.workspaceId,
        groupBy,
        propMetaMap,
        resolvedFilter,
        rowIds,
        heavy,
      );
    }

    return { view: (await shownViews(tx, [view]))[0], config, resolvedFilter, groups, rowIds, total: null };
  }, deadline);

  // Execute the S11 rows query with the view's resolved filter and sorts.
  const rowsResult = await listRows(userId, prepared.view.databaseId, {
    limit: opts.limit,
    cursor: opts.cursor,
    sort: prepared.config.sorts,
    filter: prepared.resolvedFilter,
    deadline,
    rowIds: prepared.rowIds,
  });

  return {
    view: prepared.view,
    items: rowsResult.items,
    nextCursor: rowsResult.nextCursor,
    groups: prepared.groups,
    linkTitles: rowsResult.linkTitles,
    total: prepared.total,
  };
}
