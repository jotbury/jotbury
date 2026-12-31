-- Search indexes (built-in PostgreSQL features only; no extensions).
-- 1) Full-text GIN index on page titles using the 'simple' configuration.
-- 2) Case-insensitive title lookup index scoped by workspace.
-- 3) Partial index on active doc blocks per workspace to speed up body search scans.

CREATE INDEX IF NOT EXISTS pages_title_fts_idx
  ON pages USING GIN (to_tsvector('simple', title));

CREATE INDEX IF NOT EXISTS pages_workspace_lower_title_idx
  ON pages (workspace_id, lower(title));

CREATE INDEX IF NOT EXISTS blocks_workspace_doc_active_idx
  ON blocks (workspace_id, page_id)
  WHERE type = 'doc' AND deleted_at IS NULL;
