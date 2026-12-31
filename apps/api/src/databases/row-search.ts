// The search box of a database: which rows contain a text (audit 2026-12-22). It runs over every row of the database, in
// the caller's own transaction, and looks at what the browser's search over the loaded rows looked at:
//   the title; text, link, email, phone, number, auto-number and formula values; the names of the picked options; the
//   names of the people, also of who made and last edited a row; and the times of that. Not at relations, files, checkboxes or dates.
// Capitals do not matter. The text is always a query parameter and is compared as plain text, never as a pattern.
//
// A value the caller sees differently from what is stored (a rollup, or a formula that reads one) is worked out for the
// caller first, so nobody can find a row by a number that is made of rows they cannot read.

import type { Prisma } from '@prisma/client';
import { breather } from './live-columns.ts';
import { HeavyQueryError } from './row-query.ts';
import { hydratePageValues, liveFormulaState, loadRollupContext, shownTexts, type DbPropertyRecord, type LiveFormulaState } from './values.ts';
import { readableRowValuesSql } from './row-values.ts';

/** Rows whose rollups and formulas are worked out at a time. */
const COMPUTED_BATCH = 1000;

interface NamedOption {
  id: string;
  name: string;
}

/** The row ids that are in both lists; null, which stands for every row, leaves nothing out. */
export function inBothLists(a: readonly string[] | null, b: readonly string[] | null): readonly string[] | null {
  if (!a || !b) return a ?? b;
  const other = new Set(b);
  return a.filter((id) => other.has(id));
}

/** The ids of the rows of `db` that contain `search`, or null when there is nothing to search for (an empty text). */
export async function findRowsContaining(
  tx: Prisma.TransactionClient,
  db: { id: string; workspaceId: string },
  properties: readonly DbPropertyRecord[],
  search: string,
  /** Whether this may work out rollups and live formulas for every row (row-query.ts). */
  heavy: boolean,
): Promise<string[] | null> {
  const text = search.trim();
  if (text === '') return null;
  const live = liveFormulaState(properties);
  const computes = live !== null || properties.some((p) => p.type === 'rollup');
  if (computes && !heavy) throw new HeavyQueryError();
  const lower = text.toLowerCase();
  const isNamed = (name: string) => name.toLowerCase().includes(lower);
  let memberIds: string[] | undefined; // read once, when the first column of people comes by
  const membersFound = async () => (memberIds ??= await memberIdsNamed(tx, db.workspaceId, isNamed));

  const params: unknown[] = [];
  const param = (value: unknown) => `$${params.push(value)}`;
  const textParam = param(text);
  const contains = (expr: string) => `strpos(lower(${expr}), lower(${textParam})) > 0`;

  const liveIds = new Set(live?.plan.map((f) => f.prop.id));
  const rowHits = [contains('p.title')];
  const cellHits: string[] = [];
  const plainIds: string[] = [];
  const searchedIds: string[] = [];
  for (const prop of properties) {
    switch (prop.type) {
      case 'created_time':
      case 'last_edited_time':
        rowHits.push(contains(`to_char(p.${prop.type === 'created_time' ? 'created_at' : 'updated_at'}, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`));
        break;
      case 'created_by':
      case 'last_edited_by': {
        const ids = await membersFound();
        if (ids.length > 0) rowHits.push(`p.${prop.type === 'created_by' ? 'created_by' : 'updated_by'} = ANY(${param(ids)}::text[])`);
        break;
      }
      case 'select':
      case 'status':
      case 'multi_select':
      case 'person': {
        const ids = prop.type === 'person' ? await membersFound() : optionIdsNamed(prop, isNamed);
        if (ids.length === 0) break;
        searchedIds.push(prop.id);
        cellHits.push(`(v.property_id = ${param(prop.id)} AND v.value ?| ${param(ids)}::text[])`); // a cell holds one id or a list
        break;
      }
      case 'text':
      case 'url':
      case 'email':
      case 'phone':
      case 'number':
      case 'autonumber':
      case 'formula':
        if (!liveIds.has(prop.id)) plainIds.push(prop.id);
        break;
    }
  }
  if (plainIds.length > 0) {
    searchedIds.push(...plainIds);
    cellHits.push(
      `(v.property_id = ANY(${param(plainIds)}::text[]) AND jsonb_typeof(v.value) IN ('string', 'number') AND ${contains("v.value #>> '{}'")})`,
    );
  }

  const dbParam = param(db.id);
  const cells = await readableRowValuesSql(tx);
  if (cellHits.length > 0) {
    rowHits.push(`p.id IN (SELECT v.page_id FROM ${cells(dbParam, param(searchedIds))} v WHERE ${cellHits.join(' OR ')})`);
  }
  const found = await tx.$queryRawUnsafe<Array<{ id: string }>>(
    `SELECT p.id FROM pages p
     WHERE p.database_id = ${dbParam} AND p.workspace_id = ${param(db.workspaceId)} AND p.is_archived = false AND p.deleted_at IS NULL
       AND (${rowHits.join(' OR ')})`,
    ...params,
  );
  const ids = found.map((r) => r.id);
  if (computes) ids.push(...(await rowsComputedAs(tx, db, properties, live, lower, new Set(ids), cells)));
  return ids;
}

/** SQL: the title of row `p` contains `text`, as the picker of a relation shows it: a row without a title reads "Untitled". */
export function shownTitleContainsSql(text: string, param: (value: unknown) => string): string {
  return `strpos(lower(COALESCE(NULLIF(p.title, ''), 'Untitled')), lower(${param(text)})) > 0`;
}

function optionIdsNamed(prop: DbPropertyRecord, isNamed: (name: string) => boolean): string[] {
  const { options = [] } = prop.config as { options?: NamedOption[] };
  return options.filter((o) => isNamed(o.name)).map((o) => o.id);
}

async function memberIdsNamed(tx: Prisma.TransactionClient, workspaceId: string, isNamed: (name: string) => boolean): Promise<string[]> {
  const members = await tx.workspaceMember.findMany({ where: { workspaceId }, select: { userId: true, user: { select: { name: true } } } });
  return members.filter((m) => isNamed(m.user.name)).map((m) => m.userId);
}

/** Of the rows not found yet, those with a rollup or a live formula whose value, as this caller sees it, contains the text. */
async function rowsComputedAs(
  tx: Prisma.TransactionClient,
  db: { id: string; workspaceId: string },
  properties: readonly DbPropertyRecord[],
  live: LiveFormulaState | null,
  lower: string,
  found: ReadonlySet<string>,
  cells: (databaseId: string, propertyIds: string, pageIds?: string) => string,
): Promise<string[]> {
  // Without a live formula only the relations that feed the rollups are needed.
  const relationIds = new Set(properties.filter((p) => p.type === 'rollup').map((p) => (p.config as { relationPropertyId?: string }).relationPropertyId));
  const needed = live ? properties : properties.filter((p) => p.type === 'rollup' || relationIds.has(p.id));
  const liveIds = new Set(live?.plan.map((f) => f.prop.id));
  const computedIds = needed.filter((p) => p.type === 'rollup' || liveIds.has(p.id)).map((p) => p.id);
  const listIds = new Set(needed.filter((p) => p.type === 'rollup' && (p.config as { fn?: string }).fn === 'show_unique').map((p) => p.id));
  const neededIds = needed.map((p) => p.id);

  const pages = await tx.page.findMany({
    where: { databaseId: db.id, workspaceId: db.workspaceId, isArchived: false, deletedAt: null },
    select: {
      id: true, workspaceId: true, databaseId: true, title: true, icon: true, position: true,
      createdBy: true, createdAt: true, updatedBy: true, updatedAt: true,
    },
  });
  const rest = pages.filter((p) => !found.has(p.id));
  const hits: string[] = [];
  const breathe = breather();
  for (let at = 0; at < rest.length; at += COMPUTED_BATCH) {
    const batch = rest.slice(at, at + COMPUTED_BATCH);
    const stored = await tx.$queryRawUnsafe<Array<{ page_id: string; property_id: string; value: unknown }>>(
      `SELECT v.page_id, v.property_id, v.value FROM ${cells('$1', '$2', '$3')} v`,
      db.id,
      neededIds,
      batch.map((p) => p.id),
    );
    const valueByKey = new Map(stored.map((c) => [`${c.page_id}:${c.property_id}`, c.value]));
    const context = await loadRollupContext(tx, needed, batch, valueByKey);
    for (const page of batch) {
      const values = hydratePageValues(needed, page, valueByKey, context, live);
      const texts = computedIds.flatMap((id) => (listIds.has(id) ? shownTexts(values[id] as unknown[]) : isText(values[id]) ? String(values[id]) : []));
      if (texts.some((t) => t.toLowerCase().includes(lower))) hits.push(page.id);
      await breathe();
    }
  }
  return hits;
}

function isText(value: unknown): value is string | number {
  return typeof value === 'string' || typeof value === 'number';
}
