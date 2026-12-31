import { CredentialsChangedError } from '../auth/credential-lock.ts';
import { isInstanceAdmin } from '../auth/instance-admin.ts';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.ts';
import { ForbiddenError, NotFoundError } from '../permissions.ts';
import { audit } from '../audit.ts';
import {
  API_TOKEN_SCOPES,
  createApiToken,
  DEFAULT_EXPIRY_DAYS,
  listApiTokens,
  MAX_EXPIRY_DAYS,
  revokeApiToken,
  TokenLimitError,
} from '../tokens/service.ts';
import { getClientIp } from '../client-ip.ts';

const createTokenSchema = z.object({
  name: z
    .string()
    .transform((s) => s.trim())
    .pipe(z.string().min(1, 'name is required').max(100, 'name must be at most 100 characters')),
  scopes: z
    .array(z.enum(API_TOKEN_SCOPES))
    .min(1, 'at least one scope is required')
    .max(API_TOKEN_SCOPES.length),
  expiresInDays: z
    .number()
    .int()
    .min(1)
    .max(MAX_EXPIRY_DAYS)
    .optional()
    .default(DEFAULT_EXPIRY_DAYS),
  // Only the instance admin may create a token with no end date (owner decision 2026-11-21).
  neverExpires: z.boolean().optional(),
});

function badInput(reply: FastifyReply, issues: z.ZodIssue[]) {
  return reply.status(400).send({ error: 'invalid input', issues });
}

// Defense-in-depth: management routes are strictly JWT-only (API tokens can never mint,
// list, or revoke API tokens).
async function requireJwtOnly(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (req.tokenId) {
    reply.status(403).send({ error: 'api tokens cannot manage api tokens' });
  }
}

export async function tokenRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    '/workspaces/:id/tokens',
    { preHandler: [requireAuth, requireJwtOnly] },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const parsed = createTokenSchema.safeParse(req.body);
      if (!parsed.success) return badInput(reply, parsed.error.issues);
      if (parsed.data.neverExpires && !isInstanceAdmin(req.userEmail)) {
        return reply.status(403).send({ error: 'only the instance admin can create a token without an expiry' });
      }

      try {
        const created = await createApiToken(req.userId!, id, parsed.data, { credentialVersion: req.credentialVersion! });
        await audit({
          workspaceId: id,
          actorUserId: req.userId!,
          actorKind: 'user',
          action: 'token.create',
          targetType: 'api_token',
          targetId: created.id,
          ip: getClientIp(req),
          requestId: req.requestId,
          meta: { name: created.name, scopes: created.scopes, ...(created.expiresAt === null ? { neverExpires: true } : {}) },
        });
        return reply.status(201).send(created);
      } catch (e) {
        if (e instanceof NotFoundError) return reply.status(404).send({ error: 'workspace not found' });
        if (e instanceof ForbiddenError) return reply.status(403).send({ error: 'forbidden' });
        if (e instanceof TokenLimitError) return reply.status(400).send({ error: e.message });
        if (e instanceof CredentialsChangedError) return reply.status(401).send({ error: 'unauthorized' });
        throw e;
      }
    },
  );

  app.get(
    '/workspaces/:id/tokens',
    { preHandler: [requireAuth, requireJwtOnly] },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      try {
        return await listApiTokens(req.userId!, id);
      } catch (e) {
        if (e instanceof NotFoundError) return reply.status(404).send({ error: 'workspace not found' });
        if (e instanceof ForbiddenError) return reply.status(403).send({ error: 'forbidden' });
        throw e;
      }
    },
  );

  app.delete(
    '/tokens/:id',
    { preHandler: [requireAuth, requireJwtOnly] },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      try {
        const revoked = await revokeApiToken(req.userId!, id);
        if (!revoked.wasAlreadyRevoked) {
          await audit({
            workspaceId: revoked.workspaceId,
            actorUserId: req.userId!,
            actorKind: 'user',
            action: 'token.revoke',
            targetType: 'api_token',
            targetId: revoked.id,
            ip: getClientIp(req),
            requestId: req.requestId,
            meta: { name: revoked.name, scopes: revoked.scopes },
          });
        }
        return { ok: true, id: revoked.id, revokedAt: revoked.revokedAt };
      } catch (e) {
        if (e instanceof NotFoundError) return reply.status(404).send({ error: 'token not found' });
        if (e instanceof ForbiddenError) return reply.status(403).send({ error: 'forbidden' });
        throw e;
      }
    },
  );
}
