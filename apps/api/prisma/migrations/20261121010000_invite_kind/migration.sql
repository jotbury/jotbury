-- Expand-only migration: add invites.kind ('workspace' | 'account').
ALTER TABLE "invites" ADD COLUMN IF NOT EXISTS "kind" TEXT NOT NULL DEFAULT 'workspace';
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'invites_kind_check') THEN
    ALTER TABLE "invites" ADD CONSTRAINT "invites_kind_check" CHECK ("kind" IN ('workspace', 'account'));
  END IF;
END $$;
