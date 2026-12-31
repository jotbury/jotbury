-- Expand-only: durable per-account sign-in failure counter and lock (account lockout after repeated failed sign-ins).
-- One row per EXISTING account at most (user_id is the primary key and a foreign key), so unknown emails can never
-- add rows and the table is bounded by the number of accounts. Rows go with the account (ON DELETE CASCADE).
-- Rollback: DROP TABLE "signin_lockouts" (and revert the code first; nothing else references it). Dropping it only
-- forgets in-flight failure counts and active locks.
CREATE TABLE "signin_lockouts" (
    "user_id" TEXT NOT NULL,
    "failures" INTEGER NOT NULL DEFAULT 0,
    "window_started_at" TIMESTAMP(3) NOT NULL,
    "locked_until" TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "signin_lockouts_pkey" PRIMARY KEY ("user_id")
);
ALTER TABLE "signin_lockouts" ADD CONSTRAINT "signin_lockouts_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Locked down in this same migration (production applies rls.sql only afterwards): RLS on with no policy denies every
-- row, and no PUBLIC or app/worker-role privilege is inherited. rls.sql then grants and opens it to the auth role only.
ALTER TABLE "signin_lockouts" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON "signin_lockouts" FROM PUBLIC;
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['notion_test_user', 'notion_worker_user'] LOOP
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON "signin_lockouts" FROM %I', r);
    END IF;
  END LOOP;
END
$$;
