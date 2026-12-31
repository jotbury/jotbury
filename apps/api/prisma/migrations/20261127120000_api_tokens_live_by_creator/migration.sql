-- Live API/connection tokens by creator, for revoke_user_api_tokens (password change/reset, pen-test run-5).
-- Expand-only, safe to re-run. Partial index: Prisma 5 cannot express WHERE in schema.prisma, so it lives here only
-- (same as webhook_deliveries_due_idx). Rollback: DROP INDEX IF EXISTS "api_tokens_created_by_live_idx";
CREATE INDEX IF NOT EXISTS "api_tokens_created_by_live_idx" ON "api_tokens"("created_by") WHERE "revoked_at" IS NULL;
