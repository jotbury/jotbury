-- Expand-only: allow member_left, access_removed, suggestion_waiting, and webhook_disabled
-- in notification_preferences, update mail_outbox_reserve with the new security templates, and
-- include actor_user_id in claim_webhook_deliveries so the worker notifier can look up admins via RLS.
-- Rollback caveat: rows with kind IN ('member_left', 'access_removed', 'suggestion_waiting', 'webhook_disabled')
-- must be deleted before restoring the old (narrower) constraint.
ALTER TABLE "notification_preferences" DROP CONSTRAINT IF EXISTS "notification_preferences_kind_check";
ALTER TABLE "notification_preferences" ADD CONSTRAINT "notification_preferences_kind_check" CHECK ("kind" IN (
  'invite_accepted', 'welcome', 'role_changed', 'teamspace_added',
  'comment_mention', 'comment_reply', 'share_notice', 'doc_mention',
  'member_left', 'access_removed', 'suggestion_waiting', 'webhook_disabled'
));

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
SET search_path = public, pg_temp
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

  PERFORM pg_advisory_xact_lock(hashtext('mail_outbox:rcpt:' || p_hash));
  IF p_workspace_id IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtext('mail_outbox:ws:' || p_workspace_id));
  END IF;

  SELECT count(*)::integer INTO v_rcpt_count
    FROM public.email_outbox
   WHERE to_hash = p_hash
     AND (
       CASE WHEN template IN (
         'password_reset', 'password_changed', 'removed_from_workspace',
         'api_token_created', 'api_token_revoked',
         'connection_created', 'connection_revoked', 'connection_rotated',
         'repeated_failed_signins', 'invite_revoked'
       ) THEN true ELSE false END
     ) = (
       CASE WHEN p_template IN (
         'password_reset', 'password_changed', 'removed_from_workspace',
         'api_token_created', 'api_token_revoked',
         'connection_created', 'connection_revoked', 'connection_rotated',
         'repeated_failed_signins', 'invite_revoked'
       ) THEN true ELSE false END
     )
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

DROP FUNCTION IF EXISTS public.claim_webhook_deliveries(integer);
CREATE OR REPLACE FUNCTION public.claim_webhook_deliveries(p_limit integer DEFAULT 10)
RETURNS TABLE (
  id               text,
  webhook_id       text,
  workspace_id     text,
  event            text,
  payload          jsonb,
  attempts         integer,
  created_at       timestamptz,
  url              text,
  secret_encrypted text,
  claim_nonce      text,
  actor_user_id    text
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH due AS (
    SELECT d.id
    FROM public.webhook_deliveries d
    JOIN public.webhooks w ON w.id = d.webhook_id
    WHERE w.enabled = true
      AND (
        (d.status = 'pending' AND d.next_attempt_at <= now())
        OR (d.status = 'processing' AND (d.processing_until IS NULL OR d.processing_until <= now()))
      )
    ORDER BY d.next_attempt_at ASC, d.created_at ASC, d.id ASC
    LIMIT LEAST(GREATEST(p_limit, 1), 100)
    FOR UPDATE OF d SKIP LOCKED
  ),
  claimed AS (
    UPDATE public.webhook_deliveries d
       SET status = 'processing',
           processing_until = now() + interval '2 minutes',
           claim_nonce = gen_random_uuid()::text
      FROM due
     WHERE d.id = due.id
    RETURNING d.id, d.webhook_id, d.workspace_id, d.event, d.payload, d.attempts, d.created_at, d.claim_nonce
  )
  SELECT
    c.id,
    c.webhook_id,
    c.workspace_id,
    c.event,
    c.payload,
    c.attempts,
    c.created_at,
    w.url,
    w.secret_encrypted,
    c.claim_nonce,
    COALESCE(
      (SELECT wm.user_id FROM public.workspace_members wm
        WHERE wm.workspace_id = w.workspace_id AND wm.user_id = w.created_by),
      (SELECT wm.user_id FROM public.workspace_members wm
        WHERE wm.workspace_id = w.workspace_id AND wm.role IN ('owner', 'admin')
        ORDER BY wm.created_at ASC LIMIT 1)
    ) AS actor_user_id
  FROM claimed c
  JOIN public.webhooks w ON w.id = c.webhook_id;
$$;
REVOKE EXECUTE ON FUNCTION public.claim_webhook_deliveries(integer) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'notion_worker_user') THEN
    GRANT EXECUTE ON FUNCTION public.claim_webhook_deliveries(integer) TO notion_worker_user;
  END IF;
END $$;
