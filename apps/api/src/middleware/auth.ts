import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Prisma } from '@prisma/client';
import { getClientIp } from '../client-ip.ts';
import { appAuthPrisma, appUserPrisma } from '../db.ts';
import { verifyAccessToken, type AccessTokenPayload } from '../auth/tokens.ts';
import { sessionIsLive } from '../auth/service.ts';
import {
  checkBadTokenRateLimit,
  recordBadTokenAttempt,
  verifyApiToken,
} from '../tokens/auth.ts';
import { TOKEN_PREFIX } from '../tokens/service.ts';
import type { Role } from '../permissions.ts';
import { guestsEnabled } from '../guests/config.ts';
import { runGuestGate } from '../guests/gate.ts';

declare module 'fastify' {
  interface FastifyRequest {
    userId?: string;
    userEmail?: string;
    // The credential_version of the access token (JWT callers only). Token creation and connection rotation re-check
    // it under the credential lock, so a request that authenticated just before a password reset cannot outlive it.
    credentialVersion?: number;
    // What the request limit has just found out about the sign-in of this very request (rate-limit.ts).
    askedAccount?: ReturnType<typeof liveAccount>;
    // The session (refresh-token family) the access token was issued for (JWT callers only, pen test 2026-11-30 L3).
    // Tokens issued before sessions existed have none; their sockets and ticket paths keep the old behaviour.
    sessionId?: string;
    tokenId?: string;
    tokenScopes?: string[];
    tokenWorkspaceId?: string;
    tokenRole?: Role;
  }
}

// The only routes a reset-pending token may reach. Everything else is a 403, which is what makes
// the forced reset non-bypassable: a flagged user cannot read workspace data, even by reloading
// (the stored token is re-scoped here, not trusted from the client) or calling the APIs directly.
const RESET_ALLOWED_PATHS = new Set(['/auth/change-password', '/auth/me']);

function normalizePath(url: string): string {
  let path = url.split('?')[0];
  if (path.startsWith('/api/')) path = path.slice('/api'.length);
  return path;
}

// Verify the Bearer access token (JWT or personal API token on /v1) and attach the caller's
// user id to the request. Workspace authorization is enforced downstream by RLS (withIdentity),
// and API token scope/workspace checks are enforced on /v1 routes.
export async function requireAuth(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (!(await identify(request, reply))) return;
  // Guests (behind JOTBURY_GUESTS): per-resource authorization. A caller who is a guest somewhere is held to the
  // guest route allow-list on every resource outside their own workspaces; everything else is a 404.
  if (!request.tokenId && guestsEnabled()) {
    await runGuestGate(request, reply);
  }
}

/** The first half of requireAuth, for a route that must know its caller before it reads a large body (document-body.ts). */
export async function requireKnownCaller(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  await identify(request, reply);
}

/** The account of a sign-in whose signature was checked, or null when that sign-in has ended. */
export async function liveAccount({ sub, cv, sid }: Pick<AccessTokenPayload, 'sub' | 'cv' | 'sid'>) {
  const user = await appAuthPrisma.user.findUnique({
    where: { id: sub },
    select: { id: true, email: true, disabledAt: true, credentialVersion: true },
  });
  // A password change or reset moves credentialVersion on, which ends every access token issued before it.
  if (!user || user.disabledAt !== null || user.credentialVersion !== cv) return null;
  // Pen test 2026-11-30 L3: the session (refresh-token family) this token was issued for was ended (a logout
  // revoked every live row of it): the token is dead even though it is inside its 15-minute TTL. Tokens without a
  // sid (issued before sessions existed) keep today's behaviour — they expire within 15 minutes.
  return !sid || (await sessionIsLive(sid)) ? user : null;
}

/** Attaches the caller to the request; false when there is none, and then the refusal is sent. */
async function identify(request: FastifyRequest, reply: FastifyReply): Promise<boolean> {
  const path = normalizePath(request.url);
  const isV1 = path === '/v1' || path.startsWith('/v1/');
  const header = request.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    if (isV1) {
      reply.status(401).send({
        error: { code: 'invalid_token', message: 'Invalid API token.', requestId: request.requestId },
      });
      return false;
    }
    reply.status(401).send({ error: 'unauthorized' });
    return false;
  }

  const raw = header.slice('Bearer '.length);
  if (raw.startsWith(TOKEN_PREFIX)) {
    if (!isV1) {
      reply.status(403).send({ error: 'api tokens are only valid on /v1 endpoints' });
      return false;
    }
    const clientIp = getClientIp(request);
    const badLimit = checkBadTokenRateLimit(clientIp);
    if (badLimit.limited) {
      reply.header('Retry-After', String(badLimit.retryAfterSec));
      reply.status(429).send({
        error: {
          code: 'rate_limited',
          message: 'Too many invalid token attempts.',
          requestId: request.requestId,
        },
      });
      return false;
    }
    const verified = await verifyApiToken(raw);
    if (!verified) {
      recordBadTokenAttempt(clientIp);
      reply.status(401).send({
        error: { code: 'invalid_token', message: 'Invalid API token.', requestId: request.requestId },
      });
      return false;
    }
    request.userId = verified.userId;
    request.tokenId = verified.id;
    request.tokenScopes = verified.scopes;
    request.tokenWorkspaceId = verified.workspaceId;
    request.tokenRole = verified.role;
    return true;
  }

  if (isV1) {
    const clientIp = getClientIp(request);
    const badLimit = checkBadTokenRateLimit(clientIp);
    if (badLimit.limited) {
      reply.header('Retry-After', String(badLimit.retryAfterSec));
      reply.status(429).send({
        error: {
          code: 'rate_limited',
          message: 'Too many invalid token attempts.',
          requestId: request.requestId,
        },
      });
      return false;
    }
    recordBadTokenAttempt(clientIp);
    reply.status(401).send({
      error: { code: 'invalid_token', message: 'Invalid API token.', requestId: request.requestId },
    });
    return false;
  }

  let payload: AccessTokenPayload;
  try {
    payload = verifyAccessToken(raw);
  } catch {
    reply.status(401).send({ error: 'unauthorized' });
    return false;
  }
  const user = await (request.askedAccount ?? liveAccount(payload));
  if (!user) {
    reply.status(401).send({ error: 'unauthorized' });
    return false;
  }
  request.userId = payload.sub;
  request.userEmail = user.email;
  request.credentialVersion = payload.cv;
  request.sessionId = payload.sid;
  if (payload.resetPending) {
    // The API is mounted at both / and /api (app.ts), and the web client calls /api/... — strip the
    // prefix so the allowlist matches both mount points.
    if (!RESET_ALLOWED_PATHS.has(path)) {
      reply.status(403).send({ error: 'PASSWORD_RESET_REQUIRED' });
      return false;
    }
  }
  return true;
}

// The RLS identity bridge — the heart of the security model. Runs workspace-scoped
// queries inside a transaction with the caller's identity set via SET LOCAL. That
// setting is transaction-scoped, so it cannot leak across requests; RLS then filters
// every row to the caller's workspaces. Every workspace-data route goes through here.
export async function withIdentity<T>(
  userId: string,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
  // Bulk writes (CSV import, duplicate) need more than Prisma's 5 s default.
  options?: { timeout: number },
): Promise<T> {
  return appUserPrisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SELECT set_config('app.user_id', $1, true)`, userId);
    return fn(tx);
  }, options);
}
