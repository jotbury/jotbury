import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  DEFAULT_ROWS_LIMIT,
  MAX_ROWS_LIMIT,
  MAX_ROW_SEARCH_LENGTH,
  createViewSchema,
  removeSortSchema,
  reorderViewsSchema,
  rowIdListSchema,
  unsavedViewSchema,
  updateViewSchema,
  type UnsavedView,
} from '@jotbury/shared';
import { requireAuth } from '../middleware/auth.ts';
import type { RequestMeta } from '../databases/service.ts';
import * as views from '../databases/views.ts';
import { BadRequestError, ForbiddenError, NotFoundError } from '../databases/views.ts';
import { DatabaseLockedError } from '../databases/page-access.ts';
import { expectedTitlesSchema } from '../expected-title.ts';
import { timeZoneOf } from '../today.ts';
import { getClientIp } from '../client-ip.ts';

function badInput(reply: FastifyReply, issues: z.ZodIssue[]) {
  return reply.status(400).send({ error: 'invalid input', issues });
}

function handleError(reply: FastifyReply, err: unknown, resource = 'view') {
  if (err instanceof DatabaseLockedError) return reply.status(423).send({ error: err.message });
  if (err instanceof NotFoundError) return reply.status(404).send({ error: `${resource} not found` });
  if (err instanceof ForbiddenError) return reply.status(403).send({ error: 'forbidden' });
  if (err instanceof BadRequestError) return reply.status(400).send({ error: err.message });
  throw err;
}

function requestMeta(req: FastifyRequest): RequestMeta {
  return {
    ip: getClientIp(req),
    requestId: req.requestId ?? null,
    timeZone: timeZoneOf(req),
  };
}

const renameViewSchema = updateViewSchema
  .extend({ expectedTitles: expectedTitlesSchema })
  .refine((patch) => !(patch.config && patch.merge), { message: 'give config or merge, not both' });

const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional();

const viewRowsQuery = z.object({
  limit: z.preprocess(
    (v) => (v === undefined ? DEFAULT_ROWS_LIMIT : typeof v === 'string' && v.trim() === '' ? NaN : Number(v)),
    z.number().int().min(1).max(MAX_ROWS_LIMIT),
  ),
  cursor: z.string().min(1).max(2048).optional(),
  q: z.string().max(MAX_ROW_SEARCH_LENGTH).optional(),
  ids: rowIdListSchema.optional(),
  // A calendar or a timeline: the rows of the days `from` to `to`, or those without a date.
  from: isoDay,
  to: isoDay,
  undated: z.literal('1').optional(),
});
const onePeriod = (q: { from?: string; to?: string; undated?: string }) => (q.from === undefined) === (q.to === undefined) && !(q.from && q.undated);
const ONE_PERIOD = { message: 'give from and to together, or undated' };
const viewRowsQuerySchema = viewRowsQuery.refine(onePeriod, ONE_PERIOD);
/** The same in the body of a request, with the filter and the sorts that this person has not saved. */
const unsavedViewRowsSchema = viewRowsQuery.extend({ unsaved: unsavedViewSchema }).strict().refine(onePeriod, ONE_PERIOD);

export async function databaseViewRoutes(app: FastifyInstance): Promise<void> {
  app.get('/databases/:id/views', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return await views.listViews(req.userId!, id);
    } catch (e) {
      return handleError(reply, e, 'database');
    }
  });

  app.post('/databases/:id/views', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = createViewSchema.safeParse(req.body);
    if (!parsed.success) return badInput(reply, parsed.error.issues);
    try {
      return await views.createView(req.userId!, id, parsed.data, requestMeta(req));
    } catch (e) {
      return handleError(reply, e, 'database');
    }
  });

  app.post('/databases/:id/views/reorder', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = reorderViewsSchema.safeParse(req.body);
    if (!parsed.success) return badInput(reply, parsed.error.issues);
    try {
      return await views.reorderViews(req.userId!, id, parsed.data);
    } catch (e) {
      return handleError(reply, e, 'database');
    }
  });

  app.patch('/views/:id', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = renameViewSchema.safeParse(req.body ?? {});
    if (!parsed.success) return badInput(reply, parsed.error.issues);
    try {
      return await views.updateView(req.userId!, id, parsed.data, requestMeta(req));
    } catch (e) {
      return handleError(reply, e, 'view');
    }
  });

  app.post('/views/:id/remove-sort', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = removeSortSchema.safeParse(req.body);
    if (!parsed.success) return badInput(reply, parsed.error.issues);
    try {
      return await views.removeSort(req.userId!, id, parsed.data, requestMeta(req));
    } catch (e) {
      return handleError(reply, e, 'view');
    }
  });

  app.delete('/views/:id', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return await views.deleteView(req.userId!, id, requestMeta(req));
    } catch (e) {
      return handleError(reply, e, 'view');
    }
  });

  const viewRows = async (req: FastifyRequest, reply: FastifyReply, asked: z.infer<typeof viewRowsQuerySchema>, unsaved?: UnsavedView) => {
    const { id } = req.params as { id: string };
    const { from, to, undated } = asked;
    try {
      return await views.listViewRows(req.userId!, id, {
        limit: asked.limit,
        cursor: asked.cursor,
        search: asked.q,
        ids: asked.ids,
        period: from && to ? { from, to } : undated ? 'undated' : undefined,
        timeZone: timeZoneOf(req),
        unsaved,
      });
    } catch (e) {
      return handleError(reply, e, 'view');
    }
  };

  app.get('/views/:id/rows', { preHandler: [requireAuth] }, async (req, reply) => {
    const parsed = viewRowsQuerySchema.safeParse(req.query);
    if (!parsed.success) return badInput(reply, parsed.error.issues);
    return viewRows(req, reply, parsed.data);
  });

  // In the body and not in the address: a filter holds what is in the cells, and addresses end up in logs.
  app.post('/views/:id/rows', { preHandler: [requireAuth] }, async (req, reply) => {
    const parsed = unsavedViewRowsSchema.safeParse(req.body);
    if (!parsed.success) return badInput(reply, parsed.error.issues);
    return viewRows(req, reply, parsed.data, parsed.data.unsaved);
  });
}
