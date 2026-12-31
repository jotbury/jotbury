-- Wave 2 red-team fixes: add an early return in sync_page_search_text() when
-- TG_OP = 'UPDATE' and none of content, type, deleted_at, position, or page_id
-- changed. Preserves the 4,000,000-character cap and strict JSON path extraction
-- from 20261120130000_search_docs.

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
  IF TG_OP = 'UPDATE' THEN
    IF OLD.type <> 'doc' AND NEW.type <> 'doc' THEN
      RETURN NULL;
    END IF;
    IF OLD.content IS NOT DISTINCT FROM NEW.content
       AND OLD.type IS NOT DISTINCT FROM NEW.type
       AND OLD.deleted_at IS NOT DISTINCT FROM NEW.deleted_at
       AND OLD.position IS NOT DISTINCT FROM NEW.position
       AND OLD.page_id IS NOT DISTINCT FROM NEW.page_id THEN
      RETURN NULL;
    END IF;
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
