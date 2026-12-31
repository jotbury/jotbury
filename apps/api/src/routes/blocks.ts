import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.ts';
import { wholePageOfCaller } from '../document-body.ts';
import * as blocks from '../blocks/service.ts';
import { NotFoundError } from '../pages/service.ts';
import { ForbiddenError } from '../permissions.ts';
import { OthersLiveError, wantsOnlyIfAlone } from '../collab/invalidate.ts';
import { refuseSave, saveStands, wantsKeepOnly, type RefusedSave } from '../blocks/keep-refused.ts';
import { ConflictError, InvalidDocumentError } from '../blocks/service.ts';

const createBlockSchema = z.object({
  pageId: z.string().min(1),
  type: z.string().min(1),
  content: z.string().nullable().optional(),
  props: z.record(z.string(), z.unknown()).optional(),
  parentId: z.string().nullable().optional(),
  position: z.string().nullable().optional(),
});
const updateBlockSchema = z.object({
  type: z.string().min(1).optional(),
  content: z.string().nullable().optional(),
  props: z.record(z.string(), z.unknown()).optional(),
  position: z.string().optional(),
  baseVersion: z.number().int().min(1).optional(),
  force: z.boolean().optional(),
});

function badInput(reply: FastifyReply, issues: z.ZodIssue[]) {
  return reply.status(400).send({ error: 'invalid input', issues });
}
function notFound(reply: FastifyReply, what: string) {
  return reply.status(404).send({ error: `${what} not found` });
}
/** The answer to a save that was refused because of what somebody else does on the page; null for every other error. */
function refused(req: FastifyRequest, reply: FastifyReply, e: unknown, save: RefusedSave): Promise<FastifyReply> | null {
  if (e instanceof OthersLiveError) return refuseSave(req, reply, e.statusCode, { error: e.message }, save);
  if (!(e instanceof ConflictError)) return null;
  return refuseSave(req, reply, 409, { error: 'conflict', currentVersion: e.currentVersion, updatedAt: e.updatedAt.toISOString() }, save);
}
/** What the headers say about a save. */
const wishes = ({ headers }: FastifyRequest) => ({ onlyIfAlone: wantsOnlyIfAlone(headers), neverWrite: wantsKeepOnly(headers) });

export async function blockRoutes(app: FastifyInstance): Promise<void> {
  app.post('/blocks', { ...wholePageOfCaller, preHandler: [requireAuth] }, async (req, reply) => {
    const p = createBlockSchema.safeParse(req.body);
    if (!p.success) return badInput(reply, p.error.issues);
    try {
      const created = await blocks.createBlock(req.userId!, p.data.pageId, { ...p.data, ...wishes(req) });
      await saveStands(req, created.pageId);
      return created;
    } catch (e) {
      const answer = refused(req, reply, e, p.data);
      if (answer) return answer;
      if (e instanceof NotFoundError) return notFound(reply, 'page');
      if (e instanceof ForbiddenError) return reply.status(403).send({ error: 'forbidden' });
      if (e instanceof InvalidDocumentError) return reply.status(400).send({ error: 'document too deeply nested or too large' });
      throw e;
    }
  });

  app.get('/pages/:pageId/blocks', { preHandler: [requireAuth] }, async (req, reply) => {
    const { pageId } = req.params as { pageId: string };
    try {
      return await blocks.listBlocks(req.userId!, pageId, { withLiveEdits: true });
    } catch (e) {
      if (e instanceof NotFoundError) return notFound(reply, 'page');
      throw e;
    }
  });

  app.get('/blocks/:id/version', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return await blocks.getBlockVersion(req.userId!, id);
    } catch (e) {
      if (e instanceof NotFoundError) return notFound(reply, 'block');
      throw e;
    }
  });

  app.patch('/blocks/:id', { ...wholePageOfCaller, preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const p = updateBlockSchema.safeParse(req.body);
    if (!p.success) return badInput(reply, p.error.issues);
    try {
      const updated = await blocks.updateBlock(req.userId!, id, { ...p.data, ...wishes(req) });
      await saveStands(req, updated.pageId);
      return updated;
    } catch (e) {
      const answer = refused(req, reply, e, { ...p.data, blockId: id });
      if (answer) return answer;
      if (e instanceof NotFoundError) return notFound(reply, 'block');
      if (e instanceof ForbiddenError) return reply.status(403).send({ error: 'forbidden' });
      if (e instanceof InvalidDocumentError) return reply.status(400).send({ error: 'document too deeply nested or too large' });
      throw e;
    }
  });

  app.delete('/blocks/:id', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return await blocks.deleteBlock(req.userId!, id);
    } catch (e) {
      if (e instanceof NotFoundError) return notFound(reply, 'block');
      if (e instanceof ForbiddenError) return reply.status(403).send({ error: 'forbidden' });
      throw e;
    }
  });
}
