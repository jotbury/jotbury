-- Jotbury: how many private pages have guests. Read-only; it prints numbers only, no titles, ids, names or addresses.
--
-- Since 2026-12-22 a page that is made private loses its guests and its open guest invites (the guests design). Pages
-- that were private before keep theirs, and so does a page to which a guest was invited while it was private.
--
-- The last number tells the two apart: on these pages the guest or the invite came first, and the page (or one above it) was
-- made private afterwards, so the rule came too late for them. It is read from the audit log, which goes back 90 days; an
-- older move is not in it, so the number can be too low. Pages in the trash count too, a restore would bring them back.
--
-- Give it the address of a database, as a role that may see every page (its owner). A role that row level security limits
-- gets an error, not a number that is too small. Keep the password out of the address (PGPASSWORD or ~/.pgpass):
--   psql -d <address of the database> -f count-private-guests.sql
-- The transaction is read-only and gives up after 60 seconds.
BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '60s';
SET LOCAL row_security = off;
WITH RECURSIVE has AS MATERIALIZED (
  SELECT p.id AS page, pp.user_id AS person, pp.created_at AS since, false AS invited
    FROM public.page_permissions pp
    JOIN public.pages p ON p.id = pp.page_id
   WHERE p.visibility = 'private'
     AND NOT EXISTS (SELECT 1 FROM public.workspace_members m WHERE m.workspace_id = p.workspace_id AND m.user_id = pp.user_id)
  UNION ALL
  SELECT p.id, lower(btrim(i.email)), i.created_at, true
    FROM public.invites i
    JOIN public.pages p ON p.id = i.page_id
   WHERE p.visibility = 'private' AND i.kind = 'guest' AND i.accepted_at IS NULL AND i.declined_at IS NULL
     AND i.expires_at > now() AT TIME ZONE 'UTC'
), above(page, id) AS (
  -- the page itself, its parents, and for a database row the page showing its database
  SELECT page, page FROM has
  UNION
  SELECT above.page, up.id
    FROM above
    JOIN public.pages p ON p.id = above.id
    LEFT JOIN public.databases d ON d.id = p.database_id
    JOIN public.pages up ON up.id = COALESCE(p.parent_id, d.page_id)
), moved AS (
  SELECT above.page, max(l.created_at) AS at
    FROM above
    JOIN public.audit_log l ON l.target_id = above.id
   WHERE l.action = 'page.move_space' AND l.meta->>'toVisibility' = 'private'
   GROUP BY above.page
)
SELECT count(DISTINCT page) FILTER (WHERE NOT invited) AS pages_with_guests,
       count(DISTINCT person) FILTER (WHERE NOT invited) AS guests,
       count(DISTINCT page) FILTER (WHERE invited) AS pages_with_open_invites,
       count(DISTINCT person) FILTER (WHERE invited) AS open_invites,
       count(DISTINCT page) FILTER (WHERE at > since) AS pages_made_private_afterwards
  FROM has LEFT JOIN moved USING (page);
COMMIT;
