import { Prisma } from '@prisma/client';
import { withIdentity } from '../middleware/auth.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BACKLINKS = 50;

export interface BacklinkItem {
  id: string;
  title: string;
  icon: string | null;
  kind: 'link' | 'mention';
}

interface BacklinkRow {
  id: string;
  title: string;
  icon: string | null;
  has_mention: boolean;
}

function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, '\\$&');
}

// Exported so the test can EXPLAIN the exact statement. Both tables are filtered by the target's workspace so the scan
// uses blocks_workspace_doc_active_idx (workspace_id, page_id) and its cost follows the workspace, not the whole table.
export function backlinksQuery(pageId: string, workspaceId: string, linkPattern: string, mentionPattern: string): Prisma.Sql {
  return Prisma.sql`
      SELECT
        p.id,
        p.title,
        p.icon,
        BOOL_OR(b.content LIKE ${mentionPattern} ESCAPE '\\') AS has_mention
      FROM pages p
      INNER JOIN blocks b ON b.page_id = p.id
      WHERE p.id <> ${pageId}
        AND p.workspace_id = ${workspaceId}
        AND b.workspace_id = ${workspaceId}
        AND p.deleted_at IS NULL
        AND b.deleted_at IS NULL
        AND b.type = 'doc'
        AND b.content IS NOT NULL
        AND (
          b.content LIKE ${linkPattern} ESCAPE '\\'
          OR b.content LIKE ${mentionPattern} ESCAPE '\\'
        )
      GROUP BY p.id, p.title, p.icon, p.updated_at
      ORDER BY p.updated_at DESC, p.id ASC
      LIMIT ${MAX_BACKLINKS}
    `;
}

// Returns null when the page does not exist or is not readable (RLS hides it), so the route answers 404.
export async function listBacklinks(userId: string, pageId: string): Promise<BacklinkItem[] | null> {
  if (!UUID_RE.test(pageId)) {
    return null;
  }

  return withIdentity(userId, async (tx) => {
    const target = await tx.page.findFirst({
      where: { id: pageId, deletedAt: null },
      select: { id: true, workspaceId: true },
    });
    if (!target) {
      return null;
    }

    const linkPattern = `%${escapeLike(`{"type":"pageLink","attrs":{"pageId":"${pageId}"}}`)}%`;
    const mentionPattern = `%${escapeLike(`{"type":"mention","attrs":{"kind":"page","id":"${pageId}"`)}%`;

    const rows = await tx.$queryRaw<BacklinkRow[]>(
      backlinksQuery(pageId, target.workspaceId, linkPattern, mentionPattern),
    );

    return rows.map((row) => ({
      id: row.id,
      title: row.title,
      icon: row.icon,
      kind: row.has_mention ? 'mention' : 'link',
    }));
  });
}
