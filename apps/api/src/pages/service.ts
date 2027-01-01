import type { Page, Prisma } from '@prisma/client';
import { positionAfter, clampCoverPosition, emojiForTitle, parseCover } from '@jotbury/shared';
import { withIdentity } from '../middleware/auth.ts';
import { ForbiddenError, NotFoundError, can, requirePageAction, requireRole, type Role } from '../permissions.ts';
import { parseDocJson, recordVersion, type AuditContext } from '../history/service.ts';
import { audit, AUDIT_ACTIONS } from '../audit.ts';
import { canWritePageById, refusedWrite } from '../databases/page-access.ts';
import { ensurePagesLocked, lockPageTree, markPagesCreated, PageMovedConflictError } from '../page-locks.ts';
import { watched, type WriteWatch } from '../write-watch.ts';
import { PAGE_ORDER, afterCursor, type ListPage } from '../ordering.ts';
import { checkStoredTitle } from '../expected-title.ts';
import { completeIdempotency, reserveIdempotency } from '../databases/idempotency.ts';
import { guardLiveEdits, lastEditsFirst, recheckCollabPageAccess } from '../collab/invalidate.ts';
import { PAGE_VIEW, type PageView } from './page-view.ts';
import { BadRequestError, prepareTreeMove } from './tools.ts';

export { NotFoundError };

export type PageVisibility = 'workspace' | 'teamspace' | 'private';

// RLS returns the workspace only if the caller is a member; otherwise it is
// invisible and we 404. This is the membership guard for every page operation.
async function assertWorkspace(tx: Prisma.TransactionClient, workspaceId: string): Promise<void> {
  const ws = await tx.workspace.findFirst({ where: { id: workspaceId }, select: { id: true } });
  if (!ws) throw new NotFoundError();
}

export interface CreatePageInput {
  title?: string;
  parentId?: string | null;
  icon?: string | null;
  position?: string | null;
  teamspaceId?: string | null;
  visibility?: PageVisibility;
}

export interface ListPagesFilter {
  teamspaceId?: string | null;
  visibility?: PageVisibility;
}

export async function assertTeamspaceWriteAccess(
  tx: Prisma.TransactionClient,
  userId: string,
  workspaceId: string,
  wsRole: ReturnType<typeof requireRole> extends Promise<infer R> ? R : never,
  teamspaceId: string,
): Promise<void> {
  const ts = await tx.teamspace.findFirst({
    where: { id: teamspaceId, workspaceId },
    select: { id: true },
  });
  if (!ts) throw new NotFoundError();
  const membership = await tx.teamspaceMember.findUnique({
    where: { teamspaceId_userId: { teamspaceId, userId } },
    select: { role: true },
  });
  if (!membership) throw new ForbiddenError();
  const isWsAdmin = can(wsRole, 'members.manage');
  if (!isWsAdmin && membership.role !== 'owner' && membership.role !== 'editor') {
    throw new ForbiddenError();
  }
}

export async function createPageInTx(
  tx: Prisma.TransactionClient,
  userId: string,
  workspaceId: string,
  input: CreatePageInput,
  auditCtx?: AuditContext,
  /** Notion import only: the page's id. */
  id?: string,
) {
  const wsRole = await requireRole(tx, userId, workspaceId, 'content.write');

  let visibility: PageVisibility = 'workspace';
  let teamspaceId: string | null = null;

  if (input.parentId) {
    // Children inherit teamspace_id and visibility from their parent page.
    const parent = await tx.page.findFirst({
      where: { id: input.parentId, workspaceId },
      select: { id: true, visibility: true, teamspaceId: true, locked: true },
    });
    if (!parent) throw new NotFoundError();
    if (parent.locked && !can(wsRole, 'members.manage')) {
      throw new ForbiddenError();
    }
    // Adding a child edits the parent's subtree: reading the parent is not enough. A member with only a view or
    // comment grant on someone's private page must not be able to hang a hidden page under it (audit NV-05).
    if (!(await canWritePageById(tx, parent.id))) {
      throw new ForbiddenError();
    }
    visibility = (parent.visibility as PageVisibility) ?? 'workspace';
    teamspaceId = parent.teamspaceId ?? null;
    if (visibility === 'teamspace' && teamspaceId) {
      await assertTeamspaceWriteAccess(tx, userId, workspaceId, wsRole, teamspaceId);
    }
  } else {
    if (input.visibility === 'private') {
      visibility = 'private';
      teamspaceId = null;
    } else if (input.visibility === 'teamspace' || input.teamspaceId) {
      if (!input.teamspaceId) throw new NotFoundError();
      visibility = 'teamspace';
      teamspaceId = input.teamspaceId;
      await assertTeamspaceWriteAccess(tx, userId, workspaceId, wsRole, teamspaceId);
    } else {
      visibility = 'workspace';
      teamspaceId = null;
    }
  }

  let position = input.position ?? null;
  if (position === null) {
    const last = await tx.page.findFirst({
      where: { workspaceId, parentId: input.parentId ?? null, databaseId: null, isArchived: false, deletedAt: null },
      orderBy: { position: 'desc' },
      select: { position: true },
    });
    position = positionAfter(last?.position);
  }
  const created = await tx.page.create({
    data: {
      id,
      workspaceId,
      parentId: input.parentId ?? null,
      teamspaceId,
      visibility,
      title: input.title ?? '',
      icon: input.icon ?? null,
      position,
      createdBy: userId,
      updatedBy: userId,
    },
  });
  // New in this transaction: invisible to every other one, so it needs no lock (page-locks.ts).
  markPagesCreated(tx, [created.id]);
  await audit(
    {
      workspaceId,
      actorUserId: userId,
      action: AUDIT_ACTIONS.PAGE_CREATE,
      targetType: 'page',
      targetId: created.id,
      ip: auditCtx?.ip ?? null,
      requestId: auditCtx?.requestId ?? null,
      tokenId: auditCtx?.tokenId ?? null,
      meta: {
        visibility,
        ...(teamspaceId ? { teamspaceId } : {}),
        ...(input.parentId ? { parentId: input.parentId } : {}),
      },
    },
    tx,
    { strict: true },
  );
  return created;
}

export async function createPage(
  userId: string,
  workspaceId: string,
  input: CreatePageInput,
  auditCtx?: AuditContext,
  /** Public API only. The same key and body again returns the page already created; the same key with another body is a 409. */
  idempotencyKey?: string,
  /** Notion import only: the page's id. */
  id?: string,
  /** Notion import only (write-watch.ts). */
  watch?: WriteWatch,
) {
  if (!idempotencyKey) {
    return withIdentity(userId, watched(watch, (tx) => createPageInTx(tx, userId, workspaceId, input, auditCtx, id)));
  }
  const route = `POST /workspaces/${workspaceId}/pages`;
  return withIdentity(userId, async (tx) => {
    const idem = await reserveIdempotency<Awaited<ReturnType<typeof createPageInTx>>>(tx, userId, route, idempotencyKey, {
      title: input.title ?? '',
      parentId: input.parentId ?? null,
      icon: input.icon ?? null,
    });
    if (idem.kind === 'replay') {
      auditCtx?.onReplay?.();
      return idem.response;
    }
    const created = await createPageInTx(tx, userId, workspaceId, input, auditCtx);
    await completeIdempotency(tx, userId, route, idempotencyKey, idem.requestHash, created);
    return created;
  });
}

/** The pages of a workspace without their text, or one `page` of the list with it (/v1). */
export async function listPages(
  userId: string, workspaceId: string, parentId: string | null | undefined, search: string | undefined, all: boolean, filter: ListPagesFilter | undefined, page: ListPage,
): Promise<Page[]>;
export async function listPages(userId: string, workspaceId: string, parentId?: string | null, search?: string, all?: boolean, filter?: ListPagesFilter): Promise<(PageView & { parentHidden?: true; shared?: true })[]>;
export async function listPages(
  userId: string,
  workspaceId: string,
  parentId?: string | null,
  search?: string,
  all?: boolean,
  filter?: ListPagesFilter,
  page?: ListPage,
): Promise<(PageView & { parentHidden?: true; shared?: true })[]> {
  return withIdentity(userId, async (tx) => {
    await assertWorkspace(tx, workspaceId);
    const where: Prisma.PageWhereInput = { workspaceId, isArchived: false, deletedAt: null, databaseId: null };
    if (filter?.visibility) {
      where.visibility = filter.visibility;
    }
    if (filter?.teamspaceId !== undefined) {
      where.teamspaceId = filter.teamspaceId;
    }
    if (search) {
      // A search spans the whole workspace (all parents), case-insensitive on title.
      where.title = { contains: search, mode: 'insensitive' };
    } else if (!all) {
      where.parentId = parentId ?? null;
    }
    if (page) {
      const last = page.cursor && (await tx.page.findFirst({ where: { id: page.cursor.id, workspaceId }, select: { position: true } }));
      return tx.page.findMany({
        where: page.cursor ? { ...where, OR: afterCursor(page.cursor, last?.position) } : where,
        orderBy: [{ position: 'asc' }, { id: 'asc' }],
        take: page.take,
      });
    }
    const rows = await tx.page.findMany({
      where,
      select: PAGE_VIEW,
      orderBy: PAGE_ORDER,
      ...(all && !search ? { take: 20000 } : {}),
    });
    if (all && !search && rows.length === 20000) {
      console.warn('jotbury: page list hit the 20000 cap for workspace', workspaceId);
    }
    if (all && !search) {
      // Mark pages whose parent is hidden, and private pages that have at least one grant the caller can see.
      const listedIds = new Set(rows.map((r) => r.id));
      const missingParentIds = [...new Set(rows.map((r) => r.parentId).filter((id): id is string => id !== null && !listedIds.has(id)))];
      const [readable, privateGrants] = await Promise.all([
        missingParentIds.length > 0
          ? tx.page.findMany({ where: { id: { in: missingParentIds } }, select: { id: true } })
          : Promise.resolve([]),
        tx.pagePermission.findMany({
          where: { workspaceId, page: { visibility: 'private' } },
          select: { pageId: true },
          distinct: ['pageId'],
        }),
      ]);
      const readableIds = new Set(readable.map((p) => p.id));
      const sharedIds = new Set(privateGrants.map((g) => g.pageId));
      if (missingParentIds.length > 0 || sharedIds.size > 0) {
        return rows.map((r) => {
          const parentHidden = r.parentId !== null && !listedIds.has(r.parentId) && !readableIds.has(r.parentId);
          const shared = r.visibility === 'private' && sharedIds.has(r.id);
          if (!parentHidden && !shared) return r;
          return {
            ...r,
            ...(parentHidden ? { parentHidden: true as const } : {}),
            ...(shared ? { shared: true as const } : {}),
          };
        });
      }
    }
    return rows;
  });
}

export async function getPage(userId: string, pageId: string): Promise<PageView> {
  return withIdentity(userId, async (tx) => {
    const page = await tx.page.findFirst({ where: { id: pageId, deletedAt: null }, select: PAGE_VIEW });
    if (!page) throw new NotFoundError();
    return page;
  });
}

export async function getPageWithText(userId: string, pageId: string): Promise<Page> {
  return withIdentity(userId, async (tx) => {
    const page = await tx.page.findFirst({ where: { id: pageId, deletedAt: null } });
    if (!page) throw new NotFoundError();
    return page;
  });
}

export interface UpdatePageInput {
  title?: string;
  expectedTitles?: string[];
  icon?: string | null;
  position?: string;
  parentId?: string | null;
  beforeId?: string | null;
  afterId?: string | null;
  // Stream S3: per-page display settings + lock + cover.
  fullWidth?: boolean;
  smallText?: boolean;
  font?: 'default' | 'serif' | 'mono';
  cover?: string | null;
  coverPosition?: number;
  locked?: boolean;
}

// Stream S3+fix: a locked page is fully read-only for everyone except owner and admin,
// including its position in the tree.
function assertNotLockedWrite(locked: boolean, role: string): void {
  if (!locked) return;
  if (role === 'owner' || role === 'admin') return;
  throw new ForbiddenError();
}

/** The page as it is now, for someone whose write `input` is still allowed; otherwise the refusal. */
async function readForUpdate(tx: Prisma.TransactionClient, pageId: string, role: Role, input: UpdatePageInput) {
  const before = await tx.page.findFirst({
    where: { id: pageId, deletedAt: null },
    select: {
      id: true,
      workspaceId: true,
      parentId: true,
      visibility: true,
      teamspaceId: true,
      databaseId: true,
      title: true,
      icon: true,
      position: true,
      fullWidth: true,
      smallText: true,
      font: true,
      locked: true,
      cover: true,
      coverPosition: true,
    },
  });
  if (!before) throw new NotFoundError();

  // Page-level write (private / teamspace viewers get 403, never a raw RLS 500).
  // Locked pages are fully read-only (including tree moves) for non-owner/admin callers.
  if (!(await canWritePageById(tx, pageId))) {
    throw new ForbiddenError();
  }
  assertNotLockedWrite(before.locked, role);
  if (input.locked !== undefined && !can(role, 'members.manage')) {
    throw new ForbiddenError(); // only owners and admins may lock / unlock
  }
  return before;
}

export async function updatePage(
  userId: string,
  pageId: string,
  input: UpdatePageInput,
  auditCtx?: AuditContext,
  /**
   * alwaysWrite: a title or icon sent equal to the stored one is recorded like a change (history entry, audit row), so
   * a caller that may not read the page (a pages:write key without pages:read) cannot tell its guess matched.
   */
  opts: { alwaysWrite?: boolean } = {},
  /** Notion import only (write-watch.ts). */
  watch?: WriteWatch,
) {
  let askedForLastEdits = false;
  const page = await withIdentity(userId, watched(watch, async (tx) => {
    // Workspace role AND page-level write (private / teamspace viewers get 403, never a raw RLS 500).
    const perm = await requirePageAction(tx, userId, pageId, 'content.write');
    const isTreeMove =
      input.parentId !== undefined || input.beforeId !== undefined || input.afterId !== undefined;
    if (isTreeMove) await lockPageTree(tx, perm.workspaceId); // before reading the page's place and before any page lock
    let role = perm.role;
    let before = await readForUpdate(tx, pageId, role, input);

    let coverValue: string | null | undefined;
    if (input.cover !== undefined) {
      const parsed = parseCover(input.cover);
      if (!parsed) throw new BadRequestError('invalid cover');
      if (parsed.kind === 'image') {
        // The cover image must belong to THIS page and be readable by the caller.
        const img = await tx.image.findFirst({
          where: { id: parsed.imageId, pageId, workspaceId: before.workspaceId },
          select: { id: true },
        });
        if (!img) throw new BadRequestError('cover image must belong to this page');
      }
      coverValue = input.cover;
    }

    const planMove = () => prepareTreeMove(tx, userId, role, before, input);
    let movePlan = isTreeMove ? await planMove() : null;

    // Whoever is typing on it may not write it any more once it is locked: what they have typed so far is saved first.
    const locks = () => input.locked && !before.locked;
    if (locks() && !askedForLastEdits) {
      askedForLastEdits = true; // when this runs again
      lastEditsFirst(pageId);
    }
    // The page and (for a database row) the page hosting its database: one ordered lock before the first write
    // (page-locks.ts).
    await ensurePagesLocked(tx, before.workspaceId, [pageId]);
    await watch?.before?.(tx);
    if (isTreeMove) {
      // Whoever held the lock may have locked this page or the new parent, put one in the trash or taken the caller's
      // role away: the move is decided again on what is true now.
      role = (await requirePageAction(tx, userId, pageId, 'content.write')).role;
      before = await readForUpdate(tx, pageId, role, input);
      // The page is not among the siblings it was to be put between any more. Its new siblings have a turn of their own
      // (placePage), which must not be waited for while holding a page.
      if (movePlan && input.parentId === undefined && before.parentId !== movePlan.parentId) throw new PageMovedConflictError();
      movePlan = await planMove();
    }
    if (input.expectedTitles) {
      // Read again under the lock: somebody else may have renamed or deleted the page since.
      before = await readForUpdate(tx, pageId, role, input);
      checkStoredTitle(before.title, input.expectedTitles, input.title);
    }
    if (locks()) guardLiveEdits(tx, pageId); // last: a request that is refused holds nobody up

    const wantsAutoIcon =
      input.icon === undefined && typeof input.title === 'string' && input.title.trim().length > 0;
    const updated = await tx.page.update({
      where: { id: pageId },
      data: {
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.icon !== undefined ? { icon: input.icon } : {}),
        ...(movePlan
          ? { parentId: movePlan.parentId, position: movePlan.position }
          : input.position !== undefined
            ? { position: input.position }
            : {}),
        ...(input.fullWidth !== undefined ? { fullWidth: input.fullWidth } : {}),
        ...(input.smallText !== undefined ? { smallText: input.smallText } : {}),
        ...(input.font !== undefined ? { font: input.font } : {}),
        ...(input.cover !== undefined ? { cover: coverValue } : {}),
        ...(input.coverPosition !== undefined
          ? { coverPosition: clampCoverPosition(input.coverPosition) }
          : {}),
        ...(input.locked !== undefined ? { locked: input.locked } : {}),
        updatedBy: userId,
      },
    }).catch(refusedWrite);
    let finalPage = updated;
    if (wantsAutoIcon) {
      // Conditional write in one statement: only a still-null icon is filled, so an explicit removal ('')
      // or choice is never overwritten by a stale read.
      await tx.page.updateMany({
        where: { id: pageId, icon: null },
        data: { icon: emojiForTitle(input.title as string) },
      });
      finalPage = (await tx.page.findFirst({ where: { id: pageId } })) ?? updated;
    }

    const titleChanged = input.title !== undefined && (finalPage.title !== before.title || opts.alwaysWrite === true);
    const iconChanged = input.icon !== undefined && (finalPage.icon !== before.icon || opts.alwaysWrite === true);
    if (titleChanged || iconChanged) {
      const docBlock = await tx.block.findFirst({
        where: { pageId, type: 'doc', deletedAt: null },
        orderBy: { position: 'asc' },
        select: { content: true },
      });
      await recordVersion(tx, {
        userId,
        authorKind: 'user',
        pageId,
        workspaceId: finalPage.workspaceId,
        reason: titleChanged ? 'title' : 'icon',
        title: finalPage.title,
        icon: finalPage.icon,
        content: parseDocJson(docBlock?.content),
        alwaysRecord: opts.alwaysWrite,
      });
      const fields: string[] = [];
      if (titleChanged) fields.push('title');
      if (iconChanged) fields.push('icon');
      await audit(
        {
          workspaceId: finalPage.workspaceId,
          actorUserId: userId,
          action: AUDIT_ACTIONS.PAGE_UPDATE,
          targetType: 'page',
          targetId: pageId,
          ip: auditCtx?.ip ?? null,
          requestId: auditCtx?.requestId ?? null,
        tokenId: auditCtx?.tokenId ?? null,
          meta: { fields },
        },
        tx,
        { strict: true },
      );
    }

    const parentChanged = finalPage.parentId !== before.parentId;
    const positionChanged = finalPage.position !== before.position;
    if ((isTreeMove || input.position !== undefined) && (parentChanged || positionChanged)) {
      const movedFields: string[] = [];
      if (parentChanged) movedFields.push('parentId');
      if (positionChanged) movedFields.push('position');
      await audit(
        {
          workspaceId: finalPage.workspaceId,
          actorUserId: userId,
          action: AUDIT_ACTIONS.PAGE_MOVE,
          targetType: 'page',
          targetId: pageId,
          ip: auditCtx?.ip ?? null,
          requestId: auditCtx?.requestId ?? null,
          tokenId: auditCtx?.tokenId ?? null,
          meta: { fields: movedFields },
        },
        tx,
        { strict: true },
      );
    }

    // Stream S3: audit settings/cover changes and lock transitions.
    const settingsFields: string[] = [];
    if (input.fullWidth !== undefined && finalPage.fullWidth !== before.fullWidth) settingsFields.push('fullWidth');
    if (input.smallText !== undefined && finalPage.smallText !== before.smallText) settingsFields.push('smallText');
    if (input.font !== undefined && finalPage.font !== before.font) settingsFields.push('font');
    if (input.cover !== undefined && finalPage.cover !== before.cover) settingsFields.push('cover');
    if (
      input.coverPosition !== undefined &&
      finalPage.coverPosition !== before.coverPosition
    ) {
      settingsFields.push('coverPosition');
    }
    if (settingsFields.length > 0) {
      await audit(
        {
          workspaceId: finalPage.workspaceId,
          actorUserId: userId,
          action: AUDIT_ACTIONS.PAGE_SETTINGS_UPDATE,
          targetType: 'page',
          targetId: pageId,
          ip: auditCtx?.ip ?? null,
          requestId: auditCtx?.requestId ?? null,
          tokenId: auditCtx?.tokenId ?? null,
          meta: { fields: settingsFields },
        },
        tx,
        { strict: true },
      );
    }
    if (input.locked !== undefined && finalPage.locked !== before.locked) {
      await audit(
        {
          workspaceId: finalPage.workspaceId,
          actorUserId: userId,
          action: finalPage.locked ? AUDIT_ACTIONS.PAGE_LOCK : AUDIT_ACTIONS.PAGE_UNLOCK,
          targetType: 'page',
          targetId: pageId,
          ip: auditCtx?.ip ?? null,
          requestId: auditCtx?.requestId ?? null,
          tokenId: auditCtx?.tokenId ?? null,
          meta: { locked: finalPage.locked },
        },
        tx,
        { strict: true },
      );
    }

    return finalPage;
  }));
  if (input.locked) await recheckCollabPageAccess(pageId);
  return page;
}

const MAX_DELETE_TREE = 10000;

// Soft delete (move to trash): marks the page and its non-trashed descendants with
// deleted_at / deleted_by. Images are preserved until explicit permanent deletion.
export async function deletePage(userId: string, pageId: string, auditCtx?: AuditContext) {
  return withIdentity(userId, async (tx) => {
    const root = await requirePageAction(tx, userId, pageId, 'content.write');
    if (!(await canWritePageById(tx, pageId))) {
      throw new ForbiddenError();
    }
    const liveRoot = await tx.page.findFirst({
      where: { id: root.id, workspaceId: root.workspaceId, deletedAt: null },
      select: { id: true },
    });
    if (!liveRoot) throw new NotFoundError();

    // OFFSET 0 keeps the two lookups apart; joined with OR every page found was compared with every page of the workspace, and 900 rows ran into the 5 second limit.
    const rows = await tx.$queryRaw<{ id: string }[]>`
      WITH RECURSIVE tree(id) AS (
        SELECT id FROM pages WHERE id = ${root.id} AND workspace_id = ${root.workspaceId} AND deleted_at IS NULL
        UNION
        SELECT child.id
          FROM tree t
          CROSS JOIN LATERAL (
            (SELECT p.id, p.deleted_at FROM pages p
              WHERE p.parent_id = t.id AND p.workspace_id = (SELECT ${root.workspaceId}::text)
              OFFSET 0)
            UNION ALL
            (SELECT p.id, p.deleted_at FROM databases d JOIN pages p ON p.database_id = d.id
              AND p.workspace_id = (SELECT ${root.workspaceId}::text)
              WHERE d.page_id = t.id
              OFFSET 0)
          ) child
         -- the date out here and the workspace as a sub-select: see listTrash
         WHERE child.deleted_at IS NULL
      )
      SELECT id FROM tree LIMIT 10001
    `;
    if (rows.length > MAX_DELETE_TREE) {
      throw new Error('page tree too large');
    }
    const ids = rows.map((r) => r.id);
    if (!can(root.role, 'members.manage')) {
      const lockedInSubtree = await tx.page.findFirst({
        where: { id: { in: ids }, workspaceId: root.workspaceId, locked: true },
        select: { id: true },
      });
      if (lockedInSubtree) throw new ForbiddenError();
    }
    const now = new Date();
    await ensurePagesLocked(tx, root.workspaceId, ids);

    await tx.page.updateMany({
      where: { id: { in: ids }, workspaceId: root.workspaceId, deletedAt: null },
      data: { deletedAt: now, deletedBy: userId },
    });

    await audit(
      {
        workspaceId: root.workspaceId,
        actorUserId: userId,
        action: AUDIT_ACTIONS.PAGE_DELETE,
        targetType: 'page',
        targetId: root.id,
        ip: auditCtx?.ip ?? null,
        requestId: auditCtx?.requestId ?? null,
        tokenId: auditCtx?.tokenId ?? null,
        meta: { trashedCount: ids.length },
      },
      tx,
      { strict: true },
    );

    return { ok: true, deleted: ids.length, deletedIds: ids };
  });
}
