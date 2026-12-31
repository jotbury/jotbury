-- Pen test 2026-11-30, L3: the session-liveness check (one per authenticated request) counts the live rows of a
-- session. Built CONCURRENTLY so token writes are not blocked while it builds. CONCURRENTLY cannot run inside a
-- transaction block, so this file holds this one statement only. Rollback:
-- DROP INDEX CONCURRENTLY IF EXISTS "refresh_tokens_session_live_idx".
CREATE INDEX CONCURRENTLY IF NOT EXISTS "refresh_tokens_session_live_idx" ON "refresh_tokens"("session_id") WHERE "revoked_at" IS NULL;
