import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { appAuthPrisma } from './db.ts';
import { withIdentity } from './middleware/auth.ts';
import { logError, scrub } from './log.ts';
import { enqueueWebhookDeliveriesForAudit } from './webhooks/events.ts';

export const AUDIT_ACTIONS = {
  AUTH_REGISTER: 'auth.register',
  AUTH_LOGIN_SUCCESS: 'auth.login.success',
  AUTH_LOGIN_FAILURE: 'auth.login.failure',
  AUTH_LOGOUT: 'auth.logout',
  AUTH_REFRESH: 'auth.refresh',
  AUTH_PASSWORD_CHANGE: 'auth.password.change',
  AUTH_LOCKOUT_APPLIED: 'auth.lockout.applied',
  AUTH_LOCKOUT_CLEARED: 'auth.lockout.cleared',
  ACCOUNT_DISABLE: 'account.disable',
  ACCOUNT_ENABLE: 'account.enable',
  ACCOUNT_DELETE: 'account.delete',
  MEMBER_ADD: 'member.add',
  MEMBER_REMOVE: 'member.remove',
  MEMBER_ROLE_CHANGE: 'member.role.change',
  MEMBER_LEAVE: 'member.leave',
  INVITE_CREATE: 'invite.create',
  INVITE_REVOKE: 'invite.revoke',
  INVITE_ACCEPT: 'invite.accept',
  INVITE_RESEND: 'invite.resend',
  INVITE_DECLINE: 'invite.decline',
  PAGE_CREATE: 'page.create',
  PAGE_UPDATE: 'page.update',
  PAGE_MOVE: 'page.move',
  PAGE_DELETE: 'page.delete',
  PAGE_RESTORE: 'page.restore',
  PAGE_DELETE_PERMANENT: 'page.delete_permanent',
  PAGE_CONTENT_UPDATE: 'page.content_update',
  PAGE_MOVE_SPACE: 'page.move_space',
  PAGE_GRANT_SET: 'page.grant_set',
  PAGE_GRANT_REMOVE: 'page.grant_remove',
  PAGE_SETTINGS_UPDATE: 'page.settings_update',
  PAGE_LOCK: 'page.lock',
  PAGE_UNLOCK: 'page.unlock',
  IMAGE_UPLOAD: 'image.upload',
  IMAGE_DELETE: 'image.delete',
  FILE_UPLOAD: 'file.upload',
  FILE_DELETE: 'file.delete',
  SHARE_CREATE: 'share.create',
  SHARE_REVOKE: 'share.revoke',
  SHARE_PERMISSION_CHANGE: 'share.permission_change',
  SHARE_UPDATE: 'share.update',
  TEAMSPACE_CREATE: 'teamspace.create',
  TEAMSPACE_UPDATE: 'teamspace.update',
  TEAMSPACE_DELETE: 'teamspace.delete',
  TEAMSPACE_MEMBER_CHANGE: 'teamspace.member_change',
  VERSION_RESTORE: 'version.restore',
  WORKSPACE_UPDATE: 'workspace.update',
  WORKSPACE_EXPORT: 'workspace.export',
  WEBHOOK_CREATE: 'webhook.create',
  WEBHOOK_UPDATE: 'webhook.update',
  WEBHOOK_DELETE: 'webhook.delete',
  BLOCK_WRITE: 'block.write',
  TOKEN_CREATE: 'token.create',
  TOKEN_REVOKE: 'token.revoke',
  DATABASE_CREATE: 'database.create',
  DATABASE_UPDATE: 'database.update',
  DATABASE_DELETE: 'database.delete',
  DATABASE_CSV_IMPORT: 'database.csv_import',
  PROPERTY_CREATE: 'property.create',
  PROPERTY_CHANGE: 'property.change',
  PROPERTY_DELETE: 'property.delete',
  ROW_CREATE: 'row.create',
  ROW_UPDATE: 'row.update',
  ROW_DELETE: 'row.delete',
  RELATION_CHANGE: 'relation.change',
  VIEW_CREATE: 'view.create',
  VIEW_UPDATE: 'view.update',
  VIEW_DELETE: 'view.delete',
  TEMPLATE_INSTANTIATE: 'template.instantiate',
  COMMENT_CREATE: 'comment.create',
  COMMENT_UPDATE: 'comment.update',
  COMMENT_RESOLVE: 'comment.resolve',
  COMMENT_REOPEN: 'comment.reopen',
  COMMENT_DELETE: 'comment.delete',
  CONNECTION_CREATE: 'connection.create',
  CONNECTION_UPDATE: 'connection.update',
  CONNECTION_REVOKE: 'connection.revoke',
  CONNECTION_ROTATE: 'connection.rotate',
  CONNECTION_HOOK: 'connection.hook',
  SUGGESTION_CREATE: 'suggestion.create',
  SUGGESTION_ACCEPT: 'suggestion.accept',
  SUGGESTION_REJECT: 'suggestion.reject',
  MAIL_TEST: 'mail.test',
  AI_ASK: 'ai.ask',
  AI_TRANSFORM: 'ai.transform',
  MCP_CALL: 'mcp.call',
  COLLAB_REJECTED: 'collab.rejected',
} as const;

export const AUDIT_ACTION_SET: ReadonlySet<string> = new Set<string>(Object.values(AUDIT_ACTIONS));

export interface AuditContext {
  ip?: string | null;
  requestId?: string | null;
  tokenId?: string | null;
  /** A program writes without a key: the Notion import. */
  program?: boolean;
}

/** Extract only the lowercased domain part of an email address (never returns the local part). */
export function emailDomain(email: string): string | null {
  const at = email.lastIndexOf('@');
  if (at < 0 || at === email.length - 1) return null;
  const domain = email.slice(at + 1).trim().toLowerCase();
  return domain.length > 0 ? domain.slice(0, 120) : null;
}

export type ActorKind = 'user' | 'token' | 'connection' | 'system';

const VALID_ACTOR_KINDS = new Set<string>(['user', 'token', 'connection', 'system']);
const FORBIDDEN_META_KEY_RE = /password|token|secret|authorization/i;
const MAX_META_KEYS = 20;
const MAX_META_STRING = 200;
const MAX_META_DEPTH = 3;

export interface AuditEntry {
  workspaceId?: string | null;
  actorUserId?: string | null;
  actorKind?: ActorKind;
  tokenId?: string | null;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  ip?: string | null;
  requestId?: string | null;
  meta?: Record<string, unknown>;
}

export interface AuditOptions {
  strict?: boolean;
}

// Row identifiers are random UUIDs we generated, not secrets; scrub() would redact them as long tokens.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function scrubValue(val: unknown, depth: number): unknown {
  if (val === null) return null;
  if (typeof val === 'string') return UUID_RE.test(val) ? val : scrub(val, MAX_META_STRING);
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  if (depth >= MAX_META_DEPTH) return undefined;
  if (Array.isArray(val)) {
    const out: unknown[] = [];
    for (const item of val.slice(0, MAX_META_KEYS)) {
      const cleaned = scrubValue(item, depth + 1);
      if (cleaned !== undefined) out.push(cleaned);
    }
    return out;
  }
  if (typeof val === 'object') {
    return scrubMetaObject(val as Record<string, unknown>, depth + 1);
  }
  return undefined;
}

function scrubMetaObject(meta: Record<string, unknown>, depth: number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let count = 0;
  for (const [k, v] of Object.entries(meta)) {
    if (count >= MAX_META_KEYS) break;
    if (FORBIDDEN_META_KEY_RE.test(k)) continue;
    const cleaned = scrubValue(v, depth);
    if (cleaned !== undefined) {
      out[k] = cleaned;
      count++;
    }
  }
  return out;
}

/** Scrub metadata for audit_log storage: cap keys, drop secret-like keys, scrub strings to 200 chars. */
export function scrubMeta(meta?: Record<string, unknown>): Record<string, unknown> {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return {};
  return scrubMetaObject(meta, 0);
}

/**
 * Append one row to the append-only audit_log table.
 * Uses raw INSERT without RETURNING so write-only roles (auth role, non-admin members)
 * do not need SELECT permission or a SELECT RLS policy to record events.
 * Never throws into the caller's request path unless called with both `tx` and `{ strict: true }`.
 */
export async function audit(
  entry: AuditEntry,
  tx?: Prisma.TransactionClient,
  opts?: AuditOptions,
): Promise<void> {
  try {
    const isTokenActor = Boolean(entry.tokenId) || entry.actorKind === 'token';
    const actorKind: ActorKind = isTokenActor ? 'token' : (entry.actorKind ?? 'user');
    if (!VALID_ACTOR_KINDS.has(actorKind)) {
      throw new Error('invalid actorKind');
    }
    if (typeof entry.action !== 'string' || !AUDIT_ACTION_SET.has(entry.action)) {
      throw new Error('invalid action');
    }

    const scrubbed = scrubMeta(
      isTokenActor && entry.actorUserId
        ? { ownerUserId: entry.actorUserId, ...(entry.meta ?? {}) }
        : entry.meta,
    );
    const metaJson = JSON.stringify(scrubbed);

    const enqueueForAudit = async (
      client: Pick<Prisma.TransactionClient, '$executeRawUnsafe'>,
      auditId: string | undefined,
    ) => {
      if (!entry.workspaceId || !auditId) return;
      await enqueueWebhookDeliveriesForAudit(client, {
        auditId,
        workspaceId: entry.workspaceId,
        actorUserId: entry.actorUserId ?? null,
        action: entry.action,
        targetType: entry.targetType ?? null,
        targetId: entry.targetId ?? null,
        timestamp: new Date().toISOString(),
        databaseId: typeof entry.meta?.databaseId === 'string' ? entry.meta.databaseId : null,
      });
    };

    const doAppRecord = async (
      client: Pick<Prisma.TransactionClient, '$executeRawUnsafe' | '$queryRawUnsafe'>,
    ) => {
      let auditId: string | undefined;
      if (isTokenActor) {
        if (!entry.workspaceId || !entry.tokenId) {
          throw new Error('token audit entry requires workspaceId and tokenId');
        }
        const tokenRecorded = await client.$queryRawUnsafe<{ id: string }[]>(
          `SELECT public.record_token_audit_log($1::text, $2::text, $3::text, $4::text, $5::text, $6::text, $7::text, $8::jsonb) AS id`,
          entry.workspaceId,
          entry.tokenId,
          entry.action,
          entry.targetType ?? null,
          entry.targetId ?? null,
          entry.ip ?? null,
          entry.requestId ?? null,
          metaJson,
        );
        auditId = tokenRecorded[0]?.id;
        await enqueueForAudit(client, auditId);
        return;
      }
      if (actorKind !== 'user') {
        throw new Error('app audit writer only accepts actorKind user');
      }
      const recorded = await client.$queryRawUnsafe<{ id: string }[]>(
        `SELECT public.record_audit_log($1, $2, $3, $4, $5, $6, $7, $8::jsonb) AS id`,
        entry.workspaceId ?? null,
        'user',
        entry.action,
        entry.targetType ?? null,
        entry.targetId ?? null,
        entry.ip ?? null,
        entry.requestId ?? null,
        metaJson,
      );
      auditId = recorded[0]?.id;
      await enqueueForAudit(client, auditId);
    };

    const doAuthInsert = async () => {
      if (
        entry.action === AUDIT_ACTIONS.AUTH_LOGIN_FAILURE &&
        typeof scrubbed.emailHash === 'string' &&
        scrubbed.emailHash.length > 0
      ) {
        await appAuthPrisma.$executeRawUnsafe(
          `SELECT public.record_auth_login_failure($1, $2, $3, $4::jsonb)`,
          scrubbed.emailHash,
          entry.ip ?? null,
          entry.requestId ?? null,
          metaJson,
        );
        return;
      }
      const id = randomUUID();
      await appAuthPrisma.$executeRawUnsafe(
        `INSERT INTO audit_log
           (id, workspace_id, actor_user_id, actor_kind, action, target_type, target_id, ip, request_id, meta, created_at)
         VALUES ($1, NULL, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, (now() AT TIME ZONE 'UTC'))`,
        id,
        entry.actorUserId ?? null,
        actorKind,
        entry.action,
        entry.targetType ?? null,
        entry.targetId ?? null,
        entry.ip ?? null,
        entry.requestId ?? null,
        metaJson,
      );
    };

    if (tx) {
      await doAppRecord(tx);
    } else if (entry.workspaceId && entry.actorUserId) {
      await withIdentity(entry.actorUserId, (t) => doAppRecord(t));
    } else if (!entry.workspaceId) {
      await doAuthInsert();
    } else {
      throw new Error('workspace-scoped audit entry requires tx or actorUserId');
    }
  } catch (err) {
    if (tx && opts?.strict) {
      throw err;
    }
    logError({ msg: 'audit write failed', action: entry.action });
  }
}
