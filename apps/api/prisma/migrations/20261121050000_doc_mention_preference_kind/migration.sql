-- Expand-only: allow the 'doc_mention' kind in notification_preferences so a user can opt out of document-mention emails.
-- Rollback caveat: rows with kind 'doc_mention' must be deleted before restoring the old (narrower) constraint.
ALTER TABLE "notification_preferences" DROP CONSTRAINT IF EXISTS "notification_preferences_kind_check";
ALTER TABLE "notification_preferences" ADD CONSTRAINT "notification_preferences_kind_check" CHECK ("kind" IN
  ('invite_accepted', 'welcome', 'role_changed', 'teamspace_added', 'comment_mention', 'comment_reply', 'share_notice', 'doc_mention'));
