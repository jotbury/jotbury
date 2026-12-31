-- Stream F1: database security fixes (additive & idempotent).
-- 1) Composite unique constraint on pages(id, workspace_id) and composite FKs
--    on blocks(page_id, workspace_id) and images(page_id, workspace_id) so a
--    block or image row can never reference a page from a different workspace.
-- 2) Replace forgeable email_outbox definer functions with atomic
--    mail_outbox_reserve / mail_outbox_finalize (UTC timestamps, membership check).
-- 3) Add privileged-only prune_audit_log(interval) retention function.

-- 1) Composite unique key on pages(id, workspace_id) and composite FKs on blocks & images.
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'pages_id_workspace_id_key'
  ) THEN
    ALTER TABLE "pages"
      ADD CONSTRAINT "pages_id_workspace_id_key" UNIQUE ("id", "workspace_id");
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'blocks_page_id_workspace_id_fkey'
  ) THEN
    ALTER TABLE "blocks"
      ADD CONSTRAINT "blocks_page_id_workspace_id_fkey"
      FOREIGN KEY ("page_id", "workspace_id")
      REFERENCES "pages"("id", "workspace_id")
      ON DELETE CASCADE ON UPDATE CASCADE
      NOT VALID;
  END IF;
END $$;
ALTER TABLE "blocks" VALIDATE CONSTRAINT "blocks_page_id_workspace_id_fkey";

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'images_page_id_workspace_id_fkey'
  ) THEN
    ALTER TABLE "images"
      ADD CONSTRAINT "images_page_id_workspace_id_fkey"
      FOREIGN KEY ("page_id", "workspace_id")
      REFERENCES "pages"("id", "workspace_id")
      ON DELETE CASCADE ON UPDATE CASCADE
      NOT VALID;
  END IF;
END $$;
ALTER TABLE "images" VALIDATE CONSTRAINT "images_page_id_workspace_id_fkey";

-- 2) Revoke direct execution of legacy forgeable/oracle email_outbox functions.
DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'mail_outbox_record'
      AND pg_get_function_identity_arguments(p.oid) = 'p_workspace text, p_template text, p_domain text, p_hash text, p_status text, p_reason text'
  ) THEN
    REVOKE EXECUTE ON FUNCTION public.mail_outbox_record(text, text, text, text, text, text) FROM PUBLIC;
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'notion_test_user') THEN
      REVOKE EXECUTE ON FUNCTION public.mail_outbox_record(text, text, text, text, text, text) FROM notion_test_user;
    END IF;
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_user') THEN
      REVOKE EXECUTE ON FUNCTION public.mail_outbox_record(text, text, text, text, text, text) FROM app_user;
    END IF;
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'mail_outbox_count'
      AND pg_get_function_identity_arguments(p.oid) = 'p_hash text, p_workspace text, p_recipient_since interval, p_workspace_since interval'
  ) THEN
    REVOKE EXECUTE ON FUNCTION public.mail_outbox_count(text, text, interval, interval) FROM PUBLIC;
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'notion_test_user') THEN
      REVOKE EXECUTE ON FUNCTION public.mail_outbox_count(text, text, interval, interval) FROM notion_test_user;
    END IF;
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_user') THEN
      REVOKE EXECUTE ON FUNCTION public.mail_outbox_count(text, text, interval, interval) FROM app_user;
    END IF;
  END IF;
END $$;

-- Atomic reserve: verifies workspace membership from app.user_id when p_workspace_id
-- is provided, serializes concurrent attempts via advisory locks, enforces recipient
-- (per hour) and workspace (per 24h) caps, and inserts a 'reserved' row (or 'skipped'
-- with reason 'rate_limited' when over cap) in a single atomic call.
CREATE OR REPLACE FUNCTION public.mail_outbox_reserve(
  p_workspace_id    text,
  p_template        text,
  p_domain          text,
  p_hash            text,
  p_recipient_limit integer DEFAULT 5,
  p_workspace_limit integer DEFAULT 200
) RETURNS TABLE(allowed boolean, reservation_id text, reason text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller     text := current_setting('app.user_id', true);
  v_now        timestamp(3) := (now() AT TIME ZONE 'UTC');
  v_rcpt_count integer := 0;
  v_ws_count   integer := 0;
  v_id         text;
BEGIN
  IF p_workspace_id IS NOT NULL THEN
    IF v_caller IS NULL OR v_caller = '' THEN
      RAISE EXCEPTION 'missing identity' USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM public.workspace_members
       WHERE workspace_id = p_workspace_id
         AND user_id = v_caller
    ) THEN
      RAISE EXCEPTION 'not a workspace member' USING ERRCODE = '42501';
    END IF;
  END IF;

  -- Canonical lock order: recipient hash first, then workspace id.
  PERFORM pg_advisory_xact_lock(hashtext('mail_outbox:rcpt:' || p_hash));
  IF p_workspace_id IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtext('mail_outbox:ws:' || p_workspace_id));
  END IF;

  SELECT count(*)::integer INTO v_rcpt_count
    FROM public.email_outbox
   WHERE to_hash = p_hash
     AND (
       (status = 'sent' AND created_at >= v_now - interval '1 hour')
       OR (status = 'reserved' AND created_at >= v_now - interval '5 minutes')
     );

  IF p_workspace_id IS NOT NULL THEN
    SELECT count(*)::integer INTO v_ws_count
      FROM public.email_outbox
     WHERE workspace_id = p_workspace_id
       AND (
         (status = 'sent' AND created_at >= v_now - interval '24 hours')
         OR (status = 'reserved' AND created_at >= v_now - interval '5 minutes')
       );
  END IF;

  IF v_rcpt_count >= p_recipient_limit
     OR (p_workspace_id IS NOT NULL AND v_ws_count >= p_workspace_limit) THEN
    INSERT INTO public.email_outbox (
      id, workspace_id, template, to_domain, to_hash, status, reason, created_at
    ) VALUES (
      gen_random_uuid()::text, p_workspace_id, p_template, p_domain, p_hash, 'skipped', 'rate_limited', v_now
    );
    RETURN QUERY SELECT false, NULL::text, 'rate_limited'::text;
    RETURN;
  END IF;

  v_id := gen_random_uuid()::text;
  INSERT INTO public.email_outbox (
    id, workspace_id, template, to_domain, to_hash, status, reason, created_at
  ) VALUES (
    v_id, p_workspace_id, p_template, p_domain, p_hash, 'reserved', NULL, v_now
  );
  RETURN QUERY SELECT true, v_id, NULL::text;
END;
$$;

-- Finalize a previously reserved outbox row after SMTP completes ('sent', 'failed', 'skipped').
CREATE OR REPLACE FUNCTION public.mail_outbox_finalize(
  p_id     text,
  p_status text,
  p_reason text DEFAULT NULL
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller     text := current_setting('app.user_id', true);
  v_ws         text;
  v_cur_status text;
BEGIN
  IF p_status IS NULL OR p_status NOT IN ('sent', 'failed', 'skipped') THEN
    RAISE EXCEPTION 'invalid status' USING ERRCODE = '22023';
  END IF;

  SELECT workspace_id, status
    INTO v_ws, v_cur_status
    FROM public.email_outbox
   WHERE id = p_id
   FOR UPDATE;

  IF NOT FOUND OR v_cur_status <> 'reserved' THEN
    RAISE EXCEPTION 'invalid reservation' USING ERRCODE = 'P0002';
  END IF;

  IF v_ws IS NOT NULL THEN
    IF v_caller IS NULL OR v_caller = '' THEN
      RAISE EXCEPTION 'missing identity' USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM public.workspace_members
       WHERE workspace_id = v_ws
         AND user_id = v_caller
    ) THEN
      RAISE EXCEPTION 'not a workspace member' USING ERRCODE = '42501';
    END IF;
  END IF;

  UPDATE public.email_outbox
     SET status = p_status,
         reason = p_reason
   WHERE id = p_id
     AND status = 'reserved';
END;
$$;

REVOKE EXECUTE ON FUNCTION public.mail_outbox_reserve(text, text, text, text, integer, integer) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.mail_outbox_finalize(text, text, text) FROM PUBLIC;

DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'notion_test_user') THEN
    GRANT EXECUTE ON FUNCTION public.mail_outbox_reserve(text, text, text, text, integer, integer) TO notion_test_user;
    GRANT EXECUTE ON FUNCTION public.mail_outbox_finalize(text, text, text) TO notion_test_user;
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_user') THEN
    GRANT EXECUTE ON FUNCTION public.mail_outbox_reserve(text, text, text, text, integer, integer) TO app_user;
    GRANT EXECUTE ON FUNCTION public.mail_outbox_finalize(text, text, text) TO app_user;
  END IF;
END $$;

-- 3) Privileged-only retention function for audit_log rows older than 90 days.
CREATE OR REPLACE FUNCTION public.prune_audit_log(p_retention interval DEFAULT interval '90 days')
RETURNS integer
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_deleted integer := 0;
BEGIN
  DELETE FROM public.audit_log
   WHERE created_at < (now() AT TIME ZONE 'UTC') - p_retention;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.prune_audit_log(interval) FROM PUBLIC;
