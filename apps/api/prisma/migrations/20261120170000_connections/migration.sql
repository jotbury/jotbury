-- Connections, page suggestions, and inbound signed hook replay protection (Stream S16).
-- Additive migration: creates connections, page_suggestions, and connection_hook_deliveries.
-- RLS policies, role grants, and SECURITY DEFINER helpers are applied by prisma/rls.sql.

CREATE TABLE "connections" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "level" TEXT NOT NULL,
    "scope" TEXT NOT NULL DEFAULT 'workspace',
    "page_ids" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "reads_untrusted_content" BOOLEAN NOT NULL DEFAULT false,
    "created_by" TEXT NOT NULL,
    "token_id" TEXT NOT NULL,
    "signing_secret_encrypted" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "last_used_at" TIMESTAMPTZ(6),
    "revoked_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "connections_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "connections_token_id_key" UNIQUE ("token_id"),
    CONSTRAINT "connections_kind_check" CHECK ("kind" IN ('n8n', 'custom', 'ai_agent')),
    CONSTRAINT "connections_level_check" CHECK ("level" IN ('read', 'comment', 'suggest', 'edit')),
    CONSTRAINT "connections_scope_check" CHECK ("scope" IN ('workspace', 'pages')),
    CONSTRAINT "connections_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "connections_token_id_fkey" FOREIGN KEY ("token_id") REFERENCES "api_tokens"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "connections_workspace_id_idx" ON "connections"("workspace_id");
CREATE INDEX "connections_workspace_id_enabled_idx" ON "connections"("workspace_id", "enabled");

CREATE TABLE "page_suggestions" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "page_id" TEXT NOT NULL,
    "connection_id" TEXT NOT NULL,
    "proposed_content" JSONB NOT NULL,
    "summary" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "reviewed_by" TEXT,
    "reviewed_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "page_suggestions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "page_suggestions_status_check" CHECK ("status" IN ('pending', 'accepted', 'rejected')),
    CONSTRAINT "page_suggestions_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "page_suggestions_page_id_fkey" FOREIGN KEY ("page_id") REFERENCES "pages"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "page_suggestions_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "connections"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "page_suggestions_page_id_status_created_at_idx" ON "page_suggestions"("page_id", "status", "created_at" DESC);
CREATE INDEX "page_suggestions_workspace_id_created_at_idx" ON "page_suggestions"("workspace_id", "created_at" DESC);
CREATE INDEX "page_suggestions_connection_id_created_at_idx" ON "page_suggestions"("connection_id", "created_at" DESC);

CREATE TABLE "connection_hook_deliveries" (
    "connection_id" TEXT NOT NULL,
    "delivery_id" TEXT NOT NULL,
    "received_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "connection_hook_deliveries_pkey" PRIMARY KEY ("connection_id", "delivery_id"),
    CONSTRAINT "connection_hook_deliveries_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "connections"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "connection_hook_deliveries_received_at_idx" ON "connection_hook_deliveries"("received_at");
