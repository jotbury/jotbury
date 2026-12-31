-- Expand-only migration (Stream S4): files table and link_previews cache table.

CREATE TABLE IF NOT EXISTS "files" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "page_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "original_name" TEXT NOT NULL,
    "mime" TEXT NOT NULL,
    "ext" TEXT NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "files_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "files_workspace_id_idx" ON "files"("workspace_id");
CREATE INDEX IF NOT EXISTS "files_page_id_idx" ON "files"("page_id");

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'files_page_id_fkey') THEN
        ALTER TABLE "files" ADD CONSTRAINT "files_page_id_fkey"
            FOREIGN KEY ("page_id") REFERENCES "pages"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END
$$;

CREATE TABLE IF NOT EXISTS "link_previews" (
    "url_hash" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "image" TEXT NOT NULL,
    "site_name" TEXT NOT NULL,
    "favicon" TEXT NOT NULL,
    "fetched_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "link_previews_pkey" PRIMARY KEY ("url_hash")
);

CREATE INDEX IF NOT EXISTS "link_previews_expires_at_idx" ON "link_previews"("expires_at");
