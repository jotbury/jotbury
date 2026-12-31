-- Ops safety nets: indexes for the retention and cleanup predicates (expand-only, safe to re-run).
CREATE INDEX IF NOT EXISTS "page_versions_created_at_idx" ON "page_versions"("created_at");
CREATE INDEX IF NOT EXISTS "password_reset_tokens_expires_at_idx" ON "password_reset_tokens"("expires_at");
CREATE INDEX IF NOT EXISTS "password_reset_tokens_used_at_idx" ON "password_reset_tokens"("used_at");
