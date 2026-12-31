-- Stream S3: per-page display settings, page lock, cover position, workspace icon.
-- Expand-only: every column is nullable or has a default; no existing row changes shape.
-- Idempotent (ADD COLUMN IF NOT EXISTS + DO-block constraints) so test suites can
-- re-apply it in before(); production applies it once via the normal bootstrap path.
-- Rollback (manual, not applied in production):
--   ALTER TABLE pages DROP COLUMN full_width, DROP COLUMN small_text, DROP COLUMN font,
--     DROP COLUMN locked, DROP COLUMN cover_position;
--   ALTER TABLE workspaces DROP COLUMN icon;

ALTER TABLE pages
  ADD COLUMN IF NOT EXISTS full_width boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS small_text boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS font text NOT NULL DEFAULT 'default',
  ADD COLUMN IF NOT EXISTS locked boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS cover_position integer NOT NULL DEFAULT 50;

DO $$ BEGIN
  ALTER TABLE pages ADD CONSTRAINT pages_font_check CHECK (font IN ('default', 'serif', 'mono'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE pages ADD CONSTRAINT pages_cover_position_range CHECK (cover_position >= 0 AND cover_position <= 100);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE workspaces
  ADD COLUMN IF NOT EXISTS icon text;

DO $$ BEGIN
  ALTER TABLE workspaces ADD CONSTRAINT workspaces_icon_length_check CHECK (icon IS NULL OR char_length(icon) <= 8);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
