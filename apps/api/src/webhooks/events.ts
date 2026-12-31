import type { Prisma } from '@prisma/client';

export const WEBHOOK_EVENTS = [
  'page.create',
  'page.update',
  'page.delete',
  'comment.create',
  'share.create',
  'share.revoke',
  'member.add',
  'member.remove',
  'member.role.change',
  'member.leave',
  'row.created',
  'row.updated',
  'row.deleted',
] as const;

export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

export const WEBHOOK_PING_EVENT = 'webhook.ping';

const AUDIT_TO_WEBHOOK_EVENT: Readonly<Record<string, WebhookEvent>> = {
  'page.create': 'page.create',
  'page.update': 'page.update',
  'page.delete': 'page.delete',
  'comment.create': 'comment.create',
  'share.create': 'share.create',
  'share.revoke': 'share.revoke',
  'member.add': 'member.add',
  'member.remove': 'member.remove',
  'member.role.change': 'member.role.change',
  'member.leave': 'member.leave',
  'row.create': 'row.created',
  'row.created': 'row.created',
  'row.update': 'row.updated',
  'row.updated': 'row.updated',
  'row.delete': 'row.deleted',
  'row.deleted': 'row.deleted',
};

/** Map an audit_log action to a subscribable webhook event, or null if not emitted to webhooks. */
export function auditActionToWebhookEvent(action: string): WebhookEvent | null {
  return AUDIT_TO_WEBHOOK_EVENT[action] ?? null;
}

/**
 * Minimal outbound webhook payload.
 * Contains ONLY identifiers, event name, workspace id, timestamp, and actor id —
 * never page text, titles, emails, secrets, or arbitrary audit metadata.
 */
export interface WebhookPayload {
  event: string;
  workspaceId: string;
  timestamp: string;
  actorId: string | null;
  targetType: string | null;
  targetId: string | null;
  auditId?: string;
  /**
   * Row events only: the database the row belongs to (null if it cannot be resolved). Set by the enqueue function in
   * rls.sql from the row page; the value sent from here is only the fallback for a hard-deleted row. Absent otherwise.
   */
  databaseId?: string | null;
}

export interface AuditWebhookParams {
  auditId: string;
  workspaceId: string;
  actorUserId: string | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  timestamp: string;
  /** The audit entry's meta.databaseId, or null if it has none (row audits have one). */
  databaseId: string | null;
}

const ROW_WEBHOOK_EVENTS: ReadonlySet<WebhookEvent> = new Set(['row.created', 'row.updated', 'row.deleted']);

/**
 * Enqueue pending webhook_deliveries rows inside the same transaction as the audit_log write.
 * Uses the SECURITY DEFINER function enqueue_webhook_deliveries so non-admin actors (editors,
 * commenters) can trigger subscribed workspace webhooks without ever reading webhook configs
 * or secrets. Additive no-op when no enabled webhook subscribes to the event.
 */
export async function enqueueWebhookDeliveriesForAudit(
  client: Pick<Prisma.TransactionClient, '$executeRawUnsafe'>,
  params: AuditWebhookParams,
): Promise<void> {
  const event = auditActionToWebhookEvent(params.action);
  if (!event) return;

  const payload: WebhookPayload = {
    event,
    workspaceId: params.workspaceId,
    timestamp: params.timestamp,
    actorId: params.actorUserId,
    targetType: params.targetType,
    targetId: params.targetId,
    auditId: params.auditId,
    ...(ROW_WEBHOOK_EVENTS.has(event) ? { databaseId: params.databaseId } : {}),
  };

  await client.$executeRawUnsafe(
    `SELECT public.enqueue_webhook_deliveries($1, $2, $3::jsonb)`,
    params.workspaceId,
    event,
    JSON.stringify(payload),
  );
}
