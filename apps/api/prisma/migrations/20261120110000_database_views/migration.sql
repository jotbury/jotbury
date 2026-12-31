-- Database views (Stream S12).
-- Additive migration: creates database_views table linked to databases with ON DELETE CASCADE.
-- RLS policies and role grants are applied by prisma/rls.sql.

CREATE TABLE "database_views" (
    "id" TEXT NOT NULL,
    "database_id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "config" JSONB NOT NULL DEFAULT '{}',
    "position" TEXT NOT NULL DEFAULT 'V',
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "database_views_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "database_views_database_id_fkey" FOREIGN KEY ("database_id") REFERENCES "databases"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "database_views_database_id_position_idx" ON "database_views"("database_id", "position");
CREATE INDEX "database_views_workspace_id_idx" ON "database_views"("workspace_id");
