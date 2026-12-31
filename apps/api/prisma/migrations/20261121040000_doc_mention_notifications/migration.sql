-- Expand-only: in-app notifications can now be created by an @mention inside a document (no comment involved).
-- Relaxes the kind check to add 'doc_mention' and makes comment_id nullable (the foreign key to comments stays).
-- Rollback caveat: rows with kind 'doc_mention' or a NULL comment_id must be deleted before restoring the old constraints.
ALTER TABLE "notifications" DROP CONSTRAINT IF EXISTS "notifications_kind_check";
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_kind_check" CHECK ("kind" IN ('mention', 'reply', 'doc_mention'));
ALTER TABLE "notifications" ALTER COLUMN "comment_id" DROP NOT NULL;
