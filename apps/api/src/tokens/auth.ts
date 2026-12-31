import crypto from 'node:crypto';
import { appAuthPrisma, appUserPrisma } from '../db.ts';
import { can, getMemberRole, type Role } from '../permissions.ts';
import { hashApiToken, TOKEN_PREFIX, type ApiTokenScope } from './service.ts';

const SECRET_PART_RE = /^[A-Za-z0-9_-]{32,128}$/;

export interface VerifiedApiToken {
  id: string;
  userId: string;
  workspaceId: string;
  scopes: ApiTokenScope[];
  role: Role;
}

interface VerifyTokenRow {
  id: string;
  user_id: string;
  workspace_id: string;
  scopes: string[];
  expires_at: Date | null;
  revoked_at: Date | null;
  token_hash: string;
}

export function isApiTokenFormat(rawToken: string): boolean {
  if (!rawToken.startsWith(TOKEN_PREFIX)) return false;
  const secretPart = rawToken.slice(TOKEN_PREFIX.length);
  return SECRET_PART_RE.test(secretPart);
}

/**
 * Throttled last_used_at update (at most once per minute per token).
 * Returns true if the database row was updated, false if skipped due to throttle.
 */
export async function touchApiToken(tokenId: string): Promise<boolean> {
  const rows = await appUserPrisma.$queryRawUnsafe<{ touched: boolean }[]>(
    `SELECT public.touch_api_token($1) AS touched`,
    tokenId,
  );
  return rows[0]?.touched === true;
}

/**
 * Verify a raw `jotbury_pat_<secret>` API token.
 * Resolves the token via SECURITY DEFINER `verify_api_token`, checks constant-time hash match,
 * revocation, expiry, and current workspace membership (removed members / deleted users fail).
 */
export async function verifyApiToken(rawToken: string): Promise<VerifiedApiToken | null> {
  if (!isApiTokenFormat(rawToken)) {
    return null;
  }

  const computedHash = hashApiToken(rawToken);
  const rows = await appUserPrisma.$queryRawUnsafe<VerifyTokenRow[]>(
    `SELECT id, user_id, workspace_id, scopes, expires_at, revoked_at, token_hash
       FROM public.verify_api_token($1)`,
    computedHash,
  );
  const row = rows[0];
  if (!row) {
    return null;
  }

  const storedBuf = Buffer.from(row.token_hash, 'utf8');
  const computedBuf = Buffer.from(computedHash, 'utf8');
  if (storedBuf.length !== computedBuf.length || !crypto.timingSafeEqual(storedBuf, computedBuf)) {
    return null;
  }

  if (row.revoked_at !== null) {
    return null;
  }

  if (row.expires_at !== null && new Date(row.expires_at).getTime() <= Date.now()) {
    return null;
  }

  // Disabled or deleted users must lose API token access immediately.
  const ownerUser = await appAuthPrisma.user.findUnique({
    where: { id: row.user_id },
    select: { disabledAt: true },
  });
  if (!ownerUser || ownerUser.disabledAt !== null) {
    return null;
  }

  // Re-verify current workspace membership under RLS. If the user was removed from
  // the workspace or deleted, this returns null and the token is rejected as invalid.
  const role = await appUserPrisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SELECT set_config('app.user_id', $1, true)`, row.user_id);
    return getMemberRole(tx, row.user_id, row.workspace_id);
  });

  if (!role) {
    return null;
  }
  // Tokens belong to owners and admins only: a token whose holder is no longer an admin is dead at once.
  if (!can(role, 'members.manage')) {
    return null;
  }

  try {
    await touchApiToken(row.id);
  } catch {
    // Non-fatal: do not fail authenticated API calls if last_used_at touch errors.
  }

  return {
    id: row.id,
    userId: row.user_id,
    workspaceId: row.workspace_id,
    scopes: row.scopes as ApiTokenScope[],
    role,
  };
}

// Brute-force limiter for invalid API tokens per client IP (stricter than valid-token quota).
const BAD_TOKEN_WINDOW_MS = 60_000;
const BAD_TOKEN_MAX_DEFAULT = 20;
const MAX_TRACKED_IPS = 10_000;

interface IpWindow {
  count: number;
  resetAt: number;
}

const badTokenWindows = new Map<string, IpWindow>();

function pruneExpired(now: number): void {
  if (badTokenWindows.size <= MAX_TRACKED_IPS) return;
  for (const [k, v] of badTokenWindows) {
    if (v.resetAt <= now) badTokenWindows.delete(k);
  }
}

export function checkBadTokenRateLimit(
  ip: string,
  maxAttempts = BAD_TOKEN_MAX_DEFAULT,
): { limited: boolean; retryAfterSec: number } {
  const now = Date.now();
  const entry = badTokenWindows.get(ip);
  if (!entry || entry.resetAt <= now) {
    return { limited: false, retryAfterSec: 0 };
  }
  if (entry.count >= maxAttempts) {
    return {
      limited: true,
      retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
    };
  }
  return { limited: false, retryAfterSec: 0 };
}

export function recordBadTokenAttempt(ip: string): void {
  const now = Date.now();
  pruneExpired(now);
  const entry = badTokenWindows.get(ip);
  if (!entry || entry.resetAt <= now) {
    badTokenWindows.set(ip, { count: 1, resetAt: now + BAD_TOKEN_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

export function resetBadTokenLimiter(): void {
  badTokenWindows.clear();
}
