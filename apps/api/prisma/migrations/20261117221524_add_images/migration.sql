-- CreateTable
CREATE TABLE "images" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "page_id" TEXT NOT NULL,
    "mime" TEXT NOT NULL,
    "ext" TEXT NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "images_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "images_workspace_id_idx" ON "images"("workspace_id");

-- CreateIndex
CREATE INDEX "images_page_id_idx" ON "images"("page_id");

-- AddForeignKey
ALTER TABLE "images" ADD CONSTRAINT "images_page_id_fkey" FOREIGN KEY ("page_id") REFERENCES "pages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- RLS for images (mirrors the pages/blocks policies in prisma/rls.sql).
-- The helper function my_workspace_ids() is defined in rls.sql, which is applied
-- immediately after this migration in both dev and deploy (deploy.sh step 4).
-- If the helper already exists when this migration runs, the policy is created
-- right here; otherwise rls.sql creates it. Both paths are idempotent, so the
-- policy ends up in force no matter the ordering.
ALTER TABLE "images" ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'my_workspace_ids'
  ) THEN
    CREATE POLICY image_isolation ON "images"
      USING (workspace_id IN (SELECT public.my_workspace_ids()))
      WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
  END IF;
END
$$;
