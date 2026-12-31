-- Jotbury: find pages that sit inside themselves (a loop). Read-only; counts and ids only, no titles.
--
-- The page above a page is its parent, or for a database row the page showing its database (a row has no parent). A
-- page on a loop (P holds a database, a row of it has sub-page S, and P was moved under S) has no way up to the top,
-- so it and everything below it are missing from the sidebar. No loop can be made since 2026-12-22 (page_loop_guard in
-- prisma/rls.sql); this finds older ones. Pages in the trash count too: a restore would bring the loop back.
--
-- Run it as a role that row level security does not limit (the owner of the database), or it sees only part of the tree:
--   psql -d <database> -f find-page-loops.sql
-- One row per loop; no rows means no loops. The transaction is read-only and gives up after 60 seconds.
BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '60s';
-- The rows of a database are always looked up by index, one database at a time (see `placed`). Left to choose, PostgreSQL may
-- read every page again for each database, its choice when the statistics of the table are old, and the 60 seconds run out.
SET LOCAL enable_seqscan = off;
WITH RECURSIVE placed(id, workspace_id) AS (
  -- the healthy tree: pages with nothing above them (a parent deleted for good counts as nothing), then all below them
  SELECT p.id, p.workspace_id FROM public.pages p
   WHERE p.database_id IS NULL AND NOT EXISTS (SELECT 1 FROM public.pages a WHERE a.id = p.parent_id)
  UNION
  SELECT below.id, placed.workspace_id
    FROM placed
    CROSS JOIN LATERAL (
      (SELECT p.id FROM public.pages p WHERE p.workspace_id = placed.workspace_id AND p.parent_id = placed.id OFFSET 0)
      UNION ALL
      (SELECT p.id
         FROM (SELECT id FROM public.databases WHERE page_id = placed.id OFFSET 0) d
        CROSS JOIN LATERAL (SELECT id FROM public.pages WHERE database_id = d.id OFFSET 0) p)
    ) below
), lost AS MATERIALIZED (
  SELECT id FROM public.pages EXCEPT SELECT id FROM placed
), climb(id, above) AS (
  -- from every other page, the way up; UNION ends it on a loop
  SELECT id, id FROM lost
  UNION
  SELECT climb.id, COALESCE(p.parent_id, d.page_id)
    FROM climb
    CROSS JOIN LATERAL (SELECT parent_id, database_id FROM public.pages WHERE id = climb.above LIMIT 1) p
    LEFT JOIN LATERAL (SELECT page_id FROM public.databases WHERE id = p.database_id LIMIT 1) d ON true
), loops AS MATERIALIZED (
  -- the way up from a page on a loop is exactly that loop, so its lowest id names it
  SELECT climb.id, min(climb.above COLLATE "C") AS loop_id
    FROM climb
   GROUP BY climb.id
  HAVING bool_or(EXISTS (
    SELECT 1 FROM public.pages p LEFT JOIN public.databases d ON d.id = p.database_id
     WHERE p.id = climb.above AND COALESCE(p.parent_id, d.page_id) = climb.id))
)
SELECT p.workspace_id,
       count(*) FILTER (WHERE l.id IS NOT NULL) AS pages_on_loop,
       array_agg(p.id ORDER BY p.id) FILTER (WHERE l.id IS NOT NULL) AS page_ids,
       count(*) FILTER (WHERE l.id IS NULL) AS pages_cut_off_below,
       count(*) FILTER (WHERE p.deleted_at IS NOT NULL) AS in_trash
  FROM climb
  JOIN loops loop ON loop.id = climb.above AND loop.id = loop.loop_id
  JOIN public.pages p ON p.id = climb.id
  LEFT JOIN loops l ON l.id = p.id
 GROUP BY loop.loop_id, p.workspace_id
 ORDER BY p.workspace_id, loop.loop_id;
COMMIT;
