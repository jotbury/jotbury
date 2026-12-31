import { createHash } from 'node:crypto';
import { withIdentity } from '../middleware/auth.ts';
import { appAuthPrisma } from '../db.ts';
import { can, getMemberRole } from '../permissions.ts';
import { canWritePageById } from '../databases/page-access.ts';
import { guestsEnabled } from '../guests/config.ts';

export interface CollabAccessResult {
  allowed: boolean;
  canWrite: boolean;
  workspaceId?: string;
  userId?: string;
  userName?: string;
  /**
   * Fingerprint of the account's current password. A socket remembers the value it joined with; when it no longer
   * matches (the password was changed or reset) the socket is closed, so a stolen session cannot outlive a
   * recovery (audit WH-03). It is a one-way hash of the stored hash and never leaves the server.
   */
  credentialEpoch?: string;
  /** The account's current credential_version; the socket route compares it with the one its ticket was minted at. */
  credentialVersion?: number;
  /** Guests: true when access comes from a guest grant on this page, not from membership. */
  guest?: boolean;
}

export async function checkCollabAccess(userId: string, pageId: string): Promise<CollabAccessResult> {
  return withIdentity(userId, async (tx) => {
    const memberUser = await tx.user.findUnique({
      where: { id: userId },
      select: { id: true, name: true, disabledAt: true, passwordHash: true, credentialVersion: true },
    });
    if (memberUser && memberUser.disabledAt === null) {
      const page = await tx.page.findFirst({
        where: { id: pageId, deletedAt: null },
        select: { id: true, workspaceId: true },
      });
      const role = page ? await getMemberRole(tx, userId, page.workspaceId) : null;
      if (page && role) {
        const canWrite = can(role, 'content.write') && (await canWritePageById(tx, pageId));
        return {
          allowed: true,
          canWrite,
          workspaceId: page.workspaceId,
          userId: memberUser.id,
          userName: memberUser.name,
          credentialEpoch: epochOf(memberUser.passwordHash),
          credentialVersion: memberUser.credentialVersion,
        };
      }
    }
    // Guests (behind JOTBURY_GUESTS): a non-member with a guest grant on THIS page joins with the grant's rights.
    // A guest who is a member nowhere cannot see their own users row through the (unchanged) users policy, so the
    // account is read through the auth role, and only after the database confirmed the guest grant.
    if (!guestsEnabled()) return { allowed: false, canWrite: false };
    const guest = await tx.$queryRawUnsafe<{ workspace_id: string; can_write: boolean }[]>(
      `SELECT workspace_id, can_write FROM public.guest_collab_access($1)`,
      pageId,
    );
    if (!guest[0]) return { allowed: false, canWrite: false };
    const user =
      memberUser ??
      (await appAuthPrisma.user.findUnique({
        where: { id: userId },
        select: { id: true, name: true, disabledAt: true, passwordHash: true, credentialVersion: true },
      }));
    if (!user || user.disabledAt !== null) return { allowed: false, canWrite: false };
    return {
      allowed: true,
      canWrite: guest[0].can_write,
      guest: true,
      workspaceId: guest[0].workspace_id,
      userId: user.id,
      userName: user.name,
      credentialEpoch: epochOf(user.passwordHash),
      credentialVersion: user.credentialVersion,
    };
  });
}

/** Whether `userId` could write the page if it were not locked: live edits from before a lock are kept in its history. */
export async function mayWriteWhenUnlocked(userId: string, pageId: string): Promise<boolean> {
  const rows = await withIdentity(userId, (tx) =>
    tx.$queryRaw<unknown[]>`
      SELECT 1 FROM pages p
       WHERE p.id = ${pageId} AND p.locked AND p.deleted_at IS NULL
         AND (public.can_write_page(p.workspace_id, p.teamspace_id, p.visibility, public.page_owner(p.database_id, p.visibility, p.created_by))
              OR (public.page_grant_role(p.id) = 'editor' AND public.can_write_content(p.workspace_id)))
      UNION ALL
      SELECT 1 FROM public.guest_get_page(${pageId}) g WHERE g.locked AND g.role = 'editor'`);
  return rows.length > 0;
}

function epochOf(passwordHash: string): string {
  return createHash('sha256').update(passwordHash).digest('hex').slice(0, 32);
}
