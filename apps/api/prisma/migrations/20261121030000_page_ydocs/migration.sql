-- Expand-only migration: add page_ydocs table for real-time Yjs collaboration (Stream S8).
CREATE TABLE IF NOT EXISTS "page_ydocs" (
    "page_id" TEXT NOT NULL,
    "state" BYTEA NOT NULL,
    "state_vector" BYTEA,
    "doc_block_version" INTEGER NOT NULL,
    "byte_size" INTEGER NOT NULL,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "page_ydocs_pkey" PRIMARY KEY ("page_id")
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'page_ydocs_page_id_fkey'
  ) THEN
    ALTER TABLE "page_ydocs" ADD CONSTRAINT "page_ydocs_page_id_fkey"
      FOREIGN KEY ("page_id") REFERENCES "pages"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
