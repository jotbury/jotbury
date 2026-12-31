import { guestsEnabled } from '../guests/config.ts';
import { appAuthPrisma } from '../db.ts';
import { withIdentity } from '../middleware/auth.ts';
import { isInstanceAdmin } from '../auth/instance-admin.ts';
import { NotFoundError, requireRole } from '../permissions.ts';
import { audit, AUDIT_ACTIONS, emailDomain, type AuditContext } from '../audit.ts';
import { getPublicBaseUrl, MailInputError, sendMail } from '../mail/mailer.ts';
import { notifyInviteRevoked } from '../mail/notify.ts';
import { buildInviteLink, invitationMailLink, renderInvite } from '../mail/templates.ts';

// Account invites carry a bearer link that creates a brand-new account, so only the instance admin may
// see, resend or revoke them (an ordinary workspace admin must not be able to read the token).
async function callerIsInstanceAdmin(
  tx: { user: { findUnique: (args: { where: { id: string }; select: { email: true } }) => Promise<{ email: string } | null> } },
  userId: string,
): Promise<boolean> {
  const u = await tx.user.findUnique({ where: { id: userId }, select: { email: true } });
  return isInstanceAdmin(u?.email);
}

export function maskEmail(email: string): string {
  const trimmed = email.trim();
  const at = trimmed.indexOf('@');
  if (at <= 0) return '***';
  const local = trimmed.slice(0, at);
  const domain = trimmed.slice(at + 1);
  const maskedLocal = `${local[0]}***`;
  const dot = domain.lastIndexOf('.');
  if (dot <= 0) {
    return `${maskedLocal}@${domain[0] ?? '*'}***`;
  }
  const host = domain.slice(0, dot);
  const tld = domain.slice(dot);
  return `${maskedLocal}@${host[0] ?? '*'}***${tld}`;
}

/** The addresses among `emails` that already have an account (lower-cased). */
export async function emailsWithAccounts(emails: string[]): Promise<Set<string>> {
  const lower = [...new Set(emails.map((e) => e.trim().toLowerCase()))];
  const rows = await appAuthPrisma.$queryRaw<Array<{ email: string }>>`
    SELECT lower(email) AS email FROM users WHERE lower(email) = ANY(${lower}::text[])`;
  return new Set(rows.map((r) => r.email));
}

/**
 * An invite link is a bearer credential: it is emailed to the invited address and never shown to an ordinary inviter
 * (audit WH-04). That holds for EVERY address, with or without an account: withholding it only for new addresses told
 * the inviter which addresses already have an account (review of gap 9, 2026-12-18; the owner: "Nothing must
 * reveal whether an email has an account to anyone who is not that user"). An existing account accepts from its
 * in-app notification or the emailed link. An INSTANCE ADMIN inviter always gets the link (gap N-3, the owner
 * 2026-12-18: "instance admin only"), so an invite still has a usable link when mail is not configured or the send
 * cap is hit; account invites are instance-admin only anyway. The one rule, used by every create, resend and list reply.
 */
export async function inviteLinkWithheld(callerUserId: string): Promise<boolean> {
  return !(await callerIsInstanceAdmin(appAuthPrisma, callerUserId));
}

/** The app-relative path of an invite, for a client to build the link itself when no public base URL is set. */
export function invitePathFor(token: string): string {
  return `/invite/${encodeURIComponent(token)}`;
}

export async function sendInviteMail(
  userId: string,
  invite: {
    workspaceId: string;
    email: string;
    role: string;
    token: string;
    expiresAt: Date;
    kind?: 'workspace' | 'account';
  },
): Promise<{ emailSent: boolean; emailReason?: string; link: string | null }> {
  const kind = invite.kind === 'account' ? 'account' : 'workspace';
  const link = buildInviteLink(getPublicBaseUrl(), invite.token);
  if (!link) {
    let mailResult: { sent: boolean; reason?: string };
    try {
      mailResult = await sendMail({
        to: invite.email,
        subject: 'Jotbury invite',
        text: '',
        html: '',
        template: 'invite',
        userId,
        workspaceId: invite.workspaceId,
      });
    } catch (mailErr) {
      mailResult = {
        sent: false,
        reason: mailErr instanceof MailInputError ? 'invalid_input' : 'send_failed',
      };
    }
    return {
      emailSent: mailResult.sent,
      ...(mailResult.reason ? { emailReason: mailResult.reason } : {}),
      link,
    };
  }

  const withAccount = await emailsWithAccounts([invite.email]);
  const mailLink = invitationMailLink(link, withAccount.has(invite.email.trim().toLowerCase()));
  const meta = await withIdentity(userId, async (tx) => {
    const [ws, caller] = await Promise.all([
      kind === 'account'
        ? Promise.resolve(null)
        : tx.workspace.findUnique({ where: { id: invite.workspaceId }, select: { name: true } }),
      tx.user.findUnique({ where: { id: userId }, select: { name: true } }),
    ]);
    return {
      workspaceName: ws?.name ?? 'Jotbury',
      inviterName: caller?.name ?? 'Someone',
    };
  });

  const rendered = renderInvite({
    workspaceName: kind === 'account' ? '' : meta.workspaceName,
    inviterName: meta.inviterName,
    role: invite.role,
    link: mailLink,
    expiresAt: invite.expiresAt,
    kind,
  });

  let mailResult: { sent: boolean; reason?: string };
  try {
    mailResult = await sendMail({
      to: invite.email,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
      template: 'invite',
      userId,
      workspaceId: invite.workspaceId,
    });
  } catch (mailErr) {
    mailResult = {
      sent: false,
      reason: mailErr instanceof MailInputError ? 'invalid_input' : 'send_failed',
    };
  }

  return {
    emailSent: mailResult.sent,
    ...(mailResult.reason ? { emailReason: mailResult.reason } : {}),
    link,
  };
}

export async function listPendingInvites(userId: string, workspaceId: string) {
  return withIdentity(userId, async (tx) => {
    await requireRole(tx, userId, workspaceId, 'members.manage');
    const instanceAdmin = await callerIsInstanceAdmin(tx, userId);
    const baseUrl = getPublicBaseUrl();
    const rows = await tx.$queryRawUnsafe<
      {
        id: string;
        email: string;
        name: string | null;
        role: string;
        kind: string;
        token: string;
        expires_at: Date;
        created_at: Date;
        declined_at: Date | null;
      }[]
    >(
      `SELECT id, email, name, role::text AS role, kind, token, expires_at, created_at, declined_at
         FROM invites
        WHERE workspace_id = $1
          AND accepted_at IS NULL
          AND expires_at > (now() AT TIME ZONE 'UTC')
          AND (kind = 'workspace' OR ($2::boolean AND kind = 'account'))
        ORDER BY created_at DESC`,
      workspaceId,
      instanceAdmin,
    );
    return rows.map((r) => {
      // A declined invite (gap 9) stays listed so the inviter sees "Declined"; its token is dead, so no link.
      const declined = r.declined_at !== null;
      const withheld = declined || !instanceAdmin;
      return {
        id: r.id,
        email: r.email,
        name: r.name,
        role: r.role,
        kind: (r.kind === 'account' ? 'account' : 'workspace') as 'workspace' | 'account',
        expiresAt: r.expires_at,
        createdAt: r.created_at,
        link: withheld ? null : buildInviteLink(baseUrl, r.token),
        invitePath: withheld ? null : invitePathFor(r.token),
        linkWithheld: withheld,
        status: (declined ? 'declined' : 'pending') as 'pending' | 'declined',
      };
    });
  });
}

export async function revokeInvite(
  userId: string,
  workspaceId: string,
  inviteId: string,
  auditCtx?: AuditContext,
) {
  const revoked = await withIdentity(userId, async (tx) => {
    await requireRole(tx, userId, workspaceId, 'members.manage');
    const existing = await tx.invite.findFirst({
      where: { id: inviteId, workspaceId, acceptedAt: null },
      select: { id: true, role: true, email: true, kind: true, expiresAt: true, declinedAt: true },
    });
    if (!existing) throw new NotFoundError();
    if (existing.kind === 'account' && !(await callerIsInstanceAdmin(tx, userId))) throw new NotFoundError();
    // No "invite revoked" mail for an invite that is already dead: expired, or declined by the invitee (gap 9).
    const isExpired = existing.expiresAt <= new Date() || existing.declinedAt !== null;
    const [ws, actor] = isExpired
      ? [null, null]
      : await Promise.all([
          existing.kind === 'account'
            ? Promise.resolve(null)
            : tx.workspace.findUnique({ where: { id: workspaceId }, select: { name: true } }),
          tx.user.findUnique({ where: { id: userId }, select: { name: true } }),
        ]);
    await tx.invite.delete({ where: { id: existing.id } });
    const domain = emailDomain(existing.email);
    await audit(
      {
        workspaceId,
        actorUserId: userId,
        action: AUDIT_ACTIONS.INVITE_REVOKE,
        targetType: 'invite',
        targetId: existing.id,
        ip: auditCtx?.ip ?? null,
        requestId: auditCtx?.requestId ?? null,
        meta: { role: existing.role, ...(domain ? { emailDomain: domain } : {}) },
      },
      tx,
      { strict: true },
    );
    return {
      isExpired,
      email: existing.email,
      workspaceName: ws?.name ?? 'Jotbury',
      inviterName: actor?.name ?? 'An administrator',
    };
  });

  if (!revoked.isExpired) {
    await notifyInviteRevoked({
      workspaceId,
      workspaceName: revoked.workspaceName,
      inviterName: revoked.inviterName,
      email: revoked.email,
      revokedByUserId: userId,
    });
  }

  return { ok: true };
}

export async function resendInvite(
  userId: string,
  workspaceId: string,
  inviteId: string,
  auditCtx?: AuditContext,
) {
  const invite = await withIdentity(userId, async (tx) => {
    await requireRole(tx, userId, workspaceId, 'members.manage');
    const rows = await tx.$queryRawUnsafe<
      {
        id: string;
        workspace_id: string;
        email: string;
        role: string;
        kind: string;
        token: string;
        expires_at: Date;
      }[]
    >(
      `SELECT id, workspace_id, email, role::text AS role, kind, token, expires_at
         FROM invites
        WHERE id = $1
          AND workspace_id = $2
          AND accepted_at IS NULL
          AND declined_at IS NULL
          AND expires_at > (now() AT TIME ZONE 'UTC')
        LIMIT 1`,
      inviteId,
      workspaceId,
    );
    const row = rows[0];
    // Guest invites (page-bound) are managed from the page, never resent as a workspace invite.
    if (!row || row.kind === 'guest') throw new NotFoundError();
    if (row.kind === 'account' && !(await callerIsInstanceAdmin(tx, userId))) throw new NotFoundError();
    const kind = row.kind === 'account' ? ('account' as const) : ('workspace' as const);
    // Gap 9: the account that owns the address (if any) gets the in-app notification; one per invite, never doubled.
    await tx.$queryRawUnsafe(`SELECT public.invite_notify_recipient($1)::text AS ok`, row.id);
    const domain = emailDomain(row.email);
    await audit(
      {
        workspaceId,
        actorUserId: userId,
        action: AUDIT_ACTIONS.INVITE_RESEND,
        targetType: 'invite',
        targetId: row.id,
        ip: auditCtx?.ip ?? null,
        requestId: auditCtx?.requestId ?? null,
        meta: { kind, role: row.role, ...(domain ? { emailDomain: domain } : {}) },
      },
      tx,
      { strict: true },
    );
    return {
      id: row.id,
      workspaceId: row.workspace_id,
      email: row.email,
      role: row.role,
      kind,
      token: row.token,
      expiresAt: row.expires_at,
    };
  });

  const mail = await sendInviteMail(userId, invite);
  const withheld = await inviteLinkWithheld(userId);
  return {
    ok: true,
    ...mail,
    ...(withheld ? { link: null } : { invitePath: invitePathFor(invite.token) }),
    linkWithheld: withheld,
  };
}

export interface InvitePreview {
  kind: 'workspace' | 'account' | 'guest';
  workspaceName: string;
  role: string;
  maskedEmail: string;
  name: string | null;
  expiresAt: Date;
}

export async function previewInvite(token: string): Promise<InvitePreview> {
  const rows = await appAuthPrisma.$queryRawUnsafe<
    {
      workspace_name: string;
      role: string;
      email: string;
      invitee_name: string | null;
      expires_at: Date;
      kind: string;
    }[]
  >(
    `SELECT workspace_name, role, email, invitee_name, expires_at, kind
       FROM public.preview_workspace_invite($1)`,
    token,
  );
  const row = rows[0];
  if (!row) throw new NotFoundError();
  // Guests: with the flag off a guest invite does not exist for anyone (no preview, no workspace name).
  if (row.kind === 'guest' && !guestsEnabled()) throw new NotFoundError();
  const kind = row.kind === 'account' ? 'account' : row.kind === 'guest' ? 'guest' : 'workspace';
  return {
    kind,
    workspaceName: kind === 'account' ? '' : row.workspace_name,
    role: row.role,
    maskedEmail: maskEmail(row.email),
    name: row.invitee_name,
    expiresAt: row.expires_at,
  };
}
