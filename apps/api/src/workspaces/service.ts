import { randomBytes } from 'node:crypto';
import { appAuthPrisma } from '../db.ts';
import { withIdentity } from '../middleware/auth.ts';
import { isInstanceAdmin } from '../auth/instance-admin.ts';
import {
  ForbiddenError,
  NotFoundError,
  ROLES,
  can,
  getMemberRole,
  requireRole,
} from '../permissions.ts';
import { audit, AUDIT_ACTIONS, emailDomain, type AuditContext } from '../audit.ts';
import { BadRequestError } from '../pages/tools.ts';
import { closeUserSockets, invalidateCollabForUserInWorkspace } from '../collab/invalidate.ts';
import { lockCredentials } from '../auth/credential-lock.ts';
import { endRefreshTokens } from '../auth/service.ts';
import { notifyKind, notifyMemberLeft, notifyRemovedFromWorkspace } from '../mail/notify.ts';
import { renderInviteAccepted, renderRoleChanged, renderWelcome } from '../mail/templates.ts';

export { ForbiddenError, ROLES };

export type InviteKind = 'workspace' | 'account';

export class AccountAlreadyExistsError extends Error {
  constructor() {
    super('that email already has an account');
  }
}

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

interface WorkspaceMemberRow {
  workspace_id: string;
  user_id: string;
  role: (typeof ROLES)[number];
  created_at: Date;
}

function extractPgCode(e: unknown): string | undefined {
  const metaCode = (e as { meta?: { code?: unknown } })?.meta?.code;
  if (typeof metaCode === 'string') return metaCode;
  const msg = (e as { message?: string })?.message ?? '';
  const m = msg.match(/Code: `([A-Z0-9]+)`/);
  return m?.[1];
}

function mapMemberDbError(e: unknown): never {
  const pgCode = extractPgCode(e);
  if (pgCode === '42501') throw new ForbiddenError();
  if (pgCode === 'P0002') throw new NotFoundError();
  throw e;
}

export async function createInvite(
  userId: string,
  workspaceId: string,
  email: string,
  role: string,
  name?: string | null,
  auditCtx?: AuditContext,
  kind: InviteKind = 'workspace',
) {
  if (kind !== 'workspace' && kind !== 'account') {
    throw new ForbiddenError();
  }
  const cleanEmail = email.trim().toLowerCase();
  return withIdentity(userId, async (tx) => {
    const callerRole = await requireRole(tx, userId, workspaceId, 'members.manage');
    if (kind === 'account') {
      const caller = await tx.user.findUnique({
        where: { id: userId },
        select: { email: true },
      });
      if (!isInstanceAdmin(caller?.email)) {
        throw new ForbiddenError();
      }
      const existing = await appAuthPrisma.user.findFirst({
        where: { email: { equals: cleanEmail, mode: 'insensitive' } },
        select: { id: true },
      });
      if (existing) {
        throw new AccountAlreadyExistsError();
      }
    } else {
      if (!(ROLES as readonly string[]).includes(role)) throw new ForbiddenError();
      if (role === 'owner' && !can(callerRole, 'owner.grant')) throw new ForbiddenError();
      // Accepting an invite for an address with no account creates that account, and an address listed in
      // JOTBURY_INSTANCE_ADMINS is an instance admin the moment it exists. Only an instance admin may invite such an
      // address (audit WH-04), whether or not it has an account yet: answering differently by account told the
      // inviter which instance-admin addresses exist (review of gap 9, 2026-12-18).
      if (isInstanceAdmin(cleanEmail)) {
        const caller = await tx.user.findUnique({ where: { id: userId }, select: { email: true } });
        if (!isInstanceAdmin(caller?.email)) throw new ForbiddenError();
      }
    }

    const effectiveRole = kind === 'account' ? 'editor' : role;
    const token = randomBytes(24).toString('base64url');
    const cleanName =
      typeof name === 'string' && name.trim().length > 0 ? name.trim().slice(0, 200) : null;
    // At most one live invite per (workspace, address, kind): inviting again refreshes the live one (role, name,
    // expiry; same link) instead of adding another invite and another in-app notification (review of gap 9:
    // repeated invites flooded the invitee's notifications). The lock serialises concurrent invites of one address.
    await tx.$queryRawUnsafe(
      `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))::text AS ok`,
      `invite:${workspaceId}:${kind}:${cleanEmail}`,
    );
    const live = await tx.invite.findFirst({
      where: {
        workspaceId,
        kind,
        email: { equals: cleanEmail, mode: 'insensitive' },
        acceptedAt: null,
        declinedAt: null,
        expiresAt: { gt: new Date() },
      },
      select: { id: true, name: true },
    });
    const fields = {
      role: effectiveRole as (typeof ROLES)[number],
      expiresAt: new Date(Date.now() + INVITE_TTL_MS),
    };
    const invite = live
      ? await tx.invite.update({ where: { id: live.id }, data: { ...fields, name: cleanName ?? live.name } })
      : await tx.invite.create({
          data: { ...fields, workspaceId, email: cleanEmail, name: cleanName, kind, token, createdBy: userId },
        });
    const domain = emailDomain(invite.email);
    await audit(
      {
        workspaceId,
        actorUserId: userId,
        action: AUDIT_ACTIONS.INVITE_CREATE,
        targetType: 'invite',
        targetId: invite.id,
        ip: auditCtx?.ip ?? null,
        requestId: auditCtx?.requestId ?? null,
        meta: {
          kind,
          role: invite.role,
          ...(domain ? { emailDomain: domain } : {}),
        },
      },
      tx,
      { strict: true },
    );
    // Gap 9: an address that already has an account gets the invite as an in-app notification too (nothing for a
    // new address; the call answers the same either way, so the inviter learns nothing from it).
    await tx.$queryRawUnsafe(`SELECT public.invite_notify_recipient($1)::text AS ok`, invite.id);
    return { ...invite, kind };
  });
}

// Pre-membership: the invitee is not in the workspace yet, so RLS hides the invite
// from them. A trusted function verifies the token (valid, unexpired, unaccepted,
// email matches the caller's account) and adds the membership.
export async function acceptInvite(userId: string, token: string, auditCtx?: AuditContext) {
  const { workspaceId, inviterUserId } = await withIdentity(userId, async (tx) => {
    let workspaceId: string;
    try {
      const rows = await tx.$queryRawUnsafe<{ ws: string }[]>(
        `SELECT public.accept_workspace_invite($1, $2) AS ws`,
        userId,
        token,
      );
      workspaceId = rows[0].ws;
    } catch {
      throw new NotFoundError();
    }
    await audit(
      {
        workspaceId,
        actorUserId: userId,
        action: AUDIT_ACTIONS.INVITE_ACCEPT,
        targetType: 'workspace',
        targetId: workspaceId,
        ip: auditCtx?.ip ?? null,
        requestId: auditCtx?.requestId ?? null,
      },
      tx,
      { strict: true },
    );
    await audit(
      {
        workspaceId,
        actorUserId: userId,
        action: AUDIT_ACTIONS.MEMBER_ADD,
        targetType: 'user',
        targetId: userId,
        ip: auditCtx?.ip ?? null,
        requestId: auditCtx?.requestId ?? null,
      },
      tx,
      { strict: true },
    );
    const inviterRows = await tx.$queryRawUnsafe<{ inviter_id: string | null }[]>(
      `SELECT public.get_accepted_invite_inviter($1) AS inviter_id`,
      token,
    );
    return { workspaceId, inviterUserId: inviterRows[0]?.inviter_id ?? null };
  });

  if (inviterUserId) {
    await notifyKind({
      kind: 'invite_accepted',
      recipientUserId: inviterUserId,
      actorUserId: userId,
      workspaceId,
      render: ({ baseUrl, preferencesLink, actorName, workspaceName }) =>
        renderInviteAccepted({
          memberName: actorName,
          workspaceName,
          link: `${baseUrl}/`,
          preferencesLink,
        }),
    });
  }

  invalidateCollabForUserInWorkspace(workspaceId, userId, 'role_changed');

  await notifyKind({
    kind: 'welcome',
    recipientUserId: userId,
    actorUserId: userId,
    workspaceId,
    render: ({ baseUrl, preferencesLink, recipientName, workspaceName }) =>
      renderWelcome({
        userName: recipientName,
        workspaceName,
        link: `${baseUrl}/`,
        preferencesLink,
      }),
  });

  return { workspaceId };
}

export async function listMembers(userId: string, workspaceId: string) {
  return withIdentity(userId, async (tx) => {
    const role = await getMemberRole(tx, userId, workspaceId);
    if (!role) throw new NotFoundError();
    return tx.workspaceMember.findMany({
      where: { workspaceId },
      include: { user: { select: { id: true, name: true, email: true } } },
      orderBy: { createdAt: 'asc' },
    });
  });
}

export async function updateMemberRole(
  userId: string,
  workspaceId: string,
  memberUserId: string,
  role: string,
  auditCtx?: AuditContext,
) {
  const updated = await withIdentity(userId, async (tx) => {
    const callerRole = await requireRole(tx, userId, workspaceId, 'members.manage');
    if (!(ROLES as readonly string[]).includes(role)) throw new ForbiddenError();
    if (role === 'owner' && !can(callerRole, 'owner.grant')) throw new ForbiddenError(); // only owners grant ownership
    const target = await tx.workspaceMember.findFirst({
      where: { workspaceId, userId: memberUserId },
      select: { role: true },
    });
    if (!target) throw new NotFoundError();
    if (target.role === 'owner' && !can(callerRole, 'owner.grant')) {
      throw new ForbiddenError(); // an admin can't change an owner
    }
    let rows: WorkspaceMemberRow[];
    try {
      rows = await tx.$queryRawUnsafe<WorkspaceMemberRow[]>(
        `SELECT workspace_id, user_id, role::text AS role, created_at
           FROM public.update_workspace_member_role($1, $2, $3)`,
        workspaceId,
        memberUserId,
        role,
      );
    } catch (e) {
      mapMemberDbError(e);
    }
    const row = rows[0];
    if (!row) throw new NotFoundError();
    const updated = {
      workspaceId: row.workspace_id,
      userId: row.user_id,
      role: row.role,
      createdAt: row.created_at,
    };
    await audit(
      {
        workspaceId,
        actorUserId: userId,
        action: AUDIT_ACTIONS.MEMBER_ROLE_CHANGE,
        targetType: 'user',
        targetId: memberUserId,
        ip: auditCtx?.ip ?? null,
        requestId: auditCtx?.requestId ?? null,
        meta: { fromRole: target.role, toRole: role },
      },
      tx,
      { strict: true },
    );
    return updated;
  });

  invalidateCollabForUserInWorkspace(workspaceId, memberUserId, 'role_changed');

  await notifyKind({
    kind: 'role_changed',
    recipientUserId: memberUserId,
    actorUserId: userId,
    workspaceId,
    render: ({ baseUrl, preferencesLink, actorName, workspaceName }) =>
      renderRoleChanged({
        workspaceName,
        newRole: role,
        changedByName: actorName,
        link: `${baseUrl}/`,
        preferencesLink,
      }),
  });

  return updated;
}

// Removes the member from the workspace (and its teamspaces) and revokes all live refresh tokens
// for that user immediately via the auth role. Note: issued JWT access tokens expire by TTL
// (15 min max lag; RLS cuts off workspace data access immediately on membership deletion).
export async function removeMember(
  userId: string,
  workspaceId: string,
  memberUserId: string,
  auditCtx?: AuditContext,
) {
  let workspaceName = 'Jotbury';
  const result = await withIdentity(userId, async (tx) => {
    const callerRole = await requireRole(tx, userId, workspaceId, 'members.manage');
    const [target, ws] = await Promise.all([
      tx.workspaceMember.findFirst({
        where: { workspaceId, userId: memberUserId },
        select: { role: true },
      }),
      tx.workspace.findUnique({
        where: { id: workspaceId },
        select: { name: true },
      }),
    ]);
    if (!target) throw new NotFoundError();
    if (ws?.name) workspaceName = ws.name;
    if (target.role === 'owner' && !can(callerRole, 'owner.grant')) {
      throw new ForbiddenError(); // an admin can't remove an owner
    }
    await audit(
      {
        workspaceId,
        actorUserId: userId,
        action: AUDIT_ACTIONS.MEMBER_REMOVE,
        targetType: 'user',
        targetId: memberUserId,
        ip: auditCtx?.ip ?? null,
        requestId: auditCtx?.requestId ?? null,
        meta: { role: target.role },
      },
      tx,
      { strict: true },
    );
    try {
      await tx.$queryRawUnsafe<{ role: string }[]>(
        `SELECT public.remove_workspace_member($1, $2) AS role`,
        workspaceId,
        memberUserId,
      );
    } catch (e) {
      mapMemberDbError(e);
    }
    return { ok: true };
  });

  invalidateCollabForUserInWorkspace(workspaceId, memberUserId, 'member_removed');

  // Revoke all active refresh tokens for the removed member immediately. Under the credential lock (as refresh() and
  // logout() take it), so a rotation in flight cannot insert a live row this update misses. With sessions (pen test
  // L3) this ends every session of the user, so they are signed out everywhere (owner decision 2026-11-30: "Keep it"); their
  // collab sockets in every workspace are closed now too, not only at the next 15 s re-check.
  await appAuthPrisma.$transaction(async (tx) => {
    await lockCredentials(tx, memberUserId);
    await endRefreshTokens(memberUserId, tx);
  });
  closeUserSockets(memberUserId, 'member_removed');

  await notifyRemovedFromWorkspace({
    workspaceId,
    workspaceName,
    removedUserId: memberUserId,
    removedByUserId: userId,
  });

  return result;
}

export async function leaveWorkspace(userId: string, workspaceId: string, auditCtx?: AuditContext) {
  const { workspaceName, leaverName, admins } = await withIdentity(userId, async (tx) => {
    const role = await getMemberRole(tx, userId, workspaceId);
    if (!role) throw new NotFoundError();

    // Read workspace name, leaver name, and admin recipients before leave_workspace() removes membership.
    const [ws, leaver, adminRows] = await Promise.all([
      tx.workspace.findUnique({ where: { id: workspaceId }, select: { name: true } }),
      tx.user.findUnique({ where: { id: userId }, select: { name: true } }),
      tx.workspaceMember.findMany({
        where: {
          workspaceId,
          role: { in: ['owner', 'admin'] },
          userId: { not: userId },
        },
        include: { user: { select: { id: true, email: true } } },
        orderBy: { createdAt: 'asc' },
        take: 10,
      }),
    ]);

    // member.remove (self) is the canonical removal record; member.leave kept for existing consumers.
    await audit(
      {
        workspaceId,
        actorUserId: userId,
        action: AUDIT_ACTIONS.MEMBER_LEAVE,
        targetType: 'user',
        targetId: userId,
        ip: auditCtx?.ip ?? null,
        requestId: auditCtx?.requestId ?? null,
        meta: { self: true, role },
      },
      tx,
      { strict: true },
    );
    await audit(
      {
        workspaceId,
        actorUserId: userId,
        action: AUDIT_ACTIONS.MEMBER_REMOVE,
        targetType: 'user',
        targetId: userId,
        ip: auditCtx?.ip ?? null,
        requestId: auditCtx?.requestId ?? null,
        meta: { self: true, role },
      },
      tx,
      { strict: true },
    );
    try {
      await tx.$queryRawUnsafe<{ role: string }[]>(
        `SELECT public.leave_workspace($1) AS role`,
        workspaceId,
      );
    } catch (e) {
      mapMemberDbError(e);
    }
    return {
      workspaceName: ws?.name ?? 'your workspace',
      leaverName: leaver?.name ?? 'A member',
      admins: adminRows
        .filter((m) => Boolean(m.user?.email))
        .map((m) => ({ userId: m.user!.id, email: m.user!.email })),
    };
  });
  invalidateCollabForUserInWorkspace(workspaceId, userId, 'member_left');

  await notifyMemberLeft({
    workspaceId,
    workspaceName,
    leaverUserId: userId,
    leaverName,
    admins,
  });

  return { ok: true };
}

// Stream S3: rename a workspace and/or set its emoji icon. Owner/admin only
// (members.manage). Name 1-100 chars; icon 1-2 grapheme clusters (or null to clear).
export async function updateWorkspace(
  userId: string,
  workspaceId: string,
  input: { name?: string; icon?: string | null },
  auditCtx?: AuditContext,
) {
  return withIdentity(userId, async (tx) => {
    await requireRole(tx, userId, workspaceId, 'members.manage');
    const before = await tx.workspace.findUnique({
      where: { id: workspaceId },
      select: { id: true, name: true, icon: true },
    });
    if (!before) throw new NotFoundError();

    const data: { name?: string; icon?: string | null } = {};
    if (input.name !== undefined) {
      const name = input.name.trim();
      if (name.length < 1 || name.length > 100) {
        throw new BadRequestError('workspace name must be 1-100 characters');
      }
      data.name = name;
    }
    if (input.icon !== undefined) {
      if (input.icon === null) {
        data.icon = null;
      } else {
        const icon = input.icon.trim();
        if (/[\u0000-\u001f\u007f]/.test(icon)) {
          throw new BadRequestError('workspace icon contains control characters');
        }
        // A ZWJ (U+200D) is allowed only as the joiner between two emoji (family/profession sequences);
        // any other zero-width or bidi/formatting character is refused.
        const withoutEmojiJoins = input.icon.replace(/(?<=\p{Extended_Pictographic}\uFE0F?(?:\p{Emoji_Modifier})?)\u200D(?=\p{Extended_Pictographic})/gu, '');
        if (/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/.test(withoutEmojiJoins)) {
          throw new BadRequestError('workspace icon contains disallowed formatting characters');
        }
        const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });
        const graphemes = Array.from(segmenter.segment(icon));
        if (graphemes.length < 1 || graphemes.length > 2 || icon.length > 32) {
          throw new BadRequestError('workspace icon must be 1-2 graphemes');
        }
        data.icon = icon;
      }
    }

    const fields: string[] = [];
    if (data.name !== undefined && data.name !== before.name) fields.push('name');
    if (input.icon !== undefined && (data.icon ?? null) !== before.icon) fields.push('icon');
    if (fields.length === 0) return before;

    const updated = await tx.workspace.update({ where: { id: workspaceId }, data });
    await audit(
      {
        workspaceId,
        actorUserId: userId,
        action: AUDIT_ACTIONS.WORKSPACE_UPDATE,
        targetType: 'workspace',
        targetId: workspaceId,
        ip: auditCtx?.ip ?? null,
        requestId: auditCtx?.requestId ?? null,
        meta: { fields },
      },
      tx,
      { strict: true },
    );
    return updated;
  });
}
