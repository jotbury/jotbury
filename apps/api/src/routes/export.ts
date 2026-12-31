import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.ts';
import { ForbiddenError, NotFoundError } from '../permissions.ts';
import {
  contentDispositionAttachment,
  exportPage,
  exportWorkspaceZip,
  ExportLimitError,
} from '../export/service.ts';
import { getClientIp } from '../client-ip.ts';

const pageExportQuerySchema = z.object({
  format: z.enum(['md', 'html']).default('md'),
});

function notFound(reply: FastifyReply, what: string) {
  return reply.status(404).send({ error: `${what} not found` });
}

type Limiter = (req: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply | undefined>;

/** One limiter per (server, group), so the routes mounted at `/` and at `/api` count against the same bucket. */
const exportLimiters = new WeakMap<object, Map<string, Limiter>>();

/**
 * The per-user export rate limit, run as a preHandler AFTER requireAuth (a route-level `config.rateLimit` runs on
 * onRequest, before authentication, keyed by the tunnel's loopback IP: anonymous requests could then use up every
 * user's allowance). Not a route `config.rateLimit` either way: the plugin gives each route, so each of the two
 * mounts, its own store (`groupId` only changes the key inside that store), and that config would replace the
 * global per-IP limiter on the route. The check is built once per server with the plugin's `createRateLimit`, which
 * shares neither the route store nor the global hook's once-per-request guard, so both mounts share the count and the
 * global limiter still runs on onRequest. No plugin (tests), no limit.
 */
function userExportLimit(app: FastifyInstance, group: string, max: number, timeWindow: string): Limiter[] {
  if (!app.hasDecorator('createRateLimit')) return [];
  let byGroup = exportLimiters.get(app.server);
  if (!byGroup) {
    byGroup = new Map();
    exportLimiters.set(app.server, byGroup);
  }
  let limiter = byGroup.get(group);
  if (!limiter) {
    const check = app.createRateLimit({
      max,
      timeWindow,
      keyGenerator: (req: FastifyRequest) => `user:${req.userId as string}:${group}`,
    });
    limiter = async (req, reply) => {
      const r = await check(req);
      if (r.isAllowed || !r.isExceeded) return undefined;
      return reply
        .status(429)
        .header('retry-after', r.ttlInSeconds)
        .send({ error: `Rate limit exceeded, retry in ${r.ttlInSeconds} seconds` });
    };
    byGroup.set(group, limiter);
  }
  return [limiter];
}

export async function exportRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/pages/:id/export',
    {
      preHandler: [requireAuth, ...userExportLimit(app, 'page-export', 20, '10 minutes')],
    },
    async (req, reply) => {
    const { id } = req.params as { id: string };
    const q = pageExportQuerySchema.safeParse(req.query ?? {});
    if (!q.success) {
      return reply.status(400).send({ error: 'invalid export format', issues: q.error.issues });
    }
    try {
      const result = await exportPage(req.userId!, id, q.data.format);
      reply
        .header('Content-Type', result.contentType)
        .header('Content-Disposition', contentDispositionAttachment(result.title, result.ext))
        .header('X-Content-Type-Options', 'nosniff');
      if (result.csp) {
        reply.header('Content-Security-Policy', result.csp);
      }
      if (result.incomplete) {
        reply.header('X-Jotbury-Export-Incomplete', '1');
      }
      return reply.send(result.content);
    } catch (e) {
      if (e instanceof NotFoundError) return notFound(reply, 'page');
      if (e instanceof ForbiddenError) return reply.status(403).send({ error: 'forbidden' });
      if (e instanceof ExportLimitError) return reply.status(413).send({ error: e.message });
      throw e;
    }
    },
  );

  app.get(
    '/workspaces/:id/export.zip',
    {
      preHandler: [requireAuth, ...userExportLimit(app, 'workspace-export', 5, '1 hour')],
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      try {
        const { stream, workspaceName, incomplete } = await exportWorkspaceZip(req.userId!, id, {
          ip: getClientIp(req),
          requestId: req.requestId ?? null,
          tokenId: req.tokenId ?? null,
        });
        reply
          .header('Content-Type', 'application/zip')
          .header('Content-Disposition', contentDispositionAttachment(workspaceName, 'zip'))
          .header('X-Content-Type-Options', 'nosniff');
        if (incomplete) {
          reply.header('X-Jotbury-Export-Incomplete', '1');
        }
        return reply.send(stream);
      } catch (e) {
        if (e instanceof NotFoundError) return notFound(reply, 'workspace');
        if (e instanceof ForbiddenError) return reply.status(403).send({ error: 'forbidden' });
        if (e instanceof ExportLimitError) return reply.status(413).send({ error: e.message });
        throw e;
      }
    },
  );
}
