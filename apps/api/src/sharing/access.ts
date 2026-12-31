import { buildPagePath } from '@jotbury/shared';
import type { Prisma } from '@prisma/client';
import { withIdentity } from '../middleware/auth.ts';
import { canManagePageShare, lockAndRequireShareManage } from '../databases/page-access.ts';
import {
  can,
  getMemberRole,
  NotFoundError,
  requirePageAction,
  requireRole,
} from '../permissions.ts';
import { audit, AUDIT_ACTIONS, type AuditContext } from '../audit.ts';
import { flushCollabRoom, liveState, recheckCollabPageAccess, revokeCollabForUserOnPages } from '../collab/invalidate.ts';
import { guestsEnabled } from '../guests/config.ts';
import {
  grantGuest,
  guestGranteesForPage,
  guestPendingInvitesForPage,
  isDowngrade,
  isGuestOf,
  lockGuest,
  lockGuestCap,
  spaceOfPage,
} from '../guests/service.ts';
import { maskEmail } from '../members/service.ts';
import { PageMovedConflictError } from '../page-locks.ts';
import { notifyKind } from '../mail/notify.ts';
import { renderAccessRemoved, renderShareNotice } from '../mail/templates.ts';

// Jotbury — page grants + share-link settings (backlog 6, backend only).
//
// A grant (page_permissions row) lets an EXISTING workspace member reach a
// restricted (private/teamspace) page, or be raised on one page, but
// never exceeds the member's workspace role: effective access is the LOWER of
// (grant role, workspace role). Enforced in rls.sql section 14; this service
// adds the API-level rules RLS cannot express:
//   - grants for non-members are rejected (400);
//   - you cannot grant yourself (400);
//   - the page's owner and workspace owners/admins cannot be downgraded below
//     their own access (only an 'editor' grant is accepted for them, which
//     changes nothing).

export type PageGrantRole = 'viewer' | 'commenter' | 'editor';

export class BadInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BadInputError';
  }
}

export interface PageAccessLink {
  token: string;
  permission: string;
  expiresAt: string | null;
  allowIndexing: boolean;
}

export interface PageAccessGrant {
  userId: string;
  name: string;
  email: string;
  role: string;
  /** Guests (behind JOTBURY_GUESTS): true when the grantee is a guest, not a member. */
  guest?: boolean;
}

export interface PageAccessView {
  link: PageAccessLink | null;
  grants: PageAccessGrant[];
  visibility: string;
  teamspaceId: string | null;
  canManage: boolean;
  /** A private row whose table is shared: whoever has access to the table has it to the row. */
  sharedThroughTable?: true;
  /** Guests (behind JOTBURY_GUESTS, share managers only): pending guest invites on this page, address masked. */
  pendingGuestInvites?: PendingGuestInvite[];
}

export interface PendingGuestInvite {
  id: string;
  maskedEmail: string;
  role: string;
  expiresAt: string;
}

// share.manage on the page: workspace role owner/admin/editor AND page-level write.
async function requireShareManage(
  tx: Prisma.TransactionClient,
  userId: string,
  pageId: string,
): Promise<{ id: string; workspaceId: string }> {
  const page = await requirePageAction(tx, userId, pageId, 'share.manage');
  await lockAndRequireShareManage(tx, page.workspaceId, pageId);
  return page;
}

// GET /pages/:id/access — readable by anyone who can read the page; the link
// and the grants list are visible only to share managers.
export async function getPageAccess(userId: string, pageId: string): Promise<PageAccessView> {
  return withIdentity(userId, async (tx) => {
    const page = await tx.page.findFirst({
      where: { id: pageId },
      select: {
        id: true,
        workspaceId: true,
        visibility: true,
        teamspaceId: true,
        database: { select: { pageId: true } },
      },
    });
    if (!page) throw new NotFoundError();

    const role = await getMemberRole(tx, userId, page.workspaceId);
    const canManage = can(role, 'share.manage') && (await canManagePageShare(tx, pageId));

    let link: PageAccessLink | null = null;
    let grants: PageAccessGrant[] = [];
    let pendingGuestInvites: PendingGuestInvite[] | null = null;
    if (canManage) {
      const [share, permRows] = await Promise.all([
        tx.pageShare.findUnique({ where: { pageId: page.id } }),
        tx.pagePermission.findMany({ where: { pageId: page.id } }),
      ]);
      // Users are read separately (not as a required relation): a guest grantee is not visible through the users
      // policy, and a required relation that comes back empty would fail the whole query.
      const users = await tx.user.findMany({
        where: { id: { in: permRows.map((p) => p.userId) } },
        select: { id: true, name: true, email: true },
      });
      const userById = new Map(users.map((u) => [u.id, u]));
      link = share
        ? {
            token: share.token,
            permission: share.permission,
            expiresAt: share.expiresAt ? share.expiresAt.toISOString() : null,
            allowIndexing: share.allowIndexing,
          }
        : null;
      // Guests are not visible through the users policy; their display data comes from the page-scoped
      // guest_grantees_for_page function (share managers only).
      const guestInfo = guestsEnabled() ? await guestGranteesForPage(tx, page.id) : new Map<string, { name: string; email: string }>();
      if (guestsEnabled()) {
        pendingGuestInvites = (await guestPendingInvitesForPage(tx, page.id)).map((i) => ({
          id: i.id,
          maskedEmail: maskEmail(i.email),
          role: i.role,
          expiresAt: i.expiresAt.toISOString(),
        }));
      }
      grants = permRows.map((p) => {
        const g = guestInfo.get(p.userId);
        const u = userById.get(p.userId);
        return {
          userId: p.userId,
          name: g?.name ?? u?.name ?? '',
          email: g?.email ?? u?.email ?? '',
          role: p.role,
          ...(g ? { guest: true } : {}),
        };
      });
    }
    let sharedThroughTable = false;
    if (page.visibility === 'private' && page.database) {
      const tableGrant = await tx.pagePermission.findFirst({
        where: { pageId: page.database.pageId },
        select: { id: true },
      });
      sharedThroughTable = tableGrant !== null;
    }
    return {
      link,
      grants,
      visibility: page.visibility,
      teamspaceId: page.teamspaceId,
      canManage,
      ...(sharedThroughTable ? { sharedThroughTable: true as const } : {}),
      ...(pendingGuestInvites ? { pendingGuestInvites } : {}),
    };
  });
}

/** The rows of the table that this page hosts, as far as the caller sees them. */
async function rowsOfTable(userId: string, pageId: string): Promise<string[]> {
  const rows = await withIdentity(userId, (tx) => tx.page.findMany({ where: { database: { pageId } }, select: { id: true } }));
  return rows.map((r) => r.id);
}

// Recheck live collab sessions on the page itself and, if it hosts a table, on any live rows.
async function recheckLiveAccess(pageId: string, rowIds: string[]): Promise<void> {
  const liveRowIds = rowIds.filter((id) => liveState(id) !== 'none');
  await Promise.all([pageId, ...liveRowIds].map((id) => recheckCollabPageAccess(id)));
}

// PUT /pages/:id/access/grants — upsert a grant for a workspace member.
export async function setPageGrant(
  userId: string,
  pageId: string,
  targetUserId: string,
  role: PageGrantRole,
  auditCtx?: AuditContext,
): Promise<{ created: boolean; role: PageGrantRole }> {
  let notice:
    | { pageTitle: string; workspaceId: string; granteeId: string }
    | null = null;
  let guestChange: { previousRole: string | null } | null = null;
  // Guests: a first guest grant rebuilds the stored Y state from the doc block, so the page's live edits are written
  // there first (outside the transaction). A failure only matters if the grantee turns out to be a guest.
  let flushError: unknown = null;
  if (guestsEnabled()) await flushCollabRoom(pageId).catch((e: unknown) => (flushError = e));

  const result = await withIdentity(userId, async (tx) => {
    const page = await tx.page.findFirst({
      where: { id: pageId },
      select: {
        id: true, workspaceId: true, createdBy: true, title: true, visibility: true,
        database: { select: { page: { select: { createdBy: true } } } },
      },
    });
    if (!page) throw new NotFoundError();

    await requireRole(tx, userId, page.workspaceId, 'share.manage');
    // A guest's grant takes the cap lock. A move to private takes it before its page locks, so this does, too.
    if (guestsEnabled() && (await isGuestOf(tx, page.workspaceId, targetUserId))) await lockGuestCap(tx, page.workspaceId);
    await lockAndRequireShareManage(tx, page.workspaceId, pageId);
    // Validate the body only after the caller is known to be allowed to see and manage the page, so an outsider
    // always gets the same 404 whatever they send.
    if (targetUserId === userId) {
      throw new BadInputError('cannot grant access to yourself');
    }

    const member = await tx.workspaceMember.findFirst({
      where: { workspaceId: page.workspaceId, userId: targetUserId },
      select: { role: true },
    });
    if (!member) {
      // Guests (behind JOTBURY_GUESTS): an existing guest's grant is created or changed through the guest path
      // (lock, database/clean-document refusals, cap). Anyone else who is not a member is still refused.
      if (guestsEnabled() && (await isGuestOf(tx, page.workspaceId, targetUserId))) {
        // Made private while this waited for the locks: it was not meant for a private page.
        if ((await spaceOfPage(tx, pageId)) !== page.visibility) throw new PageMovedConflictError();
        // The flush failure refuses only a first guest grant (grantGuest decides once it knows had_guest_access).
        const r = await grantGuest(userId, pageId, targetUserId, role, { ...auditCtx }, tx, flushError);
        guestChange = { previousRole: r.previousRole };
        return { created: r.created, role };
      }
      throw new BadInputError('grants are only supported for workspace members');
    }

    // The page's owner and workspace owners/admins already have full access to
    // this page; only an 'editor' grant (which changes nothing for them) is
    // accepted — anything lower would downgrade them below their own access.
    // Having added a row to a table gives no rights of its own: there it is the owner of the table.
    const ownerId = page.database ? page.database.page.createdBy : page.createdBy;
    const isProtected =
      member.role === 'owner' || member.role === 'admin' || ownerId === targetUserId;
    if (isProtected && role !== 'editor') {
      throw new BadInputError('cannot downgrade the page owner or a workspace owner/admin');
    }

    const existing = await tx.pagePermission.findUnique({
      where: { pageId_userId: { pageId, userId: targetUserId } },
      select: { id: true },
    });
    const grant = await tx.pagePermission.upsert({
      where: { pageId_userId: { pageId, userId: targetUserId } },
      update: { role },
      create: {
        pageId,
        userId: targetUserId,
        workspaceId: page.workspaceId,
        role,
        createdBy: userId,
      },
    });
    await audit(
      {
        workspaceId: page.workspaceId,
        actorUserId: userId,
        action: AUDIT_ACTIONS.PAGE_GRANT_SET,
        targetType: 'page',
        targetId: pageId,
        ip: auditCtx?.ip ?? null,
        requestId: auditCtx?.requestId ?? null,
        meta: { grantId: grant.id, granteeId: targetUserId, role },
      },
      tx,
      { strict: true },
    );

    if (!existing) {
      notice = {
        pageTitle: page.title,
        workspaceId: page.workspaceId,
        granteeId: targetUserId,
      };
    }
    return { created: !existing, role: grant.role as PageGrantRole };
  });

  const pending = notice as { pageTitle: string; workspaceId: string; granteeId: string } | null;
  if (pending) {
    await notifyKind({
      kind: 'share_notice',
      recipientUserId: pending.granteeId,
      actorUserId: userId,
      workspaceId: pending.workspaceId,
      render: ({ baseUrl, preferencesLink, actorName }) =>
        renderShareNotice({
          pageTitle: pending.pageTitle,
          sharerName: actorName,
          link: `${baseUrl}${buildPagePath(pageId)}`,
          preferencesLink,
        }),
    });
  }
  const changed = guestChange as { previousRole: string | null } | null;
  if (changed && isDowngrade(changed.previousRole, role)) {
    revokeCollabForUserOnPages(targetUserId, [pageId], 'access_changed');
  }
  await recheckLiveAccess(pageId, await rowsOfTable(userId, pageId));

  return result;
}

// DELETE /pages/:id/access/grants/:userId
export async function removePageGrant(
  userId: string,
  pageId: string,
  targetUserId: string,
  auditCtx?: AuditContext,
): Promise<{ ok: boolean; removed: boolean }> {
  let notice: { pageTitle: string; workspaceId: string } | null = null;
  let removedGuest = false;
  // Before the change: whoever removes their own access sees no row any more after it.
  const rowIds = await rowsOfTable(userId, pageId);
  const result = await withIdentity(userId, async (tx) => {
    const page = await tx.page.findFirst({
      where: { id: pageId },
      select: { id: true, workspaceId: true, title: true },
    });
    if (!page) throw new NotFoundError();

    await requireRole(tx, userId, page.workspaceId, 'share.manage');
    await lockAndRequireShareManage(tx, page.workspaceId, pageId);

    // Guests: take the (workspace, user) lock before the delete; the last-grant cleanup trigger runs under it.
    if (guestsEnabled() && (await isGuestOf(tx, page.workspaceId, targetUserId))) {
      await lockGuest(tx, page.workspaceId, targetUserId);
      removedGuest = true;
    }
    const deleted = await tx.pagePermission.deleteMany({
      where: { pageId, userId: targetUserId },
    });
    if (deleted.count > 0) {
      await audit(
        {
          workspaceId: page.workspaceId,
          actorUserId: userId,
          action: AUDIT_ACTIONS.PAGE_GRANT_REMOVE,
          targetType: 'page',
          targetId: pageId,
          ip: auditCtx?.ip ?? null,
          requestId: auditCtx?.requestId ?? null,
          meta: { granteeId: targetUserId, ...(removedGuest ? { guest: true, event: 'guest.grant_removed' } : {}) },
        },
        tx,
        { strict: true },
      );
      if (targetUserId !== userId && !removedGuest) {
        notice = { pageTitle: page.title, workspaceId: page.workspaceId };
      }
    }
    return { ok: true, removed: deleted.count > 0 };
  });
  const pending = notice as { pageTitle: string; workspaceId: string } | null;
  if (pending) {
    await notifyKind({
      kind: 'access_removed',
      recipientUserId: targetUserId,
      actorUserId: userId,
      workspaceId: pending.workspaceId,
      render: ({ baseUrl, preferencesLink, actorName }) =>
        renderAccessRemoved({
          pageTitle: pending.pageTitle,
          removedByName: actorName,
          link: `${baseUrl}/`,
          preferencesLink,
        }),
    });
  }
  if (removedGuest && result.removed) {
    revokeCollabForUserOnPages(targetUserId, [pageId], 'access_removed');
  }
  await recheckLiveAccess(pageId, rowIds);
  return result;
}

// PATCH /pages/:id/share — update the existing share row (permission, expiry,
// indexing). The row must already exist (POST /pages/:id/share creates it).
export interface SharePatchInput {
  permission?: 'view' | 'edit';
  expiresAt?: Date | null;
  allowIndexing?: boolean;
}

export async function updateShareSettings(
  userId: string,
  pageId: string,
  input: SharePatchInput,
  auditCtx?: AuditContext,
): Promise<{ updated: boolean; permission: string; expiresAt: string | null; allowIndexing: boolean }> {
  return withIdentity(userId, async (tx) => {
    const page = await requireShareManage(tx, userId, pageId);
    const existing = await tx.pageShare.findUnique({ where: { pageId: page.id } });
    if (!existing) throw new NotFoundError();

    const data: Prisma.PageShareUpdateInput = {};
    const changed: string[] = [];
    if (input.permission !== undefined && input.permission !== existing.permission) {
      data.permission = input.permission;
      changed.push('permission');
    }
    if (input.expiresAt !== undefined) {
      const next = input.expiresAt ? input.expiresAt.toISOString() : null;
      const current = existing.expiresAt ? existing.expiresAt.toISOString() : null;
      if (next !== current) {
        data.expiresAt = input.expiresAt;
        changed.push('expiresAt');
      }
    }
    if (input.allowIndexing !== undefined && input.allowIndexing !== existing.allowIndexing) {
      data.allowIndexing = input.allowIndexing;
      changed.push('allowIndexing');
    }

    if (changed.length === 0) {
      return {
        updated: false,
        permission: existing.permission,
        expiresAt: existing.expiresAt ? existing.expiresAt.toISOString() : null,
        allowIndexing: existing.allowIndexing,
      };
    }

    const share = await tx.pageShare.update({ where: { pageId: page.id }, data });
    await audit(
      {
        workspaceId: page.workspaceId,
        actorUserId: userId,
        action: AUDIT_ACTIONS.SHARE_UPDATE,
        targetType: 'page',
        targetId: pageId,
        ip: auditCtx?.ip ?? null,
        requestId: auditCtx?.requestId ?? null,
        meta: { shareId: share.id, changed: changed.join(',') },
      },
      tx,
      { strict: true },
    );
    return {
      updated: true,
      permission: share.permission,
      expiresAt: share.expiresAt ? share.expiresAt.toISOString() : null,
      allowIndexing: share.allowIndexing,
    };
  });
}
