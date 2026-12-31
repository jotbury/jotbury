import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { getClientIp } from '../client-ip.ts';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.ts';
import { ForbiddenError, NotFoundError } from '../permissions.ts';
import { WebhooksDisabledError } from '../webhooks/crypto.ts';
import { WEBHOOK_EVENTS } from '../webhooks/events.ts';
import { MAX_URL_LENGTH, SsrfError } from '../webhooks/ssrf.ts';
import {
  createWebhook,
  deleteWebhook,
  enqueueTestPing,
  listWebhookDeliveries,
  listWebhooks,
  MAX_WEBHOOK_DATABASE_IDS,
  rotateWebhookSecret,
  updateWebhook,
  WebhookDatabaseFilterError,
  WebhookHiddenDatabasesError,
  WebhookHiddenTeamspacesError,
  WebhookLimitError,
  WebhookPingLimitError,
} from '../webhooks/service.ts';

const databaseIdsSchema = z
  .array(z.string().trim().min(1).max(128))
  .max(MAX_WEBHOOK_DATABASE_IDS, `at most ${MAX_WEBHOOK_DATABASE_IDS} databaseIds`)
  .refine((ids) => new Set(ids).size === ids.length, 'databaseIds must be unique');

const createWebhookSchema = z.object({
  url: z.string().trim().min(1, 'url is required').max(MAX_URL_LENGTH, `url must be at most ${MAX_URL_LENGTH} characters`),
  events: z
    .array(z.enum(WEBHOOK_EVENTS))
    .min(1, 'at least one event is required')
    .max(WEBHOOK_EVENTS.length),
  databaseIds: databaseIdsSchema.optional(),
  enabled: z.boolean().optional().default(true),
});

const updateWebhookSchema = z
  .object({
    url: z.string().trim().min(1).max(MAX_URL_LENGTH).optional(),
    events: z.array(z.enum(WEBHOOK_EVENTS)).min(1).max(WEBHOOK_EVENTS.length).optional(),
    databaseIds: databaseIdsSchema.optional(),
    enabled: z.boolean().optional(),
  })
  .refine(
    (d) => d.url !== undefined || d.events !== undefined || d.databaseIds !== undefined || d.enabled !== undefined,
    'at least one field (url, events, databaseIds, or enabled) is required',
  );

const cursorSchema = z
  .string()
  .min(1)
  .max(160)
  .refine((v) => {
    const sep = v.indexOf('|');
    const ts = sep === -1 ? v : v.slice(0, sep);
    const id = sep === -1 ? null : v.slice(sep + 1);
    if (Number.isNaN(Date.parse(ts))) return false;
    if (id !== null && id.length === 0) return false;
    return true;
  }, 'invalid cursor');

const deliveriesQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: cursorSchema.optional(),
});

function badInput(reply: FastifyReply, issues: z.ZodIssue[]) {
  return reply.status(400).send({ error: 'invalid input', issues });
}

function callerCtx(req: FastifyRequest) {
  return {
    ip: getClientIp(req),
    requestId: req.requestId,
    tokenWorkspaceId: req.tokenWorkspaceId,
  };
}

function handleWebhookError(reply: FastifyReply, err: unknown, notFoundMsg: string) {
  if (err instanceof NotFoundError) return reply.status(404).send({ error: notFoundMsg });
  if (err instanceof ForbiddenError) return reply.status(403).send({ error: 'forbidden' });
  if (err instanceof WebhooksDisabledError) return reply.status(503).send({ error: err.message });
  if (err instanceof SsrfError) return reply.status(400).send({ error: err.message });
  if (err instanceof WebhookPingLimitError) return reply.status(429).send({ error: err.message });
  if (err instanceof WebhookLimitError) return reply.status(400).send({ error: err.message });
  if (err instanceof WebhookDatabaseFilterError || err instanceof WebhookHiddenDatabasesError) {
    return reply.status(400).send({ error: 'invalid input', issues: [{ path: ['databaseIds'], message: err.message }] });
  }
  if (err instanceof WebhookHiddenTeamspacesError) {
    return reply.status(400).send({ error: 'invalid input', issues: [{ path: [], message: err.message }] });
  }
  throw err;
}

export async function webhookRoutes(app: FastifyInstance): Promise<void> {
  app.post('/workspaces/:id/webhooks', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = createWebhookSchema.safeParse(req.body);
    if (!parsed.success) return badInput(reply, parsed.error.issues);

    try {
      const created = await createWebhook(req.userId!, id, parsed.data, callerCtx(req));
      return reply.status(201).send(created);
    } catch (err) {
      return handleWebhookError(reply, err, 'workspace not found');
    }
  });

  app.get('/workspaces/:id/webhooks', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return await listWebhooks(req.userId!, id, callerCtx(req));
    } catch (err) {
      return handleWebhookError(reply, err, 'workspace not found');
    }
  });

  app.patch('/webhooks/:id', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = updateWebhookSchema.safeParse(req.body);
    if (!parsed.success) return badInput(reply, parsed.error.issues);

    try {
      return await updateWebhook(req.userId!, id, parsed.data, callerCtx(req));
    } catch (err) {
      return handleWebhookError(reply, err, 'webhook not found');
    }
  });

  app.delete('/webhooks/:id', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return await deleteWebhook(req.userId!, id, callerCtx(req));
    } catch (err) {
      return handleWebhookError(reply, err, 'webhook not found');
    }
  });

  app.post('/webhooks/:id/test', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      const delivery = await enqueueTestPing(req.userId!, id, callerCtx(req));
      return reply.status(202).send(delivery);
    } catch (err) {
      return handleWebhookError(reply, err, 'webhook not found');
    }
  });

  app.get('/webhooks/:id/deliveries', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = deliveriesQuerySchema.safeParse(req.query);
    if (!parsed.success) return badInput(reply, parsed.error.issues);

    try {
      return await listWebhookDeliveries(req.userId!, id, parsed.data, callerCtx(req));
    } catch (err) {
      return handleWebhookError(reply, err, 'webhook not found');
    }
  });

  app.post('/webhooks/:id/rotate-secret', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return await rotateWebhookSecret(req.userId!, id, callerCtx(req));
    } catch (err) {
      return handleWebhookError(reply, err, 'webhook not found');
    }
  });
}
