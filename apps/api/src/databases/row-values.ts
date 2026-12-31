import type { Prisma } from '@prisma/client';
import { logWarn } from '../log.ts';

/**
 * SQL (page_id, property_id, value) for the cells of one database that the caller may read, for a FROM clause. It goes
 * through `readable_row_values` (rls.sql, block 35), which decides once per row instead of once per cell. The app can start
 * a few minutes before rls.sql is applied: until then this reads the table itself under row security, with the same
 * result, only slower. The three arguments are SQL expressions (placeholders), never values.
 */
export async function readableRowValuesSql(tx: Prisma.TransactionClient): Promise<(databaseId: string, propertyIds: string, pageIds?: string) => string> {
  const [{ ready }] = await tx.$queryRaw<{ ready: boolean }[]>`
    SELECT to_regprocedure('public.readable_row_values(text, text[], text[])') IS NOT NULL AS ready`;
  if (ready) {
    return (databaseId, propertyIds, pageIds = 'NULL') =>
      `public.readable_row_values(${databaseId}, ${propertyIds}::text[], ${pageIds}::text[])`;
  }
  logWarn({ msg: 'readable_row_values is missing: apply prisma/rls.sql' });
  return (databaseId, propertyIds, pageIds) =>
    `(SELECT c.page_id, c.property_id, c.value FROM database_row_values c
       WHERE c.property_id = ANY(${propertyIds}::text[])
         AND c.page_id IN (SELECT o.id FROM pages o WHERE o.database_id = ${databaseId})
         ${pageIds === undefined ? '' : `AND c.page_id = ANY(${pageIds}::text[])`})`;
}
