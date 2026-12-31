import { withIdentity } from '../middleware/auth.ts';
import { NotFoundError } from '../pages/service.ts';

export const MAX_SNIPPET_CHARS = 120;

export interface SearchHit {
  id: string;
  title: string;
  icon: string | null;
  parentId: string | null;
  databaseId: string | null;
  kind: 'page' | 'row';
  snippet: string;
  matchedIn: 'title' | 'body';
}

export interface SearchFilters {
  kind?: 'page' | 'row';
  createdBy?: string;
  teamspaceId?: string;
  editedWithinDays?: number;
}

interface SearchRow {
  id: string;
  title: string;
  icon: string | null;
  parent_id: string | null;
  database_id: string | null;
  body_text: string;
  matched_in: 'title' | 'body';
}

function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, '\\$&');
}

// Build a plain-text snippet of at most maxLen characters around the first match.
// Never wraps the match in markup; the client highlights matches from plain text.
export function buildSnippet(rawText: string, query: string, maxLen: number = MAX_SNIPPET_CHARS): string {
  const text = rawText.replace(/\s+/g, ' ').trim();
  if (!text || maxLen <= 0) return '';
  if (text.length <= maxLen) return text;

  const lowerText = text.toLowerCase();
  const lowerQuery = query.trim().toLowerCase();
  let matchIndex = lowerQuery ? lowerText.indexOf(lowerQuery) : -1;
  let matchLen = lowerQuery.length;

  if (matchIndex === -1 && lowerQuery) {
    const terms = lowerQuery.split(/\s+/).filter(Boolean);
    for (const term of terms) {
      const pos = lowerText.indexOf(term);
      if (pos !== -1) {
        matchIndex = pos;
        matchLen = term.length;
        break;
      }
    }
  }

  if (matchIndex === -1) {
    const sliceLen = Math.max(0, maxLen - 1);
    return text.slice(0, sliceLen).trimEnd() + '…';
  }

  const contextBefore = Math.floor(Math.max(0, maxLen - matchLen) / 3);
  let start = Math.max(0, matchIndex - contextBefore);
  const hasPrefix = start > 0;
  const budgetAfterPrefix = maxLen - (hasPrefix ? 1 : 0);
  let end = Math.min(text.length, start + budgetAfterPrefix);
  if (end < text.length) {
    end = Math.min(text.length, start + Math.max(0, budgetAfterPrefix - 1));
  }
  if (end === text.length && start > 0) {
    start = Math.max(0, end - (maxLen - 1));
  }

  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  const bodyBudget = Math.max(0, maxLen - prefix.length - suffix.length);
  const slice = text.slice(start, start + bodyBudget);
  return `${prefix}${slice}${suffix}`;
}

export async function searchWorkspace(
  userId: string,
  workspaceId: string,
  query: string,
  limit: number,
  filters?: SearchFilters,
): Promise<SearchHit[]> {
  return withIdentity(userId, async (tx) => {
    const ws = await tx.workspace.findFirst({ where: { id: workspaceId }, select: { id: true } });
    if (!ws) throw new NotFoundError();

    const q = query.trim();
    const escaped = escapeLike(q);
    const likePrefix = `${escaped}%`;
    const likeContains = `%${escaped}%`;
    const allowPrefixFallback = q.length >= 3;
    const kind = filters?.kind ?? null;
    const createdBy = filters?.createdBy ?? null;
    const teamspaceId = filters?.teamspaceId ?? null;
    const days = filters?.editedWithinDays ?? null;

    const rows = await tx.$queryRaw<SearchRow[]>`
      WITH query_input AS (
        SELECT websearch_to_tsquery('simple', ${q}) AS tsq
      ),
      candidates AS (
        SELECT
          p.id,
          p.title,
          p.icon,
          p.parent_id,
          p.database_id,
          p.updated_at,
          p.search_text,
          CASE
            WHEN lower(p.title) = lower(${q}) THEN 1
            WHEN p.title ILIKE ${likePrefix} ESCAPE '\\' THEN 2
            WHEN qi.tsq <> ''::tsquery AND to_tsvector('simple', p.title) @@ qi.tsq THEN 3
            WHEN ${allowPrefixFallback} AND p.title ILIKE ${likeContains} ESCAPE '\\' THEN 4
            ELSE NULL
          END AS title_tier,
          CASE
            WHEN qi.tsq <> ''::tsquery AND to_tsvector('simple', p.search_text) @@ qi.tsq
            THEN ts_rank(to_tsvector('simple', p.search_text), qi.tsq)
            ELSE 0::real
          END AS body_rank
        FROM pages p
        CROSS JOIN query_input qi
        WHERE p.workspace_id = ${workspaceId}
          AND p.is_archived = false
          AND p.deleted_at IS NULL
          AND (${kind}::text IS NULL OR (${kind}::text = 'row') = (p.database_id IS NOT NULL))
          AND (${createdBy}::text IS NULL OR p.created_by = ${createdBy}::text)
          AND (${teamspaceId}::text IS NULL OR p.teamspace_id = ${teamspaceId}::text)
          AND (${days}::int IS NULL OR p.updated_at >= now() - make_interval(days => ${days}::int))
          AND (
            lower(p.title) = lower(${q})
            OR p.title ILIKE ${likePrefix} ESCAPE '\\'
            OR (qi.tsq <> ''::tsquery AND to_tsvector('simple', p.title) @@ qi.tsq)
            OR (${allowPrefixFallback} AND p.title ILIKE ${likeContains} ESCAPE '\\')
            OR (qi.tsq <> ''::tsquery AND to_tsvector('simple', p.search_text) @@ qi.tsq)
            OR (${allowPrefixFallback} AND p.search_text ILIKE ${likeContains} ESCAPE '\\')
          )
      )
      SELECT
        id,
        title,
        icon,
        parent_id,
        database_id,
        search_text AS body_text,
        CASE WHEN title_tier IS NOT NULL THEN 'title' ELSE 'body' END AS matched_in
      FROM candidates
      ORDER BY
        CASE WHEN title_tier IS NOT NULL THEN 0 ELSE 1 END ASC,
        COALESCE(title_tier, 99) ASC,
        body_rank DESC,
        updated_at DESC,
        id ASC
      LIMIT ${limit}
    `;

    return rows.map((row) => ({
      id: row.id,
      title: row.title.trim().length > 0 ? row.title : 'Untitled',
      icon: row.icon,
      parentId: row.parent_id,
      databaseId: row.database_id,
      kind: row.database_id ? 'row' : 'page',
      snippet: buildSnippet(row.body_text, q),
      matchedIn: row.matched_in,
    }));
  });
}
