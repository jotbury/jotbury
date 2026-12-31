-- Expand-only migration: store locally cached link-preview thumbnail hash and ext (Finding 8).
ALTER TABLE "link_previews"
  ADD COLUMN IF NOT EXISTS "image_hash" TEXT,
  ADD COLUMN IF NOT EXISTS "image_ext" TEXT;
