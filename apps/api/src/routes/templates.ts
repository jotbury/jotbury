import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { getTemplate, idempotencyKeySchema, listTemplates, validateTemplate } from '@jotbury/shared';
import { requireAuth } from '../middleware/auth.ts';
import type { RequestMeta } from '../databases/service.ts';
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
  instantiateTemplate,
} from '../templates/instantiate.ts';
import { timeZoneOf } from '../today.ts';
import { getClientIp } from '../client-ip.ts';

function requestMeta(req: FastifyRequest): RequestMeta {
  return {
    ip: getClientIp(req),
    requestId: req.requestId ?? null,
    timeZone: timeZoneOf(req),
  };
}

function handleError(reply: FastifyReply, err: unknown, resource = 'template') {
  if (err instanceof NotFoundError) return reply.status(404).send({ error: `${resource} not found` });
  if (err instanceof ForbiddenError) return reply.status(403).send({ error: 'forbidden' });
  if (err instanceof BadRequestError) return reply.status(400).send({ error: err.message });
  throw err;
}

// Strict body schema: client-supplied template JSON is rejected in v1.
const instantiateBodySchema = z
  .object({
    includeSamples: z.boolean().default(false),
    parentId: z.string().uuid().nullable().optional(),
  })
  .strict();

export async function templateRoutes(app: FastifyInstance): Promise<void> {
  app.get('/templates', { preHandler: [requireAuth] }, async () => {
    return listTemplates();
  });

  app.get('/templates/:id', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const def = getTemplate(id);
    if (!def) return reply.status(404).send({ error: 'template not found' });

    const validated = validateTemplate(def);
    if (!validated.ok) return reply.status(500).send({ error: 'internal error' });
    const t = validated.template;

    return {
      id: t.id,
      name: t.name,
      description: t.description,
      icon: t.icon,
      category: t.category,
      version: t.version,
      databases: t.databases.map((db) => ({
        key: db.key,
        name: db.name,
        icon: db.icon ?? null,
        description: db.description ?? null,
        properties: db.properties.map((p) => ({ key: p.key, name: p.name, type: p.type })),
        views: db.views.map((v) => ({ key: v.key, name: v.name, type: v.type })),
      })),
      relations: t.relations.map((r) => ({
        from: { db: r.from.db, prop: r.from.prop, name: r.from.name },
        to: { db: r.to.db, prop: r.to.prop, name: r.backName },
      })),
      rollups: t.rollups.map((r) => ({
        db: r.db,
        key: r.key,
        name: r.name,
        fn: r.fn,
      })),
      sampleRowCount: t.sampleRows?.length ?? 0,
    };
  });

  app.post(
    '/workspaces/:id/templates/:templateId/instantiate',
    { preHandler: [requireAuth] },
    async (req, reply) => {
      const { id: workspaceId, templateId } = req.params as { id: string; templateId: string };

      const rawIdem = req.headers['idempotency-key'];
      if (rawIdem === undefined || Array.isArray(rawIdem)) {
        return reply.status(400).send({ error: 'Idempotency-Key header is required' });
      }
      const idemParsed = idempotencyKeySchema.safeParse(rawIdem);
      if (!idemParsed.success) {
        return reply.status(400).send({ error: 'invalid Idempotency-Key header (1..64 chars)' });
      }

      const parsed = instantiateBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return reply.status(400).send({ error: 'invalid input', issues: parsed.error.issues });
      }

      try {
        return await instantiateTemplate(
          req.userId!,
          workspaceId,
          templateId,
          parsed.data,
          idemParsed.data,
          requestMeta(req),
        );
      } catch (e) {
        return handleError(reply, e, 'template');
      }
    },
  );
}
