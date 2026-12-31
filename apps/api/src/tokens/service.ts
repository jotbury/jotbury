import { lockAndCheckCredentialVersion } from '../auth/credential-lock.ts';
import { raceHook } from '../auth/race-hook.ts';
import crypto from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { withIdentity } from '../middleware/auth.ts';
import { can, ForbiddenError, getMemberRole, NotFoundError, type Role } from '../permissions.ts';
import { audit } from '../audit.ts';
import { notifyApiTokenCreated, notifyApiTokenRevoked } from '../mail/notify.ts';

export const TOKEN_PREFIX = 'jotbury_pat_';

export const API_TOKEN_SCOPES = [
  'pages:read',
  'pages:write',
  'blocks:read',
  'blocks:write',
  'databases:read',
  'databases:write',
  'search:read',
  'workspace:read',
] as const;

export type ApiTokenScope = (typeof API_TOKEN_SCOPES)[number];

export const READ_SCOPES: ReadonlySet<ApiTokenScope> = new Set<ApiTokenScope>([
  'pages:read',
  'blocks:read',
  'databases:read',
  'search:read',
  'workspace:read',
]);

export const WRITE_SCOPES: ReadonlySet<ApiTokenScope> = new Set<ApiTokenScope>([
  'pages:write',
  'blocks:write',
  'databases:write',
]);

export const MAX_ACTIVE_TOKENS_PER_USER = 20;
export const DEFAULT_EXPIRY_DAYS = 90;
export const MAX_EXPIRY_DAYS = 365;

export class TokenLimitError extends Error {
  constructor() {
    super(`maximum active tokens reached (${MAX_ACTIVE_TOKENS_PER_USER})`);
  }
}

export function hashApiToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

export function isScopeAllowedForRole(role: Role | null, scope: ApiTokenScope): boolean {
  if (!role) return false;
  if (WRITE_SCOPES.has(scope)) {
    return can(role, 'content.write');
  }
  return true;
}

export interface ApiTokenView {
  id: string;
  workspaceId: string;
  createdBy: string;
  ownerName?: string;
  name: string;
  prefix: string;
  scopes: ApiTokenScope[];
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface CreatedApiToken extends ApiTokenView {
  token: string;
}

export interface CreateApiTokenInput {
  name: string;
  scopes: ApiTokenScope[];
  expiresInDays?: number;
  // Caller must already be authorised (instance admin only): the token never expires.
  neverExpires?: boolean;
}

function toView(row: {
  id: string;
  workspaceId: string;
  createdBy: string;
  name: string;
  prefix: string;
  scopes: string[];
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
}, ownerName?: string): ApiTokenView {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    createdBy: row.createdBy,
    ...(ownerName !== undefined ? { ownerName } : {}),
    name: row.name,
    prefix: row.prefix,
    scopes: row.scopes as ApiTokenScope[],
    expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
    lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function createApiToken(
  userId: string,
  workspaceId: string,
  input: CreateApiTokenInput,
  // credentialVersion: the value the caller's access token carries (request.credentialVersion). The insert is refused
  // unless it is still current, so a request that authenticated just before a password reset cannot add a token after
  // the reset has revoked the account's tokens.
  opts: { notify?: boolean; credentialVersion: number },
): Promise<CreatedApiToken> {
  const uniqueScopes = [...new Set(input.scopes)];
  const expiresInDays = input.expiresInDays ?? DEFAULT_EXPIRY_DAYS;

  await raceHook('apiToken:create');
  const createdToken = await withIdentity(userId, async (tx) => {
    const role = await getMemberRole(tx, userId, workspaceId);
    if (!role) throw new NotFoundError();
    // API tokens are an owner/admin feature (owner decision 2026-11-20): members never hold tokens.
    if (!can(role, 'members.manage')) throw new ForbiddenError();

    for (const scope of uniqueScopes) {
      if (!isScopeAllowedForRole(role, scope)) {
        throw new ForbiddenError();
      }
    }
    await lockAndCheckCredentialVersion(tx, userId, opts.credentialVersion);

    const now = new Date();
    const activeCount = await tx.apiToken.count({
      where: {
        workspaceId,
        createdBy: userId,
        revokedAt: null,
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
    });
    if (activeCount >= MAX_ACTIVE_TOKENS_PER_USER) {
      throw new TokenLimitError();
    }

    const secretBytes = crypto.randomBytes(32).toString('base64url');
    const fullSecret = `${TOKEN_PREFIX}${secretBytes}`;
    const prefix = secretBytes.slice(0, 8);
    const tokenHash = hashApiToken(fullSecret);
    const expiresAt = input.neverExpires ? null : new Date(now.getTime() + expiresInDays * 24 * 60 * 60 * 1000);

    const created = await tx.apiToken.create({
      data: {
        workspaceId,
        createdBy: userId,
        name: input.name,
        prefix,
        tokenHash,
        scopes: uniqueScopes,
        expiresAt,
      },
      select: {
        id: true,
        workspaceId: true,
        createdBy: true,
        name: true,
        prefix: true,
        scopes: true,
        expiresAt: true,
        lastUsedAt: true,
        revokedAt: true,
        createdAt: true,
      },
    });

    return {
      ...toView(created),
      token: fullSecret,
    };
  });

  if (opts.notify !== false) {
    await notifyApiTokenCreated({
      workspaceId,
      createdByUserId: userId,
      tokenName: createdToken.name,
    });
  }

  return createdToken;
}

export async function listApiTokens(
  userId: string,
  workspaceId: string,
): Promise<{ items: ApiTokenView[]; isAdmin: boolean; role: Role }> {
  return withIdentity(userId, async (tx) => {
    const role = await getMemberRole(tx, userId, workspaceId);
    if (!role) throw new NotFoundError();
    const isAdmin = can(role, 'members.manage');
    if (!isAdmin) throw new ForbiddenError();

    const rows = await tx.apiToken.findMany({
      where: {
        workspaceId,
        ...(isAdmin ? {} : { createdBy: userId }),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        workspaceId: true,
        createdBy: true,
        name: true,
        prefix: true,
        scopes: true,
        expiresAt: true,
        lastUsedAt: true,
        revokedAt: true,
        createdAt: true,
      },
    });

    let ownerNames = new Map<string, string>();
    if (isAdmin && rows.length > 0) {
      const ownerIds = [...new Set(rows.map((r) => r.createdBy))];
      const users = await tx.user.findMany({
        where: { id: { in: ownerIds } },
        select: { id: true, name: true },
      });
      ownerNames = new Map(users.map((u) => [u.id, u.name]));
    }

    return {
      items: rows.map((row) => toView(row, isAdmin ? ownerNames.get(row.createdBy) ?? 'Unknown' : undefined)),
      isAdmin,
      role,
    };
  });
}

export interface RevokedApiToken {
  id: string;
  workspaceId: string;
  name: string;
  scopes: ApiTokenScope[];
  revokedAt: string;
  wasAlreadyRevoked: boolean;
}

export async function revokeApiToken(
  userId: string,
  tokenId: string,
  opts?: { notify?: boolean },
): Promise<RevokedApiToken> {
  const result = await withIdentity(userId, async (tx) => {
    const existing = await tx.apiToken.findFirst({
      where: { id: tokenId },
      select: {
        id: true,
        workspaceId: true,
        createdBy: true,
        name: true,
        scopes: true,
        revokedAt: true,
      },
    });
    if (!existing) throw new NotFoundError();

    const role = await getMemberRole(tx, userId, existing.workspaceId);
    if (!role) throw new NotFoundError();
    if (existing.createdBy !== userId && !can(role, 'members.manage')) {
      throw new ForbiddenError();
    }

    if (existing.revokedAt) {
      return {
        id: existing.id,
        workspaceId: existing.workspaceId,
        name: existing.name,
        scopes: existing.scopes as ApiTokenScope[],
        revokedAt: existing.revokedAt.toISOString(),
        wasAlreadyRevoked: true,
      };
    }

    const updated = await tx.apiToken.update({
      where: { id: existing.id },
      data: { revokedAt: new Date() },
      select: {
        id: true,
        workspaceId: true,
        name: true,
        scopes: true,
        revokedAt: true,
      },
    });

    return {
      id: updated.id,
      workspaceId: updated.workspaceId,
      name: updated.name,
      scopes: updated.scopes as ApiTokenScope[],
      revokedAt: (updated.revokedAt ?? new Date()).toISOString(),
      wasAlreadyRevoked: false,
    };
  });

  if (!result.wasAlreadyRevoked && opts?.notify !== false) {
    await notifyApiTokenRevoked({
      workspaceId: result.workspaceId,
      revokedByUserId: userId,
      tokenName: result.name,
    });
  }

  return result;
}

export async function getTokenMe(userId: string, tokenId: string, workspaceId: string) {
  return withIdentity(userId, async (tx) => {
    const [tokenRow, workspace, role] = await Promise.all([
      tx.apiToken.findFirst({
        where: { id: tokenId, workspaceId },
        select: {
          id: true,
          name: true,
          prefix: true,
          scopes: true,
          expiresAt: true,
          createdAt: true,
        },
      }),
      tx.workspace.findFirst({
        where: { id: workspaceId },
        select: { id: true, name: true, slug: true },
      }),
      getMemberRole(tx, userId, workspaceId),
    ]);

    if (!tokenRow || !workspace || !role) {
      throw new NotFoundError();
    }

    return {
      token: {
        id: tokenRow.id,
        name: tokenRow.name,
        prefix: tokenRow.prefix,
        scopes: tokenRow.scopes as ApiTokenScope[],
        expiresAt: tokenRow.expiresAt ? tokenRow.expiresAt.toISOString() : null,
        createdAt: tokenRow.createdAt.toISOString(),
      },
      workspace,
      user: {
        id: userId,
        role,
      },
    };
  });
}

export interface TokenAuditEntry {
  ownerUserId: string;
  tokenId: string;
  workspaceId: string;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  ip?: string | null;
  requestId?: string | null;
  meta?: Record<string, unknown>;
}

/**
 * Append a strict token-attributed audit row (actor_kind = 'token', actor_user_id = tokenId)
 * inside the caller's existing mutation transaction so audit failure rolls back the mutation.
 */
export async function auditTokenWriteInTx(
  tx: Prisma.TransactionClient,
  entry: TokenAuditEntry,
): Promise<void> {
  await audit(
    {
      workspaceId: entry.workspaceId,
      actorUserId: entry.ownerUserId,
      actorKind: 'token',
      tokenId: entry.tokenId,
      action: entry.action,
      targetType: entry.targetType,
      targetId: entry.targetId,
      ip: entry.ip,
      requestId: entry.requestId,
      meta: entry.meta,
    },
    tx,
    { strict: true },
  );
}

/**
 * Append a strict token-attributed audit row with actor_kind = 'token' and actor_user_id = tokenId.
 * When `tx` is supplied, executes strictly inside that transaction (rolling back on failure).
 * When `tx` is omitted, opens an identity-scoped transaction and propagates errors (never swallows).
 */
export async function auditTokenWrite(
  entry: TokenAuditEntry,
  tx?: Prisma.TransactionClient,
): Promise<void> {
  if (tx) {
    await auditTokenWriteInTx(tx, entry);
    return;
  }
  await withIdentity(entry.ownerUserId, async (t) => {
    await auditTokenWriteInTx(t, entry);
  });
}
