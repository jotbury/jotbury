-- Gap 9 (2026-12-18): in-app invite notifications with Accept and Decline. Expand-only:
--   invites.declined_at        new nullable column (default NULL); the current code never reads or writes it.
--   notifications.invite_id    new nullable column, unique (one live notification per invite), FK to invites with
--                              ON DELETE CASCADE (revoking an invite removes its notification).
--   notifications.page_id      now nullable: an invite notification has no page. Existing writers always set it,
--                              and the existing select/update policies (can_read_page_in_workspace) never match a
--                              NULL page, so the current code never reads an invite row. Invite rows are read,
--                              written and resolved only through SECURITY DEFINER functions in rls.sql (block 31).
--   notifications_kind_check   adds 'invite'; notifications_target_check keeps the two shapes apart. Both are added
--                              NOT VALID (no scan of notifications under the ACCESS EXCLUSIVE lock) and validated by
--                              20261218130100_invite_notifications_validate, its own transaction.
-- The ALTERs need a brief ACCESS EXCLUSIVE lock; give up after 5 seconds instead of queueing every query behind a
-- long transaction (on a timeout: prisma migrate resolve --rolled-back 20261218130000_invite_decline_and_notifications,
-- then deploy again).
-- Rollback: deploy the previous code and rls.sql first, then
--   DELETE FROM "invites" WHERE "declined_at" IS NOT NULL;   -- the old accept paths do not know about declines
--   DELETE FROM "notifications" WHERE "kind" = 'invite';
--   ALTER TABLE "notifications" DROP CONSTRAINT "notifications_target_check";
--   ALTER TABLE "notifications" DROP CONSTRAINT "notifications_invite_id_fkey";
--   DROP INDEX "notifications_invite_id_key";
--   ALTER TABLE "notifications" DROP COLUMN "invite_id";
--   ALTER TABLE "notifications" ALTER COLUMN "page_id" SET NOT NULL;
--   ALTER TABLE "notifications" DROP CONSTRAINT "notifications_kind_check";
--   ALTER TABLE "notifications" ADD CONSTRAINT "notifications_kind_check" CHECK ("kind" IN ('mention', 'reply', 'doc_mention'));
--   ALTER TABLE "invites" DROP COLUMN "declined_at";
SET LOCAL lock_timeout = '5s';

ALTER TABLE "invites" ADD COLUMN "declined_at" TIMESTAMP(3);

ALTER TABLE "notifications" ADD COLUMN "invite_id" TEXT;
ALTER TABLE "notifications" ALTER COLUMN "page_id" DROP NOT NULL;
ALTER TABLE "notifications" DROP CONSTRAINT IF EXISTS "notifications_kind_check";
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_kind_check"
  CHECK ("kind" IN ('mention', 'reply', 'doc_mention', 'invite')) NOT VALID;
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_target_check"
  CHECK (
    ("kind" = 'invite' AND "invite_id" IS NOT NULL AND "page_id" IS NULL)
    OR ("kind" <> 'invite' AND "invite_id" IS NULL AND "page_id" IS NOT NULL)
  ) NOT VALID;
CREATE UNIQUE INDEX "notifications_invite_id_key" ON "notifications"("invite_id");
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_invite_id_fkey"
  FOREIGN KEY ("invite_id") REFERENCES "invites"("id") ON DELETE CASCADE ON UPDATE CASCADE;
