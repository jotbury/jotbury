import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { NOTION_IMPORT_MAX_CHOSEN } from '@jotbury/shared';
import { requireAuth, withIdentity } from '../middleware/auth.ts';
import { ForbiddenError, NotFoundError, requireRole } from '../permissions.ts';
import { byPerson, oneLimit } from '../rate-limit.ts';
import { notionImports, NotionImportRefused } from '../notion-import/jobs.ts';

const connectBodySchema = z.object({
  key: z
    .string()
    .transform((s) => s.trim())
    .refine((s) => s.length >= 20 && s.length <= 200 && !/[\s\x00-\x1f\x7f]/.test(s)),
});

const readBodySchema = z.object({
  job: z.string().min(1).max(100),
  ids: z.array(z.string().min(1).max(100)).min(1).max(NOTION_IMPORT_MAX_CHOSEN),
});

const startBodySchema = z.object({
  job: z.string().min(1).max(100),
});

const deleteQuerySchema = z.object({
  job: z.string().max(100),
});

async function requireJwtOnly(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (req.tokenId) {
    reply.status(403).send({ error: 'api tokens cannot access this endpoint' });
  }
}

function handleError(reply: FastifyReply, err: unknown) {
  if (err instanceof NotFoundError) return reply.status(404).send({ error: 'workspace not found' });
  if (err instanceof ForbiddenError) return reply.status(403).send({ error: 'forbidden' });
  if (err instanceof NotionImportRefused) return reply.status(err.httpStatus).send({ error: err.code });
  throw err;
}

export async function notionImportRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/workspaces/:id/notion-import',
    { preHandler: [requireAuth, requireJwtOnly] },
    async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      const { id } = req.params as { id: string };
      try {
        await withIdentity(req.userId!, (tx) => requireRole(tx, req.userId!, id, 'members.manage'));
        return reply.send(notionImports.status(req.userId!, id));
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.post(
    '/workspaces/:id/notion-import',
    {
      ...oneLimit(app, 'notion-import-connect', [10, byPerson]),
      preHandler: [requireAuth, requireJwtOnly],
    },
    async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      const { id } = req.params as { id: string };
      try {
        await withIdentity(req.userId!, (tx) => requireRole(tx, req.userId!, id, 'members.manage'));
        const parsed = connectBodySchema.safeParse(req.body);
        if (!parsed.success) return reply.status(400).send({ error: 'invalid key' });
        return reply.send(notionImports.connect(req.userId!, id, parsed.data.key));
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.post(
    '/workspaces/:id/notion-import/read',
    { preHandler: [requireAuth, requireJwtOnly] },
    async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      const { id } = req.params as { id: string };
      try {
        await withIdentity(req.userId!, (tx) => requireRole(tx, req.userId!, id, 'members.manage'));
        const parsed = readBodySchema.safeParse(req.body);
        if (!parsed.success) return reply.status(400).send({ error: 'invalid ids' });
        return reply.send(notionImports.read(req.userId!, id, parsed.data.job, parsed.data.ids));
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.post(
    '/workspaces/:id/notion-import/start',
    { preHandler: [requireAuth, requireJwtOnly] },
    async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      const { id } = req.params as { id: string };
      try {
        await withIdentity(req.userId!, (tx) => requireRole(tx, req.userId!, id, 'members.manage'));
        const parsed = startBodySchema.safeParse(req.body);
        if (!parsed.success) return reply.status(400).send({ error: 'invalid job' });
        return reply.send(notionImports.start(req.userId!, id, parsed.data.job));
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.delete(
    '/workspaces/:id/notion-import',
    { preHandler: [requireAuth, requireJwtOnly] },
    async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      const { id } = req.params as { id: string };
      const parsed = deleteQuerySchema.safeParse(req.query ?? {});
      if (!parsed.success) return reply.status(409).send({ error: 'wrong_step' });
      try {
        return reply.send(notionImports.stop(req.userId!, id, parsed.data.job));
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );
}
