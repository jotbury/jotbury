-- Add the forced-reset flag to users. Expand (additive): a NOT NULL column with a server default,
-- so existing rows become false and the deploy is backward compatible (the old code ignores the column).
ALTER TABLE "users" ADD COLUMN "must_change_password" BOOLEAN NOT NULL DEFAULT false;
