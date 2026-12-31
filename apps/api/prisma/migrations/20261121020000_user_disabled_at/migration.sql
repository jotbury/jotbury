-- Expand-only migration: add users.disabled_at for account disabling.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "disabled_at" TIMESTAMP(3);
