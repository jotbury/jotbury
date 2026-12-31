import { audit, AUDIT_ACTIONS, type AuditEntry, scrubMeta } from '../audit.ts';
import { logError } from '../log.ts';
import { withIdentity } from '../middleware/auth.ts';
import { getMemberRole } from '../permissions.ts';

/** Puts refused content on record, under those who sent it. `ambiguous`: under nobody, it cannot be told who that was.
 *  Never more than one entry per person and suspension: whoever is named here has just been suspended (rejectSenders). */
export async function recordRejection(
  { pageId, workspaceId }: { pageId: string; workspaceId: string },
  offenderIds: string[],
  reason: string,
  ambiguous: boolean,
): Promise<void> {
  const rejected = { reasonCount: 1, reason: reason.slice(0, 120) };
  const entry: AuditEntry = { action: AUDIT_ACTIONS.COLLAB_REJECTED, targetType: 'page', targetId: pageId };
  for (const userId of offenderIds) {
    try {
      await withIdentity(userId, async (tx) => {
        if (await getMemberRole(tx, userId, workspaceId)) {
          await audit({ ...entry, workspaceId, actorUserId: userId, meta: rejected }, tx, { strict: true });
        } else {
          // A guest has an entry of their own kind: the database asks for the grant on this page, not for a membership.
          await tx.$queryRawUnsafe(
            `SELECT public.record_guest_audit($1, $2, $3::jsonb)::text AS ok`,
            pageId,
            entry.action,
            JSON.stringify(scrubMeta(rejected)),
          );
        }
      });
    } catch (err) {
      if (String(err).includes('42501')) {
        // Their membership or grant has just ended. Like the entry below: without a workspace, so for operators only.
        await audit({ ...entry, actorUserId: userId, meta: { ...rejected, accessEnded: true, workspaceId } });
      } else {
        logError({ msg: 'audit write failed', action: entry.action });
      }
    }
  }
  if (ambiguous) {
    // No sender to name, so no workspace-scoped row (those need an actor): a workspace-less system row that still
    // records the page. Tenant audit RLS only shows rows with a workspace, so it is for operators.
    await audit({ ...entry, actorKind: 'system', meta: { ...rejected, ambiguousSender: true, workspaceId } });
  }
}
