-- Role enforcement helper functions (Stream S2).
-- Policies and role grants are applied by prisma/rls.sql on every deploy.

CREATE OR REPLACE FUNCTION public.my_role(p_workspace_id text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT role::text FROM public.workspace_members
  WHERE workspace_id = p_workspace_id
    AND user_id = current_setting('app.user_id', true)
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.can_write_content(p_workspace_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(public.my_role(p_workspace_id) IN ('owner', 'admin', 'editor'), false);
$$;

CREATE OR REPLACE FUNCTION public.can_manage_members(p_workspace_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(public.my_role(p_workspace_id) IN ('owner', 'admin'), false);
$$;
