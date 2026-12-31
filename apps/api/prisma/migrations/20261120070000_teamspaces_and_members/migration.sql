-- Additive migration: teamspaces, teamspace_members, page visibility/teamspace_id, invites.name.
-- Expand-only: no existing columns/tables/data are dropped or rewritten.
-- Existing pages default to visibility = 'workspace' and teamspace_id = NULL, preserving current access.

ALTER TABLE "invites" ADD COLUMN IF NOT EXISTS "name" TEXT;

CREATE TABLE IF NOT EXISTS "teamspaces" (
  "id" TEXT NOT NULL,
  "workspace_id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "icon" TEXT,
  "default_role" TEXT NOT NULL DEFAULT 'editor',
  "is_default" BOOLEAN NOT NULL DEFAULT false,
  "created_by" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "teamspaces_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "teamspaces_default_role_check" CHECK ("default_role" IN ('owner', 'editor', 'commenter', 'viewer')),
  CONSTRAINT "teamspaces_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS "teamspace_members" (
  "teamspace_id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "role" TEXT NOT NULL DEFAULT 'editor',
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "teamspace_members_pkey" PRIMARY KEY ("teamspace_id", "user_id"),
  CONSTRAINT "teamspace_members_role_check" CHECK ("role" IN ('owner', 'editor', 'commenter', 'viewer')),
  CONSTRAINT "teamspace_members_teamspace_id_fkey" FOREIGN KEY ("teamspace_id") REFERENCES "teamspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "teamspace_members_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

ALTER TABLE "pages" ADD COLUMN IF NOT EXISTS "teamspace_id" TEXT;
ALTER TABLE "pages" ADD COLUMN IF NOT EXISTS "visibility" TEXT NOT NULL DEFAULT 'workspace';

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'pages_teamspace_id_fkey'
  ) THEN
    ALTER TABLE "pages"
      ADD CONSTRAINT "pages_teamspace_id_fkey"
      FOREIGN KEY ("teamspace_id") REFERENCES "teamspaces"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'pages_visibility_check'
  ) THEN
    ALTER TABLE "pages"
      ADD CONSTRAINT "pages_visibility_check"
      CHECK ("visibility" IN ('workspace', 'teamspace', 'private'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "teamspaces_workspace_id_idx" ON "teamspaces"("workspace_id");
CREATE INDEX IF NOT EXISTS "teamspace_members_user_id_idx" ON "teamspace_members"("user_id");
CREATE INDEX IF NOT EXISTS "pages_workspace_id_teamspace_id_idx" ON "pages"("workspace_id", "teamspace_id");
CREATE INDEX IF NOT EXISTS "pages_workspace_id_visibility_created_by_idx" ON "pages"("workspace_id", "visibility", "created_by");
