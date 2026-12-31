-- Outbound email outbox (audit + rate-limit counters).
-- Stores no full email address, subject, or body.
CREATE TABLE "email_outbox" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT,
    "template" TEXT NOT NULL,
    "to_domain" TEXT NOT NULL,
    "to_hash" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "email_outbox_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "email_outbox_to_hash_created_at_idx" ON "email_outbox"("to_hash", "created_at");
CREATE INDEX "email_outbox_workspace_id_created_at_idx" ON "email_outbox"("workspace_id", "created_at");

-- Enable RLS with NO policy for the app role so the app cannot SELECT, INSERT,
-- UPDATE, or DELETE directly. All app access goes through the SECURITY DEFINER
-- functions below.
ALTER TABLE "email_outbox" ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.mail_outbox_record(
  p_workspace text,
  p_template text,
  p_domain text,
  p_hash text,
  p_status text,
  p_reason text
) RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  INSERT INTO public.email_outbox (
    id, workspace_id, template, to_domain, to_hash, status, reason, created_at
  )
  VALUES (
    gen_random_uuid()::text, p_workspace, p_template, p_domain, p_hash, p_status, p_reason, now()
  );
$$;

CREATE OR REPLACE FUNCTION public.mail_outbox_count(
  p_hash text,
  p_workspace text,
  p_recipient_since interval DEFAULT interval '1 hour',
  p_workspace_since interval DEFAULT interval '24 hours'
) RETURNS TABLE(recipient_count integer, workspace_count integer)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    (SELECT count(*)::integer
       FROM public.email_outbox
      WHERE to_hash = p_hash
        AND status = 'sent'
        AND created_at >= now() - p_recipient_since) AS recipient_count,
    (SELECT CASE
              WHEN p_workspace IS NULL THEN 0
              ELSE (SELECT count(*)::integer
                      FROM public.email_outbox
                     WHERE workspace_id = p_workspace
                       AND status = 'sent'
                       AND created_at >= now() - p_workspace_since)
            END) AS workspace_count;
$$;

-- Restrict execution to the app role only.
-- Note: production deploys map notion_test_user -> app_user by sed in the
-- deploy step (like prisma/rls.sql); we also grant to app_user when present.
REVOKE EXECUTE ON FUNCTION public.mail_outbox_record(text, text, text, text, text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.mail_outbox_count(text, text, interval, interval) FROM PUBLIC;

DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'notion_test_user') THEN
    GRANT EXECUTE ON FUNCTION public.mail_outbox_record(text, text, text, text, text, text) TO notion_test_user;
    GRANT EXECUTE ON FUNCTION public.mail_outbox_count(text, text, interval, interval) TO notion_test_user;
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_user') THEN
    GRANT EXECUTE ON FUNCTION public.mail_outbox_record(text, text, text, text, text, text) TO app_user;
    GRANT EXECUTE ON FUNCTION public.mail_outbox_count(text, text, interval, interval) TO app_user;
  END IF;
END $$;
