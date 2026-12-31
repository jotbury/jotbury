-- Stream S6-fix:
-- 1) CSV import idempotency keys per (workspace_id, key) for 24h replay.
-- 2) Foreign key on database_counters(database_id) -> databases(id) ON DELETE CASCADE.

CREATE TABLE IF NOT EXISTS "import_idempotency_keys" (
    "workspace_id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "request_hash" TEXT NOT NULL,
    "result" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT (now() AT TIME ZONE 'UTC'),
    CONSTRAINT "import_idempotency_keys_pkey" PRIMARY KEY ("workspace_id", "key"),
    CONSTRAINT "import_idempotency_keys_workspace_id_fkey"
        FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "import_idempotency_keys_created_at_idx" ON "import_idempotency_keys"("created_at");

-- Remove any orphan counters before adding the cascading FK.
DELETE FROM "database_counters" dc
WHERE NOT EXISTS (SELECT 1 FROM "databases" d WHERE d."id" = dc."database_id");

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'database_counters_database_id_fkey'
    ) THEN
        ALTER TABLE "database_counters"
            ADD CONSTRAINT "database_counters_database_id_fkey"
            FOREIGN KEY ("database_id") REFERENCES "databases"("id")
            ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
        ALTER TABLE "database_counters"
            VALIDATE CONSTRAINT "database_counters_database_id_fkey";
    END IF;
END $$;
