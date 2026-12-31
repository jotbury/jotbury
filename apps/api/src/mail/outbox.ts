import crypto from 'node:crypto';
import { appUserPrisma } from '../db.ts';
import { withIdentity } from '../middleware/auth.ts';

export type OutboxStatus = 'reserved' | 'sent' | 'failed' | 'skipped';

export interface ReserveOutboxInput {
  userId?: string | null;
  workspaceId?: string | null;
  template: string;
  to: string;
  recipientLimit?: number;
  workspaceLimit?: number;
}

export interface ReserveOutboxResult {
  allowed: boolean;
  reservationId: string | null;
  reason: string | null;
}

export interface FinalizeOutboxInput {
  userId?: string | null;
  reservationId: string;
  status: 'sent' | 'failed' | 'skipped';
  reason?: string | null;
}

/** First 16 hex chars of SHA-256 of the trimmed, lowercased recipient address. */
export function hashRecipient(email: string): string {
  return crypto
    .createHash('sha256')
    .update(email.trim().toLowerCase())
    .digest('hex')
    .slice(0, 16);
}

/** Lowercased domain portion of an email address (never stores the local part). */
export function extractDomain(email: string): string {
  const at = email.lastIndexOf('@');
  if (at === -1 || at === email.length - 1) return 'unknown';
  return email.slice(at + 1).trim().toLowerCase().slice(0, 253) || 'unknown';
}

/**
 * Atomically check per-recipient and per-workspace rate limits and reserve an
 * outbox slot via the SECURITY DEFINER function mail_outbox_reserve.
 * When workspaceId is scoped to a workspace, userId must be set so app.user_id
 * proves membership inside the database function.
 */
export async function reserveOutbox(input: ReserveOutboxInput): Promise<ReserveOutboxResult> {
  const effectiveWorkspaceId = input.userId ? (input.workspaceId ?? null) : null;
  const domain = extractDomain(input.to);
  const hash = hashRecipient(input.to);
  const recipientLimit = input.recipientLimit ?? 5;
  const workspaceLimit = input.workspaceLimit ?? 200;

  const query = async (
    client: Pick<typeof appUserPrisma, '$queryRawUnsafe'>,
  ): Promise<ReserveOutboxResult> => {
    const rows = await client.$queryRawUnsafe<
      { allowed: boolean; reservation_id: string | null; reason: string | null }[]
    >(
      `SELECT allowed, reservation_id, reason
         FROM public.mail_outbox_reserve($1::text, $2::text, $3::text, $4::text, $5::integer, $6::integer)`,
      effectiveWorkspaceId,
      input.template,
      domain,
      hash,
      recipientLimit,
      workspaceLimit,
    );
    const row = rows[0];
    return {
      allowed: Boolean(row?.allowed),
      reservationId: row?.reservation_id ?? null,
      reason: row?.reason ?? null,
    };
  };

  if (input.userId) {
    return withIdentity(input.userId, (tx) => query(tx));
  }
  return query(appUserPrisma);
}

/**
 * Finalize a previously reserved outbox row after SMTP completes.
 */
export async function finalizeOutbox(input: FinalizeOutboxInput): Promise<void> {
  const exec = async (client: Pick<typeof appUserPrisma, '$executeRawUnsafe'>): Promise<void> => {
    await client.$executeRawUnsafe(
      `SELECT public.mail_outbox_finalize($1::text, $2::text, $3::text)`,
      input.reservationId,
      input.status,
      input.reason ?? null,
    );
  };

  if (input.userId) {
    await withIdentity(input.userId, (tx) => exec(tx));
    return;
  }
  await exec(appUserPrisma);
}
