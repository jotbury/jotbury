-- Audit run-6 (2026-12-18), jotbury.webhooks.creator-teamspace-join-after-foreign-url: who last chose a webhook's url.
-- Expand-only: one nullable column, no default, no backfill (metadata-only, no table rewrite). NULL means "the creator"
-- (every webhook from before this column), so existing webhooks behave as before. The app sets it when a url is set
-- or a webhook is re-enabled; the trigger in prisma/rls.sql (re-applied by every bootstrap) reads it when a user is
-- added to a teamspace. Plain text, no foreign key: a deleted setter's receiver is still foreign to the creator.
-- ADD COLUMN needs a brief ACCESS EXCLUSIVE lock on webhooks; give up after 5 seconds instead of queueing behind a long
-- transaction (then: prisma migrate resolve --rolled-back 20261219010000_webhook_url_set_by, and deploy again).
-- Rollback: deploy the previous code and rls.sql, then DROP TRIGGER trg_webhooks_disable_on_creator_teamspace_join ON
-- teamspace_members and DROP FUNCTION public.disable_foreign_url_webhooks_on_teamspace_join(); the column may stay.
-- To drop it later: ALTER TABLE "webhooks" DROP COLUMN "url_set_by";
SET LOCAL lock_timeout = '5s';
ALTER TABLE "webhooks" ADD COLUMN "url_set_by" TEXT;
