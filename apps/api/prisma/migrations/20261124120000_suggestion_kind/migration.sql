-- Security audit WH-08 (expand only): record what a suggestion is, so accepting it applies it as that kind of
-- change instead of always replacing the target page's whole document.
--   kind              'replace' (default: every row that existed before this column), 'append' or 'create'
--   appended_content  for 'append': just the content to add, merged into the page as it is at accept time
--   new_page_title    for 'create': the title of the child page that accepting creates
-- Rollback: the old code ignores the new columns and treats every row as a replace; dropping them later is safe
-- once no row has kind <> 'replace'.

ALTER TABLE "page_suggestions" ADD COLUMN IF NOT EXISTS "kind" TEXT NOT NULL DEFAULT 'replace';
ALTER TABLE "page_suggestions" ADD COLUMN IF NOT EXISTS "appended_content" JSONB;
ALTER TABLE "page_suggestions" ADD COLUMN IF NOT EXISTS "new_page_title" TEXT;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'page_suggestions_kind_check') THEN
    ALTER TABLE "page_suggestions"
      ADD CONSTRAINT "page_suggestions_kind_check" CHECK ("kind" IN ('replace', 'append', 'create'));
  END IF;
END
$$;
