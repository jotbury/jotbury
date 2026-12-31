// Filters, sorts and footers over live formulas (those that read a relation or a rollup, see planLiveFormulas in
// values.ts). What such a formula shows depends on which linked rows the reader can read, so the value stored by
// whoever saved the row last is not used: it may be made of rows this reader cannot see, or be out of date. Before a
// query filters or sorts by one, the reader's own value is worked out for every row of the database, with the code that
// fills the cells, and the query reads those values. So a filter finds exactly the rows whose cell matches it, a page
// cursor holds only what the reader sees, and a row with a hidden link looks like any other.

import { setImmediate } from 'node:timers/promises';
import type { Prisma } from '@prisma/client';
import { parseFormula, type FilterNode, type RollupConfig, type SortItem } from '@jotbury/shared';
import { HeavyQueryError } from './row-query.ts';
import { BadRequestError } from './service.ts';
import {
  cellsOf,
  hydratePageValues,
  liveFormulaState,
  loadRollupContext,
  planLiveFormulas,
  type PropMetaLike,
  type RowPageRecord,
} from './values.ts';

/**
 * Every row is worked out, so above this many a filter or sort by a live formula is refused. It takes about 0.2 s per
 * 1,000 rows on a busy machine.
 */
export const MAX_LIVE_FORMULA_ROWS = 50_000;
/** All values together, as JSON: one value may have 100,000 characters, and 50,000 of those would fill the memory. */
export const MAX_LIVE_FORMULA_TEXT = 16_000_000;
/** Rows read at a time. */
const BATCH = 1000;

/** To be awaited in a long loop: after 25 ms of work without a break it lets the server's other requests have a turn. */
export function breather(): () => Promise<void> {
  let since = performance.now();
  return async () => {
    if (performance.now() - since < 25) return;
    await setImmediate();
    since = performance.now();
  };
}

/** The properties needed to work out `ids`: themselves and all they read, through other formulas and rollups. */
function withAllTheyRead(properties: readonly PropMetaLike[], ids: Iterable<string>): PropMetaLike[] {
  const byId = new Map(properties.map((p) => [p.id, p]));
  const idByName = new Map(properties.map((p) => [p.name, p.id]));
  const needed = new Set(ids);
  // A Set hands out the ids that are added while it is being walked, too.
  for (const id of needed) {
    const { type, config } = byId.get(id)!;
    const reads: Array<string | undefined> = [];
    if (type === 'rollup') reads.push((config as Partial<RollupConfig>).relationPropertyId);
    if (type === 'formula') {
      const parsed = parseFormula(String((config as { expression?: string }).expression));
      if (parsed.ok) reads.push(...parsed.deps.map((name) => idByName.get(name)));
    }
    for (const other of reads) if (other && byId.has(other)) needed.add(other);
  }
  return properties.filter((p) => needed.has(p.id));
}

/** What the reader sees in the live formulas `ids`: row id, formula id, value. Every row is there; empty cells are not. */
export async function readerFormulaValues(
  tx: Prisma.TransactionClient,
  properties: readonly PropMetaLike[],
  pages: readonly RowPageRecord[],
  ids: readonly string[],
): Promise<Record<string, Record<string, unknown>>> {
  const cells: Record<string, Record<string, unknown>> = Object.fromEntries(pages.map((p) => [p.id, {}]));
  if (ids.length === 0) return cells;
  const needed = withAllTheyRead(properties, ids);
  const live = liveFormulaState(needed)!;
  const worked = new Set(live.plan.map((f) => f.prop.id));
  const storedIds = needed.map((p) => p.id).filter((id) => !worked.has(id));
  const stored = await cellsOf(tx, pages.map((p) => p.id), storedIds);
  const valueByKey = new Map<string, unknown>(stored.map((c) => [`${c.pageId}:${c.propertyId}`, c.value]));
  const context = await loadRollupContext(tx, needed, pages, valueByKey);
  const breathe = breather();
  for (const page of pages) {
    const values = hydratePageValues(needed, page, valueByKey, context, live);
    for (const id of ids) if (values[id] !== null) cells[page.id][id] = values[id];
    await breathe();
  }
  return cells;
}

const filteredIds = (node: FilterNode): string[] =>
  'and' in node ? node.and.flatMap(filteredIds) : 'or' in node ? node.or.flatMap(filteredIds) : [node.propertyId];

/** The live formulas a query reads, and what it selects the rows `p` from. */
export interface LiveColumns {
  ids: ReadonlySet<string>;
  from: string;
}
export const NO_LIVE_COLUMNS: LiveColumns = { ids: new Set(), from: 'pages p' };

/** Work out the live formulas that `filter` and `sorts` read, for every row of the database. Only in a heavy query. */
export async function loadLiveColumns(
  tx: Prisma.TransactionClient,
  databaseId: string,
  properties: readonly PropMetaLike[],
  read: { filter?: FilterNode; sorts?: readonly SortItem[] },
  param: (value: unknown) => string,
  heavy: boolean,
): Promise<LiveColumns> {
  const wanted = new Set([...(read.filter ? filteredIds(read.filter) : []), ...(read.sorts ?? []).map((s) => s.propertyId)]);
  const formulas = planLiveFormulas(properties).map((f) => f.prop).filter((p) => wanted.has(p.id));
  if (formulas.length === 0) return NO_LIVE_COLUMNS;
  if (!heavy) throw new HeavyQueryError();
  const refuse = (why: string) =>
    new BadRequestError(`cannot filter or sort by "${formulas[0].name}": it is a formula that reads a relation or a rollup, and ${why}`);
  const ids = formulas.map((p) => p.id);
  const rows = await tx.page.findMany({
    where: { databaseId, isArchived: false, deletedAt: null },
    select: { id: true },
    take: MAX_LIVE_FORMULA_ROWS + 1,
  });
  if (rows.length > MAX_LIVE_FORMULA_ROWS) throw refuse(`this database has more than ${MAX_LIVE_FORMULA_ROWS} rows`);
  // Postgres refuses half an emoji in JSON, and substring() can cut one in two.
  const whole = (_: string, v: unknown) => (typeof v === 'string' ? v.replace(/\p{Surrogate}/gu, '\ufffd') : v);
  const breathe = breather();
  const parts: string[] = [];
  let length = 0;
  for (let at = 0; at < rows.length; at += BATCH) {
    const pages = await tx.page.findMany({
      where: { id: { in: rows.slice(at, at + BATCH).map((r) => r.id) } },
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
    for (const [id, cells] of Object.entries(await readerFormulaValues(tx, properties, pages, ids))) {
      const row = `"${id}":${JSON.stringify(cells, whole)}`;
      parts.push(row);
      length += row.length;
      if (length > MAX_LIVE_FORMULA_TEXT) throw refuse('its values in this database are too long, taken together');
      await breathe();
    }
  }
  const json = `{${parts.join(',')}}`;
  // The JSON is unpacked once and each of its rows looked up by id. OFFSET 0 keeps the planner to that order: any other
  // one goes through the whole list again for every row.
  const from = `jsonb_each(${param(json)}::jsonb) AS live(page_id, cells) CROSS JOIN LATERAL (SELECT * FROM pages WHERE id = live.page_id OFFSET 0) p`;
  return { ids: new Set(ids), from };
}

/**
 * Compiled filter or sort SQL on a cell (`... FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = $n ...`)
 * as it is run. For a live formula it reads what the reader sees instead of what is stored.
 *
 * Any other cell is looked up by its row. IS NOT DISTINCT FROM is "=" for a column that is never null, written so that the
 * index on property_id cannot be picked (as in readable_row_values, rls.sql). Postgres picked it when it expected about one
 * cell in a column, as it does for a table that is newer than its statistics. It then read the whole column, and asked for
 * the rights to every cell, once for each row: 300 rows took 5 s. The counts of the groups (views.ts) do the same.
 */
export function readLiveColumn(compiled: string, propertyId: string, columns: LiveColumns): string {
  return compiled.replace(
    /database_row_values v WHERE v\.page_id = p\.id AND v\.property_id = (\$\d+)/g,
    columns.ids.has(propertyId)
      ? '(SELECT live.cells -> $1::text AS value) v WHERE v.value IS NOT NULL'
      : 'database_row_values v WHERE v.page_id = p.id AND v.property_id IS NOT DISTINCT FROM $1',
  );
}
