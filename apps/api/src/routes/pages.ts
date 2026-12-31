import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.ts';
import { byPerson, oneLimit } from '../rate-limit.ts';
import * as pages from '../pages/service.ts';
import { NotFoundError } from '../pages/service.ts';
import { listBacklinks } from '../pages/backlinks.ts';
import { withoutText } from '../pages/page-view.ts';
import { addMoveRights, listMoveTargets } from '../pages/move-rights.ts';
import { BadRequestError, UnprocessableEntityError } from '../pages/tools.ts';
import { ForbiddenError } from '../permissions.ts';
import { expectedTitlesSchema } from '../expected-title.ts';
import { getClientIp } from '../client-ip.ts';

const createPageSchema = z.object({
  workspaceId: z.string().min(1),
  title: z.string().max(500).optional(),
  parentId: z.string().nullable().optional(),
  icon: z.string().max(16).nullable().optional(),
  position: z.string().nullable().optional(),
});
const updatePageSchema = z.object({
  title: z.string().max(500).optional(),
  expectedTitles: expectedTitlesSchema,
  icon: z.string().max(16).nullable().optional(),
  position: z.string().min(1).max(64).optional(),
  parentId: z.string().min(1).nullable().optional(),
  beforeId: z.string().min(1).nullable().optional(),
  afterId: z.string().min(1).nullable().optional(),
  // Stream S3: per-page display settings, cover, lock.
  fullWidth: z.boolean().optional(),
  smallText: z.boolean().optional(),
  font: z.enum(['default', 'serif', 'mono']).optional(),
  cover: z.string().max(100).nullable().optional(),
  coverPosition: z.number().int().min(0).max(100).optional(),
  locked: z.boolean().optional(),
});

function badInput(reply: FastifyReply, issues: z.ZodIssue[]) {
  return reply.status(400).send({ error: 'invalid input', issues });
}
function notFound(reply: FastifyReply, what: string) {
  return reply.status(404).send({ error: `${what} not found` });
}

export async function pageRoutes(app: FastifyInstance): Promise<void> {
  app.post('/pages', { preHandler: [requireAuth] }, async (req, reply) => {
    const p = createPageSchema.safeParse(req.body);
    if (!p.success) return badInput(reply, p.error.issues);
    try {
      return withoutText(await pages.createPage(req.userId!, p.data.workspaceId, p.data));
    } catch (e) {
      if (e instanceof NotFoundError) return notFound(reply, 'workspace');
      if (e instanceof ForbiddenError) return reply.status(403).send({ error: 'forbidden' });
      throw e;
    }
  });

  app.get('/pages', { preHandler: [requireAuth] }, async (req, reply) => {
    const q = req.query as { workspaceId?: string; parentId?: string; search?: string; all?: string };
    if (!q.workspaceId) return badInput(reply, [{ code: 'custom', path: ['workspaceId'], message: 'workspaceId is required' }]);
    try {
      const rows = await pages.listPages(req.userId!, q.workspaceId, q.parentId, q.search, q.all === '1');
      return await addMoveRights(req.userId!, q.workspaceId, rows);
    } catch (e) {
      if (e instanceof NotFoundError) return notFound(reply, 'workspace');
      throw e;
    }
  });

  app.get('/pages/:id', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      const page = await pages.getPage(req.userId!, id);
      return (await addMoveRights(req.userId!, page.workspaceId, [page]))[0];
    } catch (e) {
      if (e instanceof NotFoundError) return notFound(reply, 'page');
      throw e;
    }
  });

  // Where "Move to" can put this page: the spaces PATCH /pages/:id/move-space accepts from the caller.
  app.get('/pages/:id/move-targets', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return await listMoveTargets(req.userId!, id);
    } catch (e) {
      if (e instanceof NotFoundError) return notFound(reply, 'page');
      throw e;
    }
  });

  app.get(
    '/pages/:pageId/backlinks',
    {
      preHandler: [requireAuth],
      ...oneLimit(app, 'GET /pages/:pageId/backlinks', [60, byPerson]),
    },
    async (req, reply) => {
      const { pageId } = req.params as { pageId: string };
      const backlinks = await listBacklinks(req.userId!, pageId);
      if (!backlinks) return notFound(reply, 'page');
      return { backlinks };
    },
  );

  app.patch('/pages/:id', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const p = updatePageSchema.safeParse(req.body);
    if (!p.success) return badInput(reply, p.error.issues);
    try {
      const page = await pages.updatePage(req.userId!, id, p.data, {
        ip: getClientIp(req),
        requestId: req.requestId ?? null,
      });
      return withoutText(page);
    } catch (e) {
      if (e instanceof NotFoundError) return notFound(reply, 'page');
      if (e instanceof ForbiddenError) return reply.status(403).send({ error: 'forbidden' });
      if (e instanceof UnprocessableEntityError) return reply.status(422).send({ error: e.message });
      if (e instanceof BadRequestError) return reply.status(400).send({ error: e.message });
      throw e;
    }
  });

  app.delete('/pages/:id', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      const result = await pages.deletePage(req.userId!, id, {
        ip: getClientIp(req),
        requestId: req.requestId ?? null,
      });
      return { ok: result.ok, deleted: result.deleted, deletedIds: result.deletedIds };
    } catch (e) {
      if (e instanceof NotFoundError) return notFound(reply, 'page');
      if (e instanceof ForbiddenError) return reply.status(403).send({ error: 'forbidden' });
      throw e;
    }
  });
}
