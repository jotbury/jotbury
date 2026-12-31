import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import type { FastifyError } from 'fastify';
import helmet from '@fastify/helmet';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { authRoutes } from './auth/routes.ts';
import { workspaceRoutes } from './routes/workspaces.ts';
import { pageRoutes } from './routes/pages.ts';
import { blockRoutes } from './routes/blocks.ts';
import { sharingRoutes } from './routes/sharing.ts';
import { aiRoutes } from './routes/ai.ts';
import { shareRoutes } from './routes/share.ts';
import { imageRoutes } from './routes/images.ts';
import { auditRoutes } from './routes/audit.ts';
import { clientErrorRoutes } from './routes/client-errors.ts';
import { searchRoutes } from './routes/search.ts';
import { historyRoutes } from './routes/history.ts';
import { tokenRoutes } from './routes/tokens.ts';
import { v1Routes } from './routes/v1.ts';
import { memberRoutes } from './routes/members.ts';
import { teamspaceRoutes } from './routes/teamspaces.ts';
import { databaseRoutes } from './routes/databases.ts';
import { commentRoutes } from './routes/comments.ts';
import { databaseViewRoutes } from './routes/database-views.ts';
import { templateRoutes } from './routes/templates.ts';
import { webhookRoutes } from './routes/webhooks.ts';
import { pageToolRoutes } from './routes/page-tools.ts';
import { connectionRoutes } from './routes/connections.ts';
import { pageAccessRoutes } from './routes/page-access.ts';
import { mailAdminRoutes } from './routes/mail-admin.ts';
import { adminAccountRoutes } from './routes/admin-accounts.ts';
import { notificationPreferencesRoutes } from './routes/notification-preferences.ts';
import { fileRoutes } from './routes/files.ts';
import { linkPreviewRoutes } from './routes/link-preview.ts';
import { EMBED_FRAME_SRC_HOSTS } from '@jotbury/shared';
import { hooksRoutes } from './routes/hooks.ts';
import { exportRoutes } from './routes/export.ts';
import { notionImportRoutes } from './routes/notion-import.ts';
import { notionImports } from './notion-import/jobs.ts';
import { mcpRoutes } from './routes/mcp.ts';
import { collabRoutes } from './routes/collab.ts';
import { guestRoutes } from './routes/guests.ts';
import { GUEST_CLEAN_DOC_MESSAGE, isGuestCleanDocError } from './guests/service.ts';
import { RowQueryStoppedError } from './databases/row-query.ts';
import { closeAllCollabRooms } from './collab/index.ts';
import { LiveEditsNotSavedError } from './collab/invalidate.ts';
import { registerConnectionV1Guard } from './connections/v1-guard.ts';
import { trackConnections } from './http-connections.ts';
import { startWebhookWorker } from './webhooks/worker.ts';
import { registerRequestContext, shortRef } from './plugins/request-context.ts';
import { registerRequestInput } from './request-input.ts';
import { byPerson } from './rate-limit.ts';
import { logError, logWarn, scrub } from './log.ts';
import { appWorkerPrisma, closePool, webhookWorkerConfigured } from './db.ts';
import { registerEarlyBody } from './early-body.ts';
import { proxyHops } from './client-ip.ts';
import { BODY_LIMIT } from './page-size.ts';

// Requests a minute for each signed-in person, and for everybody else together who comes from one network (byPerson).
// Routes that take a password, a code or much work have a tighter limit of their own instead (oneLimit).
const GLOBAL_MAX = 300;
const WINDOW = '1 minute';

export interface AppOptions {
  // Override the global rate limit (used by the rate-limit test). When omitted,
  // rate limiting is enabled in dev/prod and disabled in test mode (so the broad
  // integration suite doesn't trip it).
  rateLimitMax?: number;
}

// Build the API application. Split from a listen() so tests can use inject()
// without binding a port, and so the server entrypoint stays a thin wrapper.
export function buildApp(opts: AppOptions = {}) {
  const app = Fastify({ logger: false, bodyLimit: BODY_LIMIT });
  // Node drops the headers after the first 2000 without a word, and what a proxy adds comes last: a visitor who sends very
  // many would push it out. The limit on the size of all headers together stays.
  if (proxyHops()) app.server.maxHeadersCount = 0;
  const closeConnections = trackConnections(app.server); // used when the app closes (the websocket plugin's preClose)

  registerEarlyBody(app); // first: before anything waits

  // Attach request-id propagation and structured access logging on the root
  // instance before any plugins or routes are registered so hooks apply globally.
  registerRequestContext(app);
  registerRequestInput(app);

  // Tolerate an empty body when content-type: application/json is sent (older cached web clients
  // send it on body-less DELETEs). Everything else goes through Fastify's own default JSON parser,
  // so malformed JSON still returns Fastify's 400 and `__proto__` / `constructor` poisoning is
  // still rejected exactly as before.
  const defaultJsonParser = app.getDefaultJsonParser('error', 'error');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    if (typeof body === 'string' && body.trim() === '') {
      done(null, undefined);
      return;
    }
    defaultJsonParser(req, body as string, done);
  });

  // Security headers (X-Content-Type-Options, X-Frame-Options, HSTS, etc.).
  // Allow blob: in img-src so the editor can render uploaded images via object URLs.
  app.register(helmet, {
    contentSecurityPolicy: {
      useDefaults: true,
      directives: {
        'img-src': ["'self'", 'data:', 'blob:'],
        'media-src': ["'self'", 'blob:'],
        'frame-src': [...EMBED_FRAME_SRC_HOSTS],
        // The HEIC converter (heic-to, loaded only when a HEIC photo is chosen) runs in a Web Worker it
        // creates from a blob: URL. Workers only; script-src stays 'self'.
        'worker-src': ["'self'", 'blob:'],
        'connect-src': ["'self'", 'ws:', 'wss:'],
      },
    },
  });

  // CORS is locked by default: the front end is served from the same origin as the API
  // (Vite proxy in dev, same host in production), so no cross-origin access is needed.
  // Set CORS_ORIGIN (comma-separated) only if the front end ever moves to a separate origin.
  const corsOrigin = process.env.CORS_ORIGIN
    ? process.env.CORS_ORIGIN.split(',').map((s) => s.trim()).filter(Boolean)
    : false;
  app.register(cors, { origin: corsOrigin });

  const rateLimitEnabled = opts.rateLimitMax != null ? true : process.env.NODE_ENV !== 'test';
  if (rateLimitEnabled) {
    app.register(rateLimit, {
      max: opts.rateLimitMax ?? GLOBAL_MAX,
      timeWindow: WINDOW,
      keyGenerator: byPerson, // behind the tunnel the address comes from CF-Connecting-IP, see client-ip.ts
    });
  }

  app.register(websocket, {
    options: {
      maxPayload: 4 * 1024 * 1024 + 1024, // 4 MiB update cap (MAX_UPDATE_BYTES) plus protocol framing headroom
      handleProtocols: (protocols: Set<string>) => {
        if (protocols.has('jotbury.collab.v1')) return 'jotbury.collab.v1';
        return false;
      },
    },
    async preClose() {
      for (const client of app.websocketServer.clients) client.close();
      app.websocketServer.close();
      await closeConnections();
    },
  });

  // Unhandled errors: keep Fastify's 4xx validation/status messages, but never
  // leak internal error messages or stack traces on 500s.
  app.setErrorHandler((err: FastifyError, req, reply) => {
    const status = err.statusCode;
    // Guests: the database refuses page links / mentions on a guest-reachable page (rls.sql block 27). Whatever
    // write path hit that backstop (REST, restore, v1, MCP), the caller gets a 400 with the reason, not a 500.
    if (isGuestCleanDocError(err)) {
      return reply.status(400).send({ error: GUEST_CLEAN_DOC_MESSAGE });
    }
    if (err instanceof RowQueryStoppedError) {
      return reply.header('retry-after', '5').status(503).send({ error: err.message });
    }
    if (err instanceof LiveEditsNotSavedError) {
      return reply.header('retry-after', '2').status(503).send({ error: err.message });
    }
    if (err.validation || (status !== undefined && status >= 400 && status <= 499)) {
      // The /v1 rate limiter throws an object carrying its own structured error body.
      const structured = (err as { error?: unknown }).error;
      if (status !== undefined && structured && typeof structured === 'object') {
        return reply.status(status).send({ error: structured });
      }
      return reply.status(status ?? 400).send({ error: err.message });
    }
    // The Fastify logger is off, so req.log is a no-op: write one structured line to stderr (journald picks it up).
    // Route pattern only (no query string, no body, no headers) so no tokens or page text can reach the log.
    const frames = (err.stack ?? '')
      .split(/\r?\n/)
      .filter((line) => /^\s+at\s/.test(line))
      .slice(0, 8)
      .map((line) => scrub(line, 200));
    const requestId = req.requestId ?? randomUUID();
    if (!reply.hasHeader('x-request-id')) {
      reply.header('x-request-id', requestId);
    }
    const ref = shortRef(requestId);
    logError({
      msg: 'unhandled error',
      requestId,
      method: req.method,
      route: req.routeOptions?.url ?? 'unknown',
      name: err.name,
      code: (err as { code?: string }).code,
      error: scrub(err.message ?? ''),
      frames,
    });
    return reply.status(500).send({ error: 'internal error', ref });
  });

  // The API is registered at the root (direct API consumers and the test suite) AND under the
  // /api prefix (the built web client calls same-origin /api/...). In dev the Vite proxy strips
  // /api before it reaches us; in production there is no proxy, so the server must accept it too.
  const apiPlugins = [
    authRoutes,
    workspaceRoutes,
    pageRoutes,
    blockRoutes,
    sharingRoutes,
    aiRoutes,
    shareRoutes,
    imageRoutes,
    auditRoutes,
    clientErrorRoutes,
    searchRoutes,
    historyRoutes,
    tokenRoutes,
    memberRoutes,
    teamspaceRoutes,
    databaseRoutes,
    commentRoutes,
    databaseViewRoutes,
    templateRoutes,
    webhookRoutes,
    pageToolRoutes,
    connectionRoutes,
    pageAccessRoutes,
    mailAdminRoutes,
    adminAccountRoutes,
    notificationPreferencesRoutes,
    exportRoutes,
    notionImportRoutes,
    fileRoutes,
    linkPreviewRoutes,
    collabRoutes,
    guestRoutes,
  ];
  registerConnectionV1Guard(app);
  for (const plugin of apiPlugins) {
    app.register(plugin);
    app.register(plugin, { prefix: '/api' });
  }
  app.register(v1Routes, { rateLimitMax: opts.rateLimitMax });
  app.register(v1Routes, { prefix: '/api', rateLimitMax: opts.rateLimitMax });
  app.register(hooksRoutes, { rateLimitMax: opts.rateLimitMax });
  app.register(hooksRoutes, { prefix: '/api', rateLimitMax: opts.rateLimitMax });
  app.register(mcpRoutes, { rateLimitMax: opts.rateLimitMax });
  app.register(mcpRoutes, { prefix: '/api', rateLimitMax: opts.rateLimitMax });

  if (process.env.NODE_ENV !== 'test') {
    if (webhookWorkerConfigured) {
      const webhookWorker = startWebhookWorker();
      app.addHook('onClose', async () => {
        webhookWorker.stop();
      });
    } else {
      // No WORKER_DATABASE_URL: deliveries stay queued instead of the worker borrowing a more powerful role.
      logWarn({ msg: 'webhook delivery worker not started: WORKER_DATABASE_URL is not set' });
    }
  }
  // Release the worker's own connection pool whenever an app instance closes (tests build and close many apps).
  app.addHook('onClose', async () => {
    try {
      await closeAllCollabRooms();
      await notionImports.closeAll();
    } finally {
      await closePool(appWorkerPrisma);
    }
  });

  // Production: serve the built web front end from the same origin, so the API is the
  // single server (no separate static host). In dev the Vite dev server serves the front
  // end and proxies /api to us, so the dist won't exist and this block is a no-op there.
  // WEB_DIST overrides the location. API routes are already registered above, so they win;
  // the not-found handler serves index.html only for non-API GETs (SPA client-side routes).
  const here = path.dirname(fileURLToPath(import.meta.url));
  const webDist = process.env.WEB_DIST ?? path.resolve(here, '../../web/dist');
  if (fs.existsSync(webDist)) {
    app.register(fastifyStatic, {
      root: webDist,
      index: 'index.html',
      // The build names what is in assets/ after its content. A browser that asks for it again at every start uses up the
      // requests of its address, which an office shares (byPerson).
      setHeaders(reply, file) {
        if (path.dirname(file) === path.join(webDist, 'assets')) reply.header('cache-control', 'public, max-age=31536000, immutable');
      },
    });
    const API_PREFIXES = ['/auth', '/workspaces', '/pages', '/blocks', '/webhooks', '/connections', '/suggestions', '/hooks', '/ai', '/client-errors', '/files', '/link-preview', '/api'];
    app.setNotFoundHandler((req, reply) => {
      const isApi = API_PREFIXES.some((p) => req.url.startsWith(p));
      // SPA client-side routes: serve the shell for non-API GETs, but only if the
      // shell exists (so a dist that was never built stays a pure API -> JSON 404).
      if (req.method === 'GET' && !isApi && fs.existsSync(path.join(webDist, 'index.html'))) {
        return reply.type('text/html; charset=utf-8').sendFile('index.html');
      }
      return reply.code(404).send({ error: 'Not found' });
    });
  }
  return app;
}
