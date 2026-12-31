import { lockAndCheckCredentialVersion } from '../auth/credential-lock.ts';
import { raceHook } from '../auth/race-hook.ts';
import crypto from 'node:crypto';
import { Prisma } from '@prisma/client';
import { positionAfter } from '@jotbury/shared';
import { appAuthPrisma, appUserPrisma } from '../db.ts';
import { withIdentity } from '../middleware/auth.ts';
import {
  can,
  ForbiddenError,
  getMemberRole,
  NotFoundError,
  requirePageAction,
  requireRole,
} from '../permissions.ts';
import { audit, AUDIT_ACTIONS, scrubMeta, type AuditContext } from '../audit.ts';
import { acquirePageDocLock } from '../blocks/service.ts';
import { ensurePagesLocked } from '../page-locks.ts';
import { replaceLiveDoc } from '../collab/invalidate.ts';
import {
  notifyConnectionCreated,
  notifyConnectionRevoked,
  notifyConnectionRotated,
  notifySuggestionWaiting,
} from '../mail/notify.ts';
import { isMailConfigured } from '../mail/mailer.ts';
import { logError } from '../log.ts';
import { cutText } from '../storable-text.ts';
import {
  createApiToken,
  hashApiToken,
  MAX_ACTIVE_TOKENS_PER_USER,
  revokeApiToken,
  TOKEN_PREFIX,
  TokenLimitError,
  type ApiTokenScope,
} from '../tokens/service.ts';
import {
  decryptWebhookSecret,
  encryptWebhookSecret,
  generateWebhookSecret,
  isWebhooksConfigured,
  signWebhookPayload,
  signWebhookPayloadV2,
  WebhooksDisabledError,
} from '../webhooks/crypto.ts';
import { InvalidDocumentError, assertDocWithinLimits, contentToStore, parseStoredDoc, sanitizeDocContent } from '../blocks/service.ts';
import { canWritePageById, requirePageWriteAccess } from '../databases/page-access.ts';
import { assertTeamspaceWriteAccess, createPageInTx } from '../pages/service.ts';
import { parseDocJson, recordVersion } from '../history/service.ts';

export const CONNECTION_KINDS = ['n8n', 'custom', 'ai_agent'] as const;
export type ConnectionKind = (typeof CONNECTION_KINDS)[number];

export const CONNECTION_LEVELS = ['read', 'comment', 'suggest', 'edit'] as const;
export type ConnectionLevel = (typeof CONNECTION_LEVELS)[number];

export const CONNECTION_SCOPES = ['workspace', 'pages'] as const;
export type ConnectionScope = (typeof CONNECTION_SCOPES)[number];

export const SUGGESTION_STATUSES = ['pending', 'accepted', 'rejected'] as const;
export type SuggestionStatus = (typeof SUGGESTION_STATUSES)[number];

export const MAX_CONNECTIONS_PER_WORKSPACE = 25;
export const MAX_SCOPED_PAGES = 50;
export const HOOK_TIMESTAMP_WINDOW_SEC = 300; // 5 minutes
export const HOOK_MAX_BODY_BYTES = 256 * 1024; // 256 KB

const LEVEL_RANK: Record<ConnectionLevel, number> = {
  read: 1,
  comment: 2,
  suggest: 3,
  edit: 4,
};

const READ_SCOPES: ApiTokenScope[] = [
  'workspace:read',
  'pages:read',
  'blocks:read',
  'databases:read',
  'search:read',
];

const EDIT_SCOPES: ApiTokenScope[] = [
  'workspace:read',
  'pages:read',
  'blocks:read',
  'databases:read',
  'search:read',
  'pages:write',
  'blocks:write',
  'databases:write',
];

export class ConnectionLimitError extends Error {
  constructor() {
    super(`maximum connections per workspace reached (${MAX_CONNECTIONS_PER_WORKSPACE})`);
  }
}

export class ConnectionRevokedError extends Error {
  constructor() {
    super('connection is revoked');
  }
}

export class ConnectionScopeError extends Error {
  constructor(message = 'target page is outside connection scope') {
    super(message);
  }
}

export class InvalidConnectionInputError extends Error {
  constructor(message: string) {
    super(message);
  }
}

export class SuggestionAlreadyReviewedError extends Error {
  constructor() {
    super('suggestion has already been reviewed');
  }
}

export class HookAuthError extends Error {
  constructor(message = 'invalid signature') {
    super(message);
  }
}

export class HookReplayError extends Error {
  constructor() {
    super('duplicate delivery');
  }
}

export class HookBusyError extends Error {
  constructor() {
    super('this delivery is under way; try again in a moment');
  }
}

/** While a delivery is written, copies of it wait for how that ends, each with a connection to the database. More of them
 *  than this would take the connections that everybody else needs (review 2026-12-22: 17 copies took all of them). */
const MAX_WAITING_COPIES = 3;
const copiesUnderWay = new Map<string, number>();

async function oneOfFewCopies<T>(delivery: string, write: () => Promise<T>): Promise<T> {
  const others = copiesUnderWay.get(delivery) ?? 0;
  if (others > MAX_WAITING_COPIES) throw new HookBusyError();
  copiesUnderWay.set(delivery, others + 1);
  try {
    return await write();
  } finally {
    const left = copiesUnderWay.get(delivery)! - 1;
    if (left > 0) copiesUnderWay.set(delivery, left);
    else copiesUnderWay.delete(delivery);
  }
}

/** Only for tests: the number of deliveries that are being written. */
export function hookDeliveriesUnderWay(): number {
  return copiesUnderWay.size;
}

/**
 * Compute effective permission level.
 * L18 invariant: a connection that reads untrusted content can NEVER hold silent write power;
 * `readsUntrustedContent = true` forces `edit` down to `suggest` at the API layer.
 */
export function effectiveConnectionLevel(
  level: ConnectionLevel,
  readsUntrustedContent: boolean,
): ConnectionLevel {
  if (readsUntrustedContent && level === 'edit') {
    return 'suggest';
  }
  return level;
}

/**
 * A connection may only operate while its creator is still a workspace member whose CURRENT role
 * allows managing connections (members.manage). Demotion to editor/viewer or removal kills the
 * connection immediately; re-checked on every /v1 request and every inbound hook.
 */
export async function isConnectionCreatorActive(
  createdBy: string,
  workspaceId: string,
): Promise<'ok' | 'removed' | 'demoted'> {
  // A disabled or deleted creator can never act, whatever role they still hold.
  const creator = await appAuthPrisma.user.findUnique({ where: { id: createdBy }, select: { disabledAt: true } });
  if (!creator || creator.disabledAt !== null) return 'removed';
  return withIdentity(createdBy, async (tx) => {
    const role = await getMemberRole(tx, createdBy, workspaceId);
    if (role === null) return 'removed' as const;
    return can(role, 'members.manage') ? ('ok' as const) : ('demoted' as const);
  });
}

export function levelAtLeast(level: ConnectionLevel, minLevel: ConnectionLevel): boolean {
  return LEVEL_RANK[level] >= LEVEL_RANK[minLevel];
}

export function scopesForConnectionLevel(level: ConnectionLevel): ApiTokenScope[] {
  return level === 'edit' ? [...EDIT_SCOPES] : [...READ_SCOPES];
}

export interface ConnectionView {
  id: string;
  workspaceId: string;
  name: string;
  kind: ConnectionKind;
  level: ConnectionLevel;
  effectiveLevel: ConnectionLevel;
  scope: ConnectionScope;
  pageIds: string[];
  readsUntrustedContent: boolean;
  createdBy: string;
  creatorName?: string;
  tokenId: string;
  tokenPrefix: string;
  enabled: boolean;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  updatedAt: string;
  hookPath: string;
}

export interface CreatedConnection extends ConnectionView {
  token: string;
  signingSecret: string;
}

export interface ConnectionRuntimeRecord {
  id: string;
  workspaceId: string;
  name: string;
  kind: ConnectionKind;
  level: ConnectionLevel;
  effectiveLevel: ConnectionLevel;
  scope: ConnectionScope;
  pageIds: string[];
  readsUntrustedContent: boolean;
  createdBy: string;
  tokenId?: string;
  enabled: boolean;
  revokedAt: Date | null;
}

export type SuggestionKind = 'replace' | 'append' | 'create';

export interface SuggestionView {
  id: string;
  workspaceId: string;
  pageId: string;
  connectionId: string;
  connectionName?: string;
  proposedContent: unknown;
  summary: string | null;
  /** What accepting does: replace the page, append to it, or create a child page (audit WH-08). */
  kind: SuggestionKind;
  status: SuggestionStatus;
  reviewedBy: string | null;
  reviewedAt: string | null;
  createdAt: string;
}

export interface ConnectionActivityItem {
  id: string;
  workspaceId: string | null;
  actorUserId: string | null;
  actorKind: string;
  action: string;
  targetType: string | null;
  targetId: string | null;
  ip?: string | null;
  requestId: string | null;
  meta: Record<string, unknown>;
  createdAt: string;
}

function toConnectionView(
  row: {
    id: string;
    workspaceId: string;
    name: string;
    kind: string;
    level: string;
    scope: string;
    pageIds: string[];
    readsUntrustedContent: boolean;
    createdBy: string;
    tokenId: string;
    enabled: boolean;
    lastUsedAt: Date | null;
    revokedAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
  },
  tokenPrefix: string,
  creatorName?: string,
): ConnectionView {
  const level = row.level as ConnectionLevel;
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    kind: row.kind as ConnectionKind,
    level,
    effectiveLevel: effectiveConnectionLevel(level, row.readsUntrustedContent),
    scope: row.scope as ConnectionScope,
    pageIds: row.pageIds,
    readsUntrustedContent: row.readsUntrustedContent,
    createdBy: row.createdBy,
    ...(creatorName !== undefined ? { creatorName } : {}),
    tokenId: row.tokenId,
    tokenPrefix,
    enabled: row.enabled,
    lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    hookPath: `/hooks/${row.id}`,
  };
}

interface SuggestionRow {
  id: string;
  workspaceId: string;
  pageId: string;
  connectionId: string;
  proposedContent: Record<string, unknown>;
  appendedContent: Record<string, unknown> | null;
  summary: string | null;
  kind: string;
  newPageTitle: string | null;
  status: string;
  reviewedBy: string | null;
  reviewedAt: Date | null;
  createdAt: Date;
}

/** A page_suggestions row with its two documents as JSON text. */
type SuggestionRowDb = Omit<SuggestionRow, 'proposedContent' | 'appendedContent'> & {
  proposedContent: string;
  appendedContent: string | null;
};

// The documents of a suggestion are written and read as JSON text, never as Prisma JSON values: Prisma's engine refuses
// a value nested deeper than about 123 levels, and a document may need up to 132 (see recordVersion, history/service.ts).
const SUGGESTION_COLUMNS = Prisma.sql`
  id, workspace_id AS "workspaceId", page_id AS "pageId", connection_id AS "connectionId",
  proposed_content::text AS "proposedContent", appended_content::text AS "appendedContent", summary, kind,
  new_page_title AS "newPageTitle", status, reviewed_by AS "reviewedBy", reviewed_at AS "reviewedAt",
  created_at AS "createdAt"`;

function suggestionRow(row: SuggestionRowDb): SuggestionRow {
  return {
    ...row,
    proposedContent: JSON.parse(row.proposedContent) as Record<string, unknown>,
    appendedContent: row.appendedContent === null ? null : (JSON.parse(row.appendedContent) as Record<string, unknown>),
  };
}

/** The suggestion, or NotFoundError when RLS does not show it to the caller. */
async function getSuggestion(tx: Prisma.TransactionClient, id: string): Promise<SuggestionRow> {
  const rows = await tx.$queryRaw<SuggestionRowDb[]>`SELECT ${SUGGESTION_COLUMNS} FROM page_suggestions WHERE id = ${id}`;
  if (rows.length === 0) throw new NotFoundError();
  return suggestionRow(rows[0]);
}

async function insertSuggestion(
  tx: Prisma.TransactionClient,
  input: {
    workspaceId: string;
    pageId: string;
    connectionId: string;
    proposedContent: Record<string, unknown>;
    appendedContent?: Record<string, unknown>;
    summary: string | null;
    kind: SuggestionKind;
    newPageTitle?: string | null;
  },
): Promise<SuggestionRow> {
  const appended = input.appendedContent ? JSON.stringify(input.appendedContent) : null;
  const rows = await tx.$queryRaw<SuggestionRowDb[]>`
    INSERT INTO page_suggestions
      (id, workspace_id, page_id, connection_id, proposed_content, appended_content, summary, kind, new_page_title,
       status, created_at)
    VALUES
      (${crypto.randomUUID()}, ${input.workspaceId}, ${input.pageId}, ${input.connectionId},
       ${JSON.stringify(input.proposedContent)}::jsonb, ${appended}::jsonb, ${input.summary}, ${input.kind},
       ${input.newPageTitle ?? null}, 'pending', ${new Date()})
    RETURNING ${SUGGESTION_COLUMNS}`;
  return suggestionRow(rows[0]);
}

function toSuggestionView(row: SuggestionRow, connectionName?: string): SuggestionView {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    pageId: row.pageId,
    connectionId: row.connectionId,
    ...(connectionName !== undefined ? { connectionName } : {}),
    proposedContent: row.proposedContent,
    summary: row.summary,
    kind: row.kind as SuggestionKind,
    status: row.status as SuggestionStatus,
    reviewedBy: row.reviewedBy,
    reviewedAt: row.reviewedAt ? row.reviewedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

const CONNECTION_PUBLIC_SELECT = {
  id: true,
  workspaceId: true,
  name: true,
  kind: true,
  level: true,
  scope: true,
  pageIds: true,
  readsUntrustedContent: true,
  createdBy: true,
  tokenId: true,
  enabled: true,
  lastUsedAt: true,
  revokedAt: true,
  createdAt: true,
  updatedAt: true,
} as const;

/**
 * Validate and sanitise a proposed Tiptap document JSON value at the API boundary.
 */
export function sanitizeProposedDocument(
  raw: Record<string, unknown> | string,
): Record<string, unknown> {
  let obj: unknown;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      throw new InvalidDocumentError();
    }
  } else {
    obj = raw;
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new InvalidDocumentError();
  }
  // Before JSON.stringify, which overflows the stack on a caller's very deep nesting.
  assertDocWithinLimits(obj);
  const serialized = contentToStore('doc', JSON.stringify(obj));
  if (typeof serialized !== 'string') {
    throw new InvalidDocumentError();
  }
  const parsed = JSON.parse(serialized) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new InvalidDocumentError();
  }
  return parsed as Record<string, unknown>;
}

/**
 * Check whether `targetPageId` is in `rootPageIds` or is a descendant of one of them
 * within `workspaceId` (runs inside the caller's RLS transaction).
 */
export async function isPageInConnectionScope(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  rootPageIds: string[],
  targetPageId: string,
): Promise<boolean> {
  if (rootPageIds.length === 0) return false;
  if (rootPageIds.includes(targetPageId)) return true;

  const rows = await tx.$queryRaw<{ matched: boolean }[]>`
    WITH RECURSIVE ancestors(id, parent_id, database_id, depth) AS (
      SELECT id, parent_id, database_id, 0
        FROM pages
       WHERE id = ${targetPageId}
         AND workspace_id = ${workspaceId}
         AND deleted_at IS NULL
      UNION ALL
      SELECT p.id, p.parent_id, p.database_id, a.depth + 1
        FROM ancestors a
        LEFT JOIN databases d
          ON a.parent_id IS NULL
         AND a.database_id IS NOT NULL
         AND d.id = a.database_id
         AND d.workspace_id = ${workspaceId}
        JOIN pages p
          ON p.id = COALESCE(a.parent_id, d.page_id)
       WHERE p.workspace_id = ${workspaceId}
         AND p.deleted_at IS NULL
         AND a.depth < 100
    )
    SELECT EXISTS (
      SELECT 1 FROM ancestors WHERE id = ANY(${rootPageIds}::text[])
    ) AS matched
  `;
  return rows[0]?.matched === true;
}

/**
 * Return all visible page IDs inside the subtrees rooted at `rootPageIds` (capped at 10,000).
 */
export async function getAllowedSubtreePageIds(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  rootPageIds: string[],
): Promise<Set<string>> {
  if (rootPageIds.length === 0) return new Set();
  const rows = await tx.$queryRaw<{ id: string }[]>`
    WITH RECURSIVE tree(id) AS (
      SELECT id FROM pages
       WHERE id = ANY(${rootPageIds}::text[])
         AND workspace_id = ${workspaceId}
         AND deleted_at IS NULL
      UNION
      SELECT p.id FROM pages p
        JOIN tree t ON p.parent_id = t.id
       WHERE p.workspace_id = ${workspaceId}
         AND p.deleted_at IS NULL
    )
    SELECT id FROM tree LIMIT 10000
  `;
  return new Set(rows.map((r) => r.id));
}

export interface ConnectionAuditEntry {
  ownerUserId: string;
  connectionId: string;
  workspaceId: string;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  ip?: string | null;
  requestId?: string | null;
  meta?: Record<string, unknown>;
}

/**
 * Append a connection-attributed audit row (`actor_kind = 'connection'`, `actor_user_id = connectionId`)
 * through the runtime-safe SECURITY DEFINER `record_connection_action_audit` function.
 */
export async function auditConnectionAction(
  entry: ConnectionAuditEntry,
  tx?: Prisma.TransactionClient,
): Promise<void> {
  try {
    const metaJson = JSON.stringify(
      scrubMeta({
        ownerUserId: entry.ownerUserId,
        ...(entry.meta ?? {}),
      }),
    );
    const exec = async (client: Pick<Prisma.TransactionClient, '$executeRawUnsafe'>) => {
      await client.$executeRawUnsafe(
        `SELECT public.record_connection_action_audit($1::text, $2::text, $3::text, $4::text, $5::text, $6::text, $7::text, $8::jsonb)`,
        entry.workspaceId,
        entry.connectionId,
        entry.action,
        entry.targetType ?? null,
        entry.targetId ?? null,
        entry.ip ?? null,
        entry.requestId ?? null,
        metaJson,
      );
    };
    if (tx) {
      await exec(tx);
    } else {
      await withIdentity(entry.ownerUserId, (t) => exec(t));
    }
  } catch (err) {
    logError({ msg: 'connection audit write failed', action: entry.action });
    if (tx) throw err;
  }
}

export async function touchConnection(connectionId: string): Promise<boolean> {
  try {
    const rows = await appUserPrisma.$queryRawUnsafe<{ touched: boolean }[]>(
      `SELECT public.touch_connection($1::text) AS touched`,
      connectionId,
    );
    return rows[0]?.touched === true;
  } catch {
    return false;
  }
}

async function validateScopedPageIds(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  pageIds: string[],
): Promise<string[]> {
  const unique = [...new Set(pageIds)];
  if (unique.length === 0) {
    throw new InvalidConnectionInputError('pageIds is required when scope is pages');
  }
  if (unique.length > MAX_SCOPED_PAGES) {
    throw new InvalidConnectionInputError(`at most ${MAX_SCOPED_PAGES} scoped pages allowed`);
  }
  const found = await tx.page.findMany({
    where: { id: { in: unique }, workspaceId, deletedAt: null },
    select: { id: true },
  });
  if (found.length !== unique.length) {
    throw new InvalidConnectionInputError('one or more scoped pages were not found in this workspace');
  }
  return unique;
}

export interface CreateConnectionInput {
  name: string;
  kind: ConnectionKind;
  level?: ConnectionLevel;
  scope?: ConnectionScope;
  pageIds?: string[];
  readsUntrustedContent?: boolean;
  enabled?: boolean;
}

export async function createConnection(
  userId: string,
  workspaceId: string,
  input: CreateConnectionInput,
  credentialVersion: number,
  ctx?: AuditContext,
): Promise<CreatedConnection> {
  const readsUntrustedContent = Boolean(input.readsUntrustedContent);
  const requestedLevel: ConnectionLevel =
    input.level ?? (readsUntrustedContent ? 'suggest' : 'read');
  const finalLevel = effectiveConnectionLevel(requestedLevel, readsUntrustedContent);
  const scope: ConnectionScope = input.scope ?? 'workspace';
  const enabled = input.enabled ?? true;

  // Validate role, config, limits, and scoped pages BEFORE minting an API token.
  let validatedPageIds: string[] = [];
  await withIdentity(userId, async (tx) => {
    await requireRole(tx, userId, workspaceId, 'members.manage');

    if (!isWebhooksConfigured()) {
      throw new WebhooksDisabledError();
    }

    const activeCount = await tx.connection.count({
      where: { workspaceId, revokedAt: null },
    });
    if (activeCount >= MAX_CONNECTIONS_PER_WORKSPACE) {
      throw new ConnectionLimitError();
    }

    if (scope === 'pages') {
      validatedPageIds = await validateScopedPageIds(tx, workspaceId, input.pageIds ?? []);
    }
  });

  // Mint API token through the existing token machinery with scopes derived from level.
  const tokenScopes = scopesForConnectionLevel(finalLevel);
  const createdToken = await createApiToken(
    userId,
    workspaceId,
    {
      name: cutText(`Connection: ${input.name}`, 100),
      scopes: tokenScopes,
      expiresInDays: 365,
    },
    { notify: false, credentialVersion },
  );

  const signingSecret = generateWebhookSecret();
  const signingSecretEncrypted = encryptWebhookSecret(signingSecret);

  let createdConnection: CreatedConnection;
  try {
    createdConnection = await withIdentity(userId, async (tx) => {
      await requireRole(tx, userId, workspaceId, 'members.manage');

      const created = await tx.connection.create({
        data: {
          workspaceId,
          name: input.name,
          kind: input.kind,
          level: finalLevel,
          scope,
          pageIds: validatedPageIds,
          readsUntrustedContent,
          createdBy: userId,
          tokenId: createdToken.id,
          signingSecretEncrypted,
          enabled,
        },
        select: CONNECTION_PUBLIC_SELECT,
      });

      await audit(
        {
          workspaceId,
          actorUserId: userId,
          actorKind: 'user',
          action: AUDIT_ACTIONS.CONNECTION_CREATE,
          targetType: 'connection',
          targetId: created.id,
          ip: ctx?.ip,
          requestId: ctx?.requestId,
          meta: {
            kind: created.kind,
            level: created.level,
            scope: created.scope,
            readsUntrustedContent: created.readsUntrustedContent,
            enabled: created.enabled,
            pageCount: created.pageIds.length,
          },
        },
        tx,
        { strict: true },
      );

      return {
        ...toConnectionView(created, createdToken.prefix),
        token: createdToken.token,
        signingSecret,
      };
    });
  } catch (err) {
    // Roll back the minted token if connection row creation failed.
    await revokeApiToken(userId, createdToken.id, { notify: false }).catch(() => {});
    throw err;
  }

  await notifyConnectionCreated({
    workspaceId,
    createdByUserId: userId,
    connectionName: createdConnection.name,
  });

  return createdConnection;
}

export async function listConnections(
  userId: string,
  workspaceId: string,
): Promise<{ items: ConnectionView[] }> {
  return withIdentity(userId, async (tx) => {
    await requireRole(tx, userId, workspaceId, 'members.manage');

    const rows = await tx.connection.findMany({
      where: { workspaceId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: {
        ...CONNECTION_PUBLIC_SELECT,
        token: { select: { prefix: true } },
      },
    });

    const creatorIds = [...new Set(rows.map((r) => r.createdBy))];
    const users =
      creatorIds.length > 0
        ? await tx.user.findMany({
            where: { id: { in: creatorIds } },
            select: { id: true, name: true },
          })
        : [];
    const nameById = new Map(users.map((u) => [u.id, u.name]));

    return {
      items: rows.map((row) =>
        toConnectionView(row, row.token.prefix, nameById.get(row.createdBy) ?? 'Unknown'),
      ),
    };
  });
}

export interface UpdateConnectionInput {
  name?: string;
  level?: ConnectionLevel;
  scope?: ConnectionScope;
  pageIds?: string[];
  readsUntrustedContent?: boolean;
  enabled?: boolean;
}

/**
 * A connection's token authenticates as the member who created it, so changing it or minting a new token for it
 * is the creator's act alone, whatever the caller's workspace role (audit WH-01). Revoking is deliberately not
 * guarded this way: it only removes access, so admins keep that control.
 */
function requireConnectionCreator(userId: string, createdBy: string): void {
  if (userId !== createdBy) throw new ForbiddenError();
}

export async function updateConnection(
  userId: string,
  connectionId: string,
  input: UpdateConnectionInput,
  ctx?: AuditContext,
): Promise<ConnectionView> {
  return withIdentity(userId, async (tx) => {
    const existing = await tx.connection.findFirst({
      where: { id: connectionId },
      select: {
        ...CONNECTION_PUBLIC_SELECT,
        token: { select: { prefix: true } },
      },
    });
    if (!existing) throw new NotFoundError();
    await requireRole(tx, userId, existing.workspaceId, 'members.manage');
    // A connection acts with its creator's access, so only the creator may change what it can do.
    requireConnectionCreator(userId, existing.createdBy);
    if (existing.revokedAt) throw new ConnectionRevokedError();

    // L18 latch: once a connection reads untrusted content the flag can never be cleared through
    // update (rotate or recreate the connection instead); level is capped to suggest by
    // effectiveConnectionLevel while the flag stays on.
    if (existing.readsUntrustedContent && input.readsUntrustedContent === false) {
      throw new InvalidConnectionInputError(
        'readsUntrustedContent cannot be switched off once set; create a new connection instead',
      );
    }
    const nextReadsUntrusted =
      input.readsUntrustedContent !== undefined
        ? input.readsUntrustedContent
        : existing.readsUntrustedContent;
    const rawNextLevel = (input.level ?? existing.level) as ConnectionLevel;
    const nextLevel = effectiveConnectionLevel(rawNextLevel, nextReadsUntrusted);

    const nextScope = (input.scope ?? existing.scope) as ConnectionScope;
    let nextPageIds = existing.pageIds;
    if (nextScope === 'workspace') {
      nextPageIds = [];
    } else if (input.pageIds !== undefined || input.scope === 'pages') {
      nextPageIds = await validateScopedPageIds(
        tx,
        existing.workspaceId,
        input.pageIds ?? existing.pageIds,
      );
    }

    const updated = await tx.connection.update({
      where: { id: existing.id },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        level: nextLevel,
        scope: nextScope,
        pageIds: nextPageIds,
        readsUntrustedContent: nextReadsUntrusted,
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      },
      select: {
        ...CONNECTION_PUBLIC_SELECT,
        token: { select: { prefix: true } },
      },
    });

    if (nextLevel !== existing.level) {
      await tx.apiToken.update({
        where: { id: existing.tokenId },
        data: { scopes: scopesForConnectionLevel(nextLevel) },
      });
    }

    const changedFields: string[] = [];
    if (input.name !== undefined) changedFields.push('name');
    if (input.level !== undefined || nextLevel !== existing.level) changedFields.push('level');
    if (input.scope !== undefined) changedFields.push('scope');
    if (input.pageIds !== undefined) changedFields.push('pageIds');
    if (input.readsUntrustedContent !== undefined) changedFields.push('readsUntrustedContent');
    if (input.enabled !== undefined) changedFields.push('enabled');

    await audit(
      {
        workspaceId: existing.workspaceId,
        actorUserId: userId,
        actorKind: 'user',
        action: AUDIT_ACTIONS.CONNECTION_UPDATE,
        targetType: 'connection',
        targetId: updated.id,
        ip: ctx?.ip,
        requestId: ctx?.requestId,
        meta: {
          fields: changedFields,
          level: updated.level,
          scope: updated.scope,
          readsUntrustedContent: updated.readsUntrustedContent,
          enabled: updated.enabled,
        },
      },
      tx,
      { strict: true },
    );

    return toConnectionView(updated, updated.token.prefix);
  });
}

export async function revokeConnection(
  userId: string,
  connectionId: string,
  ctx?: AuditContext,
): Promise<{ ok: true; id: string; revokedAt: string }> {
  const outcome = await withIdentity(userId, async (tx) => {
    const existing = await tx.connection.findFirst({
      where: { id: connectionId },
      select: { id: true, workspaceId: true, name: true, tokenId: true, revokedAt: true },
    });
    if (!existing) throw new NotFoundError();
    await requireRole(tx, userId, existing.workspaceId, 'members.manage');

    if (existing.revokedAt) {
      return {
        ok: true as const,
        id: existing.id,
        revokedAt: existing.revokedAt.toISOString(),
        wasAlreadyRevoked: true,
        workspaceId: existing.workspaceId,
        name: existing.name,
      };
    }

    const now = new Date();
    await tx.connection.update({
      where: { id: existing.id },
      data: { revokedAt: now, enabled: false },
    });
    await tx.apiToken.updateMany({
      where: { id: existing.tokenId, revokedAt: null },
      data: { revokedAt: now },
    });

    await audit(
      {
        workspaceId: existing.workspaceId,
        actorUserId: userId,
        actorKind: 'user',
        action: AUDIT_ACTIONS.CONNECTION_REVOKE,
        targetType: 'connection',
        targetId: existing.id,
        ip: ctx?.ip,
        requestId: ctx?.requestId,
      },
      tx,
      { strict: true },
    );

    return {
      ok: true as const,
      id: existing.id,
      revokedAt: now.toISOString(),
      wasAlreadyRevoked: false,
      workspaceId: existing.workspaceId,
      name: existing.name,
    };
  });

  if (!outcome.wasAlreadyRevoked) {
    await notifyConnectionRevoked({
      workspaceId: outcome.workspaceId,
      revokedByUserId: userId,
      connectionName: outcome.name,
    });
  }

  return { ok: true, id: outcome.id, revokedAt: outcome.revokedAt };
}

export async function rotateConnection(
  userId: string,
  connectionId: string,
  credentialVersion: number,
  ctx?: AuditContext,
): Promise<CreatedConnection> {
  if (!isWebhooksConfigured()) throw new WebhooksDisabledError();

  await raceHook('connection:rotate');
  const rotated = await withIdentity(userId, async (tx) => {
    const locked = await tx.$queryRawUnsafe<
      Array<{
        id: string;
        workspace_id: string;
        name: string;
        level: string;
        reads_untrusted_content: boolean;
        created_by: string;
        token_id: string;
        revoked_at: Date | null;
      }>
    >(
      `SELECT id, workspace_id, name, level, reads_untrusted_content, created_by, token_id, revoked_at
         FROM public.connections
        WHERE id = $1
        FOR UPDATE`,
      connectionId,
    );
    const current = locked[0];
    if (!current) throw new NotFoundError();
    await requireRole(tx, userId, current.workspace_id, 'members.manage');
    // Rotation returns a fresh token that authenticates as the creator: nobody else may ask for one.
    requireConnectionCreator(userId, current.created_by);
    // The new token authenticates as the caller: refused once a password change or reset has moved the account on.
    await lockAndCheckCredentialVersion(tx, userId, credentialVersion);
    if (current.revoked_at) throw new ConnectionRevokedError();

    const now = new Date();

    // Revoke the previous token before checking active token quota so rotation
    // succeeds even when the creator is at MAX_ACTIVE_TOKENS_PER_USER.
    await tx.apiToken.updateMany({
      where: { id: current.token_id, revokedAt: null },
      data: { revokedAt: now },
    });

    const activeCount = await tx.apiToken.count({
      where: {
        workspaceId: current.workspace_id,
        createdBy: current.created_by,
        revokedAt: null,
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
    });
    if (activeCount >= MAX_ACTIVE_TOKENS_PER_USER) {
      throw new TokenLimitError();
    }

    const effLevel = effectiveConnectionLevel(
      current.level as ConnectionLevel,
      current.reads_untrusted_content,
    );
    const secretBytes = crypto.randomBytes(32).toString('base64url');
    const fullSecret = `${TOKEN_PREFIX}${secretBytes}`;
    const prefix = secretBytes.slice(0, 8);
    const tokenHash = hashApiToken(fullSecret);
    const expiresAt = new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000);

    const newToken = await tx.apiToken.create({
      data: {
        workspaceId: current.workspace_id,
        createdBy: current.created_by,
        name: cutText(`Connection: ${current.name}`, 100),
        prefix,
        tokenHash,
        scopes: scopesForConnectionLevel(effLevel),
        expiresAt,
      },
      select: { id: true, prefix: true },
    });

    const signingSecret = generateWebhookSecret();
    const signingSecretEncrypted = encryptWebhookSecret(signingSecret);

    const updated = await tx.connection.update({
      where: { id: current.id },
      data: {
        tokenId: newToken.id,
        signingSecretEncrypted,
      },
      select: CONNECTION_PUBLIC_SELECT,
    });

    await audit(
      {
        workspaceId: current.workspace_id,
        actorUserId: userId,
        actorKind: 'user',
        action: AUDIT_ACTIONS.CONNECTION_ROTATE,
        targetType: 'connection',
        targetId: updated.id,
        ip: ctx?.ip,
        requestId: ctx?.requestId,
        meta: { rotatedToken: true, rotatedSecret: true },
      },
      tx,
      { strict: true },
    );

    return {
      ...toConnectionView(updated, newToken.prefix),
      token: fullSecret,
      signingSecret,
    };
  });

  await notifyConnectionRotated({
    workspaceId: rotated.workspaceId,
    rotatedByUserId: userId,
    connectionName: rotated.name,
  });

  return rotated;
}

export async function listConnectionActivity(
  userId: string,
  connectionId: string,
  opts: { limit: number; cursor?: string },
): Promise<{ items: ConnectionActivityItem[]; nextCursor: string | null }> {
  return withIdentity(userId, async (tx) => {
    const conn = await tx.connection.findFirst({
      where: { id: connectionId },
      select: { id: true, workspaceId: true },
    });
    if (!conn) throw new NotFoundError();
    const role = await requireRole(tx, userId, conn.workspaceId, 'members.manage');
    const isOwner = role === 'owner';

    const andClauses: Prisma.AuditLogWhereInput[] = [];
    if (opts.cursor) {
      const sep = opts.cursor.indexOf('|');
      if (sep === -1) {
        andClauses.push({ createdAt: { lt: new Date(opts.cursor) } });
      } else {
        const cursorDate = new Date(opts.cursor.slice(0, sep));
        const cursorId = opts.cursor.slice(sep + 1);
        andClauses.push({
          OR: [
            { createdAt: { lt: cursorDate } },
            { createdAt: cursorDate, id: { lt: cursorId } },
          ],
        });
      }
    }

    const rows = await tx.auditLog.findMany({
      where: {
        workspaceId: conn.workspaceId,
        actorKind: 'connection',
        actorUserId: conn.id,
        ...(andClauses.length > 0 ? { AND: andClauses } : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: opts.limit + 1,
    });

    const hasMore = rows.length > opts.limit;
    const page = hasMore ? rows.slice(0, opts.limit) : rows;
    const tail = hasMore ? page[page.length - 1] : null;
    const nextCursor = tail ? `${tail.createdAt.toISOString()}|${tail.id}` : null;

    return {
      items: page.map((row) => ({
        id: row.id,
        workspaceId: row.workspaceId,
        actorUserId: row.actorUserId,
        actorKind: row.actorKind,
        action: row.action,
        targetType: row.targetType,
        targetId: row.targetId,
        ...(isOwner ? { ip: row.ip } : {}),
        requestId: row.requestId,
        meta: (row.meta ?? {}) as Record<string, unknown>,
        createdAt: row.createdAt.toISOString(),
      })),
      nextCursor,
    };
  });
}

const SUGGESTION_MAIL_COOLDOWN_MS = 60 * 60 * 1000;
const MAX_SUGGESTION_MAIL_KEYS = 10_000;
let maxSuggestionMailKeys = MAX_SUGGESTION_MAIL_KEYS;
const suggestionMailBuckets = new Map<string, number>();

export function resetSuggestionMailLimiter(): void {
  suggestionMailBuckets.clear();
  maxSuggestionMailKeys = MAX_SUGGESTION_MAIL_KEYS;
}

/** Test-only seam (active only when NODE_ENV === 'test'): a shorter list, until the next reset. Answers the real length. */
export function setMaxSuggestionMailKeysForTest(n: number): number {
  if (process.env.NODE_ENV === 'test') maxSuggestionMailKeys = n;
  return MAX_SUGGESTION_MAIL_KEYS;
}

function consumeSuggestionMailLimit(connectionId: string, now = Date.now()): boolean {
  const cutoff = now - SUGGESTION_MAIL_COOLDOWN_MS;
  if (!suggestionMailBuckets.has(connectionId) && suggestionMailBuckets.size >= maxSuggestionMailKeys) {
    for (const [k, ts] of suggestionMailBuckets) {
      if (ts <= cutoff) suggestionMailBuckets.delete(k);
    }
    while (suggestionMailBuckets.size >= maxSuggestionMailKeys) {
      const oldest = suggestionMailBuckets.keys().next().value;
      if (oldest === undefined) break;
      suggestionMailBuckets.delete(oldest);
    }
  }
  const last = suggestionMailBuckets.get(connectionId);
  if (last !== undefined && last > cutoff) {
    return false;
  }
  suggestionMailBuckets.delete(connectionId);
  suggestionMailBuckets.set(connectionId, now);
  return true;
}

export async function createSuggestionForConnection(
  conn: ConnectionRuntimeRecord,
  pageId: string,
  input: {
    document: Record<string, unknown> | string;
    summary?: string | null;
    /** What accepting does; default is a full replace of the page. */
    kind?: SuggestionKind;
    /** For kind 'create': the title of the child page to create. */
    newPageTitle?: string | null;
  },
  ctx?: AuditContext,
  /** Runs first in the transaction that writes the suggestion. */
  first?: (tx: Prisma.TransactionClient) => Promise<void>,
): Promise<SuggestionView> {
  const sanitized = sanitizeProposedDocument(input.document);
  const summary = input.summary ? input.summary.trim().slice(0, 200) : null;

  const { row: created, pageTitle } = await withIdentity(conn.createdBy, async (tx) => {
    await first?.(tx);
    const role = await getMemberRole(tx, conn.createdBy, conn.workspaceId);
    if (!role) throw new ForbiddenError();

    const page = await tx.page.findFirst({
      where: { id: pageId, workspaceId: conn.workspaceId, deletedAt: null },
      select: { id: true, workspaceId: true, title: true },
    });
    if (!page) throw new NotFoundError();

    if (conn.scope === 'pages') {
      const inScope = await isPageInConnectionScope(tx, conn.workspaceId, conn.pageIds, page.id);
      if (!inScope) throw new ConnectionScopeError();
    }

    const row = await insertSuggestion(tx, {
      workspaceId: conn.workspaceId,
      pageId: page.id,
      connectionId: conn.id,
      proposedContent: sanitized,
      summary,
      kind: input.kind ?? 'replace',
      newPageTitle: input.newPageTitle ? input.newPageTitle.trim().slice(0, 500) : null,
    });

    await auditConnectionAction(
      {
        ownerUserId: conn.createdBy,
        connectionId: conn.id,
        workspaceId: conn.workspaceId,
        action: AUDIT_ACTIONS.SUGGESTION_CREATE,
        targetType: 'page',
        targetId: page.id,
        ip: ctx?.ip,
        requestId: ctx?.requestId,
        meta: { suggestionId: row.id },
      },
      tx,
    );

    return { row, pageTitle: page.title };
  });

  await touchConnection(conn.id);

  if (isMailConfigured() && consumeSuggestionMailLimit(conn.id)) {
    await notifySuggestionWaiting({
      workspaceId: conn.workspaceId,
      actorUserId: conn.createdBy,
      pageId,
      pageTitle,
      connectionName: conn.name,
    });
  }

  return toSuggestionView(created, conn.name);
}

export async function listPageSuggestions(
  userId: string,
  pageId: string,
  opts: { status?: SuggestionStatus } = {},
): Promise<{ items: SuggestionView[]; canReview: boolean }> {
  return withIdentity(userId, async (tx) => {
    const page = await tx.page.findFirst({
      where: { id: pageId, deletedAt: null },
      select: { id: true, workspaceId: true },
    });
    if (!page) throw new NotFoundError();

    const role = await getMemberRole(tx, userId, page.workspaceId);
    if (!role) throw new NotFoundError();

    const rows = await tx.$queryRaw<SuggestionRowDb[]>`
      SELECT ${SUGGESTION_COLUMNS}
        FROM page_suggestions
       WHERE page_id = ${page.id} ${opts.status ? Prisma.sql`AND status = ${opts.status}` : Prisma.empty}
       ORDER BY created_at DESC, id DESC
       LIMIT 100`;

    return {
      items: rows.map((r) => toSuggestionView(suggestionRow(r))),
      canReview: can(role, 'content.write'),
    };
  });
}

export async function acceptSuggestion(
  userId: string,
  suggestionId: string,
  ctx?: AuditContext,
) {
  return withIdentity(userId, async (tx) => {
    const suggestion = await getSuggestion(tx, suggestionId);

    // Workspace role AND page-level write (private / teamspace viewer rules): 404 if the page is not
    // visible to the accepter, 403 if it is visible but read-only.
    const pageAuth = await requirePageWriteAccess(tx, userId, suggestion.pageId);
    if (suggestion.status !== 'pending') {
      throw new SuggestionAlreadyReviewedError();
    }

    const claimed = await tx.$queryRawUnsafe<Array<{ id: string }>>(
      `UPDATE public.page_suggestions
          SET status = 'accepted',
              reviewed_by = $2,
              reviewed_at = (now() AT TIME ZONE 'UTC')
        WHERE id = $1
          AND status = 'pending'
        RETURNING id`,
      suggestion.id,
      userId,
    );
    if (claimed.length === 0) {
      throw new SuggestionAlreadyReviewedError();
    }

    const page = await tx.page.findFirst({
      where: { id: suggestion.pageId, deletedAt: null },
      select: { id: true, workspaceId: true, title: true, icon: true },
    });
    if (!page) throw new NotFoundError();

    // Accept applies the suggestion as the kind of change it is (audit WH-08). `create` adds a child page and
    // leaves the page it was sent to alone; `append` merges into the page as it is now, so edits made since the
    // suggestion arrived are kept; anything else (every older row) replaces the document as it always did.
    if (suggestion.kind === 'create') {
      const created = await createPageInTx(tx, userId, pageAuth.workspaceId, {
        parentId: page.id,
        title: suggestion.newPageTitle ?? '',
      });
      const createdDocStr = sanitizeDocContent('doc', JSON.stringify(suggestion.proposedContent)) as string;
      const createdBlock = await tx.block.create({
        data: {
          pageId: created.id,
          workspaceId: pageAuth.workspaceId,
          parentId: null,
          position: 'V',
          type: 'doc',
          content: createdDocStr,
          props: {},
          createdBy: userId,
          updatedBy: userId,
        },
      });
      await recordVersion(tx, {
        userId,
        authorKind: 'user',
        pageId: created.id,
        workspaceId: pageAuth.workspaceId,
        reason: 'edit',
        title: created.title,
        icon: created.icon ?? null,
        content: parseDocJson(createdDocStr),
      });
      const reviewed = await getSuggestion(tx, suggestion.id);
      await audit(
        {
          workspaceId: pageAuth.workspaceId,
          actorUserId: userId,
          actorKind: 'user',
          action: AUDIT_ACTIONS.SUGGESTION_ACCEPT,
          targetType: 'page',
          targetId: created.id,
          ip: ctx?.ip,
          requestId: ctx?.requestId,
          meta: { suggestionId: reviewed.id, connectionId: reviewed.connectionId, kind: 'create' },
        },
        tx,
        { strict: true },
      );
      return { suggestion: toSuggestionView(reviewed), block: createdBlock, createdPageId: created.id };
    }

    await acquirePageDocLock(tx, page.id);
    await ensurePagesLocked(tx, pageAuth.workspaceId, [page.id]);
    await replaceLiveDoc(page.id, tx);

    const existingDoc = await tx.block.findFirst({
      where: { pageId: page.id, type: 'doc', deletedAt: null },
      orderBy: { position: 'asc' },
      select: { id: true, content: true },
    });

    // Both return a string for a doc given a string (they throw on anything invalid). A page and what is added to it can
    // be too large together; a proposed page was checked when it was proposed.
    const sanitizedStr = (
      suggestion.kind === 'append' && suggestion.appendedContent !== null
        ? contentToStore(
            'doc',
            JSON.stringify(
              mergeAppendedDocument(
                parseStoredDoc(existingDoc?.content),
                sanitizeProposedDocument(suggestion.appendedContent),
              ),
            ),
          )
        : sanitizeDocContent('doc', JSON.stringify(suggestion.proposedContent))
    ) as string;

    const savedBlock = existingDoc
      ? await tx.block.update({
          where: { id: existingDoc.id },
          data: {
            content: sanitizedStr,
            updatedBy: userId,
            updatedAt: new Date(),
            version: { increment: 1 },
          },
        })
      : await tx.block.create({
          data: {
            pageId: page.id,
            workspaceId: pageAuth.workspaceId,
            parentId: null,
            position: 'V',
            type: 'doc',
            content: sanitizedStr,
            props: {},
            createdBy: userId,
            updatedBy: userId,
          },
        });

    await recordVersion(tx, {
      userId,
      authorKind: 'user',
      pageId: page.id,
      workspaceId: pageAuth.workspaceId,
      reason: 'edit',
      title: page.title,
      icon: page.icon,
      content: parseDocJson(sanitizedStr),
      replaces: parseDocJson(existingDoc?.content),
      byProgram: true, // the text is the program's, and may take the place of what the person typed just before
    });

    const updatedSuggestion = await getSuggestion(tx, suggestion.id);

    await audit(
      {
        workspaceId: pageAuth.workspaceId,
        actorUserId: userId,
        actorKind: 'user',
        action: AUDIT_ACTIONS.SUGGESTION_ACCEPT,
        targetType: 'page',
        targetId: page.id,
        ip: ctx?.ip,
        requestId: ctx?.requestId,
        meta: {
          suggestionId: updatedSuggestion.id,
          connectionId: updatedSuggestion.connectionId,
        },
      },
      tx,
      { strict: true },
    );

    return {
      suggestion: toSuggestionView(updatedSuggestion),
      block: savedBlock,
    };
  });
}

export async function rejectSuggestion(
  userId: string,
  suggestionId: string,
  ctx?: AuditContext,
): Promise<{ suggestion: SuggestionView }> {
  return withIdentity(userId, async (tx) => {
    const suggestion = await getSuggestion(tx, suggestionId);

    const pageAuth = await requirePageWriteAccess(tx, userId, suggestion.pageId);
    if (suggestion.status !== 'pending') {
      throw new SuggestionAlreadyReviewedError();
    }

    const claimed = await tx.$queryRawUnsafe<Array<{ id: string }>>(
      `UPDATE public.page_suggestions
          SET status = 'rejected',
              reviewed_by = $2,
              reviewed_at = (now() AT TIME ZONE 'UTC')
        WHERE id = $1
          AND status = 'pending'
        RETURNING id`,
      suggestion.id,
      userId,
    );
    if (claimed.length === 0) {
      throw new SuggestionAlreadyReviewedError();
    }

    const updated = await getSuggestion(tx, suggestion.id);

    await audit(
      {
        workspaceId: pageAuth.workspaceId,
        actorUserId: userId,
        actorKind: 'user',
        action: AUDIT_ACTIONS.SUGGESTION_REJECT,
        targetType: 'page',
        targetId: suggestion.pageId,
        ip: ctx?.ip,
        requestId: ctx?.requestId,
        meta: {
          suggestionId: updated.id,
          connectionId: updated.connectionId,
        },
      },
      tx,
      { strict: true },
    );

    return { suggestion: toSuggestionView(updated) };
  });
}

interface HookConnectionRow {
  id: string;
  workspace_id: string;
  name: string;
  kind: string;
  level: string;
  scope: string;
  page_ids: string[];
  reads_untrusted_content: boolean;
  created_by: string;
  signing_secret_encrypted: string;
  enabled: boolean;
  revoked_at: Date | null;
}

const SIGNATURE_RE = /^sha256=[0-9a-f]{64}$/;
const DELIVERY_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

function mergeAppendedDocument(
  existingDoc: unknown,
  incomingDoc: Record<string, unknown>,
): Record<string, unknown> {
  const existingNodes =
    existingDoc &&
    typeof existingDoc === 'object' &&
    !Array.isArray(existingDoc) &&
    Array.isArray((existingDoc as { content?: unknown }).content)
      ? ((existingDoc as { content: unknown[] }).content as unknown[])
      : [];

  const incomingNodes = Array.isArray(incomingDoc.content)
    ? (incomingDoc.content as unknown[])
    : incomingDoc.type === 'doc'
      ? []
      : [incomingDoc];

  return {
    type: 'doc',
    content: [...existingNodes, ...incomingNodes],
  };
}

export interface InboundHookPayload {
  action: 'create' | 'append';
  pageId?: string;
  parentId?: string | null;
  title?: string;
  document?: Record<string, unknown> | string;
  summary?: string;
}

export async function executeInboundHook(
  connectionId: string,
  headers: { signature?: string; timestamp?: string; deliveryId?: string },
  rawBody: string,
  payload: InboundHookPayload,
  ctx?: AuditContext,
) {
  if (!isWebhooksConfigured()) {
    throw new WebhooksDisabledError();
  }

  const sig = headers.signature?.trim() ?? '';
  const tsRaw = headers.timestamp?.trim() ?? '';
  const deliveryId = headers.deliveryId?.trim() ?? '';

  if (!SIGNATURE_RE.test(sig) || !/^\d{9,13}$/.test(tsRaw) || !DELIVERY_ID_RE.test(deliveryId)) {
    throw new HookAuthError('missing or malformed signature headers');
  }

  const tsSec = Number(tsRaw);
  const nowSec = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(tsSec) || Math.abs(nowSec - tsSec) > HOOK_TIMESTAMP_WINDOW_SEC) {
    throw new HookAuthError('timestamp outside allowed 5-minute window');
  }

  const rows = await appUserPrisma.$queryRawUnsafe<HookConnectionRow[]>(
    `SELECT id, workspace_id, name, kind, level, scope, page_ids, reads_untrusted_content,
            created_by, signing_secret_encrypted, enabled, revoked_at
       FROM public.get_connection_for_hook($1::text)`,
    connectionId,
  );
  const row = rows[0];
  if (!row || !row.enabled || row.revoked_at !== null) {
    throw new HookAuthError('invalid signature');
  }

  let secret: string;
  try {
    secret = decryptWebhookSecret(row.signing_secret_encrypted);
  } catch {
    throw new HookAuthError('invalid signature');
  }

  // v2 covers the delivery id (`${ts}.${deliveryId}.${body}`); v1 (`${ts}.${body}`) stays accepted for older senders.
  // Both are compared in constant time; SIGNATURE_RE above already fixed the provided length to the expected length.
  const providedBuf = Buffer.from(sig, 'utf8');
  const matches = (expected: string) => {
    const expectedBuf = Buffer.from(expected, 'utf8');
    return expectedBuf.length === providedBuf.length && crypto.timingSafeEqual(expectedBuf, providedBuf);
  };
  const v2 = matches(signWebhookPayloadV2(secret, tsRaw, deliveryId, rawBody));
  if (!v2 && !matches(signWebhookPayload(secret, tsRaw, rawBody))) {
    throw new HookAuthError('invalid signature');
  }

  // Record the delivery after signature verification so unauthenticated traffic cannot pollute it. A v2 signature
  // covers the delivery id, so the id alone identifies the event: a resend of the id is a replay, a changed id fails
  // the signature, and two events with the same body in the same second (different ids) are both accepted. A v1
  // signature does not cover the id, so on its own the id only stops honest retries: whoever captured one signed
  // request could resend it with a new id. The signature is covered, so it is recorded as well, and either one
  // repeating makes the request a replay (audit WH-10). The signature is recorded first, so a replayed v1 request is
  // refused before its (attacker-chosen) id is recorded; ids are namespaced by version, so a v1 request can never use
  // up an id a v2 sender will send (review 2026-12-18).
  // Recorded as the first step of the transaction that makes the change: a delivery that is refused, or breaks off, takes
  // its record back and can be sent again, as the sender is told to (503). A second copy that comes while the first is
  // under way waits at its record until that one has ended.
  const replayKeys = v2
    ? [`v2:${deliveryId}`]
    : [`sig:${crypto.createHash('sha256').update(sig).digest('hex')}`, `v1:${deliveryId}`];
  // Counted here and no earlier: whoever cannot sign must not be able to keep a real delivery out.
  return oneOfFewCopies(`${row.id} ${replayKeys[0]}`, () => writeDelivery(row, replayKeys, payload, ctx));
}

async function writeDelivery(row: HookConnectionRow, replayKeys: string[], payload: InboundHookPayload, ctx?: AuditContext) {
  // The creator's live role must still allow managing connections (demotion or removal kills the hook).
  if ((await isConnectionCreatorActive(row.created_by, row.workspace_id)) !== 'ok') {
    throw new ForbiddenError();
  }

  const recordDelivery = async (tx: Prisma.TransactionClient): Promise<void> => {
    for (const key of replayKeys) {
      const recorded = await tx.$queryRawUnsafe<{ fresh: boolean }[]>(
        `SELECT public.record_connection_hook_delivery($1::text, $2::text) AS fresh`,
        row.id,
        key,
      );
      if (recorded[0]?.fresh !== true) {
        throw new HookReplayError();
      }
    }
  };

  const effLevel = effectiveConnectionLevel(
    row.level as ConnectionLevel,
    row.reads_untrusted_content,
  );
  if (!levelAtLeast(effLevel, 'suggest')) {
    throw new ForbiddenError();
  }

  const conn: ConnectionRuntimeRecord = {
    id: row.id,
    workspaceId: row.workspace_id,
    name: row.name,
    kind: row.kind as ConnectionKind,
    level: row.level as ConnectionLevel,
    effectiveLevel: effLevel,
    scope: row.scope as ConnectionScope,
    pageIds: row.page_ids,
    readsUntrustedContent: row.reads_untrusted_content,
    createdBy: row.created_by,
    enabled: row.enabled,
    revokedAt: row.revoked_at,
  };

  if (payload.action === 'append') {
    if (!payload.pageId || !payload.document) {
      throw new InvalidConnectionInputError('append action requires pageId and document');
    }
    const incomingSanitized = sanitizeProposedDocument(payload.document);

    const result = await withIdentity(conn.createdBy, async (tx) => {
      await recordDelivery(tx);
      const role = await getMemberRole(tx, conn.createdBy, conn.workspaceId);
      if (!role) throw new ForbiddenError();

      const page = await tx.page.findFirst({
        where: { id: payload.pageId, workspaceId: conn.workspaceId, deletedAt: null },
        select: { id: true, workspaceId: true, title: true, icon: true },
      });
      if (!page) throw new NotFoundError();

      if (conn.scope === 'pages') {
        const inScope = await isPageInConnectionScope(tx, conn.workspaceId, conn.pageIds, page.id);
        if (!inScope) throw new ConnectionScopeError();
      }

      // The document lock comes BEFORE the read: two appends that both read D and then wrote D+A and D+B would lose one.
      await acquirePageDocLock(tx, page.id);
      const existingDoc = await tx.block.findFirst({
        where: { pageId: page.id, type: 'doc', deletedAt: null },
        orderBy: { position: 'asc' },
        select: { id: true, content: true },
      });
      const merged = mergeAppendedDocument(parseStoredDoc(existingDoc?.content), incomingSanitized);
      const mergedSanitized = sanitizeProposedDocument(merged);
      const mergedStr = JSON.stringify(mergedSanitized);

      if (effLevel === 'suggest') {
        const suggestion = await insertSuggestion(tx, {
          workspaceId: conn.workspaceId,
          pageId: page.id,
          connectionId: conn.id,
          proposedContent: mergedSanitized,
          appendedContent: incomingSanitized,
          summary: payload.summary ? payload.summary.trim().slice(0, 200) : null,
          kind: 'append',
        });
        await auditConnectionAction(
          {
            ownerUserId: conn.createdBy,
            connectionId: conn.id,
            workspaceId: conn.workspaceId,
            action: AUDIT_ACTIONS.SUGGESTION_CREATE,
            targetType: 'page',
            targetId: page.id,
            ip: ctx?.ip,
            requestId: ctx?.requestId,
            meta: { via: 'hook', action: 'append', suggestionId: suggestion.id },
          },
          tx,
        );
        return { status: 202 as const, body: { mode: 'suggestion', suggestion: toSuggestionView(suggestion, conn.name) } };
      }

      // effLevel === 'edit': enforce creator's current write role and page write RLS.
      await requirePageAction(tx, conn.createdBy, page.id, 'content.write');
      // The document lock is already held (taken before the read above); the page lock follows it, as on every path.
      await ensurePagesLocked(tx, conn.workspaceId, [page.id]);
      await replaceLiveDoc(page.id, tx);

      const savedBlock = existingDoc
        ? await tx.block.update({
            where: { id: existingDoc.id },
            data: {
              content: mergedStr,
              updatedBy: conn.createdBy,
              updatedAt: new Date(),
              version: { increment: 1 },
            },
          })
        : await tx.block.create({
            data: {
              pageId: page.id,
              workspaceId: conn.workspaceId,
              parentId: null,
              position: 'V',
              type: 'doc',
              content: mergedStr,
              props: {},
              createdBy: conn.createdBy,
              updatedBy: conn.createdBy,
            },
          });

      await recordVersion(tx, {
        userId: conn.createdBy,
        authorKind: 'connection',
        pageId: page.id,
        workspaceId: conn.workspaceId,
        reason: 'connection_write',
        title: page.title,
        icon: page.icon,
        content: mergedSanitized,
      });

      await auditConnectionAction(
        {
          ownerUserId: conn.createdBy,
          connectionId: conn.id,
          workspaceId: conn.workspaceId,
          action: AUDIT_ACTIONS.CONNECTION_HOOK,
          targetType: 'page',
          targetId: page.id,
          ip: ctx?.ip,
          requestId: ctx?.requestId,
          meta: { via: 'hook', action: 'append', blockId: savedBlock.id },
        },
        tx,
      );

      return { status: 200 as const, body: { mode: 'applied', pageId: page.id, block: savedBlock } };
    });

    await touchConnection(conn.id);
    return result;
  }

  // payload.action === 'create'
  const sanitizedDoc = payload.document ? sanitizeProposedDocument(payload.document) : null;

  if (effLevel === 'suggest') {
    if (!payload.parentId || !sanitizedDoc) {
      throw new ForbiddenError();
    }
    const suggestion = await createSuggestionForConnection(
      conn,
      payload.parentId,
      { document: sanitizedDoc, summary: payload.summary ?? payload.title ?? null, kind: 'create', newPageTitle: payload.title ?? null },
      ctx,
      recordDelivery,
    );
    return { status: 202 as const, body: { mode: 'suggestion', suggestion } };
  }

  // effLevel === 'edit': create page + optional doc block inside connection's scope.
  const result = await withIdentity(conn.createdBy, async (tx) => {
    await recordDelivery(tx);
    const wsRole = await requireRole(tx, conn.createdBy, conn.workspaceId, 'content.write');

    if (conn.scope === 'pages' && !payload.parentId) {
      throw new ConnectionScopeError('parentId is required for page-scoped connections');
    }

    let visibility = 'workspace';
    let teamspaceId: string | null = null;
    if (payload.parentId) {
      const parent = await tx.page.findFirst({
        where: { id: payload.parentId, workspaceId: conn.workspaceId, deletedAt: null },
        select: { id: true, visibility: true, teamspaceId: true, databaseId: true },
      });
      if (!parent) throw new NotFoundError();
      // Same rules as createPage / prepareTreeMove: the creator must be able to write the parent
      // page (private / teamspace aware), and row pages cannot host child pages.
      if (!(await canWritePageById(tx, parent.id))) throw new ForbiddenError();
      if (parent.databaseId !== null) throw new InvalidConnectionInputError('cannot create a page under a database row');
      if (conn.scope === 'pages') {
        const inScope = await isPageInConnectionScope(tx, conn.workspaceId, conn.pageIds, parent.id);
        if (!inScope) throw new ConnectionScopeError();
      }
      visibility = parent.visibility;
      teamspaceId = parent.teamspaceId;
      if (visibility === 'teamspace' && teamspaceId) {
        await assertTeamspaceWriteAccess(tx, conn.createdBy, conn.workspaceId, wsRole, teamspaceId);
      }
    }

    const last = await tx.page.findFirst({
      where: {
        workspaceId: conn.workspaceId,
        parentId: payload.parentId ?? null,
        databaseId: null,
        isArchived: false,
        deletedAt: null,
      },
      orderBy: { position: 'desc' },
      select: { position: true },
    });
    const position = positionAfter(last?.position);

    const createdPage = await tx.page.create({
      data: {
        workspaceId: conn.workspaceId,
        parentId: payload.parentId ?? null,
        teamspaceId,
        visibility,
        title: (payload.title ?? '').trim().slice(0, 500),
        position,
        createdBy: conn.createdBy,
        updatedBy: conn.createdBy,
      },
    });

    let createdBlock = null;
    if (sanitizedDoc) {
      createdBlock = await tx.block.create({
        data: {
          pageId: createdPage.id,
          workspaceId: conn.workspaceId,
          parentId: null,
          position: 'V',
          type: 'doc',
          content: JSON.stringify(sanitizedDoc),
          props: {},
          createdBy: conn.createdBy,
          updatedBy: conn.createdBy,
        },
      });
      await recordVersion(tx, {
        userId: conn.createdBy,
        authorKind: 'connection',
        pageId: createdPage.id,
        workspaceId: conn.workspaceId,
        reason: 'connection_write',
        title: createdPage.title,
        icon: createdPage.icon,
        content: sanitizedDoc,
      });
    }

    await auditConnectionAction(
      {
        ownerUserId: conn.createdBy,
        connectionId: conn.id,
        workspaceId: conn.workspaceId,
        action: AUDIT_ACTIONS.CONNECTION_HOOK,
        targetType: 'page',
        targetId: createdPage.id,
        ip: ctx?.ip,
        requestId: ctx?.requestId,
        meta: { via: 'hook', action: 'create' },
      },
      tx,
    );

    return {
      status: 201 as const,
      body: { mode: 'created', page: createdPage, block: createdBlock },
    };
  });

  await touchConnection(conn.id);
  return result;
}
