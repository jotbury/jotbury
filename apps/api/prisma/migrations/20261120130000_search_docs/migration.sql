-- Additive search_text column on pages so workspace search queries a bounded,
-- indexed per-page plain-text column instead of aggregating/parsing every block
-- on every query. Maintained atomically in the same transaction as block writes
-- via a trigger on blocks.

ALTER TABLE pages
  ADD COLUMN IF NOT EXISTS search_text TEXT NOT NULL DEFAULT '';

-- Extract plain text from a single Tiptap/ProseMirror JSON block safely.
-- Uses Postgres 17 IS JSON guard and rejects \u0000 escapes so malformed content
-- never breaks writes or search.
CREATE OR REPLACE FUNCTION public.extract_block_search_text(p_content text)
RETURNS text
LANGUAGE sql
STABLE
AS $$
  SELECT COALESCE(
    (
      SELECT string_agg(val #>> '{}', ' ')
      FROM jsonb_path_query(
        CASE
          WHEN p_content IS NOT NULL
           AND p_content IS JSON
           AND position('\u0000' IN p_content) = 0
          THEN p_content::jsonb
        END,
        'strict $.**.text'
      ) AS val
      WHERE jsonb_typeof(val) = 'string'
    ),
    ''
  );
$$;

-- Trigger function: recomputes pages.search_text for the affected page in the same
-- transaction whenever a doc block is inserted, updated, or deleted.
-- Capped at 4,000,000 characters to bound index size and tsvector memory.
CREATE OR REPLACE FUNCTION public.sync_page_search_text()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_page_id text;
  v_text    text;
BEGIN
  IF TG_OP = 'INSERT' AND NEW.type <> 'doc' THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'DELETE' AND OLD.type <> 'doc' THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.type <> 'doc' AND NEW.type <> 'doc' THEN
    RETURN NULL;
  END IF;

  v_page_id := COALESCE(NEW.page_id, OLD.page_id);
  IF v_page_id IS NOT NULL THEN
    SELECT left(
      COALESCE(
        string_agg(bt.txt, ' ' ORDER BY b.position) FILTER (WHERE bt.txt <> ''),
        ''
      ),
      4000000
    )
    INTO v_text
    FROM public.blocks b
    CROSS JOIN LATERAL (
      SELECT public.extract_block_search_text(b.content) AS txt
    ) bt
    WHERE b.page_id = v_page_id
      AND b.type = 'doc'
      AND b.deleted_at IS NULL;

    UPDATE public.pages
       SET search_text = COALESCE(v_text, '')
     WHERE id = v_page_id;
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.page_id IS DISTINCT FROM NEW.page_id AND OLD.page_id IS NOT NULL THEN
    SELECT left(
      COALESCE(
        string_agg(bt.txt, ' ' ORDER BY b.position) FILTER (WHERE bt.txt <> ''),
        ''
      ),
      4000000
    )
    INTO v_text
    FROM public.blocks b
    CROSS JOIN LATERAL (
      SELECT public.extract_block_search_text(b.content) AS txt
    ) bt
    WHERE b.page_id = OLD.page_id
      AND b.type = 'doc'
      AND b.deleted_at IS NULL;

    UPDATE public.pages
       SET search_text = COALESCE(v_text, '')
     WHERE id = OLD.page_id;
  END IF;

  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS blocks_sync_page_search_text ON public.blocks;
CREATE TRIGGER blocks_sync_page_search_text
  AFTER INSERT OR UPDATE OF content, type, deleted_at, position, page_id OR DELETE
  ON public.blocks
  FOR EACH ROW
  EXECUTE FUNCTION public.sync_page_search_text();

-- Backfill existing pages in a single UPDATE from active doc blocks.
UPDATE public.pages p
   SET search_text = COALESCE(sub.body_text, '')
  FROM (
    SELECT
      b.page_id,
      left(
        COALESCE(
          string_agg(bt.txt, ' ' ORDER BY b.position) FILTER (WHERE bt.txt <> ''),
          ''
        ),
        4000000
      ) AS body_text
    FROM public.blocks b
    CROSS JOIN LATERAL (
      SELECT public.extract_block_search_text(b.content) AS txt
    ) bt
    WHERE b.type = 'doc'
      AND b.deleted_at IS NULL
    GROUP BY b.page_id
  ) sub
 WHERE p.id = sub.page_id;

-- Built-in GIN full-text index on pages.search_text (no Postgres extensions required).
CREATE INDEX IF NOT EXISTS pages_search_text_fts_idx
  ON public.pages USING GIN (to_tsvector('simple', search_text));
