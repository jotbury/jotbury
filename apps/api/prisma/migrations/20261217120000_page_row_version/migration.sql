-- Row version for the public API's opt-in expectedVersion check. Expand-only: one new column with a constant default
-- (metadata-only on Postgres 11+, no table rewrite). Nothing reads it until the matching code is deployed, and the code
-- that bumps it lives in prisma/rls.sql (stamp_touched_pages), which is re-applied by every bootstrap.
-- ADD COLUMN needs a brief ACCESS EXCLUSIVE lock on pages. If a long transaction holds the table, the statement would
-- queue and every query behind it would queue too, so it gives up after 5 seconds instead (SET LOCAL: this migration
-- only, Prisma runs the file as one implicit transaction, so nothing is half applied). On a timeout Prisma records the
-- migration as failed and later deploys stop with P3009 until it is cleared: run
--   prisma migrate resolve --rolled-back 20261217120000_page_row_version
-- and deploy again once the long transaction has finished.
-- Rollback: deploy the previous code and rls.sql first (neither refers to the column), then
--   ALTER TABLE "pages" DROP COLUMN "row_version";
SET LOCAL lock_timeout = '5s';
ALTER TABLE "pages" ADD COLUMN "row_version" INTEGER NOT NULL DEFAULT 0;
