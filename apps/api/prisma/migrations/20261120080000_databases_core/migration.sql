-- Databases core engine (Stream S11).
-- Additive migration: adds nullable database_id to pages, creates databases,
-- database_properties, database_row_values, and idempotency_keys.
-- RLS policies and role grants are applied by prisma/rls.sql.

-- 1) Add nullable database_id to pages (NULL for normal & hosting pages; set for row pages).
ALTER TABLE "pages" ADD COLUMN "database_id" TEXT;

-- 2) Databases table (each database is hosted on its own unique page).
CREATE TABLE "databases" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "page_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "icon" TEXT,
    "description" TEXT,
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "databases_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "databases_page_id_key" UNIQUE ("page_id"),
    CONSTRAINT "databases_page_id_fkey" FOREIGN KEY ("page_id") REFERENCES "pages"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "databases_workspace_id_idx" ON "databases"("workspace_id");

-- Link row pages back to their owning database (cascades when the database is deleted).
ALTER TABLE "pages"
  ADD CONSTRAINT "pages_database_id_fkey"
  FOREIGN KEY ("database_id") REFERENCES "databases"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE INDEX "pages_database_id_position_idx" ON "pages"("database_id", "position");

-- 3) Database properties (typed columns; unique name per database; at most one title property).
CREATE TABLE "database_properties" (
    "id" TEXT NOT NULL,
    "database_id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "config" JSONB NOT NULL DEFAULT '{}',
    "position" TEXT NOT NULL DEFAULT 'V',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "database_properties_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "database_properties_database_id_name_key" UNIQUE ("database_id", "name"),
    CONSTRAINT "database_properties_database_id_fkey" FOREIGN KEY ("database_id") REFERENCES "databases"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "database_properties_database_id_position_idx" ON "database_properties"("database_id", "position");
CREATE INDEX "database_properties_workspace_id_idx" ON "database_properties"("workspace_id");
CREATE UNIQUE INDEX "database_properties_one_title_per_db_idx"
  ON "database_properties"("database_id")
  WHERE "type" = 'title';

-- 4) Database row values (cell values; title is stored on pages.title, rollups are computed on read).
CREATE TABLE "database_row_values" (
    "page_id" TEXT NOT NULL,
    "property_id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "database_row_values_pkey" PRIMARY KEY ("page_id", "property_id"),
    CONSTRAINT "database_row_values_page_id_fkey" FOREIGN KEY ("page_id") REFERENCES "pages"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "database_row_values_property_id_fkey" FOREIGN KEY ("property_id") REFERENCES "database_properties"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "database_row_values_property_id_idx" ON "database_row_values"("property_id");
CREATE INDEX "database_row_values_workspace_id_idx" ON "database_row_values"("workspace_id");
CREATE INDEX "database_row_values_value_gin_idx"
  ON "database_row_values" USING GIN ("value" jsonb_path_ops);

-- 5) Idempotency keys (per-user, per-route 10-minute replay cache).
CREATE TABLE "idempotency_keys" (
    "key" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "route" TEXT NOT NULL,
    "response" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "idempotency_keys_pkey" PRIMARY KEY ("key", "user_id", "route")
);

CREATE INDEX "idempotency_keys_created_at_idx" ON "idempotency_keys"("created_at");
