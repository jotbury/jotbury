// Gap 9 (2026-12-18): invites to an address that already has an account show up in that account's in-app
// notifications, with Accept and Decline (the owner: "if an new invite is received, a notification should appear on the
// existing user's logged-in page showing the invite with the option to accept or reject.").
//
// Every read and write goes through a SECURITY DEFINER function in rls.sql (block 31) that binds the notification to
// the CALLER and the caller's account email to the invite email, so another account's id answers like an unknown one.
// Accept reuses the existing token accept paths; the token is read server-side and never sent to the client.
import { withIdentity } from '../middleware/auth.ts';
import { NotFoundError } from '../permissions.ts';
import type { AuditContext } from '../audit.ts';
import { acceptInvite } from '../workspaces/service.ts';
import { acceptGuestInvite } from '../guests/service.ts';

export interface InviteNotificationView {
  id: string;
  kind: 'workspace' | 'guest';
  workspaceName: string;
  role: string;
  /** The shared page's title, for a guest page invite; null for a workspace invite. */
  pageTitle: string | null;
  inviter: { name: string | null };
  createdAt: string;
}

/** The caller's live invite notifications (never the token or the invite email). */
export async function listInviteNotifications(userId: string): Promise<InviteNotificationView[]> {
  const rows = await withIdentity(userId, (tx) =>
    tx.$queryRawUnsafe<
      {
        id: string;
        kind: 'workspace' | 'guest';
        workspace_name: string;
        role: string;
        page_title: string | null;
        inviter_name: string | null;
        created_at: Date;
      }[]
    >(`SELECT id, kind, workspace_name, role, page_title, inviter_name, created_at FROM public.my_invite_notifications()`),
  );
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    workspaceName: r.workspace_name,
    role: r.role,
    pageTitle: r.page_title,
    inviter: { name: r.inviter_name },
    createdAt: r.created_at.toISOString(),
  }));
}

export type AcceptedInvite = { kind: 'workspace'; workspaceId: string } | { kind: 'guest'; pageId: string };

/** POST /notifications/:id/accept: join with the invited role through the existing accept path. */
export async function acceptInviteNotification(
  userId: string,
  notificationId: string,
  auditCtx: AuditContext,
): Promise<AcceptedInvite> {
  const rows = await withIdentity(userId, (tx) =>
    tx.$queryRawUnsafe<{ token: string; kind: string }[]>(
      `SELECT token, kind FROM public.invite_notification_token($1)`,
      notificationId,
    ),
  );
  const row = rows[0];
  if (!row) throw new NotFoundError();
  if (row.kind === 'guest') {
    const { pageId } = await acceptGuestInvite(userId, row.token);
    return { kind: 'guest', pageId };
  }
  const { workspaceId } = await acceptInvite(userId, row.token, auditCtx);
  return { kind: 'workspace', workspaceId };
}

/** POST /notifications/:id/decline: the invite is declined for good, its notification removed, and it is audited. */
export async function declineInviteNotification(
  userId: string,
  notificationId: string,
  auditCtx: { ip: string | null; requestId: string | null },
): Promise<{ ok: true }> {
  const rows = await withIdentity(userId, (tx) =>
    tx.$queryRawUnsafe<{ ok: boolean }[]>(
      `SELECT public.decline_invite_notification($1, $2, $3) AS ok`,
      notificationId,
      auditCtx.ip,
      auditCtx.requestId,
    ),
  );
  if (!rows[0].ok) throw new NotFoundError();
  return { ok: true };
}

/**
 * GET /invites/:token/for-me: whether a live invite is for the signed-in account. Only match or no match, never the
 * invite email; an unknown, used, declined or expired token is a NotFoundError, as the public preview answers it.
 */
export async function inviteForMe(userId: string, token: string): Promise<{ match: boolean }> {
  const rows = await withIdentity(userId, (tx) =>
    tx.$queryRawUnsafe<{ match: boolean | null }[]>(`SELECT public.invite_matches_me($1) AS match`, token),
  );
  const match = rows[0].match;
  if (match === null) throw new NotFoundError();
  return { match };
}
