-- Guests, expand step 2 (review pass 1): validate the invites constraints 20261127130000_guests added NOT VALID.
-- Its own migration, so its own transaction: VALIDATE CONSTRAINT scans under SHARE UPDATE EXCLUSIVE, which does not
-- block invite reads or writes (the add, which took ACCESS EXCLUSIVE, committed without a scan). Re-running is a no-op.
-- Rollback: nothing to undo (validation only marks the constraints checked).
ALTER TABLE "invites" VALIDATE CONSTRAINT "invites_page_id_fkey";
ALTER TABLE "invites" VALIDATE CONSTRAINT "invites_kind_check";
ALTER TABLE "invites" VALIDATE CONSTRAINT "invites_page_role_check";
ALTER TABLE "invites" VALIDATE CONSTRAINT "invites_guest_shape_check";
