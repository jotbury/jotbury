-- Notification preferences (email chunk 3a): per-member opt-out switches.
-- Only explicit choices are stored; no row means ON. Expand-only.

CREATE TABLE "notification_preferences" (
    "user_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "notification_preferences_pkey" PRIMARY KEY ("user_id", "kind"),
    CONSTRAINT "notification_preferences_kind_check" CHECK ("kind" IN
      ('invite_accepted','welcome','role_changed','teamspace_added','comment_mention','comment_reply','share_notice'))
);
ALTER TABLE "notification_preferences" ADD CONSTRAINT "notification_preferences_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
