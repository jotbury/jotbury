import { createHash, randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { positionAfter, DELETED_USER_NAME } from '@jotbury/shared';
import { withIdentity } from '../middleware/auth.ts';
import {
  ForbiddenError,
  NotFoundError,
  can,
  getMemberRole,
  requirePageAction,
} from '../permissions.ts';
import { acquirePageDocLock, sanitizeDocContent } from '../blocks/service.ts';
import { replaceLiveDoc } from '../collab/invalidate.ts';
import { audit, AUDIT_ACTIONS } from '../audit.ts';
import { canWritePageById } from '../databases/page-access.ts';
import { ensurePagesLocked } from '../page-locks.ts';
import { PAGE_VIEW } from '../pages/page-view.ts';
import { storableJson } from '../storable-text.ts';
import { diffDocuments, type DiffEntry } from './diff.ts';

export type AuthorKind = 'user' | 'connection' | 'ai' | 'system';
export type VersionReason =
  | 'edit'
  | 'title'
  | 'icon'
  | 'restore'
  | 'ai_insert'
  | 'connection_write'
  | 'create';

export interface RecordVersionInput {
  userId: string | null;
  authorKind?: AuthorKind;
  pageId: string;
  workspaceId: string;
  reason: VersionReason;
  title?: string | null;
  icon?: string | null;
  content?: unknown;
  /**
   * Record even when the content equals the latest version (a new row, or a coalesced one), so a write of an unchanged
   * document does the same work as a real change. For callers that may not read the page (write-only API keys): whether
   * a history entry appeared must not tell them their guess matched the page.
   */
  alwaysRecord?: boolean;
  /**
   * For an 'edit': the document it replaces (left out: there was none). The edit is merged only into an entry that this function
   * wrote for exactly that document. Any other entry holds text that is nowhere else once the document is replaced:
   * the last live edits (collab_materialise_doc writes those, with its own hash), or what a share link then overwrote.
   */
  replaces?: unknown;
  /**
   * A program wrote this, not a person: a key for /v1 or MCP, the Notion import, a suggestion that a person accepts. Merged
   * only into a program's entry.
   */
  byProgram?: boolean;
}

/**
 * In front of the content_hash of an entry whose text a program wrote last, as 'share:' is for visitors. A program may write
 * with the key of the person who types on the page: without the mark its next write would take the place of their words. It
 * is in the entry and not in the memory of the server, because the Notion import is a process of its own.
 */
const BY_PROGRAM = 'program:';

export interface AuditContext {
  ip?: string | null;
  requestId?: string | null;
  /** Set for REST v1 (API token) writes: the service then writes ONE strict token-attributed audit row in-tx. */
  tokenId?: string | null;
  /** Called when an Idempotency-Key request is answered from the stored first response (nothing was executed). */
  onReplay?: () => void;
}

export class NotTrashedError extends Error {
  constructor() {
    super('page is not in trash');
  }
}

interface RecordedVersionRowDb {
  id: string;
  reason: string;
  created_at: Date;
  merged_at: Date | null;
}

interface VersionListRowDb {
  id: string;
  created_at: Date;
  author_user_id: string | null;
  author_name: string | null;
  author_kind: string;
  reason: string;
  title: string | null;
  size_bytes: number;
}

interface VersionDetailRowDb {
  id: string;
  page_id: string;
  created_at: Date;
  merged_at: Date | null;
  author_user_id: string | null;
  author_name: string | null;
  author_kind: string;
  reason: string;
  title: string | null;
  icon: string | null;
  /** The document as JSON text (see recordVersion: jsonb never goes through Prisma as a JSON value). */
  content: string | null;
}

interface TrashRowDb {
  id: string;
  title: string;
  icon: string | null;
  parent_id: string | null;
  deleted_at: Date;
  deleted_by: string | null;
  deleted_by_name: string | null;
  descendant_count: number;
}

export interface VersionSummary {
  id: string;
  createdAt: string;
  author: {
    id: string | null;
    name: string;
    kind: string;
  };
  reason: string;
  titleSnapshot: string;
  /** What the document takes on the disk. Its length as text would mean to read all of them: for 30 of 1 MB, 0.2 s to 3 s. */
  sizeBytes: number;
}

export interface VersionDetail {
  id: string;
  pageId: string;
  createdAt: string;
  mergedAt: string | null;
  author: {
    id: string | null;
    name: string;
    kind: string;
  };
  reason: string;
  titleSnapshot: string;
  iconSnapshot: string | null;
  content: unknown;
  diff?: DiffEntry[];
}

export interface TrashItem {
  id: string;
  title: string;
  icon: string | null;
  parentId: string | null;
  deletedAt: string;
  deletedBy: string | null;
  deletedByName: string;
  descendantCount: number;
}

const MAX_DELETE_TREE = 10_000;

function computeContentHash(
  title: string | null,
  icon: string | null,
  content: unknown,
): string {
  const payload = JSON.stringify({
    title: title ?? '',
    icon: icon ?? null,
    content: content ?? null,
  });
  return createHash('sha256').update(payload).digest('hex');
}

export function parseDocJson(raw: string | null | undefined): unknown {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

/**
 * Record a page version snapshot inside the caller's existing transaction.
 *
 * - Identical content_hash as the latest version is a no-op (except explicit restores).
 * - 'edit' saves by the same user less than 2 minutes apart, each of the document the last one left, coalesce into the latest
 *   row for the 5 minutes after its first save, via the SECURITY DEFINER `merge_page_version` function (direct UPDATE on
 *   page_versions is revoked from the app role so older snapshots remain immutable). A program's save goes only into an
 *   entry that a program wrote last (BY_PROGRAM); one of the person goes into either, and makes it the person's.
 * - Non-edit reasons (title, icon, restore, ai_insert, connection_write, create) always
 *   create a new row.
 *
 * page_versions.content is written AND read as JSON text, never as a Prisma JSON value: Prisma's engine refuses a value
 * nested deeper than about 123 levels on the way in and about 127 on the way out ("recursion limit exceeded", a 500),
 * and a document may be MAX_DOC_DEPTH (64) nodes deep, up to 132 levels of JSON. Postgres and JSON.parse have no such
 * limit at that size.
 */
export async function recordVersion(
  tx: Prisma.TransactionClient,
  input: RecordVersionInput,
) {
  const authorKind: AuthorKind = input.authorKind ?? 'user';
  const title = input.title ?? null;
  const icon = input.icon ?? null;
  const content = input.content === undefined ? null : input.content;
  const mark = input.byProgram ? BY_PROGRAM : '';
  const contentHash = computeContentHash(title, icon, content);

  const latest = await tx.pageVersion.findFirst({
    where: { pageId: input.pageId },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: {
      id: true,
      authorUserId: true,
      authorKind: true,
      reason: true,
      contentHash: true,
    },
  });

  // Whose text it is does not matter for whether it is the same.
  const latestHash = latest?.contentHash?.replace(BY_PROGRAM, '');

  if (latest && latestHash === contentHash && input.reason !== 'restore' && !input.alwaysRecord) {
    return null;
  }

  const canAttemptMerge =
    latest !== null &&
    input.reason === 'edit' &&
    latestHash === computeContentHash(title, icon, input.replaces) &&
    (!input.byProgram || latest.contentHash !== latestHash) &&
    latest.reason === 'edit' &&
    authorKind === 'user' &&
    latest.authorKind === 'user' &&
    input.userId !== null &&
    latest.authorUserId === input.userId;

  const contentJson = content === null ? null : storableJson(content);

  if (canAttemptMerge) {
    // Not SELECT *: the function returns the whole row, document included.
    const merged = await tx.$queryRaw<RecordedVersionRowDb[]>`
      SELECT id, reason, created_at, merged_at FROM public.merge_page_version(
        ${latest.id},
        ${title},
        ${icon},
        ${contentJson}::jsonb,
        ${mark + contentHash}
      )
    `;
    if (merged.length > 0) return recordedVersion(merged[0]);
  }

  // id and created_at come from here, as they did from Prisma's own create.
  const created = await tx.$queryRaw<RecordedVersionRowDb[]>`
    INSERT INTO page_versions
      (id, workspace_id, page_id, author_user_id, author_kind, reason, title, icon, content, content_hash, created_at)
    VALUES
      (${randomUUID()}, ${input.workspaceId}, ${input.pageId}, ${input.userId}, ${authorKind}, ${input.reason},
       ${title}, ${icon}, ${contentJson}::jsonb, ${mark + contentHash}, ${new Date()})
    RETURNING id, reason, created_at, merged_at
  `;
  return recordedVersion(created[0]);
}

function recordedVersion(row: RecordedVersionRowDb) {
  return { id: row.id, reason: row.reason, createdAt: row.created_at, mergedAt: row.merged_at };
}

/** The title, icon and document (as JSON text, see recordVersion) of a version of this page, for a restore. */
async function findVersionToRestore(
  tx: Prisma.TransactionClient,
  pageId: string,
  versionId: string,
): Promise<{ title: string | null; icon: string | null; content: string | null }> {
  const rows = await tx.$queryRaw<{ title: string | null; icon: string | null; content: string | null }[]>`
    SELECT title, icon, NULLIF(content, 'null'::jsonb)::text AS content
      FROM page_versions
     WHERE id = ${versionId}
       AND page_id = ${pageId}
  `;
  if (rows.length === 0) throw new NotFoundError();
  return rows[0];
}

function authorDisplayName(name: string | null, kind: string): string {
  if (name && name.trim().length > 0) return name;
  if (kind === 'ai') return 'AI assistant';
  if (kind === 'connection') return 'Integration';
  if (kind === 'system') return 'System';
  return DELETED_USER_NAME;
}

export async function listVersions(
  userId: string,
  pageId: string,
  opts: { cursor?: string; limit?: number } = {},
): Promise<{ items: VersionSummary[]; nextCursor: string | null; canWrite: boolean }> {
  return withIdentity(userId, async (tx) => {
    const page = await tx.page.findFirst({
      where: { id: pageId, deletedAt: null },
      select: { id: true, workspaceId: true },
    });
    if (!page) throw new NotFoundError();

    const role = await getMemberRole(tx, userId, page.workspaceId);
    const limit = Math.min(50, Math.max(1, opts.limit ?? 20));
    const take = limit + 1;

    let cursorCreatedAt: Date | null = null;
    let cursorId: string | null = null;
    if (opts.cursor) {
      const c = await tx.pageVersion.findFirst({
        where: { id: opts.cursor, pageId },
        select: { id: true, createdAt: true },
      });
      if (c) {
        cursorCreatedAt = c.createdAt;
        cursorId = c.id;
      }
    }

    const rows =
      cursorCreatedAt && cursorId
        ? await tx.$queryRaw<VersionListRowDb[]>`
            SELECT
              pv.id,
              pv.created_at,
              pv.author_user_id,
              u.name AS author_name,
              pv.author_kind,
              pv.reason,
              pv.title,
              COALESCE(pg_column_size(pv.content), 0) AS size_bytes
            FROM page_versions pv
            LEFT JOIN users u ON u.id = pv.author_user_id
            WHERE pv.page_id = ${pageId}
              AND (
                pv.created_at < ${cursorCreatedAt}
                OR (pv.created_at = ${cursorCreatedAt} AND pv.id < ${cursorId})
              )
            ORDER BY pv.created_at DESC, pv.id DESC
            LIMIT ${take}
          `
        : await tx.$queryRaw<VersionListRowDb[]>`
            SELECT
              pv.id,
              pv.created_at,
              pv.author_user_id,
              u.name AS author_name,
              pv.author_kind,
              pv.reason,
              pv.title,
              COALESCE(pg_column_size(pv.content), 0) AS size_bytes
            FROM page_versions pv
            LEFT JOIN users u ON u.id = pv.author_user_id
            WHERE pv.page_id = ${pageId}
            ORDER BY pv.created_at DESC, pv.id DESC
            LIMIT ${take}
          `;

    const hasMore = rows.length > limit;
    const slice = hasMore ? rows.slice(0, limit) : rows;
    const nextCursor = hasMore && slice.length > 0 ? slice[slice.length - 1].id : null;
    const pageWritable = can(role, 'content.write') && (await canWritePageById(tx, pageId));

    return {
      items: slice.map((r) => ({
        id: r.id,
        createdAt: r.created_at.toISOString(),
        author: {
          id: r.author_user_id,
          name: authorDisplayName(r.author_name, r.author_kind),
          kind: r.author_kind,
        },
        reason: r.reason,
        titleSnapshot: r.title ?? '',
        sizeBytes: Number(r.size_bytes ?? 0),
      })),
      nextCursor,
      canWrite: pageWritable,
    };
  });
}

export async function getVersion(
  userId: string,
  pageId: string,
  versionId: string,
  opts: { compare?: string } = {},
): Promise<VersionDetail> {
  return withIdentity(userId, async (tx) => {
    const page = await tx.page.findFirst({
      where: { id: pageId, deletedAt: null },
      select: { id: true },
    });
    if (!page) throw new NotFoundError();

    const rows = await tx.$queryRaw<VersionDetailRowDb[]>`
      SELECT
        pv.id,
        pv.page_id,
        pv.created_at,
        pv.merged_at,
        pv.author_user_id,
        u.name AS author_name,
        pv.author_kind,
        pv.reason,
        pv.title,
        pv.icon,
        pv.content::text AS content
      FROM page_versions pv
      LEFT JOIN users u ON u.id = pv.author_user_id
      WHERE pv.id = ${versionId}
        AND pv.page_id = ${pageId}
      LIMIT 1
    `;
    if (rows.length === 0) throw new NotFoundError();
    const row = rows[0];
    const content = parseDocJson(row.content);

    let diff: DiffEntry[] | undefined;
    if (opts.compare === 'current') {
      const currentBlock = await tx.block.findFirst({
        where: { pageId, type: 'doc', deletedAt: null },
        orderBy: { position: 'asc' },
        select: { content: true },
      });
      const currentDoc = parseDocJson(currentBlock?.content);
      diff = diffDocuments(content, currentDoc);
    }

    return {
      id: row.id,
      pageId: row.page_id,
      createdAt: row.created_at.toISOString(),
      mergedAt: row.merged_at ? row.merged_at.toISOString() : null,
      author: {
        id: row.author_user_id,
        name: authorDisplayName(row.author_name, row.author_kind),
        kind: row.author_kind,
      },
      reason: row.reason,
      titleSnapshot: row.title ?? '',
      iconSnapshot: row.icon,
      content,
      ...(diff !== undefined ? { diff } : {}),
    };
  });
}

export async function restoreVersion(
  userId: string,
  pageId: string,
  versionId: string,
  auditCtx?: AuditContext,
) {
  // Read once, however often the transaction has to start again (savingLiveEditsFirst). The live edits saved in between are
  // joined to the newest version, which can be this one: read anew it would be the page as it is and no longer what was chosen.
  let target: Awaited<ReturnType<typeof findVersionToRestore>> | undefined;
  return withIdentity(userId, async (tx) => {
    const authPage = await requirePageAction(tx, userId, pageId, 'content.write');
    if (!(await canWritePageById(tx, pageId))) throw new ForbiddenError();
    const page = await tx.page.findFirst({
      where: { id: pageId, deletedAt: null },
      select: { id: true, workspaceId: true, title: true, icon: true },
    });
    if (!page) throw new NotFoundError();

    target ??= await findVersionToRestore(tx, pageId, versionId);

    const restoredTitle = target.title ?? page.title;
    const restoredIcon = target.icon;

    // Doc lock, then the page row(s), then the writes: the same order as every block writer (page-locks.ts).
    await acquirePageDocLock(tx, pageId);
    await ensurePagesLocked(tx, page.workspaceId, [pageId]);
    await replaceLiveDoc(pageId, tx);

    const updatedPage = await tx.page.update({
      where: { id: pageId },
      data: {
        title: restoredTitle,
        icon: restoredIcon,
        updatedBy: userId,
      },
      select: PAGE_VIEW,
    });

    const rawSerialized = target.content === null ? null : sanitizeDocContent('doc', target.content)!;

    const existingDoc = await tx.block.findFirst({
      where: { pageId, type: 'doc', deletedAt: null },
      orderBy: { position: 'asc' },
      select: { id: true },
    });

    const updatedBlock = existingDoc
      ? await tx.block.update({
          where: { id: existingDoc.id },
          data: {
            content: rawSerialized,
            updatedBy: userId,
            updatedAt: new Date(),
            version: { increment: 1 },
          },
        })
      : await tx.block.create({
          data: {
            pageId,
            workspaceId: authPage.workspaceId,
            parentId: null,
            position: 'V',
            type: 'doc',
            content: rawSerialized,
            props: {},
            createdBy: userId,
            updatedBy: userId,
          },
        });

    const newVersion = await recordVersion(tx, {
      userId,
      authorKind: 'user',
      pageId,
      workspaceId: authPage.workspaceId,
      reason: 'restore',
      title: restoredTitle,
      icon: restoredIcon,
      content: parseDocJson(rawSerialized),
    });

    await audit(
      {
        workspaceId: authPage.workspaceId,
        actorUserId: userId,
        action: AUDIT_ACTIONS.VERSION_RESTORE,
        targetType: 'page',
        targetId: pageId,
        ip: auditCtx?.ip ?? null,
        requestId: auditCtx?.requestId ?? null,
        meta: { versionId },
      },
      tx,
      { strict: true },
    );

    return {
      page: updatedPage,
      block: updatedBlock,
      version: newVersion
        ? {
            id: newVersion.id,
            reason: newVersion.reason,
            createdAt: newVersion.createdAt.toISOString(),
          }
        : null,
    };
  });
}

export async function restoreVersionAsCopy(
  userId: string,
  pageId: string,
  versionId: string,
  auditCtx?: AuditContext,
) {
  return withIdentity(userId, async (tx) => {
    const authPage = await requirePageAction(tx, userId, pageId, 'content.write');
    if (!(await canWritePageById(tx, pageId))) throw new ForbiddenError();
    const page = await tx.page.findFirst({
      where: { id: pageId, deletedAt: null },
      select: { id: true, workspaceId: true, parentId: true, title: true, visibility: true, teamspaceId: true },
    });
    if (!page) throw new NotFoundError();

    const target = await findVersionToRestore(tx, pageId, versionId);

    const lastSibling = await tx.page.findFirst({
      where: {
        workspaceId: authPage.workspaceId,
        parentId: page.parentId,
        databaseId: null, // rows have no parent either, and an order of their own
        isArchived: false,
        deletedAt: null,
      },
      orderBy: { position: 'desc' },
      select: { position: true },
    });
    const position = positionAfter(lastSibling?.position);
    const baseTitle = (target.title ?? page.title ?? '').trim() || 'Untitled';
    const copyTitle = `${baseTitle} (restored copy)`.slice(0, 500);

    const copyPage = await tx.page.create({
      data: {
        workspaceId: authPage.workspaceId,
        parentId: page.parentId,
        visibility: page.visibility,
        teamspaceId: page.teamspaceId,
        title: copyTitle,
        icon: target.icon ?? null,
        position,
        createdBy: userId,
        updatedBy: userId,
      },
      select: PAGE_VIEW,
    });

    const rawSerialized = target.content === null ? null : sanitizeDocContent('doc', target.content)!;

    if (rawSerialized !== null) {
      await tx.block.create({
        data: {
          pageId: copyPage.id,
          workspaceId: authPage.workspaceId,
          parentId: null,
          position: 'V',
          type: 'doc',
          content: rawSerialized,
          props: {},
          createdBy: userId,
          updatedBy: userId,
        },
      });
    }

    await recordVersion(tx, {
      userId,
      authorKind: 'user',
      pageId: copyPage.id,
      workspaceId: authPage.workspaceId,
      reason: 'restore',
      title: copyPage.title,
      icon: copyPage.icon,
      content: parseDocJson(rawSerialized),
    });

    await audit(
      {
        workspaceId: authPage.workspaceId,
        actorUserId: userId,
        action: AUDIT_ACTIONS.VERSION_RESTORE,
        targetType: 'page',
        targetId: copyPage.id,
        ip: auditCtx?.ip ?? null,
        requestId: auditCtx?.requestId ?? null,
        meta: { sourcePageId: pageId, versionId, asCopy: true },
      },
      tx,
      { strict: true },
    );

    return copyPage;
  });
}

export async function listTrash(
  userId: string,
  workspaceId: string,
): Promise<{ items: TrashItem[]; canRestore: boolean; canDeletePermanent: boolean }> {
  return withIdentity(userId, async (tx) => {
    const role = await getMemberRole(tx, userId, workspaceId);
    if (!role) throw new NotFoundError();

    const rows = await tx.$queryRaw<TrashRowDb[]>`
      WITH RECURSIVE
      -- once for the whole list: to look at a table is to check who may see it, far too slow to do for each page
      trashed_tables AS MATERIALIZED (
        SELECT d.id, host.deleted_at
          FROM databases d
          JOIN pages host ON host.id = d.page_id
         WHERE d.workspace_id = (SELECT ${workspaceId}::text)
           AND host.deleted_at IS NOT NULL
      ),
      top_trashed AS (
        SELECT p.id, p.title, p.icon, p.parent_id, p.deleted_at, p.deleted_by
          FROM pages p
          LEFT JOIN pages parent
            ON parent.id = p.parent_id
           AND parent.workspace_id = p.workspace_id
         WHERE p.workspace_id = (SELECT ${workspaceId}::text)
           AND p.deleted_at IS NOT NULL
           AND (p.parent_id IS NULL OR parent.id IS NULL OR parent.deleted_at IS NULL)
           -- rows trashed together with their database belong to that one entry
           AND NOT EXISTS (
             SELECT 1 FROM trashed_tables tt
              WHERE tt.id = p.database_id
                -- one delete stamps everything it takes with the same instant
                AND tt.deleted_at = p.deleted_at
           )
      ),
      descendants(root_id, id) AS (
        SELECT t.id, t.id FROM top_trashed t
        UNION
        SELECT d.root_id, child.id
          FROM descendants d
          CROSS JOIN LATERAL (
            (SELECT p.id, p.deleted_at FROM pages p
              WHERE p.parent_id = d.id
                AND p.workspace_id = (SELECT ${workspaceId}::text)
              OFFSET 0)
            UNION ALL
            (SELECT p.id, p.deleted_at FROM databases db JOIN pages p ON p.database_id = db.id
              AND p.workspace_id = (SELECT ${workspaceId}::text)
              WHERE db.page_id = d.id
              OFFSET 0)
          ) child
         -- Two things keep Postgres on the index by parent, whatever it last counted: the date is compared out here, or it
         -- may read the whole Trash for every page in it; and the workspace is a sub-select, or one that is new to it counts
         -- as a single page and is read whole for every page.
         WHERE child.deleted_at IS NOT NULL
      ),
      counts AS (
        SELECT root_id, (COUNT(*) - 1)::int AS descendant_count
          FROM descendants
         GROUP BY root_id
      )
      SELECT
        t.id,
        t.title,
        t.icon,
        t.parent_id,
        t.deleted_at,
        t.deleted_by,
        u.name AS deleted_by_name,
        COALESCE(c.descendant_count, 0)::int AS descendant_count
      FROM top_trashed t
      LEFT JOIN counts c ON c.root_id = t.id
      LEFT JOIN users u ON u.id = t.deleted_by
      ORDER BY t.deleted_at DESC, t.id ASC
    `;

    return {
      items: rows.map((r) => ({
        id: r.id,
        title: r.title,
        icon: r.icon,
        parentId: r.parent_id,
        deletedAt: r.deleted_at.toISOString(),
        deletedBy: r.deleted_by,
        deletedByName: r.deleted_by_name ?? DELETED_USER_NAME,
        descendantCount: Number(r.descendant_count),
      })),
      canRestore: can(role, 'content.write'),
      canDeletePermanent: can(role, 'members.manage'),
    };
  });
}

export async function restoreFromTrash(
  userId: string,
  pageId: string,
  auditCtx?: AuditContext,
) {
  return withIdentity(userId, async (tx) => {
    const authPage = await requirePageAction(tx, userId, pageId, 'content.write');
    if (!(await canWritePageById(tx, pageId))) throw new ForbiddenError();
    const root = await tx.page.findFirst({
      where: { id: pageId, workspaceId: authPage.workspaceId },
      select: { id: true, workspaceId: true, parentId: true, deletedAt: true },
    });
    if (!root || !root.deletedAt) throw new NotFoundError();

    const rows = await tx.$queryRaw<{ id: string }[]>`
      WITH RECURSIVE tree(id) AS (
        SELECT id FROM pages
         WHERE id = ${root.id}
           AND workspace_id = ${root.workspaceId}
           AND deleted_at IS NOT NULL
        UNION
        SELECT child.id
          FROM tree t
          CROSS JOIN LATERAL (
            (SELECT p.id, p.deleted_at FROM pages p
              WHERE p.parent_id = t.id
                AND p.workspace_id = (SELECT ${root.workspaceId}::text)
              OFFSET 0)
            UNION ALL
            (SELECT p.id, p.deleted_at FROM databases d JOIN pages p ON p.database_id = d.id
              AND p.workspace_id = (SELECT ${root.workspaceId}::text)
              WHERE d.page_id = t.id
              OFFSET 0)
          ) child
         -- the date out here and the workspace as a sub-select: see listTrash
         WHERE child.deleted_at = (SELECT r.deleted_at FROM pages r WHERE r.id = ${root.id})
      )
      SELECT id FROM tree LIMIT 10001
    `;
    if (rows.length > MAX_DELETE_TREE) {
      throw new Error('page tree too large');
    }
    const ids = rows.map((r) => r.id);
    if (!can(authPage.role, 'members.manage')) {
      const lockedInSubtree = await tx.page.findFirst({
        where: { id: { in: ids }, workspaceId: root.workspaceId, locked: true },
        select: { id: true },
      });
      if (lockedInSubtree) throw new ForbiddenError();
    }

    // If the restored root's parent is still trashed or missing, promote root to top-level
    // so it doesn't remain invisible under a trashed ancestor.
    let detachParent = false;
    if (root.parentId) {
      const parent = await tx.page.findFirst({
        where: { id: root.parentId, workspaceId: root.workspaceId, deletedAt: null },
        select: { id: true },
      });
      if (!parent) detachParent = true;
    }

    await ensurePagesLocked(tx, root.workspaceId, ids);
    await tx.page.updateMany({
      where: { id: { in: ids }, workspaceId: root.workspaceId },
      data: { deletedAt: null, deletedBy: null },
    });

    if (detachParent) {
      await tx.page.update({
        where: { id: root.id },
        data: { parentId: null },
      });
    }

    await audit(
      {
        workspaceId: root.workspaceId,
        actorUserId: userId,
        action: AUDIT_ACTIONS.PAGE_RESTORE,
        targetType: 'page',
        targetId: root.id,
        ip: auditCtx?.ip ?? null,
        requestId: auditCtx?.requestId ?? null,
        meta: { restoredCount: ids.length },
      },
      tx,
      { strict: true },
    );

    return { ok: true, restored: ids.length, restoredIds: ids };
  });
}

export async function permanentDeletePage(
  userId: string,
  pageId: string,
  auditCtx?: AuditContext,
) {
  return withIdentity(userId, async (tx) => {
    const authPage = await requirePageAction(tx, userId, pageId, 'members.manage');
    if (!(await canWritePageById(tx, pageId))) throw new ForbiddenError();
    const root = await tx.page.findFirst({
      where: { id: pageId, workspaceId: authPage.workspaceId },
      select: { id: true, workspaceId: true, deletedAt: true },
    });
    if (!root) throw new NotFoundError();
    if (!root.deletedAt) throw new NotTrashedError();

    /** Lock every page of the tree and every row of a database hosted in it (the delete cascades to them), in order. */
    const lockTree = async () => {
      const rows = await tx.$queryRaw<{ id: string }[]>`
        WITH RECURSIVE tree(id) AS (
          SELECT id FROM pages WHERE id = ${root.id} AND workspace_id = ${root.workspaceId}
          UNION
          SELECT p.id FROM pages p JOIN tree t ON p.parent_id = t.id WHERE p.workspace_id = ${root.workspaceId}
        )
        SELECT id FROM tree LIMIT 10001
      `;
      if (rows.length > MAX_DELETE_TREE) {
        throw new Error('page tree too large');
      }
      const ids = rows.map((r) => r.id);
      const hosted = await tx.database.findMany({ where: { pageId: { in: ids } }, select: { id: true } });
      await ensurePagesLocked(tx, root.workspaceId, ids, hosted.map((d) => d.id));
      return ids;
    };
    // The pages first and then the turn of the workspace's storage (uploads wait for it), in this order everywhere: a
    // duplicate holds pages when it comes to its images. What was added to the tree while waiting for it is locked too.
    await lockTree();
    await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtextextended(${root.workspaceId}, 0))) AS l`;
    const ids = await lockTree();
    // Somebody may have restored the page while this waited for them.
    if ((await tx.page.count({ where: { id: root.id, deletedAt: null } })) > 0) throw new NotTrashedError();

    const allImages = await tx.image.findMany({
      where: { pageId: { in: ids }, workspaceId: root.workspaceId },
      select: { id: true, ext: true, pageId: true },
    });
    const allFiles = await tx.$queryRaw<{ id: string; ext: string; page_id: string }[]>`
      SELECT id, ext, page_id FROM public.files
       WHERE workspace_id = ${root.workspaceId}
         AND page_id = ANY(${ids})
    `;

    await tx.page.deleteMany({
      where: { id: { in: ids }, workspaceId: root.workspaceId },
    });
    // Who may edit through a grant may not delete for good: the database leaves the page where it is. Refuse when that is
    // the page asked for. A page of somebody else inside it stays, too, and keeps its images and files.
    const left = new Set((await tx.page.findMany({ where: { id: { in: ids } }, select: { id: true } })).map((p) => p.id));
    if (left.has(root.id)) throw new ForbiddenError();
    const deletedIds = ids.filter((id) => !left.has(id));
    const images = allImages.filter((i) => !left.has(i.pageId));
    const files = allFiles.filter((f) => !left.has(f.page_id));

    await audit(
      {
        workspaceId: root.workspaceId,
        actorUserId: userId,
        action: AUDIT_ACTIONS.PAGE_DELETE_PERMANENT,
        targetType: 'page',
        targetId: root.id,
        ip: auditCtx?.ip ?? null,
        requestId: auditCtx?.requestId ?? null,
        meta: { deletedCount: deletedIds.length, imageCount: images.length, fileCount: files.length },
      },
      tx,
      { strict: true },
    );

    return { ok: true, deleted: deletedIds.length, deletedIds, images, files };
  });
}
