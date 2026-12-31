import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { getClientIp } from '../client-ip.ts';
import { logInfo } from '../log.ts';

declare module 'fastify' {
  interface FastifyRequest {
    requestId: string;
    startedAt: number;
  }
}

// A caller-supplied id is honoured only when it is short and made of safe characters,
// so it can never inject log lines or header content.
const VALID_REQUEST_ID = /^[A-Za-z0-9._-]{8,64}$/;
const SKIP_ACCESS_LOG = (url: string): boolean =>
  url === '/health' || url.startsWith('/assets/') || url.startsWith('/favicon');

/** Short, human-quotable reference for an error ("ref 7F3K2A91"): first 8 hex chars of the request id, upper case. */
export function shortRef(requestId: string): string {
  return requestId.replace(/-/g, '').slice(0, 8).toUpperCase();
}

/** Assigns a request id, echoes it as x-request-id, and writes one access-log line per request (never query, body or headers). */
export function registerRequestContext(app: FastifyInstance): void {
  app.decorateRequest('requestId', '');
  app.decorateRequest('startedAt', 0);

  app.addHook('onRequest', async (req, reply) => {
    const supplied = req.headers['x-request-id'];
    const id = typeof supplied === 'string' && VALID_REQUEST_ID.test(supplied) ? supplied : randomUUID();
    req.requestId = id;
    req.startedAt = Date.now();
    reply.header('x-request-id', id);
  });

  app.addHook('onResponse', async (req, reply) => {
    const path = req.url.split('?', 1)[0] ?? '';
    if (SKIP_ACCESS_LOG(path)) return;
    logInfo({
      msg: 'request',
      requestId: req.requestId,
      method: req.method,
      route: req.routeOptions?.url ?? 'unknown',
      status: reply.statusCode,
      ms: Date.now() - req.startedAt,
      ip: getClientIp(req),
      userId: (req as { userId?: string }).userId,
      workspaceId: (req as { workspaceId?: string }).workspaceId,
    });
  });
}
