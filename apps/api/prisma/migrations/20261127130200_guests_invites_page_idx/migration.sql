-- Guests, expand step 3 (review pass 1): the invites page_id index, built CONCURRENTLY so invite writes are not
-- blocked while it builds. CONCURRENTLY cannot run inside a transaction block, so this file holds this one statement
-- only. Rollback: DROP INDEX CONCURRENTLY IF EXISTS "invites_page_id_idx".
CREATE INDEX CONCURRENTLY IF NOT EXISTS "invites_page_id_idx" ON "invites"("page_id");
