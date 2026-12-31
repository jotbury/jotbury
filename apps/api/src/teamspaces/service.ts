import type { Prisma } from '@prisma/client';
import { refusedWrite } from '../databases/page-access.ts';
import { ensurePagesLocked, PageMovedConflictError } from '../page-locks.ts';
import { withIdentity } from '../middleware/auth.ts';
import { ForbiddenError, NotFoundError, can, getMemberRole, requireRole } from '../permissions.ts';
import { audit, AUDIT_ACTIONS, type AuditContext } from '../audit.ts';
import {
  guardLiveEdits,
  invalidateCollabForUserInWorkspace,
  lastEditsFirst,
  LiveEditsNotSavedError,
  liveState,
  recheckCollabPageAccess,
} from '../collab/invalidate.ts';
import { lockGuestCap, removeGuestsFromPrivatePages } from '../guests/service.ts';
import { notifyKind } from '../mail/notify.ts';
import { renderTeamspaceAdded } from '../mail/templates.ts';
import type { PageVisibility } from '../pages/service.ts';
import { PAGE_VIEW } from '../pages/page-view.ts';
import { loadMoveCaller, mayAddToTeamspace, mayLeaveSpace, mayMakePrivate, movedPageIds, pagesMadePrivate } from '../pages/move-rights.ts';

export const TEAMSPACE_ROLES = ['owner', 'editor', 'commenter', 'viewer'] as const;
export type TeamspaceRole = (typeof TEAMSPACE_ROLES)[number];

export class TeamspaceNotEmptyError extends Error {
  constructor() {
    super('teamspace is not empty');
  }
}

export class InvalidMemberError extends Error {
  constructor(msg = 'user is not a member of this workspace') {
    super(msg);
  }
}

async function assertTeamspaceManager(
  tx: Prisma.TransactionClient,
  userId: string,
  teamspaceId: string,
): Promise<{ id: string; workspaceId: string; name: string }> {
  const ts = await tx.teamspace.findFirst({
    where: { id: teamspaceId },
    select: { id: true, workspaceId: true, name: true },
  });
  if (!ts) throw new NotFoundError();
  const wsRole = await getMemberRole(tx, userId, ts.workspaceId);
  if (!wsRole) throw new NotFoundError();
  if (can(wsRole, 'members.manage')) return ts;
  const tsMember = await tx.teamspaceMember.findUnique({
    where: { teamspaceId_userId: { teamspaceId: ts.id, userId } },
    select: { role: true },
  });
  if (tsMember?.role === 'owner') return ts;
  throw new ForbiddenError();
}

export async function listTeamspaces(userId: string, workspaceId: string) {
  return withIdentity(userId, async (tx) => {
    const wsRole = await getMemberRole(tx, userId, workspaceId);
    if (!wsRole) throw new NotFoundError();
    const rows = await tx.teamspace.findMany({
      where: { workspaceId },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
      include: {
        members: {
          select: { userId: true, role: true },
        },
      },
    });
    return rows.map((t) => {
      const mine = t.members.find((m) => m.userId === userId);
      return {
        id: t.id,
        workspaceId: t.workspaceId,
        name: t.name,
        icon: t.icon,
        defaultRole: t.defaultRole as TeamspaceRole,
        isDefault: t.isDefault,
        createdBy: t.createdBy,
        createdAt: t.createdAt,
        memberCount: t.members.length,
        myRole: (mine?.role as TeamspaceRole | undefined) ?? null,
      };
    });
  });
}

export async function createTeamspace(
  userId: string,
  workspaceId: string,
  input: { name: string; icon?: string | null; defaultRole?: TeamspaceRole; isDefault?: boolean },
  auditCtx?: AuditContext,
) {
  return withIdentity(userId, async (tx) => {
    await requireRole(tx, userId, workspaceId, 'members.manage');
    const created = await tx.teamspace.create({
      data: {
        workspaceId,
        name: input.name.trim(),
        icon: input.icon ?? null,
        defaultRole: input.defaultRole ?? 'editor',
        isDefault: input.isDefault ?? false,
        createdBy: userId,
      },
    });
    // Creator is automatically added as teamspace owner.
    await tx.teamspaceMember.create({
      data: {
        teamspaceId: created.id,
        userId,
        role: 'owner',
      },
    });
    await audit(
      {
        workspaceId,
        actorUserId: userId,
        action: AUDIT_ACTIONS.TEAMSPACE_CREATE,
        targetType: 'teamspace',
        targetId: created.id,
        ip: auditCtx?.ip ?? null,
        requestId: auditCtx?.requestId ?? null,
        meta: { defaultRole: created.defaultRole },
      },
      tx,
      { strict: true },
    );
    return {
      ...created,
      defaultRole: created.defaultRole as TeamspaceRole,
      memberCount: 1,
      myRole: 'owner' as TeamspaceRole,
    };
  });
}

export async function updateTeamspace(
  userId: string,
  teamspaceId: string,
  input: { name?: string; icon?: string | null; defaultRole?: TeamspaceRole },
  auditCtx?: AuditContext,
) {
  return withIdentity(userId, async (tx) => {
    const existing = await tx.teamspace.findFirst({
      where: { id: teamspaceId },
      select: { id: true, workspaceId: true },
    });
    if (!existing) throw new NotFoundError();
    await requireRole(tx, userId, existing.workspaceId, 'members.manage');
    const updated = await tx.teamspace.update({
      where: { id: teamspaceId },
      data: {
        ...(input.name !== undefined ? { name: input.name.trim() } : {}),
        ...(input.icon !== undefined ? { icon: input.icon } : {}),
        ...(input.defaultRole !== undefined ? { defaultRole: input.defaultRole } : {}),
      },
    });
    const fields: string[] = [];
    if (input.name !== undefined) fields.push('name');
    if (input.icon !== undefined) fields.push('icon');
    if (input.defaultRole !== undefined) fields.push('defaultRole');
    if (fields.length > 0) {
      await audit(
        {
          workspaceId: existing.workspaceId,
          actorUserId: userId,
          action: AUDIT_ACTIONS.TEAMSPACE_UPDATE,
          targetType: 'teamspace',
          targetId: teamspaceId,
          ip: auditCtx?.ip ?? null,
          requestId: auditCtx?.requestId ?? null,
          meta: { fields },
        },
        tx,
        { strict: true },
      );
    }
    return updated;
  });
}

export async function deleteTeamspace(userId: string, teamspaceId: string, auditCtx?: AuditContext) {
  return withIdentity(userId, async (tx) => {
    const existing = await tx.teamspace.findFirst({
      where: { id: teamspaceId },
      select: { id: true, workspaceId: true },
    });
    if (!existing) throw new NotFoundError();
    await requireRole(tx, userId, existing.workspaceId, 'members.manage');

    const countRows = await tx.$queryRawUnsafe<{ cnt: number }[]>(
      `SELECT public.teamspace_page_count($1) AS cnt`,
      teamspaceId,
    );
    const pageCount = countRows[0]?.cnt ?? 0;
    if (pageCount > 0) {
      throw new TeamspaceNotEmptyError();
    }

    await tx.teamspace.delete({ where: { id: teamspaceId } });
    await audit(
      {
        workspaceId: existing.workspaceId,
        actorUserId: userId,
        action: AUDIT_ACTIONS.TEAMSPACE_DELETE,
        targetType: 'teamspace',
        targetId: teamspaceId,
        ip: auditCtx?.ip ?? null,
        requestId: auditCtx?.requestId ?? null,
      },
      tx,
      { strict: true },
    );
    return { ok: true };
  });
}

export async function listTeamspaceMembers(userId: string, teamspaceId: string) {
  return withIdentity(userId, async (tx) => {
    const ts = await tx.teamspace.findFirst({
      where: { id: teamspaceId },
      select: { id: true, workspaceId: true },
    });
    if (!ts) throw new NotFoundError();
    const wsRole = await getMemberRole(tx, userId, ts.workspaceId);
    if (!wsRole) throw new NotFoundError();
    return tx.teamspaceMember.findMany({
      where: { teamspaceId },
      include: { user: { select: { id: true, name: true, email: true } } },
      orderBy: { createdAt: 'asc' },
    });
  });
}

export async function upsertTeamspaceMember(
  userId: string,
  teamspaceId: string,
  targetUserId: string,
  role: TeamspaceRole,
  auditCtx?: AuditContext,
) {
  const { row, isNew, workspaceId, teamspaceName } = await withIdentity(userId, async (tx) => {
    const ts = await assertTeamspaceManager(tx, userId, teamspaceId);
    // Only members of the workspace can be added to a teamspace.
    const wsMember = await tx.workspaceMember.findFirst({
      where: { workspaceId: ts.workspaceId, userId: targetUserId },
      select: { userId: true },
    });
    if (!wsMember) {
      throw new InvalidMemberError();
    }
    const existing = await tx.teamspaceMember.findUnique({
      where: { teamspaceId_userId: { teamspaceId, userId: targetUserId } },
      select: { userId: true },
    });
    const row = await tx.teamspaceMember.upsert({
      where: { teamspaceId_userId: { teamspaceId, userId: targetUserId } },
      create: { teamspaceId, userId: targetUserId, role },
      update: { role },
      include: { user: { select: { id: true, name: true, email: true } } },
    });
    await audit(
      {
        workspaceId: ts.workspaceId,
        actorUserId: userId,
        action: AUDIT_ACTIONS.TEAMSPACE_MEMBER_CHANGE,
        targetType: 'teamspace',
        targetId: teamspaceId,
        ip: auditCtx?.ip ?? null,
        requestId: auditCtx?.requestId ?? null,
        meta: { memberUserId: targetUserId, op: 'upsert', role },
      },
      tx,
      { strict: true },
    );
    return { row, isNew: !existing, workspaceId: ts.workspaceId, teamspaceName: ts.name };
  });

  invalidateCollabForUserInWorkspace(workspaceId, targetUserId, 'teamspace_member_changed');

  if (isNew) {
    await notifyKind({
      kind: 'teamspace_added',
      recipientUserId: targetUserId,
      actorUserId: userId,
      workspaceId,
      render: ({ baseUrl, preferencesLink, actorName, workspaceName }) =>
        renderTeamspaceAdded({
          teamspaceName,
          workspaceName,
          addedByName: actorName,
          link: `${baseUrl}/`,
          preferencesLink,
        }),
    });
  }

  return row;
}

export async function removeTeamspaceMember(
  userId: string,
  teamspaceId: string,
  targetUserId: string,
  auditCtx?: AuditContext,
) {
  const { workspaceId } = await withIdentity(userId, async (tx) => {
    const ts = await assertTeamspaceManager(tx, userId, teamspaceId);
    const existing = await tx.teamspaceMember.findUnique({
      where: { teamspaceId_userId: { teamspaceId, userId: targetUserId } },
      select: { userId: true },
    });
    if (!existing) throw new NotFoundError();
    await tx.teamspaceMember.delete({
      where: { teamspaceId_userId: { teamspaceId, userId: targetUserId } },
    });
    await audit(
      {
        workspaceId: ts.workspaceId,
        actorUserId: userId,
        action: AUDIT_ACTIONS.TEAMSPACE_MEMBER_CHANGE,
        targetType: 'teamspace',
        targetId: teamspaceId,
        ip: auditCtx?.ip ?? null,
        requestId: auditCtx?.requestId ?? null,
        meta: { memberUserId: targetUserId, op: 'remove' },
      },
      tx,
      { strict: true },
    );
    return { workspaceId: ts.workspaceId };
  });
  invalidateCollabForUserInWorkspace(workspaceId, targetUserId, 'teamspace_member_removed');
  return { ok: true };
}

/** 10,000 pages (MAX_MOVE_TREE) take about four seconds on a busy machine, too close to the usual limit of five. */
const LARGE_MOVE = { timeout: 15_000 };

/** Nobody types on a page in the trash, and what is still unsaved there could not be saved. */
const openPages = (pages: Array<{ id: string; deletedAt: Date | null }>): string[] => pages.filter((p) => !p.deletedAt).map((p) => p.id);

/**
 * What moving a page to another space comes to as things stand now, or its refusal. Who may move it and where to:
 * pages/move-rights.ts, the same rules the web app is told (canMoveSpace, move-targets).
 */
async function planSpaceMove(
  tx: Prisma.TransactionClient,
  userId: string,
  pageId: string,
  input: { visibility: PageVisibility; teamspaceId?: string | null },
) {
  const page = await tx.page.findFirst({
    where: { id: pageId },
    select: {
      id: true,
      workspaceId: true,
      parentId: true,
      visibility: true,
      teamspaceId: true,
      createdBy: true,
      locked: true,
      databaseId: true,
    },
  });
  if (!page) throw new NotFoundError();
  await requireRole(tx, userId, page.workspaceId, 'content.write');
  const caller = await loadMoveCaller(tx, userId, page.workspaceId);
  if (!mayLeaveSpace(caller, page)) throw new ForbiddenError();

  let targetTeamspaceId: string | null = null;
  if (input.visibility === 'teamspace') {
    if (!input.teamspaceId) throw new NotFoundError();
    const targetTs = await tx.teamspace.findFirst({
      where: { id: input.teamspaceId, workspaceId: page.workspaceId },
      select: { id: true },
    });
    if (!targetTs) throw new NotFoundError();
    if (!mayAddToTeamspace(caller, targetTs.id)) throw new ForbiddenError();
    targetTeamspaceId = targetTs.id;
  }

  // The entire subtree, in this transaction, including database row pages whose host database lives on any page of it.
  const ids = await movedPageIds(tx, caller, page);
  if (ids === 'too large') throw new Error('page tree too large');
  if (ids === 'held') throw new ForbiddenError();
  if (input.visibility === 'private' && !(await mayMakePrivate(tx, caller, page, ids))) throw new ForbiddenError();

  // Detach from parent if parent lives in a different space/visibility.
  let detachParent = false;
  if (page.parentId) {
    const parent = await tx.page.findFirst({
      where: { id: page.parentId, workspaceId: page.workspaceId },
      select: { visibility: true, teamspaceId: true },
    });
    if (!parent || parent.visibility !== input.visibility || parent.teamspaceId !== targetTeamspaceId) {
      detachParent = true;
    }
  }
  return { page, targetTeamspaceId, ids, detachParent };
}

/**
 * Moves a page and everything inside it to another space. The one way a page that exists becomes private; what is created
 * in a private place (a sub-page, an import, a copy) is a new page and has no guests. Every page that becomes private loses
 * its guests and its open guest invites in the same transaction (2026-12-22), and the answer says how many people that were.
 */
export async function movePageSpace(
  userId: string,
  pageId: string,
  input: { visibility: PageVisibility; teamspaceId?: string | null },
  auditCtx?: AuditContext,
) {
  const makesPrivate = input.visibility === 'private';
  let askedForLastEdits = false;
  let savesFirst = true;
  const move = () => withIdentity(userId, async (tx) => {
    const known = await planSpaceMove(tx, userId, pageId, input);
    if (makesPrivate) {
      // Whoever is typing on a page may lose it now: what they have typed so far is saved first.
      if (!askedForLastEdits) {
        askedForLastEdits = true; // this runs again
        lastEditsFirst(openPages(await pagesMadePrivate(tx, known.ids.filter((id) => liveState(id) !== 'none'))), userId);
      }
      await lockGuestCap(tx, known.page.workspaceId); // before the page locks: whoever adds a guest takes it first, too
    }
    await ensurePagesLocked(tx, known.page.workspaceId, known.ids); // one ordered lock before the first write (page-locks.ts)
    // Whoever held one of the pages may have locked it, given it another author, added a page or taken the caller's
    // role away: the move is decided again on what is true now.
    const { page, targetTeamspaceId, ids, detachParent } = await planSpaceMove(tx, userId, pageId, input);
    await ensurePagesLocked(tx, page.workspaceId, ids);
    const madePrivate = makesPrivate ? await pagesMadePrivate(tx, ids) : [];
    guardLiveEdits(tx, openPages(madePrivate), userId, savesFirst); // last: a request that is refused holds nobody up
    const { count } = await tx.page
      .updateMany({
        where: { id: { in: ids }, workspaceId: page.workspaceId },
        data: {
          visibility: input.visibility,
          teamspaceId: targetTeamspaceId,
          updatedBy: userId,
        },
      })
      .catch(refusedWrite);
    // Row-level security skips a page the caller may not write without an error. That is right for somebody else's
    // private page inside, which stays behind, and for no other page.
    if (count < ids.length) {
      const staying = await tx.page.count({
        where: { id: { in: ids }, visibility: 'private', OR: [{ createdBy: null }, { createdBy: { not: userId } }] },
      });
      if (count + staying < ids.length) throw new PageMovedConflictError();
    }

    if (detachParent) {
      await tx.page
        .update({
          where: { id: page.id },
          data: { parentId: null, updatedBy: userId },
        })
        .catch(refusedWrite);
    }

    await audit(
      {
        workspaceId: page.workspaceId,
        actorUserId: userId,
        action: AUDIT_ACTIONS.PAGE_MOVE_SPACE,
        targetType: 'page',
        targetId: page.id,
        ip: auditCtx?.ip ?? null,
        requestId: auditCtx?.requestId ?? null,
        meta: {
          fromVisibility: page.visibility,
          toVisibility: input.visibility,
          teamspaceId: targetTeamspaceId,
          movedCount: ids.length,
        },
      },
      tx,
      { strict: true },
    );

    const removed = await removeGuestsFromPrivatePages(tx, userId, page.workspaceId, madePrivate.map((p) => p.id), auditCtx);
    const updatedRoot = await tx.page.findFirst({ where: { id: page.id }, select: PAGE_VIEW });
    return {
      ok: true,
      moved: ids.length,
      movedIds: ids,
      page: updatedRoot,
      ...removed,
    };
  }, LARGE_MOVE);
  const { closeSessions, ...result } = await move().catch((err: unknown) => {
    // Nobody may keep a page from becoming private by typing what cannot be saved (more different words than the search
    // index takes, for example). The words stay in the live page and are saved from there as soon as that is possible.
    if (!(err instanceof LiveEditsNotSavedError)) throw err;
    savesFirst = false;
    return move();
  });
  closeSessions();
  await Promise.all(result.movedIds.map((id) => recheckCollabPageAccess(id)));
  return result;
}
