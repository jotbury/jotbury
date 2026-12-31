-- Jotbury — multi-tenant row-level security (P0).
-- Run as a SUPERUSER AFTER the Prisma schema migration.
--
-- The app connects as a dedicated NON-superuser, NON-owner, NON-BYPASSRLS role
-- (notion_test_user in dev; app_user in prod). A superuser or the table owner
-- bypasses RLS unconditionally, so the runtime role must be neither.
--
-- Identity is set per request with:  SET LOCAL app.user_id = '<uuid>';
-- (SET LOCAL resets on transaction end, so it is safe on a connection pool.)
--
-- The helper function my_workspace_ids() is SECURITY DEFINER: it runs as the
-- owner (superuser) and therefore BYPASSES RLS, so policies can call it without
-- recursing into the very table (workspace_members) they are filtering.

-- 1) Grants for the app role.
GRANT USAGE ON SCHEMA public TO notion_test_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO notion_test_user;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO notion_test_user;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO notion_test_user;

-- 2) Enable RLS on every tenant-scoped table.
ALTER TABLE workspaces        ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE pages             ENABLE ROW LEVEL SECURITY;
ALTER TABLE blocks            ENABLE ROW LEVEL SECURITY;
ALTER TABLE images            ENABLE ROW LEVEL SECURITY;
ALTER TABLE invites           ENABLE ROW LEVEL SECURITY;
ALTER TABLE page_shares       ENABLE ROW LEVEL SECURITY;
ALTER TABLE refresh_tokens    ENABLE ROW LEVEL SECURITY;
ALTER TABLE users             ENABLE ROW LEVEL SECURITY;

-- 3) Helpers: the caller's workspace ids and role checks (bypass RLS; no recursion).
CREATE OR REPLACE FUNCTION public.my_workspace_ids() RETURNS SETOF text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT workspace_id FROM public.workspace_members
  WHERE user_id = current_setting('app.user_id', true);
$$;

CREATE OR REPLACE FUNCTION public.my_role(p_workspace_id text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT role::text FROM public.workspace_members
  WHERE workspace_id = p_workspace_id
    AND user_id = current_setting('app.user_id', true)
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.can_write_content(p_workspace_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(public.my_role(p_workspace_id) IN ('owner', 'admin', 'editor'), false);
$$;

CREATE OR REPLACE FUNCTION public.can_manage_members(p_workspace_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(public.my_role(p_workspace_id) IN ('owner', 'admin'), false);
$$;

REVOKE EXECUTE ON FUNCTION public.my_role(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.can_write_content(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.can_manage_members(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.my_role(text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.can_write_content(text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.can_manage_members(text) TO notion_test_user;

-- 4) Policies (idempotent: drop then create).
--
-- RLS Audit Table (every table in prisma/schema.prisma):
-- +-------------------+-----+----------------------------------------+----------------------------------------------------+
-- | Table             | RLS | Read rule (app role)                   | Write rule (app role)                              |
-- +-------------------+-----+----------------------------------------+----------------------------------------------------+
-- | users             | ON  | Peer members in caller's workspaces    | Auth role only (no app-role writes)                |
-- | refresh_tokens    | ON  | Own tokens (app.user_id)               | Own tokens (app.user_id); auth role manages login  |
-- | workspaces        | ON  | Member (my_workspace_ids)              | Created via SECURITY DEFINER bootstrap only        |
-- | workspace_members | ON  | Self or member (my_workspace_ids)      | Managers (can_manage_members); accept/bootstrap SD |
-- | invites           | ON  | Managers only (can_manage_members)     | Managers (can_manage_members); accept via SD       |
-- | pages             | ON  | Member (my_workspace_ids)              | Content writers (can_write_content)                |
-- | blocks            | ON  | Member (my_workspace_ids)              | Content writers (can_write_content); share via SD  |
-- | images            | ON  | Member (my_workspace_ids)              | Content writers (can_write_content)                |
-- | page_shares       | ON  | Page visible via pages RLS (member)    | Page writable via can_write_content; public via SD |
-- | notification_preferences | ON | Self only (app.user_id)             | Self only (app.user_id)                            |
-- +-------------------+-----+----------------------------------------+----------------------------------------------------+
DROP POLICY IF EXISTS ws_isolation        ON workspaces;
DROP POLICY IF EXISTS member_isolation    ON workspace_members;
DROP POLICY IF EXISTS member_select       ON workspace_members;
DROP POLICY IF EXISTS member_insert       ON workspace_members;
DROP POLICY IF EXISTS member_update       ON workspace_members;
DROP POLICY IF EXISTS member_delete       ON workspace_members;
DROP POLICY IF EXISTS page_isolation      ON pages;
DROP POLICY IF EXISTS page_select         ON pages;
DROP POLICY IF EXISTS page_insert         ON pages;
DROP POLICY IF EXISTS page_update         ON pages;
DROP POLICY IF EXISTS page_delete         ON pages;
DROP POLICY IF EXISTS block_isolation     ON blocks;
DROP POLICY IF EXISTS block_select        ON blocks;
DROP POLICY IF EXISTS block_insert        ON blocks;
DROP POLICY IF EXISTS block_update        ON blocks;
DROP POLICY IF EXISTS block_delete        ON blocks;
DROP POLICY IF EXISTS image_isolation     ON images;
DROP POLICY IF EXISTS image_select        ON images;
DROP POLICY IF EXISTS image_insert        ON images;
DROP POLICY IF EXISTS image_update        ON images;
DROP POLICY IF EXISTS image_delete        ON images;
DROP POLICY IF EXISTS invite_isolation    ON invites;
DROP POLICY IF EXISTS invite_select       ON invites;
DROP POLICY IF EXISTS invite_insert       ON invites;
DROP POLICY IF EXISTS invite_update       ON invites;
DROP POLICY IF EXISTS invite_delete       ON invites;
DROP POLICY IF EXISTS page_share_select   ON page_shares;
DROP POLICY IF EXISTS page_share_insert   ON page_shares;
DROP POLICY IF EXISTS page_share_update   ON page_shares;
DROP POLICY IF EXISTS page_share_delete   ON page_shares;
DROP POLICY IF EXISTS refresh_self        ON refresh_tokens;
DROP POLICY IF EXISTS user_peers          ON users;

CREATE POLICY ws_isolation ON workspaces
  USING (id IN (SELECT public.my_workspace_ids()));

CREATE POLICY member_select ON workspace_members FOR SELECT
  USING (user_id = current_setting('app.user_id', true)
         OR workspace_id IN (SELECT public.my_workspace_ids()));
-- Direct INSERT/UPDATE/DELETE on workspace_members are revoked from the app role;
-- all mutations go through the SECURITY DEFINER helpers below.
REVOKE INSERT, UPDATE, DELETE ON workspace_members FROM notion_test_user;

CREATE POLICY page_select ON pages FOR SELECT
  USING (workspace_id IN (SELECT public.my_workspace_ids()));
CREATE POLICY page_insert ON pages FOR INSERT
  WITH CHECK (public.can_write_content(workspace_id));
CREATE POLICY page_update ON pages FOR UPDATE
  USING (public.can_write_content(workspace_id))
  WITH CHECK (public.can_write_content(workspace_id));
CREATE POLICY page_delete ON pages FOR DELETE
  USING (public.can_write_content(workspace_id));

CREATE POLICY block_select ON blocks FOR SELECT
  USING (workspace_id IN (SELECT public.my_workspace_ids()));
CREATE POLICY block_insert ON blocks FOR INSERT
  WITH CHECK (public.can_write_content(workspace_id));
CREATE POLICY block_update ON blocks FOR UPDATE
  USING (public.can_write_content(workspace_id))
  WITH CHECK (public.can_write_content(workspace_id));
CREATE POLICY block_delete ON blocks FOR DELETE
  USING (public.can_write_content(workspace_id));

CREATE POLICY image_select ON images FOR SELECT
  USING (workspace_id IN (SELECT public.my_workspace_ids()));
CREATE POLICY image_insert ON images FOR INSERT
  WITH CHECK (public.can_write_content(workspace_id));
CREATE POLICY image_update ON images FOR UPDATE
  USING (public.can_write_content(workspace_id))
  WITH CHECK (public.can_write_content(workspace_id));
CREATE POLICY image_delete ON images FOR DELETE
  USING (public.can_write_content(workspace_id));

CREATE POLICY invite_select ON invites FOR SELECT
  USING (public.can_manage_members(workspace_id));
CREATE POLICY invite_insert ON invites FOR INSERT
  WITH CHECK (public.can_manage_members(workspace_id));
CREATE POLICY invite_update ON invites FOR UPDATE
  USING (public.can_manage_members(workspace_id))
  WITH CHECK (public.can_manage_members(workspace_id));
CREATE POLICY invite_delete ON invites FOR DELETE
  USING (public.can_manage_members(workspace_id));

CREATE POLICY page_share_select ON page_shares FOR SELECT
  USING (page_id IN (SELECT id FROM pages WHERE public.can_write_content(workspace_id)));
CREATE POLICY page_share_insert ON page_shares FOR INSERT
  WITH CHECK (page_id IN (SELECT id FROM pages WHERE public.can_write_content(workspace_id)));
CREATE POLICY page_share_update ON page_shares FOR UPDATE
  USING (page_id IN (SELECT id FROM pages WHERE public.can_write_content(workspace_id)))
  WITH CHECK (page_id IN (SELECT id FROM pages WHERE public.can_write_content(workspace_id)));
CREATE POLICY page_share_delete ON page_shares FOR DELETE
  USING (page_id IN (SELECT id FROM pages WHERE public.can_write_content(workspace_id)));

CREATE POLICY refresh_self ON refresh_tokens
  USING (user_id = current_setting('app.user_id', true));

CREATE POLICY user_peers ON users
  USING (id IN (SELECT user_id FROM workspace_members
                WHERE workspace_id IN (SELECT public.my_workspace_ids())));

-- 5) Auth role: pre-workspace identity operations (register/login/refresh).
--    A dedicated role (notion_auth_user in dev; app_auth in prod) that can manage
--    the identity tables and create the initial workspace scaffolding, but CANNOT
--    read workspace content (pages/blocks) or list workspaces/members. Role-specific
--    RLS policies (FOR notion_auth_user) grant it only what auth needs; app_user is
--    unaffected because policies are applied per role.
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'notion_auth_user') THEN
    CREATE ROLE notion_auth_user LOGIN;
  END IF;
END $$;

GRANT USAGE ON SCHEMA public TO notion_auth_user;
GRANT SELECT, INSERT, UPDATE ON users, refresh_tokens TO notion_auth_user;
-- The auth role does NOT hold INSERT on workspaces/workspace_members. A new
-- user's personal workspace is bootstrapped by the trusted function below
-- (least privilege: it can only scaffold a workspace for a given user id).
REVOKE INSERT ON workspaces, workspace_members FROM notion_auth_user;

DROP POLICY IF EXISTS user_auth_all      ON users;
DROP POLICY IF EXISTS refresh_auth_all   ON refresh_tokens;
DROP POLICY IF EXISTS ws_auth_insert     ON workspaces;
DROP POLICY IF EXISTS member_auth_insert ON workspace_members;

CREATE POLICY user_auth_all ON users FOR ALL TO notion_auth_user
  USING (true) WITH CHECK (true);
CREATE POLICY refresh_auth_all ON refresh_tokens FOR ALL TO notion_auth_user
  USING (true) WITH CHECK (true);

-- Trusted bootstrap: create a user's personal workspace + owner membership.
-- SECURITY DEFINER runs it as the table owner (superuser), bypassing RLS, so the
-- auth role needs only EXECUTE — never direct writes to workspace tables.
-- Create-only guard: this first definition predates the onboarding one in section 20. Re-running this file must never
-- swap the live function back to it (a registration in that window got no 'Getting started' page); section 20 replaces it.
DO $do$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'bootstrap_user_workspace' AND pronamespace = 'public'::regnamespace) THEN
CREATE FUNCTION public.bootstrap_user_workspace(p_user_id text, p_name text)
RETURNS text
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
  WITH ws AS (
    INSERT INTO workspaces (id, name, slug, created_at, updated_at)
    VALUES (gen_random_uuid()::text,
            p_name || E'''s workspace',
            lower(regexp_replace(p_name, '[^a-z0-9]+', '-', 'g')) || '-' || translate(gen_random_uuid()::text, '0123456789-', 'ghijklmnop'),
            (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'))
    RETURNING id
  )
  INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
  SELECT ws.id, p_user_id, 'owner'::"Role", (now() AT TIME ZONE 'UTC') FROM ws
  RETURNING (SELECT id FROM ws);
$fn$;
  END IF;
END
$do$;
REVOKE EXECUTE ON FUNCTION public.bootstrap_user_workspace(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.bootstrap_user_workspace(text, text) TO notion_auth_user;

-- Trusted invite acceptance: a pre-membership action (the invitee is not yet in the
-- workspace, so RLS would hide the invite from them). SECURITY DEFINER runs it as the
-- owner, bypassing RLS: it verifies the token is valid, unexpired, unaccepted and
-- matches the caller's account email, then adds them as a member with the invited role.
-- Only the logged-in app role may execute it (least privilege).
CREATE OR REPLACE FUNCTION public.accept_workspace_invite(p_user_id text, p_token text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_email   text;
  v_ws      text;
  v_role    "Role";
BEGIN
  SELECT email INTO v_email FROM users WHERE id = p_user_id;
  IF v_email IS NULL THEN
    RAISE EXCEPTION 'user not found' USING ERRCODE = 'P0002';
  END IF;

  SELECT workspace_id, role INTO v_ws, v_role
    FROM invites
   WHERE token = p_token
     AND accepted_at IS NULL
     AND expires_at > (now() AT TIME ZONE 'UTC')
     AND lower(email) = lower(v_email);
  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'invalid or expired invite' USING ERRCODE = 'P0002';
  END IF;

  INSERT INTO workspace_members (workspace_id, user_id, role)
  VALUES (v_ws, p_user_id, v_role)
  ON CONFLICT (workspace_id, user_id) DO NOTHING;

  UPDATE invites SET accepted_at = (now() AT TIME ZONE 'UTC') WHERE token = p_token;

  RETURN v_ws;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.accept_workspace_invite(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.accept_workspace_invite(text, text) TO notion_test_user;

-- 6) Public page sharing (Notion-style). The public /p/<token> endpoint has no
--    logged-in user, so RLS (which binds to app.user_id) would hide everything.
--    These SECURITY DEFINER functions run as the owner (bypassing RLS) but are
--    strictly scoped to the SINGLE page named by the token, and only the app role
--    may execute them. A valid token therefore opens exactly one page — never any
--    other page, workspace, or user. The edit functions additionally require the
--    share's permission to be 'edit'.
CREATE OR REPLACE FUNCTION public.share_get_page(p_token text)
RETURNS SETOF pages
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT p.* FROM pages p
  WHERE p.id = (SELECT page_id FROM page_shares WHERE token = p_token);
$$;

CREATE OR REPLACE FUNCTION public.share_get_blocks(p_token text)
RETURNS SETOF blocks
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT b.* FROM blocks b
  WHERE b.page_id = (SELECT page_id FROM page_shares WHERE token = p_token)
    AND b.deleted_at IS NULL
  ORDER BY b.position;
$$;

CREATE OR REPLACE FUNCTION public.share_get_permission(p_token text)
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT permission FROM page_shares WHERE token = p_token;
$$;

-- Images of the shared page. Returns the row ONLY where the image belongs to
-- the single page named by the token — a valid token can never reach an image
-- of any other page (mirrors share_get_page).
CREATE OR REPLACE FUNCTION public.share_get_image(p_token text, p_image_id text)
RETURNS images
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT i.* FROM images i
  WHERE i.id = p_image_id
    AND i.page_id = (SELECT page_id FROM page_shares WHERE token = p_token);
$$;

CREATE OR REPLACE FUNCTION public.share_upsert_block(
  p_token text, p_block_id text, p_parent_id text, p_position text,
  p_type text, p_content text, p_props jsonb
) RETURNS SETOF blocks
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_page_id text; v_perm text; v_ws text;
BEGIN
  SELECT page_id, permission INTO v_page_id, v_perm FROM page_shares WHERE token = p_token;
  IF v_page_id IS NULL THEN RAISE EXCEPTION 'invalid share' USING ERRCODE = 'P0002'; END IF;
  IF v_perm <> 'edit' THEN RAISE EXCEPTION 'read-only share' USING ERRCODE = '42501'; END IF;
  SELECT workspace_id INTO v_ws FROM pages WHERE id = v_page_id;
  -- The upsert is scoped to THIS page: if the supplied block id already exists on a
  -- DIFFERENT page, the DO UPDATE is skipped (WHERE), so a visitor can never overwrite
  -- a block that belongs to another page, even by guessing/learning its id.
  RETURN QUERY
    INSERT INTO blocks (id, page_id, workspace_id, parent_id, position, type, content, props, updated_by, created_at, updated_at)
    VALUES (p_block_id, v_page_id, v_ws, p_parent_id, p_position, p_type, p_content, coalesce(p_props, '{}'::jsonb), NULL, (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'))
    ON CONFLICT (id) DO UPDATE
      SET parent_id = EXCLUDED.parent_id, position = EXCLUDED.position, type = EXCLUDED.type,
          content = EXCLUDED.content, props = EXCLUDED.props, version = blocks.version + 1,
          updated_at = (now() AT TIME ZONE 'UTC')
      WHERE blocks.page_id = v_page_id
    RETURNING *;
END;
$$;

CREATE OR REPLACE FUNCTION public.share_delete_block(p_token text, p_block_id text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_page_id text; v_perm text;
BEGIN
  SELECT page_id, permission INTO v_page_id, v_perm FROM page_shares WHERE token = p_token;
  IF v_page_id IS NULL THEN RAISE EXCEPTION 'invalid share' USING ERRCODE = 'P0002'; END IF;
  IF v_perm <> 'edit' THEN RAISE EXCEPTION 'read-only share' USING ERRCODE = '42501'; END IF;
  UPDATE blocks SET deleted_at = (now() AT TIME ZONE 'UTC'), updated_at = (now() AT TIME ZONE 'UTC'), version = version + 1
   WHERE id = p_block_id AND page_id = v_page_id AND deleted_at IS NULL;
END;
$$;

-- Only the app role may execute the share functions (least privilege).
REVOKE EXECUTE ON FUNCTION public.share_get_page(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.share_get_blocks(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.share_get_permission(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.share_get_image(text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.share_upsert_block(text, text, text, text, text, text, jsonb) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.share_delete_block(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.share_get_page(text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.share_get_blocks(text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.share_get_permission(text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.share_get_image(text, text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.share_upsert_block(text, text, text, text, text, text, jsonb) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.share_delete_block(text, text) TO notion_test_user;

-- 7) Append-only audit log.
--    Workspace-scoped rows are readable ONLY by owners and admins of that workspace.
--    Both app_user and app_auth can append rows (never update or delete): app_auth
--    holds INSERT-only for workspace-less auth events (e.g. failed login before a
--    user identity exists); app_user can insert for null or its own workspaces and
--    SELECT only for workspaces where the caller is owner/admin.
ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.my_admin_workspace_ids() RETURNS SETOF text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT workspace_id FROM public.workspace_members
  WHERE user_id = current_setting('app.user_id', true)
    AND role IN ('owner', 'admin');
$$;
REVOKE EXECUTE ON FUNCTION public.my_admin_workspace_ids() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.my_admin_workspace_ids() TO notion_test_user;

DROP POLICY IF EXISTS audit_admin_read  ON audit_log;
DROP POLICY IF EXISTS audit_insert      ON audit_log;
DROP POLICY IF EXISTS audit_auth_insert ON audit_log;

CREATE POLICY audit_admin_read ON audit_log
  FOR SELECT TO notion_test_user
  USING (workspace_id IN (SELECT public.my_admin_workspace_ids()));

CREATE POLICY audit_auth_insert ON audit_log
  FOR INSERT TO notion_auth_user
  WITH CHECK (workspace_id IS NULL);

-- Enforce append-only for runtime roles: app role has SELECT-only (writes go through
-- record_audit_log); auth role has INSERT-only for workspace-less auth events.
REVOKE INSERT, UPDATE, DELETE ON audit_log FROM notion_test_user;
REVOKE ALL ON audit_log FROM notion_auth_user;
GRANT INSERT ON audit_log TO notion_auth_user;

-- Trusted audit writer for the app role: derives actor_user_id from app.user_id and
-- verifies workspace membership whenever p_workspace_id is provided.
CREATE OR REPLACE FUNCTION public.record_audit_log(
  p_workspace_id text,
  p_actor_kind   text,
  p_action       text,
  p_target_type  text,
  p_target_id    text,
  p_ip           text,
  p_request_id   text,
  p_meta         jsonb
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller text := current_setting('app.user_id', true);
  v_id     text := gen_random_uuid()::text;
BEGIN
  IF v_caller IS NULL OR v_caller = '' THEN
    RAISE EXCEPTION 'missing identity' USING ERRCODE = '42501';
  END IF;
  IF p_actor_kind IS NULL OR p_actor_kind NOT IN ('user', 'connection', 'system', 'token') THEN
    RAISE EXCEPTION 'invalid actor_kind' USING ERRCODE = '22023';
  END IF;
  IF p_action IS NULL OR length(p_action) = 0 THEN
    RAISE EXCEPTION 'invalid action' USING ERRCODE = '22023';
  END IF;
  IF p_workspace_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.workspace_members
       WHERE workspace_id = p_workspace_id
         AND user_id = v_caller
    ) THEN
      RAISE EXCEPTION 'not a workspace member' USING ERRCODE = '42501';
    END IF;
  END IF;

  INSERT INTO public.audit_log (
    id, workspace_id, actor_user_id, actor_kind, action,
    target_type, target_id, ip, request_id, meta, created_at
  ) VALUES (
    v_id, p_workspace_id, v_caller, p_actor_kind, p_action,
    p_target_type, p_target_id, p_ip, p_request_id, COALESCE(p_meta, '{}'::jsonb),
    (now() AT TIME ZONE 'UTC')
  );
  RETURN v_id;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.record_audit_log(text, text, text, text, text, text, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_audit_log(text, text, text, text, text, text, text, jsonb) TO notion_test_user;

-- Token-attributed audit writer (API v1): actor_kind 'token', actor_user_id = token id.
-- The caller (app.user_id) must be a member of the workspace AND own the named token,
-- and the token must belong to that workspace, so identities cannot be forged.
CREATE OR REPLACE FUNCTION public.record_token_audit_log(
  p_workspace_id text,
  p_token_id     text,
  p_action       text,
  p_target_type  text,
  p_target_id    text,
  p_ip           text,
  p_request_id   text,
  p_meta         jsonb
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller text := current_setting('app.user_id', true);
  v_id     text := gen_random_uuid()::text;
BEGIN
  IF v_caller IS NULL OR v_caller = '' THEN
    RAISE EXCEPTION 'missing identity' USING ERRCODE = '42501';
  END IF;
  IF p_workspace_id IS NULL OR p_token_id IS NULL
     OR p_action IS NULL OR length(p_action) = 0 THEN
    RAISE EXCEPTION 'invalid token audit entry' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.api_tokens t
     WHERE t.id = p_token_id
       AND t.workspace_id = p_workspace_id
       AND t.created_by = v_caller
  ) THEN
    RAISE EXCEPTION 'token not owned by caller' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.workspace_members
     WHERE workspace_id = p_workspace_id AND user_id = v_caller
  ) THEN
    RAISE EXCEPTION 'not a workspace member' USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.audit_log (
    id, workspace_id, actor_user_id, actor_kind, action,
    target_type, target_id, ip, request_id, meta, created_at
  ) VALUES (
    v_id, p_workspace_id, p_token_id, 'token', p_action,
    p_target_type, p_target_id, p_ip, p_request_id, COALESCE(p_meta, '{}'::jsonb),
    (now() AT TIME ZONE 'UTC')
  );
  RETURN v_id;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.record_token_audit_log(text, text, text, text, text, text, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_token_audit_log(text, text, text, text, text, text, text, jsonb) TO notion_test_user;

-- Bounded/aggregated anonymous failed-login writer (auth role only): at most one
-- audit_log row per emailHash per UTC hour, incrementing meta.count on repeats.
CREATE OR REPLACE FUNCTION public.record_auth_login_failure(
  p_email_hash text,
  p_ip         text,
  p_request_id text,
  p_meta       jsonb
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now           timestamp(3) := (now() AT TIME ZONE 'UTC');
  v_bucket        timestamp(3) := date_trunc('hour', v_now);
  v_existing_id   text;
  v_existing_meta jsonb;
  v_id            text;
BEGIN
  IF p_email_hash IS NULL OR length(p_email_hash) = 0 THEN
    RAISE EXCEPTION 'invalid email_hash' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('auth_login_failure:' || p_email_hash || ':' || v_bucket::text));

  SELECT id, meta
    INTO v_existing_id, v_existing_meta
    FROM public.audit_log
   WHERE workspace_id IS NULL
     AND action = 'auth.login.failure'
     AND meta->>'emailHash' = p_email_hash
     AND created_at >= v_bucket
     AND created_at < v_bucket + interval '1 hour'
   ORDER BY created_at DESC
   LIMIT 1
   FOR UPDATE;

  IF v_existing_id IS NOT NULL THEN
    UPDATE public.audit_log
       SET meta = COALESCE(v_existing_meta, '{}'::jsonb)
                  || jsonb_build_object(
                       'emailHash', p_email_hash,
                       'count', COALESCE((v_existing_meta->>'count')::int, 1) + 1
                     )
     WHERE id = v_existing_id;
    RETURN v_existing_id;
  END IF;

  v_id := gen_random_uuid()::text;
  INSERT INTO public.audit_log (
    id, workspace_id, actor_user_id, actor_kind, action,
    target_type, target_id, ip, request_id, meta, created_at
  ) VALUES (
    v_id, NULL, NULL, 'user', 'auth.login.failure',
    NULL, NULL, p_ip, p_request_id,
    COALESCE(p_meta, '{}'::jsonb) || jsonb_build_object('emailHash', p_email_hash, 'count', 1),
    v_now
  );
  RETURN v_id;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.record_auth_login_failure(text, text, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_auth_login_failure(text, text, text, jsonb) TO notion_auth_user;

-- Retention function is privileged-only (sweep/cron); runtime roles cannot execute it.
CREATE OR REPLACE FUNCTION public.prune_audit_log(p_retention interval DEFAULT interval '90 days')
RETURNS integer
LANGUAGE plpgsql
SET search_path = public, pg_temp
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

-- 8) Page version history & trashed-page isolation.
--    History rows are readable by workspace members and insertable by content writers
--    (owner/admin/editor). Direct UPDATE and DELETE are revoked from the app role so
--    historical snapshots cannot be tampered with; rapid-edit coalescing (within 2 min)
--    goes strictly through the SECURITY DEFINER function merge_page_version(), which
--    enforces workspace write permission, same-author ownership, reason = 'edit',
--    latest-row check, and the 2-minute window.
ALTER TABLE page_versions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS page_version_select ON page_versions;
DROP POLICY IF EXISTS page_version_insert ON page_versions;

CREATE POLICY page_version_select ON page_versions FOR SELECT
  USING (workspace_id IN (SELECT public.my_workspace_ids()));
CREATE POLICY page_version_insert ON page_versions FOR INSERT
  WITH CHECK (public.can_write_content(workspace_id));

REVOKE UPDATE, DELETE ON page_versions FROM notion_test_user;
GRANT SELECT, INSERT ON page_versions TO notion_test_user;
REVOKE ALL ON page_versions FROM notion_auth_user;

CREATE OR REPLACE FUNCTION public.merge_page_version(
  p_version_id text,
  p_title text,
  p_icon text,
  p_content jsonb,
  p_content_hash text
) RETURNS SETOF page_versions
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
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

  IF v_row.author_kind <> 'user'
     OR v_row.author_user_id IS DISTINCT FROM v_caller
     OR v_row.reason <> 'edit'
     OR COALESCE(v_row.merged_at, v_row.created_at) < now() - interval '2 minutes' THEN
    RETURN;
  END IF;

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
REVOKE EXECUTE ON FUNCTION public.merge_page_version(text, text, text, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.merge_page_version(text, text, text, jsonb, text) TO notion_test_user;

-- Retention function is privileged-only (sweep script); runtime roles cannot execute it.
CREATE OR REPLACE FUNCTION public.prune_page_versions()
RETURNS integer
LANGUAGE plpgsql
SET search_path = public, pg_temp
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
REVOKE EXECUTE ON FUNCTION public.prune_page_versions() FROM PUBLIC;

-- Batched form of the SAME retention rule (ops safety nets, 2026-11-27): ids that prune_page_versions() would delete.
-- Keeps every version for 30 days, then one per page per UTC day up to 365 days, drops anything older. Optional page scope.
CREATE OR REPLACE FUNCTION public.prunable_page_versions(p_page_id text DEFAULT NULL)
RETURNS TABLE (id text, created_at timestamptz)
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
  SELECT sub.id, sub.created_at
  FROM (
    SELECT
      pv.id,
      pv.created_at,
      row_number() OVER (
        PARTITION BY pv.page_id, date_trunc('day', pv.created_at AT TIME ZONE 'UTC')
        ORDER BY pv.created_at DESC, pv.id DESC
      ) AS rn
    FROM page_versions pv
    WHERE pv.created_at < now() - interval '30 days'
      AND (p_page_id IS NULL OR pv.page_id = p_page_id)
  ) sub
  WHERE sub.created_at < now() - interval '365 days'
     OR sub.rn > 1;
$$;
REVOKE EXECUTE ON FUNCTION public.prunable_page_versions(text) FROM PUBLIC;

-- Deletes at most p_limit prunable versions (oldest first) and returns how many; with p_dry_run it deletes nothing and
-- returns how many are prunable in total. Privileged-only, like prune_page_versions().
CREATE OR REPLACE FUNCTION public.prune_page_versions_batch(p_limit integer, p_dry_run boolean DEFAULT false, p_page_id text DEFAULT NULL)
RETURNS integer
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_n integer;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 THEN
    RAISE EXCEPTION 'p_limit must be at least 1';
  END IF;
  IF p_dry_run THEN
    SELECT count(*)::integer INTO v_n FROM public.prunable_page_versions(p_page_id);
    RETURN v_n;
  END IF;
  DELETE FROM page_versions
  WHERE page_versions.id IN (
    SELECT c.id FROM public.prunable_page_versions(p_page_id) c ORDER BY c.created_at, c.id LIMIT p_limit
  );
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.prune_page_versions_batch(integer, boolean, text) FROM PUBLIC;

-- Update public share SECURITY DEFINER functions so trashed pages (deleted_at IS NOT NULL)
-- are invisible and uneditable through share links (same signatures and grants).
CREATE OR REPLACE FUNCTION public.share_get_page(p_token text)
RETURNS SETOF pages
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT p.* FROM pages p
  WHERE p.id = (
    SELECT ps.page_id
      FROM page_shares ps
     WHERE ps.token = p_token
       AND (ps.expires_at IS NULL OR ps.expires_at > (now() AT TIME ZONE 'UTC'))
  )
    AND p.deleted_at IS NULL;
$$;

CREATE OR REPLACE FUNCTION public.share_get_blocks(p_token text)
RETURNS SETOF blocks
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT b.* FROM blocks b
  WHERE b.page_id = (
    SELECT ps.page_id
      FROM page_shares ps
      JOIN pages p ON p.id = ps.page_id
     WHERE ps.token = p_token
       AND p.deleted_at IS NULL
       AND (ps.expires_at IS NULL OR ps.expires_at > (now() AT TIME ZONE 'UTC'))
  )
    AND b.deleted_at IS NULL
  ORDER BY b.position;
$$;

CREATE OR REPLACE FUNCTION public.share_get_permission(p_token text)
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT ps.permission
    FROM page_shares ps
    JOIN pages p ON p.id = ps.page_id
   WHERE ps.token = p_token
     AND p.deleted_at IS NULL
     AND (ps.expires_at IS NULL OR ps.expires_at > (now() AT TIME ZONE 'UTC'));
$$;

CREATE OR REPLACE FUNCTION public.share_get_image(p_token text, p_image_id text)
RETURNS images
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT i.* FROM images i
  WHERE i.id = p_image_id
    AND i.page_id = (
      SELECT ps.page_id
        FROM page_shares ps
        JOIN pages p ON p.id = ps.page_id
       WHERE ps.token = p_token
         AND p.deleted_at IS NULL
         AND (ps.expires_at IS NULL OR ps.expires_at > (now() AT TIME ZONE 'UTC'))
    );
$$;

CREATE OR REPLACE FUNCTION public.share_upsert_block(
  p_token text, p_block_id text, p_parent_id text, p_position text,
  p_type text, p_content text, p_props jsonb
) RETURNS SETOF blocks
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_page_id text; v_perm text; v_ws text;
BEGIN
  SELECT page_id, permission INTO v_page_id, v_perm
    FROM page_shares
   WHERE token = p_token
     AND (expires_at IS NULL OR expires_at > (now() AT TIME ZONE 'UTC'));
  IF v_page_id IS NULL THEN RAISE EXCEPTION 'invalid share' USING ERRCODE = 'P0002'; END IF;
  IF v_perm <> 'edit' THEN RAISE EXCEPTION 'read-only share' USING ERRCODE = '42501'; END IF;
  SELECT workspace_id INTO v_ws FROM pages WHERE id = v_page_id AND deleted_at IS NULL;
  IF v_ws IS NULL THEN RAISE EXCEPTION 'invalid share' USING ERRCODE = 'P0002'; END IF;
  RETURN QUERY
    INSERT INTO blocks (id, page_id, workspace_id, parent_id, position, type, content, props, updated_by, created_at, updated_at)
    VALUES (p_block_id, v_page_id, v_ws, p_parent_id, p_position, p_type, p_content, coalesce(p_props, '{}'::jsonb), NULL, (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'))
    ON CONFLICT (id) DO UPDATE
      SET parent_id = EXCLUDED.parent_id, position = EXCLUDED.position, type = EXCLUDED.type,
          content = EXCLUDED.content, props = EXCLUDED.props, version = blocks.version + 1,
          updated_at = (now() AT TIME ZONE 'UTC')
      WHERE blocks.page_id = v_page_id
    RETURNING *;
END;
$$;

CREATE OR REPLACE FUNCTION public.share_delete_block(p_token text, p_block_id text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_page_id text; v_perm text;
BEGIN
  SELECT page_id, permission INTO v_page_id, v_perm
    FROM page_shares
   WHERE token = p_token
     AND (expires_at IS NULL OR expires_at > (now() AT TIME ZONE 'UTC'));
  IF v_page_id IS NULL THEN RAISE EXCEPTION 'invalid share' USING ERRCODE = 'P0002'; END IF;
  IF v_perm <> 'edit' THEN RAISE EXCEPTION 'read-only share' USING ERRCODE = '42501'; END IF;
  IF NOT EXISTS (SELECT 1 FROM pages WHERE id = v_page_id AND deleted_at IS NULL) THEN
    RAISE EXCEPTION 'invalid share' USING ERRCODE = 'P0002';
  END IF;
  UPDATE blocks SET deleted_at = (now() AT TIME ZONE 'UTC'), updated_at = (now() AT TIME ZONE 'UTC'), version = version + 1
   WHERE id = p_block_id AND page_id = v_page_id AND deleted_at IS NULL;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.share_get_page(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.share_get_blocks(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.share_get_permission(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.share_get_image(text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.share_upsert_block(text, text, text, text, text, text, jsonb) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.share_delete_block(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.share_get_page(text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.share_get_blocks(text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.share_get_permission(text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.share_get_image(text, text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.share_upsert_block(text, text, text, text, text, text, jsonb) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.share_delete_block(text, text) TO notion_test_user;


-- 8) Scoped API tokens (v1 public REST API).
--    Members may SELECT only their own tokens; workspace owners/admins may SELECT
--    all tokens in the workspace. INSERT and UPDATE (revocation) are permitted only
--    for the token owner or a workspace owner/admin. Hard DELETE is not permitted
--    for the runtime app role (tokens are revoked in place).
--    Pre-identity request authentication resolves a token by SHA-256 hash strictly
--    through the SECURITY DEFINER function verify_api_token(text), and throttled
--    last_used_at updates go through touch_api_token(text) (at most 1 write/min).
ALTER TABLE api_tokens ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE ON api_tokens TO notion_test_user;
REVOKE DELETE ON api_tokens FROM notion_test_user;

DROP POLICY IF EXISTS api_token_select ON api_tokens;
DROP POLICY IF EXISTS api_token_insert ON api_tokens;
DROP POLICY IF EXISTS api_token_update ON api_tokens;
DROP POLICY IF EXISTS api_token_delete ON api_tokens;

CREATE POLICY api_token_select ON api_tokens FOR SELECT
  USING (
    (workspace_id IN (SELECT public.my_workspace_ids())
      AND created_by = current_setting('app.user_id', true))
    OR public.can_manage_members(workspace_id)
  );

CREATE POLICY api_token_insert ON api_tokens FOR INSERT
  WITH CHECK (
    workspace_id IN (SELECT public.my_workspace_ids())
    AND (
      created_by = current_setting('app.user_id', true)
      OR public.can_manage_members(workspace_id)
    )
  );

CREATE POLICY api_token_update ON api_tokens FOR UPDATE
  USING (
    (workspace_id IN (SELECT public.my_workspace_ids())
      AND created_by = current_setting('app.user_id', true))
    OR public.can_manage_members(workspace_id)
  )
  WITH CHECK (
    (workspace_id IN (SELECT public.my_workspace_ids())
      AND created_by = current_setting('app.user_id', true))
    OR public.can_manage_members(workspace_id)
  );

CREATE OR REPLACE FUNCTION public.verify_api_token(p_hash text)
RETURNS TABLE (
  id           text,
  user_id      text,
  workspace_id text,
  scopes       text[],
  expires_at   timestamptz,
  revoked_at   timestamptz,
  token_hash   text
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT t.id, t.created_by AS user_id, t.workspace_id, t.scopes, t.expires_at, t.revoked_at, t.token_hash
  FROM public.api_tokens t
  WHERE t.token_hash = p_hash
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.touch_api_token(p_id text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_updated integer;
BEGIN
  UPDATE public.api_tokens
     SET last_used_at = now()
   WHERE id = p_id
     AND (last_used_at < now() - interval '1 minute' OR last_used_at IS NULL);
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated > 0;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.verify_api_token(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.touch_api_token(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.verify_api_token(text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.touch_api_token(text) TO notion_test_user;


-- 8) Teamspaces, private pages, and invite/member helpers (Stream S7).
--    Privacy invariant: private pages (visibility = 'private') are visible ONLY to
--    their creator (created_by = app.user_id). Workspace owners are NOT exempted.
--    Teamspace pages (visibility = 'teamspace') are visible ONLY to teamspace members.
--    Workspace pages (visibility = 'workspace', legacy default) remain visible to all
--    workspace members. Anonymous share SECURITY DEFINER functions above are unchanged.

GRANT SELECT, INSERT, UPDATE, DELETE ON teamspaces, teamspace_members TO notion_test_user;

ALTER TABLE teamspaces        ENABLE ROW LEVEL SECURITY;
ALTER TABLE teamspace_members ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.my_teamspace_role(p_teamspace_id text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT role FROM public.teamspace_members
  WHERE teamspace_id = p_teamspace_id
    AND user_id = current_setting('app.user_id', true)
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.teamspace_workspace_id(p_teamspace_id text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT workspace_id FROM public.teamspaces
  WHERE id = p_teamspace_id
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.can_manage_teamspace(p_teamspace_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(public.can_manage_members(public.teamspace_workspace_id(p_teamspace_id)), false)
      OR COALESCE(public.my_teamspace_role(p_teamspace_id) = 'owner', false);
$$;

-- True page count in a teamspace for admin delete guard (cannot be bypassed by RLS hiding pages
-- from an admin who is not a member of that teamspace).
CREATE OR REPLACE FUNCTION public.teamspace_page_count(p_teamspace_id text) RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT CASE
    WHEN public.can_manage_members(public.teamspace_workspace_id(p_teamspace_id)) THEN
      (SELECT count(*)::integer FROM public.pages WHERE teamspace_id = p_teamspace_id AND deleted_at IS NULL)
    ELSE -1
  END;
$$;

-- Core page read visibility check:
--   - Caller must be a member of p_workspace_id.
--   - 'private': ONLY created_by = app.user_id (owners are NOT exempted).
--   - 'teamspace': ONLY members of p_teamspace_id.
--   - 'workspace': all members of p_workspace_id (legacy default).
--   - Anything else: false (fail closed).
CREATE OR REPLACE FUNCTION public.can_read_page(
  p_workspace_id text,
  p_teamspace_id text,
  p_visibility text,
  p_created_by text
) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT public.my_role(p_workspace_id) IS NOT NULL
    AND CASE p_visibility
      WHEN 'private' THEN
        p_created_by IS NOT NULL
        AND p_created_by = current_setting('app.user_id', true)
      WHEN 'teamspace' THEN
        p_teamspace_id IS NOT NULL
        AND public.my_teamspace_role(p_teamspace_id) IS NOT NULL
      WHEN 'workspace' THEN
        true
      ELSE
        false
    END;
$$;

-- Core page write check: combines workspace content-write capability with can_read_page,
-- and for teamspace pages additionally requires teamspace owner/editor or workspace admin+.
CREATE OR REPLACE FUNCTION public.can_write_page(
  p_workspace_id text,
  p_teamspace_id text,
  p_visibility text,
  p_created_by text
) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT public.can_write_content(p_workspace_id)
    AND public.can_read_page(p_workspace_id, p_teamspace_id, p_visibility, p_created_by)
    AND CASE p_visibility
      WHEN 'teamspace' THEN
        public.can_manage_members(p_workspace_id)
        OR COALESCE(public.my_teamspace_role(p_teamspace_id) IN ('owner', 'editor'), false)
      ELSE
        true
    END;
$$;

-- Non-recursive page lookup helpers for blocks and images policies.
CREATE OR REPLACE FUNCTION public.can_read_page_by_id(p_page_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.pages p
    WHERE p.id = p_page_id
      AND public.can_read_page(p.workspace_id, p.teamspace_id, p.visibility, p.created_by)
  );
$$;

CREATE OR REPLACE FUNCTION public.can_write_page_by_id(p_page_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.pages p
    WHERE p.id = p_page_id
      AND public.can_write_page(p.workspace_id, p.teamspace_id, p.visibility, p.created_by)
  );
$$;

-- Composite page + workspace helpers for blocks and images policies: verify that
-- (page_id, workspace_id) matches the pages row so a client-supplied workspace_id
-- can never mismatch the page's real workspace.
CREATE OR REPLACE FUNCTION public.can_read_page_in_workspace(p_page_id text, p_workspace_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.pages p
    WHERE p.id = p_page_id
      AND p.workspace_id = p_workspace_id
      AND public.can_read_page(p.workspace_id, p.teamspace_id, p.visibility, p.created_by)
  );
$$;

CREATE OR REPLACE FUNCTION public.can_write_page_in_workspace(p_page_id text, p_workspace_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.pages p
    WHERE p.id = p_page_id
      AND p.workspace_id = p_workspace_id
      AND public.can_write_page(p.workspace_id, p.teamspace_id, p.visibility, p.created_by)
  );
$$;

REVOKE EXECUTE ON FUNCTION public.my_teamspace_role(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.teamspace_workspace_id(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.can_manage_teamspace(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.teamspace_page_count(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.can_read_page(text, text, text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.can_write_page(text, text, text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.can_read_page_by_id(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.can_write_page_by_id(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.can_read_page_in_workspace(text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.can_write_page_in_workspace(text, text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.my_teamspace_role(text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.teamspace_workspace_id(text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.can_manage_teamspace(text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.teamspace_page_count(text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.can_read_page(text, text, text, text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.can_write_page(text, text, text, text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.can_read_page_by_id(text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.can_write_page_by_id(text) TO notion_test_user;

-- Sharing rights on a page (audit run-6, owner decision 2026-12-20): an editor grant allows editing only. Managing a
-- PRIVATE page's sharing (grants, share link, guest invites) stays with its creator; every other page keeps the old
-- rule (page-level write). Evaluated as the session user (app.user_id), like can_write_page_by_id.
CREATE OR REPLACE FUNCTION public.can_manage_page_share(p_page_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT public.can_write_page_by_id(p_page_id)
     AND NOT EXISTS (
       SELECT 1 FROM public.pages p
        WHERE p.id = p_page_id
          AND p.visibility = 'private'
          AND p.created_by IS DISTINCT FROM current_setting('app.user_id', true)
     );
$$;
REVOKE EXECUTE ON FUNCTION public.can_manage_page_share(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.can_manage_page_share(text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.can_read_page_in_workspace(text, text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.can_write_page_in_workspace(text, text) TO notion_test_user;

-- Teamspace & teamspace_members policies.
DROP POLICY IF EXISTS teamspace_select        ON teamspaces;
DROP POLICY IF EXISTS teamspace_insert        ON teamspaces;
DROP POLICY IF EXISTS teamspace_update        ON teamspaces;
DROP POLICY IF EXISTS teamspace_delete        ON teamspaces;
DROP POLICY IF EXISTS teamspace_member_select ON teamspace_members;
DROP POLICY IF EXISTS teamspace_member_insert ON teamspace_members;
DROP POLICY IF EXISTS teamspace_member_update ON teamspace_members;
DROP POLICY IF EXISTS teamspace_member_delete ON teamspace_members;

CREATE POLICY teamspace_select ON teamspaces FOR SELECT
  USING (workspace_id IN (SELECT public.my_workspace_ids()));
CREATE POLICY teamspace_insert ON teamspaces FOR INSERT
  WITH CHECK (public.can_manage_members(workspace_id));
CREATE POLICY teamspace_update ON teamspaces FOR UPDATE
  USING (public.can_manage_members(workspace_id))
  WITH CHECK (public.can_manage_members(workspace_id));
CREATE POLICY teamspace_delete ON teamspaces FOR DELETE
  USING (public.can_manage_members(workspace_id));

CREATE POLICY teamspace_member_select ON teamspace_members FOR SELECT
  USING (user_id = current_setting('app.user_id', true)
         OR public.teamspace_workspace_id(teamspace_id) IN (SELECT public.my_workspace_ids()));
CREATE POLICY teamspace_member_insert ON teamspace_members FOR INSERT
  WITH CHECK (public.can_manage_teamspace(teamspace_id));
CREATE POLICY teamspace_member_update ON teamspace_members FOR UPDATE
  USING (public.can_manage_teamspace(teamspace_id))
  WITH CHECK (public.can_manage_teamspace(teamspace_id));
CREATE POLICY teamspace_member_delete ON teamspace_members FOR DELETE
  USING (public.can_manage_teamspace(teamspace_id) OR user_id = current_setting('app.user_id', true));

-- Direct writes to workspace_members remain revoked for the app role; enforce all
-- role-change, removal, and leave invariants inside SECURITY DEFINER functions that
-- lock the workspace's owner rows FOR UPDATE so concurrent calls serialize.
DROP POLICY IF EXISTS member_insert ON workspace_members;
DROP POLICY IF EXISTS member_update ON workspace_members;
DROP POLICY IF EXISTS member_delete ON workspace_members;
REVOKE INSERT, UPDATE, DELETE ON workspace_members FROM notion_test_user;

CREATE OR REPLACE FUNCTION public.update_workspace_member_role(
  p_workspace_id   text,
  p_target_user_id text,
  p_new_role       text
) RETURNS SETOF workspace_members
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller      text := current_setting('app.user_id', true);
  v_caller_role "Role";
  v_target_role "Role";
  v_owner_count integer;
BEGIN
  IF v_caller IS NULL OR v_caller = '' THEN
    RAISE EXCEPTION 'missing identity' USING ERRCODE = '42501';
  END IF;
  IF p_new_role IS NULL OR p_new_role NOT IN ('owner', 'admin', 'editor', 'commenter', 'viewer') THEN
    RAISE EXCEPTION 'invalid role' USING ERRCODE = '42501';
  END IF;

  SELECT role INTO v_caller_role
    FROM public.workspace_members
   WHERE workspace_id = p_workspace_id
     AND user_id = v_caller;
  IF v_caller_role IS NULL THEN
    RAISE EXCEPTION 'not a workspace member' USING ERRCODE = 'P0002';
  END IF;
  IF v_caller_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF p_new_role = 'owner' AND v_caller_role <> 'owner' THEN
    RAISE EXCEPTION 'only owner may grant owner' USING ERRCODE = '42501';
  END IF;

  -- Lock all owner rows for this workspace in deterministic order so concurrent
  -- demotions/removals serialize and can never leave a workspace without an owner.
  PERFORM 1 FROM public.workspace_members
   WHERE workspace_id = p_workspace_id
     AND role = 'owner'
   ORDER BY user_id
   FOR UPDATE;

  SELECT role INTO v_target_role
    FROM public.workspace_members
   WHERE workspace_id = p_workspace_id
     AND user_id = p_target_user_id
   FOR UPDATE;
  IF v_target_role IS NULL THEN
    RAISE EXCEPTION 'member not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_target_role = 'owner' AND v_caller_role <> 'owner' THEN
    RAISE EXCEPTION 'admin cannot modify owner' USING ERRCODE = '42501';
  END IF;
  IF v_target_role = 'owner' AND p_new_role <> 'owner' THEN
    SELECT count(*)::integer INTO v_owner_count
      FROM public.workspace_members
     WHERE workspace_id = p_workspace_id
       AND role = 'owner';
    IF v_owner_count <= 1 THEN
      RAISE EXCEPTION 'cannot demote last owner' USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN QUERY
    UPDATE public.workspace_members
       SET role = p_new_role::"Role"
     WHERE workspace_id = p_workspace_id
       AND user_id = p_target_user_id
     RETURNING *;
END;
$$;

CREATE OR REPLACE FUNCTION public.remove_workspace_member(
  p_workspace_id   text,
  p_target_user_id text
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller      text := current_setting('app.user_id', true);
  v_caller_role "Role";
  v_target_role "Role";
  v_owner_count integer;
BEGIN
  IF v_caller IS NULL OR v_caller = '' THEN
    RAISE EXCEPTION 'missing identity' USING ERRCODE = '42501';
  END IF;

  SELECT role INTO v_caller_role
    FROM public.workspace_members
   WHERE workspace_id = p_workspace_id
     AND user_id = v_caller;
  IF v_caller_role IS NULL THEN
    RAISE EXCEPTION 'not a workspace member' USING ERRCODE = 'P0002';
  END IF;
  IF v_caller_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;

  PERFORM 1 FROM public.workspace_members
   WHERE workspace_id = p_workspace_id
     AND role = 'owner'
   ORDER BY user_id
   FOR UPDATE;

  SELECT role INTO v_target_role
    FROM public.workspace_members
   WHERE workspace_id = p_workspace_id
     AND user_id = p_target_user_id
   FOR UPDATE;
  IF v_target_role IS NULL THEN
    RAISE EXCEPTION 'member not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_target_role = 'owner' AND v_caller_role <> 'owner' THEN
    RAISE EXCEPTION 'admin cannot remove owner' USING ERRCODE = '42501';
  END IF;
  IF v_target_role = 'owner' THEN
    SELECT count(*)::integer INTO v_owner_count
      FROM public.workspace_members
     WHERE workspace_id = p_workspace_id
       AND role = 'owner';
    IF v_owner_count <= 1 THEN
      RAISE EXCEPTION 'cannot remove last owner' USING ERRCODE = '42501';
    END IF;
  END IF;

  DELETE FROM public.teamspace_members tm
   USING public.teamspaces ts
   WHERE tm.teamspace_id = ts.id
     AND ts.workspace_id = p_workspace_id
     AND tm.user_id = p_target_user_id;

  DELETE FROM public.workspace_members
   WHERE workspace_id = p_workspace_id
     AND user_id = p_target_user_id;

  RETURN v_target_role::text;
END;
$$;

CREATE OR REPLACE FUNCTION public.leave_workspace(
  p_workspace_id text
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller      text := current_setting('app.user_id', true);
  v_caller_role "Role";
  v_owner_count integer;
BEGIN
  IF v_caller IS NULL OR v_caller = '' THEN
    RAISE EXCEPTION 'missing identity' USING ERRCODE = '42501';
  END IF;

  PERFORM 1 FROM public.workspace_members
   WHERE workspace_id = p_workspace_id
     AND role = 'owner'
   ORDER BY user_id
   FOR UPDATE;

  SELECT role INTO v_caller_role
    FROM public.workspace_members
   WHERE workspace_id = p_workspace_id
     AND user_id = v_caller
   FOR UPDATE;
  IF v_caller_role IS NULL THEN
    RAISE EXCEPTION 'not a workspace member' USING ERRCODE = 'P0002';
  END IF;
  IF v_caller_role = 'owner' THEN
    SELECT count(*)::integer INTO v_owner_count
      FROM public.workspace_members
     WHERE workspace_id = p_workspace_id
       AND role = 'owner';
    IF v_owner_count <= 1 THEN
      RAISE EXCEPTION 'last owner cannot leave' USING ERRCODE = '42501';
    END IF;
  END IF;

  DELETE FROM public.teamspace_members tm
   USING public.teamspaces ts
   WHERE tm.teamspace_id = ts.id
     AND ts.workspace_id = p_workspace_id
     AND tm.user_id = v_caller;

  DELETE FROM public.workspace_members
   WHERE workspace_id = p_workspace_id
     AND user_id = v_caller;

  RETURN v_caller_role::text;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.update_workspace_member_role(text, text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.remove_workspace_member(text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.leave_workspace(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.update_workspace_member_role(text, text, text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.remove_workspace_member(text, text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.leave_workspace(text) TO notion_test_user;

-- Replace pages, blocks, and images policies to enforce can_read_page / can_write_page.
DROP POLICY IF EXISTS page_select  ON pages;
DROP POLICY IF EXISTS page_insert  ON pages;
DROP POLICY IF EXISTS page_update  ON pages;
DROP POLICY IF EXISTS page_delete  ON pages;
DROP POLICY IF EXISTS block_select ON blocks;
DROP POLICY IF EXISTS block_insert ON blocks;
DROP POLICY IF EXISTS block_update ON blocks;
DROP POLICY IF EXISTS block_delete ON blocks;
DROP POLICY IF EXISTS image_select ON images;
DROP POLICY IF EXISTS image_insert ON images;
DROP POLICY IF EXISTS image_update ON images;
DROP POLICY IF EXISTS image_delete ON images;

CREATE POLICY page_select ON pages FOR SELECT
  USING (public.can_read_page(workspace_id, teamspace_id, visibility, created_by));
CREATE POLICY page_insert ON pages FOR INSERT
  WITH CHECK (public.can_write_page(workspace_id, teamspace_id, visibility, created_by));
CREATE POLICY page_update ON pages FOR UPDATE
  USING (public.can_write_page(workspace_id, teamspace_id, visibility, created_by))
  WITH CHECK (public.can_write_page(workspace_id, teamspace_id, visibility, created_by));
CREATE POLICY page_delete ON pages FOR DELETE
  USING (public.can_write_page(workspace_id, teamspace_id, visibility, created_by));

CREATE POLICY block_select ON blocks FOR SELECT
  USING (workspace_id IN (SELECT public.my_workspace_ids()) AND public.can_read_page_in_workspace(page_id, workspace_id));
CREATE POLICY block_insert ON blocks FOR INSERT
  WITH CHECK (public.can_write_content(workspace_id) AND public.can_write_page_in_workspace(page_id, workspace_id));
CREATE POLICY block_update ON blocks FOR UPDATE
  USING (public.can_write_content(workspace_id) AND public.can_write_page_in_workspace(page_id, workspace_id))
  WITH CHECK (public.can_write_content(workspace_id) AND public.can_write_page_in_workspace(page_id, workspace_id));
CREATE POLICY block_delete ON blocks FOR DELETE
  USING (public.can_write_content(workspace_id) AND public.can_write_page_in_workspace(page_id, workspace_id));

CREATE POLICY image_select ON images FOR SELECT
  USING (workspace_id IN (SELECT public.my_workspace_ids()) AND public.can_read_page_in_workspace(page_id, workspace_id));
CREATE POLICY image_insert ON images FOR INSERT
  WITH CHECK (public.can_write_content(workspace_id) AND public.can_write_page_in_workspace(page_id, workspace_id));
CREATE POLICY image_update ON images FOR UPDATE
  USING (public.can_write_content(workspace_id) AND public.can_write_page_in_workspace(page_id, workspace_id))
  WITH CHECK (public.can_write_content(workspace_id) AND public.can_write_page_in_workspace(page_id, workspace_id));
CREATE POLICY image_delete ON images FOR DELETE
  USING (public.can_write_content(workspace_id) AND public.can_write_page_in_workspace(page_id, workspace_id));

-- Harden accept_workspace_invite with FOR UPDATE for atomic single-use acceptance.
CREATE OR REPLACE FUNCTION public.accept_workspace_invite(p_user_id text, p_token text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_email   text;
  v_id      text;
  v_ws      text;
  v_role    "Role";
BEGIN
  SELECT email INTO v_email FROM users WHERE id = p_user_id;
  IF v_email IS NULL THEN
    RAISE EXCEPTION 'user not found' USING ERRCODE = 'P0002';
  END IF;

  SELECT id, workspace_id, role INTO v_id, v_ws, v_role
    FROM invites
   WHERE token = p_token
     AND kind = 'workspace'
     AND accepted_at IS NULL
     AND declined_at IS NULL
     AND expires_at > (now() AT TIME ZONE 'UTC')
     AND lower(email) = lower(v_email)
   FOR UPDATE;
  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'invalid or expired invite' USING ERRCODE = 'P0002';
  END IF;

  UPDATE invites SET accepted_at = (now() AT TIME ZONE 'UTC') WHERE id = v_id AND accepted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'invalid or expired invite' USING ERRCODE = 'P0002';
  END IF;

  INSERT INTO workspace_members (workspace_id, user_id, role)
  VALUES (v_ws, p_user_id, v_role)
  ON CONFLICT (workspace_id, user_id) DO NOTHING;

  -- Gap 9: the invite's in-app notification is resolved with it.
  DELETE FROM notifications WHERE invite_id = v_id;

  RETURN v_ws;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.accept_workspace_invite(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.accept_workspace_invite(text, text) TO notion_test_user;

-- Anonymous invite preview (callable by auth role): returns workspace name, role, email, and
-- optional invitee name ONLY for valid, unexpired, unaccepted tokens.
-- For kind = 'account', workspace_name is empty so the issuing workspace is never revealed.
DROP FUNCTION IF EXISTS public.preview_workspace_invite(text);
CREATE OR REPLACE FUNCTION public.preview_workspace_invite(p_token text)
RETURNS TABLE(workspace_name text, role text, email text, invitee_name text, expires_at timestamp(3), kind text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT CASE WHEN i.kind = 'account' THEN '' ELSE w.name END AS workspace_name,
         i.role::text AS role,
         i.email,
         i.name AS invitee_name,
         i.expires_at,
         i.kind
    FROM invites i
    JOIN workspaces w ON w.id = i.workspace_id
   WHERE i.token = p_token
     AND i.accepted_at IS NULL
     AND i.declined_at IS NULL
     AND i.expires_at > (now() AT TIME ZONE 'UTC')
   LIMIT 1;
$$;
REVOKE EXECUTE ON FUNCTION public.preview_workspace_invite(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.preview_workspace_invite(text) TO notion_auth_user, notion_test_user;

-- Atomic single-use invite acceptance + account creation (callable by auth role only).
-- Locks the invite row FOR UPDATE so two concurrent accepts yield exactly one winner.
-- Uses the invite's email as the account email; if an account with that email already exists,
-- raises unique_violation (23505) without consuming the invite so the user can sign in and accept.
-- For kind = 'account', creates the user's own personal workspace via bootstrap_user_workspace
-- with role 'owner' and adds NO membership to the issuing workspace.
DROP FUNCTION IF EXISTS public.claim_invite_and_create_user(text, text, text);
CREATE OR REPLACE FUNCTION public.claim_invite_and_create_user(
  p_token text,
  p_name text,
  p_password_hash text
)
RETURNS TABLE(
  user_id text,
  email text,
  name text,
  workspace_id text,
  role text,
  invite_id text,
  kind text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_invite_id text;
  v_ws        text;
  v_email     text;
  v_role      "Role";
  v_kind      text;
  v_user_id   text;
  v_out_ws    text;
  v_out_role  text;
BEGIN
  SELECT i.id, i.workspace_id, i.email, i.role, i.kind
    INTO v_invite_id, v_ws, v_email, v_role, v_kind
    FROM invites i
   WHERE i.token = p_token
     AND i.accepted_at IS NULL
     AND i.declined_at IS NULL
     AND i.expires_at > (now() AT TIME ZONE 'UTC')
   FOR UPDATE;

  IF v_invite_id IS NULL THEN
    RAISE EXCEPTION 'invalid_invite' USING ERRCODE = 'P0002';
  END IF;

  IF EXISTS (SELECT 1 FROM users u WHERE lower(u.email) = lower(v_email)) THEN
    -- An account invite must never reveal that the address already has an account.
    IF v_kind = 'account' THEN
      RAISE EXCEPTION 'invalid_invite' USING ERRCODE = 'P0002';
    END IF;
    RAISE EXCEPTION 'account_exists' USING ERRCODE = '23505';
  END IF;

  UPDATE invites
     SET accepted_at = (now() AT TIME ZONE 'UTC')
   WHERE id = v_invite_id AND accepted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'invalid_invite' USING ERRCODE = 'P0002';
  END IF;

  v_user_id := gen_random_uuid()::text;
  INSERT INTO users (id, email, password_hash, name, must_change_password, created_at)
  VALUES (v_user_id, lower(trim(v_email)), p_password_hash, p_name, false, (now() AT TIME ZONE 'UTC'));

  IF v_kind = 'account' THEN
    v_out_ws := public.bootstrap_user_workspace(v_user_id, p_name);
    v_out_role := 'owner';
  ELSE
    INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
    VALUES (v_ws, v_user_id, v_role, (now() AT TIME ZONE 'UTC'))
    ON CONFLICT (workspace_id, user_id) DO NOTHING;
    v_out_ws := v_ws;
    v_out_role := v_role::text;
  END IF;

  RETURN QUERY SELECT v_user_id, lower(trim(v_email)), p_name, v_out_ws, v_out_role, v_invite_id, v_kind;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.claim_invite_and_create_user(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.claim_invite_and_create_user(text, text, text) TO notion_auth_user;


-- 8) Databases core engine (databases, database_properties, database_row_values, idempotency_keys).
--    Tenant-owned database tables follow the same workspace role rules as pages/blocks:
--    members read (my_workspace_ids), content writers (owner/admin/editor via can_write_content) write.
--    idempotency_keys is scoped strictly to the owning user (app.user_id).
GRANT SELECT, INSERT, UPDATE, DELETE
  ON databases, database_properties, database_row_values, idempotency_keys
  TO notion_test_user;

ALTER TABLE databases           ENABLE ROW LEVEL SECURITY;
ALTER TABLE database_properties ENABLE ROW LEVEL SECURITY;
ALTER TABLE database_row_values ENABLE ROW LEVEL SECURITY;
ALTER TABLE idempotency_keys    ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS database_select           ON databases;
DROP POLICY IF EXISTS database_insert           ON databases;
DROP POLICY IF EXISTS database_update           ON databases;
DROP POLICY IF EXISTS database_delete           ON databases;
DROP POLICY IF EXISTS database_property_select  ON database_properties;
DROP POLICY IF EXISTS database_property_insert  ON database_properties;
DROP POLICY IF EXISTS database_property_update  ON database_properties;
DROP POLICY IF EXISTS database_property_delete  ON database_properties;
DROP POLICY IF EXISTS database_row_value_select ON database_row_values;
DROP POLICY IF EXISTS database_row_value_insert ON database_row_values;
DROP POLICY IF EXISTS database_row_value_update ON database_row_values;
DROP POLICY IF EXISTS database_row_value_delete ON database_row_values;
DROP POLICY IF EXISTS idempotency_key_select    ON idempotency_keys;
DROP POLICY IF EXISTS idempotency_key_insert    ON idempotency_keys;
DROP POLICY IF EXISTS idempotency_key_update    ON idempotency_keys;
DROP POLICY IF EXISTS idempotency_key_delete    ON idempotency_keys;

CREATE POLICY database_select ON databases FOR SELECT
  USING (public.can_read_page_in_workspace(page_id, workspace_id));
CREATE POLICY database_insert ON databases FOR INSERT
  WITH CHECK (public.can_write_page_in_workspace(page_id, workspace_id));
CREATE POLICY database_update ON databases FOR UPDATE
  USING (public.can_write_page_in_workspace(page_id, workspace_id))
  WITH CHECK (public.can_write_page_in_workspace(page_id, workspace_id));
CREATE POLICY database_delete ON databases FOR DELETE
  USING (public.can_write_page_in_workspace(page_id, workspace_id));

CREATE POLICY database_property_select ON database_properties FOR SELECT
  USING (workspace_id IN (SELECT public.my_workspace_ids()));
CREATE POLICY database_property_insert ON database_properties FOR INSERT
  WITH CHECK (public.can_write_content(workspace_id));
CREATE POLICY database_property_update ON database_properties FOR UPDATE
  USING (public.can_write_content(workspace_id))
  WITH CHECK (public.can_write_content(workspace_id));
CREATE POLICY database_property_delete ON database_properties FOR DELETE
  USING (public.can_write_content(workspace_id));

CREATE POLICY database_row_value_select ON database_row_values FOR SELECT
  USING (public.can_read_page_in_workspace(page_id, workspace_id));
CREATE POLICY database_row_value_insert ON database_row_values FOR INSERT
  WITH CHECK (public.can_write_page_in_workspace(page_id, workspace_id));
CREATE POLICY database_row_value_update ON database_row_values FOR UPDATE
  USING (public.can_write_page_in_workspace(page_id, workspace_id))
  WITH CHECK (public.can_write_page_in_workspace(page_id, workspace_id));
CREATE POLICY database_row_value_delete ON database_row_values FOR DELETE
  USING (public.can_write_page_in_workspace(page_id, workspace_id));

CREATE POLICY idempotency_key_select ON idempotency_keys FOR SELECT
  USING (user_id = current_setting('app.user_id', true));
CREATE POLICY idempotency_key_insert ON idempotency_keys FOR INSERT
  WITH CHECK (user_id = current_setting('app.user_id', true));
CREATE POLICY idempotency_key_update ON idempotency_keys FOR UPDATE
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
CREATE POLICY idempotency_key_delete ON idempotency_keys FOR DELETE
  USING (user_id = current_setting('app.user_id', true));

-- Prune expired idempotency keys (default 10-minute window).
CREATE OR REPLACE FUNCTION public.prune_idempotency_keys(p_max_age interval DEFAULT interval '10 minutes')
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_count integer;
BEGIN
  DELETE FROM public.idempotency_keys
  WHERE created_at < (now() AT TIME ZONE 'UTC') - p_max_age;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.prune_idempotency_keys(interval) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.prune_idempotency_keys(interval) TO notion_test_user;


-- 8) Comments and notifications.
--    comments: readable by members who can read the target page (via can_read_comment_page,
--    which currently checks workspace membership and is the single hook for future teamspace
--    privacy); insertable by owner/admin/editor/commenter with author_id = caller; updatable
--    by the author (when still commenter+) or editor+ (for resolve/reopen; admin+ for soft
--    delete; author-only body edit and admin+ soft-delete are also enforced in the service).
--    No hard DELETE grant for the app role (soft delete only; page deletion still cascades
--    via owner-privileged FK trigger).
--    notifications: readable and updatable (mark read) ONLY by the recipient; insertable by
--    a commenter+ acting as actor_id for any workspace member recipient (no RETURNING on insert).
ALTER TABLE comments      ENABLE ROW LEVEL SECURITY;
ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.can_read_comment_page(p_workspace_id text, p_page_id text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT public.can_read_page_in_workspace(p_page_id, p_workspace_id);
$$;

CREATE OR REPLACE FUNCTION public.can_comment(p_workspace_id text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(public.my_role(p_workspace_id) IN ('owner', 'admin', 'editor', 'commenter'), false);
$$;

CREATE OR REPLACE FUNCTION public.is_workspace_member(p_workspace_id text, p_user_id text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.workspace_members
    WHERE workspace_id = p_workspace_id
      AND user_id = p_user_id
  );
$$;

REVOKE EXECUTE ON FUNCTION public.can_read_comment_page(text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.can_comment(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.is_workspace_member(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.can_read_comment_page(text, text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.can_comment(text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.is_workspace_member(text, text) TO notion_test_user;

DROP POLICY IF EXISTS comment_select ON comments;
DROP POLICY IF EXISTS comment_insert ON comments;
DROP POLICY IF EXISTS comment_update ON comments;

CREATE POLICY comment_select ON comments FOR SELECT
  USING (public.can_read_comment_page(workspace_id, page_id));

CREATE POLICY comment_insert ON comments FOR INSERT
  WITH CHECK (
    public.can_read_comment_page(workspace_id, page_id)
    AND public.can_comment(workspace_id)
    AND author_id = current_setting('app.user_id', true)
  );

CREATE POLICY comment_update ON comments FOR UPDATE
  USING (
    public.can_read_comment_page(workspace_id, page_id)
    AND (
      (author_id = current_setting('app.user_id', true) AND public.can_comment(workspace_id))
      OR public.can_write_content(workspace_id)
    )
  )
  WITH CHECK (
    public.can_read_comment_page(workspace_id, page_id)
    AND (
      (author_id = current_setting('app.user_id', true) AND public.can_comment(workspace_id))
      OR public.can_write_content(workspace_id)
    )
  );

REVOKE DELETE ON comments FROM notion_test_user;

DROP POLICY IF EXISTS notification_select ON notifications;
DROP POLICY IF EXISTS notification_insert ON notifications;
DROP POLICY IF EXISTS notification_update ON notifications;

CREATE POLICY notification_select ON notifications FOR SELECT
  USING (user_id = current_setting('app.user_id', true));

CREATE POLICY notification_insert ON notifications FOR INSERT
  WITH CHECK (
    actor_id = current_setting('app.user_id', true)
    AND public.can_comment(workspace_id)
    AND public.is_workspace_member(workspace_id, user_id)
  );

CREATE POLICY notification_update ON notifications FOR UPDATE
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

REVOKE DELETE ON notifications FROM notion_test_user;



-- 9) Database views (Stream S12).
--    Follows the same workspace role rules as databases/properties/row values:
--    members read (my_workspace_ids), content writers (owner/admin/editor via can_write_content) write.
GRANT SELECT, INSERT, UPDATE, DELETE
  ON database_views
  TO notion_test_user;

ALTER TABLE database_views ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS database_view_select ON database_views;
DROP POLICY IF EXISTS database_view_insert ON database_views;
DROP POLICY IF EXISTS database_view_update ON database_views;
DROP POLICY IF EXISTS database_view_delete ON database_views;

CREATE POLICY database_view_select ON database_views FOR SELECT
  USING (workspace_id IN (SELECT public.my_workspace_ids()));
CREATE POLICY database_view_insert ON database_views FOR INSERT
  WITH CHECK (public.can_write_content(workspace_id));
CREATE POLICY database_view_update ON database_views FOR UPDATE
  USING (public.can_write_content(workspace_id))
  WITH CHECK (public.can_write_content(workspace_id));
CREATE POLICY database_view_delete ON database_views FOR DELETE
  USING (public.can_write_content(workspace_id));

-- 9) Email outbox atomic rate-limit reserve & finalize (Stream F1).
--    Revoke legacy forgeable/oracle functions (mail_outbox_record / mail_outbox_count)
--    from PUBLIC and the app role; expose atomic mail_outbox_reserve / mail_outbox_finalize
--    verifying workspace membership from app.user_id and using UTC timestamps.
DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'mail_outbox_record'
      AND pg_get_function_identity_arguments(p.oid) = 'p_workspace text, p_template text, p_domain text, p_hash text, p_status text, p_reason text'
  ) THEN
    REVOKE EXECUTE ON FUNCTION public.mail_outbox_record(text, text, text, text, text, text) FROM PUBLIC;
    REVOKE EXECUTE ON FUNCTION public.mail_outbox_record(text, text, text, text, text, text) FROM notion_test_user;
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'mail_outbox_count'
      AND pg_get_function_identity_arguments(p.oid) = 'p_hash text, p_workspace text, p_recipient_since interval, p_workspace_since interval'
  ) THEN
    REVOKE EXECUTE ON FUNCTION public.mail_outbox_count(text, text, interval, interval) FROM PUBLIC;
    REVOKE EXECUTE ON FUNCTION public.mail_outbox_count(text, text, interval, interval) FROM notion_test_user;
  END IF;
END $$;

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

  -- Security templates have their own per-recipient quota. Only mail a third party cannot trigger at will belongs
  -- here: invite_revoked is NOT one (any owner/admin can invite and revoke an address, which would drain the
  -- quota and suppress that person's password-reset mail; audit run-7), so it uses the ordinary quota.
  SELECT count(*)::integer INTO v_rcpt_count
    FROM public.email_outbox
   WHERE to_hash = p_hash
     AND (
       CASE WHEN template IN (
         'password_reset', 'password_changed', 'removed_from_workspace',
         'api_token_created', 'api_token_revoked',
         'connection_created', 'connection_revoked', 'connection_rotated',
         'repeated_failed_signins'
       ) THEN true ELSE false END
     ) = (
       CASE WHEN p_template IN (
         'password_reset', 'password_changed', 'removed_from_workspace',
         'api_token_created', 'api_token_revoked',
         'connection_created', 'connection_revoked', 'connection_rotated',
         'repeated_failed_signins'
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

CREATE OR REPLACE FUNCTION public.mail_outbox_finalize(
  p_id     text,
  p_status text,
  p_reason text DEFAULT NULL
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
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
GRANT EXECUTE ON FUNCTION public.mail_outbox_reserve(text, text, text, text, integer, integer) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.mail_outbox_finalize(text, text, text) TO notion_test_user;


-- 10) Wave 2 security hardening (Stream F3): page-level visibility enforcement across
--     shares, page versions, databases, properties, row values, views, comments, and
--     notifications; strict audit action allowlist and actor_kind separation.

-- Allowlisted audit actions (must match AUDIT_ACTIONS in apps/api/src/audit.ts).
CREATE OR REPLACE FUNCTION public.is_valid_audit_action(p_action text) RETURNS boolean
LANGUAGE sql IMMUTABLE
SET search_path = public, pg_temp
AS $$
  SELECT p_action IS NOT NULL AND p_action = ANY(ARRAY[
    'auth.register',
    'auth.login.success',
    'auth.login.failure',
    'auth.logout',
    'auth.refresh',
    'auth.password.change',
    'account.disable',
    'account.enable',
    'account.delete',
    'member.add',
    'member.remove',
    'member.role.change',
    'member.leave',
    'invite.create',
    'invite.revoke',
    'invite.accept',
    'invite.resend',
    'invite.decline',
    'page.create',
    'page.update',
    'page.move',
    'page.delete',
    'page.restore',
    'page.delete_permanent',
    'page.content_update',
    'page.move_space',
    'page.grant_set',
    'page.grant_remove',
    'page.settings_update',
    'page.lock',
    'page.unlock',
    'block.write',
    'image.upload',
    'image.delete',
    'file.upload',
    'file.delete',
    'share.create',
    'share.revoke',
    'share.permission_change',
    'share.update',
    'teamspace.create',
    'teamspace.update',
    'teamspace.delete',
    'teamspace.member_change',
    'version.restore',
    'ai.ask',
    'ai.transform',
    'mcp.call',
    'collab.rejected',
    'database.csv_import',
    'workspace.update',
    'workspace.export',
    'webhook.create',
    'webhook.update',
    'webhook.delete',
    'token.create',
    'token.revoke',
    'database.create',
    'database.update',
    'database.delete',
    'property.create',
    'property.change',
    'property.delete',
    'row.create',
    'row.update',
    'row.delete',
    'relation.change',
    'view.create',
    'view.update',
    'view.delete',
    'template.instantiate',
    'comment.create',
    'comment.update',
    'comment.resolve',
    'comment.reopen',
    'comment.delete',
    'connection.create',
    'connection.update',
    'connection.revoke',
    'connection.rotate',
    'connection.hook',
    'suggestion.create',
    'suggestion.accept',
    'suggestion.reject',
    'mail.test',
    'auth.lockout.applied',
    'auth.lockout.cleared'
  ]::text[]);
$$;
REVOKE EXECUTE ON FUNCTION public.is_valid_audit_action(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.is_valid_audit_action(text) TO notion_test_user;

-- Harden record_audit_log: force actor_kind = 'user' (reject system/connection/token)
-- and validate p_action against the allowlist. Workspace membership is checked first so
-- cross-workspace calls always raise 42501.
CREATE OR REPLACE FUNCTION public.record_audit_log(
  p_workspace_id text,
  p_actor_kind   text,
  p_action       text,
  p_target_type  text,
  p_target_id    text,
  p_ip           text,
  p_request_id   text,
  p_meta         jsonb
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller text := current_setting('app.user_id', true);
  v_id     text := gen_random_uuid()::text;
BEGIN
  IF v_caller IS NULL OR v_caller = '' THEN
    RAISE EXCEPTION 'missing identity' USING ERRCODE = '42501';
  END IF;
  IF p_workspace_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.workspace_members
       WHERE workspace_id = p_workspace_id
         AND user_id = v_caller
    ) THEN
      RAISE EXCEPTION 'not a workspace member' USING ERRCODE = '42501';
    END IF;
  END IF;
  IF p_actor_kind IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'invalid actor_kind' USING ERRCODE = '22023';
  END IF;
  IF NOT public.is_valid_audit_action(p_action) THEN
    RAISE EXCEPTION 'invalid action' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.audit_log (
    id, workspace_id, actor_user_id, actor_kind, action,
    target_type, target_id, ip, request_id, meta, created_at
  ) VALUES (
    v_id, p_workspace_id, v_caller, 'user', p_action,
    p_target_type, p_target_id, p_ip, p_request_id, COALESCE(p_meta, '{}'::jsonb),
    (now() AT TIME ZONE 'UTC')
  );
  RETURN v_id;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.record_audit_log(text, text, text, text, text, text, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_audit_log(text, text, text, text, text, text, text, jsonb) TO notion_test_user;

-- Harden record_token_audit_log: enforce action allowlist and active (non-revoked, non-expired) token ownership.
CREATE OR REPLACE FUNCTION public.record_token_audit_log(
  p_workspace_id text,
  p_token_id     text,
  p_action       text,
  p_target_type  text,
  p_target_id    text,
  p_ip           text,
  p_request_id   text,
  p_meta         jsonb
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller text := current_setting('app.user_id', true);
  v_id     text := gen_random_uuid()::text;
BEGIN
  IF v_caller IS NULL OR v_caller = '' THEN
    RAISE EXCEPTION 'missing identity' USING ERRCODE = '42501';
  END IF;
  IF p_workspace_id IS NULL OR p_token_id IS NULL THEN
    RAISE EXCEPTION 'invalid token audit entry' USING ERRCODE = '22023';
  END IF;
  IF NOT public.is_valid_audit_action(p_action) THEN
    RAISE EXCEPTION 'invalid action' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.workspace_members
     WHERE workspace_id = p_workspace_id AND user_id = v_caller
  ) THEN
    RAISE EXCEPTION 'not a workspace member' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.api_tokens t
     WHERE t.id = p_token_id
       AND t.workspace_id = p_workspace_id
       AND t.created_by = v_caller
       AND t.revoked_at IS NULL
       AND (t.expires_at IS NULL OR t.expires_at > now())
  ) THEN
    RAISE EXCEPTION 'token not owned by caller' USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.audit_log (
    id, workspace_id, actor_user_id, actor_kind, action,
    target_type, target_id, ip, request_id, meta, created_at
  ) VALUES (
    v_id, p_workspace_id, p_token_id, 'token', p_action,
    p_target_type, p_target_id, p_ip, p_request_id, COALESCE(p_meta, '{}'::jsonb),
    (now() AT TIME ZONE 'UTC')
  );
  RETURN v_id;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.record_token_audit_log(text, text, text, text, text, text, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_token_audit_log(text, text, text, text, text, text, text, jsonb) TO notion_test_user;

-- Privileged-only writers for trusted actor kinds ('system' and 'connection').
-- Runtime roles (app role, auth role) have NO execute privilege on these functions.
CREATE OR REPLACE FUNCTION public.record_system_audit_log(
  p_workspace_id text,
  p_action       text,
  p_target_type  text,
  p_target_id    text,
  p_request_id   text,
  p_meta         jsonb
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_id text := gen_random_uuid()::text;
BEGIN
  IF NOT public.is_valid_audit_action(p_action) THEN
    RAISE EXCEPTION 'invalid action' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.audit_log (
    id, workspace_id, actor_user_id, actor_kind, action,
    target_type, target_id, ip, request_id, meta, created_at
  ) VALUES (
    v_id, p_workspace_id, NULL, 'system', p_action,
    p_target_type, p_target_id, NULL, p_request_id, COALESCE(p_meta, '{}'::jsonb),
    (now() AT TIME ZONE 'UTC')
  );
  RETURN v_id;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.record_system_audit_log(text, text, text, text, text, jsonb) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.record_system_audit_log(text, text, text, text, text, jsonb) FROM notion_test_user;
REVOKE EXECUTE ON FUNCTION public.record_system_audit_log(text, text, text, text, text, jsonb) FROM notion_auth_user;

CREATE OR REPLACE FUNCTION public.record_connection_audit_log(
  p_workspace_id  text,
  p_connection_id text,
  p_action        text,
  p_target_type   text,
  p_target_id     text,
  p_ip            text,
  p_request_id    text,
  p_meta          jsonb
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_id text := gen_random_uuid()::text;
BEGIN
  IF p_workspace_id IS NULL OR p_connection_id IS NULL OR length(p_connection_id) = 0 THEN
    RAISE EXCEPTION 'invalid connection audit entry' USING ERRCODE = '22023';
  END IF;
  IF NOT public.is_valid_audit_action(p_action) THEN
    RAISE EXCEPTION 'invalid action' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.audit_log (
    id, workspace_id, actor_user_id, actor_kind, action,
    target_type, target_id, ip, request_id, meta, created_at
  ) VALUES (
    v_id, p_workspace_id, p_connection_id, 'connection', p_action,
    p_target_type, p_target_id, p_ip, p_request_id, COALESCE(p_meta, '{}'::jsonb),
    (now() AT TIME ZONE 'UTC')
  );
  RETURN v_id;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.record_connection_audit_log(text, text, text, text, text, text, text, jsonb) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.record_connection_audit_log(text, text, text, text, text, text, text, jsonb) FROM notion_test_user;
REVOKE EXECUTE ON FUNCTION public.record_connection_audit_log(text, text, text, text, text, text, text, jsonb) FROM notion_auth_user;

-- Non-recursive database host-page permission helpers for database_properties and database_views.
CREATE OR REPLACE FUNCTION public.can_read_database_in_workspace(
  p_database_id text,
  p_workspace_id text
) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.databases d
    WHERE d.id = p_database_id
      AND d.workspace_id = p_workspace_id
      AND public.can_read_page_in_workspace(d.page_id, d.workspace_id)
  );
$$;

CREATE OR REPLACE FUNCTION public.can_write_database_in_workspace(
  p_database_id text,
  p_workspace_id text
) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.databases d
    WHERE d.id = p_database_id
      AND d.workspace_id = p_workspace_id
      AND public.can_write_page_in_workspace(d.page_id, d.workspace_id)
  );
$$;

-- Page-aware comment write check: requires page readability, workspace commenter+, and
-- for teamspace pages requires teamspace owner/editor/commenter (or workspace admin+).
CREATE OR REPLACE FUNCTION public.can_comment_on_page(
  p_workspace_id text,
  p_page_id text
) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.pages p
    WHERE p.id = p_page_id
      AND p.workspace_id = p_workspace_id
      AND public.can_read_page(p.workspace_id, p.teamspace_id, p.visibility, p.created_by)
      AND public.can_comment(p.workspace_id)
      AND CASE p.visibility
        WHEN 'teamspace' THEN
          public.can_manage_members(p.workspace_id)
          OR COALESCE(public.my_teamspace_role(p.teamspace_id) IN ('owner', 'editor', 'commenter'), false)
        ELSE
          true
      END
  );
$$;

-- Check whether a target recipient user can read a page (gated on caller readability so
-- this function can never be used as an existence oracle for inaccessible pages).
CREATE OR REPLACE FUNCTION public.can_user_read_page_in_workspace(
  p_user_id text,
  p_page_id text,
  p_workspace_id text
) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT public.can_read_page_in_workspace(p_page_id, p_workspace_id)
    AND EXISTS (
      SELECT 1
      FROM public.pages p
      JOIN public.workspace_members wm
        ON wm.workspace_id = p.workspace_id
       AND wm.user_id = p_user_id
      WHERE p.id = p_page_id
        AND p.workspace_id = p_workspace_id
        AND CASE p.visibility
          WHEN 'private' THEN
            p.created_by IS NOT NULL AND p.created_by = p_user_id
          WHEN 'teamspace' THEN
            p.teamspace_id IS NOT NULL
            AND EXISTS (
              SELECT 1 FROM public.teamspace_members tm
              WHERE tm.teamspace_id = p.teamspace_id
                AND tm.user_id = p_user_id
            )
          WHEN 'workspace' THEN
            true
          ELSE
            false
        END
    );
$$;

REVOKE EXECUTE ON FUNCTION public.can_read_database_in_workspace(text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.can_write_database_in_workspace(text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.can_comment_on_page(text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.can_user_read_page_in_workspace(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.can_read_database_in_workspace(text, text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.can_write_database_in_workspace(text, text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.can_comment_on_page(text, text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.can_user_read_page_in_workspace(text, text, text) TO notion_test_user;

-- Page shares: gate every command on page-level write permission (can_write_page_by_id).
DROP POLICY IF EXISTS page_share_select ON page_shares;
DROP POLICY IF EXISTS page_share_insert ON page_shares;
DROP POLICY IF EXISTS page_share_update ON page_shares;
DROP POLICY IF EXISTS page_share_delete ON page_shares;

CREATE POLICY page_share_select ON page_shares FOR SELECT
  USING (public.can_write_page_by_id(page_id));
CREATE POLICY page_share_insert ON page_shares FOR INSERT
  WITH CHECK (public.can_manage_page_share(page_id));
CREATE POLICY page_share_update ON page_shares FOR UPDATE
  USING (public.can_manage_page_share(page_id))
  WITH CHECK (public.can_manage_page_share(page_id));
CREATE POLICY page_share_delete ON page_shares FOR DELETE
  USING (public.can_manage_page_share(page_id));

-- Page versions: enforce page-level read/write visibility on SELECT, INSERT, and merge_page_version.
DROP POLICY IF EXISTS page_version_select ON page_versions;
DROP POLICY IF EXISTS page_version_insert ON page_versions;

CREATE POLICY page_version_select ON page_versions FOR SELECT
  USING (public.can_read_page_in_workspace(page_id, workspace_id));
CREATE POLICY page_version_insert ON page_versions FOR INSERT
  WITH CHECK (public.can_write_page_in_workspace(page_id, workspace_id));

-- Five minutes (2026-12-22). Saves close to each other share one version of the page history. Until now a version took every
-- save as long as each came soon enough after the one before, so an hour of writing without a break left one version, the
-- newest, and what somebody had deleted early on was nowhere. Now a version takes saves for the five minutes after its first
-- one and is never written over again: every five minutes in which somebody wrote have a version, and what stood on the page
-- for five minutes is in one. This holds for all three functions that write into an existing version: this one (saves of the
-- web app, of tools), collab_materialise_doc (section 39: live editing, guests) and share_upsert_block (section 38: public
-- edit links). The clock is the database's as it is after waiting for the page's lock, therefore not now().
CREATE OR REPLACE FUNCTION public.merge_page_version(
  p_version_id text,
  p_title text,
  p_icon text,
  p_content jsonb,
  p_content_hash text
) RETURNS SETOF page_versions
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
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

  -- A caller who has lost read access to the page (private / teamspace revocation) sees nothing:
  -- same as "version not found". One who can still read it but cannot write it (teamspace viewer
  -- with a workspace editor role) is refused outright.
  IF NOT public.can_read_page_in_workspace(v_row.page_id, v_row.workspace_id) THEN
    RETURN;
  END IF;

  IF NOT public.can_write_page_in_workspace(v_row.page_id, v_row.workspace_id) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;

  IF v_row.author_kind <> 'user'
     OR v_row.author_user_id IS DISTINCT FROM v_caller
     OR v_row.reason <> 'edit'
     OR COALESCE(v_row.merged_at, v_row.created_at) < now() - interval '2 minutes'
     OR v_row.created_at <= clock_timestamp() - interval '5 minutes' THEN
    RETURN;
  END IF;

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
REVOKE EXECUTE ON FUNCTION public.merge_page_version(text, text, text, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.merge_page_version(text, text, text, jsonb, text) TO notion_test_user;

-- Database properties & database views: derive access from each database's host page.
DROP POLICY IF EXISTS database_property_select ON database_properties;
DROP POLICY IF EXISTS database_property_insert ON database_properties;
DROP POLICY IF EXISTS database_property_update ON database_properties;
DROP POLICY IF EXISTS database_property_delete ON database_properties;

CREATE POLICY database_property_select ON database_properties FOR SELECT
  USING (public.can_read_database_in_workspace(database_id, workspace_id));
CREATE POLICY database_property_insert ON database_properties FOR INSERT
  WITH CHECK (public.can_write_database_in_workspace(database_id, workspace_id));
CREATE POLICY database_property_update ON database_properties FOR UPDATE
  USING (public.can_write_database_in_workspace(database_id, workspace_id))
  WITH CHECK (public.can_write_database_in_workspace(database_id, workspace_id));
CREATE POLICY database_property_delete ON database_properties FOR DELETE
  USING (public.can_write_database_in_workspace(database_id, workspace_id));

DROP POLICY IF EXISTS database_view_select ON database_views;
DROP POLICY IF EXISTS database_view_insert ON database_views;
DROP POLICY IF EXISTS database_view_update ON database_views;
DROP POLICY IF EXISTS database_view_delete ON database_views;

CREATE POLICY database_view_select ON database_views FOR SELECT
  USING (public.can_read_database_in_workspace(database_id, workspace_id));
CREATE POLICY database_view_insert ON database_views FOR INSERT
  WITH CHECK (public.can_write_database_in_workspace(database_id, workspace_id));
CREATE POLICY database_view_update ON database_views FOR UPDATE
  USING (public.can_write_database_in_workspace(database_id, workspace_id))
  WITH CHECK (public.can_write_database_in_workspace(database_id, workspace_id));
CREATE POLICY database_view_delete ON database_views FOR DELETE
  USING (public.can_write_database_in_workspace(database_id, workspace_id));

-- Comments & notifications: enforce page-level visibility on reads, writes, and recipients.
DROP POLICY IF EXISTS comment_select ON comments;
DROP POLICY IF EXISTS comment_insert ON comments;
DROP POLICY IF EXISTS comment_update ON comments;

CREATE POLICY comment_select ON comments FOR SELECT
  USING (public.can_read_comment_page(workspace_id, page_id));

CREATE POLICY comment_insert ON comments FOR INSERT
  WITH CHECK (
    public.can_comment_on_page(workspace_id, page_id)
    AND author_id = current_setting('app.user_id', true)
  );

CREATE POLICY comment_update ON comments FOR UPDATE
  USING (
    public.can_read_comment_page(workspace_id, page_id)
    AND (
      (author_id = current_setting('app.user_id', true) AND public.can_comment_on_page(workspace_id, page_id))
      OR public.can_write_page_in_workspace(page_id, workspace_id)
    )
  )
  WITH CHECK (
    public.can_read_comment_page(workspace_id, page_id)
    AND (
      (author_id = current_setting('app.user_id', true) AND public.can_comment_on_page(workspace_id, page_id))
      OR public.can_write_page_in_workspace(page_id, workspace_id)
    )
  );

DROP POLICY IF EXISTS notification_select ON notifications;
DROP POLICY IF EXISTS notification_insert ON notifications;
DROP POLICY IF EXISTS notification_update ON notifications;

CREATE POLICY notification_select ON notifications FOR SELECT
  USING (
    user_id = current_setting('app.user_id', true)
    AND public.can_read_page_in_workspace(page_id, workspace_id)
  );

CREATE POLICY notification_insert ON notifications FOR INSERT
  WITH CHECK (
    actor_id = current_setting('app.user_id', true)
    AND public.can_comment_on_page(workspace_id, page_id)
    AND public.can_user_read_page_in_workspace(user_id, page_id, workspace_id)
  );

CREATE POLICY notification_update ON notifications FOR UPDATE
  USING (
    user_id = current_setting('app.user_id', true)
    AND public.can_read_page_in_workspace(page_id, workspace_id)
  )
  WITH CHECK (
    user_id = current_setting('app.user_id', true)
    AND public.can_read_page_in_workspace(page_id, workspace_id)
  );

-- 10) Outbound webhooks (Stream S15).
--     webhooks: owner/admin only for SELECT, INSERT, UPDATE, DELETE (via can_manage_members).
--     webhook_deliveries: owner/admin only for SELECT and INSERT (test pings); direct UPDATE/DELETE
--     revoked from the runtime app role (cascade delete from webhooks runs as table owner).
--     Non-admin members trigger deliveries strictly through enqueue_webhook_deliveries() inside the
--     audit() transaction without ever reading webhook configuration or secrets.
--     The background delivery worker claims and completes deliveries through SECURITY DEFINER
--     functions using FOR UPDATE SKIP LOCKED.
GRANT SELECT, INSERT, UPDATE, DELETE ON webhooks TO notion_test_user;
GRANT SELECT, INSERT ON webhook_deliveries TO notion_test_user;
REVOKE UPDATE, DELETE ON webhook_deliveries FROM notion_test_user;
REVOKE ALL ON webhooks, webhook_deliveries FROM notion_auth_user;

ALTER TABLE webhooks           ENABLE ROW LEVEL SECURITY;
ALTER TABLE webhook_deliveries ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS webhook_select          ON webhooks;
DROP POLICY IF EXISTS webhook_insert          ON webhooks;
DROP POLICY IF EXISTS webhook_update          ON webhooks;
DROP POLICY IF EXISTS webhook_delete          ON webhooks;
DROP POLICY IF EXISTS webhook_delivery_select ON webhook_deliveries;
DROP POLICY IF EXISTS webhook_delivery_insert ON webhook_deliveries;

CREATE POLICY webhook_select ON webhooks FOR SELECT
  USING (public.can_manage_members(workspace_id));
CREATE POLICY webhook_insert ON webhooks FOR INSERT
  WITH CHECK (public.can_manage_members(workspace_id));
CREATE POLICY webhook_update ON webhooks FOR UPDATE
  USING (public.can_manage_members(workspace_id))
  WITH CHECK (public.can_manage_members(workspace_id));
CREATE POLICY webhook_delete ON webhooks FOR DELETE
  USING (public.can_manage_members(workspace_id));

CREATE POLICY webhook_delivery_select ON webhook_deliveries FOR SELECT
  USING (public.can_manage_members(workspace_id));
CREATE POLICY webhook_delivery_insert ON webhook_deliveries FOR INSERT
  WITH CHECK (public.can_manage_members(workspace_id));

CREATE OR REPLACE FUNCTION public.enqueue_webhook_deliveries(
  p_workspace_id text,
  p_event text,
  p_payload jsonb
) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_count integer := 0;
  v_target_type text := p_payload->>'targetType';
  v_target_id   text := p_payload->>'targetId';
  v_is_row_event boolean := p_event IN ('row.created', 'row.updated', 'row.deleted');
  v_page_id      text;
  v_page_found   boolean := false;
  v_visibility   text;
  v_teamspace_id text;
  v_database_id  text;
BEGIN
  IF p_workspace_id IS NULL OR NOT (p_workspace_id IN (SELECT public.my_workspace_ids())) THEN
    RETURN 0;
  END IF;

  -- Page-level visibility (safe rule): an event about a PRIVATE page is never delivered to any
  -- workspace webhook (its id would leak existence to every admin's endpoint). An event about a
  -- TEAMSPACE page is delivered only to webhooks whose creator is currently a member of both
  -- the workspace and that teamspace (matching page RLS). Comment events resolve to their page;
  -- row events carry the row page id.
  IF v_target_type = 'comment' THEN
    SELECT c.page_id INTO v_page_id FROM public.comments c WHERE c.id = v_target_id AND c.workspace_id = p_workspace_id;
  ELSIF v_target_type IN ('page', 'row') THEN
    v_page_id := v_target_id;
  END IF;
  IF v_page_id IS NOT NULL THEN
    SELECT p.visibility, p.teamspace_id, p.database_id
      INTO v_visibility, v_teamspace_id, v_database_id
      FROM public.pages p WHERE p.id = v_page_id AND p.workspace_id = p_workspace_id;
    v_page_found := FOUND;
  END IF;

  -- Row events name the database the row belongs to (row event precision). The row page is the source of truth
  -- (a soft-deleted row still has it). A hard-deleted row is gone by the time its row.deleted is enqueued, so the id is
  -- taken from the payload (the audit entry's databaseId), accepted only if it is a database of this workspace, and the
  -- visibility rule then applies to the database's host page (a row inherits its database's scope), so neither a
  -- private row nor a private database id is ever sent. Other events never carry the key.
  IF v_is_row_event THEN
    IF NOT v_page_found THEN
      SELECT d.id, hp.visibility, hp.teamspace_id
        INTO v_database_id, v_visibility, v_teamspace_id
        FROM public.databases d
        JOIN public.pages hp ON hp.id = d.page_id AND hp.workspace_id = d.workspace_id
       WHERE d.id = p_payload->>'databaseId' AND d.workspace_id = p_workspace_id;
    END IF;
    p_payload := jsonb_set(p_payload, '{databaseId}', COALESCE(to_jsonb(v_database_id), 'null'::jsonb), true);
  ELSE
    p_payload := p_payload - 'databaseId';
  END IF;

  IF v_visibility = 'private' THEN
    RETURN 0;
  END IF;

  INSERT INTO public.webhook_deliveries
    (id, webhook_id, workspace_id, event, payload, status, attempts, next_attempt_at, created_at)
  SELECT
    gen_random_uuid()::text,
    w.id,
    w.workspace_id,
    p_event,
    p_payload,
    'pending',
    0,
    now(),
    now()
  FROM public.webhooks w
  WHERE w.workspace_id = p_workspace_id
    AND w.enabled = true
    AND p_event = ANY(w.events)
    -- Optional database filter: empty = every row event; otherwise only rows of the listed databases. Non-row events
    -- are not filtered. A row event whose database is unknown never matches a non-empty filter.
    AND (
      NOT v_is_row_event
      OR cardinality(w.database_ids) = 0
      OR COALESCE(v_database_id = ANY(w.database_ids), false)
    )
    AND (
      v_visibility IS DISTINCT FROM 'teamspace'
      OR (
        v_teamspace_id IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM public.workspace_members m
           WHERE m.workspace_id = w.workspace_id
             AND m.user_id = w.created_by
        )
        AND EXISTS (
          SELECT 1 FROM public.teamspace_members tm
           WHERE tm.teamspace_id = v_teamspace_id
             AND tm.user_id = w.created_by
        )
      )
    );

  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

-- Expand-contract: the ONE-argument claim below is kept exactly as released so a worker still running the previous build keeps
-- working while this file is applied before the app restarts. DROP AFTER NEXT RELEASE (contract step), once every worker
-- calls the two-argument form that follows. It has no second parameter, so claim_webhook_deliveries(10) resolves to it
-- unambiguously (the two-argument form has no default).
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

DROP FUNCTION IF EXISTS public.claim_webhook_deliveries(integer, text[]);
-- p_workspace_ids (NULL = every workspace, what the worker passes in production) only narrows the claim to those workspaces: it
-- lets a test claim just its own deliveries instead of whatever another test file left behind.
CREATE OR REPLACE FUNCTION public.claim_webhook_deliveries(p_limit integer, p_workspace_ids text[])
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
      AND (p_workspace_ids IS NULL OR d.workspace_id = ANY(p_workspace_ids))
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

DROP FUNCTION IF EXISTS public.complete_webhook_delivery(text, text, integer, timestamptz, integer, text, integer);
DROP FUNCTION IF EXISTS public.complete_webhook_delivery(text, text, integer, timestamptz, integer, text, integer, text);
CREATE OR REPLACE FUNCTION public.complete_webhook_delivery(
  p_delivery_id text,
  p_status text,
  p_attempts integer,
  p_next_attempt_at timestamptz,
  p_response_status integer,
  p_last_error text,
  p_auto_disable_threshold integer DEFAULT 10,
  p_claim_nonce text DEFAULT NULL
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_webhook_id text;
  v_disabled   boolean := false;
BEGIN
  IF p_status NOT IN ('pending', 'delivered', 'failed') THEN
    RAISE EXCEPTION 'invalid delivery status' USING ERRCODE = '22023';
  END IF;

  IF p_claim_nonce IS NULL OR p_claim_nonce = '' THEN
    RETURN false;
  END IF;

  UPDATE public.webhook_deliveries
     SET status = p_status,
         attempts = p_attempts,
         next_attempt_at = COALESCE(p_next_attempt_at, next_attempt_at),
         response_status = p_response_status,
         last_error = p_last_error,
         processing_until = NULL,
         claim_nonce = NULL
   WHERE id = p_delivery_id
     AND status = 'processing'
     AND claim_nonce = p_claim_nonce
   RETURNING webhook_id INTO v_webhook_id;

  IF v_webhook_id IS NULL THEN
    RETURN false;
  END IF;

  IF p_status = 'delivered' THEN
    UPDATE public.webhooks
       SET failure_count = 0
     WHERE id = v_webhook_id;
    RETURN false;
  ELSIF p_status = 'failed' THEN
    UPDATE public.webhooks
       SET failure_count = failure_count + 1,
           enabled = CASE
             WHEN failure_count + 1 >= p_auto_disable_threshold THEN false
             ELSE enabled
           END,
           disabled_reason = CASE
             WHEN failure_count + 1 >= p_auto_disable_threshold
             THEN 'auto-disabled after ' || p_auto_disable_threshold::text || ' consecutive failed deliveries'
             ELSE disabled_reason
           END
     WHERE id = v_webhook_id
     RETURNING (NOT enabled AND failure_count >= p_auto_disable_threshold) INTO v_disabled;
    RETURN COALESCE(v_disabled, false);
  END IF;

  RETURN false;
END;
$$;

-- Pen test 2026-12-18 item 1: enqueue_webhook_deliveries delivers a teamspace page's events when the webhook's CREATOR
-- (still a workspace member) is in that teamspace. True when the calling admin is not the creator and the creator is in at
-- least one teamspace of the webhook's workspace that the caller is not in: such a caller may only disable or delete the
-- webhook (updateWebhook), or it could redirect events of a teamspace it cannot read. SECURITY DEFINER so the answer does
-- not depend on what the caller's row policies show; it returns one boolean, only to an owner or admin of the workspace,
-- and names no teamspace.
CREATE OR REPLACE FUNCTION public.webhook_creator_teamspace_hidden(p_webhook_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM public.webhooks w
      JOIN public.workspace_members cm ON cm.workspace_id = w.workspace_id AND cm.user_id = w.created_by
      JOIN public.teamspaces ts ON ts.workspace_id = w.workspace_id
      JOIN public.teamspace_members ctm ON ctm.teamspace_id = ts.id AND ctm.user_id = w.created_by
     WHERE w.id = p_webhook_id
       AND public.can_manage_members(w.workspace_id)
       AND w.created_by IS DISTINCT FROM current_setting('app.user_id', true)
       AND NOT EXISTS (
         SELECT 1 FROM public.teamspace_members me
          WHERE me.teamspace_id = ts.id
            AND me.user_id = current_setting('app.user_id', true)
       )
  );
$$;

REVOKE EXECUTE ON FUNCTION public.webhook_creator_teamspace_hidden(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.webhook_creator_teamspace_hidden(text) TO notion_test_user;

-- Audit run-6 (2026-12-18), jotbury.webhooks.creator-teamspace-join-after-foreign-url. webhook_creator_teamspace_hidden is
-- checked when a url is edited, but enqueue_webhook_deliveries follows the creator's teamspaces when the event happens.
-- So when a user is added to a teamspace, every enabled webhook they created in that workspace whose url was last set
-- by someone else who is not in that teamspace is disabled (url_set_by NULL = the creator, so older webhooks stay on).
-- The creator re-enables it, which records them as the url's setter. Runs as a definer trigger on every insert path
-- (member add, teamspace create, re-add after removal).
CREATE OR REPLACE FUNCTION public.disable_foreign_url_webhooks_on_teamspace_join() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  UPDATE public.webhooks w
     SET enabled = false,
         disabled_reason = 'disabled because its creator joined a teamspace that the person who last set its URL is not in; its creator can re-enable it'
    FROM public.teamspaces ts
   WHERE ts.id = NEW.teamspace_id
     AND w.workspace_id = ts.workspace_id
     AND w.created_by = NEW.user_id
     AND w.enabled
     AND w.url_set_by IS NOT NULL
     AND w.url_set_by <> NEW.user_id
     AND NOT EXISTS (
       SELECT 1 FROM public.teamspace_members m
        WHERE m.teamspace_id = NEW.teamspace_id
          AND m.user_id = w.url_set_by
     );
  RETURN NULL;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.disable_foreign_url_webhooks_on_teamspace_join() FROM PUBLIC;
DROP TRIGGER IF EXISTS trg_webhooks_disable_on_creator_teamspace_join ON public.teamspace_members;
CREATE TRIGGER trg_webhooks_disable_on_creator_teamspace_join
AFTER INSERT ON public.teamspace_members
FOR EACH ROW EXECUTE FUNCTION public.disable_foreign_url_webhooks_on_teamspace_join();

REVOKE EXECUTE ON FUNCTION public.enqueue_webhook_deliveries(text, text, jsonb) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.claim_webhook_deliveries(integer) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.claim_webhook_deliveries(integer, text[]) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.complete_webhook_delivery(text, text, integer, timestamptz, integer, text, integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.enqueue_webhook_deliveries(text, text, jsonb) TO notion_test_user;
-- The delivery worker runs on its OWN database role (notion_worker_user, production app_worker): neither the role the
-- request handlers use nor the pre-identity login role can claim deliveries (which carry every tenant's webhook URL and
-- signing secret) or settle them. The role is created by the bootstrap before this file runs; the DO block keeps the file
-- applicable on a database that does not have it yet (then nobody can run the worker functions, which fails safe).
REVOKE EXECUTE ON FUNCTION public.claim_webhook_deliveries(integer) FROM notion_test_user, notion_auth_user;
REVOKE EXECUTE ON FUNCTION public.claim_webhook_deliveries(integer, text[]) FROM notion_test_user, notion_auth_user;
REVOKE EXECUTE ON FUNCTION public.complete_webhook_delivery(text, text, integer, timestamptz, integer, text, integer, text) FROM notion_test_user, notion_auth_user;
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'notion_worker_user') THEN
    GRANT USAGE ON SCHEMA public TO notion_worker_user;
    GRANT EXECUTE ON FUNCTION public.claim_webhook_deliveries(integer) TO notion_worker_user;
    GRANT EXECUTE ON FUNCTION public.claim_webhook_deliveries(integer, text[]) TO notion_worker_user;
    GRANT EXECUTE ON FUNCTION public.complete_webhook_delivery(text, text, integer, timestamptz, integer, text, integer, text) TO notion_worker_user;
  END IF;
END
$$;


-- 11) Page tools: favourites, recently visited pages, and restricted-ancestor helper (Stream S18).
--     page_favorites and page_visits are strictly per-user (user_id = app.user_id) and enforce
--     page-level read visibility via can_read_page_in_workspace(page_id, workspace_id) so a user
--     can never favourite, list, or record visits on private or foreign-teamspace pages they cannot read.
GRANT SELECT, INSERT, UPDATE, DELETE ON page_favorites, page_visits TO notion_test_user;
REVOKE ALL ON page_favorites, page_visits FROM notion_auth_user;

ALTER TABLE page_favorites ENABLE ROW LEVEL SECURITY;
ALTER TABLE page_visits    ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS page_favorite_select ON page_favorites;
DROP POLICY IF EXISTS page_favorite_insert ON page_favorites;
DROP POLICY IF EXISTS page_favorite_update ON page_favorites;
DROP POLICY IF EXISTS page_favorite_delete ON page_favorites;

CREATE POLICY page_favorite_select ON page_favorites FOR SELECT
  USING (
    user_id = current_setting('app.user_id', true)
    AND public.can_read_page_in_workspace(page_id, workspace_id)
  );
CREATE POLICY page_favorite_insert ON page_favorites FOR INSERT
  WITH CHECK (
    user_id = current_setting('app.user_id', true)
    AND public.can_read_page_in_workspace(page_id, workspace_id)
  );
CREATE POLICY page_favorite_update ON page_favorites FOR UPDATE
  USING (
    user_id = current_setting('app.user_id', true)
    AND public.can_read_page_in_workspace(page_id, workspace_id)
  )
  WITH CHECK (
    user_id = current_setting('app.user_id', true)
    AND public.can_read_page_in_workspace(page_id, workspace_id)
  );
CREATE POLICY page_favorite_delete ON page_favorites FOR DELETE
  USING (user_id = current_setting('app.user_id', true));

DROP POLICY IF EXISTS page_visit_select ON page_visits;
DROP POLICY IF EXISTS page_visit_insert ON page_visits;
DROP POLICY IF EXISTS page_visit_update ON page_visits;
DROP POLICY IF EXISTS page_visit_delete ON page_visits;

CREATE POLICY page_visit_select ON page_visits FOR SELECT
  USING (
    user_id = current_setting('app.user_id', true)
    AND public.can_read_page_in_workspace(page_id, workspace_id)
  );
CREATE POLICY page_visit_insert ON page_visits FOR INSERT
  WITH CHECK (
    user_id = current_setting('app.user_id', true)
    AND public.can_read_page_in_workspace(page_id, workspace_id)
  );
CREATE POLICY page_visit_update ON page_visits FOR UPDATE
  USING (
    user_id = current_setting('app.user_id', true)
    AND public.can_read_page_in_workspace(page_id, workspace_id)
  )
  WITH CHECK (
    user_id = current_setting('app.user_id', true)
    AND public.can_read_page_in_workspace(page_id, workspace_id)
  );
CREATE POLICY page_visit_delete ON page_visits FOR DELETE
  USING (user_id = current_setting('app.user_id', true));

-- Breadcrumb restricted-ancestor helper: returns true ONLY if p_child_id is readable by the caller,
-- its parent_id equals p_parent_id, and p_parent_id is an active page in the same workspace that
-- the caller cannot read. Cannot be used as an existence oracle for arbitrary page IDs.
CREATE OR REPLACE FUNCTION public.is_page_restricted_ancestor(
  p_child_id text,
  p_parent_id text
) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.pages child
    JOIN public.pages parent
      ON parent.id = child.parent_id
     AND parent.workspace_id = child.workspace_id
    WHERE child.id = p_child_id
      AND child.parent_id = p_parent_id
      AND child.deleted_at IS NULL
      AND public.can_read_page(child.workspace_id, child.teamspace_id, child.visibility, child.created_by)
      AND parent.deleted_at IS NULL
      AND NOT public.can_read_page(parent.workspace_id, parent.teamspace_id, parent.visibility, parent.created_by)
  );
$$;
REVOKE EXECUTE ON FUNCTION public.is_page_restricted_ancestor(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.is_page_restricted_ancestor(text, text) TO notion_test_user;

-- Privileged-only retention helper for page_visits (90-day default).
CREATE OR REPLACE FUNCTION public.prune_page_visits(p_retention interval DEFAULT interval '90 days')
RETURNS integer
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_deleted integer := 0;
BEGIN
  DELETE FROM public.page_visits
   WHERE last_visited_at < now() - p_retention;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.prune_page_visits(interval) FROM PUBLIC;



-- 11) Connections, page suggestions, and inbound signed triggers (Stream S16).
--     connections: admin+ (can_manage_members) for SELECT/INSERT/UPDATE; direct DELETE revoked
--     (revocation is in-place).
--     page_suggestions: readable and insertable by workspace members who can read the target page
--     (can_read_page_in_workspace); updatable (accept/reject) strictly by content writers on a
--     writable page (can_write_content + can_write_page_in_workspace); direct DELETE revoked.
--     connection_hook_deliveries: RLS enabled with no direct app-role access; accessed strictly
--     through record_connection_hook_delivery() for atomic replay protection.
GRANT SELECT, INSERT, UPDATE ON connections, page_suggestions TO notion_test_user;
REVOKE DELETE ON connections, page_suggestions FROM notion_test_user;
REVOKE ALL ON connection_hook_deliveries FROM notion_test_user;
REVOKE ALL ON connections, page_suggestions, connection_hook_deliveries FROM notion_auth_user;

ALTER TABLE connections                ENABLE ROW LEVEL SECURITY;
ALTER TABLE page_suggestions           ENABLE ROW LEVEL SECURITY;
ALTER TABLE connection_hook_deliveries ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS connection_select      ON connections;
DROP POLICY IF EXISTS connection_insert      ON connections;
DROP POLICY IF EXISTS connection_update      ON connections;
DROP POLICY IF EXISTS page_suggestion_select ON page_suggestions;
DROP POLICY IF EXISTS page_suggestion_insert ON page_suggestions;
DROP POLICY IF EXISTS page_suggestion_update ON page_suggestions;

CREATE POLICY connection_select ON connections FOR SELECT
  USING (public.can_manage_members(workspace_id));
CREATE POLICY connection_insert ON connections FOR INSERT
  WITH CHECK (
    public.can_manage_members(workspace_id)
    AND created_by = current_setting('app.user_id', true)
  );
CREATE POLICY connection_update ON connections FOR UPDATE
  USING (public.can_manage_members(workspace_id))
  WITH CHECK (public.can_manage_members(workspace_id));

CREATE POLICY page_suggestion_select ON page_suggestions FOR SELECT
  USING (
    workspace_id IN (SELECT public.my_workspace_ids())
    AND public.can_read_page_in_workspace(page_id, workspace_id)
  );
CREATE POLICY page_suggestion_insert ON page_suggestions FOR INSERT
  WITH CHECK (
    workspace_id IN (SELECT public.my_workspace_ids())
    AND public.can_read_page_in_workspace(page_id, workspace_id)
  );
CREATE POLICY page_suggestion_update ON page_suggestions FOR UPDATE
  USING (
    public.can_write_content(workspace_id)
    AND public.can_write_page_in_workspace(page_id, workspace_id)
  )
  WITH CHECK (
    public.can_write_content(workspace_id)
    AND public.can_write_page_in_workspace(page_id, workspace_id)
  );

-- Extend verify_api_token so disabled or revoked connections immediately invalidate their token.
CREATE OR REPLACE FUNCTION public.verify_api_token(p_hash text)
RETURNS TABLE (
  id           text,
  user_id      text,
  workspace_id text,
  scopes       text[],
  expires_at   timestamptz,
  revoked_at   timestamptz,
  token_hash   text
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT
    t.id,
    t.created_by AS user_id,
    t.workspace_id,
    t.scopes,
    t.expires_at,
    COALESCE(
      t.revoked_at,
      c.revoked_at,
      CASE WHEN c.id IS NOT NULL AND NOT c.enabled THEN now() ELSE NULL END
    ) AS revoked_at,
    t.token_hash
  FROM public.api_tokens t
  LEFT JOIN public.connections c ON c.token_id = t.id
  WHERE t.token_hash = p_hash
  LIMIT 1;
$$;

-- Lookup connection metadata for an API token hash (omits signing_secret_encrypted).
CREATE OR REPLACE FUNCTION public.get_connection_by_token_hash(p_hash text)
RETURNS TABLE (
  id                      text,
  workspace_id            text,
  name                    text,
  kind                    text,
  level                   text,
  scope                   text,
  page_ids                text[],
  reads_untrusted_content boolean,
  created_by              text,
  token_id                text,
  enabled                 boolean,
  revoked_at              timestamptz
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT
    c.id,
    c.workspace_id,
    c.name,
    c.kind,
    c.level,
    c.scope,
    c.page_ids,
    c.reads_untrusted_content,
    c.created_by,
    c.token_id,
    c.enabled,
    c.revoked_at
  FROM public.connections c
  JOIN public.api_tokens t ON t.id = c.token_id
  WHERE t.token_hash = p_hash
    AND t.revoked_at IS NULL
    AND (t.expires_at IS NULL OR t.expires_at > now())
  LIMIT 1;
$$;

-- Lookup connection (including encrypted signing secret) for inbound HMAC verification.
CREATE OR REPLACE FUNCTION public.get_connection_for_hook(p_connection_id text)
RETURNS TABLE (
  id                       text,
  workspace_id             text,
  name                     text,
  kind                     text,
  level                    text,
  scope                    text,
  page_ids                 text[],
  reads_untrusted_content  boolean,
  created_by               text,
  signing_secret_encrypted text,
  enabled                  boolean,
  revoked_at               timestamptz
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT
    c.id,
    c.workspace_id,
    c.name,
    c.kind,
    c.level,
    c.scope,
    c.page_ids,
    c.reads_untrusted_content,
    c.created_by,
    c.signing_secret_encrypted,
    c.enabled,
    c.revoked_at
  FROM public.connections c
  WHERE c.id = p_connection_id
    -- Audit run-6: a hook is accepted only while its connection's API token is live (unrevoked, unexpired). A password
    -- reset revokes that token, so a saved signing secret stops working until the creator rotates.
    AND EXISTS (
      SELECT 1 FROM public.api_tokens t
       WHERE t.id = c.token_id
         AND t.revoked_at IS NULL
         AND (t.expires_at IS NULL OR t.expires_at > now())
    )
  LIMIT 1;
$$;

-- Atomic replay-protection recorder for inbound hooks; returns true on first delivery, false on replay.
CREATE OR REPLACE FUNCTION public.record_connection_hook_delivery(
  p_connection_id text,
  p_delivery_id   text
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_inserted integer := 0;
BEGIN
  IF p_connection_id IS NULL OR length(p_connection_id) = 0
     OR p_delivery_id IS NULL OR length(p_delivery_id) = 0 THEN
    RAISE EXCEPTION 'invalid hook delivery' USING ERRCODE = '22023';
  END IF;

  -- Runs in the transaction of the delivery's write, so another delivery may be clearing the same rows right now: those
  -- are skipped, not waited for.
  DELETE FROM public.connection_hook_deliveries
   WHERE (connection_id, delivery_id) IN (
     SELECT d.connection_id, d.delivery_id
       FROM public.connection_hook_deliveries d
      WHERE d.connection_id = p_connection_id
        AND d.received_at < now() - interval '10 minutes'
        FOR UPDATE SKIP LOCKED
   );

  INSERT INTO public.connection_hook_deliveries (connection_id, delivery_id, received_at)
  VALUES (p_connection_id, p_delivery_id, now())
  ON CONFLICT (connection_id, delivery_id) DO NOTHING;

  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  RETURN v_inserted > 0;
END;
$$;

-- Throttled last_used_at touch for connections (at most 1 write/minute).
CREATE OR REPLACE FUNCTION public.touch_connection(p_connection_id text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_updated integer;
BEGIN
  UPDATE public.connections
     SET last_used_at = now()
   WHERE id = p_connection_id
     AND (last_used_at < now() - interval '1 minute' OR last_used_at IS NULL);
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated > 0;
END;
$$;

-- Runtime-safe connection-attributed audit writer: actor_kind = 'connection', actor_user_id = connection id.
-- Verifies that app.user_id is a current member of p_workspace_id AND matches the connection's created_by
-- in that workspace, so connection identities cannot be forged across users or tenants.
CREATE OR REPLACE FUNCTION public.record_connection_action_audit(
  p_workspace_id  text,
  p_connection_id text,
  p_action        text,
  p_target_type   text,
  p_target_id     text,
  p_ip            text,
  p_request_id    text,
  p_meta          jsonb
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller text := current_setting('app.user_id', true);
  v_id     text := gen_random_uuid()::text;
BEGIN
  IF v_caller IS NULL OR v_caller = '' THEN
    RAISE EXCEPTION 'missing identity' USING ERRCODE = '42501';
  END IF;
  IF p_workspace_id IS NULL OR p_connection_id IS NULL
     OR p_action IS NULL OR length(p_action) = 0 THEN
    RAISE EXCEPTION 'invalid connection audit entry' USING ERRCODE = '22023';
  END IF;
  IF NOT public.is_valid_audit_action(p_action) THEN
    RAISE EXCEPTION 'invalid action' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.connections c
     WHERE c.id = p_connection_id
       AND c.workspace_id = p_workspace_id
       AND c.created_by = v_caller
  ) THEN
    RAISE EXCEPTION 'connection not owned by caller' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.workspace_members
     WHERE workspace_id = p_workspace_id AND user_id = v_caller
  ) THEN
    RAISE EXCEPTION 'not a workspace member' USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.audit_log (
    id, workspace_id, actor_user_id, actor_kind, action,
    target_type, target_id, ip, request_id, meta, created_at
  ) VALUES (
    v_id, p_workspace_id, p_connection_id, 'connection', p_action,
    p_target_type, p_target_id, p_ip, p_request_id, COALESCE(p_meta, '{}'::jsonb),
    (now() AT TIME ZONE 'UTC')
  );
  RETURN v_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.verify_api_token(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.get_connection_by_token_hash(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.get_connection_for_hook(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.record_connection_hook_delivery(text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.touch_connection(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.record_connection_action_audit(text, text, text, text, text, text, text, jsonb) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.verify_api_token(text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.get_connection_by_token_hash(text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.get_connection_for_hook(text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.record_connection_hook_delivery(text, text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.touch_connection(text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.record_connection_action_audit(text, text, text, text, text, text, text, jsonb) TO notion_test_user;


-- 11) Wave 2 red-team hardening (Stream F4).
--     (1) Enforce RLS and revoke direct app-role writes on email_outbox so writes go
--         strictly through mail_outbox_reserve / mail_outbox_finalize.
--     (2) Revoke PUBLIC execute on my_workspace_ids() (app role only).
--     (3) Scope prune_idempotency_keys() to the caller (app.user_id) and expose a
--         privileged-only prune_all_idempotency_keys() for sweep scripts.
--     (4) Restrict share_upsert_block() to allowlisted text/doc block types and force
--         props to '{}'::jsonb.

ALTER TABLE email_outbox ENABLE ROW LEVEL SECURITY;
REVOKE INSERT, UPDATE, DELETE ON email_outbox FROM notion_test_user;
REVOKE ALL ON email_outbox FROM notion_auth_user;

REVOKE EXECUTE ON FUNCTION public.my_workspace_ids() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.my_workspace_ids() FROM notion_auth_user;
GRANT EXECUTE ON FUNCTION public.my_workspace_ids() TO notion_test_user;

CREATE OR REPLACE FUNCTION public.prune_idempotency_keys(p_max_age interval DEFAULT interval '10 minutes')
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller text := current_setting('app.user_id', true);
  v_count  integer := 0;
BEGIN
  IF v_caller IS NULL OR v_caller = '' THEN
    RETURN 0;
  END IF;
  DELETE FROM public.idempotency_keys
   WHERE user_id = v_caller
     AND created_at < (now() AT TIME ZONE 'UTC') - p_max_age;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.prune_idempotency_keys(interval) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.prune_idempotency_keys(interval) FROM notion_auth_user;
GRANT EXECUTE ON FUNCTION public.prune_idempotency_keys(interval) TO notion_test_user;

-- Privileged-only sweep variant (no runtime-role grant): prunes expired keys across all users.
CREATE OR REPLACE FUNCTION public.prune_all_idempotency_keys(p_max_age interval DEFAULT interval '10 minutes')
RETURNS integer
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_count integer := 0;
BEGIN
  DELETE FROM public.idempotency_keys
   WHERE created_at < (now() AT TIME ZONE 'UTC') - p_max_age;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.prune_all_idempotency_keys(interval) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.prune_all_idempotency_keys(interval) FROM notion_test_user;
REVOKE EXECUTE ON FUNCTION public.prune_all_idempotency_keys(interval) FROM notion_auth_user;

-- Restrict anonymous share writes to text/doc block types and force props to '{}'::jsonb.
CREATE OR REPLACE FUNCTION public.share_upsert_block(
  p_token text, p_block_id text, p_parent_id text, p_position text,
  p_type text, p_content text, p_props jsonb
) RETURNS SETOF blocks
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_page_id text; v_perm text; v_ws text;
BEGIN
  SELECT page_id, permission INTO v_page_id, v_perm
    FROM page_shares
   WHERE token = p_token
     AND (expires_at IS NULL OR expires_at > (now() AT TIME ZONE 'UTC'));
  IF v_page_id IS NULL THEN RAISE EXCEPTION 'invalid share' USING ERRCODE = 'P0002'; END IF;
  IF v_perm <> 'edit' THEN RAISE EXCEPTION 'read-only share' USING ERRCODE = '42501'; END IF;
  SELECT workspace_id INTO v_ws FROM pages WHERE id = v_page_id AND deleted_at IS NULL;
  IF v_ws IS NULL THEN RAISE EXCEPTION 'invalid share' USING ERRCODE = 'P0002'; END IF;
  IF p_type IS NULL OR NOT (p_type = ANY(ARRAY[
    'doc',
    'text',
    'paragraph',
    'heading',
    'heading_1',
    'heading_2',
    'heading_3',
    'heading_4',
    'bulleted_list',
    'numbered_list',
    'todo',
    'quote',
    'callout',
    'code',
    'divider',
    'toggle'
  ]::text[])) THEN
    RAISE EXCEPTION 'unsupported block type for shared edit' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    INSERT INTO blocks (id, page_id, workspace_id, parent_id, position, type, content, props, updated_by, created_at, updated_at)
    VALUES (p_block_id, v_page_id, v_ws, p_parent_id, p_position, p_type, p_content, '{}'::jsonb, NULL, (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'))
    ON CONFLICT (id) DO UPDATE
      SET parent_id = EXCLUDED.parent_id, position = EXCLUDED.position, type = EXCLUDED.type,
          content = EXCLUDED.content, props = '{}'::jsonb, version = blocks.version + 1,
          updated_at = (now() AT TIME ZONE 'UTC')
      WHERE blocks.page_id = v_page_id
    RETURNING *;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.share_upsert_block(text, text, text, text, text, text, jsonb) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.share_upsert_block(text, text, text, text, text, text, jsonb) FROM notion_auth_user;
GRANT EXECUTE ON FUNCTION public.share_upsert_block(text, text, text, text, text, text, jsonb) TO notion_test_user;


-- 12) Wave 3 adversarial review fixes (Stream F5).
--     Require database_row_values.property_id to belong to the same database and workspace
--     as the row page (pages.database_id = database_properties.database_id), preventing
--     cross-database and cross-visibility row-value associations.

CREATE OR REPLACE FUNCTION public.row_value_matches_database(
  p_page_id      text,
  p_property_id  text,
  p_workspace_id text
) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT public.can_read_page_in_workspace(p_page_id, p_workspace_id)
    AND EXISTS (
      SELECT 1
      FROM public.pages pg
      JOIN public.database_properties dp ON dp.id = p_property_id
      JOIN public.databases d ON d.id = dp.database_id
      WHERE pg.id = p_page_id
        AND pg.workspace_id = p_workspace_id
        AND pg.database_id IS NOT NULL
        AND pg.database_id = dp.database_id
        AND dp.workspace_id = p_workspace_id
        AND d.workspace_id = p_workspace_id
    );
$$;
REVOKE EXECUTE ON FUNCTION public.row_value_matches_database(text, text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.row_value_matches_database(text, text, text) FROM notion_auth_user;
GRANT EXECUTE ON FUNCTION public.row_value_matches_database(text, text, text) TO notion_test_user;

DROP POLICY IF EXISTS database_row_value_select ON database_row_values;
DROP POLICY IF EXISTS database_row_value_insert ON database_row_values;
DROP POLICY IF EXISTS database_row_value_update ON database_row_values;
DROP POLICY IF EXISTS database_row_value_delete ON database_row_values;

CREATE POLICY database_row_value_select ON database_row_values FOR SELECT
  USING (
    public.can_read_page_in_workspace(page_id, workspace_id)
    AND public.row_value_matches_database(page_id, property_id, workspace_id)
  );
CREATE POLICY database_row_value_insert ON database_row_values FOR INSERT
  WITH CHECK (
    public.can_write_page_in_workspace(page_id, workspace_id)
    AND public.row_value_matches_database(page_id, property_id, workspace_id)
  );
CREATE POLICY database_row_value_update ON database_row_values FOR UPDATE
  USING (
    public.can_write_page_in_workspace(page_id, workspace_id)
    AND public.row_value_matches_database(page_id, property_id, workspace_id)
  )
  WITH CHECK (
    public.can_write_page_in_workspace(page_id, workspace_id)
    AND public.row_value_matches_database(page_id, property_id, workspace_id)
  );
CREATE POLICY database_row_value_delete ON database_row_values FOR DELETE
  USING (
    public.can_write_page_in_workspace(page_id, workspace_id)
    AND public.row_value_matches_database(page_id, property_id, workspace_id)
  );


-- 13) Final red-team fixes (Stream F7).
--     (a) comments: a BEFORE UPDATE trigger pins author_id, page_id and workspace_id, so a page
--         writer can never forge authorship or move a comment at the DB layer.
--     (b) page_suggestion_insert: connection_id must belong to the suggestion's workspace.
--     (c) prune_webhook_deliveries(): bounded retention for webhook_deliveries.

CREATE OR REPLACE FUNCTION public.comments_preserve_identity() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.author_id IS DISTINCT FROM OLD.author_id
     OR NEW.page_id IS DISTINCT FROM OLD.page_id
     OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id THEN
    RAISE EXCEPTION 'comment author, page and workspace are immutable' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS comments_preserve_identity_trg ON comments;
CREATE TRIGGER comments_preserve_identity_trg
  BEFORE UPDATE ON comments
  FOR EACH ROW EXECUTE FUNCTION public.comments_preserve_identity();

CREATE OR REPLACE FUNCTION public.connection_in_workspace(p_connection_id text, p_workspace_id text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.connections c
    WHERE c.id = p_connection_id AND c.workspace_id = p_workspace_id
  );
$$;
REVOKE EXECUTE ON FUNCTION public.connection_in_workspace(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.connection_in_workspace(text, text) TO notion_test_user;

DROP POLICY IF EXISTS page_suggestion_insert ON page_suggestions;
CREATE POLICY page_suggestion_insert ON page_suggestions FOR INSERT
  WITH CHECK (
    workspace_id IN (SELECT public.my_workspace_ids())
    AND public.can_read_page_in_workspace(page_id, workspace_id)
    AND public.connection_in_workspace(connection_id, workspace_id)
  );

-- Retention for webhook_deliveries: delete settled rows (never pending/processing) older than the
-- retention window (floor 1 day). The delivery worker calls this at most hourly.
-- The caller-chosen retention argument was removed (review, 2026-11-20): a runtime SQL path could otherwise
-- pass a tiny interval and delete every tenant's settled history. Retention is fixed at 14 days.
DROP FUNCTION IF EXISTS public.prune_webhook_deliveries(interval);
CREATE OR REPLACE FUNCTION public.prune_webhook_deliveries()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_deleted integer := 0;
BEGIN
  DELETE FROM public.webhook_deliveries
   WHERE status NOT IN ('pending', 'processing')
     AND created_at < (now() AT TIME ZONE 'UTC') - interval '14 days';
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.prune_webhook_deliveries() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.prune_webhook_deliveries() FROM notion_test_user, notion_auth_user;
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'notion_worker_user') THEN
    GRANT EXECUTE ON FUNCTION public.prune_webhook_deliveries() TO notion_worker_user;
  END IF;
END
$$;

-- 14) Page grants (backlog 6): per-page role grants for existing workspace members.
--     A grant lets a member reach a restricted (private/teamspace) page, or be
--     raised on one page, but NEVER exceeds their workspace role:
--     effective access = the lower of (grant role, workspace role). Grants for
--     non-members are rejected by the API (400) and by the WITH CHECK below.
--     Additive and re-runnable: CREATE OR REPLACE / DROP POLICY IF EXISTS only.

GRANT SELECT, INSERT, UPDATE, DELETE ON page_permissions TO notion_test_user;
ALTER TABLE page_permissions ENABLE ROW LEVEL SECURITY;

-- The caller's grant role on a page, or NULL. Membership in the page's workspace
-- is checked here (not by RLS) because this function is SECURITY DEFINER and
-- therefore bypasses the page_permissions policies.
CREATE OR REPLACE FUNCTION public.page_grant_role(p_page_id text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT pp.role
    FROM public.page_permissions pp
    JOIN public.pages p ON p.id = pp.page_id
   WHERE pp.page_id = p_page_id
     AND pp.user_id = current_setting('app.user_id', true)
     AND EXISTS (
       SELECT 1 FROM public.workspace_members wm
        WHERE wm.workspace_id = p.workspace_id
          AND wm.user_id = pp.user_id
     )
  LIMIT 1;
$$;

-- Grant-aware page access helpers (signatures unchanged). Read: any grant role.
-- Write: grant role 'editor' AND the member can write workspace content — a
-- viewer with an 'editor' grant can still only read.
CREATE OR REPLACE FUNCTION public.can_read_page_by_id(p_page_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.pages p
    WHERE p.id = p_page_id
      AND (
        public.can_read_page(p.workspace_id, p.teamspace_id, p.visibility, p.created_by)
        OR public.page_grant_role(p_page_id) IS NOT NULL
      )
  );
$$;

CREATE OR REPLACE FUNCTION public.can_write_page_by_id(p_page_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.pages p
    WHERE p.id = p_page_id
      AND (
        public.can_write_page(p.workspace_id, p.teamspace_id, p.visibility, p.created_by)
        OR (
          public.page_grant_role(p_page_id) = 'editor'
          AND public.can_write_content(p.workspace_id)
        )
      )
  );
$$;

-- The workspace-pinned variants (blocks/images/database policies) follow the same rule,
-- so a grantee's blocks, images and databases open with the page.
CREATE OR REPLACE FUNCTION public.can_read_page_in_workspace(p_page_id text, p_workspace_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.pages p
    WHERE p.id = p_page_id
      AND p.workspace_id = p_workspace_id
      AND (
        public.can_read_page(p.workspace_id, p.teamspace_id, p.visibility, p.created_by)
        OR public.page_grant_role(p_page_id) IS NOT NULL
      )
  );
$$;

CREATE OR REPLACE FUNCTION public.can_write_page_in_workspace(p_page_id text, p_workspace_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.pages p
    WHERE p.id = p_page_id
      AND p.workspace_id = p_workspace_id
      AND (
        public.can_write_page(p.workspace_id, p.teamspace_id, p.visibility, p.created_by)
        OR (
          public.page_grant_role(p_page_id) = 'editor'
          AND public.can_write_content(p_workspace_id)
        )
      )
  );
$$;

REVOKE EXECUTE ON FUNCTION public.page_grant_role(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.can_read_page_by_id(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.can_write_page_by_id(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.can_read_page_in_workspace(text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.can_write_page_in_workspace(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.page_grant_role(text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.can_read_page_by_id(text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.can_write_page_by_id(text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.can_read_page_in_workspace(text, text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.can_write_page_in_workspace(text, text) TO notion_test_user;

-- pages policies: a grant opens restricted pages for the grantee (read: any grant;
-- write: 'editor' grant + workspace content write). can_read_page / can_write_page
-- are unchanged; the grant is an additional OR branch.
DROP POLICY IF EXISTS page_select ON pages;
DROP POLICY IF EXISTS page_update ON pages;
CREATE POLICY page_select ON pages FOR SELECT
  USING (
    public.can_read_page(workspace_id, teamspace_id, visibility, created_by)
    OR public.page_grant_role(id) IS NOT NULL
  );
CREATE POLICY page_update ON pages FOR UPDATE
  USING (
    public.can_write_page(workspace_id, teamspace_id, visibility, created_by)
    OR (public.page_grant_role(id) = 'editor' AND public.can_write_content(workspace_id))
  )
  WITH CHECK (
    public.can_write_page(workspace_id, teamspace_id, visibility, created_by)
    OR (public.page_grant_role(id) = 'editor' AND public.can_write_content(workspace_id))
  );

-- Grant-aware comment write: a 'commenter'/'editor' grant counts where the
-- workspace role already has comment.write (can_comment).
CREATE OR REPLACE FUNCTION public.can_comment_on_page(p_workspace_id text, p_page_id text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.pages p
    WHERE p.id = p_page_id
      AND p.workspace_id = p_workspace_id
      AND public.can_read_page(p.workspace_id, p.teamspace_id, p.visibility, p.created_by)
      AND public.can_comment(p_workspace_id)
      AND CASE p.visibility
        WHEN 'teamspace' THEN
          public.can_manage_members(p_workspace_id)
          OR COALESCE(public.my_teamspace_role(p.teamspace_id) IN ('owner', 'editor', 'commenter'), false)
        ELSE
          true
      END
  )
  OR (
    public.can_comment(p_workspace_id)
    AND public.page_grant_role(p_page_id) IN ('commenter', 'editor')
  );
$$;
REVOKE EXECUTE ON FUNCTION public.can_comment_on_page(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.can_comment_on_page(text, text) TO notion_test_user;

-- page_permissions RLS:
--   SELECT: the grantee, or anyone who can see the page and write content in its
--           workspace (can_write_content). Checked against the row's own page only
--           (correlated EXISTS on the primary key, pages RLS still applies): the earlier
--           `page_id IN (SELECT id FROM pages WHERE ...)` ran the pages RLS functions over
--           every page of every tenant on each read, which pushed a grant upsert past the
--           5 s transaction limit (gate 2026-12-18).
--   INSERT/UPDATE/DELETE: share managers who can write the page (can_write_page_by_id),
--           and the grantee must be a member of the page's own workspace — grants
--           for non-members and cross-tenant grants are impossible at the RLS level.
DROP POLICY IF EXISTS page_permission_select ON page_permissions;
DROP POLICY IF EXISTS page_permission_insert ON page_permissions;
DROP POLICY IF EXISTS page_permission_update ON page_permissions;
DROP POLICY IF EXISTS page_permission_delete ON page_permissions;

CREATE POLICY page_permission_select ON page_permissions FOR SELECT
  USING (
    user_id = current_setting('app.user_id', true)
    OR EXISTS (
      SELECT 1 FROM pages p
       WHERE p.id = page_permissions.page_id
         AND public.can_write_content(p.workspace_id)
    )
  );
CREATE POLICY page_permission_insert ON page_permissions FOR INSERT
  WITH CHECK (
    public.can_manage_page_share(page_id)
    AND workspace_id = (SELECT p.workspace_id FROM public.pages p WHERE p.id = page_id)
    AND public.is_workspace_member(workspace_id, user_id)
  );
CREATE POLICY page_permission_update ON page_permissions FOR UPDATE
  USING (public.can_manage_page_share(page_id))
  WITH CHECK (
    public.can_manage_page_share(page_id)
    AND workspace_id = (SELECT p.workspace_id FROM public.pages p WHERE p.id = page_id)
    AND public.is_workspace_member(workspace_id, user_id)
  );
CREATE POLICY page_permission_delete ON page_permissions FOR DELETE
  USING (public.can_manage_page_share(page_id));

-- 15) Share-backend security fixes (wave 2 review): grant lifecycle on member
--     removal, server-side allow_indexing enforcement, and grant-aware
--     notification recipients. Additive and re-runnable: CREATE OR REPLACE /
--     DROP TRIGGER ... IF EXISTS only. No earlier block is edited; where a
--     function is redefined here, this (later) CREATE OR REPLACE wins.

-- 15.1) Grants must not survive a workspace-member removal: a stale grant would
--       silently reactivate if the same user is later re-invited. An AFTER DELETE
--       trigger (SECURITY DEFINER, search_path pinned) drops the removed
--       member's page_permissions rows in the same transaction.
CREATE OR REPLACE FUNCTION public.delete_page_grants_on_member_remove() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  DELETE FROM public.page_permissions
   WHERE workspace_id = OLD.workspace_id
     AND user_id = OLD.user_id;
  RETURN NULL;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.delete_page_grants_on_member_remove() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.delete_page_grants_on_member_remove() TO notion_test_user;

DROP TRIGGER IF EXISTS trg_page_grants_member_remove ON public.workspace_members;
CREATE TRIGGER trg_page_grants_member_remove
AFTER DELETE ON public.workspace_members
FOR EACH ROW EXECUTE FUNCTION public.delete_page_grants_on_member_remove();

-- 15.2) pages.allow_indexing (page_shares.allow_indexing) is now enforced: this is
--       the single lookup the API uses to set X-Robots-Tag on the public share
--       responses and the /p/<token> page shell. It returns false for an unknown
--       token, an expired link, a deleted page, and for every link whose
--       allow_indexing is false (the default).
CREATE OR REPLACE FUNCTION public.share_allows_indexing(p_token text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(
    (
      SELECT ps.allow_indexing
        FROM public.page_shares ps
        JOIN public.pages p ON p.id = ps.page_id
       WHERE ps.token = p_token
         AND p.deleted_at IS NULL
         AND (ps.expires_at IS NULL OR ps.expires_at > (now() AT TIME ZONE 'UTC'))
    ),
    false
  );
$$;
REVOKE EXECUTE ON FUNCTION public.share_allows_indexing(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.share_allows_indexing(text) TO notion_test_user;

-- 15.3) Notification recipients (mention/reply) must include members who can read a
--       page through a CURRENT same-workspace grant, not only through workspace /
--       teamspace / creator visibility. Redefines can_user_read_page_in_workspace
--       (this is the last definition of the name in this file, so it wins): it now
--       also returns true when the recipient is a member of the page's workspace
--       with a page_permissions row for that page. The caller-readability gate is
--       unchanged, so it stays an existence-oracle-safe check.
CREATE OR REPLACE FUNCTION public.can_user_read_page_in_workspace(
  p_user_id text,
  p_page_id text,
  p_workspace_id text
) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT public.can_read_page_in_workspace(p_page_id, p_workspace_id)
    AND (
      EXISTS (
        SELECT 1
        FROM public.pages p
        JOIN public.workspace_members wm
          ON wm.workspace_id = p.workspace_id
         AND wm.user_id = p_user_id
        WHERE p.id = p_page_id
          AND p.workspace_id = p_workspace_id
          AND CASE p.visibility
            WHEN 'private' THEN
              p.created_by IS NOT NULL AND p.created_by = p_user_id
            WHEN 'teamspace' THEN
              p.teamspace_id IS NOT NULL
              AND EXISTS (
                SELECT 1 FROM public.teamspace_members tm
                WHERE tm.teamspace_id = p.teamspace_id
                  AND tm.user_id = p_user_id
              )
            WHEN 'workspace' THEN
              true
            ELSE
              false
          END
      )
      OR EXISTS (
        SELECT 1
        FROM public.page_permissions pp
        JOIN public.workspace_members wm
          ON wm.workspace_id = pp.workspace_id
         AND wm.user_id = pp.user_id
        WHERE pp.page_id = p_page_id
          AND pp.user_id = p_user_id
          AND pp.workspace_id = p_workspace_id
      )
    );
$$;
REVOKE EXECUTE ON FUNCTION public.can_user_read_page_in_workspace(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.can_user_read_page_in_workspace(text, text, text) TO notion_test_user;


-- 16) Notification preferences (email chunk 3a): per-member opt-out switches.
--     Strictly per-user (user_id = app.user_id) for direct reads and writes.
--     notification_allowed(p_user_id, p_kind) lets a sender learn ONLY whether a
--     coworker in a shared workspace switched ONE kind off (returns false only when
--     caller is non-empty, caller is p_user_id or shares a workspace with p_user_id,
--     and a row exists with enabled = false; otherwise true).
GRANT SELECT, INSERT, UPDATE, DELETE ON notification_preferences TO notion_test_user;
REVOKE ALL ON notification_preferences FROM notion_auth_user;
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'notion_worker_user') THEN
    REVOKE ALL ON notification_preferences FROM notion_worker_user;
  END IF;
END
$$;

ALTER TABLE notification_preferences ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS notification_pref_select ON notification_preferences;
DROP POLICY IF EXISTS notification_pref_insert ON notification_preferences;
DROP POLICY IF EXISTS notification_pref_update ON notification_preferences;
DROP POLICY IF EXISTS notification_pref_delete ON notification_preferences;

CREATE POLICY notification_pref_select ON notification_preferences FOR SELECT
  USING (user_id = current_setting('app.user_id', true));
CREATE POLICY notification_pref_insert ON notification_preferences FOR INSERT
  WITH CHECK (user_id = current_setting('app.user_id', true));
CREATE POLICY notification_pref_update ON notification_preferences FOR UPDATE
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
CREATE POLICY notification_pref_delete ON notification_preferences FOR DELETE
  USING (user_id = current_setting('app.user_id', true));

CREATE OR REPLACE FUNCTION public.notification_allowed(p_user_id text, p_kind text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT NOT COALESCE(
    NULLIF(current_setting('app.user_id', true), '') IS NOT NULL
    AND (
      p_user_id = current_setting('app.user_id', true)
      OR EXISTS (
        SELECT 1
          FROM public.workspace_members a
          JOIN public.workspace_members b ON b.workspace_id = a.workspace_id
         WHERE a.user_id = current_setting('app.user_id', true)
           AND b.user_id = p_user_id
      )
    )
    AND EXISTS (
      SELECT 1
        FROM public.notification_preferences np
       WHERE np.user_id = p_user_id
         AND np.kind = p_kind
         AND np.enabled = false
    ),
    false
  );
$$;
REVOKE EXECUTE ON FUNCTION public.notification_allowed(text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.notification_allowed(text, text) FROM notion_auth_user;
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'notion_worker_user') THEN
    REVOKE EXECUTE ON FUNCTION public.notification_allowed(text, text) FROM notion_worker_user;
  END IF;
END
$$;
GRANT EXECUTE ON FUNCTION public.notification_allowed(text, text) TO notion_test_user;

-- Accepted-invite inviter lookup for the invitee (who cannot read the invites table
-- directly via RLS). Returns created_by ONLY if the caller's account email matches the
-- accepted invite and the caller is a member of the invite's workspace.
CREATE OR REPLACE FUNCTION public.get_accepted_invite_inviter(p_token text)
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT i.created_by
    FROM public.invites i
    JOIN public.users u ON u.id = current_setting('app.user_id', true)
    JOIN public.workspace_members wm ON wm.workspace_id = i.workspace_id AND wm.user_id = u.id
   WHERE i.token = p_token
     AND i.accepted_at IS NOT NULL
     AND lower(i.email) = lower(u.email)
   LIMIT 1;
$$;
REVOKE EXECUTE ON FUNCTION public.get_accepted_invite_inviter(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.get_accepted_invite_inviter(text) FROM notion_auth_user;
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'notion_worker_user') THEN
    REVOKE EXECUTE ON FUNCTION public.get_accepted_invite_inviter(text) FROM notion_worker_user;
  END IF;
END
$$;
GRANT EXECUTE ON FUNCTION public.get_accepted_invite_inviter(text) TO notion_test_user;

-- 17) Password reset tokens: reachable ONLY by the pre-identity auth role
--     (notion_auth_user, used by appAuthPrisma). The request-handler role
--     (notion_test_user) and worker role (notion_worker_user) have all
--     privileges revoked and receive zero rows under RLS.
REVOKE ALL ON password_reset_tokens FROM PUBLIC;
REVOKE ALL ON password_reset_tokens FROM notion_test_user;
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'notion_worker_user') THEN
    REVOKE ALL ON password_reset_tokens FROM notion_worker_user;
  END IF;
END
$$;
GRANT SELECT, INSERT, UPDATE ON password_reset_tokens TO notion_auth_user;

ALTER TABLE password_reset_tokens ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS password_reset_tokens_auth_all ON password_reset_tokens;
CREATE POLICY password_reset_tokens_auth_all ON password_reset_tokens FOR ALL TO notion_auth_user
  USING (true) WITH CHECK (true);

-- 17b) Sign-in lockout counters: reachable ONLY by the pre-identity auth role (same pattern as password_reset_tokens).
REVOKE ALL ON signin_lockouts FROM PUBLIC;
REVOKE ALL ON signin_lockouts FROM notion_test_user;
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'notion_worker_user') THEN
    REVOKE ALL ON signin_lockouts FROM notion_worker_user;
  END IF;
END
$$;
GRANT SELECT, INSERT, UPDATE, DELETE ON signin_lockouts TO notion_auth_user;

ALTER TABLE signin_lockouts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS signin_lockouts_auth_all ON signin_lockouts;
CREATE POLICY signin_lockouts_auth_all ON signin_lockouts FOR ALL TO notion_auth_user
  USING (true) WITH CHECK (true);

-- 17c) Sign-in lockout transitions. ONE call per login attempt, on every path, so the lock check, the counter change
--      and the audit row are a single atomic unit (no race between "is it locked" and "count this failure"), and
--      every rejected path (wrong password, unknown email, disabled, locked) issues the same statements. Unknown and
--      disabled accounts match no row in the INSERT .. SELECT below, so they create nothing. Failures while
--      locked_until > now never touch the row (a lock is never extended). Plain SQL functions running as the caller
--      (auth role); an audit insert failure aborts the whole call.
CREATE OR REPLACE FUNCTION public.signin_lockout_step(
  p_user_id     text,
  p_password_ok boolean,
  p_now         timestamptz,
  p_window_s    double precision,
  p_threshold   integer,
  p_lock_s      double precision,
  p_ip          text,
  p_request_id  text
) RETURNS boolean
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now     timestamp(3) := (p_now AT TIME ZONE 'UTC');
  v_locked  boolean;
  v_allowed boolean;
  v_applied boolean := false;
  v_tracked boolean;
BEGIN
  SELECT (s.locked_until > v_now) INTO v_locked
    FROM signin_lockouts s WHERE s.user_id = p_user_id FOR UPDATE;
  v_locked := COALESCE(v_locked, false);
  SELECT EXISTS (SELECT 1 FROM users u WHERE u.id = p_user_id AND u.disabled_at IS NULL) INTO v_tracked;
  v_allowed := p_password_ok AND v_tracked AND NOT v_locked;

  DELETE FROM signin_lockouts WHERE user_id = p_user_id AND v_allowed;

  WITH up AS (
    INSERT INTO signin_lockouts AS s (user_id, failures, window_started_at, locked_until, updated_at)
    SELECT u.id, 1, v_now, NULL, v_now
      FROM users u
     WHERE u.id = p_user_id AND u.disabled_at IS NULL AND NOT v_allowed AND NOT v_locked
    ON CONFLICT (user_id) DO UPDATE SET
      failures = CASE
        WHEN (CASE WHEN s.window_started_at <= v_now - make_interval(secs => p_window_s) THEN 1 ELSE s.failures + 1 END) >= p_threshold THEN 0
        WHEN s.window_started_at <= v_now - make_interval(secs => p_window_s) THEN 1
        ELSE s.failures + 1 END,
      window_started_at = CASE
        WHEN (CASE WHEN s.window_started_at <= v_now - make_interval(secs => p_window_s) THEN 1 ELSE s.failures + 1 END) >= p_threshold
          OR s.window_started_at <= v_now - make_interval(secs => p_window_s) THEN v_now
        ELSE s.window_started_at END,
      locked_until = CASE
        WHEN (CASE WHEN s.window_started_at <= v_now - make_interval(secs => p_window_s) THEN 1 ELSE s.failures + 1 END) >= p_threshold
        THEN v_now + make_interval(secs => p_lock_s) ELSE s.locked_until END,
      updated_at = v_now
    WHERE s.locked_until IS NULL OR s.locked_until <= v_now
    RETURNING (s.locked_until = v_now + make_interval(secs => p_lock_s)) AS applied
  )
  SELECT COALESCE(bool_or(up.applied), false) INTO v_applied FROM up;

  INSERT INTO audit_log (id, workspace_id, actor_user_id, actor_kind, action, target_type, target_id, ip, request_id, meta, created_at)
  SELECT gen_random_uuid()::text, NULL, NULL, 'user', 'auth.lockout.applied', 'user', p_user_id, p_ip, p_request_id,
         jsonb_build_object('failures', p_threshold, 'lockMinutes', p_lock_s / 60), v_now
   WHERE v_applied;

  RETURN v_allowed;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.signin_lockout_step(text, boolean, timestamptz, double precision, integer, double precision, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.signin_lockout_step(text, boolean, timestamptz, double precision, integer, double precision, text, text) TO notion_auth_user;

-- Clears the counter row and audits it in the same call. p_always_audit: admin clears are audited even when no lock
-- was in force; password resets only when a lock was.
CREATE OR REPLACE FUNCTION public.signin_lockout_clear(
  p_user_id      text,
  p_actor_id     text,
  p_reason       text,
  p_always_audit boolean,
  p_now          timestamptz,
  p_ip           text,
  p_request_id   text
) RETURNS boolean
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now        timestamp(3) := (p_now AT TIME ZONE 'UTC');
  v_was_locked boolean;
BEGIN
  DELETE FROM signin_lockouts
   WHERE user_id = p_user_id
  RETURNING (locked_until IS NOT NULL AND locked_until > v_now) INTO v_was_locked;
  v_was_locked := COALESCE(v_was_locked, false);

  INSERT INTO audit_log (id, workspace_id, actor_user_id, actor_kind, action, target_type, target_id, ip, request_id, meta, created_at)
  SELECT gen_random_uuid()::text, NULL, p_actor_id, 'user', 'auth.lockout.cleared', 'user', p_user_id, p_ip, p_request_id,
         jsonb_build_object('reason', p_reason, 'wasLocked', v_was_locked), v_now
   WHERE p_always_audit OR v_was_locked;

  RETURN v_was_locked;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.signin_lockout_clear(text, text, text, boolean, timestamptz, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.signin_lockout_clear(text, text, text, boolean, timestamptz, text, text) TO notion_auth_user;

-- invites.kind is fixed at insert: a member with UPDATE on invites must not flip workspace <-> account.
CREATE OR REPLACE FUNCTION public.invites_kind_immutable() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.kind IS DISTINCT FROM OLD.kind THEN
    RAISE EXCEPTION 'invite kind is immutable' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS invites_kind_immutable ON invites;
CREATE TRIGGER invites_kind_immutable BEFORE UPDATE ON invites
  FOR EACH ROW EXECUTE FUNCTION public.invites_kind_immutable();

-- 18) Instance-admin account management (disable, enable, permanent delete).
--     Cross-tenant functions run as SECURITY DEFINER with search_path = public, pg_temp,
--     fully qualified names, and EXECUTE granted ONLY to notion_auth_user (called via
--     appAuthPrisma after server-side isInstanceAdmin() check).

CREATE OR REPLACE FUNCTION public.admin_list_accounts()
RETURNS TABLE (
  id              text,
  name            text,
  email           text,
  created_at      timestamp(3),
  disabled_at     timestamp(3),
  workspace_count integer,
  sole_owner_of   text[]
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  RETURN QUERY
    SELECT
      u.id,
      u.name,
      u.email,
      u.created_at,
      u.disabled_at,
      (
        SELECT count(*)::integer
          FROM public.workspace_members wm
         WHERE wm.user_id = u.id
      ) AS workspace_count,
      COALESCE(
        (
          SELECT array_agg(w.name ORDER BY w.name ASC, w.id ASC)
            FROM public.workspaces w
            JOIN public.workspace_members wm
              ON wm.workspace_id = w.id
             AND wm.user_id = u.id
           WHERE wm.role = 'owner'::public."Role"
             AND EXISTS (
               SELECT 1
                 FROM public.workspace_members wm2
                WHERE wm2.workspace_id = w.id
                  AND wm2.user_id <> u.id
             )
             AND NOT EXISTS (
               SELECT 1
                 FROM public.workspace_members wm3
                WHERE wm3.workspace_id = w.id
                  AND wm3.user_id <> u.id
                  AND wm3.role = 'owner'::public."Role"
             )
        ),
        ARRAY[]::text[]
      ) AS sole_owner_of
    FROM public.users u
    ORDER BY u.created_at ASC, u.id ASC;
END;
$$;

-- Old signatures (never deployed) are dropped so only the audited versions exist.
DROP FUNCTION IF EXISTS public.admin_set_account_disabled(text, boolean);
DROP FUNCTION IF EXISTS public.admin_delete_account(text);
DROP FUNCTION IF EXISTS public.admin_delete_account(text, text, text, text);

-- The audit row is written INSIDE the same transaction as the privileged change (atomic), as an
-- instance-level row (workspace_id NULL) so it never lands in some workspace's audit feed.
-- It stores the target user id and email DOMAIN only, never the email or name.
CREATE OR REPLACE FUNCTION public.admin_set_account_disabled(
  p_id         text,
  p_disabled   boolean,
  p_actor_id   text,
  p_ip         text,
  p_request_id text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user_id text;
  v_email   text;
BEGIN
  SELECT u.id, u.email
    INTO v_user_id, v_email
    FROM public.users u
   WHERE u.id = p_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'account_not_found' USING ERRCODE = 'P0002';
  END IF;

  IF p_disabled THEN
    UPDATE public.users
       SET disabled_at = COALESCE(disabled_at, (now() AT TIME ZONE 'UTC'))
     WHERE id = p_id;

    DELETE FROM public.refresh_tokens
     WHERE user_id = p_id;

    DELETE FROM public.password_reset_tokens
     WHERE user_id = p_id
       AND used_at IS NULL;
  ELSE
    UPDATE public.users
       SET disabled_at = NULL
     WHERE id = p_id;
  END IF;

  INSERT INTO public.audit_log (
    id, workspace_id, actor_user_id, actor_kind, action,
    target_type, target_id, ip, request_id, meta, created_at
  ) VALUES (
    gen_random_uuid()::text, NULL, p_actor_id, 'user',
    CASE WHEN p_disabled THEN 'account.disable' ELSE 'account.enable' END,
    'user', p_id, p_ip, p_request_id,
    jsonb_build_object('targetUserId', p_id, 'emailDomain', lower(split_part(v_email, '@', 2))),
    (now() AT TIME ZONE 'UTC')
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_delete_account(
  p_id         text,
  p_actor_id   text,
  p_ip         text,
  p_request_id text
)
RETURNS TABLE (
  image_id   text,
  image_ext  text,
  asset_kind text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user_id       text;
  v_email         text;
  v_disabled_at   timestamp(3);
  v_ws_ids        text[];
  v_sole_owner_ws text[];
  v_solo_ws_ids   text[];
BEGIN
  SELECT u.id, u.email, u.disabled_at
    INTO v_user_id, v_email, v_disabled_at
    FROM public.users u
   WHERE u.id = p_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'account_not_found' USING ERRCODE = 'P0002';
  END IF;

  IF v_disabled_at IS NULL THEN
    RAISE EXCEPTION 'account_not_disabled' USING ERRCODE = 'P0001';
  END IF;

  -- Serialize with every concurrent membership change BEFORE deciding anything: lock the user's
  -- workspaces (blocks a concurrent invite accept / member insert, which takes a FK key-share lock
  -- on the workspace row) and every membership row in them (blocks role changes and removals).
  -- Deterministic order avoids deadlocks. Membership is only read after these locks are held.
  SELECT array_agg(wm.workspace_id ORDER BY wm.workspace_id)
    INTO v_ws_ids
    FROM public.workspace_members wm
   WHERE wm.user_id = p_id;

  IF v_ws_ids IS NOT NULL THEN
    PERFORM 1 FROM public.workspaces w
     WHERE w.id = ANY(v_ws_ids)
     ORDER BY w.id
     FOR UPDATE;
    PERFORM 1 FROM public.workspace_members m
     WHERE m.workspace_id = ANY(v_ws_ids)
     ORDER BY m.workspace_id, m.user_id
     FOR UPDATE;
  END IF;

  SELECT array_agg(w.name ORDER BY w.name ASC, w.id ASC)
    INTO v_sole_owner_ws
    FROM public.workspaces w
    JOIN public.workspace_members wm
      ON wm.workspace_id = w.id
     AND wm.user_id = p_id
   WHERE wm.role = 'owner'::public."Role"
     AND EXISTS (
       SELECT 1 FROM public.workspace_members wm2
        WHERE wm2.workspace_id = w.id AND wm2.user_id <> p_id
     )
     AND NOT EXISTS (
       SELECT 1 FROM public.workspace_members wm3
        WHERE wm3.workspace_id = w.id AND wm3.user_id <> p_id
          AND wm3.role = 'owner'::public."Role"
     );

  IF v_sole_owner_ws IS NOT NULL AND array_length(v_sole_owner_ws, 1) > 0 THEN
    RAISE EXCEPTION 'sole_owner:%', to_json(v_sole_owner_ws)::text USING ERRCODE = 'P0001';
  END IF;

  SELECT array_agg(w.id)
    INTO v_solo_ws_ids
    FROM public.workspaces w
    JOIN public.workspace_members wm
      ON wm.workspace_id = w.id
     AND wm.user_id = p_id
   WHERE NOT EXISTS (
     SELECT 1 FROM public.workspace_members wm2
      WHERE wm2.workspace_id = w.id AND wm2.user_id <> p_id
   );

  -- Integrations act as their creator: delete the user's connections everywhere (and those in
  -- workspaces about to be deleted) BEFORE their tokens, because connections.token_id is RESTRICT.
  DELETE FROM public.connections c
   WHERE c.created_by = p_id
      OR (v_solo_ws_ids IS NOT NULL AND c.workspace_id = ANY(v_solo_ws_ids));

  DELETE FROM public.api_tokens t
   WHERE t.created_by = p_id
      OR (v_solo_ws_ids IS NOT NULL AND t.workspace_id = ANY(v_solo_ws_ids));

  IF v_solo_ws_ids IS NOT NULL AND array_length(v_solo_ws_ids, 1) > 0 THEN
    RETURN QUERY
      SELECT i.id, i.ext, 'image'::text
        FROM public.images i
       WHERE i.workspace_id = ANY(v_solo_ws_ids)
      UNION ALL
      SELECT f.id, f.ext, 'file'::text
        FROM public.files f
       WHERE f.workspace_id = ANY(v_solo_ws_ids);

    DELETE FROM public.workspaces
     WHERE id = ANY(v_solo_ws_ids);
  END IF;

  DELETE FROM public.workspace_members
   WHERE user_id = p_id;

  DELETE FROM public.users
   WHERE id = p_id;

  INSERT INTO public.audit_log (
    id, workspace_id, actor_user_id, actor_kind, action,
    target_type, target_id, ip, request_id, meta, created_at
  ) VALUES (
    gen_random_uuid()::text, NULL, p_actor_id, 'user', 'account.delete',
    'user', p_id, p_ip, p_request_id,
    jsonb_build_object('targetUserId', p_id, 'emailDomain', lower(split_part(v_email, '@', 2))),
    (now() AT TIME ZONE 'UTC')
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_list_accounts() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.admin_set_account_disabled(text, boolean, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.admin_delete_account(text, text, text, text) FROM PUBLIC;

REVOKE ALL ON FUNCTION public.admin_list_accounts() FROM notion_test_user;
REVOKE ALL ON FUNCTION public.admin_set_account_disabled(text, boolean, text, text, text) FROM notion_test_user;
REVOKE ALL ON FUNCTION public.admin_delete_account(text, text, text, text) FROM notion_test_user;

DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'notion_worker_user') THEN
    REVOKE ALL ON FUNCTION public.admin_list_accounts() FROM notion_worker_user;
    REVOKE ALL ON FUNCTION public.admin_set_account_disabled(text, boolean, text, text, text) FROM notion_worker_user;
    REVOKE ALL ON FUNCTION public.admin_delete_account(text, text, text, text) FROM notion_worker_user;
  END IF;
END
$$;

GRANT EXECUTE ON FUNCTION public.admin_list_accounts() TO notion_auth_user;
GRANT EXECUTE ON FUNCTION public.admin_set_account_disabled(text, boolean, text, text, text) TO notion_auth_user;
GRANT EXECUTE ON FUNCTION public.admin_delete_account(text, text, text, text) TO notion_auth_user;

-- 19) search_path hardening sweep (2026-11-21): every SECURITY DEFINER function ends its search_path
--     with pg_temp so a session cannot shadow tables or functions with temporary objects.
--     sync_page_search_text, mail_outbox_count and mail_outbox_record live only in migrations (never
--     redefined above), so they are pinned here.
ALTER FUNCTION public.sync_page_search_text() SET search_path = public, pg_temp;
ALTER FUNCTION public.mail_outbox_count(text, text, interval, interval) SET search_path = public, pg_temp;
ALTER FUNCTION public.mail_outbox_record(text, text, text, text, text, text) SET search_path = public, pg_temp;

-- 20) Stream S4: files (video/audio/generic file uploads) and link_previews cache.
GRANT SELECT, INSERT, UPDATE, DELETE ON files, link_previews TO notion_test_user;
REVOKE ALL ON files, link_previews FROM notion_auth_user;
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'notion_worker_user') THEN
    REVOKE ALL ON files, link_previews FROM notion_worker_user;
  END IF;
END
$$;

ALTER TABLE files ENABLE ROW LEVEL SECURITY;
ALTER TABLE link_previews ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS file_select ON files;
DROP POLICY IF EXISTS file_insert ON files;
DROP POLICY IF EXISTS file_update ON files;
DROP POLICY IF EXISTS file_delete ON files;

CREATE POLICY file_select ON files FOR SELECT
  USING (workspace_id IN (SELECT public.my_workspace_ids()) AND public.can_read_page_in_workspace(page_id, workspace_id));
CREATE POLICY file_insert ON files FOR INSERT
  WITH CHECK (public.can_write_content(workspace_id) AND public.can_write_page_in_workspace(page_id, workspace_id));
CREATE POLICY file_update ON files FOR UPDATE
  USING (public.can_write_content(workspace_id) AND public.can_write_page_in_workspace(page_id, workspace_id))
  WITH CHECK (public.can_write_content(workspace_id) AND public.can_write_page_in_workspace(page_id, workspace_id));
CREATE POLICY file_delete ON files FOR DELETE
  USING (public.can_write_content(workspace_id) AND public.can_write_page_in_workspace(page_id, workspace_id));

DROP POLICY IF EXISTS link_preview_select ON link_previews;
DROP POLICY IF EXISTS link_preview_insert ON link_previews;
DROP POLICY IF EXISTS link_preview_update ON link_previews;
DROP POLICY IF EXISTS link_preview_delete ON link_previews;

CREATE POLICY link_preview_select ON link_previews FOR SELECT
  USING (NULLIF(current_setting('app.user_id', true), '') IS NOT NULL);
CREATE POLICY link_preview_insert ON link_previews FOR INSERT
  WITH CHECK (NULLIF(current_setting('app.user_id', true), '') IS NOT NULL);
CREATE POLICY link_preview_update ON link_previews FOR UPDATE
  USING (NULLIF(current_setting('app.user_id', true), '') IS NOT NULL)
  WITH CHECK (NULLIF(current_setting('app.user_id', true), '') IS NOT NULL);
CREATE POLICY link_preview_delete ON link_previews FOR DELETE
  USING (NULLIF(current_setting('app.user_id', true), '') IS NOT NULL);

-- Files of a shared page: returns the row ONLY when the file belongs to the single page
-- named by the unexpired, non-deleted share token.
CREATE OR REPLACE FUNCTION public.share_get_file(p_token text, p_file_id text)
RETURNS files
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT f.* FROM public.files f
  WHERE f.id = p_file_id
    AND f.page_id = (
      SELECT ps.page_id
        FROM public.page_shares ps
        JOIN public.pages p ON p.id = ps.page_id
       WHERE ps.token = p_token
         AND p.deleted_at IS NULL
         AND (ps.expires_at IS NULL OR ps.expires_at > (now() AT TIME ZONE 'UTC'))
    );
$$;
REVOKE EXECUTE ON FUNCTION public.share_get_file(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.share_get_file(text, text) TO notion_test_user;


-- Extend admin_delete_account to also return file ids+ext from deleted solo workspaces.


REVOKE ALL ON FUNCTION public.admin_delete_account(text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.admin_delete_account(text, text, text, text) FROM notion_test_user;
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'notion_worker_user') THEN
    REVOKE ALL ON FUNCTION public.admin_delete_account(text, text, text, text) FROM notion_worker_user;
  END IF;
END
$$;
GRANT EXECUTE ON FUNCTION public.admin_delete_account(text, text, text, text) TO notion_auth_user;

-- 21) Stream S4-fix: orphan-file sweeper helper (returns only existing file IDs from a candidate list).
CREATE OR REPLACE FUNCTION public.existing_file_ids(p_ids text[])
RETURNS TABLE(id text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT f.id FROM public.files f WHERE f.id = ANY(p_ids);
$$;
REVOKE EXECUTE ON FUNCTION public.existing_file_ids(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.existing_file_ids(text[]) TO notion_test_user;
-- 20) Stream S3 (2026-11-21): page lock guard + "Getting started" onboarding page.
--     (a) A locked page is read-only for everyone except owner/admin. The check lives in
--         can_write_page_by_id / can_write_page_in_workspace (redefined below, replacing the
--         earlier definitions — last one in this file wins on apply), so the app-level guards
--         (blocks service, images service, share management) return a clean 403, and the
--         blocks/images RLS policies deny as a backstop.
--     (b) A BEFORE trigger on blocks is the final backstop: it fires on every block write,
--         including the anonymous share write path (which has no app.user_id). It fails
--         CLOSED: no session identity on a locked page is a refusal. The only system block
--         writer is the bootstrap below, which never creates a locked page.
--     (c) bootstrap_user_workspace is redefined to also create a "Getting started" page with
--         a real doc block, exactly once per bootstrap call. CREATE OR REPLACE keeps the
--         function's owner and the existing REVOKE/GRANT lines above valid.

CREATE OR REPLACE FUNCTION public.can_write_page_by_id(p_page_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.pages p
    WHERE p.id = p_page_id
      AND (
        public.can_write_page(p.workspace_id, p.teamspace_id, p.visibility, p.created_by)
        OR (
          public.page_grant_role(p_page_id) = 'editor'
          AND public.can_write_content(p.workspace_id)
        )
      )
      -- Stream S3: a locked page is writable only by owner/admin.
      AND NOT (
        p.locked
        AND COALESCE((
          SELECT m.role::text FROM public.workspace_members m
          WHERE m.workspace_id = p.workspace_id
            AND m.user_id = current_setting('app.user_id', true)
        ), '') NOT IN ('owner', 'admin')
      )
  );
$$;

CREATE OR REPLACE FUNCTION public.can_write_page_in_workspace(p_page_id text, p_workspace_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.pages p
    WHERE p.id = p_page_id
      AND p.workspace_id = p_workspace_id
      AND (
        public.can_write_page(p.workspace_id, p.teamspace_id, p.visibility, p.created_by)
        OR (
          public.page_grant_role(p_page_id) = 'editor'
          AND public.can_write_content(p.workspace_id)
        )
      )
      -- Stream S3: a locked page is writable only by owner/admin.
      AND NOT (
        p.locked
        AND COALESCE((
          SELECT m.role::text FROM public.workspace_members m
          WHERE m.workspace_id = p.workspace_id
            AND m.user_id = current_setting('app.user_id', true)
        ), '') NOT IN ('owner', 'admin')
      )
  );
$$;

-- Backstop trigger: refuses any block write on a locked page by a non-owner/admin caller.
CREATE OR REPLACE FUNCTION public.page_lock_block_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_page_id text;
  v_ws_id   text;
  v_locked  boolean;
  v_user_id text;
  v_role    text;
BEGIN
  v_page_id := COALESCE(NEW.page_id, OLD.page_id);
  SELECT p.locked, p.workspace_id INTO v_locked, v_ws_id
    FROM public.pages p
   WHERE p.id = v_page_id;
  IF NOT COALESCE(v_locked, false) THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  v_user_id := current_setting('app.user_id', true);
  IF v_user_id IS NULL OR v_user_id = '' THEN
    RAISE EXCEPTION 'page is locked' USING ERRCODE = '42501';
  END IF;
  SELECT m.role::text INTO v_role
    FROM public.workspace_members m
   WHERE m.workspace_id = v_ws_id
     AND m.user_id = v_user_id;
  IF v_role IN ('owner', 'admin') THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  RAISE EXCEPTION 'page is locked' USING ERRCODE = '42501';
END;
$$;
REVOKE EXECUTE ON FUNCTION public.page_lock_block_guard() FROM PUBLIC;

DROP TRIGGER IF EXISTS page_lock_guard ON blocks;
CREATE TRIGGER page_lock_guard
BEFORE INSERT OR UPDATE OR DELETE ON blocks
FOR EACH ROW EXECUTE FUNCTION public.page_lock_block_guard();

-- Onboarding: redefined bootstrap that also seeds one "Getting started" page (a real doc
-- block built only from node types the sanitiser already allows: doc, heading, paragraph,
-- bulletList, listItem, text). Existing workspaces are untouched — this only runs for
-- brand-new personal workspaces (register / account invite).
CREATE OR REPLACE FUNCTION public.bootstrap_user_workspace(p_user_id text, p_name text)
RETURNS text
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH ws AS (
    INSERT INTO workspaces (id, name, slug, created_at, updated_at)
    VALUES (gen_random_uuid()::text,
            p_name || E'''s workspace',
            lower(regexp_replace(p_name, '[^a-z0-9]+', '-', 'g')) || '-' || translate(gen_random_uuid()::text, '0123456789-', 'ghijklmnop'),
            (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'))
    RETURNING id
  ),
  member AS (
    INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
    SELECT ws.id, p_user_id, 'owner'::"Role", (now() AT TIME ZONE 'UTC') FROM ws
  ),
  page AS (
    INSERT INTO pages (id, workspace_id, parent_id, title, icon, position, created_by, created_at, updated_at)
    SELECT gen_random_uuid()::text, ws.id, NULL, 'Getting started', E'\U0001F680', '0', p_user_id,
           (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC')
    FROM ws
    RETURNING id
  ),
  block AS (
    INSERT INTO blocks (id, page_id, workspace_id, parent_id, position, type, content, props, created_by, created_at, updated_at)
    SELECT gen_random_uuid()::text, page.id, ws.id, NULL, '0', 'doc',
      $jotbury${"type":"doc","content":[{"type":"heading","attrs":{"level":1},"content":[{"type":"text","text":"Welcome to Jotbury"}]},{"type":"paragraph","content":[{"type":"text","text":"Jotbury is your private workspace for notes and documents. It runs entirely on your own server — no SaaS, no external accounts — and everything you write is stored in your database."}]},{"type":"heading","attrs":{"level":2},"content":[{"type":"text","text":"Write faster"}]},{"type":"bulletList","content":[{"type":"listItem","content":[{"type":"paragraph","content":[{"type":"text","text":"Type / anywhere to open the slash menu and insert headings, to-do lists, tables, images and more."}]}]},{"type":"listItem","content":[{"type":"paragraph","content":[{"type":"text","text":"Drag a page in the sidebar on the left to reorder it, or right-click a page to add sub-pages."}]}]}]},{"type":"heading","attrs":{"level":2},"content":[{"type":"text","text":"Share"}]},{"type":"paragraph","content":[{"type":"text","text":"Open Share in the top right of any page to give people a link — view-only or editable, and revocable at any time."}]},{"type":"heading","attrs":{"level":2},"content":[{"type":"text","text":"Organise and recover"}]},{"type":"paragraph","content":[{"type":"text","text":"Deleted pages land in the Trash, where you can restore them. Use the search box in the sidebar to find anything you have written."}]}]}$jotbury$,
      '{}'::jsonb, p_user_id, (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC')
    FROM ws, page
  )
  SELECT (SELECT id FROM ws);
$$;

-- 20) AI usage daily quota & Stream S9 audit actions (ai.ask, ai.transform, mcp.call).
--     ai_usage is strictly per-user (user_id = app.user_id) for SELECT, INSERT, UPDATE;
--     direct DELETE is revoked from the runtime app role.
GRANT SELECT, INSERT, UPDATE ON ai_usage TO notion_test_user;
REVOKE DELETE ON ai_usage FROM notion_test_user;
REVOKE ALL ON ai_usage FROM notion_auth_user;
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'notion_worker_user') THEN
    REVOKE ALL ON ai_usage FROM notion_worker_user;
  END IF;
END
$$;

ALTER TABLE ai_usage ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ai_usage_select ON ai_usage;
DROP POLICY IF EXISTS ai_usage_insert ON ai_usage;
DROP POLICY IF EXISTS ai_usage_update ON ai_usage;

CREATE POLICY ai_usage_select ON ai_usage FOR SELECT
  USING (user_id = current_setting('app.user_id', true));
CREATE POLICY ai_usage_insert ON ai_usage FOR INSERT
  WITH CHECK (user_id = current_setting('app.user_id', true));
CREATE POLICY ai_usage_update ON ai_usage FOR UPDATE
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));


-- 20) Real-time collaboration Yjs state (page_ydocs, Stream S8).
--     Direct access is revoked from all runtime roles; all reads and writes go through
--     the SECURITY DEFINER functions below with page-level permission checks.
REVOKE ALL ON page_ydocs FROM PUBLIC;
REVOKE ALL ON page_ydocs FROM notion_test_user;
REVOKE ALL ON page_ydocs FROM notion_auth_user;
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'notion_worker_user') THEN
    REVOKE ALL ON page_ydocs FROM notion_worker_user;
  END IF;
END
$$;

ALTER TABLE page_ydocs ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.collab_get_ydoc(p_page_id text)
RETURNS TABLE (
  state             bytea,
  state_vector      bytea,
  doc_block_version integer,
  byte_size         integer,
  updated_at        timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller text := current_setting('app.user_id', true);
  v_ws     text;
BEGIN
  IF v_caller IS NULL OR v_caller = '' THEN
    RAISE EXCEPTION 'missing identity' USING ERRCODE = '42501';
  END IF;

  SELECT p.workspace_id INTO v_ws
    FROM public.pages p
   WHERE p.id = p_page_id
     AND p.deleted_at IS NULL;

  IF v_ws IS NULL OR NOT public.can_read_page_in_workspace(p_page_id, v_ws) THEN
    RETURN;
  END IF;

  RETURN QUERY
    SELECT y.state, y.state_vector, y.doc_block_version, y.byte_size, y.updated_at
      FROM public.page_ydocs y
     WHERE y.page_id = p_page_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.collab_upsert_ydoc(
  p_page_id           text,
  p_state             bytea,
  p_state_vector      bytea,
  p_doc_block_version integer,
  p_byte_size         integer
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller text := current_setting('app.user_id', true);
  v_ws     text;
BEGIN
  IF v_caller IS NULL OR v_caller = '' THEN
    RAISE EXCEPTION 'missing identity' USING ERRCODE = '42501';
  END IF;

  IF p_byte_size IS NULL OR p_byte_size < 0 OR p_byte_size > 8388608 THEN
    RAISE EXCEPTION 'ydoc exceeds 8 MB limit' USING ERRCODE = '22023';
  END IF;

  SELECT p.workspace_id INTO v_ws
    FROM public.pages p
   WHERE p.id = p_page_id
     AND p.deleted_at IS NULL;

  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'page not found' USING ERRCODE = 'P0002';
  END IF;

  IF NOT public.can_write_page_in_workspace(p_page_id, v_ws) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.page_ydocs (page_id, state, state_vector, doc_block_version, byte_size, updated_at)
  VALUES (p_page_id, p_state, p_state_vector, p_doc_block_version, p_byte_size, now())
  ON CONFLICT (page_id) DO UPDATE
    SET state             = EXCLUDED.state,
        state_vector      = EXCLUDED.state_vector,
        doc_block_version = EXCLUDED.doc_block_version,
        byte_size         = EXCLUDED.byte_size,
        updated_at        = now();
END;
$$;

CREATE OR REPLACE FUNCTION public.collab_delete_ydoc(p_page_id text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller text := current_setting('app.user_id', true);
  v_ws     text;
BEGIN
  IF v_caller IS NULL OR v_caller = '' THEN
    RAISE EXCEPTION 'missing identity' USING ERRCODE = '42501';
  END IF;

  SELECT p.workspace_id INTO v_ws
    FROM public.pages p
   WHERE p.id = p_page_id;

  IF v_ws IS NULL THEN
    RETURN;
  END IF;

  IF NOT public.can_write_page_in_workspace(p_page_id, v_ws) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;

  DELETE FROM public.page_ydocs WHERE page_id = p_page_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.collab_invalidate_ydoc_for_share(p_token text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_page_id text;
BEGIN
  SELECT ps.page_id INTO v_page_id
    FROM public.page_shares ps
    JOIN public.pages p ON p.id = ps.page_id
   WHERE ps.token = p_token
     AND ps.permission = 'edit'
     AND (ps.expires_at IS NULL OR ps.expires_at > now())
     AND p.deleted_at IS NULL;

  IF v_page_id IS NULL THEN
    RETURN NULL;
  END IF;

  DELETE FROM public.page_ydocs WHERE page_id = v_page_id;
  RETURN v_page_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.collab_get_ydoc(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.collab_upsert_ydoc(text, bytea, bytea, integer, integer) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.collab_delete_ydoc(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.collab_invalidate_ydoc_for_share(text) FROM PUBLIC;

REVOKE EXECUTE ON FUNCTION public.collab_get_ydoc(text) FROM notion_auth_user;
REVOKE EXECUTE ON FUNCTION public.collab_upsert_ydoc(text, bytea, bytea, integer, integer) FROM notion_auth_user;
REVOKE EXECUTE ON FUNCTION public.collab_delete_ydoc(text) FROM notion_auth_user;
REVOKE EXECUTE ON FUNCTION public.collab_invalidate_ydoc_for_share(text) FROM notion_auth_user;

DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'notion_worker_user') THEN
    REVOKE EXECUTE ON FUNCTION public.collab_get_ydoc(text) FROM notion_worker_user;
    REVOKE EXECUTE ON FUNCTION public.collab_upsert_ydoc(text, bytea, bytea, integer, integer) FROM notion_worker_user;
    REVOKE EXECUTE ON FUNCTION public.collab_delete_ydoc(text) FROM notion_worker_user;
    REVOKE EXECUTE ON FUNCTION public.collab_invalidate_ydoc_for_share(text) FROM notion_worker_user;
  END IF;
END
$$;

GRANT EXECUTE ON FUNCTION public.collab_get_ydoc(text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.collab_upsert_ydoc(text, bytea, bytea, integer, integer) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.collab_delete_ydoc(text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.collab_invalidate_ydoc_for_share(text) TO notion_test_user;

-- 21) Real-time collaboration system projector & hardening (Stream S8-fix).
--     System projector functions allow room persistence and materialisation without
--     depending on a specific user's ongoing session, while strictly validating
--     page existence, advisory locks, expected doc_block_version, and actor authorship.

CREATE OR REPLACE FUNCTION public.collab_system_upsert_ydoc(
  p_page_id           text,
  p_state             bytea,
  p_state_vector      bytea,
  p_doc_block_version integer,
  p_byte_size         integer
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_byte_size IS NULL OR p_byte_size < 0 OR p_byte_size > 8388608 THEN
    RAISE EXCEPTION 'ydoc exceeds 8 MB limit' USING ERRCODE = '22023';
  END IF;
  IF p_state IS NULL OR octet_length(p_state) > 8388608 THEN
    RAISE EXCEPTION 'ydoc state exceeds 8 MB limit' USING ERRCODE = '22023';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.pages p WHERE p.id = p_page_id AND p.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'page not found' USING ERRCODE = 'P0002';
  END IF;

  INSERT INTO public.page_ydocs (page_id, state, state_vector, doc_block_version, byte_size, updated_at)
  VALUES (p_page_id, p_state, p_state_vector, p_doc_block_version, p_byte_size, now())
  ON CONFLICT (page_id) DO UPDATE
    SET state             = EXCLUDED.state,
        state_vector      = EXCLUDED.state_vector,
        doc_block_version = EXCLUDED.doc_block_version,
        byte_size         = EXCLUDED.byte_size,
        updated_at        = now();
END;
$$;

CREATE OR REPLACE FUNCTION public.collab_system_delete_ydoc(p_page_id text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  DELETE FROM public.page_ydocs WHERE page_id = p_page_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.collab_materialise_doc(
  p_page_id          text,
  p_doc              text,
  p_expected_version integer,
  p_actor_id         text
)
RETURNS TABLE (
  block_id    text,
  version     integer,
  conflict    boolean,
  actor_valid boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_ws             text;
  v_title          text;
  v_icon           text;
  v_actor          text := NULL;
  v_actor_valid    boolean := false;
  v_prev_user      text;
  v_block_id       text;
  v_old_content    text;
  v_old_version    integer;
  v_new_version    integer;
  v_content_json   jsonb;
  v_content_hash   text;
  v_latest_pv_id   text;
  v_latest_reason  text;
  v_latest_hash    text;
  v_latest_at      timestamptz;
  v_recent_audit   text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_page_id, 0));

  SELECT p.workspace_id, p.title, p.icon
    INTO v_ws, v_title, v_icon
    FROM public.pages p
   WHERE p.id = p_page_id
     AND p.deleted_at IS NULL;

  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'page not found' USING ERRCODE = 'P0002';
  END IF;

  IF p_actor_id IS NOT NULL AND p_actor_id <> '' THEN
    v_prev_user := current_setting('app.user_id', true);
    PERFORM set_config('app.user_id', p_actor_id, true);
    SELECT EXISTS (
      SELECT 1
        FROM public.users u
        JOIN public.workspace_members wm ON wm.user_id = u.id AND wm.workspace_id = v_ws
       WHERE u.id = p_actor_id
         AND u.disabled_at IS NULL
         AND wm.role IN ('owner', 'admin', 'editor')
         AND public.can_write_page_by_id(p_page_id)
    ) INTO v_actor_valid;
    PERFORM set_config('app.user_id', COALESCE(v_prev_user, ''), true);
    IF v_actor_valid THEN
      v_actor := p_actor_id;
    END IF;
  END IF;

  SELECT b.id, b.content, b.version
    INTO v_block_id, v_old_content, v_old_version
    FROM public.blocks b
   WHERE b.page_id = p_page_id
     AND b.type = 'doc'
     AND b.deleted_at IS NULL
   ORDER BY b.position ASC
   LIMIT 1
   FOR UPDATE;

  IF v_block_id IS NOT NULL THEN
    IF v_old_version <> p_expected_version THEN
      RETURN QUERY SELECT v_block_id, v_old_version, true, v_actor_valid;
      RETURN;
    END IF;

    v_new_version := v_old_version + 1;
    UPDATE public.blocks
       SET content    = p_doc,
           updated_by = v_actor,
           updated_at = (now() AT TIME ZONE 'UTC'),
           version    = v_new_version
     WHERE id = v_block_id;
  ELSE
    IF p_expected_version <> 0 THEN
      RETURN QUERY SELECT NULL::text, 0, true, v_actor_valid;
      RETURN;
    END IF;

    v_block_id := gen_random_uuid()::text;
    v_new_version := 1;
    INSERT INTO public.blocks (
      id, page_id, workspace_id, parent_id, position, type, content, props,
      created_by, updated_by, created_at, updated_at, version
    ) VALUES (
      v_block_id, p_page_id, v_ws, NULL, 'V', 'doc', p_doc, '{}'::jsonb,
      v_actor, v_actor, (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'), 1
    );
  END IF;

  v_content_json := CASE WHEN p_doc IS NULL OR p_doc = '' THEN NULL ELSE p_doc::jsonb END;
  v_content_hash := encode(
    sha256(convert_to(
      json_build_object(
        'title', COALESCE(v_title, ''),
        'icon', v_icon,
        'content', v_content_json
      )::text,
      'UTF8'
    )),
    'hex'
  );

  SELECT pv.id, pv.reason, pv.content_hash, COALESCE(pv.merged_at, pv.created_at)
    INTO v_latest_pv_id, v_latest_reason, v_latest_hash, v_latest_at
    FROM public.page_versions pv
   WHERE pv.page_id = p_page_id
   ORDER BY pv.created_at DESC, pv.id DESC
   LIMIT 1;

  IF v_latest_pv_id IS NOT NULL AND v_latest_hash = v_content_hash THEN
    NULL; -- identical snapshot: no-op
  ELSIF v_latest_pv_id IS NOT NULL
    AND v_latest_reason = 'edit'
    AND v_latest_at >= (now() AT TIME ZONE 'UTC') - interval '5 minutes' THEN
    -- Coalesce collab history checkpoints per room/page per 5 minutes regardless of author.
    UPDATE public.page_versions
       SET content      = v_content_json,
           content_hash = v_content_hash,
           title        = v_title,
           icon         = v_icon,
           merged_at    = (now() AT TIME ZONE 'UTC')
     WHERE id = v_latest_pv_id;
  ELSE
    INSERT INTO public.page_versions (
      id, workspace_id, page_id, author_user_id, author_kind, reason,
      title, icon, content, content_hash, created_at
    ) VALUES (
      gen_random_uuid()::text, v_ws, p_page_id, v_actor,
      CASE WHEN v_actor IS NULL THEN 'system' ELSE 'user' END,
      'edit', v_title, v_icon, v_content_json, v_content_hash, (now() AT TIME ZONE 'UTC')
    );
  END IF;

  IF v_actor IS NOT NULL AND (v_old_content IS DISTINCT FROM p_doc) THEN
    SELECT al.id INTO v_recent_audit
      FROM public.audit_log al
     WHERE al.workspace_id = v_ws
       AND al.target_id = p_page_id
       AND al.action = 'page.content_update'
       AND al.created_at >= (now() AT TIME ZONE 'UTC') - interval '5 minutes'
     LIMIT 1;

    IF v_recent_audit IS NULL THEN
      INSERT INTO public.audit_log (
        id, workspace_id, actor_user_id, actor_kind, action,
        target_type, target_id, meta, created_at
      ) VALUES (
        gen_random_uuid()::text, v_ws, v_actor, 'user', 'page.content_update',
        'page', p_page_id, jsonb_build_object('blockId', v_block_id, 'source', 'collab'),
        (now() AT TIME ZONE 'UTC')
      );
    END IF;
  END IF;

  RETURN QUERY SELECT v_block_id, v_new_version, false, v_actor_valid;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.collab_system_upsert_ydoc(text, bytea, bytea, integer, integer) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.collab_system_delete_ydoc(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.collab_materialise_doc(text, text, integer, text) FROM PUBLIC;

REVOKE EXECUTE ON FUNCTION public.collab_system_upsert_ydoc(text, bytea, bytea, integer, integer) FROM notion_auth_user;
REVOKE EXECUTE ON FUNCTION public.collab_system_delete_ydoc(text) FROM notion_auth_user;
REVOKE EXECUTE ON FUNCTION public.collab_materialise_doc(text, text, integer, text) FROM notion_auth_user;

DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'notion_worker_user') THEN
    REVOKE EXECUTE ON FUNCTION public.collab_system_upsert_ydoc(text, bytea, bytea, integer, integer) FROM notion_worker_user;
    REVOKE EXECUTE ON FUNCTION public.collab_system_delete_ydoc(text) FROM notion_worker_user;
    REVOKE EXECUTE ON FUNCTION public.collab_materialise_doc(text, text, integer, text) FROM notion_worker_user;
  END IF;
END
$$;

GRANT EXECUTE ON FUNCTION public.collab_system_upsert_ydoc(text, bytea, bytea, integer, integer) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.collab_system_delete_ydoc(text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.collab_materialise_doc(text, text, integer, text) TO notion_test_user;


-- 22) Real-time collaboration re-review hardening (Stream S8-fix2).
--     Follow-up deploy step: create a dedicated DB role (e.g. notion_collab_projector)
--     and restrict EXECUTE on collab_system_* and collab_materialise_doc to that role
--     instead of notion_test_user. Until that deployment change is rolled out, harden
--     these SECURITY DEFINER functions in depth:
--       (a) Reject NULL arguments (ERRCODE 22004; p_actor_id NULL allowed only as
--           explicit system actor in collab_materialise_doc).
--       (b) Require p_page_id to exist and not be deleted.
--       (c) Require collab_materialise_doc p_doc to be valid JSON with type = 'doc'
--           and octet_length <= 8 MiB, and refuse (return conflict) if actor_valid is
--           false AND the page has no valid recent editor.
--       (d) Require collab_system_upsert_ydoc doc_block_version to match current doc
--           block version.
--       (e) Acquire pg_advisory_xact_lock(hashtextextended(v_page_id, 0)) in
--           share_upsert_block and share_delete_block to serialise against collab
--           materialisation.

CREATE OR REPLACE FUNCTION public.collab_system_upsert_ydoc(
  p_page_id           text,
  p_state             bytea,
  p_state_vector      bytea,
  p_doc_block_version integer,
  p_byte_size         integer
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_current_doc_version integer;
BEGIN
  IF p_page_id IS NULL
     OR p_state IS NULL
     OR p_state_vector IS NULL
     OR p_doc_block_version IS NULL
     OR p_byte_size IS NULL THEN
    RAISE EXCEPTION 'null argument not allowed' USING ERRCODE = '22004';
  END IF;
  IF p_byte_size < 0 OR p_byte_size > 8388608 THEN
    RAISE EXCEPTION 'ydoc exceeds 8 MB limit' USING ERRCODE = '22023';
  END IF;
  IF octet_length(p_state) > 8388608 THEN
    RAISE EXCEPTION 'ydoc state exceeds 8 MB limit' USING ERRCODE = '22023';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.pages p WHERE p.id = p_page_id AND p.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'page not found' USING ERRCODE = 'P0002';
  END IF;

  SELECT COALESCE(
    (SELECT b.version
       FROM public.blocks b
      WHERE b.page_id = p_page_id
        AND b.type = 'doc'
        AND b.deleted_at IS NULL
      ORDER BY b.position ASC
      LIMIT 1),
    0
  ) INTO v_current_doc_version;

  IF v_current_doc_version IS DISTINCT FROM p_doc_block_version THEN
    RAISE EXCEPTION 'doc block version mismatch' USING ERRCODE = '40001';
  END IF;

  INSERT INTO public.page_ydocs (page_id, state, state_vector, doc_block_version, byte_size, updated_at)
  VALUES (p_page_id, p_state, p_state_vector, p_doc_block_version, p_byte_size, now())
  ON CONFLICT (page_id) DO UPDATE
    SET state             = EXCLUDED.state,
        state_vector      = EXCLUDED.state_vector,
        doc_block_version = EXCLUDED.doc_block_version,
        byte_size         = EXCLUDED.byte_size,
        updated_at        = now();
END;
$$;

CREATE OR REPLACE FUNCTION public.collab_system_delete_ydoc(p_page_id text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_page_id IS NULL THEN
    RAISE EXCEPTION 'null argument not allowed' USING ERRCODE = '22004';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.pages p WHERE p.id = p_page_id AND p.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'page not found' USING ERRCODE = 'P0002';
  END IF;
  DELETE FROM public.page_ydocs WHERE page_id = p_page_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.collab_materialise_doc(
  p_page_id          text,
  p_doc              text,
  p_expected_version integer,
  p_actor_id         text
)
RETURNS TABLE (
  block_id    text,
  version     integer,
  conflict    boolean,
  actor_valid boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_ws                text;
  v_title             text;
  v_icon              text;
  v_actor             text := NULL;
  v_actor_valid       boolean := false;
  v_has_recent_editor boolean := false;
  v_candidate_uid     text;
  v_prev_user         text;
  v_block_id          text;
  v_old_content       text;
  v_old_version       integer;
  v_new_version       integer;
  v_content_json      jsonb;
  v_content_hash      text;
  v_latest_pv_id      text;
  v_latest_reason     text;
  v_latest_hash       text;
  v_latest_at         timestamptz;
  v_recent_audit      text;
BEGIN
  IF p_page_id IS NULL OR p_doc IS NULL OR p_expected_version IS NULL THEN
    RAISE EXCEPTION 'null argument not allowed' USING ERRCODE = '22004';
  END IF;
  IF octet_length(p_doc) > 8388608 THEN
    RAISE EXCEPTION 'doc exceeds 8 MB limit' USING ERRCODE = '22023';
  END IF;

  BEGIN
    v_content_json := p_doc::jsonb;
  EXCEPTION WHEN others THEN
    RAISE EXCEPTION 'invalid doc JSON' USING ERRCODE = '22P02';
  END;
  IF v_content_json IS NULL
     OR jsonb_typeof(v_content_json) <> 'object'
     OR COALESCE(v_content_json->>'type', '') <> 'doc' THEN
    RAISE EXCEPTION 'doc root must have type=doc' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_page_id, 0));

  SELECT p.workspace_id, p.title, p.icon
    INTO v_ws, v_title, v_icon
    FROM public.pages p
   WHERE p.id = p_page_id
     AND p.deleted_at IS NULL;

  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'page not found' USING ERRCODE = 'P0002';
  END IF;

  SELECT b.id, b.content, b.version
    INTO v_block_id, v_old_content, v_old_version
    FROM public.blocks b
   WHERE b.page_id = p_page_id
     AND b.type = 'doc'
     AND b.deleted_at IS NULL
   ORDER BY b.position ASC
   LIMIT 1
   FOR UPDATE;

  IF p_actor_id IS NOT NULL THEN
    IF p_actor_id <> '' THEN
      v_prev_user := current_setting('app.user_id', true);
      PERFORM set_config('app.user_id', p_actor_id, true);
      SELECT EXISTS (
        SELECT 1
          FROM public.users u
          JOIN public.workspace_members wm ON wm.user_id = u.id AND wm.workspace_id = v_ws
         WHERE u.id = p_actor_id
           AND u.disabled_at IS NULL
           AND wm.role IN ('owner', 'admin', 'editor')
           AND public.can_write_page_by_id(p_page_id)
      ) INTO v_actor_valid;
      PERFORM set_config('app.user_id', COALESCE(v_prev_user, ''), true);
      IF v_actor_valid THEN
        v_actor := p_actor_id;
      END IF;
    END IF;

    IF NOT v_actor_valid THEN
      v_prev_user := current_setting('app.user_id', true);
      FOR v_candidate_uid IN
        SELECT DISTINCT uid FROM (
          SELECT b.updated_by AS uid
            FROM public.blocks b
           WHERE b.page_id = p_page_id
             AND b.type = 'doc'
             AND b.deleted_at IS NULL
             AND b.updated_by IS NOT NULL
          UNION ALL
          SELECT pv.author_user_id AS uid
            FROM public.page_versions pv
           WHERE pv.page_id = p_page_id
             AND pv.author_kind = 'user'
             AND pv.author_user_id IS NOT NULL
             AND pv.created_at >= (now() AT TIME ZONE 'UTC') - interval '24 hours'
        ) sub
      LOOP
        PERFORM set_config('app.user_id', v_candidate_uid, true);
        IF EXISTS (
          SELECT 1
            FROM public.users u
            JOIN public.workspace_members wm ON wm.user_id = u.id AND wm.workspace_id = v_ws
           WHERE u.id = v_candidate_uid
             AND u.disabled_at IS NULL
             AND wm.role IN ('owner', 'admin', 'editor')
             AND public.can_write_page_by_id(p_page_id)
        ) THEN
          v_has_recent_editor := true;
          EXIT;
        END IF;
      END LOOP;
      PERFORM set_config('app.user_id', COALESCE(v_prev_user, ''), true);

      IF NOT v_has_recent_editor THEN
        RETURN QUERY SELECT v_block_id, COALESCE(v_old_version, 0), true, false;
        RETURN;
      END IF;
    END IF;
  END IF;

  IF v_block_id IS NOT NULL THEN
    IF v_old_version IS DISTINCT FROM p_expected_version THEN
      RETURN QUERY SELECT v_block_id, v_old_version, true, v_actor_valid;
      RETURN;
    END IF;

    v_new_version := v_old_version + 1;
    UPDATE public.blocks
       SET content    = p_doc,
           updated_by = v_actor,
           updated_at = (now() AT TIME ZONE 'UTC'),
           version    = v_new_version
     WHERE id = v_block_id;
  ELSE
    IF p_expected_version IS DISTINCT FROM 0 THEN
      RETURN QUERY SELECT NULL::text, 0, true, v_actor_valid;
      RETURN;
    END IF;

    v_block_id := gen_random_uuid()::text;
    v_new_version := 1;
    INSERT INTO public.blocks (
      id, page_id, workspace_id, parent_id, position, type, content, props,
      created_by, updated_by, created_at, updated_at, version
    ) VALUES (
      v_block_id, p_page_id, v_ws, NULL, 'V', 'doc', p_doc, '{}'::jsonb,
      v_actor, v_actor, (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'), 1
    );
  END IF;

  v_content_hash := encode(
    sha256(convert_to(
      json_build_object(
        'title', COALESCE(v_title, ''),
        'icon', v_icon,
        'content', v_content_json
      )::text,
      'UTF8'
    )),
    'hex'
  );

  SELECT pv.id, pv.reason, pv.content_hash, COALESCE(pv.merged_at, pv.created_at)
    INTO v_latest_pv_id, v_latest_reason, v_latest_hash, v_latest_at
    FROM public.page_versions pv
   WHERE pv.page_id = p_page_id
   ORDER BY pv.created_at DESC, pv.id DESC
   LIMIT 1;

  IF v_latest_pv_id IS NOT NULL AND v_latest_hash = v_content_hash THEN
    NULL; -- identical snapshot: no-op
  ELSIF v_latest_pv_id IS NOT NULL
    AND v_latest_reason = 'edit'
    AND v_latest_at >= (now() AT TIME ZONE 'UTC') - interval '5 minutes' THEN
    UPDATE public.page_versions
       SET content      = v_content_json,
           content_hash = v_content_hash,
           title        = v_title,
           icon         = v_icon,
           merged_at    = (now() AT TIME ZONE 'UTC')
     WHERE id = v_latest_pv_id;
  ELSE
    INSERT INTO public.page_versions (
      id, workspace_id, page_id, author_user_id, author_kind, reason,
      title, icon, content, content_hash, created_at
    ) VALUES (
      gen_random_uuid()::text, v_ws, p_page_id, v_actor,
      CASE WHEN v_actor IS NULL THEN 'system' ELSE 'user' END,
      'edit', v_title, v_icon, v_content_json, v_content_hash, (now() AT TIME ZONE 'UTC')
    );
  END IF;

  IF v_actor IS NOT NULL AND (v_old_content IS DISTINCT FROM p_doc) THEN
    SELECT al.id INTO v_recent_audit
      FROM public.audit_log al
     WHERE al.workspace_id = v_ws
       AND al.target_id = p_page_id
       AND al.action = 'page.content_update'
       AND al.created_at >= (now() AT TIME ZONE 'UTC') - interval '5 minutes'
     LIMIT 1;

    IF v_recent_audit IS NULL THEN
      INSERT INTO public.audit_log (
        id, workspace_id, actor_user_id, actor_kind, action,
        target_type, target_id, meta, created_at
      ) VALUES (
        gen_random_uuid()::text, v_ws, v_actor, 'user', 'page.content_update',
        'page', p_page_id, jsonb_build_object('blockId', v_block_id, 'source', 'collab'),
        (now() AT TIME ZONE 'UTC')
      );
    END IF;
  END IF;

  RETURN QUERY SELECT v_block_id, v_new_version, false, v_actor_valid;
END;
$$;

CREATE OR REPLACE FUNCTION public.share_upsert_block(
  p_token text, p_block_id text, p_parent_id text, p_position text,
  p_type text, p_content text, p_props jsonb
) RETURNS SETOF blocks
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_page_id text; v_perm text; v_ws text; v_old_type text; v_new_id text;
BEGIN
  SELECT page_id, permission INTO v_page_id, v_perm
    FROM page_shares
   WHERE token = p_token
     AND (expires_at IS NULL OR expires_at > (now() AT TIME ZONE 'UTC'));
  IF v_page_id IS NULL THEN RAISE EXCEPTION 'invalid share' USING ERRCODE = 'P0002'; END IF;
  IF v_perm <> 'edit' THEN RAISE EXCEPTION 'read-only share' USING ERRCODE = '42501'; END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(v_page_id, 0));
  PERFORM public.lock_page_for_block_write(v_page_id); -- one global lock order (section 30)

  SELECT workspace_id INTO v_ws FROM pages WHERE id = v_page_id AND deleted_at IS NULL;
  IF v_ws IS NULL THEN RAISE EXCEPTION 'invalid share' USING ERRCODE = 'P0002'; END IF;
  SELECT type INTO v_old_type FROM blocks WHERE id = p_block_id AND page_id = v_page_id AND deleted_at IS NULL;
  IF v_old_type = 'doc' AND p_type <> 'doc' THEN
    RAISE EXCEPTION 'cannot change type of doc block via share' USING ERRCODE = '22023';
  END IF;
  IF p_type IS NULL OR NOT (p_type = ANY(ARRAY[
    'doc',
    'text',
    'paragraph',
    'heading',
    'heading_1',
    'heading_2',
    'heading_3',
    'heading_4',
    'bulleted_list',
    'numbered_list',
    'todo',
    'quote',
    'callout',
    'code',
    'divider',
    'toggle'
  ]::text[])) THEN
    RAISE EXCEPTION 'unsupported block type for shared edit' USING ERRCODE = '22023';
  END IF;
  -- Pen test 2026-11-29 L4: an id that exists on ANOTHER page used to answer 404 while an
  -- unknown id created a row, so a share holder could test whether any block UUID exists on
  -- the instance. Decide the id before writing: an id that is not on this page (live or
  -- deleted) always creates a NEW block with a server-chosen id, so foreign and unknown ids
  -- answer identically and the share path never touches another page's row.
  v_new_id := p_block_id;
  IF NOT EXISTS (SELECT 1 FROM blocks WHERE id = p_block_id AND page_id = v_page_id) THEN
    v_new_id := gen_random_uuid()::text;
  END IF;
  RETURN QUERY
    INSERT INTO blocks (id, page_id, workspace_id, parent_id, position, type, content, props, updated_by, created_at, updated_at)
    VALUES (v_new_id, v_page_id, v_ws, p_parent_id, p_position, p_type, p_content, '{}'::jsonb, NULL, (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'))
    ON CONFLICT (id) DO UPDATE
      SET parent_id = EXCLUDED.parent_id, position = EXCLUDED.position, type = EXCLUDED.type,
          content = EXCLUDED.content, props = '{}'::jsonb, version = blocks.version + 1,
          updated_at = (now() AT TIME ZONE 'UTC'), updated_by = NULL
      WHERE blocks.page_id = v_page_id
    RETURNING *;
END;
$$;

CREATE OR REPLACE FUNCTION public.share_delete_block(p_token text, p_block_id text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_page_id text; v_perm text;
BEGIN
  SELECT page_id, permission INTO v_page_id, v_perm
    FROM page_shares
   WHERE token = p_token
     AND (expires_at IS NULL OR expires_at > (now() AT TIME ZONE 'UTC'));
  IF v_page_id IS NULL THEN RAISE EXCEPTION 'invalid share' USING ERRCODE = 'P0002'; END IF;
  IF v_perm <> 'edit' THEN RAISE EXCEPTION 'read-only share' USING ERRCODE = '42501'; END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(v_page_id, 0));
  PERFORM public.lock_page_for_block_write(v_page_id); -- one global lock order (section 30)

  IF NOT EXISTS (SELECT 1 FROM pages WHERE id = v_page_id AND deleted_at IS NULL) THEN
    RAISE EXCEPTION 'invalid share' USING ERRCODE = 'P0002';
  END IF;
  UPDATE blocks SET deleted_at = (now() AT TIME ZONE 'UTC'), updated_at = (now() AT TIME ZONE 'UTC'), version = version + 1, updated_by = NULL
   WHERE id = p_block_id AND page_id = v_page_id AND deleted_at IS NULL;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.collab_system_upsert_ydoc(text, bytea, bytea, integer, integer) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.collab_system_delete_ydoc(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.collab_materialise_doc(text, text, integer, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.share_upsert_block(text, text, text, text, text, text, jsonb) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.share_delete_block(text, text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.collab_system_upsert_ydoc(text, bytea, bytea, integer, integer) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.collab_system_delete_ydoc(text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.collab_materialise_doc(text, text, integer, text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.share_upsert_block(text, text, text, text, text, text, jsonb) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.share_delete_block(text, text) TO notion_test_user;

-- 22) Stream S3+fix (2026-11-21): page_lock_row_guard and page_lock_insert_guard.
--     Enforces at the DB layer that non-owner/admin callers cannot move, reposition,
--     change space/visibility, archive, or soft-delete a locked page, and cannot
--     insert child pages under a locked parent. Database rows are not child pages:
--     a locked database ("Lock database") still takes new rows (block 29).
--     System/bootstrap/workers without a session identity keep working on unlocked
--     pages; any write touching a locked page without an owner/admin identity fails closed.
CREATE OR REPLACE FUNCTION public.page_lock_row_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_locked  boolean := false;
  v_ws_id   text;
  v_user_id text;
  v_role    text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NOT COALESCE(OLD.locked, false) THEN
      RETURN NEW;
    END IF;
    -- Renumbering a list (block 36) changes what the keys look like, not the order, so a locked page may take part. Only
    -- the owner of this table, as which that function runs, gets this: the app role cannot, whatever it sets.
    IF NEW.parent_id IS NOT DISTINCT FROM OLD.parent_id
       AND (NEW.position IS NOT DISTINCT FROM OLD.position
            OR (current_setting('jotbury.renumbering', true) = '1'
                AND current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID)))
       AND NEW.teamspace_id IS NOT DISTINCT FROM OLD.teamspace_id
       AND NEW.visibility IS NOT DISTINCT FROM OLD.visibility
       AND NEW.is_archived IS NOT DISTINCT FROM OLD.is_archived
       AND NEW.deleted_at IS NOT DISTINCT FROM OLD.deleted_at THEN
      RETURN NEW;
    END IF;
    v_locked := true;
    v_ws_id := OLD.workspace_id;
  ELSIF TG_OP = 'INSERT' THEN
    IF NEW.parent_id IS NOT NULL THEN
      SELECT p.locked, p.workspace_id INTO v_locked, v_ws_id
        FROM public.pages p
       WHERE p.id = NEW.parent_id;
    END IF;
    IF NOT COALESCE(v_locked, false) THEN
      RETURN NEW;
    END IF;
  END IF;

  v_user_id := current_setting('app.user_id', true);
  IF v_user_id IS NULL OR v_user_id = '' THEN
    RAISE EXCEPTION 'page is locked' USING ERRCODE = '42501';
  END IF;

  SELECT m.role::text INTO v_role
    FROM public.workspace_members m
   WHERE m.workspace_id = v_ws_id
     AND m.user_id = v_user_id;

  IF v_role IN ('owner', 'admin') THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'page is locked' USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS page_lock_row_guard ON pages;
CREATE TRIGGER page_lock_row_guard
BEFORE UPDATE OF parent_id, position, teamspace_id, visibility, is_archived, deleted_at ON pages
FOR EACH ROW EXECUTE FUNCTION public.page_lock_row_guard();

DROP TRIGGER IF EXISTS page_lock_insert_guard ON pages;
CREATE TRIGGER page_lock_insert_guard
BEFORE INSERT ON pages
FOR EACH ROW EXECUTE FUNCTION public.page_lock_row_guard();

-- 23) Stream S3+fix (2026-11-21): registration compensation. The auth role has no DELETE on users,
--     so a failed workspace bootstrap is undone through this narrow definer function: it only removes
--     a user that has NO workspace membership and was created in the last 5 minutes (a half-registered
--     account), so it can never delete an established account.
CREATE OR REPLACE FUNCTION public.compensate_failed_registration(p_user_id text) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  DELETE FROM public.users u
   WHERE u.id = p_user_id
     AND u.created_at > (CURRENT_TIMESTAMP - interval '5 minutes')
     AND NOT EXISTS (SELECT 1 FROM public.workspace_members m WHERE m.user_id = u.id);
END;
$$;
REVOKE EXECUTE ON FUNCTION public.compensate_failed_registration(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.compensate_failed_registration(text) TO notion_auth_user;

-- 24) Stream S3+fix (2026-11-21): mention-notification dedupe reads. RLS lets an actor see only their OWN
--     notifications, so the actor's session cannot count notifications it created for OTHER users. These
--     definer functions expose only counts / recipient ids for the caller's own (actor, page) pairs and
--     require the caller to be that actor (app.user_id), so they reveal nothing about other users' data.
CREATE OR REPLACE FUNCTION public.doc_mention_recent_recipients(p_workspace_id text, p_page_id text, p_recipients text[], p_minutes integer)
RETURNS TABLE(user_id text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT DISTINCT n.user_id
    FROM public.notifications n
   WHERE n.workspace_id = p_workspace_id
     AND n.page_id = p_page_id
     AND n.actor_id = current_setting('app.user_id', true)
     AND n.kind = 'doc_mention'
     AND n.user_id = ANY(p_recipients)
     AND n.created_at >= (now() AT TIME ZONE 'UTC') - make_interval(mins => p_minutes);
$$;
CREATE OR REPLACE FUNCTION public.doc_mention_actor_page_count(p_workspace_id text, p_page_id text, p_minutes integer)
RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT count(*)::int
    FROM public.notifications n
   WHERE n.workspace_id = p_workspace_id
     AND n.page_id = p_page_id
     AND n.actor_id = current_setting('app.user_id', true)
     AND n.kind = 'doc_mention'
     AND n.created_at >= (now() AT TIME ZONE 'UTC') - make_interval(mins => p_minutes);
$$;
REVOKE EXECUTE ON FUNCTION public.doc_mention_recent_recipients(text, text, text[], integer) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.doc_mention_actor_page_count(text, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.doc_mention_recent_recipients(text, text, text[], integer) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.doc_mention_actor_page_count(text, text, integer) TO notion_test_user;


-- 20) Stream S6: autonumber counter table (database_counters).
--     Tenant-owned like the rest of the database engine: members read via
--     my_workspace_ids; writers (owner/admin/editor) may allocate/update.
--     Allocation happens only through the atomic upsert in the row-insert
--     transaction, so the app role never needs a standalone INSERT policy
--     beyond the workspace write check.
GRANT SELECT, INSERT, UPDATE
  ON database_counters
  TO notion_test_user;

ALTER TABLE database_counters ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS database_counter_select ON database_counters;
DROP POLICY IF EXISTS database_counter_insert ON database_counters;
DROP POLICY IF EXISTS database_counter_update ON database_counters;

CREATE POLICY database_counter_select ON database_counters FOR SELECT
  USING (workspace_id IN (SELECT public.my_workspace_ids()));
CREATE POLICY database_counter_insert ON database_counters FOR INSERT
  WITH CHECK (public.can_write_content(workspace_id));
CREATE POLICY database_counter_update ON database_counters FOR UPDATE
  USING (public.can_write_content(workspace_id))
  WITH CHECK (public.can_write_content(workspace_id));

-- 25) Stream S6-fix: CSV import idempotency keys (import_idempotency_keys).
--     Tenant-owned: members read within their workspace; writers (owner/admin/editor)
--     may insert/update/delete keys within their workspace.
GRANT SELECT, INSERT, UPDATE, DELETE
  ON import_idempotency_keys
  TO notion_test_user;

ALTER TABLE import_idempotency_keys ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS import_idempotency_select ON import_idempotency_keys;
DROP POLICY IF EXISTS import_idempotency_insert ON import_idempotency_keys;
DROP POLICY IF EXISTS import_idempotency_update ON import_idempotency_keys;
DROP POLICY IF EXISTS import_idempotency_delete ON import_idempotency_keys;

CREATE POLICY import_idempotency_select ON import_idempotency_keys FOR SELECT
  USING (workspace_id IN (SELECT public.my_workspace_ids()));
CREATE POLICY import_idempotency_insert ON import_idempotency_keys FOR INSERT
  WITH CHECK (public.can_write_content(workspace_id));
CREATE POLICY import_idempotency_update ON import_idempotency_keys FOR UPDATE
  USING (public.can_write_content(workspace_id))
  WITH CHECK (public.can_write_content(workspace_id));
CREATE POLICY import_idempotency_delete ON import_idempotency_keys FOR DELETE
  USING (public.can_write_content(workspace_id));

-- 26) Pen-test run-5 (2026-11-27): password change and reset end EVERY API and connection token the account created.
--     The old path revoked through the user's own RLS identity, and api_token_update hides tokens in workspaces the
--     account has left, so those tokens survived the change and worked again if the account was re-added. This
--     definer function revokes by created_by across all workspaces. It is granted only to the auth role (never to the
--     request-handler role), and it refuses unless the calling transaction already holds that account's credential
--     lock (auth/credential-lock.ts: pg_advisory_xact_lock(hashtextextended('jotbury:credentials:' || user id, 0))), so it
--     runs only inside the change/reset transaction for the account whose password is changing. Returns the count.
--     Callers since 2026-12-18 (WH-13 decision): forgot-password reset, the FORCED first-login change, and the operator
--     script of the operator; a voluntary password change keeps the account's tokens.
CREATE OR REPLACE FUNCTION public.revoke_user_api_tokens(p_user_id text) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_key bigint := hashtextextended('jotbury:credentials:' || p_user_id, 0);
  v_count integer;
BEGIN
  IF p_user_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_locks l
     WHERE l.locktype = 'advisory'
       AND l.pid = pg_catalog.pg_backend_pid()
       AND l.granted
       AND l.objsubid = 1
       -- x'ffffffff'::bigint is the low 32-bit mask (written in hex: the staging PII sweep reads a 10-digit decimal as a phone number).
       AND l.classid = ((v_key >> 32) & x'ffffffff'::bigint)::oid
       AND l.objid = (v_key & x'ffffffff'::bigint)::oid
  ) THEN
    RAISE EXCEPTION 'revoke_user_api_tokens: credential lock not held for this account' USING ERRCODE = '42501';
  END IF;
  UPDATE public.api_tokens
     SET revoked_at = now()
   WHERE created_by = p_user_id
     AND revoked_at IS NULL;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  -- Audit run-6 (2026-12-18): the account's inbound hooks are signed with a connection secret, not the token, so they
  -- are disabled here too, in the same transaction under the same lock. get_connection_for_hook also requires the
  -- connection's token to be live, so re-enabling does not revive the old secret: the creator rotates.
  UPDATE public.connections
     SET enabled = false
   WHERE created_by = p_user_id
     AND enabled
     AND revoked_at IS NULL;
  RETURN v_count;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.revoke_user_api_tokens(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.revoke_user_api_tokens(text) FROM notion_test_user;
GRANT EXECUTE ON FUNCTION public.revoke_user_api_tokens(text) TO notion_auth_user;

-- 27) Guests (2026-11-27, the guests design; the API and UI are behind JOTBURY_GUESTS=1, default off).
--     A guest is a NON-member holding a grant on one page. Guests get NO workspace_members row, so every
--     membership check (my_workspace_ids, my_role, can_write_content, page_grant_role, record_audit_log, ...)
--     keeps failing closed for them. Guest access is a separate, page-pinned path (review, the guests design
--     section 10): can_guest_read_page / can_guest_edit_page_content (grant row + guest row + same workspace)
--     are used ONLY by the block / image / comment SELECT policies, the collab functions and the guest
--     SECURITY DEFINER functions below. can_write_page_by_id, can_write_page_in_workspace and page_grant_role
--     are NOT widened. Guest content writes go only through collab_materialise_doc (actor re-validated).
--     Additive and re-runnable: CREATE OR REPLACE / DROP ... IF EXISTS only; no earlier block is edited, and
--     where a function or policy is redefined here, this (later) definition wins.

-- 27.1) Table privileges: the app role reads (policy below); every write goes through the definer functions.
GRANT SELECT ON workspace_guests TO notion_test_user;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON workspace_guests FROM notion_test_user;
REVOKE ALL ON workspace_guests FROM notion_auth_user;
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'notion_worker_user') THEN
    REVOKE ALL ON workspace_guests FROM notion_worker_user;
  END IF;
END
$$;
ALTER TABLE workspace_guests ENABLE ROW LEVEL SECURITY;

-- 27.2) Helpers.
CREATE OR REPLACE FUNCTION public.is_workspace_guest(p_workspace_id text, p_user_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.workspace_guests g
     WHERE g.workspace_id = p_workspace_id
       AND g.user_id = p_user_id
  );
$$;

-- A page that is a database row or hosts a database is never opened to guests (rows, relations and rollups
-- would expose other pages). Section 10, item 6.
CREATE OR REPLACE FUNCTION public.page_is_database_related(p_page_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (SELECT 1 FROM public.pages p WHERE p.id = p_page_id AND p.database_id IS NOT NULL)
      OR EXISTS (SELECT 1 FROM public.databases d WHERE d.page_id = p_page_id);
$$;

-- (Defined before guest_grant_role_for, which calls it: a LANGUAGE sql body is checked at CREATE time.)
-- True when a stored document holds a node a guest must never see in v1: a page link (to pages the guest
-- cannot read), a mention, or an inline database view (its databaseId/viewId are member-only, section 10,
-- items 3 and 6). Unparseable content counts as unsafe (fail closed). Section 10, item 4.
CREATE OR REPLACE FUNCTION public.doc_has_guest_unsafe_nodes(p_content text) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_content IS NULL OR p_content = '' THEN
    RETURN false;
  END IF;
  RETURN jsonb_path_exists(p_content::jsonb, '$.** ? (@.type == "pageLink" || @.type == "mention" || @.type == "databaseView")');
EXCEPTION WHEN others THEN
  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION public.page_doc_guest_clean(p_page_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT NOT EXISTS (
    SELECT 1 FROM public.blocks b
     WHERE b.page_id = p_page_id
       AND b.type = 'doc'
       AND b.deleted_at IS NULL
       AND public.doc_has_guest_unsafe_nodes(b.content)
  );
$$;

-- The guest grant role of p_user_id on p_page_id inside p_workspace_id: the grant row, the guest row and the
-- page must all sit in the SAME workspace; the page is live and not database-related. NULL otherwise.
-- app.guests_enabled is set to 'on' by the API (withIdentity) only while JOTBURY_GUESTS=1, so with the flag off
-- every guest read/edit/comment path is closed in the database too, even if guest rows remain.
-- Internal only (no EXECUTE for runtime roles): it takes an arbitrary user id.
CREATE OR REPLACE FUNCTION public.guest_grant_role_for(p_user_id text, p_page_id text, p_workspace_id text)
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT pp.role
    FROM public.pages p
    JOIN public.page_permissions pp
      ON pp.page_id = p.id
     AND pp.workspace_id = p.workspace_id
     AND pp.user_id = p_user_id
    JOIN public.workspace_guests g
      ON g.workspace_id = p.workspace_id
     AND g.user_id = p_user_id
   WHERE p.id = p_page_id
     AND p.workspace_id = p_workspace_id
     AND p.deleted_at IS NULL
     AND COALESCE(p_user_id, '') <> ''
     AND current_setting('app.guests_enabled', true) = 'on'
     AND NOT public.page_is_database_related(p.id)
     -- Fail closed: a document that gained a page link or mention (for example while the flag was off and the
     -- guards were inert) is not shown to guests at all until a member removes it.
     AND public.page_doc_guest_clean(p.id)
   LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.can_guest_read_page(p_page_id text, p_workspace_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT public.guest_grant_role_for(current_setting('app.user_id', true), p_page_id, p_workspace_id) IS NOT NULL;
$$;

-- Edit = an 'editor' guest grant on that same page, and the page is not locked (lock: owner/admin only).
CREATE OR REPLACE FUNCTION public.can_guest_edit_page_content(p_page_id text, p_workspace_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(
    public.guest_grant_role_for(current_setting('app.user_id', true), p_page_id, p_workspace_id) = 'editor'
    AND NOT (SELECT p.locked FROM public.pages p WHERE p.id = p_page_id),
    false
  );
$$;

CREATE OR REPLACE FUNCTION public.can_guest_comment_page(p_page_id text, p_workspace_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(
    public.guest_grant_role_for(current_setting('app.user_id', true), p_page_id, p_workspace_id)
      IN ('commenter', 'editor'),
    false
  );
$$;

-- A page is guest-reachable when a guest of its workspace holds a grant on it or an unexpired guest invite
-- for it is pending.
CREATE OR REPLACE FUNCTION public.page_has_guest_access(p_page_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM public.page_permissions pp
      JOIN public.workspace_guests g ON g.workspace_id = pp.workspace_id AND g.user_id = pp.user_id
     WHERE pp.page_id = p_page_id
  )
  OR EXISTS (
    SELECT 1 FROM public.invites i
     WHERE i.page_id = p_page_id
       AND i.kind = 'guest'
       AND i.accepted_at IS NULL
       AND i.declined_at IS NULL
       AND i.expires_at > (now() AT TIME ZONE 'UTC')
  );
$$;

-- Serialisation (section 10, item 11; diff review 2026-11-27, finding 4). ONE lock order everywhere:
--   1. guest_cap_lock(workspace)          -- every path that can add or remove a guest row or pending guest invite
--   2. guest_lock(workspace, user|email:)  -- the person ('email:<address>' before an account exists)
--   3. the invite row (SELECT ... FOR UPDATE)
--   4. the page document lock pg_advisory_xact_lock(hashtextextended(page_id, 0)), the same key every document
--      writer takes (blocks/service.ts acquirePageDocLock, collab_materialise_doc); nothing that holds it ever
--      takes 1-3.
-- The guest cap is only ever checked while holding lock 1.
CREATE OR REPLACE FUNCTION public.guest_cap_lock(p_workspace_id text) RETURNS void
LANGUAGE sql VOLATILE
SET search_path = public, pg_temp
AS $$
  SELECT pg_advisory_xact_lock(hashtextextended('guestcap:' || COALESCE(p_workspace_id, ''), 0));
$$;

CREATE OR REPLACE FUNCTION public.guest_page_doc_lock(p_page_id text) RETURNS void
LANGUAGE sql VOLATILE
SET search_path = public, pg_temp
AS $$
  SELECT pg_advisory_xact_lock(hashtextextended(p_page_id, 0));
$$;

CREATE OR REPLACE FUNCTION public.guest_lock(p_workspace_id text, p_user_id text) RETURNS void
LANGUAGE sql VOLATILE
SET search_path = public, pg_temp
AS $$
  SELECT pg_advisory_xact_lock(hashtextextended('guest:' || COALESCE(p_workspace_id, '') || ':' || COALESCE(p_user_id, ''), 0));
$$;

REVOKE EXECUTE ON FUNCTION public.is_workspace_guest(text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.page_is_database_related(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.guest_grant_role_for(text, text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.can_guest_read_page(text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.can_guest_edit_page_content(text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.can_guest_comment_page(text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.doc_has_guest_unsafe_nodes(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.page_doc_guest_clean(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.page_has_guest_access(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.guest_lock(text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.guest_cap_lock(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.guest_page_doc_lock(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.guest_cap_lock(text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.is_workspace_guest(text, text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.page_is_database_related(text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.can_guest_read_page(text, text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.can_guest_edit_page_content(text, text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.can_guest_comment_page(text, text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.doc_has_guest_unsafe_nodes(text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.page_has_guest_access(text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.guest_lock(text, text) TO notion_test_user;

-- 27.3) workspace_guests read policy (section 10, item 13): the guest themself; owners/admins (full roster);
--       a share manager only for guests granted on pages that manager can write.
DROP POLICY IF EXISTS workspace_guest_select ON workspace_guests;
CREATE POLICY workspace_guest_select ON workspace_guests FOR SELECT
  USING (
    user_id = current_setting('app.user_id', true)
    OR public.can_manage_members(workspace_id)
    OR EXISTS (
      SELECT 1 FROM public.page_permissions pp
       WHERE pp.workspace_id = workspace_guests.workspace_id
         AND pp.user_id = workspace_guests.user_id
         AND public.can_write_page_by_id(pp.page_id)
    )
  );

-- 27.4) Page-pinned asset policies (section 10, items 2 and 16). Each keeps its previous expression verbatim
--       and adds ONE guest branch pinned to the row's own page AND workspace. No INSERT/UPDATE/DELETE branch:
--       guests never write blocks, images or comments through RLS.
DROP POLICY IF EXISTS block_select ON blocks;
CREATE POLICY block_select ON blocks FOR SELECT
  USING (
    (workspace_id IN (SELECT public.my_workspace_ids()) AND public.can_read_page_in_workspace(page_id, workspace_id))
    OR public.can_guest_read_page(page_id, workspace_id)
  );

DROP POLICY IF EXISTS image_select ON images;
CREATE POLICY image_select ON images FOR SELECT
  USING (
    (workspace_id IN (SELECT public.my_workspace_ids()) AND public.can_read_page_in_workspace(page_id, workspace_id))
    OR public.can_guest_read_page(page_id, workspace_id)
  );

-- Files (video, audio, PDF and other uploads): the same page-pinned guest read as images (section 10, item 16).
DROP POLICY IF EXISTS file_select ON files;
CREATE POLICY file_select ON files FOR SELECT
  USING (
    (workspace_id IN (SELECT public.my_workspace_ids()) AND public.can_read_page_in_workspace(page_id, workspace_id))
    OR public.can_guest_read_page(page_id, workspace_id)
  );

DROP POLICY IF EXISTS comment_select ON comments;
CREATE POLICY comment_select ON comments FOR SELECT
  USING (
    public.can_read_comment_page(workspace_id, page_id)
    OR public.can_guest_read_page(page_id, workspace_id)
  );

-- 27.5) page_permissions: the grantee may be a member OR a guest of the page's own workspace (a guest only on a
--       page that is not database-related). Cross-tenant and non-member/non-guest grants stay impossible.
DROP POLICY IF EXISTS page_permission_insert ON page_permissions;
DROP POLICY IF EXISTS page_permission_update ON page_permissions;
CREATE POLICY page_permission_insert ON page_permissions FOR INSERT
  WITH CHECK (
    public.can_manage_page_share(page_id)
    AND workspace_id = (SELECT p.workspace_id FROM public.pages p WHERE p.id = page_id)
    AND (
      public.is_workspace_member(workspace_id, user_id)
      OR (public.is_workspace_guest(workspace_id, user_id) AND NOT public.page_is_database_related(page_id))
    )
  );
CREATE POLICY page_permission_update ON page_permissions FOR UPDATE
  USING (public.can_manage_page_share(page_id))
  WITH CHECK (
    public.can_manage_page_share(page_id)
    AND workspace_id = (SELECT p.workspace_id FROM public.pages p WHERE p.id = page_id)
    AND (
      public.is_workspace_member(workspace_id, user_id)
      OR (public.is_workspace_guest(workspace_id, user_id) AND NOT public.page_is_database_related(page_id))
    )
  );

-- 27.6) Backstop triggers (fire on every write path: REST, collab projector, share links, v1, MCP, restore).
-- (a) A guest grant only on a clean, non-database page with a valid role.
CREATE OR REPLACE FUNCTION public.guest_grant_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  -- Inert while the flag is off (review finding 5); guest reads are closed then anyway.
  IF current_setting('app.guests_enabled', true) = 'on'
     AND public.is_workspace_guest(NEW.workspace_id, NEW.user_id)
     AND NOT public.is_workspace_member(NEW.workspace_id, NEW.user_id) THEN
    IF NEW.role NOT IN ('viewer', 'commenter', 'editor') THEN
      RAISE EXCEPTION 'guest_invalid_role' USING ERRCODE = '22023';
    END IF;
    IF NEW.workspace_id IS DISTINCT FROM (SELECT p.workspace_id FROM public.pages p WHERE p.id = NEW.page_id) THEN
      RAISE EXCEPTION 'guest_cross_workspace' USING ERRCODE = '42501';
    END IF;
    IF public.page_is_database_related(NEW.page_id) THEN
      RAISE EXCEPTION 'guest_database_refused' USING ERRCODE = '22023';
    END IF;
    IF NOT public.page_doc_guest_clean(NEW.page_id) THEN
      RAISE EXCEPTION 'guest_clean_doc' USING ERRCODE = '22023';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.guest_grant_guard() FROM PUBLIC;
DROP TRIGGER IF EXISTS trg_guest_grant_guard ON public.page_permissions;
CREATE TRIGGER trg_guest_grant_guard
BEFORE INSERT OR UPDATE ON public.page_permissions
FOR EACH ROW EXECUTE FUNCTION public.guest_grant_guard();

-- (b) Removing a guest's last grant in a workspace removes the guest row in the same transaction, under the
--     (workspace, user) lock.
CREATE OR REPLACE FUNCTION public.guest_last_grant_cleanup() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF public.is_workspace_guest(OLD.workspace_id, OLD.user_id) THEN
    PERFORM public.guest_lock(OLD.workspace_id, OLD.user_id);
    IF NOT EXISTS (
      SELECT 1 FROM public.page_permissions pp
       WHERE pp.workspace_id = OLD.workspace_id
         AND pp.user_id = OLD.user_id
    ) THEN
      DELETE FROM public.workspace_guests
       WHERE workspace_id = OLD.workspace_id
         AND user_id = OLD.user_id;
    END IF;
  END IF;
  RETURN NULL;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.guest_last_grant_cleanup() FROM PUBLIC;
DROP TRIGGER IF EXISTS trg_guest_last_grant_cleanup ON public.page_permissions;
CREATE TRIGGER trg_guest_last_grant_cleanup
AFTER DELETE ON public.page_permissions
FOR EACH ROW EXECUTE FUNCTION public.guest_last_grant_cleanup();

-- (b2) A guest who becomes a member of the workspace (an admin sends a member invite, section 9) stops being a
--      guest there: the guest row goes in the same transaction, under the cap and person locks; their grants stay
--      and are now member grants. Nobody is ever both a member and a guest of one workspace (review 2026-11-28).
CREATE OR REPLACE FUNCTION public.guest_row_drop_on_membership() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  -- Locks first, unconditionally (review 2026-11-28, round 2): an EXISTS checked before the locks could miss a guest
  -- row a concurrent guest_grant_page / guest_accept_invite commits, while that path cannot see this uncommitted
  -- membership, leaving the person both. After the lock wait the DELETE (a new statement, fresh snapshot) sees any
  -- guest row committed meanwhile; if this transaction wins the locks, the guest path's is_workspace_member sees the
  -- committed member after its own wait and refuses with guest_is_member.
  PERFORM public.guest_cap_lock(NEW.workspace_id);
  PERFORM public.guest_lock(NEW.workspace_id, NEW.user_id);
  DELETE FROM public.workspace_guests g WHERE g.workspace_id = NEW.workspace_id AND g.user_id = NEW.user_id;
  RETURN NULL;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.guest_row_drop_on_membership() FROM PUBLIC;
DROP TRIGGER IF EXISTS trg_guest_row_drop_on_membership ON public.workspace_members;
CREATE TRIGGER trg_guest_row_drop_on_membership
AFTER INSERT ON public.workspace_members
FOR EACH ROW EXECUTE FUNCTION public.guest_row_drop_on_membership();
-- Idempotent clean-up of rows left by data written before this trigger existed.
DELETE FROM public.workspace_guests g
 WHERE EXISTS (SELECT 1 FROM public.workspace_members m WHERE m.workspace_id = g.workspace_id AND m.user_id = g.user_id);

-- (c) While a page is guest-reachable, its document may not gain page links or mentions.
CREATE OR REPLACE FUNCTION public.guest_clean_doc_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF current_setting('app.guests_enabled', true) = 'on'
     AND NEW.type = 'doc'
     AND (TG_OP = 'INSERT' OR NEW.content IS DISTINCT FROM OLD.content OR OLD.type IS DISTINCT FROM 'doc')
     AND public.doc_has_guest_unsafe_nodes(NEW.content) THEN
    -- Serialise with a concurrent first grant / invite (review finding 1): take the page document lock, then decide
    -- on a fresh snapshot whether the page is guest-reachable.
    PERFORM public.guest_page_doc_lock(NEW.page_id);
    IF public.page_has_guest_access(NEW.page_id) THEN
      RAISE EXCEPTION 'guest_clean_doc' USING ERRCODE = '22023';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.guest_clean_doc_guard() FROM PUBLIC;
DROP TRIGGER IF EXISTS trg_guest_clean_doc_guard ON public.blocks;
CREATE TRIGGER trg_guest_clean_doc_guard
BEFORE INSERT OR UPDATE ON public.blocks
FOR EACH ROW EXECUTE FUNCTION public.guest_clean_doc_guard();

-- (d) A guest-reachable page cannot become a database host or a database row.
CREATE OR REPLACE FUNCTION public.guest_database_host_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF current_setting('app.guests_enabled', true) = 'on'
     AND NEW.page_id IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW.page_id IS DISTINCT FROM OLD.page_id) THEN
    PERFORM public.guest_page_doc_lock(NEW.page_id);
    IF public.page_has_guest_access(NEW.page_id) THEN
      RAISE EXCEPTION 'guest_database_refused' USING ERRCODE = '22023';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.guest_database_host_guard() FROM PUBLIC;
DROP TRIGGER IF EXISTS trg_guest_database_host_guard ON public.databases;
CREATE TRIGGER trg_guest_database_host_guard
BEFORE INSERT OR UPDATE ON public.databases
FOR EACH ROW EXECUTE FUNCTION public.guest_database_host_guard();

CREATE OR REPLACE FUNCTION public.guest_database_row_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF current_setting('app.guests_enabled', true) = 'on'
     AND NEW.database_id IS NOT NULL
     AND OLD.database_id IS NULL THEN
    PERFORM public.guest_page_doc_lock(NEW.id);
    IF public.page_has_guest_access(NEW.id) THEN
      RAISE EXCEPTION 'guest_database_refused' USING ERRCODE = '22023';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.guest_database_row_guard() FROM PUBLIC;
DROP TRIGGER IF EXISTS trg_guest_database_row_guard ON public.pages;
CREATE TRIGGER trg_guest_database_row_guard
BEFORE UPDATE OF database_id ON public.pages
FOR EACH ROW EXECUTE FUNCTION public.guest_database_row_guard();

-- (e) A guest invite names a live, clean, non-database page of its own workspace and a valid role.
CREATE OR REPLACE FUNCTION public.guest_invite_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.kind = 'guest' AND current_setting('app.guests_enabled', true) = 'on' THEN
    IF NEW.page_role IS NULL OR NEW.page_role NOT IN ('viewer', 'commenter', 'editor') THEN
      RAISE EXCEPTION 'guest_invalid_role' USING ERRCODE = '22023';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM public.pages p
       WHERE p.id = NEW.page_id AND p.workspace_id = NEW.workspace_id AND p.deleted_at IS NULL
    ) THEN
      RAISE EXCEPTION 'guest_cross_workspace' USING ERRCODE = '42501';
    END IF;
    IF public.page_is_database_related(NEW.page_id) THEN
      RAISE EXCEPTION 'guest_database_refused' USING ERRCODE = '22023';
    END IF;
    IF NOT public.page_doc_guest_clean(NEW.page_id) THEN
      RAISE EXCEPTION 'guest_clean_doc' USING ERRCODE = '22023';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.guest_invite_guard() FROM PUBLIC;
DROP TRIGGER IF EXISTS trg_guest_invite_guard ON public.invites;
CREATE TRIGGER trg_guest_invite_guard
BEFORE INSERT ON public.invites
FOR EACH ROW EXECUTE FUNCTION public.guest_invite_guard();

-- 27.7) Per-request authorization (section 10, item 7). guest_gate_profile tells the API whether the caller is a
--       guest anywhere (only then is the gate consulted) and whether they are a member anywhere.
--       guest_gate_target resolves a route's target to its workspace and returns a row ONLY when the caller is a
--       member or a guest of THAT workspace, with which of the two they are. Never an oracle for outsiders.
CREATE OR REPLACE FUNCTION public.guest_gate_profile()
RETURNS TABLE (is_guest boolean, is_member boolean)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT
    EXISTS (SELECT 1 FROM public.workspace_guests g WHERE g.user_id = current_setting('app.user_id', true)),
    EXISTS (SELECT 1 FROM public.workspace_members m WHERE m.user_id = current_setting('app.user_id', true));
$$;

CREATE OR REPLACE FUNCTION public.guest_gate_target(p_kind text, p_id text)
RETURNS TABLE (workspace_id text, page_id text, is_member boolean, is_guest boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_caller text := current_setting('app.user_id', true);
  v_ws     text;
  v_page   text;
  v_member boolean;
  v_guest  boolean;
BEGIN
  IF COALESCE(v_caller, '') = '' OR p_id IS NULL THEN
    RETURN;
  END IF;
  IF p_kind = 'page' THEN
    SELECT p.workspace_id, p.id INTO v_ws, v_page FROM public.pages p WHERE p.id = p_id;
  ELSIF p_kind = 'block' THEN
    SELECT b.workspace_id, b.page_id INTO v_ws, v_page FROM public.blocks b WHERE b.id = p_id;
  ELSIF p_kind = 'comment' THEN
    SELECT c.workspace_id, c.page_id INTO v_ws, v_page FROM public.comments c WHERE c.id = p_id;
  ELSIF p_kind = 'image' THEN
    SELECT i.workspace_id, i.page_id INTO v_ws, v_page FROM public.images i WHERE i.id = p_id;
  ELSIF p_kind = 'file' THEN
    SELECT f.workspace_id, f.page_id INTO v_ws, v_page FROM public.files f WHERE f.id = p_id;
  ELSIF p_kind = 'database' THEN
    SELECT d.workspace_id INTO v_ws FROM public.databases d WHERE d.id = p_id;
  ELSIF p_kind = 'view' THEN
    SELECT v.workspace_id INTO v_ws FROM public.database_views v WHERE v.id = p_id;
  ELSIF p_kind = 'teamspace' THEN
    SELECT t.workspace_id INTO v_ws FROM public.teamspaces t WHERE t.id = p_id;
  ELSIF p_kind = 'workspace' THEN
    SELECT w.id INTO v_ws FROM public.workspaces w WHERE w.id = p_id;
  ELSE
    RETURN;
  END IF;
  IF v_ws IS NULL THEN
    RETURN;
  END IF;
  v_member := EXISTS (SELECT 1 FROM public.workspace_members m WHERE m.workspace_id = v_ws AND m.user_id = v_caller);
  v_guest  := EXISTS (SELECT 1 FROM public.workspace_guests g WHERE g.workspace_id = v_ws AND g.user_id = v_caller);
  IF NOT (v_member OR v_guest) THEN
    RETURN;
  END IF;
  RETURN QUERY SELECT v_ws, v_page, v_member, v_guest;
END;
$$;

-- 27.8) Guest DTO reads (section 10, items 3 and 12). Only allow-listed columns; no workspace, parent,
--       teamspace, database, author or access ids.
CREATE OR REPLACE FUNCTION public.guest_get_page(p_page_id text)
RETURNS TABLE (
  id text, title text, icon text, cover text, full_width boolean, small_text boolean,
  font text, locked boolean, role text
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT p.id, p.title, p.icon, p.cover, p.full_width, p.small_text, p.font, p.locked, r.role
    FROM public.pages p
    CROSS JOIN LATERAL (
      SELECT public.guest_grant_role_for(current_setting('app.user_id', true), p.id, p.workspace_id) AS role
    ) r
   WHERE p.id = p_page_id
     AND r.role IS NOT NULL;
$$;

-- Caller-scoped "Shared with me": only the caller's own guest grants, with the workspace display name as a
-- grouping label. workspaces / workspace_members / users policies are unchanged.
-- workspace_group is a per-call ordinal (never a workspace id): two workspaces with the same name stay two groups.
DROP FUNCTION IF EXISTS public.guest_shared_pages();
CREATE FUNCTION public.guest_shared_pages()
RETURNS TABLE (page_id text, title text, icon text, role text, workspace_name text, workspace_group bigint)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT p.id, p.title, p.icon, pp.role, w.name, dense_rank() OVER (ORDER BY w.name, w.id)
    FROM public.page_permissions pp
    JOIN public.workspace_guests g ON g.workspace_id = pp.workspace_id AND g.user_id = pp.user_id
    JOIN public.pages p ON p.id = pp.page_id AND p.workspace_id = pp.workspace_id
    JOIN public.workspaces w ON w.id = p.workspace_id
   WHERE pp.user_id = current_setting('app.user_id', true)
     AND COALESCE(current_setting('app.user_id', true), '') <> ''
     AND p.deleted_at IS NULL
     AND NOT public.page_is_database_related(p.id)
     -- The same rule every guest read uses (flag, live page, non-database, clean document): never offer a page
     -- the guest cannot open (review 2026-11-28).
     AND public.guest_grant_role_for(pp.user_id, p.id, p.workspace_id) IS NOT NULL
   ORDER BY w.name, w.id, p.title, p.id;
$$;

-- Guest comment list: allow-listed fields, author display name only, plus whether the caller wrote it.
CREATE OR REPLACE FUNCTION public.guest_list_comments(p_page_id text)
RETURNS TABLE (
  id text, block_id text, parent_id text, body text, author_name text, is_mine boolean,
  resolved boolean, created_at timestamp(3), edited_at timestamp(3), deleted boolean
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT c.id, c.block_id, c.parent_id,
         CASE WHEN c.deleted_at IS NULL THEN c.body ELSE '' END,
         COALESCE(u.name, 'Unknown'),
         c.author_id = current_setting('app.user_id', true),
         c.resolved_at IS NOT NULL,
         c.created_at, c.edited_at, c.deleted_at IS NOT NULL
    FROM public.comments c
    JOIN public.pages p ON p.id = c.page_id AND p.workspace_id = c.workspace_id
    LEFT JOIN public.users u ON u.id = c.author_id
   WHERE c.page_id = p_page_id
     AND public.guest_grant_role_for(current_setting('app.user_id', true), p.id, p.workspace_id) IS NOT NULL
   ORDER BY c.created_at ASC, c.id ASC;
$$;

-- Page- and action-scoped audit for guest actions (section 10, item 15): verifies the CURRENT guest grant and an
-- allow-listed action, inserts directly (never through record_audit_log, never enqueues webhooks).
CREATE OR REPLACE FUNCTION public.record_guest_audit(p_page_id text, p_action text, p_meta jsonb)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller text := current_setting('app.user_id', true);
  v_ws     text;
BEGIN
  IF p_action NOT IN ('invite.accept', 'comment.create', 'page.content_update', 'collab.rejected') THEN
    RAISE EXCEPTION 'invalid action' USING ERRCODE = '22023';
  END IF;
  SELECT p.workspace_id INTO v_ws FROM public.pages p WHERE p.id = p_page_id;
  IF v_ws IS NULL OR public.guest_grant_role_for(v_caller, p_page_id, v_ws) IS NULL THEN
    RAISE EXCEPTION 'not a guest of this page' USING ERRCODE = '42501';
  END IF;
  INSERT INTO public.audit_log (
    id, workspace_id, actor_user_id, actor_kind, action, target_type, target_id, meta, created_at
  ) VALUES (
    gen_random_uuid()::text, v_ws, v_caller, 'user', p_action, 'page', p_page_id,
    COALESCE(p_meta, '{}'::jsonb) || jsonb_build_object('guest', true),
    (now() AT TIME ZONE 'UTC')
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.guest_create_comment(
  p_page_id text, p_body text, p_block_id text, p_parent_id text
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller text := current_setting('app.user_id', true);
  v_ws     text;
  v_id     text := gen_random_uuid()::text;
BEGIN
  SELECT p.workspace_id INTO v_ws FROM public.pages p WHERE p.id = p_page_id AND p.deleted_at IS NULL;
  IF v_ws IS NULL OR public.guest_grant_role_for(v_caller, p_page_id, v_ws) IS NULL THEN
    RAISE EXCEPTION 'page not found' USING ERRCODE = 'P0002';
  END IF;
  IF COALESCE(public.guest_grant_role_for(v_caller, p_page_id, v_ws), '') NOT IN ('commenter', 'editor') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF p_body IS NULL OR length(btrim(p_body)) = 0 OR length(p_body) > 4000 THEN
    RAISE EXCEPTION 'invalid comment' USING ERRCODE = '22023';
  END IF;
  IF p_parent_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.comments c
     WHERE c.id = p_parent_id AND c.page_id = p_page_id AND c.parent_id IS NULL AND c.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'invalid comment' USING ERRCODE = '22023';
  END IF;
  IF p_block_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.blocks b WHERE b.id = p_block_id AND b.page_id = p_page_id AND b.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'invalid comment' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.comments (id, workspace_id, page_id, block_id, parent_id, author_id, body, mentions, created_at)
  VALUES (v_id, v_ws, p_page_id, p_block_id, p_parent_id, v_caller, btrim(p_body), '{}', (now() AT TIME ZONE 'UTC'));
  PERFORM public.record_guest_audit(p_page_id, 'comment.create', jsonb_build_object('commentId', v_id));
  RETURN v_id;
END;
$$;

-- What the collab layer needs for a guest: the page's workspace and whether the caller may edit.
CREATE OR REPLACE FUNCTION public.guest_collab_access(p_page_id text)
RETURNS TABLE (workspace_id text, can_write boolean)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT p.workspace_id, public.can_guest_edit_page_content(p.id, p.workspace_id)
    FROM public.pages p
   WHERE p.id = p_page_id
     AND p.deleted_at IS NULL
     AND public.can_guest_read_page(p.id, p.workspace_id);
$$;

-- 27.9) Member-side management (share managers = can_write_content + page write). Every path takes the
--       (workspace, user) lock FIRST (section 10, item 11).
CREATE OR REPLACE FUNCTION public.guest_grant_page(p_page_id text, p_user_id text, p_role text, p_cap integer)
RETURNS TABLE (workspace_id text, created_guest boolean, previous_role text, had_guest_access boolean)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_caller  text := current_setting('app.user_id', true);
  v_ws      text;
  v_created boolean := false;
  v_prev    text;
  v_had     boolean;
BEGIN
  IF current_setting('app.guests_enabled', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'guests disabled' USING ERRCODE = 'P0002';
  END IF;
  SELECT p.workspace_id INTO v_ws FROM public.pages p WHERE p.id = p_page_id AND p.deleted_at IS NULL;
  IF v_ws IS NULL OR NOT public.can_read_page_by_id(p_page_id) THEN
    RAISE EXCEPTION 'page not found' USING ERRCODE = 'P0002';
  END IF;
  IF NOT (public.can_write_content(v_ws) AND public.can_manage_page_share(p_page_id)) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  PERFORM public.guest_cap_lock(v_ws);
  PERFORM public.guest_lock(v_ws, p_user_id);
  -- Held to commit, through the grant and the Y document deletion (review finding 1).
  PERFORM public.guest_page_doc_lock(p_page_id);
  IF p_role IS NULL OR p_role NOT IN ('viewer', 'commenter', 'editor') THEN
    RAISE EXCEPTION 'guest_invalid_role' USING ERRCODE = '22023';
  END IF;
  IF p_user_id IS NULL OR p_user_id = v_caller THEN
    RAISE EXCEPTION 'guest_self' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_user_id AND u.disabled_at IS NULL) THEN
    RAISE EXCEPTION 'guest_no_account' USING ERRCODE = '22023';
  END IF;
  IF public.is_workspace_member(v_ws, p_user_id) THEN
    RAISE EXCEPTION 'guest_is_member' USING ERRCODE = '22023';
  END IF;
  IF public.page_is_database_related(p_page_id) THEN
    RAISE EXCEPTION 'guest_database_refused' USING ERRCODE = '22023';
  END IF;
  IF NOT public.page_doc_guest_clean(p_page_id) THEN
    RAISE EXCEPTION 'guest_clean_doc' USING ERRCODE = '22023';
  END IF;
  v_had := public.page_has_guest_access(p_page_id);
  IF NOT public.is_workspace_guest(v_ws, p_user_id) THEN
    IF (SELECT count(*) FROM public.workspace_guests g WHERE g.workspace_id = v_ws) >= COALESCE(p_cap, 50) THEN
      RAISE EXCEPTION 'guest_cap' USING ERRCODE = '22023';
    END IF;
    INSERT INTO public.workspace_guests (workspace_id, user_id, invited_by, created_at)
    VALUES (v_ws, p_user_id, v_caller, (now() AT TIME ZONE 'UTC'));
    v_created := true;
  END IF;
  -- A direct grant supersedes any pending guest invite for this account's address on this page, so the invite
  -- cannot later undo a downgrade or a removal (review 2026-11-28).
  DELETE FROM public.invites i
   WHERE i.workspace_id = v_ws AND i.kind = 'guest' AND i.accepted_at IS NULL AND i.page_id = p_page_id
     AND lower(i.email) = (SELECT lower(btrim(u.email)) FROM public.users u WHERE u.id = p_user_id);
  SELECT pp.role INTO v_prev FROM public.page_permissions pp WHERE pp.page_id = p_page_id AND pp.user_id = p_user_id;
  INSERT INTO public.page_permissions (id, workspace_id, page_id, user_id, role, created_by, created_at)
  VALUES (gen_random_uuid()::text, v_ws, p_page_id, p_user_id, p_role, v_caller, (now() AT TIME ZONE 'UTC'))
  ON CONFLICT (page_id, user_id) DO UPDATE SET role = EXCLUDED.role;
  RETURN QUERY SELECT v_ws, v_created, v_prev, v_had;
END;
$$;

-- A pending guest invite stays valid only while its inviter still holds share rights on the page: a member of the
-- page's workspace (owner, admin or editor), not disabled, who can write the page. Both acceptance paths re-check it
-- (review 2026-11-28: a member about to be removed or demoted could otherwise keep access through an invite to an
-- address they control). Evaluated as the inviter, the same way the collab projector checks its actor.
CREATE OR REPLACE FUNCTION public.guest_inviter_can_share(p_inviter text, p_page_id text, p_workspace_id text)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_prev text := current_setting('app.user_id', true);
  v_ok   boolean;
BEGIN
  IF COALESCE(p_inviter, '') = '' THEN
    RETURN false;
  END IF;
  PERFORM set_config('app.user_id', p_inviter, true);
  SELECT EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_inviter AND u.disabled_at IS NULL)
     AND public.can_write_content(p_workspace_id)
     AND public.can_manage_page_share(p_page_id)
    INTO v_ok;
  PERFORM set_config('app.user_id', COALESCE(v_prev, ''), true);
  RETURN v_ok;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.guest_inviter_can_share(text, text, text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.guest_create_invite(
  p_page_id text, p_email text, p_role text, p_token text, p_expires_at timestamp(3), p_cap integer
) RETURNS TABLE (invite_id text, workspace_id text, had_guest_access boolean)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_caller text := current_setting('app.user_id', true);
  v_ws     text;
  v_email  text := lower(btrim(COALESCE(p_email, '')));
  v_id     text := gen_random_uuid()::text;
  v_had    boolean;
BEGIN
  IF current_setting('app.guests_enabled', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'guests disabled' USING ERRCODE = 'P0002';
  END IF;
  SELECT p.workspace_id INTO v_ws FROM public.pages p WHERE p.id = p_page_id AND p.deleted_at IS NULL;
  IF v_ws IS NULL OR NOT public.can_read_page_by_id(p_page_id) THEN
    RAISE EXCEPTION 'page not found' USING ERRCODE = 'P0002';
  END IF;
  IF NOT (public.can_write_content(v_ws) AND public.can_manage_page_share(p_page_id)) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  PERFORM public.guest_cap_lock(v_ws);
  PERFORM public.guest_lock(v_ws, 'email:' || v_email);
  PERFORM public.guest_page_doc_lock(p_page_id);
  IF p_role IS NULL OR p_role NOT IN ('viewer', 'commenter', 'editor') THEN
    RAISE EXCEPTION 'guest_invalid_role' USING ERRCODE = '22023';
  END IF;
  IF v_email = '' OR position('@' IN v_email) = 0 THEN
    RAISE EXCEPTION 'guest_invalid_email' USING ERRCODE = '22023';
  END IF;
  -- Any address may be invited, with or without an account, and the answer is the same either way: whether an address
  -- has an account anywhere on the instance is never revealed and nothing is granted before acceptance (pen test
  -- guests-run-1, 2026-11-28). Only a member of THIS workspace is refused, which the caller can already see.
  IF EXISTS (
    SELECT 1 FROM public.workspace_members m JOIN public.users u ON u.id = m.user_id
     WHERE m.workspace_id = v_ws AND lower(u.email) = v_email
  ) THEN
    RAISE EXCEPTION 'guest_is_member' USING ERRCODE = '22023';
  END IF;
  IF public.page_is_database_related(p_page_id) THEN
    RAISE EXCEPTION 'guest_database_refused' USING ERRCODE = '22023';
  END IF;
  IF NOT public.page_doc_guest_clean(p_page_id) THEN
    RAISE EXCEPTION 'guest_clean_doc' USING ERRCODE = '22023';
  END IF;
  -- Guests plus distinct pending guest-invite addresses count against the cap.
  IF (SELECT count(*) FROM public.workspace_guests g WHERE g.workspace_id = v_ws)
     + (SELECT count(DISTINCT lower(i.email)) FROM public.invites i
         WHERE i.workspace_id = v_ws AND i.kind = 'guest' AND i.accepted_at IS NULL AND i.declined_at IS NULL
           AND i.expires_at > (now() AT TIME ZONE 'UTC') AND lower(i.email) <> v_email)
     >= COALESCE(p_cap, 50) THEN
    RAISE EXCEPTION 'guest_cap' USING ERRCODE = '22023';
  END IF;
  v_had := public.page_has_guest_access(p_page_id);
  -- At most one pending guest invite per (workspace, address, page): a re-invite replaces the old one, so no
  -- leftover token can restore a grant after a removal or downgrade (review 2026-11-28).
  DELETE FROM public.invites i
   WHERE i.workspace_id = v_ws AND i.kind = 'guest' AND i.accepted_at IS NULL
     AND lower(i.email) = v_email AND i.page_id = p_page_id;
  INSERT INTO public.invites (id, workspace_id, email, role, kind, token, expires_at, created_by, created_at, page_id, page_role)
  VALUES (v_id, v_ws, v_email, 'viewer', 'guest', p_token, p_expires_at, v_caller, (now() AT TIME ZONE 'UTC'), p_page_id, p_role);
  RETURN QUERY SELECT v_id, v_ws, v_had;
END;
$$;

-- Signed-in acceptance (section 10, item 9): one transaction; lock the invite row; single-use consume; the
-- account email must equal the invite email; re-check the page, role and cap; then guest row + grant.
DROP FUNCTION IF EXISTS public.guest_accept_invite(text, integer);
CREATE OR REPLACE FUNCTION public.guest_accept_invite(p_token text, p_cap integer)
RETURNS TABLE (workspace_id text, page_id text, invited_by text, role text, already_member boolean, previous_role text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_caller text := current_setting('app.user_id', true);
  v_email  text;
  v_inv    public.invites%ROWTYPE;
  v_ws     text;
  v_prev   text;
BEGIN
  IF current_setting('app.guests_enabled', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'guests disabled' USING ERRCODE = 'P0002';
  END IF;
  SELECT lower(btrim(u.email)) INTO v_email FROM public.users u WHERE u.id = v_caller AND u.disabled_at IS NULL;
  IF v_email IS NULL THEN
    RAISE EXCEPTION 'invalid_invite' USING ERRCODE = 'P0002';
  END IF;
  -- Lock order: cap lock, person lock, THEN the invite row (the workspace is read unlocked first).
  SELECT i.workspace_id INTO v_ws FROM public.invites i WHERE i.token = p_token AND i.kind = 'guest';
  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'invalid_invite' USING ERRCODE = 'P0002';
  END IF;
  PERFORM public.guest_cap_lock(v_ws);
  PERFORM public.guest_lock(v_ws, v_caller);
  SELECT * INTO v_inv FROM public.invites i
   WHERE i.token = p_token AND i.kind = 'guest' AND i.workspace_id = v_ws AND i.accepted_at IS NULL
     AND i.declined_at IS NULL AND i.expires_at > (now() AT TIME ZONE 'UTC')
   FOR UPDATE;
  IF v_inv.id IS NULL OR lower(btrim(v_inv.email)) <> v_email THEN
    RAISE EXCEPTION 'invalid_invite' USING ERRCODE = 'P0002';
  END IF;
  UPDATE public.invites SET accepted_at = (now() AT TIME ZONE 'UTC') WHERE id = v_inv.id AND accepted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'invalid_invite' USING ERRCODE = 'P0002';
  END IF;
  -- Gap 9: the invite's in-app notification is resolved with it (a failed re-check below rolls this back too).
  DELETE FROM public.notifications n WHERE n.invite_id = v_inv.id;
  IF v_inv.page_role IS NULL OR v_inv.page_role NOT IN ('viewer', 'commenter', 'editor')
     OR NOT EXISTS (
       SELECT 1 FROM public.pages p
        WHERE p.id = v_inv.page_id AND p.workspace_id = v_inv.workspace_id
          AND p.deleted_at IS NULL AND NOT p.is_archived
     )
     OR public.page_is_database_related(v_inv.page_id)
     OR NOT public.page_doc_guest_clean(v_inv.page_id)
     OR NOT public.guest_inviter_can_share(v_inv.created_by, v_inv.page_id, v_inv.workspace_id) THEN
    RAISE EXCEPTION 'invalid_invite' USING ERRCODE = 'P0002';
  END IF;
  IF public.is_workspace_member(v_inv.workspace_id, v_caller) THEN
    RETURN QUERY SELECT v_inv.workspace_id, v_inv.page_id, v_inv.created_by, v_inv.page_role, true, NULL::text;
    RETURN;
  END IF;
  IF NOT public.is_workspace_guest(v_inv.workspace_id, v_caller) THEN
    IF (SELECT count(*) FROM public.workspace_guests g WHERE g.workspace_id = v_inv.workspace_id) >= COALESCE(p_cap, 50) THEN
      RAISE EXCEPTION 'invalid_invite' USING ERRCODE = 'P0002';
    END IF;
    INSERT INTO public.workspace_guests (workspace_id, user_id, invited_by, created_at)
    VALUES (v_inv.workspace_id, v_caller, v_inv.created_by, (now() AT TIME ZONE 'UTC'));
  END IF;
  SELECT pp.role INTO v_prev FROM public.page_permissions pp WHERE pp.page_id = v_inv.page_id AND pp.user_id = v_caller;
  INSERT INTO public.page_permissions (id, workspace_id, page_id, user_id, role, created_by, created_at)
  VALUES (gen_random_uuid()::text, v_inv.workspace_id, v_inv.page_id, v_caller, v_inv.page_role, v_inv.created_by,
          (now() AT TIME ZONE 'UTC'))
  ON CONFLICT (page_id, user_id) DO UPDATE SET role = EXCLUDED.role;
  -- previous_role lets the API hard-close the guest's sockets after commit when this was a downgrade (finding 3).
  RETURN QUERY SELECT v_inv.workspace_id, v_inv.page_id, v_inv.created_by, v_inv.page_role, false, v_prev;
END;
$$;

-- Owner/admin removes a guest from the workspace: every grant, the guest row and their pending guest invites.
-- Returns the page ids that lost a grant (the API hard-closes those collab sockets after commit).
CREATE OR REPLACE FUNCTION public.guest_remove_from_workspace(p_workspace_id text, p_user_id text)
RETURNS SETOF text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_email text;
BEGIN
  IF current_setting('app.guests_enabled', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'guests disabled' USING ERRCODE = 'P0002';
  END IF;
  IF NOT public.can_manage_members(p_workspace_id) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  PERFORM public.guest_cap_lock(p_workspace_id);
  PERFORM public.guest_lock(p_workspace_id, p_user_id);
  IF NOT public.is_workspace_guest(p_workspace_id, p_user_id) THEN
    RETURN;
  END IF;
  -- A member's grants are member grants: drop only a stale guest row, never their grants (review 2026-11-28).
  IF public.is_workspace_member(p_workspace_id, p_user_id) THEN
    DELETE FROM public.workspace_guests g WHERE g.workspace_id = p_workspace_id AND g.user_id = p_user_id;
    RETURN;
  END IF;
  SELECT lower(u.email) INTO v_email FROM public.users u WHERE u.id = p_user_id;
  DELETE FROM public.invites i
   WHERE i.workspace_id = p_workspace_id AND i.kind = 'guest' AND i.accepted_at IS NULL AND lower(i.email) = v_email;
  RETURN QUERY
    WITH gone AS (
      DELETE FROM public.page_permissions pp
       WHERE pp.workspace_id = p_workspace_id AND pp.user_id = p_user_id
      RETURNING pp.page_id
    )
    SELECT g.page_id FROM gone g;
  DELETE FROM public.workspace_guests g WHERE g.workspace_id = p_workspace_id AND g.user_id = p_user_id;
END;
$$;

-- Roster (section 10, item 13): owner/admin see every guest; other share managers only guests granted on
-- pages they can write (and only those pages).
CREATE OR REPLACE FUNCTION public.list_workspace_guests(p_workspace_id text)
RETURNS TABLE (user_id text, name text, email text, page_id text, page_title text, role text)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_admin boolean := public.can_manage_members(p_workspace_id);
BEGIN
  IF NOT (v_admin OR public.can_write_content(p_workspace_id)) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT u.id, u.name, u.email, p.id, p.title, pp.role
      FROM public.workspace_guests g
      JOIN public.users u ON u.id = g.user_id
      JOIN public.page_permissions pp ON pp.workspace_id = g.workspace_id AND pp.user_id = g.user_id
      JOIN public.pages p ON p.id = pp.page_id
     WHERE g.workspace_id = p_workspace_id
       AND (v_admin OR public.can_manage_page_share(p.id))
     ORDER BY u.name, u.id, p.title, p.id;
END;
$$;

-- Guests granted on one page, for that page's share managers (the share popover's grant list).
CREATE OR REPLACE FUNCTION public.guest_grantees_for_page(p_page_id text)
RETURNS TABLE (user_id text, name text, email text, role text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT u.id, u.name, u.email, pp.role
    FROM public.pages p
    JOIN public.page_permissions pp ON pp.page_id = p.id AND pp.workspace_id = p.workspace_id
    JOIN public.workspace_guests g ON g.workspace_id = pp.workspace_id AND g.user_id = pp.user_id
    JOIN public.users u ON u.id = pp.user_id
   WHERE p.id = p_page_id
     AND public.can_write_content(p.workspace_id)
     AND public.can_manage_page_share(p.id)
   ORDER BY u.name, u.id;
$$;

-- Pending guest invites on one page, for that page's share managers (review 2026-11-28, round 2): the share
-- popover can list them and withdraw one. Never the token. The API masks the address before it leaves the server.
CREATE OR REPLACE FUNCTION public.guest_pending_invites_for_page(p_page_id text)
RETURNS TABLE (invite_id text, email text, role text, expires_at timestamp(3))
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT i.id, i.email, i.page_role, i.expires_at
    FROM public.pages p
    JOIN public.invites i ON i.page_id = p.id AND i.workspace_id = p.workspace_id
   WHERE p.id = p_page_id
     AND i.kind = 'guest'
     AND i.accepted_at IS NULL
     AND i.declined_at IS NULL
     AND i.expires_at > (now() AT TIME ZONE 'UTC')
     AND public.can_write_content(p.workspace_id)
     AND public.can_manage_page_share(p.id)
   ORDER BY i.created_at, i.id;
$$;

-- Withdraw one pending guest invite on a page (share managers of that page, the same gate as guest_grant_page).
-- Lock order as everywhere: cap lock, then the person ('email:<address>'), so it serialises with acceptance and
-- with a re-invite of the same address. Only kind 'guest', only this page, only not yet accepted.
CREATE OR REPLACE FUNCTION public.guest_revoke_invite(p_page_id text, p_invite_id text)
RETURNS TABLE (workspace_id text, email text, role text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_ws    text;
  v_email text;
  v_role  text;
BEGIN
  IF current_setting('app.guests_enabled', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'guests disabled' USING ERRCODE = 'P0002';
  END IF;
  SELECT p.workspace_id INTO v_ws FROM public.pages p WHERE p.id = p_page_id AND p.deleted_at IS NULL;
  IF v_ws IS NULL OR NOT public.can_read_page_by_id(p_page_id) THEN
    RAISE EXCEPTION 'page not found' USING ERRCODE = 'P0002';
  END IF;
  IF NOT (public.can_write_content(v_ws) AND public.can_manage_page_share(p_page_id)) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  SELECT lower(btrim(i.email)) INTO v_email FROM public.invites i
   WHERE i.id = p_invite_id AND i.kind = 'guest' AND i.page_id = p_page_id AND i.workspace_id = v_ws
     AND i.accepted_at IS NULL;
  IF v_email IS NULL THEN
    RAISE EXCEPTION 'invalid_invite' USING ERRCODE = 'P0002';
  END IF;
  PERFORM public.guest_cap_lock(v_ws);
  PERFORM public.guest_lock(v_ws, 'email:' || v_email);
  DELETE FROM public.invites i
   WHERE i.id = p_invite_id AND i.kind = 'guest' AND i.page_id = p_page_id AND i.workspace_id = v_ws
     AND i.accepted_at IS NULL
  RETURNING i.page_role INTO v_role;
  IF v_role IS NULL THEN
    -- Accepted (or withdrawn) while this call waited for the locks.
    RAISE EXCEPTION 'invalid_invite' USING ERRCODE = 'P0002';
  END IF;
  RETURN QUERY SELECT v_ws, v_email, v_role;
END;
$$;

-- Mail recipient for a guest notice (section 10, item 15): only a user who CURRENTLY holds a guest grant on that
-- page, and only for a caller who manages sharing on it.
CREATE OR REPLACE FUNCTION public.guest_mail_recipient(p_page_id text, p_user_id text)
RETURNS TABLE (email text, name text, page_title text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT u.email, u.name, p.title
    FROM public.pages p
    JOIN public.users u ON u.id = p_user_id AND u.disabled_at IS NULL
   WHERE p.id = p_page_id
     AND public.can_write_content(p.workspace_id)
     AND public.can_write_page_by_id(p.id)
     AND public.guest_grant_role_for(p_user_id, p.id, p.workspace_id) IS NOT NULL
     -- The guest's own 'A page was shared with you' opt-out. notification_allowed cannot be reused: it honours a
     -- preference only when actor and recipient share a membership, which a guest never does.
     AND NOT EXISTS (
       SELECT 1 FROM public.notification_preferences np
        WHERE np.user_id = p_user_id AND np.kind = 'share_notice' AND np.enabled = false
     );
$$;

-- One page-scoped mention-candidate function (section 10, item 14): the caller must read the page; returns
-- only users who can currently read it. A guest caller gets display names only (no ids).
CREATE OR REPLACE FUNCTION public.page_mention_candidates(p_page_id text)
RETURNS TABLE (user_id text, name text)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_ws       text;
  v_is_guest boolean;
BEGIN
  -- A page the caller cannot read is refused exactly like a page that does not exist (review pass 1: an empty
  -- list for a guessed page id told a guest the page exists).
  SELECT p.workspace_id INTO v_ws FROM public.pages p WHERE p.id = p_page_id AND p.deleted_at IS NULL;
  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'page not found' USING ERRCODE = 'P0002';
  END IF;
  IF public.can_read_page_in_workspace(p_page_id, v_ws) THEN
    v_is_guest := false;
  ELSIF public.can_guest_read_page(p_page_id, v_ws) THEN
    v_is_guest := true;
  ELSE
    RAISE EXCEPTION 'page not found' USING ERRCODE = 'P0002';
  END IF;
  RETURN QUERY
    SELECT CASE WHEN v_is_guest THEN NULL ELSE c.id END, c.name
      FROM (
        -- Members who can read the page (the same rule as can_user_read_page_in_workspace, without its
        -- caller-is-a-member gate, which a guest caller would never pass).
        SELECT u.id, u.name
          FROM public.workspace_members wm
          JOIN public.users u ON u.id = wm.user_id AND u.disabled_at IS NULL
          JOIN public.pages p ON p.id = p_page_id AND p.workspace_id = wm.workspace_id
         WHERE wm.workspace_id = v_ws
           AND (
             CASE p.visibility
               WHEN 'private' THEN p.created_by IS NOT NULL AND p.created_by = u.id
               WHEN 'teamspace' THEN p.teamspace_id IS NOT NULL AND EXISTS (
                 SELECT 1 FROM public.teamspace_members tm WHERE tm.teamspace_id = p.teamspace_id AND tm.user_id = u.id
               )
               WHEN 'workspace' THEN true
               ELSE false
             END
             OR EXISTS (
               SELECT 1 FROM public.page_permissions pp
                WHERE pp.page_id = p_page_id AND pp.user_id = u.id AND pp.workspace_id = v_ws
             )
           )
        UNION
        SELECT u.id, u.name
          FROM public.workspace_guests g
          JOIN public.users u ON u.id = g.user_id AND u.disabled_at IS NULL
         WHERE g.workspace_id = v_ws
           AND public.guest_grant_role_for(u.id, p_page_id, v_ws) IS NOT NULL
      ) c
     ORDER BY c.name, c.id;
END;
$$;

-- Strict request write for an 'editor' guest (review finding 2): authorised and projected in ONE transaction, under
-- the page document lock, with the projector's actor being the caller and required to be valid. No recent-editor
-- fallback (that stays for trusted collab recovery only): if the grant is gone, the write is refused.
CREATE OR REPLACE FUNCTION public.guest_write_doc(p_page_id text, p_doc text, p_expected_version integer)
RETURNS TABLE (block_id text, version integer, conflict boolean)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_caller text := current_setting('app.user_id', true);
  v_ws     text;
  v_res    record;
BEGIN
  SELECT p.workspace_id INTO v_ws FROM public.pages p WHERE p.id = p_page_id AND p.deleted_at IS NULL;
  IF v_ws IS NULL OR COALESCE(v_caller, '') = '' THEN
    RAISE EXCEPTION 'page not found' USING ERRCODE = 'P0002';
  END IF;
  PERFORM public.guest_page_doc_lock(p_page_id);
  IF NOT public.can_guest_edit_page_content(p_page_id, v_ws) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_res FROM public.collab_materialise_doc(p_page_id, p_doc, p_expected_version, v_caller);
  IF NOT v_res.actor_valid THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT v_res.block_id, v_res.version, v_res.conflict;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.guest_write_doc(text, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.guest_write_doc(text, text, integer) TO notion_test_user;

REVOKE EXECUTE ON FUNCTION public.guest_gate_profile() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.guest_gate_target(text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.guest_get_page(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.guest_shared_pages() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.guest_list_comments(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.record_guest_audit(text, text, jsonb) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.guest_create_comment(text, text, text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.guest_collab_access(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.guest_grant_page(text, text, text, integer) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.guest_create_invite(text, text, text, text, timestamp, integer) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.guest_accept_invite(text, integer) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.guest_remove_from_workspace(text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.list_workspace_guests(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.guest_grantees_for_page(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.guest_pending_invites_for_page(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.guest_revoke_invite(text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.guest_mail_recipient(text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.page_mention_candidates(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.guest_gate_profile() TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.guest_gate_target(text, text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.guest_get_page(text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.guest_shared_pages() TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.guest_list_comments(text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.record_guest_audit(text, text, jsonb) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.guest_create_comment(text, text, text, text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.guest_collab_access(text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.guest_grant_page(text, text, text, integer) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.guest_create_invite(text, text, text, text, timestamp, integer) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.guest_accept_invite(text, integer) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.guest_remove_from_workspace(text, text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.list_workspace_guests(text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.guest_grantees_for_page(text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.guest_pending_invites_for_page(text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.guest_revoke_invite(text, text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.guest_mail_recipient(text, text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.page_mention_candidates(text) TO notion_test_user;

-- 27.10) Redefinitions (this later CREATE OR REPLACE wins; signatures, owners and grants unchanged).
-- (a) New-account acceptance handles kind = 'guest': guest row + grant, never a membership (section 10, item 9).
--     The new account's email comes from the invite. The cap comes from app.guest_cap (set by the API).
CREATE OR REPLACE FUNCTION public.claim_invite_and_create_user(
  p_token text,
  p_name text,
  p_password_hash text
)
RETURNS TABLE(
  user_id text,
  email text,
  name text,
  workspace_id text,
  role text,
  invite_id text,
  kind text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_invite_id text;
  v_ws        text;
  v_email     text;
  v_role      "Role";
  v_kind      text;
  v_user_id   text;
  v_out_ws    text;
  v_out_role  text;
  v_page_id   text;
  v_page_role text;
  v_inviter   text;
BEGIN
  -- Guests (block 27, lock order): for a guest invite take the cap lock and the email lock before the row lock.
  SELECT i.workspace_id, i.kind, i.email INTO v_ws, v_kind, v_email FROM invites i WHERE i.token = p_token;
  IF v_kind = 'guest' THEN
    PERFORM public.guest_cap_lock(v_ws);
    PERFORM public.guest_lock(v_ws, 'email:' || lower(btrim(v_email)));
  END IF;
  SELECT i.id, i.workspace_id, i.email, i.role, i.kind, i.page_id, i.page_role, i.created_by
    INTO v_invite_id, v_ws, v_email, v_role, v_kind, v_page_id, v_page_role, v_inviter
    FROM invites i
   WHERE i.token = p_token
     AND i.accepted_at IS NULL
     AND i.declined_at IS NULL
     AND i.expires_at > (now() AT TIME ZONE 'UTC')
   FOR UPDATE;

  IF v_invite_id IS NULL THEN
    RAISE EXCEPTION 'invalid_invite' USING ERRCODE = 'P0002';
  END IF;

  -- Guests (block 27): re-check the page, role and cap before anything is created (section 10, item 9).
  IF v_kind = 'guest' THEN
    IF current_setting('app.guests_enabled', true) IS DISTINCT FROM 'on'
       OR v_page_role IS NULL OR v_page_role NOT IN ('viewer', 'commenter', 'editor')
       OR NOT EXISTS (
         SELECT 1 FROM pages p
          WHERE p.id = v_page_id AND p.workspace_id = v_ws AND p.deleted_at IS NULL AND NOT p.is_archived
       )
       OR public.page_is_database_related(v_page_id)
       OR NOT public.page_doc_guest_clean(v_page_id)
       OR NOT public.guest_inviter_can_share(v_inviter, v_page_id, v_ws)
       OR (SELECT count(*) FROM workspace_guests g WHERE g.workspace_id = v_ws)
          >= COALESCE(NULLIF(current_setting('app.guest_cap', true), '')::integer, 50) THEN
      RAISE EXCEPTION 'invalid_invite' USING ERRCODE = 'P0002';
    END IF;
  END IF;

  IF EXISTS (SELECT 1 FROM users u WHERE lower(u.email) = lower(v_email)) THEN
    -- An account invite must never reveal that the address already has an account.
    IF v_kind = 'account' THEN
      RAISE EXCEPTION 'invalid_invite' USING ERRCODE = 'P0002';
    END IF;
    RAISE EXCEPTION 'account_exists' USING ERRCODE = '23505';
  END IF;

  UPDATE invites
     SET accepted_at = (now() AT TIME ZONE 'UTC')
   WHERE id = v_invite_id AND accepted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'invalid_invite' USING ERRCODE = 'P0002';
  END IF;

  v_user_id := gen_random_uuid()::text;
  INSERT INTO users (id, email, password_hash, name, must_change_password, created_at)
  VALUES (v_user_id, lower(trim(v_email)), p_password_hash, p_name, false, (now() AT TIME ZONE 'UTC'));

  IF v_kind = 'account' THEN
    v_out_ws := public.bootstrap_user_workspace(v_user_id, p_name);
    v_out_role := 'owner';
  ELSIF v_kind = 'guest' THEN
    -- A guest gets NO membership: the guest row and the one page grant only.
    PERFORM public.guest_lock(v_ws, v_user_id);
    INSERT INTO workspace_guests (workspace_id, user_id, invited_by, created_at)
    VALUES (v_ws, v_user_id, v_inviter, (now() AT TIME ZONE 'UTC'));
    INSERT INTO page_permissions (id, workspace_id, page_id, user_id, role, created_by, created_at)
    VALUES (gen_random_uuid()::text, v_ws, v_page_id, v_user_id, v_page_role, v_inviter, (now() AT TIME ZONE 'UTC'));
    v_out_ws := v_ws;
    v_out_role := v_page_role;
  ELSE
    INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
    VALUES (v_ws, v_user_id, v_role, (now() AT TIME ZONE 'UTC'))
    ON CONFLICT (workspace_id, user_id) DO NOTHING;
    v_out_ws := v_ws;
    v_out_role := v_role::text;
  END IF;

  RETURN QUERY SELECT v_user_id, lower(trim(v_email)), p_name, v_out_ws, v_out_role, v_invite_id, v_kind;
END;
$$;

-- (a2) A removed member's grants go (block 15.1), and so do the pending invites they created in that workspace:
--      an invite must not outlive its inviter's membership (review 2026-11-28). Acceptance re-checks the inviter too.
--      Audit run-6 (2026-12-18): workspace invites as well as guest invites, so a member who is removed or leaves
--      cannot rejoin through an invite they planted for an address they control.
CREATE OR REPLACE FUNCTION public.delete_page_grants_on_member_remove() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  DELETE FROM public.page_permissions
   WHERE workspace_id = OLD.workspace_id
     AND user_id = OLD.user_id;
  DELETE FROM public.invites
   WHERE workspace_id = OLD.workspace_id
     AND accepted_at IS NULL
     AND created_by = OLD.user_id;
  RETURN NULL;
END;
$$;

-- (b) Collab state read: a guest with a grant on the page may load its Y document.
CREATE OR REPLACE FUNCTION public.collab_get_ydoc(p_page_id text)
RETURNS TABLE (
  state             bytea,
  state_vector      bytea,
  doc_block_version integer,
  byte_size         integer,
  updated_at        timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller text := current_setting('app.user_id', true);
  v_ws     text;
BEGIN
  IF v_caller IS NULL OR v_caller = '' THEN
    RAISE EXCEPTION 'missing identity' USING ERRCODE = '42501';
  END IF;

  SELECT p.workspace_id INTO v_ws
    FROM public.pages p
   WHERE p.id = p_page_id
     AND p.deleted_at IS NULL;

  IF v_ws IS NULL OR NOT (public.can_read_page_in_workspace(p_page_id, v_ws) OR public.can_guest_read_page(p_page_id, v_ws)) THEN
    RETURN;
  END IF;

  RETURN QUERY
    SELECT y.state, y.state_vector, y.doc_block_version, y.byte_size, y.updated_at
      FROM public.page_ydocs y
     WHERE y.page_id = p_page_id;
END;
$$;

-- (c) Collab projector: an 'editor' guest of THIS page is a valid actor (REST guest edits use it too).
CREATE OR REPLACE FUNCTION public.collab_materialise_doc(
  p_page_id          text,
  p_doc              text,
  p_expected_version integer,
  p_actor_id         text
)
RETURNS TABLE (
  block_id    text,
  version     integer,
  conflict    boolean,
  actor_valid boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_ws                text;
  v_title             text;
  v_icon              text;
  v_actor             text := NULL;
  v_actor_valid       boolean := false;
  v_has_recent_editor boolean := false;
  v_candidate_uid     text;
  v_prev_user         text;
  v_block_id          text;
  v_old_content       text;
  v_old_version       integer;
  v_new_version       integer;
  v_content_json      jsonb;
  v_content_hash      text;
  v_latest_pv_id      text;
  v_latest_reason     text;
  v_latest_hash       text;
  v_latest_at         timestamptz;
  v_old_json          jsonb;
  v_latest_is_current boolean;
  v_recent_audit      text;
BEGIN
  IF p_page_id IS NULL OR p_doc IS NULL OR p_expected_version IS NULL THEN
    RAISE EXCEPTION 'null argument not allowed' USING ERRCODE = '22004';
  END IF;
  IF octet_length(p_doc) > 8388608 THEN
    RAISE EXCEPTION 'doc exceeds 8 MB limit' USING ERRCODE = '22023';
  END IF;

  BEGIN
    v_content_json := p_doc::jsonb;
  EXCEPTION WHEN others THEN
    RAISE EXCEPTION 'invalid doc JSON' USING ERRCODE = '22P02';
  END;
  IF v_content_json IS NULL
     OR jsonb_typeof(v_content_json) <> 'object'
     OR COALESCE(v_content_json->>'type', '') <> 'doc' THEN
    RAISE EXCEPTION 'doc root must have type=doc' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_page_id, 0));
  PERFORM public.lock_page_for_block_write(p_page_id); -- one global lock order (section 30)

  SELECT p.workspace_id, p.title, p.icon
    INTO v_ws, v_title, v_icon
    FROM public.pages p
   WHERE p.id = p_page_id
     AND p.deleted_at IS NULL;

  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'page not found' USING ERRCODE = 'P0002';
  END IF;

  SELECT b.id, b.content, b.version
    INTO v_block_id, v_old_content, v_old_version
    FROM public.blocks b
   WHERE b.page_id = p_page_id
     AND b.type = 'doc'
     AND b.deleted_at IS NULL
   ORDER BY b.position ASC
   LIMIT 1
   FOR UPDATE;

  IF p_actor_id IS NOT NULL THEN
    IF p_actor_id <> '' THEN
      v_prev_user := current_setting('app.user_id', true);
      PERFORM set_config('app.user_id', p_actor_id, true);
      SELECT EXISTS (
        SELECT 1
          FROM public.users u
          JOIN public.workspace_members wm ON wm.user_id = u.id AND wm.workspace_id = v_ws
         WHERE u.id = p_actor_id
           AND u.disabled_at IS NULL
           AND wm.role IN ('owner', 'admin', 'editor')
           AND public.can_write_page_by_id(p_page_id)
      ) OR EXISTS (
        -- Guests (block 27): an 'editor' guest grant on THIS page (and the page not locked).
        SELECT 1 FROM public.users u
         WHERE u.id = p_actor_id
           AND u.disabled_at IS NULL
           AND public.can_guest_edit_page_content(p_page_id, v_ws)
      ) INTO v_actor_valid;
      PERFORM set_config('app.user_id', COALESCE(v_prev_user, ''), true);
      IF v_actor_valid THEN
        v_actor := p_actor_id;
      END IF;
    END IF;

    IF NOT v_actor_valid THEN
      v_prev_user := current_setting('app.user_id', true);
      FOR v_candidate_uid IN
        SELECT DISTINCT uid FROM (
          SELECT b.updated_by AS uid
            FROM public.blocks b
           WHERE b.page_id = p_page_id
             AND b.type = 'doc'
             AND b.deleted_at IS NULL
             AND b.updated_by IS NOT NULL
          UNION ALL
          SELECT pv.author_user_id AS uid
            FROM public.page_versions pv
           WHERE pv.page_id = p_page_id
             AND pv.author_kind = 'user'
             AND pv.author_user_id IS NOT NULL
             AND pv.created_at >= (now() AT TIME ZONE 'UTC') - interval '24 hours'
        ) sub
      LOOP
        PERFORM set_config('app.user_id', v_candidate_uid, true);
        IF EXISTS (
          SELECT 1
            FROM public.users u
            JOIN public.workspace_members wm ON wm.user_id = u.id AND wm.workspace_id = v_ws
           WHERE u.id = v_candidate_uid
             AND u.disabled_at IS NULL
             AND wm.role IN ('owner', 'admin', 'editor')
             AND public.can_write_page_by_id(p_page_id)
        ) OR EXISTS (
          SELECT 1 FROM public.users u
           WHERE u.id = v_candidate_uid
             AND u.disabled_at IS NULL
             AND public.can_guest_edit_page_content(p_page_id, v_ws)
        ) THEN
          v_has_recent_editor := true;
          EXIT;
        END IF;
      END LOOP;
      PERFORM set_config('app.user_id', COALESCE(v_prev_user, ''), true);

      IF NOT v_has_recent_editor THEN
        RETURN QUERY SELECT v_block_id, COALESCE(v_old_version, 0), true, false;
        RETURN;
      END IF;
    END IF;
  END IF;

  IF v_block_id IS NOT NULL THEN
    IF v_old_version IS DISTINCT FROM p_expected_version THEN
      RETURN QUERY SELECT v_block_id, v_old_version, true, v_actor_valid;
      RETURN;
    END IF;

    v_new_version := v_old_version + 1;
    UPDATE public.blocks
       SET content    = p_doc,
           updated_by = v_actor,
           updated_at = (now() AT TIME ZONE 'UTC'),
           version    = v_new_version
     WHERE id = v_block_id;
  ELSE
    IF p_expected_version IS DISTINCT FROM 0 THEN
      RETURN QUERY SELECT NULL::text, 0, true, v_actor_valid;
      RETURN;
    END IF;

    v_block_id := gen_random_uuid()::text;
    v_new_version := 1;
    INSERT INTO public.blocks (
      id, page_id, workspace_id, parent_id, position, type, content, props,
      created_by, updated_by, created_at, updated_at, version
    ) VALUES (
      v_block_id, p_page_id, v_ws, NULL, 'V', 'doc', p_doc, '{}'::jsonb,
      v_actor, v_actor, (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'), 1
    );
  END IF;

  v_content_hash := encode(
    sha256(convert_to(
      json_build_object(
        'title', COALESCE(v_title, ''),
        'icon', v_icon,
        'content', v_content_json
      )::text,
      'UTF8'
    )),
    'hex'
  );

  -- An entry is merged into only while it holds exactly the document this save replaces. After a write that left no
  -- entry (a public share link, a deleted document) the latest one is the only copy of what was there before.
  BEGIN
    v_old_json := v_old_content::jsonb;
  EXCEPTION WHEN others THEN
    v_old_json := NULL;
  END;

  SELECT pv.id, pv.reason, pv.content_hash, COALESCE(pv.merged_at, pv.created_at),
         pv.content IS NOT DISTINCT FROM v_old_json
    INTO v_latest_pv_id, v_latest_reason, v_latest_hash, v_latest_at, v_latest_is_current
    FROM public.page_versions pv
   WHERE pv.page_id = p_page_id
   ORDER BY pv.created_at DESC, pv.id DESC
   LIMIT 1;

  IF v_latest_pv_id IS NOT NULL AND v_latest_hash = v_content_hash THEN
    NULL; -- identical snapshot: no-op
  ELSIF v_latest_pv_id IS NOT NULL
    AND v_latest_reason = 'edit'
    AND v_latest_is_current
    AND COALESCE(current_setting('app.history_own_entry', true), '') <> '1'
    AND v_latest_at >= (now() AT TIME ZONE 'UTC') - interval '5 minutes' THEN
    UPDATE public.page_versions
       SET content      = v_content_json,
           content_hash = v_content_hash,
           title        = v_title,
           icon         = v_icon,
           merged_at    = (now() AT TIME ZONE 'UTC')
     WHERE id = v_latest_pv_id;
  ELSE
    INSERT INTO public.page_versions (
      id, workspace_id, page_id, author_user_id, author_kind, reason,
      title, icon, content, content_hash, created_at
    ) VALUES (
      gen_random_uuid()::text, v_ws, p_page_id, v_actor,
      CASE WHEN v_actor IS NULL THEN 'system' ELSE 'user' END,
      'edit', v_title, v_icon, v_content_json, v_content_hash, (now() AT TIME ZONE 'UTC')
    );
  END IF;

  IF v_actor IS NOT NULL AND (v_old_content IS DISTINCT FROM p_doc) THEN
    SELECT al.id INTO v_recent_audit
      FROM public.audit_log al
     WHERE al.workspace_id = v_ws
       AND al.target_id = p_page_id
       AND al.action = 'page.content_update'
       AND al.created_at >= (now() AT TIME ZONE 'UTC') - interval '5 minutes'
     LIMIT 1;

    IF v_recent_audit IS NULL THEN
      INSERT INTO public.audit_log (
        id, workspace_id, actor_user_id, actor_kind, action,
        target_type, target_id, meta, created_at
      ) VALUES (
        gen_random_uuid()::text, v_ws, v_actor, 'user', 'page.content_update',
        'page', p_page_id, jsonb_build_object('blockId', v_block_id, 'source', 'collab'),
        (now() AT TIME ZONE 'UTC')
      );
    END IF;
  END IF;

  RETURN QUERY SELECT v_block_id, v_new_version, false, v_actor_valid;
END;
$$;

-- 27.10a) Live edits that cannot reach the document any more, because it was replaced under them, are kept as an entry of
--         the page history (rooms.ts keepInHistory: an outdated session, or the last words of somebody who has left). The
--         document itself is not touched. The room has checked the writer's access and the content, as for every live edit.
--         The time of an entry is now(), as in section 39: the column has a time zone.
CREATE OR REPLACE FUNCTION public.collab_keep_in_history(p_page_id text, p_doc text, p_actor_id text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_ws      text;
  v_title   text;
  v_icon    text;
  v_actor   text;
  v_content jsonb;
  v_hash    text;
BEGIN
  IF p_page_id IS NULL OR p_doc IS NULL THEN
    RAISE EXCEPTION 'null argument not allowed' USING ERRCODE = '22004';
  END IF;
  IF octet_length(p_doc) > 8388608 THEN
    RAISE EXCEPTION 'doc exceeds 8 MB limit' USING ERRCODE = '22023';
  END IF;
  v_content := p_doc::jsonb;
  IF COALESCE(v_content->>'type', '') <> 'doc' THEN
    RAISE EXCEPTION 'doc root must have type=doc' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_page_id, 0));
  -- A page in the trash keeps its history; one that is gone has none to add to.
  SELECT p.workspace_id, p.title, p.icon INTO v_ws, v_title, v_icon FROM public.pages p WHERE p.id = p_page_id;
  IF v_ws IS NULL THEN
    RETURN;
  END IF;
  SELECT u.id INTO v_actor FROM public.users u WHERE u.id = p_actor_id;

  v_hash := encode(sha256(convert_to(
    json_build_object('title', COALESCE(v_title, ''), 'icon', v_icon, 'content', v_content)::text, 'UTF8')), 'hex');
  IF EXISTS (SELECT 1 FROM public.page_versions pv WHERE pv.page_id = p_page_id AND pv.content_hash = v_hash) THEN
    RETURN; -- asked again after an answer that got lost, or nothing new in it
  END IF;
  INSERT INTO public.page_versions (
    id, workspace_id, page_id, author_user_id, author_kind, reason, title, icon, content, content_hash, created_at
  ) VALUES (
    gen_random_uuid()::text, v_ws, p_page_id, v_actor, CASE WHEN v_actor IS NULL THEN 'system' ELSE 'user' END,
    'edit', v_title, v_icon, v_content, v_hash, now()
  );
END;
$$;
REVOKE EXECUTE ON FUNCTION public.collab_keep_in_history(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.collab_keep_in_history(text, text, text) TO notion_test_user;

-- 27.11) Comment author names for authors the users policy hides (a guest is in no shared workspace, so members
--        would otherwise see "Deleted user"). Page-scoped and name only: a row comes back only for a comment the
--        caller can read (the comment_select rule) whose author is a member or a guest of THAT comment's workspace.
CREATE OR REPLACE FUNCTION public.comment_author_names(p_comment_ids text[])
RETURNS TABLE (comment_id text, name text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT c.id, u.name
    FROM public.comments c
    JOIN public.users u ON u.id = c.author_id
   WHERE c.id = ANY(p_comment_ids)
     AND COALESCE(current_setting('app.user_id', true), '') <> ''
     AND (public.can_read_comment_page(c.workspace_id, c.page_id) OR public.can_guest_read_page(c.page_id, c.workspace_id))
     AND (public.is_workspace_member(c.workspace_id, c.author_id) OR public.is_workspace_guest(c.workspace_id, c.author_id));
$$;
REVOKE EXECUTE ON FUNCTION public.comment_author_names(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.comment_author_names(text[]) TO notion_test_user;

-- 27.12) Collab persist of a batch holding a guest's edit (review pass 1, revocation race). The room checks the
--        sender's rights in memory and then awaits this write; a removal committing in between left the edit stored.
--        Here every guest sender is re-authorised inside the writing transaction, after the page lock: each must still
--        hold an 'editor' guest grant on THIS page (page not locked, account not disabled), or nothing is written.
--        Member-only batches keep using collab_system_upsert_ydoc unchanged.
CREATE OR REPLACE FUNCTION public.collab_guest_upsert_ydoc(
  p_page_id           text,
  p_state             bytea,
  p_state_vector      bytea,
  p_doc_block_version integer,
  p_byte_size         integer,
  p_guest_ids         text[]
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_ws        text;
  v_prev_user text;
  v_uid       text;
  v_ok        boolean;
BEGIN
  IF p_page_id IS NULL OR p_guest_ids IS NULL OR cardinality(p_guest_ids) = 0 THEN
    RAISE EXCEPTION 'null argument not allowed' USING ERRCODE = '22004';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_page_id, 0));

  SELECT p.workspace_id INTO v_ws FROM public.pages p WHERE p.id = p_page_id AND p.deleted_at IS NULL;
  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'page not found' USING ERRCODE = 'P0002';
  END IF;

  v_prev_user := current_setting('app.user_id', true);
  FOREACH v_uid IN ARRAY p_guest_ids LOOP
    PERFORM set_config('app.user_id', COALESCE(v_uid, ''), true);
    SELECT EXISTS (
      SELECT 1 FROM public.users u
       WHERE u.id = v_uid
         AND u.disabled_at IS NULL
         AND public.can_guest_edit_page_content(p_page_id, v_ws)
    ) INTO v_ok;
    IF NOT v_ok THEN
      PERFORM set_config('app.user_id', COALESCE(v_prev_user, ''), true);
      RAISE EXCEPTION 'guest_write_revoked' USING ERRCODE = '42501';
    END IF;
  END LOOP;
  PERFORM set_config('app.user_id', COALESCE(v_prev_user, ''), true);

  PERFORM public.collab_system_upsert_ydoc(p_page_id, p_state, p_state_vector, p_doc_block_version, p_byte_size);
END;
$$;
REVOKE EXECUTE ON FUNCTION public.collab_guest_upsert_ydoc(text, bytea, bytea, integer, integer, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.collab_guest_upsert_ydoc(text, bytea, bytea, integer, integer, text[]) TO notion_test_user;

-- 29) Lock database freezes structure (properties, views, name, description), not rows: writing rows needs write
-- access to the hosting page with its lock left out. Otherwise the same rule as can_write_page_by_id.
CREATE OR REPLACE FUNCTION public.can_write_database_rows(p_page_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.pages p
    WHERE p.id = p_page_id
      AND (
        public.can_write_page(p.workspace_id, p.teamspace_id, p.visibility, p.created_by)
        OR (
          public.page_grant_role(p_page_id) = 'editor'
          AND public.can_write_content(p.workspace_id)
        )
      )
  );
$$;
REVOKE EXECUTE ON FUNCTION public.can_write_database_rows(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.can_write_database_rows(text) TO notion_test_user;

-- "Edited <time>": pages.updated_at / updated_by follow every write to what the page shows, not only title or icon:
-- body blocks (block routes, collab projector, share links), and for a database its row pages, values, properties,
-- views, name, icon and description (which also mark the hosting page). updated_by is null for an anonymous
-- share-link write. Two stages, so that a bulk write (CSV import, duplicate) neither writes a page once per cell
-- nor holds page locks while it goes on writing:
--   1. each write only notes its page in page_touch_queue (one indexed insert, whatever the size of the batch);
--   2. a deferred trigger drains the transaction's notes and stamps each page once, at commit. It waits for a page
--      another transaction holds, so no stamp is lost, and takes the pages in the one global lock order (row pages,
--      then every other page, each by id in byte order: public.page_lock_key). Every writer already holds these
--      pages from before its first write (lock_pages_for_write, section 30), so at commit the stamp normally waits
--      for nothing.
-- The queue only ever holds uncommitted rows: each transaction removes its own before it commits. It is a real table
-- rather than a temporary one so that no session can put its own object in its place, and only the functions below
-- (run by its owner) can reach it.
CREATE UNLOGGED TABLE IF NOT EXISTS public.page_touch_queue (
  txid    xid8 NOT NULL,
  page_id text NOT NULL,
  user_id text,
  PRIMARY KEY (txid, page_id)
);
ALTER TABLE public.page_touch_queue ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.page_touch_queue FROM PUBLIC;
REVOKE ALL ON public.page_touch_queue FROM notion_test_user;
REVOKE ALL ON public.page_touch_queue FROM notion_auth_user;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'notion_worker_user') THEN
    REVOKE ALL ON public.page_touch_queue FROM notion_worker_user;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.note_page_touch(p_page_id text, p_user_id text) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  INSERT INTO public.page_touch_queue (txid, page_id, user_id)
  VALUES (pg_current_xact_id(), p_page_id, NULLIF(p_user_id, ''))
  ON CONFLICT (txid, page_id) DO NOTHING;
  PERFORM set_config('jotbury.touch_pending', '1', true);
END;
$$;
REVOKE EXECUTE ON FUNCTION public.note_page_touch(text, text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.stamp_touched_pages() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now timestamp(3) := date_trunc('milliseconds', transaction_timestamp() AT TIME ZONE 'UTC');
BEGIN
  IF current_setting('jotbury.touch_pending', true) IS DISTINCT FROM '1' THEN
    RETURN NULL;
  END IF;
  PERFORM set_config('jotbury.touch_pending', '', true);

  WITH noted AS (
    DELETE FROM public.page_touch_queue q WHERE q.txid = pg_current_xact_id()
    RETURNING q.page_id AS id, q.user_id
  ), targets AS (
    SELECT DISTINCT ON (id) id, user_id FROM (
      SELECT id, user_id FROM noted
      UNION ALL
      -- a row page also marks the page that hosts its database. Looked up per noted page through the primary keys
      -- (a scalar subquery the planner cannot turn into a join): page_touch_queue is never analyzed and holds only
      -- dead rows between transactions, so its row estimate follows its physical size, and a join chosen from that
      -- estimate hashed every row page of every tenant to find the one or two it needed (gate 2026-12-19).
      SELECT host.page_id, host.user_id FROM (
        SELECT (SELECT d.page_id
                  FROM public.pages p
                  JOIN public.databases d ON d.id = p.database_id
                 WHERE p.id = n.id) AS page_id,
               n.user_id
          FROM noted n
      ) AS host
      WHERE host.page_id IS NOT NULL
    ) AS both_levels
    ORDER BY id
  ), locked AS (
    SELECT p.id, t.user_id
      FROM public.pages p
      JOIN targets t ON t.id = p.id
     ORDER BY public.page_lock_key(p.database_id, p.id) COLLATE "C"
       FOR NO KEY UPDATE OF p
  )
  -- A transaction that started later may have stamped while this one waited: its time and author both stay. The row
  -- version has no such exception: every committed write bumps it by one, under the page lock taken above, so a reader
  -- holding an older version can always tell that something changed (the clock can tie, repeat or run ahead).
  UPDATE public.pages p SET
         updated_at  = CASE WHEN p.updated_at < v_now OR (p.updated_at = v_now AND p.updated_by IS DISTINCT FROM locked.user_id)
                            THEN v_now ELSE p.updated_at END,
         updated_by  = CASE WHEN p.updated_at < v_now OR (p.updated_at = v_now AND p.updated_by IS DISTINCT FROM locked.user_id)
                            THEN locked.user_id ELSE p.updated_by END,
         row_version = p.row_version + 1
    FROM locked
   WHERE p.id = locked.id;
  RETURN NULL;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.stamp_touched_pages() FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.touch_page_from_child() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_row  jsonb := to_jsonb(CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END);
  v_user text  := NULLIF(current_setting('app.user_id', true), '');
  v_page text;
BEGIN
  IF current_setting('jotbury.renumbering', true) = '1' THEN
    RETURN NULL; -- block 36: the rows keep their order, so nobody edited them
  END IF;
  IF TG_TABLE_NAME = 'blocks' THEN
    v_page := v_row ->> 'page_id';
    v_user := v_row ->> 'updated_by';
  ELSIF TG_TABLE_NAME = 'database_row_values' THEN
    v_page := v_row ->> 'page_id';
  ELSIF TG_TABLE_NAME IN ('database_properties', 'database_views') THEN
    SELECT d.page_id INTO v_page FROM public.databases d WHERE d.id = v_row ->> 'database_id';
  ELSIF TG_TABLE_NAME = 'databases' THEN
    v_page := v_row ->> 'page_id';
  ELSE
    -- a database row page: created, renamed, reordered, archived or trashed
    SELECT d.page_id INTO v_page FROM public.databases d WHERE d.id = v_row ->> 'database_id';
    -- the row page itself too (the stamp also marks the host page): a title or icon change must move its row_version
    IF TG_OP <> 'DELETE' THEN
      PERFORM public.note_page_touch(v_row ->> 'id', v_user);
    END IF;
  END IF;
  IF v_page IS NOT NULL THEN
    PERFORM public.note_page_touch(v_page, v_user);
  END IF;
  RETURN NULL;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.touch_page_from_child() FROM PUBLIC;

DROP TRIGGER IF EXISTS touch_page_blocks ON public.blocks;
CREATE TRIGGER touch_page_blocks AFTER INSERT OR UPDATE OF content, type, position, deleted_at OR DELETE
ON public.blocks FOR EACH ROW EXECUTE FUNCTION public.touch_page_from_child();
DROP TRIGGER IF EXISTS touch_page_values ON public.database_row_values;
CREATE TRIGGER touch_page_values AFTER INSERT OR UPDATE OR DELETE
ON public.database_row_values FOR EACH ROW EXECUTE FUNCTION public.touch_page_from_child();
DROP TRIGGER IF EXISTS touch_page_properties ON public.database_properties;
CREATE TRIGGER touch_page_properties AFTER INSERT OR UPDATE OR DELETE
ON public.database_properties FOR EACH ROW EXECUTE FUNCTION public.touch_page_from_child();
DROP TRIGGER IF EXISTS touch_page_views ON public.database_views;
CREATE TRIGGER touch_page_views AFTER INSERT OR UPDATE OR DELETE
ON public.database_views FOR EACH ROW EXECUTE FUNCTION public.touch_page_from_child();
DROP TRIGGER IF EXISTS touch_page_databases ON public.databases;
CREATE TRIGGER touch_page_databases AFTER UPDATE OF name, icon, description
ON public.databases FOR EACH ROW EXECUTE FUNCTION public.touch_page_from_child();
DROP TRIGGER IF EXISTS touch_page_rows ON public.pages;
DROP TRIGGER IF EXISTS touch_page_row_deletes ON public.pages;
CREATE TRIGGER touch_page_row_deletes AFTER DELETE
ON public.pages FOR EACH ROW WHEN (OLD.database_id IS NOT NULL) EXECUTE FUNCTION public.touch_page_from_child();
CREATE TRIGGER touch_page_rows AFTER INSERT OR UPDATE OF title, icon, position, is_archived, deleted_at
ON public.pages FOR EACH ROW WHEN (NEW.database_id IS NOT NULL) EXECUTE FUNCTION public.touch_page_from_child();

-- The stamps themselves (stage 2). Named to run after the noting triggers above if constraints are immediate.
DROP TRIGGER IF EXISTS touch_stamp_blocks ON public.blocks;
CREATE CONSTRAINT TRIGGER touch_stamp_blocks AFTER INSERT OR UPDATE OF content, type, position, deleted_at OR DELETE
ON public.blocks DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.stamp_touched_pages();
DROP TRIGGER IF EXISTS touch_stamp_values ON public.database_row_values;
CREATE CONSTRAINT TRIGGER touch_stamp_values AFTER INSERT OR UPDATE OR DELETE
ON public.database_row_values DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.stamp_touched_pages();
DROP TRIGGER IF EXISTS touch_stamp_properties ON public.database_properties;
CREATE CONSTRAINT TRIGGER touch_stamp_properties AFTER INSERT OR UPDATE OR DELETE
ON public.database_properties DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.stamp_touched_pages();
DROP TRIGGER IF EXISTS touch_stamp_views ON public.database_views;
CREATE CONSTRAINT TRIGGER touch_stamp_views AFTER INSERT OR UPDATE OR DELETE
ON public.database_views DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.stamp_touched_pages();
DROP TRIGGER IF EXISTS touch_stamp_databases ON public.databases;
CREATE CONSTRAINT TRIGGER touch_stamp_databases AFTER UPDATE OF name, icon, description
ON public.databases DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.stamp_touched_pages();
DROP TRIGGER IF EXISTS touch_stamp_row_deletes ON public.pages;
CREATE CONSTRAINT TRIGGER touch_stamp_row_deletes AFTER DELETE
ON public.pages DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (OLD.database_id IS NOT NULL) EXECUTE FUNCTION public.stamp_touched_pages();
DROP TRIGGER IF EXISTS touch_stamp_rows ON public.pages;
CREATE CONSTRAINT TRIGGER touch_stamp_rows AFTER INSERT OR UPDATE OF title, icon, position, is_archived, deleted_at
ON public.pages DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.database_id IS NOT NULL) EXECUTE FUNCTION public.stamp_touched_pages();
DROP FUNCTION IF EXISTS public.touch_page(text, text);

-- 30) One global lock order for page writes (2026-12-17). Two saves that touched the same pages in opposite orders
-- (a row and the row its two-way relation points at, each saved at once) deadlocked: each held its own earlier row
-- locks and then waited at commit for the other's page (40P01, a 500). The rule now: before a transaction writes a
-- page or anything under it (values, blocks, title, position, a database's properties or views) it locks every page
-- it will touch, plus the page hosting each database row among them (the stamp marks that page too), in ONE
-- statement in the global order with FOR NO KEY UPDATE -- the mode the stamp takes and the weakest that blocks
-- another writer; it does not conflict with the FOR KEY SHARE that foreign-key checks take. A hard delete upgrades
-- its own page later; nothing that holds FOR KEY SHARE on a page waits for a page lock, so that wait always ends.
--   p_page_ids     pages to lock (rows add their hosting page)
--   p_database_ids databases whose hosting page AND every row page are locked (a write to a whole column)
-- The global order is page_lock_key: database row pages first, then all other pages, each by id in byte order. Row
-- pages first because a writer that touches a row (title, position, a cell) holds it before the stamp adds the page
-- hosting its database, so the order matches what such a writer holds anyway.
--   p_after        the highest key this transaction already holds, or NULL. When every page to lock sorts above it
--                  the order holds and the call waits like any other; otherwise the call takes the pages with
--                  NOWAIT and returns NULL if one is busy, so a late discovery never waits against the order.
-- Returns the keys locked (or NULL as above). Only pages of p_workspace_id, only for a member or guest of it, and of
-- those only the pages the caller may write (every requested and every expanded page is checked; see the filter
-- below). A page the caller may not write gives the same answer as an id that does not exist: it is not locked, not
-- waited for, not counted and never the cause of a NULL. A legitimate write that touches such a page anyway (the
-- commit-time stamp of a database page whose row the caller may write) takes that lock inside the definer stamp.
CREATE OR REPLACE FUNCTION public.page_lock_key(p_database_id text, p_id text) RETURNS text
LANGUAGE sql IMMUTABLE
SET search_path = public, pg_temp
AS $$ SELECT CASE WHEN p_database_id IS NULL THEN '1' ELSE '0' END || p_id $$;
GRANT EXECUTE ON FUNCTION public.page_lock_key(text, text) TO notion_test_user;

CREATE OR REPLACE FUNCTION public.lock_pages_for_write(
  p_workspace_id text, p_page_ids text[], p_database_ids text[], p_after text
) RETURNS text[]
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user text := NULLIF(current_setting('app.user_id', true), '');
  v_ids  text[];
  v_out  text[];
BEGIN
  IF v_user IS NULL
     OR NOT (public.is_workspace_member(p_workspace_id, v_user) OR public.is_workspace_guest(p_workspace_id, v_user)) THEN
    RETURN '{}'::text[];
  END IF;

  SELECT COALESCE(array_agg(DISTINCT x.id), '{}'::text[]) INTO v_ids FROM (
    SELECT p.id FROM public.pages p
     WHERE p.id = ANY(COALESCE(p_page_ids, '{}'::text[])) AND p.workspace_id = p_workspace_id
    UNION ALL
    SELECT d.page_id FROM public.pages p JOIN public.databases d ON d.id = p.database_id
     WHERE p.id = ANY(COALESCE(p_page_ids, '{}'::text[])) AND p.workspace_id = p_workspace_id
    UNION ALL
    SELECT d.page_id FROM public.databases d
     WHERE d.id = ANY(COALESCE(p_database_ids, '{}'::text[])) AND d.workspace_id = p_workspace_id
    UNION ALL
    SELECT p.id FROM public.pages p
     WHERE p.database_id = ANY(COALESCE(p_database_ids, '{}'::text[])) AND p.workspace_id = p_workspace_id
  ) AS x
  JOIN public.pages w ON w.id = x.id
  -- Only pages the caller may write, by the rule RLS applies to a page write (the page_update policy, i.e.
  -- can_write_database_rows) or, for a guest, an editor grant (can_guest_edit_page_content). Anything else is
  -- dropped here, before any lock, so it is neither locked, waited for, nor reported.
  WHERE public.can_write_database_rows(w.id) OR public.can_guest_edit_page_content(w.id, w.workspace_id);

  IF p_after IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.pages p
     WHERE p.id = ANY(v_ids) AND public.page_lock_key(p.database_id, p.id) COLLATE "C" <= p_after COLLATE "C"
  ) THEN
    SELECT COALESCE(array_agg(l.k), '{}'::text[]) INTO v_out FROM (
      SELECT public.page_lock_key(p.database_id, p.id) AS k FROM public.pages p WHERE p.id = ANY(v_ids)
       ORDER BY public.page_lock_key(p.database_id, p.id) COLLATE "C" FOR NO KEY UPDATE OF p
    ) AS l;
    RETURN v_out;
  END IF;

  BEGIN
    SELECT COALESCE(array_agg(l.k), '{}'::text[]) INTO v_out FROM (
      SELECT public.page_lock_key(p.database_id, p.id) AS k FROM public.pages p WHERE p.id = ANY(v_ids)
       ORDER BY public.page_lock_key(p.database_id, p.id) COLLATE "C" FOR NO KEY UPDATE OF p NOWAIT
    ) AS l;
  EXCEPTION WHEN lock_not_available THEN
    RETURN NULL;
  END;
  RETURN v_out;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.lock_pages_for_write(text, text[], text[], text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.lock_pages_for_write(text, text[], text[], text) TO notion_test_user;

-- The same lock for the definer functions that write one page's blocks without an app identity (share links, the
-- collab projector): the page and, for a database row, its hosting page, in the global order. Not callable by any role.
CREATE OR REPLACE FUNCTION public.lock_page_for_block_write(p_page_id text) RETURNS void
LANGUAGE sql
SET search_path = public, pg_temp
AS $$
  SELECT 1 FROM public.pages p
   WHERE p.id IN (
     SELECT p_page_id
     UNION ALL
     SELECT d.page_id FROM public.pages r JOIN public.databases d ON d.id = r.database_id WHERE r.id = p_page_id
   )
   ORDER BY public.page_lock_key(p.database_id, p.id) COLLATE "C"
     FOR NO KEY UPDATE OF p;
$$;
REVOKE EXECUTE ON FUNCTION public.lock_page_for_block_write(text) FROM PUBLIC;

-- 31) Gap 9 (2026-12-18): in-app invite notifications with Accept and Decline (migration
--     20261218130000_invite_decline_and_notifications). An invite notification is a notifications row with kind
--     'invite', page_id NULL and invite_id set. The page-bound select/update policies never match a NULL page, so these
--     rows are invisible to every ordinary read; they are written, read and resolved ONLY through the functions below.
--     Every read binds the row to the CALLER (app.user_id) and the caller's account email to the invite email
--     (lower/btrim, as login does), so another account's notification id answers exactly like an unknown id.
--     A live invite: not accepted, not declined, not expired; a guest invite only while guests are on.

-- Called by the inviter in the transaction that created (or resends) the invite: notify the account that owns the
-- invited address, if there is one. Returns nothing either way, so the inviter learns nothing from it. One live
-- notification per invite (unique invite_id): a resend never duplicates it; at most 20 live ones per account.
CREATE OR REPLACE FUNCTION public.invite_notify_recipient(p_invite_id text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller text := current_setting('app.user_id', true);
  v_inv    public.invites%ROWTYPE;
  v_user   text;
BEGIN
  SELECT * INTO v_inv FROM public.invites i
   WHERE i.id = p_invite_id
     AND (i.created_by = v_caller OR public.can_manage_members(i.workspace_id))
     AND i.kind IN ('workspace', 'guest')
     AND i.accepted_at IS NULL
     AND i.declined_at IS NULL
     AND i.expires_at > (now() AT TIME ZONE 'UTC');
  IF v_inv.id IS NULL THEN
    RETURN;
  END IF;
  SELECT u.id INTO v_user FROM public.users u
   WHERE lower(btrim(u.email)) = lower(btrim(v_inv.email)) AND u.disabled_at IS NULL
   LIMIT 1;
  IF v_user IS NULL THEN
    RETURN;
  END IF;
  -- At most 20 live invite notifications per account (review of gap 9: anyone owning workspaces could flood
  -- an account). Beyond that the invite and its email still go out but no row is written; the caller sees nothing
  -- either way. The lock serialises concurrent invites to one account so the cap holds.
  PERFORM pg_advisory_xact_lock(hashtextextended('invite_notify:' || v_user, 0));
  IF (SELECT count(*) FROM public.notifications n JOIN public.invites i ON i.id = n.invite_id
       WHERE n.user_id = v_user AND n.kind = 'invite' AND n.invite_id <> v_inv.id
         AND i.accepted_at IS NULL AND i.declined_at IS NULL
         AND i.expires_at > (now() AT TIME ZONE 'UTC')) >= 20 THEN
    RETURN;
  END IF;
  INSERT INTO public.notifications (id, workspace_id, user_id, kind, comment_id, page_id, actor_id, created_at, read_at, invite_id)
  VALUES (gen_random_uuid()::text, v_inv.workspace_id, v_user, 'invite', NULL, NULL, v_caller,
          (now() AT TIME ZONE 'UTC'), NULL, v_inv.id)
  ON CONFLICT (invite_id) DO NOTHING;
END;
$$;

-- The caller's live invite notifications (never the token or the invite email).
CREATE OR REPLACE FUNCTION public.my_invite_notifications()
RETURNS TABLE (id text, kind text, workspace_name text, role text, page_title text, inviter_name text, created_at timestamp(3))
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT n.id,
         i.kind,
         w.name,
         CASE WHEN i.kind = 'guest' THEN i.page_role ELSE i.role::text END,
         CASE WHEN i.kind = 'guest' THEN p.title ELSE NULL END,
         inviter.name,
         n.created_at
    FROM public.notifications n
    JOIN public.invites i ON i.id = n.invite_id
    JOIN public.users me ON me.id = n.user_id
    JOIN public.workspaces w ON w.id = i.workspace_id
    LEFT JOIN public.pages p ON p.id = i.page_id
    LEFT JOIN public.users inviter ON inviter.id = i.created_by
   WHERE n.user_id = current_setting('app.user_id', true)
     AND n.kind = 'invite'
     AND me.disabled_at IS NULL
     AND lower(btrim(me.email)) = lower(btrim(i.email))
     AND i.accepted_at IS NULL
     AND i.declined_at IS NULL
     AND i.expires_at > (now() AT TIME ZONE 'UTC')
     AND (i.kind = 'workspace' OR (i.kind = 'guest' AND current_setting('app.guests_enabled', true) = 'on'))
   ORDER BY n.created_at DESC, n.id
   LIMIT 50;
$$;

-- Accept from a notification: the API reads the token of the caller's OWN live invite here and runs the existing
-- token accept path (accept_workspace_invite / guest_accept_invite), which re-checks everything under its locks.
-- The token never leaves the server.
CREATE OR REPLACE FUNCTION public.invite_notification_token(p_notification_id text)
RETURNS TABLE (token text, kind text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT i.token, i.kind
    FROM public.notifications n
    JOIN public.invites i ON i.id = n.invite_id
    JOIN public.users me ON me.id = n.user_id
   WHERE n.id = p_notification_id
     AND n.user_id = current_setting('app.user_id', true)
     AND n.kind = 'invite'
     AND me.disabled_at IS NULL
     AND lower(btrim(me.email)) = lower(btrim(i.email))
     AND i.accepted_at IS NULL
     AND i.declined_at IS NULL
     AND i.expires_at > (now() AT TIME ZONE 'UTC')
     AND (i.kind = 'workspace' OR (i.kind = 'guest' AND current_setting('app.guests_enabled', true) = 'on'));
$$;

DROP FUNCTION IF EXISTS public.decline_invite_notification(text, text, text);
-- Decline from a notification. The invite is marked declined (dead for accept, register, preview and resend), the
-- notification is removed, and an invite.decline audit row is written to the inviting workspace (direct insert, like
-- record_guest_audit: the decliner is not a member, and no webhook is enqueued). Guest invites take the guest lock
-- order (cap lock, person lock, then the invite row) because a decline removes a pending guest invite. Returns false
-- (the API's 404) when the id is not the caller's own live invite notification.
CREATE OR REPLACE FUNCTION public.decline_invite_notification(p_notification_id text, p_ip text, p_request_id text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller text := current_setting('app.user_id', true);
  v_id     text;
  v_ws     text;
  v_kind   text;
  v_email  text;
  v_inv    public.invites%ROWTYPE;
BEGIN
  SELECT i.id, i.workspace_id, i.kind, lower(btrim(i.email)) INTO v_id, v_ws, v_kind, v_email
    FROM public.notifications n
    JOIN public.invites i ON i.id = n.invite_id
    JOIN public.users me ON me.id = n.user_id
   WHERE n.id = p_notification_id
     AND n.user_id = v_caller
     AND n.kind = 'invite'
     AND me.disabled_at IS NULL
     AND lower(btrim(me.email)) = lower(btrim(i.email))
     AND (i.kind = 'workspace' OR (i.kind = 'guest' AND current_setting('app.guests_enabled', true) = 'on'));
  IF v_id IS NULL THEN
    RETURN false;
  END IF;
  IF v_kind = 'guest' THEN
    PERFORM public.guest_cap_lock(v_ws);
    PERFORM public.guest_lock(v_ws, 'email:' || v_email);
  END IF;
  SELECT * INTO v_inv FROM public.invites i
   WHERE i.id = v_id
     AND i.accepted_at IS NULL
     AND i.declined_at IS NULL
     AND i.expires_at > (now() AT TIME ZONE 'UTC')
   FOR UPDATE;
  IF v_inv.id IS NULL THEN
    RETURN false;
  END IF;
  UPDATE public.invites SET declined_at = (now() AT TIME ZONE 'UTC') WHERE id = v_inv.id;
  DELETE FROM public.notifications n WHERE n.invite_id = v_inv.id;
  INSERT INTO public.audit_log (
    id, workspace_id, actor_user_id, actor_kind, action, target_type, target_id, ip, request_id, meta, created_at
  ) VALUES (
    gen_random_uuid()::text, v_inv.workspace_id, v_caller, 'user', 'invite.decline', 'invite', v_inv.id,
    p_ip, p_request_id,
    jsonb_strip_nulls(jsonb_build_object(
      'kind', v_inv.kind,
      'role', CASE WHEN v_inv.kind = 'guest' THEN v_inv.page_role ELSE v_inv.role::text END,
      'pageId', v_inv.page_id,
      'emailDomain', NULLIF(left(substring(v_email FROM '@([^@]*)$'), 120), '')
    )),
    (now() AT TIME ZONE 'UTC')
  );
  RETURN true;
END;
$$;

-- GET /invites/:token/for-me: whether the live invite behind a token is for the CALLER's account. NULL (the API's
-- 404) for an unknown, used, declined or expired token, as the public preview already answers; true or false
-- otherwise, and nothing else (never the invite email). An 'account' invite creates a NEW account, so it is never for
-- a signed-in account.
CREATE OR REPLACE FUNCTION public.invite_matches_me(p_token text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT i.kind <> 'account' AND lower(btrim(me.email)) = lower(btrim(i.email))
    FROM public.invites i
    JOIN public.users me ON me.id = current_setting('app.user_id', true)
   WHERE i.token = p_token
     AND i.accepted_at IS NULL
     AND i.declined_at IS NULL
     AND i.expires_at > (now() AT TIME ZONE 'UTC')
     AND (i.kind <> 'guest' OR current_setting('app.guests_enabled', true) = 'on')
   LIMIT 1;
$$;

REVOKE EXECUTE ON FUNCTION public.invite_notify_recipient(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.my_invite_notifications() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.invite_notification_token(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.decline_invite_notification(text, text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.invite_matches_me(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.invite_notify_recipient(text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.my_invite_notifications() TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.invite_notification_token(text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.decline_invite_notification(text, text, text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.invite_matches_me(text) TO notion_test_user;

-- Pages: visibility, teamspace and creator of a PRIVATE page change only by its creator (audit run-6, review).
-- page_update still lets an editor grantee write the row (that is what editing is), so the columns that decide who may
-- see or share the page are guarded here, on every write path. Sessions with no app user (migrations, the system
-- workers, FK actions run by the database owner) are not restricted; a user deletion may still null created_by.
CREATE OR REPLACE FUNCTION public.page_private_scope_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user text := NULLIF(current_setting('app.user_id', true), '');
BEGIN
  IF v_user IS NULL OR (OLD.visibility <> 'private' AND NEW.visibility <> 'private') THEN
    RETURN NEW;
  END IF;
  IF (NEW.visibility IS DISTINCT FROM OLD.visibility
      OR NEW.teamspace_id IS DISTINCT FROM OLD.teamspace_id
      OR (NEW.created_by IS DISTINCT FROM OLD.created_by AND NEW.created_by IS NOT NULL))
     AND OLD.created_by IS DISTINCT FROM v_user THEN
    RAISE EXCEPTION 'private page scope can only be changed by its creator' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.page_private_scope_guard() FROM PUBLIC;
DROP TRIGGER IF EXISTS trg_page_private_scope_guard ON public.pages;
CREATE TRIGGER trg_page_private_scope_guard
BEFORE UPDATE OF visibility, teamspace_id, created_by ON public.pages
FOR EACH ROW EXECUTE FUNCTION public.page_private_scope_guard();

-- 32) Storage limits count the whole workspace (2026-12-22). The app role sees only the images and files on pages the
--     caller may read, so adding them up under RLS missed whatever sits on a colleague's private page and a workspace
--     could go over its limit. This returns two totals in bytes and nothing else (no ids, no counts, no pages), and
--     only to a member of that workspace: no row at all for anybody else, or with no signed-in user. Guests are not
--     members and cannot upload. New function, nothing existing changes; an app that does not know it is unaffected.
CREATE OR REPLACE FUNCTION public.workspace_storage_used(p_workspace_id text)
RETURNS TABLE (image_bytes bigint, file_bytes bigint)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE((SELECT sum(i.size_bytes) FROM public.images i WHERE i.workspace_id = p_workspace_id), 0)::bigint,
         COALESCE((SELECT sum(f.size_bytes) FROM public.files f WHERE f.workspace_id = p_workspace_id), 0)::bigint
   WHERE p_workspace_id IN (SELECT public.my_workspace_ids());
$$;
REVOKE EXECUTE ON FUNCTION public.workspace_storage_used(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.workspace_storage_used(text) TO notion_test_user;

-- 33) A page can never end up inside itself (2026-12-22). The page above a page is its parent, or for a database row the
--     page showing its database (page P holds a database, row R of it has sub-page S: S -> R -> P). Moving P under S
--     closed a loop: P and everything below it had no way up to the top and vanished from the sidebar. These triggers
--     are the one place that refuses it, for every write that puts an existing page or database somewhere else, whatever
--     the caller can see, however deep the tree and whether or not a page on the way is in the trash (a restore would
--     bring the loop back). SECURITY DEFINER for that reason, and because row level security is worked out per page.
--     Not on INSERT: nothing can point at a page before it exists and no route takes an id from the caller, so a new
--     page or database cannot close a loop; nor when a page moves to the top, which can only open one.
--     Two moves at once (A under B, B under A) take turns through the lock below, held to the end of the transaction;
--     the search is a statement of its own, so it sees what the move before it committed. Lock order: the app takes this
--     lock (lockPageTree in src/page-locks.ts) before any page lock, so whoever waits for it holds nothing. A new code
--     path that moves pages must do the same.
--     The error names no page: the way round may lead through pages the caller cannot see. The app answers it like any
--     other place the caller may not move a page to. Rollback: drop the two triggers, then the function; the app
--     then falls back to its own check of the pages the caller can see.
CREATE OR REPLACE FUNCTION public.page_loop_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_page text;
BEGIN
  IF TG_TABLE_NAME = 'pages' THEN
    v_page := NEW.id;
  ELSE
    v_page := NEW.page_id; -- a database takes its rows with it, so its new page is the one to look for
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('jotbury:page-tree:' || NEW.workspace_id, 0));
  -- UNION, not UNION ALL: ends on a loop that is already stored. One lookup by id per page, as in src/pages/move-rights.ts.
  IF EXISTS (
    WITH RECURSIVE way_up(id, started) AS (
      SELECT v_page, false
      UNION
      SELECT up.id, true
        FROM way_up w
        CROSS JOIN LATERAL (SELECT parent_id, database_id FROM public.pages WHERE id = w.id LIMIT 1) p
        LEFT JOIN LATERAL (SELECT page_id FROM public.databases WHERE id = p.database_id LIMIT 1) d ON true
        CROSS JOIN LATERAL (VALUES (p.parent_id), (d.page_id)) up(id)
       WHERE up.id IS NOT NULL
    )
    SELECT 1 FROM way_up WHERE started AND id = v_page
  ) THEN
    RAISE EXCEPTION 'page_loop' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.page_loop_guard() FROM PUBLIC;
DROP TRIGGER IF EXISTS trg_page_loop_guard ON public.pages;
CREATE TRIGGER trg_page_loop_guard AFTER UPDATE OF parent_id, database_id ON public.pages
FOR EACH ROW WHEN ((NEW.parent_id IS NOT NULL AND NEW.parent_id IS DISTINCT FROM OLD.parent_id)
                OR (NEW.database_id IS NOT NULL AND NEW.database_id IS DISTINCT FROM OLD.database_id))
EXECUTE FUNCTION public.page_loop_guard();
DROP TRIGGER IF EXISTS trg_page_loop_guard ON public.databases;
CREATE TRIGGER trg_page_loop_guard AFTER UPDATE OF page_id ON public.databases
FOR EACH ROW WHEN (NEW.page_id IS DISTINCT FROM OLD.page_id)
EXECUTE FUNCTION public.page_loop_guard();

-- 34) Links to rows that no longer exist (2026-12-22). A relation cell keeps the ids of the rows it links to. When the app
--     role cannot see such a row, that is either because the caller may not read it (the link is kept, and hidden) or
--     because the row was deleted for good (the link is dead: a save drops it, a formula ignores it). This says which,
--     true or false and nothing else; a page in the trash still exists. The answer is for the server only and must never
--     reach a caller. New function, nothing existing changes; an app that does not know it is unaffected.
CREATE OR REPLACE FUNCTION public.page_is_gone(p_page_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT NOT EXISTS (SELECT 1 FROM public.pages p WHERE p.id = p_page_id);
$$;
REVOKE EXECUTE ON FUNCTION public.page_is_gone(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.page_is_gone(text) TO notion_test_user;

-- 35) Reading many cells of one database at once (2026-12-22, the search box of a database). Row security on
--     database_row_values asks "may this person read this page" again for every single cell, which takes seconds on a
--     database with thousands of rows. This asks once per row and returns exactly the cells the policy
--     database_row_value_select lets the caller read: cells of rows of this database the caller can read (can_read_page or a
--     grant on the row, as in can_read_page_in_workspace), of properties of this same database, all in one workspace.
--     Nothing for anybody else, or with no signed-in user. p_page_ids narrows it to some rows; NULL means every row. New
--     function, nothing existing changes; an app that does not know it is unaffected, and an app that finds it missing
--     reads the table under row security instead (apps/api/src/databases/row-values.ts).
--     Rollback: DROP FUNCTION public.readable_row_values(text, text[], text[]);
CREATE OR REPLACE FUNCTION public.readable_row_values(p_database_id text, p_property_ids text[], p_page_ids text[] DEFAULT NULL)
RETURNS TABLE (page_id text, property_id text, value jsonb)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH readable AS MATERIALIZED (
    SELECT p.id, p.workspace_id
      FROM public.pages p
     WHERE p.database_id = p_database_id
       AND (p_page_ids IS NULL OR p.id = ANY (p_page_ids))
       AND (public.can_read_page(p.workspace_id, p.teamspace_id, p.visibility, p.created_by)
            OR public.page_grant_role(p.id) IS NOT NULL)
  ),
  asked AS MATERIALIZED (
    SELECT dp.id, dp.workspace_id
      FROM public.database_properties dp
      JOIN public.databases d ON d.id = dp.database_id AND d.workspace_id = dp.workspace_id
     WHERE d.id = p_database_id AND dp.id = ANY (p_property_ids)
  )
  SELECT v.page_id, v.property_id, v.value
    FROM readable r
    JOIN asked a ON a.workspace_id = r.workspace_id
    -- One primary-key lookup per cell. IS NOT DISTINCT FROM is "=" for a column that is never null, written so that the
    -- index on workspace_id, which holds every cell of the workspace, cannot be picked for it.
    JOIN public.database_row_values v
      ON v.page_id = r.id AND v.property_id = a.id AND v.workspace_id IS NOT DISTINCT FROM r.workspace_id;
$$;
REVOKE EXECUTE ON FUNCTION public.readable_row_values(text, text[], text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.readable_row_values(text, text[], text[]) TO notion_test_user;

-- 36) Renumbering a list (2026-12-22): new positions for every row of a database, or every page under one parent (NULL:
--     the top level), without changing the order. The app asks for it when there is no key left between two neighbours:
--     positions that are equal, older ones that cannot be split, or very long ones. It cannot do this itself, because
--     it sees only the pages the caller may read: numbering those alone would carry them past the hidden ones.
--       * Order: exactly the one the lists are read in (rows: position, id; pages: position, created_at, id), compared
--         by the database itself, trashed and archived pages included, so that a restored one returns to its place.
--       * Keys: the format of packages/shared/src/position.ts. The pages the caller can read are evenly spaced whatever
--         lies between them, and hidden ones go into the gaps, so the new keys do not tell that there is anything hidden.
--       * Nobody edited these pages: no "Edited" stamp, no new row version, and a locked page takes part (block 22).
--       * Rights: the caller may write rows of that database, or write content in the workspace and read the parent.
--     Locks: every page of the list and, for rows, the hosting page, in the one global order (block 30). With p_after
--     (the highest key this transaction holds) lower pages are taken with NOWAIT, and NULL is returned if one is busy.
--     Returns the highest key locked. New function: an app that does not know it never calls it.
CREATE OR REPLACE FUNCTION public.renumber_pages(
  p_workspace_id text, p_parent_id text, p_database_id text, p_after text
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
SET enable_sort = off                   -- read rows in the order of pages_database_id_position_idx: comparing the long
SET plan_cache_mode = force_custom_plan -- positions of a 20,000-row import again takes 46 s instead of 3
AS $$
DECLARE
  c_step constant bigint := 1000000;
  v_host text;
  v_ids  text[];
  v_now  text[];
  v_top  text;
BEGIN
  IF p_database_id IS NOT NULL THEN
    SELECT d.page_id INTO v_host FROM public.databases d WHERE d.id = p_database_id AND d.workspace_id = p_workspace_id;
  END IF;
  IF NOT COALESCE(
    CASE WHEN p_database_id IS NOT NULL THEN public.can_write_database_rows(v_host)
         ELSE public.can_write_content(p_workspace_id) AND (p_parent_id IS NULL OR EXISTS (
           SELECT 1 FROM public.pages p
            WHERE p.id = p_parent_id AND p.workspace_id = p_workspace_id
              AND (public.can_read_page_by_id(p.id) OR public.page_grant_role(p.id) IS NOT NULL)))
    END, false) THEN
    RAISE EXCEPTION 'not allowed to reorder this list' USING ERRCODE = '42501';
  END IF;

  LOOP
    SELECT array_agg(p.id) INTO v_now FROM public.pages p
     WHERE CASE WHEN p_database_id IS NOT NULL THEN p.database_id = p_database_id
                ELSE p.workspace_id = p_workspace_id AND p.database_id IS NULL AND p.parent_id IS NOT DISTINCT FROM p_parent_id END;
    EXIT WHEN NOT EXISTS (SELECT unnest(v_now) EXCEPT SELECT unnest(v_ids)); -- every page of the list is locked
    v_ids := v_now;
    BEGIN
      IF p_after IS NULL THEN
        SELECT max(l.k COLLATE "C") INTO v_top FROM (
          SELECT public.page_lock_key(p.database_id, p.id) AS k FROM public.pages p WHERE p.id = ANY(v_ids || v_host)
           ORDER BY public.page_lock_key(p.database_id, p.id) COLLATE "C" FOR NO KEY UPDATE OF p
        ) AS l;
      ELSE
        SELECT max(l.k COLLATE "C") INTO v_top FROM (
          SELECT public.page_lock_key(p.database_id, p.id) AS k FROM public.pages p WHERE p.id = ANY(v_ids || v_host)
           ORDER BY public.page_lock_key(p.database_id, p.id) COLLATE "C" FOR NO KEY UPDATE OF p NOWAIT
        ) AS l;
      END IF;
    EXCEPTION WHEN lock_not_available THEN
      RETURN NULL;
    END;
    p_after := GREATEST(p_after COLLATE "C", v_top COLLATE "C"); -- a page added meanwhile is taken out of order: NOWAIT
  END LOOP;

  PERFORM set_config('jotbury.renumbering', '1', true);
  WITH list AS (
    SELECT p.id, p.position,
           row_number() OVER (ORDER BY p.position, CASE WHEN p_database_id IS NULL THEN p.created_at END, p.id) AS n,
           public.can_read_page(p.workspace_id, p.teamspace_id, p.visibility, p.created_by)
             OR public.page_grant_role(p.id) IS NOT NULL AS seen
      FROM public.pages p WHERE p.id = ANY(v_ids) AND (p_database_id IS NULL OR p.database_id = p_database_id)
  ), slotted AS ( -- a slot: a page the caller sees and the hidden ones after it (slot 0: those before the first)
    SELECT l.*, count(*) FILTER (WHERE l.seen) OVER (ORDER BY l.n) AS slot, count(*) FILTER (WHERE l.seen) OVER () AS seen_count
      FROM list l
  ), keyed AS (
    SELECT s.id,
           500000000000 - (s.seen_count / 2) * c_step + (s.slot - 1) * c_step
             + c_step * (row_number() OVER w - CASE WHEN s.slot = 0 THEN 0 ELSE 1 END)
               / (count(*) OVER (PARTITION BY s.slot) + 1) AS key
      FROM slotted s WINDOW w AS (PARTITION BY s.slot ORDER BY s.n)
  )
  UPDATE public.pages p SET position = lpad(k.key::text, 12, '0')
    FROM keyed k
   WHERE p.id = k.id AND p.position <> lpad(k.key::text, 12, '0');
  PERFORM set_config('jotbury.renumbering', '', true);
  RETURN COALESCE(p_after, '');
END;
$$;
REVOKE EXECUTE ON FUNCTION public.renumber_pages(text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.renumber_pages(text, text, text, text) TO notion_test_user;

-- 37) A public edit link adds nothing that stays and grows (2026-12-22). share_upsert_block stored a new block of up to
--     1 MB for every id it did not know, and nothing ever removed them: one address could fill 3 GB an hour. Now:
--       * a block that is on the page is changed in place, as before (the web app only ever saves the page's document);
--       * a page without a document takes one, because that is how a visitor writes the first words of an empty page;
--       * anything else is refused with WH409, alike for unknown ids and for ids of other pages (pen test L4).
--     Deleting through the link and writing again uses a deleted row again instead of adding one: the one the visitor's
--     page still names, whoever wrote it, else the last one without an author, which is what a link has added. The new
--     text takes the place of the old one there, as it does in a document that is on the page.
--     So before a link writes over or deletes what a member wrote last, share_keep_member_text puts it into the page
--     history, unless the latest entry holds it: a saved document is there already, but one that was copied, came with
--     a template or welcomes a new account is not. Once a link has written or deleted, updated_by is NULL, so that a
--     link adds one entry at most for each time that a member wrote.
--     The page's lock lets two first saves in one after the other.
CREATE OR REPLACE FUNCTION public.share_keep_member_text(p_block blocks) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_member text := COALESCE(p_block.updated_by, CASE WHEN p_block.version = 1 THEN p_block.created_by END);
  v_author text := CASE WHEN p_block.deleted_at IS NULL THEN v_member END; -- else updated_by is who deleted it
  v_text jsonb;
BEGIN
  IF p_block.type <> 'doc' OR v_member IS NULL THEN RETURN; END IF;
  BEGIN
    v_text := p_block.content::jsonb;
  EXCEPTION WHEN others THEN
    RETURN; -- no document: there is nothing that the history could show
  END;
  IF v_text IS NOT DISTINCT FROM
     (SELECT content FROM page_versions WHERE page_id = p_block.page_id ORDER BY created_at DESC, id DESC LIMIT 1) THEN
    RETURN;
  END IF;
  INSERT INTO page_versions (id, workspace_id, page_id, author_user_id, author_kind, reason, title, icon, content, content_hash, created_at)
  SELECT gen_random_uuid()::text, p.workspace_id, p.id, v_author, CASE WHEN v_author IS NULL THEN 'system' ELSE 'user' END,
         'edit', p.title, p.icon, v_text, 'replaced', clock_timestamp()
    FROM pages p WHERE p.id = p_block.page_id;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.share_keep_member_text(blocks) FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.share_upsert_block(
  p_token text, p_block_id text, p_parent_id text, p_position text,
  p_type text, p_content text, p_props jsonb
) RETURNS SETOF blocks
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_page_id text; v_perm text; v_ws text; v_old_type text; v_id text;
BEGIN
  SELECT page_id, permission INTO v_page_id, v_perm
    FROM page_shares
   WHERE token = p_token
     AND (expires_at IS NULL OR expires_at > (now() AT TIME ZONE 'UTC'));
  IF v_page_id IS NULL THEN RAISE EXCEPTION 'invalid share' USING ERRCODE = 'P0002'; END IF;
  IF v_perm <> 'edit' THEN RAISE EXCEPTION 'read-only share' USING ERRCODE = '42501'; END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(v_page_id, 0));
  PERFORM public.lock_page_for_block_write(v_page_id); -- one global lock order (section 30)

  SELECT workspace_id INTO v_ws FROM pages WHERE id = v_page_id AND deleted_at IS NULL;
  IF v_ws IS NULL THEN RAISE EXCEPTION 'invalid share' USING ERRCODE = 'P0002'; END IF;
  SELECT id, type INTO v_id, v_old_type FROM blocks WHERE id = p_block_id AND page_id = v_page_id AND deleted_at IS NULL;
  IF v_old_type = 'doc' AND p_type <> 'doc' THEN
    RAISE EXCEPTION 'cannot change type of doc block via share' USING ERRCODE = '22023';
  END IF;
  IF p_type IS NULL OR NOT (p_type = ANY(ARRAY[
    'doc', 'text', 'paragraph', 'heading', 'heading_1', 'heading_2', 'heading_3', 'heading_4', 'bulleted_list',
    'numbered_list', 'todo', 'quote', 'callout', 'code', 'divider', 'toggle'
  ]::text[])) THEN
    RAISE EXCEPTION 'unsupported block type for shared edit' USING ERRCODE = '22023';
  END IF;

  IF v_id IS NULL THEN
    IF p_type <> 'doc'
       OR EXISTS (SELECT 1 FROM blocks WHERE page_id = v_page_id AND type = 'doc' AND deleted_at IS NULL) THEN
      RAISE EXCEPTION 'a public link adds nothing to this page' USING ERRCODE = 'WH409';
    END IF;
    SELECT id INTO v_id FROM blocks
     WHERE page_id = v_page_id AND type = 'doc' AND (id = p_block_id OR created_by IS NULL)
     ORDER BY (id = p_block_id) DESC, deleted_at DESC LIMIT 1;
  END IF;
  IF v_id IS NULL THEN
    RETURN QUERY
      INSERT INTO blocks (id, page_id, workspace_id, parent_id, position, type, content, props, updated_by, created_at, updated_at)
      VALUES (gen_random_uuid()::text, v_page_id, v_ws, p_parent_id, p_position, p_type, p_content, '{}'::jsonb, NULL,
              (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'))
      RETURNING *;
  ELSE
    PERFORM public.share_keep_member_text(b) FROM blocks b WHERE b.id = v_id;
    RETURN QUERY
      UPDATE blocks
         SET parent_id = p_parent_id, position = p_position, type = p_type, content = p_content, props = '{}'::jsonb,
             version = version + 1, updated_at = (now() AT TIME ZONE 'UTC'), updated_by = NULL, deleted_at = NULL
       WHERE id = v_id
      RETURNING *;
  END IF;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.share_upsert_block(text, text, text, text, text, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.share_upsert_block(text, text, text, text, text, text, jsonb) TO notion_test_user;

CREATE OR REPLACE FUNCTION public.share_delete_block(p_token text, p_block_id text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_page_id text; v_perm text;
BEGIN
  SELECT page_id, permission INTO v_page_id, v_perm
    FROM page_shares
   WHERE token = p_token
     AND (expires_at IS NULL OR expires_at > (now() AT TIME ZONE 'UTC'));
  IF v_page_id IS NULL THEN RAISE EXCEPTION 'invalid share' USING ERRCODE = 'P0002'; END IF;
  IF v_perm <> 'edit' THEN RAISE EXCEPTION 'read-only share' USING ERRCODE = '42501'; END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(v_page_id, 0));
  PERFORM public.lock_page_for_block_write(v_page_id); -- one global lock order (section 30)

  IF NOT EXISTS (SELECT 1 FROM pages WHERE id = v_page_id AND deleted_at IS NULL) THEN
    RAISE EXCEPTION 'invalid share' USING ERRCODE = 'P0002';
  END IF;
  PERFORM public.share_keep_member_text(b) FROM blocks b
    WHERE b.id = p_block_id AND b.page_id = v_page_id AND b.deleted_at IS NULL;
  UPDATE blocks SET deleted_at = (now() AT TIME ZONE 'UTC'), updated_at = (now() AT TIME ZONE 'UTC'), version = version + 1, updated_by = NULL
   WHERE id = p_block_id AND page_id = v_page_id AND deleted_at IS NULL;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.share_delete_block(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.share_delete_block(text, text) TO notion_test_user;

-- 38) A public edit link replaces nothing that its page has not shown, and nothing without a trace (2026-12-22). Until now
-- the last save won, whatever was stored by then, and left no history entry. share_upsert_block, for the document of a page:
--   * app.share_base_version (set for the transaction by the API): the version the visitor's page holds, 0 for a page
--     that nobody has written yet. When another one is stored, nothing is written (WH409). Not set: any version is
--     replaced, as before. It is a setting and not an argument so that the API and this file can be updated, or taken back,
--     one after the other: the function before this block does not look at it.
--   * The page history gets what the save replaces, unless its latest entry holds exactly that, and then the visitor's own
--     text. As for members, saves less than two minutes apart become one entry for five minutes, but only those of the same opened page:
--     app.share_writer is a random number that the browser makes when it opens the page, and the entry holds its hash.
--     Without that, one visitor's text would be written over by the next visitor's. Nothing says who the visitor was.
--   * What links add to the history of a page has a limit: 2,000 entries or 50 MB on the disk in 24 hours. Above it a save
--     that needs a new entry is refused (WH429, with the seconds until the oldest is no longer counted): never stored
--     without an entry, and never joined to somebody else's. Joining the own entry stays free. What a link replaces or
--     deletes counts too, a member's text above all: share_keep_member_text looks at the same budget, and always before
--     anything is written. Only entries since the link was made count, so whoever shares the page can withdraw an abused
--     link and make another.
--   * A line that is on the page does not become a document when the page has one: only the first one is ever shown.
-- What section 37 says about blocks that are not on the page holds here too: nothing is added, a deleted row is used again,
-- and a block id of another page and one that does not exist give the same answer.
CREATE OR REPLACE FUNCTION public.share_check_history(p_page_id text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_entries integer; v_bytes bigint; v_oldest timestamptz;
BEGIN
  -- pg_column_size is the size on the disk, and reads no long text for it. 'replaced': kept because of a link's save.
  SELECT count(*), sum(pg_column_size(content)), min(created_at) INTO v_entries, v_bytes, v_oldest
    FROM page_versions
   WHERE page_id = p_page_id
     AND created_at > GREATEST(v_now - interval '24 hours', (SELECT s.created_at AT TIME ZONE 'UTC' FROM page_shares s WHERE s.page_id = p_page_id))
     AND (content_hash LIKE 'share:%' OR content_hash = 'replaced');
  IF v_entries >= 2000 OR v_bytes >= 50000000 THEN
    RAISE EXCEPTION 'too much history from links, try again in % seconds',
      ceil(extract(epoch FROM v_oldest + interval '24 hours' - v_now)) USING ERRCODE = 'WH429';
  END IF;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.share_check_history(text) FROM PUBLIC;

-- As in section 37, with the budget.
CREATE OR REPLACE FUNCTION public.share_keep_member_text(p_block blocks) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_member text := COALESCE(p_block.updated_by, CASE WHEN p_block.version = 1 THEN p_block.created_by END);
  v_author text := CASE WHEN p_block.deleted_at IS NULL THEN v_member END; -- else updated_by is who deleted it
  v_text jsonb;
BEGIN
  IF p_block.type <> 'doc' OR v_member IS NULL THEN RETURN; END IF;
  BEGIN
    v_text := p_block.content::jsonb;
  EXCEPTION WHEN others THEN
    RETURN; -- no document: there is nothing that the history could show
  END;
  IF v_text IS NOT DISTINCT FROM
     (SELECT content FROM page_versions
       WHERE page_id = p_block.page_id AND COALESCE(content_hash, '') NOT LIKE 'asked:%' -- section 41
       ORDER BY created_at DESC, id DESC LIMIT 1) THEN
    RETURN;
  END IF;
  PERFORM public.share_check_history(p_block.page_id);
  INSERT INTO page_versions (id, workspace_id, page_id, author_user_id, author_kind, reason, title, icon, content, content_hash, created_at)
  SELECT gen_random_uuid()::text, p.workspace_id, p.id, v_author, CASE WHEN v_author IS NULL THEN 'system' ELSE 'user' END,
         'edit', p.title, p.icon, v_text, 'replaced', clock_timestamp()
    FROM pages p WHERE p.id = p_block.page_id;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.share_keep_member_text(blocks) FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.share_upsert_block(
  p_token text, p_block_id text, p_parent_id text, p_position text,
  p_type text, p_content text, p_props jsonb
) RETURNS SETOF blocks
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_base integer := NULLIF(current_setting('app.share_base_version', true), '')::integer;
  v_page_id text; v_perm text; v_page pages%ROWTYPE; v_old blocks%ROWTYPE; v_stored integer; v_id text;
  v_old_json jsonb; v_new_json jsonb; v_latest page_versions%ROWTYPE; v_member text; v_now timestamptz;
  v_keep boolean; v_join boolean;
  v_hash text := 'share:' || encode(sha256(convert_to(COALESCE(current_setting('app.share_writer', true), ''), 'UTF8')), 'hex');
BEGIN
  SELECT page_id, permission INTO v_page_id, v_perm
    FROM page_shares
   WHERE token = p_token
     AND (expires_at IS NULL OR expires_at > (now() AT TIME ZONE 'UTC'));
  IF v_page_id IS NULL THEN RAISE EXCEPTION 'invalid share' USING ERRCODE = 'P0002'; END IF;
  IF v_perm <> 'edit' THEN RAISE EXCEPTION 'read-only share' USING ERRCODE = '42501'; END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(v_page_id, 0));
  PERFORM public.lock_page_for_block_write(v_page_id); -- one global lock order (section 30)

  SELECT * INTO v_page FROM pages WHERE id = v_page_id AND deleted_at IS NULL;
  IF v_page.id IS NULL THEN RAISE EXCEPTION 'invalid share' USING ERRCODE = 'P0002'; END IF;
  SELECT * INTO v_old FROM blocks WHERE id = p_block_id AND page_id = v_page_id AND deleted_at IS NULL;
  IF v_old.type = 'doc' AND p_type <> 'doc' THEN
    RAISE EXCEPTION 'cannot change type of doc block via share' USING ERRCODE = '22023';
  END IF;
  IF p_type IS NULL OR NOT (p_type = ANY(ARRAY[
    'doc',
    'text',
    'paragraph',
    'heading',
    'heading_1',
    'heading_2',
    'heading_3',
    'heading_4',
    'bulleted_list',
    'numbered_list',
    'todo',
    'quote',
    'callout',
    'code',
    'divider',
    'toggle'
  ]::text[])) THEN
    RAISE EXCEPTION 'unsupported block type for shared edit' USING ERRCODE = '22023';
  END IF;

  IF p_type = 'doc' AND v_base IS NOT NULL THEN
    SELECT version INTO v_stored FROM blocks
     WHERE page_id = v_page_id AND type = 'doc' AND deleted_at IS NULL AND (v_base = 0 OR id = p_block_id)
     LIMIT 1;
    IF COALESCE(v_stored, 0) <> v_base THEN
      RAISE EXCEPTION 'the page has changed' USING ERRCODE = 'WH409';
    END IF;
  END IF;

  v_id := v_old.id;
  IF (v_id IS NULL AND p_type <> 'doc')
     OR (p_type = 'doc' AND v_old.type IS DISTINCT FROM 'doc'
         AND EXISTS (SELECT 1 FROM blocks WHERE page_id = v_page_id AND type = 'doc' AND deleted_at IS NULL)) THEN
    RAISE EXCEPTION 'a public link adds nothing to this page' USING ERRCODE = 'WH409';
  END IF;
  IF v_id IS NULL THEN
    PERFORM public.share_check_history(v_page_id); -- here for every entry of this save, so that none is written before
    SELECT id INTO v_id FROM blocks
     WHERE page_id = v_page_id AND type = 'doc' AND (id = p_block_id OR created_by IS NULL)
     ORDER BY (id = p_block_id) DESC, deleted_at DESC LIMIT 1;
    PERFORM public.share_keep_member_text(b) FROM blocks b WHERE b.id = v_id;
  END IF;

  IF p_type = 'doc' AND v_old.content IS DISTINCT FROM p_content THEN
    v_member := COALESCE(v_old.updated_by, CASE WHEN v_old.version = 1 THEN v_old.created_by END); -- as in section 37
    v_now := clock_timestamp(); -- not now(): this may have waited for another save, whose entry comes first
    BEGIN
      v_old_json := v_old.content::jsonb;
    EXCEPTION WHEN others THEN
      v_old_json := NULL; -- no document: there is nothing that the history could show
    END;
    BEGIN
      v_new_json := p_content::jsonb;
    EXCEPTION WHEN others THEN
      v_new_json := NULL;
    END;
    SELECT * INTO v_latest FROM page_versions
     WHERE page_id = v_page_id AND COALESCE(content_hash, '') NOT LIKE 'asked:%' -- section 41
     ORDER BY created_at DESC, id DESC LIMIT 1;
    v_keep := v_old_json IS NOT NULL AND v_latest.content IS DISTINCT FROM v_old_json;
    v_join := v_latest.content_hash = v_hash AND v_latest.content IS NOT DISTINCT FROM v_old_json
              AND COALESCE(v_latest.merged_at, v_latest.created_at) >= v_now - interval '2 minutes'
              AND v_latest.created_at > v_now - interval '5 minutes';
    IF v_keep OR (v_old.id IS NOT NULL AND v_new_json IS NOT NULL AND v_join IS NOT TRUE) THEN
      PERFORM public.share_check_history(v_page_id);
    END IF;
    IF v_keep THEN
      INSERT INTO page_versions (id, workspace_id, page_id, author_user_id, author_kind, reason, title, icon, content, content_hash, created_at)
      VALUES (gen_random_uuid()::text, v_page.workspace_id, v_page_id, v_member,
              CASE WHEN v_member IS NULL THEN 'system' ELSE 'user' END,
              'edit', v_page.title, v_page.icon, v_old_json, 'replaced', v_now - interval '1 millisecond');
    END IF;
    IF v_new_json IS NOT NULL THEN
      IF v_join THEN
        UPDATE page_versions
           SET content = v_new_json, title = v_page.title, icon = v_page.icon, merged_at = v_now
         WHERE id = v_latest.id;
      ELSE
        INSERT INTO page_versions (id, workspace_id, page_id, author_user_id, author_kind, reason, title, icon, content, content_hash, created_at)
        VALUES (gen_random_uuid()::text, v_page.workspace_id, v_page_id, NULL, 'system',
                'edit', v_page.title, v_page.icon, v_new_json, v_hash, v_now);
      END IF;
    END IF;
  END IF;

  IF v_id IS NULL THEN
    RETURN QUERY
      INSERT INTO blocks (id, page_id, workspace_id, parent_id, position, type, content, props, updated_by, created_at, updated_at)
      VALUES (gen_random_uuid()::text, v_page_id, v_page.workspace_id, p_parent_id, p_position, p_type, p_content, '{}'::jsonb, NULL,
              (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'))
      RETURNING *;
  ELSE
    RETURN QUERY
      UPDATE blocks
         SET parent_id = p_parent_id, position = p_position, type = p_type, content = p_content, props = '{}'::jsonb,
             version = version + 1, updated_at = (now() AT TIME ZONE 'UTC'), updated_by = NULL, deleted_at = NULL
       WHERE id = v_id
      RETURNING *;
  END IF;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.share_upsert_block(text, text, text, text, text, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.share_upsert_block(text, text, text, text, text, text, jsonb) TO notion_test_user;

-- 39) A live save never goes into the entry of a visitor (2026-12-22). collab_materialise_doc joined the saves of five
-- minutes into the latest entry, whoever had written that. After a save through a public link the words of the member stood
-- there without a name, and a visitor's words that the member had replaced stood nowhere. Now an entry of a link (its hash
-- begins with share:, section 38) stays as it is and the member's words get their own; when a live save changes nothing in
-- the visitor's text, there is no entry at all. The time of an entry is now(): the column has a time zone, and what was
-- there before is the same only while the session's time zone is UTC, as on the servers. (Section 38 needs clock_timestamp();
-- here a save that has waited for a visitor's finds another version and writes nothing.)
-- For how long an entry takes saves: see merge_page_version in section 10. Nothing else differs from the definition in section 27.
CREATE OR REPLACE FUNCTION public.collab_materialise_doc(
  p_page_id          text,
  p_doc              text,
  p_expected_version integer,
  p_actor_id         text
)
RETURNS TABLE (
  block_id    text,
  version     integer,
  conflict    boolean,
  actor_valid boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_ws                text;
  v_title             text;
  v_icon              text;
  v_actor             text := NULL;
  v_actor_valid       boolean := false;
  v_has_recent_editor boolean := false;
  v_candidate_uid     text;
  v_prev_user         text;
  v_block_id          text;
  v_old_content       text;
  v_old_version       integer;
  v_new_version       integer;
  v_content_json      jsonb;
  v_content_hash      text;
  v_latest_pv_id      text;
  v_latest_reason     text;
  v_latest_hash       text;
  v_latest_at         timestamptz;
  v_old_json          jsonb;
  v_latest_is_current boolean;
  v_recent_audit      text;
BEGIN
  IF p_page_id IS NULL OR p_doc IS NULL OR p_expected_version IS NULL THEN
    RAISE EXCEPTION 'null argument not allowed' USING ERRCODE = '22004';
  END IF;
  IF octet_length(p_doc) > 8388608 THEN
    RAISE EXCEPTION 'doc exceeds 8 MB limit' USING ERRCODE = '22023';
  END IF;

  BEGIN
    v_content_json := p_doc::jsonb;
  EXCEPTION WHEN others THEN
    RAISE EXCEPTION 'invalid doc JSON' USING ERRCODE = '22P02';
  END;
  IF v_content_json IS NULL
     OR jsonb_typeof(v_content_json) <> 'object'
     OR COALESCE(v_content_json->>'type', '') <> 'doc' THEN
    RAISE EXCEPTION 'doc root must have type=doc' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_page_id, 0));
  PERFORM public.lock_page_for_block_write(p_page_id); -- one global lock order (section 30)

  SELECT p.workspace_id, p.title, p.icon
    INTO v_ws, v_title, v_icon
    FROM public.pages p
   WHERE p.id = p_page_id
     AND p.deleted_at IS NULL;

  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'page not found' USING ERRCODE = 'P0002';
  END IF;

  SELECT b.id, b.content, b.version
    INTO v_block_id, v_old_content, v_old_version
    FROM public.blocks b
   WHERE b.page_id = p_page_id
     AND b.type = 'doc'
     AND b.deleted_at IS NULL
   ORDER BY b.position ASC
   LIMIT 1
   FOR UPDATE;

  IF p_actor_id IS NOT NULL THEN
    IF p_actor_id <> '' THEN
      v_prev_user := current_setting('app.user_id', true);
      PERFORM set_config('app.user_id', p_actor_id, true);
      SELECT EXISTS (
        SELECT 1
          FROM public.users u
          JOIN public.workspace_members wm ON wm.user_id = u.id AND wm.workspace_id = v_ws
         WHERE u.id = p_actor_id
           AND u.disabled_at IS NULL
           AND wm.role IN ('owner', 'admin', 'editor')
           AND public.can_write_page_by_id(p_page_id)
      ) OR EXISTS (
        -- Guests (block 27): an 'editor' guest grant on THIS page (and the page not locked).
        SELECT 1 FROM public.users u
         WHERE u.id = p_actor_id
           AND u.disabled_at IS NULL
           AND public.can_guest_edit_page_content(p_page_id, v_ws)
      ) INTO v_actor_valid;
      PERFORM set_config('app.user_id', COALESCE(v_prev_user, ''), true);
      IF v_actor_valid THEN
        v_actor := p_actor_id;
      END IF;
    END IF;

    IF NOT v_actor_valid THEN
      v_prev_user := current_setting('app.user_id', true);
      FOR v_candidate_uid IN
        SELECT DISTINCT uid FROM (
          SELECT b.updated_by AS uid
            FROM public.blocks b
           WHERE b.page_id = p_page_id
             AND b.type = 'doc'
             AND b.deleted_at IS NULL
             AND b.updated_by IS NOT NULL
          UNION ALL
          SELECT pv.author_user_id AS uid
            FROM public.page_versions pv
           WHERE pv.page_id = p_page_id
             AND pv.author_kind = 'user'
             AND pv.author_user_id IS NOT NULL
             AND pv.created_at >= now() - interval '24 hours'
        ) sub
      LOOP
        PERFORM set_config('app.user_id', v_candidate_uid, true);
        IF EXISTS (
          SELECT 1
            FROM public.users u
            JOIN public.workspace_members wm ON wm.user_id = u.id AND wm.workspace_id = v_ws
           WHERE u.id = v_candidate_uid
             AND u.disabled_at IS NULL
             AND wm.role IN ('owner', 'admin', 'editor')
             AND public.can_write_page_by_id(p_page_id)
        ) OR EXISTS (
          SELECT 1 FROM public.users u
           WHERE u.id = v_candidate_uid
             AND u.disabled_at IS NULL
             AND public.can_guest_edit_page_content(p_page_id, v_ws)
        ) THEN
          v_has_recent_editor := true;
          EXIT;
        END IF;
      END LOOP;
      PERFORM set_config('app.user_id', COALESCE(v_prev_user, ''), true);

      IF NOT v_has_recent_editor THEN
        RETURN QUERY SELECT v_block_id, COALESCE(v_old_version, 0), true, false;
        RETURN;
      END IF;
    END IF;
  END IF;

  IF v_block_id IS NOT NULL THEN
    IF v_old_version IS DISTINCT FROM p_expected_version THEN
      RETURN QUERY SELECT v_block_id, v_old_version, true, v_actor_valid;
      RETURN;
    END IF;

    v_new_version := v_old_version + 1;
    UPDATE public.blocks
       SET content    = p_doc,
           updated_by = v_actor,
           updated_at = (now() AT TIME ZONE 'UTC'),
           version    = v_new_version
     WHERE id = v_block_id;
  ELSE
    IF p_expected_version IS DISTINCT FROM 0 THEN
      RETURN QUERY SELECT NULL::text, 0, true, v_actor_valid;
      RETURN;
    END IF;

    v_block_id := gen_random_uuid()::text;
    v_new_version := 1;
    INSERT INTO public.blocks (
      id, page_id, workspace_id, parent_id, position, type, content, props,
      created_by, updated_by, created_at, updated_at, version
    ) VALUES (
      v_block_id, p_page_id, v_ws, NULL, 'V', 'doc', p_doc, '{}'::jsonb,
      v_actor, v_actor, (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'), 1
    );
  END IF;

  v_content_hash := encode(
    sha256(convert_to(
      json_build_object(
        'title', COALESCE(v_title, ''),
        'icon', v_icon,
        'content', v_content_json
      )::text,
      'UTF8'
    )),
    'hex'
  );

  -- An entry is merged into only while it holds exactly the document this save replaces. After a write that left no
  -- entry (a public share link, a deleted document) the latest one is the only copy of what was there before.
  BEGIN
    v_old_json := v_old_content::jsonb;
  EXCEPTION WHEN others THEN
    v_old_json := NULL;
  END;

  SELECT pv.id, pv.reason, pv.content_hash, pv.created_at,
         pv.content IS NOT DISTINCT FROM v_old_json
    INTO v_latest_pv_id, v_latest_reason, v_latest_hash, v_latest_at, v_latest_is_current
    FROM public.page_versions pv
   WHERE pv.page_id = p_page_id
     AND COALESCE(pv.content_hash, '') NOT LIKE 'asked:%' -- section 41
   ORDER BY pv.created_at DESC, pv.id DESC
   LIMIT 1;

  IF v_latest_pv_id IS NOT NULL AND v_latest_hash = v_content_hash THEN
    NULL; -- identical snapshot: no-op
  ELSIF v_latest_hash LIKE 'share:%' AND v_latest_is_current AND v_old_json = v_content_json THEN
    NULL; -- the visitor's entry holds this text already
  ELSIF v_latest_pv_id IS NOT NULL
    AND v_latest_reason = 'edit'
    AND v_latest_is_current
    AND COALESCE(v_latest_hash, '') NOT LIKE 'share:%'
    AND COALESCE(current_setting('app.history_own_entry', true), '') <> '1'
    AND v_latest_at > clock_timestamp() - interval '5 minutes' THEN
    UPDATE public.page_versions
       SET content      = v_content_json,
           content_hash = v_content_hash,
           title        = v_title,
           icon         = v_icon,
           merged_at    = now()
     WHERE id = v_latest_pv_id;
  ELSE
    INSERT INTO public.page_versions (
      id, workspace_id, page_id, author_user_id, author_kind, reason,
      title, icon, content, content_hash, created_at
    ) VALUES (
      gen_random_uuid()::text, v_ws, p_page_id, v_actor,
      CASE WHEN v_actor IS NULL THEN 'system' ELSE 'user' END,
      'edit', v_title, v_icon, v_content_json, v_content_hash, now()
    );
  END IF;

  IF v_actor IS NOT NULL AND (v_old_content IS DISTINCT FROM p_doc) THEN
    SELECT al.id INTO v_recent_audit
      FROM public.audit_log al
     WHERE al.workspace_id = v_ws
       AND al.target_id = p_page_id
       AND al.action = 'page.content_update'
       AND al.created_at >= (now() AT TIME ZONE 'UTC') - interval '5 minutes'
     LIMIT 1;

    IF v_recent_audit IS NULL THEN
      INSERT INTO public.audit_log (
        id, workspace_id, actor_user_id, actor_kind, action,
        target_type, target_id, meta, created_at
      ) VALUES (
        gen_random_uuid()::text, v_ws, v_actor, 'user', 'page.content_update',
        'page', p_page_id, jsonb_build_object('blockId', v_block_id, 'source', 'collab'),
        (now() AT TIME ZONE 'UTC')
      );
    END IF;
  END IF;

  RETURN QUERY SELECT v_block_id, v_new_version, false, v_actor_valid;
END;
$$;

-- 40) A page that is made private loses its guests (2026-12-22, decided by the owner). Until now a guest kept the page, and
--     an open invite to it stayed good. Members with a grant of their own and public links are not touched here.
--     Two new functions, nothing existing changes: a server that does not know them goes on as before.
--
-- Who has guest access to pages, or an open invite to them: one row for each page and person. Only for the member who
-- created the page and may still write in the workspace: nobody else can make it private. Pages in the trash count, too:
-- they move with the page they are under. The e-mail address of an invite is masked by the API before it leaves the server.
CREATE OR REPLACE FUNCTION public.guests_on_my_pages(p_workspace_id text, p_page_ids text[])
RETURNS TABLE (page_id text, user_id text, name text, invite_id text, email text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH mine AS (
    SELECT p.id
      FROM public.pages p
     WHERE p.id = ANY(p_page_ids)
       AND p.workspace_id = p_workspace_id
       AND p.created_by = current_setting('app.user_id', true)
       AND (SELECT public.can_write_content(p_workspace_id)) -- asked once, not for every page
  )
  SELECT pp.page_id, pp.user_id, u.name, NULL::text, NULL::text
    FROM mine
    JOIN public.page_permissions pp ON pp.page_id = mine.id
    JOIN public.users u ON u.id = pp.user_id
   WHERE NOT public.is_workspace_member(p_workspace_id, pp.user_id)
  UNION ALL
  SELECT i.page_id, NULL::text, NULL::text, i.id, lower(btrim(i.email))
    FROM mine
    JOIN public.invites i ON i.page_id = mine.id
   WHERE i.kind = 'guest'
     AND i.accepted_at IS NULL
     AND i.declined_at IS NULL
     AND i.expires_at > (now() AT TIME ZONE 'UTC');
$$;
REVOKE EXECUTE ON FUNCTION public.guests_on_my_pages(text, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.guests_on_my_pages(text, text[]) TO notion_test_user;

-- Takes them off the pages of that list that are private, in the transaction that made them private, and says who it was.
-- Lock order of 27.2: the cap lock (the API takes it before the page locks, here it is held already), then the persons in
-- one fixed order. Whoever accepts an invite, invites or adds a guest meanwhile waits for the cap lock: an acceptance then
-- finds its invite gone, and one that came first is seen here. Not tied to app.guests_enabled: with guests switched off
-- the grants would only come back when they are switched on again.
CREATE OR REPLACE FUNCTION public.remove_guests_from_private_pages(p_workspace_id text, p_page_ids text[])
RETURNS TABLE (page_id text, user_id text, name text, invite_id text, email text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_ids    text[];
  v_found  jsonb;
  v_person text;
BEGIN
  PERFORM public.guest_cap_lock(p_workspace_id);
  SELECT array_agg(p.id) INTO v_ids FROM public.pages p WHERE p.id = ANY(p_page_ids) AND p.visibility = 'private';
  -- Read once, a move can have 10,000 pages. From here on somebody can only be taken away, and then the DELETE finds nothing.
  SELECT COALESCE(jsonb_agg(to_jsonb(g)), '[]') INTO v_found FROM public.guests_on_my_pages(p_workspace_id, v_ids) g;
  FOR v_person IN
    SELECT DISTINCT COALESCE(g.user_id, 'email:' || g.email) COLLATE "C" AS person
      FROM jsonb_to_recordset(v_found) AS g(user_id text, email text)
     ORDER BY person
  LOOP
    PERFORM public.guest_lock(p_workspace_id, v_person);
  END LOOP;
  RETURN QUERY
    WITH gone AS (
      DELETE FROM public.page_permissions pp
       USING jsonb_to_recordset(v_found) AS g(page_id text, user_id text, name text)
       WHERE pp.page_id = g.page_id AND pp.user_id = g.user_id
      RETURNING pp.page_id, pp.user_id, g.name
    )
    SELECT gone.page_id, gone.user_id, gone.name, NULL::text, NULL::text FROM gone;
  RETURN QUERY
    WITH gone AS (
      DELETE FROM public.invites i
       USING jsonb_to_recordset(v_found) AS g(invite_id text, email text)
       WHERE i.id = g.invite_id
      RETURNING i.page_id, i.id, g.email
    )
    SELECT gone.page_id, NULL::text, NULL::text, gone.id, gone.email FROM gone;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.remove_guests_from_private_pages(text, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.remove_guests_from_private_pages(text, text[]) TO notion_test_user;

-- 41) The words of somebody whose save was refused (2026-12-23). A save is refused when somebody else has changed the page,
-- or is live on it, and the person is asked, or waits. Until now their words were only on their own screen meanwhile, and gone
-- when the tab was closed. Now they are an entry of the page history, one for each question: the browser names its question
-- with a random id, and what is typed while it is open brings that entry up to date. The page and its document are not
-- touched. Used by apps/api/src/blocks/keep-refused.ts. Expand-only.
--   * The mark is made here, from the caller and the id, so nobody can reach the entry of somebody else.
--   * 'asked:' in front of content_hash keeps every other save out of the entry, as 'share:' does for visitors. What a live
--     save or a public link does with the newest entry goes by the newest one without this mark: such an entry can still
--     change, so it is no copy of what the page held, also when it has exactly that text.
CREATE OR REPLACE FUNCTION public.asked_mark(p_question text) RETURNS text
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT 'asked:' || encode(sha256(convert_to(current_setting('app.user_id', true) || ':' || p_question, 'UTF8')), 'hex');
$$;
REVOKE EXECUTE ON FUNCTION public.asked_mark(text) FROM PUBLIC;

-- True when the words are safe: in the entry of this question, on the page, or in another entry that nobody writes into any
-- more. False when this person has filled the history of this page for today, see share_check_history for the numbers.
CREATE OR REPLACE FUNCTION public.keep_refused_text(p_page_id text, p_doc text, p_question text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller  text := current_setting('app.user_id', true);
  v_mark    text := public.asked_mark(p_question);
  v_page    public.pages%ROWTYPE;
  v_content jsonb;
  v_own     text;
  v_entries integer;
  v_bytes   bigint;
  v_now     timestamptz;
BEGIN
  IF COALESCE(p_question, '') !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' OR p_doc IS NULL OR octet_length(p_doc) > 8388608 THEN
    RAISE EXCEPTION 'invalid text or question' USING ERRCODE = '22023';
  END IF;
  v_content := p_doc::jsonb;
  IF COALESCE(v_content->>'type', '') <> 'doc' THEN
    RAISE EXCEPTION 'doc root must have type=doc' USING ERRCODE = '22023';
  END IF;

  -- The lock of every save of this page. What the caller may do is looked up after it, as it is now.
  PERFORM public.guest_page_doc_lock(p_page_id);
  SELECT * INTO v_page FROM public.pages p WHERE p.id = p_page_id AND p.deleted_at IS NULL;
  IF v_page.id IS NULL THEN
    RAISE EXCEPTION 'page not found' USING ERRCODE = 'P0002';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.users u
     WHERE u.id = v_caller
       AND u.disabled_at IS NULL
       AND (
         EXISTS (
           SELECT 1 FROM public.workspace_members wm
            WHERE wm.user_id = u.id AND wm.workspace_id = v_page.workspace_id
              AND wm.role IN ('owner', 'admin', 'editor')
              AND public.can_write_page_by_id(p_page_id)
         )
         OR public.can_guest_edit_page_content(p_page_id, v_page.workspace_id)
       )
  ) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  -- As guest_clean_doc_guard for the document itself: a restore would only be refused later.
  IF current_setting('app.guests_enabled', true) = 'on'
     AND public.doc_has_guest_unsafe_nodes(p_doc)
     AND public.page_has_guest_access(p_page_id) THEN
    RAISE EXCEPTION 'guest_clean_doc' USING ERRCODE = '22023';
  END IF;

  v_now := clock_timestamp();
  SELECT pv.id INTO v_own
    FROM public.page_versions pv
   WHERE pv.page_id = p_page_id
     AND pv.created_at > v_now - interval '24 hours'
     AND pv.author_user_id = v_caller
     AND pv.content_hash = v_mark
   LIMIT 1;

  IF v_own IS NULL THEN
    IF EXISTS (
      SELECT 1 FROM (
        SELECT b.content FROM public.blocks b
         WHERE b.page_id = p_page_id AND b.type = 'doc' AND b.deleted_at IS NULL
         ORDER BY b.position LIMIT 1
      ) shown WHERE shown.content = p_doc
    ) OR EXISTS (
      SELECT 1 FROM (
        SELECT pv.content FROM public.page_versions pv
         WHERE pv.page_id = p_page_id AND COALESCE(pv.content_hash, '') NOT SIMILAR TO '(asked|share):%'
         ORDER BY pv.created_at DESC, pv.id DESC LIMIT 5
      ) latest WHERE latest.content = v_content
    ) THEN
      RETURN true;
    END IF;
  END IF;

  -- pg_column_size is the size on the disk, and reads no long text for it.
  SELECT count(*), COALESCE(sum(pg_column_size(pv.content)), 0) INTO v_entries, v_bytes
    FROM public.page_versions pv
   WHERE pv.page_id = p_page_id
     AND pv.created_at > v_now - interval '24 hours'
     AND pv.author_user_id = v_caller
     AND pv.content_hash LIKE 'asked:%'
     AND pv.id IS DISTINCT FROM v_own;
  IF v_entries >= 2000 OR v_bytes >= 50000000 THEN
    RETURN false;
  END IF;

  IF v_own IS NOT NULL THEN
    UPDATE public.page_versions
       SET title = v_page.title, icon = v_page.icon, content = v_content, merged_at = v_now
     WHERE id = v_own;
  ELSE
    INSERT INTO public.page_versions (
      id, workspace_id, page_id, author_user_id, author_kind, reason, title, icon, content, content_hash, created_at
    ) VALUES (
      gen_random_uuid()::text, v_page.workspace_id, p_page_id, v_caller, 'user', 'edit',
      v_page.title, v_page.icon, v_content, v_mark, v_now
    );
  END IF;
  RETURN true;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.keep_refused_text(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.keep_refused_text(text, text, text) TO notion_test_user;

-- The save got through after all ("Keep mine", above all): the entry of the question goes when the newest entry of the page
-- holds exactly the same text, so that the history does not show it twice.
CREATE OR REPLACE FUNCTION public.drop_kept_copy(p_page_id text, p_question text) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  DELETE FROM public.page_versions pv
   WHERE pv.page_id = p_page_id
     AND pv.created_at > clock_timestamp() - interval '24 hours'
     AND pv.author_user_id = current_setting('app.user_id', true)
     AND pv.content_hash = public.asked_mark(p_question)
     AND pv.content = (
       SELECT newest.content FROM public.page_versions newest
        WHERE newest.page_id = p_page_id AND COALESCE(newest.content_hash, '') NOT LIKE 'asked:%'
        ORDER BY newest.created_at DESC, newest.id DESC LIMIT 1
     );
$$;
REVOKE EXECUTE ON FUNCTION public.drop_kept_copy(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.drop_kept_copy(text, text) TO notion_test_user;

-- 42) The rows of a table go with the page of the table (2026-12-30). A row is a page of its own and takes over the
--     visibility of its table, but a grant counted only for the one page it was given on. So whoever got a private table
--     shared saw it empty, the owner did not see the rows such a person added, and that person kept those rows after the
--     sharing had ended. Now, for a row that is shared the way its table is (same visibility, same teamspace):
--       * a grant on the table's page counts for the row, too, with the same level, unless the person has one on the row;
--       * a private row in a private table belongs to the owner of the table, not to whoever added it.
--     A row with another visibility than its table keeps its own rules. Nothing here reaches the page above a table, its
--     neighbours or the sub-pages of a row, and tables stay closed to guests (guest_grant_role_for is not touched).
--     Only functions and policies: no table changes, no data is written, no signature changes. The functions repeat their
--     last definition above with these two rules in it. Rollback: apply the rls.sql of the release before, whose
--     definitions take the place of these; then nothing uses page_owner, row_grant_role and my_row_grant_role any more
--     and they can be dropped.

-- Who counts as the creator of a page: for a private row of a private table the creator of the table's page. NULL, which is
-- nobody, when the table is gone.
CREATE OR REPLACE FUNCTION public.page_owner(p_database_id text, p_visibility text, p_created_by text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT CASE WHEN p_database_id IS NULL OR p_visibility <> 'private' THEN p_created_by ELSE (
    SELECT CASE WHEN host.visibility = 'private' THEN host.created_by ELSE p_created_by END
      FROM public.databases d
      JOIN public.pages host ON host.id = d.page_id
     WHERE d.id = p_database_id
  ) END;
$$;

-- The grant of a member that counts for a page: one on the page itself or else, for a row that is shared the way its table
-- is, one on the table's page. The row's own wins, also when it is the lower one: that is a limit set on purpose. It takes the columns of the page because a policy also asks about a row that is just being added,
-- which no function can look up yet. Internal (no EXECUTE for runtime roles): it takes any user id.
CREATE OR REPLACE FUNCTION public.row_grant_role(
  p_user_id text, p_page_id text, p_workspace_id text, p_database_id text, p_visibility text, p_teamspace_id text
) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT pp.role
    FROM public.page_permissions pp
   WHERE pp.user_id = p_user_id
     AND pp.page_id = ANY (ARRAY[p_page_id, (
       SELECT host.id
         FROM public.databases d
         JOIN public.pages host ON host.id = d.page_id
        WHERE d.id = p_database_id
          AND host.workspace_id = p_workspace_id
          AND host.visibility = p_visibility
          AND host.teamspace_id IS NOT DISTINCT FROM p_teamspace_id
     )])
     AND EXISTS (
       SELECT 1 FROM public.workspace_members wm
        WHERE wm.workspace_id = p_workspace_id AND wm.user_id = p_user_id
     )
   ORDER BY pp.page_id = p_page_id DESC
   LIMIT 1;
$$;

-- The caller's own, for the policies on pages.
CREATE OR REPLACE FUNCTION public.my_row_grant_role(
  p_page_id text, p_workspace_id text, p_database_id text, p_visibility text, p_teamspace_id text
) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT public.row_grant_role(
    current_setting('app.user_id', true), p_page_id, p_workspace_id, p_database_id, p_visibility, p_teamspace_id);
$$;

CREATE OR REPLACE FUNCTION public.page_grant_role(p_page_id text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT public.my_row_grant_role(p.id, p.workspace_id, p.database_id, p.visibility, p.teamspace_id)
    FROM public.pages p
   WHERE p.id = p_page_id;
$$;

REVOKE EXECUTE ON FUNCTION public.page_owner(text, text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.row_grant_role(text, text, text, text, text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.my_row_grant_role(text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.page_owner(text, text, text) TO notion_test_user;
GRANT EXECUTE ON FUNCTION public.my_row_grant_role(text, text, text, text, text) TO notion_test_user;

DROP POLICY IF EXISTS page_select ON pages;
DROP POLICY IF EXISTS page_insert ON pages;
DROP POLICY IF EXISTS page_update ON pages;
DROP POLICY IF EXISTS page_delete ON pages;
CREATE POLICY page_select ON pages FOR SELECT
  USING (
    public.can_read_page(workspace_id, teamspace_id, visibility, public.page_owner(database_id, visibility, created_by))
    OR public.my_row_grant_role(id, workspace_id, database_id, visibility, teamspace_id) IS NOT NULL
  );
CREATE POLICY page_insert ON pages FOR INSERT
  WITH CHECK (
    public.can_write_page(workspace_id, teamspace_id, visibility, public.page_owner(database_id, visibility, created_by))
    OR (public.my_row_grant_role(id, workspace_id, database_id, visibility, teamspace_id) = 'editor'
        AND public.can_write_content(workspace_id))
  );
CREATE POLICY page_update ON pages FOR UPDATE
  USING (
    public.can_write_page(workspace_id, teamspace_id, visibility, public.page_owner(database_id, visibility, created_by))
    OR (public.my_row_grant_role(id, workspace_id, database_id, visibility, teamspace_id) = 'editor'
        AND public.can_write_content(workspace_id))
  )
  WITH CHECK (
    public.can_write_page(workspace_id, teamspace_id, visibility, public.page_owner(database_id, visibility, created_by))
    OR (public.my_row_grant_role(id, workspace_id, database_id, visibility, teamspace_id) = 'editor'
        AND public.can_write_content(workspace_id))
  );
CREATE POLICY page_delete ON pages FOR DELETE
  USING (public.can_write_page(workspace_id, teamspace_id, visibility, public.page_owner(database_id, visibility, created_by)));

CREATE OR REPLACE FUNCTION public.can_read_page_by_id(p_page_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.pages p
    WHERE p.id = p_page_id
      AND (
        public.can_read_page(p.workspace_id, p.teamspace_id, p.visibility, public.page_owner(p.database_id, p.visibility, p.created_by))
        OR public.page_grant_role(p_page_id) IS NOT NULL
      )
  );
$$;

CREATE OR REPLACE FUNCTION public.can_read_page_in_workspace(p_page_id text, p_workspace_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.pages p
    WHERE p.id = p_page_id
      AND p.workspace_id = p_workspace_id
      AND (
        public.can_read_page(p.workspace_id, p.teamspace_id, p.visibility, public.page_owner(p.database_id, p.visibility, p.created_by))
        OR public.page_grant_role(p_page_id) IS NOT NULL
      )
  );
$$;

CREATE OR REPLACE FUNCTION public.can_write_page_by_id(p_page_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.pages p
    WHERE p.id = p_page_id
      AND (
        public.can_write_page(p.workspace_id, p.teamspace_id, p.visibility, public.page_owner(p.database_id, p.visibility, p.created_by))
        OR (
          public.page_grant_role(p_page_id) = 'editor'
          AND public.can_write_content(p.workspace_id)
        )
      )
      -- Stream S3: a locked page is writable only by owner/admin.
      AND NOT (
        p.locked
        AND COALESCE((
          SELECT m.role::text FROM public.workspace_members m
          WHERE m.workspace_id = p.workspace_id
            AND m.user_id = current_setting('app.user_id', true)
        ), '') NOT IN ('owner', 'admin')
      )
  );
$$;

CREATE OR REPLACE FUNCTION public.can_write_page_in_workspace(p_page_id text, p_workspace_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.pages p
    WHERE p.id = p_page_id
      AND p.workspace_id = p_workspace_id
      AND (
        public.can_write_page(p.workspace_id, p.teamspace_id, p.visibility, public.page_owner(p.database_id, p.visibility, p.created_by))
        OR (
          public.page_grant_role(p_page_id) = 'editor'
          AND public.can_write_content(p.workspace_id)
        )
      )
      -- Stream S3: a locked page is writable only by owner/admin.
      AND NOT (
        p.locked
        AND COALESCE((
          SELECT m.role::text FROM public.workspace_members m
          WHERE m.workspace_id = p.workspace_id
            AND m.user_id = current_setting('app.user_id', true)
        ), '') NOT IN ('owner', 'admin')
      )
  );
$$;

-- Which pages a writer locks first (section 29 and 30): without this rule the owner's writes to a row that somebody else
-- added would go on without the lock of that row.
CREATE OR REPLACE FUNCTION public.can_write_database_rows(p_page_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.pages p
    WHERE p.id = p_page_id
      AND (
        public.can_write_page(p.workspace_id, p.teamspace_id, p.visibility, public.page_owner(p.database_id, p.visibility, p.created_by))
        OR (
          public.page_grant_role(p_page_id) = 'editor'
          AND public.can_write_content(p.workspace_id)
        )
      )
  );
$$;

CREATE OR REPLACE FUNCTION public.can_comment_on_page(p_workspace_id text, p_page_id text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.pages p
    WHERE p.id = p_page_id
      AND p.workspace_id = p_workspace_id
      AND public.can_read_page(p.workspace_id, p.teamspace_id, p.visibility, public.page_owner(p.database_id, p.visibility, p.created_by))
      AND public.can_comment(p_workspace_id)
      AND CASE p.visibility
        WHEN 'teamspace' THEN
          public.can_manage_members(p_workspace_id)
          OR COALESCE(public.my_teamspace_role(p.teamspace_id) IN ('owner', 'editor', 'commenter'), false)
        ELSE
          true
      END
  )
  OR (
    public.can_comment(p_workspace_id)
    AND public.page_grant_role(p_page_id) IN ('commenter', 'editor')
  );
$$;

CREATE OR REPLACE FUNCTION public.readable_row_values(p_database_id text, p_property_ids text[], p_page_ids text[] DEFAULT NULL)
RETURNS TABLE (page_id text, property_id text, value jsonb)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH readable AS MATERIALIZED (
    SELECT p.id, p.workspace_id
      FROM public.pages p
     WHERE p.database_id = p_database_id
       AND (p_page_ids IS NULL OR p.id = ANY (p_page_ids))
       AND (public.can_read_page(p.workspace_id, p.teamspace_id, p.visibility, public.page_owner(p.database_id, p.visibility, p.created_by))
            OR public.page_grant_role(p.id) IS NOT NULL)
  ),
  asked AS MATERIALIZED (
    SELECT dp.id, dp.workspace_id
      FROM public.database_properties dp
      JOIN public.databases d ON d.id = dp.database_id AND d.workspace_id = dp.workspace_id
     WHERE d.id = p_database_id AND dp.id = ANY (p_property_ids)
  )
  SELECT v.page_id, v.property_id, v.value
    FROM readable r
    JOIN asked a ON a.workspace_id = r.workspace_id
    -- One primary-key lookup per cell. IS NOT DISTINCT FROM is "=" for a column that is never null, written so that the
    -- index on workspace_id, which holds every cell of the workspace, cannot be picked for it.
    JOIN public.database_row_values v
      ON v.page_id = r.id AND v.property_id = a.id AND v.workspace_id IS NOT DISTINCT FROM r.workspace_id;
$$;

-- Who may share a page (owner decision 2026-12-30): whoever may edit it without anybody having shared it with them, that is, the
-- owner of a private page, the editors of its teamspace, or the editors of the workspace. "Can edit" that was given to somebody
-- from outside is for editing only.
CREATE OR REPLACE FUNCTION public.can_manage_page_share(p_page_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT public.can_write_page_by_id(p_page_id)
     AND EXISTS (
       SELECT 1 FROM public.pages p
        WHERE p.id = p_page_id
          AND (
            public.can_write_page(p.workspace_id, p.teamspace_id, p.visibility, public.page_owner(p.database_id, p.visibility, p.created_by))
            -- An owner or admin of the workspace who is not in the teamspace may share on what was shared with them, but not
            -- the single rows of a table: such a grant or link would stay when the access to the table ends, and the access
            -- window of the table does not show it. "Can edit" on the row itself is enough for that row.
            OR (
              p.visibility <> 'private'
              AND public.can_manage_members(p.workspace_id)
              AND (
                p.database_id IS NULL
                OR EXISTS (
                  SELECT 1 FROM public.page_permissions pp
                   WHERE pp.page_id = p.id AND pp.user_id = current_setting('app.user_id', true) AND pp.role = 'editor'
                )
              )
            )
          )
     );
$$;

CREATE OR REPLACE FUNCTION public.can_user_read_page_in_workspace(
  p_user_id text,
  p_page_id text,
  p_workspace_id text
) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT public.can_read_page_in_workspace(p_page_id, p_workspace_id)
    AND (
      EXISTS (
        SELECT 1
        FROM public.pages p
        JOIN public.workspace_members wm
          ON wm.workspace_id = p.workspace_id
         AND wm.user_id = p_user_id
        WHERE p.id = p_page_id
          AND p.workspace_id = p_workspace_id
          AND CASE p.visibility
            WHEN 'private' THEN
              public.page_owner(p.database_id, p.visibility, p.created_by) = p_user_id
            WHEN 'teamspace' THEN
              p.teamspace_id IS NOT NULL
              AND EXISTS (
                SELECT 1 FROM public.teamspace_members tm
                WHERE tm.teamspace_id = p.teamspace_id
                  AND tm.user_id = p_user_id
              )
            WHEN 'workspace' THEN
              true
            ELSE
              false
          END
      )
      OR EXISTS (
        SELECT 1 FROM public.pages p
        WHERE p.id = p_page_id
          AND p.workspace_id = p_workspace_id
          AND public.row_grant_role(p_user_id, p.id, p.workspace_id, p.database_id, p.visibility, p.teamspace_id) IS NOT NULL
      )
    );
$$;

CREATE OR REPLACE FUNCTION public.page_mention_candidates(p_page_id text)
RETURNS TABLE (user_id text, name text)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_ws       text;
  v_is_guest boolean;
BEGIN
  -- A page the caller cannot read is refused exactly like a page that does not exist (review pass 1: an empty
  -- list for a guessed page id told a guest the page exists).
  SELECT p.workspace_id INTO v_ws FROM public.pages p WHERE p.id = p_page_id AND p.deleted_at IS NULL;
  IF v_ws IS NULL THEN
    RAISE EXCEPTION 'page not found' USING ERRCODE = 'P0002';
  END IF;
  IF public.can_read_page_in_workspace(p_page_id, v_ws) THEN
    v_is_guest := false;
  ELSIF public.can_guest_read_page(p_page_id, v_ws) THEN
    v_is_guest := true;
  ELSE
    RAISE EXCEPTION 'page not found' USING ERRCODE = 'P0002';
  END IF;
  RETURN QUERY
    SELECT CASE WHEN v_is_guest THEN NULL ELSE c.id END, c.name
      FROM (
        -- Members who can read the page (the same rule as can_user_read_page_in_workspace, without its
        -- caller-is-a-member gate, which a guest caller would never pass).
        SELECT u.id, u.name
          FROM public.workspace_members wm
          JOIN public.users u ON u.id = wm.user_id AND u.disabled_at IS NULL
          JOIN public.pages p ON p.id = p_page_id AND p.workspace_id = wm.workspace_id
         WHERE wm.workspace_id = v_ws
           AND (
             CASE p.visibility
               WHEN 'private' THEN public.page_owner(p.database_id, p.visibility, p.created_by) = u.id
               WHEN 'teamspace' THEN p.teamspace_id IS NOT NULL AND EXISTS (
                 SELECT 1 FROM public.teamspace_members tm WHERE tm.teamspace_id = p.teamspace_id AND tm.user_id = u.id
               )
               WHEN 'workspace' THEN true
               ELSE false
             END
             OR public.row_grant_role(u.id, p.id, p.workspace_id, p.database_id, p.visibility, p.teamspace_id) IS NOT NULL
           )
        UNION
        SELECT u.id, u.name
          FROM public.workspace_guests g
          JOIN public.users u ON u.id = g.user_id AND u.disabled_at IS NULL
         WHERE g.workspace_id = v_ws
           AND public.guest_grant_role_for(u.id, p_page_id, v_ws) IS NOT NULL
      ) c
     ORDER BY c.name, c.id;
END;
$$;

CREATE OR REPLACE FUNCTION public.page_private_scope_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user text := NULLIF(current_setting('app.user_id', true), '');
BEGIN
  IF v_user IS NULL OR (OLD.visibility <> 'private' AND NEW.visibility <> 'private') THEN
    RETURN NEW;
  END IF;
  IF (NEW.visibility IS DISTINCT FROM OLD.visibility
      OR NEW.teamspace_id IS DISTINCT FROM OLD.teamspace_id
      OR (NEW.created_by IS DISTINCT FROM OLD.created_by AND NEW.created_by IS NOT NULL))
     AND public.page_owner(OLD.database_id, OLD.visibility, OLD.created_by) IS DISTINCT FROM v_user
     -- A table and its rows move in one statement: its page may have left "private" just before this row.
     -- For a row that somebody keeps private in a table of another visibility this no longer refuses the table's owner:
     -- there the app does (mayLeaveSpace), and the page policies, which such an owner has no way past without a grant.
     AND NOT EXISTS (
       SELECT 1 FROM public.databases d JOIN public.pages host ON host.id = d.page_id
        WHERE d.id = OLD.database_id AND host.created_by = v_user
     ) THEN
    RAISE EXCEPTION 'private page scope can only be changed by its creator' USING ERRCODE = '42501';
  END IF;
  -- A table that becomes private takes its private rows over (page_owner): not one that somebody else kept to themselves
  -- in it. The mover does not see such a row, so the app cannot refuse this.
  IF NEW.visibility = 'private' AND OLD.visibility <> 'private' AND EXISTS (
    SELECT 1 FROM public.databases d JOIN public.pages r ON r.database_id = d.id
     WHERE d.page_id = OLD.id AND r.visibility = 'private' AND r.created_by IS DISTINCT FROM v_user
  ) THEN
    RAISE EXCEPTION 'a private row of somebody else is in this table' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
