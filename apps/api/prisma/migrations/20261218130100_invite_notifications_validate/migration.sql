-- Gap 9, expand step 2 (review 2, 2026-12-18): validate the notifications CHECK constraints that
-- 20261218130000_invite_decline_and_notifications added NOT VALID. Its own migration, so its own transaction:
-- VALIDATE CONSTRAINT scans under SHARE UPDATE EXCLUSIVE, which does not block notification reads or writes (the add,
-- which took ACCESS EXCLUSIVE, committed without a scan). Re-running is a no-op.
-- Rollback: nothing to undo (validation only marks the constraints checked).
ALTER TABLE "notifications" VALIDATE CONSTRAINT "notifications_kind_check";
ALTER TABLE "notifications" VALIDATE CONSTRAINT "notifications_target_check";
