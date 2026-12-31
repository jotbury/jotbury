-- Page version history and soft-delete trash (additive, expand-only).

-- 1) Soft-delete columns on pages. Existing is_archived is left untouched.
ALTER TABLE "pages" ADD COLUMN "deleted_at" TIMESTAMPTZ;
ALTER TABLE "pages" ADD COLUMN "deleted_by" TEXT;

CREATE INDEX "pages_workspace_id_deleted_at_idx" ON "pages"("workspace_id", "deleted_at");

-- 2) Page version snapshots.
CREATE TABLE "page_versions" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "page_id" TEXT NOT NULL,
    "author_user_id" TEXT,
    "author_kind" TEXT NOT NULL DEFAULT 'user',
    "reason" TEXT NOT NULL,
    "title" TEXT,
    "icon" TEXT,
    "content" JSONB,
    "content_hash" TEXT,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "merged_at" TIMESTAMPTZ,

    CONSTRAINT "page_versions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "page_versions_page_id_fkey"
        FOREIGN KEY ("page_id") REFERENCES "pages"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "page_versions_page_id_created_at_idx" ON "page_versions"("page_id", "created_at" DESC);

-- 3) Merge-window helper: updates ONLY the latest edit version by the same user within
--    2 minutes. SECURITY DEFINER avoids granting direct UPDATE on page_versions to the
--    app role, so historical snapshots remain immutable.
CREATE OR REPLACE FUNCTION public.merge_page_version(
  p_version_id text,
  p_title text,
  p_icon text,
  p_content jsonb,
  p_content_hash text
) RETURNS SETOF page_versions
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller text := current_setting('app.user_id', true);
  v_row    page_versions%ROWTYPE;
  v_latest text;
BEGIN
  IF v_caller IS NULL OR v_caller = '' THEN
    RETURN;
  END IF;

  SELECT * INTO v_row FROM page_versions WHERE id = p_version_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF NOT public.can_write_content(v_row.workspace_id) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;

  -- Only merge rapid interactive 'edit' versions by the same user within 2 minutes.
  IF v_row.author_kind <> 'user'
     OR v_row.author_user_id IS DISTINCT FROM v_caller
     OR v_row.reason <> 'edit'
     OR COALESCE(v_row.merged_at, v_row.created_at) < now() - interval '2 minutes' THEN
    RETURN;
  END IF;

  -- Confirm this row is still the latest version of its page.
  SELECT id INTO v_latest
    FROM page_versions
   WHERE page_id = v_row.page_id
   ORDER BY created_at DESC, id DESC
   LIMIT 1;
  IF v_latest IS DISTINCT FROM v_row.id THEN
    RETURN;
  END IF;

  RETURN QUERY
    UPDATE page_versions
       SET title = p_title,
           icon = p_icon,
           content = p_content,
           content_hash = p_content_hash,
           merged_at = now()
     WHERE id = v_row.id
     RETURNING *;
END;
$$;

-- 4) Retention helper: keeps every version for 30 days, then one version per page per UTC
--    day up to 365 days, and drops versions older than 365 days. Never invoked automatically
--    by app code; callable by the privileged sweep script.
CREATE OR REPLACE FUNCTION public.prune_page_versions()
RETURNS integer
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_deleted integer := 0;
BEGIN
  WITH to_delete AS (
    SELECT id
    FROM (
      SELECT
        id,
        created_at,
        row_number() OVER (
          PARTITION BY page_id, date_trunc('day', created_at AT TIME ZONE 'UTC')
          ORDER BY created_at DESC, id DESC
        ) AS rn
      FROM page_versions
      WHERE created_at < now() - interval '30 days'
    ) sub
    WHERE sub.created_at < now() - interval '365 days'
       OR sub.rn > 1
  )
  DELETE FROM page_versions
  WHERE id IN (SELECT id FROM to_delete);

  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;
