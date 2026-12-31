-- Optional per-webhook database filter (row event precision). Expand-only: one new column with a constant default
-- (metadata-only on Postgres 11+, no table rewrite). Empty means no filter, so every existing webhook keeps receiving
-- everything; code that does not know the column keeps working. The filter is applied by enqueue_webhook_deliveries in
-- prisma/rls.sql, which is re-applied by every bootstrap.
-- ADD COLUMN needs a brief ACCESS EXCLUSIVE lock on webhooks; give up after 5 seconds instead of queueing behind a long
-- transaction (then: prisma migrate resolve --rolled-back 20261218120000_webhook_database_ids, and deploy again).
-- Rollback: deploy the previous code and rls.sql (neither refers to the column); the column may stay. To drop it later:
--   ALTER TABLE "webhooks" DROP COLUMN "database_ids";
SET LOCAL lock_timeout = '5s';
ALTER TABLE "webhooks" ADD COLUMN "database_ids" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
