// Which rows a calendar or a timeline shows for a period, and which have no date (audit 2026-12-22). The same rules as the
// two views in the browser: a calendar shows a row on the day it starts; a timeline shows a bar from its start to its end,
// where the end is the end property's (when the view has one and the row has a value in it), else the end of the start
// date itself, else the start, and never before the start. Days are compared as the dates that are written in the cells.

import type { Prisma } from '@prisma/client';
import { readableRowValuesSql } from './row-values.ts';

/** First and last day (YYYY-MM-DD), both included, or the rows without a start date. */
export type RowPeriod = { from: string; to: string } | 'undated';

const day = (expr: string) => `left(${expr}, 10)`;

export async function findRowsInPeriod(
  tx: Prisma.TransactionClient,
  databaseId: string,
  dates: { start: { id: string }; end: { id: string } | null },
  period: RowPeriod,
  /** A row counts from its start to its end (a timeline), not only on its first day (a calendar). */
  wholeSpan: boolean,
): Promise<string[]> {
  const params: unknown[] = [];
  const param = (value: unknown) => `$${params.push(value)}`;
  const cells = await readableRowValuesSql(tx);
  const db = param(databaseId);
  const start = `${cells(db, `ARRAY[${param(dates.start.id)}]`)} s`;

  let query: string;
  if (period === 'undated') {
    query = `SELECT p.id FROM pages p
      WHERE p.database_id = ${db} AND p.id NOT IN (SELECT s.page_id FROM ${start} WHERE s.value->>'start' IS NOT NULL)`;
  } else {
    const ends = [`s.value->>'end'`];
    let end = '';
    if (dates.end) {
      ends.unshift(`e.value->>'end'`, `e.value->>'start'`);
      end = `LEFT JOIN ${cells(db, `ARRAY[${param(dates.end.id)}]`)} e ON e.page_id = s.page_id`;
    }
    const firstDay = day(`s.value->>'start'`);
    const lastDay = wholeSpan ? `GREATEST(${firstDay}, ${day(`COALESCE(${ends.join(', ')})`)})` : firstDay;
    query = `SELECT s.page_id AS id FROM ${start} ${end}
      WHERE ${firstDay} <= ${param(period.to)} AND ${lastDay} >= ${param(period.from)}`;
  }
  return (await tx.$queryRawUnsafe<Array<{ id: string }>>(query, ...params)).map((r) => r.id);
}
