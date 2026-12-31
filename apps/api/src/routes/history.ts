import fs from 'node:fs';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.ts';
import { ForbiddenError, NotFoundError } from '../permissions.ts';
import { InvalidDocumentError } from '../blocks/service.ts';
import * as history from '../history/service.ts';
import { NotTrashedError } from '../history/service.ts';
import { imagePath } from '../images/service.ts';
import { filePath as storedFilePath } from '../files/service.ts';
import { logError } from '../log.ts';
import { getClientIp } from '../client-ip.ts';

const listVersionsQuerySchema = z.object({
  cursor: z.string().min(1).max(128).optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
});

const getVersionQuerySchema = z.object({
  compare: z.enum(['current']).optional(),
});

function badInput(reply: FastifyReply, issues: z.ZodIssue[]) {
  return reply.status(400).send({ error: 'invalid input', issues });
}

function notFound(reply: FastifyReply, what: string) {
  return reply.status(404).send({ error: `${what} not found` });
}

function auditCtx(req: FastifyRequest) {
  return {
    ip: getClientIp(req),
    requestId: req.requestId ?? null,
  };
}

export async function historyRoutes(app: FastifyInstance): Promise<void> {
  app.get('/pages/:pageId/versions', { preHandler: [requireAuth] }, async (req, reply) => {
    const { pageId } = req.params as { pageId: string };
    const parsed = listVersionsQuerySchema.safeParse(req.query);
    if (!parsed.success) return badInput(reply, parsed.error.issues);
    try {
      return await history.listVersions(req.userId!, pageId, parsed.data);
    } catch (e) {
      if (e instanceof NotFoundError) return notFound(reply, 'page');
      throw e;
    }
  });

  app.get('/pages/:pageId/versions/:versionId', { preHandler: [requireAuth] }, async (req, reply) => {
    const { pageId, versionId } = req.params as { pageId: string; versionId: string };
    const parsed = getVersionQuerySchema.safeParse(req.query);
    if (!parsed.success) return badInput(reply, parsed.error.issues);
    try {
      return await history.getVersion(req.userId!, pageId, versionId, parsed.data);
    } catch (e) {
      if (e instanceof NotFoundError) return notFound(reply, 'version');
      throw e;
    }
  });

  app.post('/pages/:pageId/versions/:versionId/restore', { preHandler: [requireAuth] }, async (req, reply) => {
    const { pageId, versionId } = req.params as { pageId: string; versionId: string };
    try {
      return await history.restoreVersion(req.userId!, pageId, versionId, auditCtx(req));
    } catch (e) {
      if (e instanceof NotFoundError) return notFound(reply, 'version');
      if (e instanceof ForbiddenError) return reply.status(403).send({ error: 'forbidden' });
      // A version stored before the document limits existed (2026-11-19) can be over them: it opens, but is not restored.
      if (e instanceof InvalidDocumentError) return reply.status(400).send({ error: 'document too deeply nested or too large' });
      throw e;
    }
  });

  app.post(
    '/pages/:pageId/versions/:versionId/restore-as-copy',
    { preHandler: [requireAuth] },
    async (req, reply) => {
      const { pageId, versionId } = req.params as { pageId: string; versionId: string };
      try {
        return await history.restoreVersionAsCopy(req.userId!, pageId, versionId, auditCtx(req));
      } catch (e) {
        if (e instanceof NotFoundError) return notFound(reply, 'version');
        if (e instanceof ForbiddenError) return reply.status(403).send({ error: 'forbidden' });
        if (e instanceof InvalidDocumentError) return reply.status(400).send({ error: 'document too deeply nested or too large' });
        throw e;
      }
    },
  );

  app.get('/workspaces/:id/trash', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return await history.listTrash(req.userId!, id);
    } catch (e) {
      if (e instanceof NotFoundError) return notFound(reply, 'workspace');
      throw e;
    }
  });

  app.post('/pages/:id/restore-from-trash', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return await history.restoreFromTrash(req.userId!, id, auditCtx(req));
    } catch (e) {
      if (e instanceof NotFoundError) return notFound(reply, 'page');
      if (e instanceof ForbiddenError) return reply.status(403).send({ error: 'forbidden' });
      throw e;
    }
  });

  app.delete('/pages/:id/permanent', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      const result = await history.permanentDeletePage(req.userId!, id, auditCtx(req));
      for (const img of result.images) {
        let filePath: string;
        try {
          filePath = imagePath(img);
        } catch {
          continue;
        }
        try {
          await fs.promises.unlink(filePath);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code !== 'ENOENT') {
            logError({ msg: 'image unlink failed', imageId: img.id, code: code ?? 'UNKNOWN' });
          }
        }
      }
      // Unlink uploaded files after commit (rows were deleted in-tx under the workspace advisory lock).
      for (const f of result.files) {
        let targetPath: string;
        try {
          targetPath = storedFilePath(f);
        } catch {
          continue;
        }
        try {
          await fs.promises.unlink(targetPath);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code !== 'ENOENT') {
            logError({ msg: 'file unlink failed', fileId: f.id, code: code ?? 'UNKNOWN' });
          }
        }
      }
      return { ok: result.ok, deleted: result.deleted, deletedIds: result.deletedIds };
    } catch (e) {
      if (e instanceof NotFoundError) return notFound(reply, 'page');
      if (e instanceof ForbiddenError) return reply.status(403).send({ error: 'forbidden' });
      if (e instanceof NotTrashedError) {
        return reply.status(409).send({ error: 'page must be in trash before permanent delete' });
      }
      throw e;
    }
  });
}
