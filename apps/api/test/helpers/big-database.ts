// Fills a test database with many rows in one go. Creating 900 rows through the API takes far longer than the test that
// needs them, so the rows and their cells are written directly; the database and its columns come from the API.
import { randomUUID } from 'node:crypto';
import type pg from 'pg';

export interface BulkRow {
  title: string;
  /** Cell values by property id. */
  values?: Record<string, unknown>;
}

/** Add `rows` to a database in this order (after any row it has) and return their ids. */
export async function addRowsInBulk(
  su: pg.Client,
  db: { id: string; workspaceId: string; createdBy: string },
  rows: readonly BulkRow[],
): Promise<string[]> {
  const ids = rows.map(() => randomUUID());
  const start = 1_000_000 + Number((await su.query('SELECT count(*)::int AS n FROM pages WHERE database_id = $1', [db.id])).rows[0].n);
  await su.query(
    `INSERT INTO pages (id, workspace_id, database_id, title, position, visibility, created_by, updated_by, created_at, updated_at)
     SELECT r.id, $2, $3, r.title, r.position, 'workspace', $4, $4, now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC'
     FROM jsonb_to_recordset($1::jsonb) AS r(id text, title text, position text)`,
    [JSON.stringify(rows.map((r, i) => ({ id: ids[i], title: r.title, position: `${start + i}` }))), db.workspaceId, db.id, db.createdBy],
  );
  const cells = rows.flatMap((r, i) => Object.entries(r.values ?? {}).map(([prop, value]) => ({ page: ids[i], prop, value })));
  await su.query(
    `INSERT INTO database_row_values (page_id, property_id, workspace_id, value)
     SELECT c.page, c.prop, $2, c.value FROM jsonb_to_recordset($1::jsonb) AS c(page text, prop text, value jsonb)`,
    [JSON.stringify(cells), db.workspaceId],
  );
  return ids;
}
