import type { FastifyInstance, FastifyReply } from 'fastify';
import { getClientIp } from '../client-ip.ts';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.ts';
import { ForbiddenError, NotFoundError } from '../permissions.ts';
import * as pageTools from '../pages/tools.ts';
import { QuotaExceededError, StorageFullError } from '../images/service.ts';
import {
  BadRequestError,
  PayloadTooLargeError,
  UnprocessableEntityError,
} from '../pages/tools.ts';

const reorderFavoriteSchema = z
  .object({
    position: z.string().min(1).max(64).optional(),
    beforeId: z.string().min(1).nullable().optional(),
    afterId: z.string().min(1).nullable().optional(),
  })
  .refine(
    (d) => d.position !== undefined || d.beforeId !== undefined || d.afterId !== undefined,
    { message: 'position, beforeId, or afterId is required' },
  );

function badInput(reply: FastifyReply, issues: z.ZodIssue[]) {
  return reply.status(400).send({ error: 'invalid input', issues });
}

function mapError(reply: FastifyReply, e: unknown, what: string) {
  if (e instanceof NotFoundError) return reply.status(404).send({ error: `${what} not found` });
  if (e instanceof ForbiddenError) return reply.status(403).send({ error: 'forbidden' });
  if (e instanceof QuotaExceededError || e instanceof StorageFullError) return reply.status(507).send({ error: e.message });
  if (e instanceof PayloadTooLargeError) return reply.status(413).send({ error: e.message });
  if (e instanceof UnprocessableEntityError) return reply.status(422).send({ error: e.message });
  if (e instanceof BadRequestError) return reply.status(400).send({ error: e.message });
  throw e;
}

export async function pageToolRoutes(app: FastifyInstance): Promise<void> {
  // 1. Favourites
  app.post('/pages/:id/favorite', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return await pageTools.addFavorite(req.userId!, id);
    } catch (e) {
      return mapError(reply, e, 'page');
    }
  });

  app.delete('/pages/:id/favorite', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return await pageTools.removeFavorite(req.userId!, id);
    } catch (e) {
      return mapError(reply, e, 'page');
    }
  });

  app.patch('/pages/:id/favorite', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = reorderFavoriteSchema.safeParse(req.body);
    if (!parsed.success) return badInput(reply, parsed.error.issues);
    try {
      return await pageTools.reorderFavorite(req.userId!, id, parsed.data);
    } catch (e) {
      return mapError(reply, e, 'favorite');
    }
  });

  app.get('/workspaces/:id/favorites', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return await pageTools.listFavorites(req.userId!, id);
    } catch (e) {
      return mapError(reply, e, 'workspace');
    }
  });

  // 2. Duplicate page
  app.post('/pages/:id/duplicate', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const rawKey = req.headers['idempotency-key'];
    const idempotencyKey =
      typeof rawKey === 'string' && rawKey.trim().length > 0 && rawKey.trim().length <= 128
        ? rawKey.trim()
        : undefined;
    try {
      return await pageTools.duplicatePage(req.userId!, id, {
        idempotencyKey,
        auditCtx: { ip: getClientIp(req), requestId: req.requestId ?? null },
      });
    } catch (e) {
      return mapError(reply, e, 'page');
    }
  });

  // 3. Breadcrumbs / ancestors
  app.get('/pages/:id/ancestors', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return await pageTools.getPageAncestors(req.userId!, id);
    } catch (e) {
      return mapError(reply, e, 'page');
    }
  });

  // 4. Server-side recently visited pages
  app.post('/pages/:id/visit', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return await pageTools.recordPageVisit(req.userId!, id);
    } catch (e) {
      return mapError(reply, e, 'page');
    }
  });

  app.get('/workspaces/:id/recent', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const q = req.query as { limit?: string };
    let limit = 20;
    if (q.limit !== undefined) {
      const n = Number(q.limit);
      if (!Number.isFinite(n) || n < 1 || n > 50) {
        return badInput(reply, [{ code: 'custom', path: ['limit'], message: 'limit must be 1..50' }]);
      }
      limit = Math.floor(n);
    }
    try {
      return await pageTools.listRecentPages(req.userId!, id, limit);
    } catch (e) {
      return mapError(reply, e, 'workspace');
    }
  });
}
