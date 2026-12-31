-- Page grants (backlog 6): per-page role grants for EXISTING workspace members.
-- A grant lets a member reach a restricted (private/teamspace) page, or be
-- limited/raised on one page, but never exceeds their workspace role
-- (effective access = the lower of the grant role and the workspace role).
-- Expand-only: one new table, two additive columns on page_shares.

-- CreateTable
CREATE TABLE "page_permissions" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "page_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "created_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "page_permissions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "page_permissions_role_check" CHECK ("role" IN ('viewer', 'commenter', 'editor'))
);

-- CreateIndex
CREATE UNIQUE INDEX "page_permissions_page_id_user_id_key" ON "page_permissions"("page_id", "user_id");

CREATE INDEX "page_permissions_user_id_idx" ON "page_permissions"("user_id");

-- AddForeignKey
ALTER TABLE "page_permissions" ADD CONSTRAINT "page_permissions_workspace_id_fkey"
  FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "page_permissions" ADD CONSTRAINT "page_permissions_page_id_fkey"
  FOREIGN KEY ("page_id") REFERENCES "pages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "page_permissions" ADD CONSTRAINT "page_permissions_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Additive share-link settings: optional expiry and an opt-in indexing flag
-- (default false keeps existing links behaving exactly as before).
ALTER TABLE "page_shares" ADD COLUMN "expires_at" TIMESTAMP(3);

ALTER TABLE "page_shares" ADD COLUMN "allow_indexing" BOOLEAN NOT NULL DEFAULT false;
