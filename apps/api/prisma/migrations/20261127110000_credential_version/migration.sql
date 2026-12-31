-- Expand-only: a per-account credential version. A password change or reset increments it, and every access token
-- (JWT) carries the value it was issued at (`cv`); the auth middleware rejects a token whose value is not the current
-- one, so access tokens issued before the change stop working at once instead of living out their 15 minutes.
-- Existing rows get 0, and a token issued before this change has no `cv` and counts as 0, so nothing breaks at deploy.
-- Grants: users already has table-level SELECT/INSERT/UPDATE for notion_auth_user (rls.sql), which covers the column;
-- no new grant and no policy change. Rollback: revert the code and leave the column in place (nothing else reads it).
ALTER TABLE "users" ADD COLUMN "credential_version" INTEGER NOT NULL DEFAULT 0;
