-- Page tools: favourites and server-side recently visited pages (Stream S18).
-- Additive migration: creates page_favorites and page_visits tables with cascade deletes.
-- RLS policies, role grants, and SECURITY DEFINER helpers are applied by prisma/rls.sql.

CREATE TABLE "page_favorites" (
    "user_id" TEXT NOT NULL,
    "page_id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "position" TEXT NOT NULL DEFAULT 'V',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "page_favorites_pkey" PRIMARY KEY ("user_id", "page_id"),
    CONSTRAINT "page_favorites_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "page_favorites_page_id_fkey" FOREIGN KEY ("page_id") REFERENCES "pages"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "page_favorites_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "page_favorites_user_ws_pos_idx" ON "page_favorites"("user_id", "workspace_id", "position");
CREATE INDEX "page_favorites_page_id_idx" ON "page_favorites"("page_id");

CREATE TABLE "page_visits" (
    "user_id" TEXT NOT NULL,
    "page_id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "last_visited_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "page_visits_pkey" PRIMARY KEY ("user_id", "page_id"),
    CONSTRAINT "page_visits_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "page_visits_page_id_fkey" FOREIGN KEY ("page_id") REFERENCES "pages"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "page_visits_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "page_visits_user_ws_last_idx" ON "page_visits"("user_id", "workspace_id", "last_visited_at" DESC);
CREATE INDEX "page_visits_user_last_idx" ON "page_visits"("user_id", "last_visited_at" DESC);
CREATE INDEX "page_visits_last_visited_at_idx" ON "page_visits"("last_visited_at");
