-- Stream S6: autonumber counter table + backfill for existing rows.
-- database_counters: per-database monotonic counter. Allocated with
-- INSERT ... ON CONFLICT DO UPDATE (atomic inside the row-insert transaction);
-- values are never reused.

CREATE TABLE IF NOT EXISTS "database_counters" (
    "database_id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "last_value" BIGINT NOT NULL DEFAULT 0,
    CONSTRAINT "database_counters_pkey" PRIMARY KEY ("database_id")
);

CREATE INDEX IF NOT EXISTS "database_counters_workspace_id_idx" ON "database_counters"("workspace_id");

-- Backfill autonumber values for rows that already exist when an autonumber
-- property is created. No database has an autonumber property at migration time
-- (the type is new in this stream), so this is a no-op today; it keeps the
-- migration self-contained and the create-property path only backfills rows
-- created after this point. Values are assigned in creation order
-- (created_at, id) and the counter is set to the max assigned value.
WITH numbered AS (
    SELECT
        p.id AS page_id,
        dp.id AS property_id,
        dp.workspace_id,
        row_number() OVER (PARTITION BY dp.database_id ORDER BY p.created_at, p.id) AS n
    FROM "database_properties" dp
    JOIN "pages" p ON p."database_id" = dp."database_id" AND p."is_archived" = false
    WHERE dp."type" = 'autonumber'
)
INSERT INTO "database_row_values" ("page_id", "property_id", "workspace_id", "value")
SELECT page_id, property_id, workspace_id, to_jsonb(n)
FROM numbered
ON CONFLICT ("page_id", "property_id") DO NOTHING;

INSERT INTO "database_counters" ("database_id", "workspace_id", "last_value")
SELECT dp."database_id", dp."workspace_id", max(rn.n)
FROM "database_properties" dp
JOIN (
    SELECT
        dp2."database_id",
        row_number() OVER (PARTITION BY dp2."database_id" ORDER BY p2."created_at", p2.id) AS n
    FROM "database_properties" dp2
    JOIN "pages" p2 ON p2."database_id" = dp2."database_id" AND p2."is_archived" = false
    WHERE dp2."type" = 'autonumber'
) rn ON rn."database_id" = dp."database_id"
WHERE dp."type" = 'autonumber'
GROUP BY dp."database_id", dp."workspace_id"
ON CONFLICT ("database_id") DO NOTHING;
