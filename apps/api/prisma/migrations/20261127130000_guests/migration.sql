-- Expand-only migration: guests (the guests design, behind JOTBURY_GUESTS, default off).
-- A guest is a non-member with a grant on one page. Old code ignores everything added here.
-- Rollback: leave the flag off (nothing reads these); the table and columns can be dropped later.
-- Locking (review pass 1): the constraints added to the existing invites table are NOT VALID here (no table scan
-- under the ACCESS EXCLUSIVE lock); 20261127130100_guests_validate validates them in its own transaction (a
-- validation scan does not block invite writes), and 20261127130200_guests_invites_page_idx builds the page_id index
-- CONCURRENTLY. The new workspace_guests table is empty when created, so its index and keys cost nothing.

CREATE TABLE IF NOT EXISTS "workspace_guests" (
    "workspace_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "invited_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "workspace_guests_pkey" PRIMARY KEY ("workspace_id", "user_id")
);
CREATE INDEX IF NOT EXISTS "workspace_guests_user_id_idx" ON "workspace_guests"("user_id");
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'workspace_guests_workspace_id_fkey') THEN
    ALTER TABLE "workspace_guests" ADD CONSTRAINT "workspace_guests_workspace_id_fkey"
      FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'workspace_guests_user_id_fkey') THEN
    ALTER TABLE "workspace_guests" ADD CONSTRAINT "workspace_guests_user_id_fkey"
      FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- A guest invite is bound to one page and one role. Existing rows keep NULLs.
ALTER TABLE "invites" ADD COLUMN IF NOT EXISTS "page_id" TEXT;
ALTER TABLE "invites" ADD COLUMN IF NOT EXISTS "page_role" TEXT;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'invites_page_id_fkey') THEN
    ALTER TABLE "invites" ADD CONSTRAINT "invites_page_id_fkey"
      FOREIGN KEY ("page_id") REFERENCES "pages"("id") ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
  -- Widen the kind check to include 'guest' (expand: every existing value stays valid).
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'invites_kind_check') THEN
    ALTER TABLE "invites" DROP CONSTRAINT "invites_kind_check";
  END IF;
  ALTER TABLE "invites" ADD CONSTRAINT "invites_kind_check" CHECK ("kind" IN ('workspace', 'account', 'guest')) NOT VALID;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'invites_page_role_check') THEN
    ALTER TABLE "invites" ADD CONSTRAINT "invites_page_role_check"
      CHECK ("page_role" IS NULL OR "page_role" IN ('viewer', 'commenter', 'editor')) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'invites_guest_shape_check') THEN
    ALTER TABLE "invites" ADD CONSTRAINT "invites_guest_shape_check"
      CHECK ("kind" <> 'guest' OR ("page_id" IS NOT NULL AND "page_role" IS NOT NULL)) NOT VALID;
  END IF;
END $$;
