import { CredentialsChangedError } from '../auth/credential-lock.ts';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { getClientIp } from '../client-ip.ts';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.ts';
import { wholePageOfCaller } from '../document-body.ts';
import * as pagesService from '../pages/service.ts';
import { buildV1RateLimitConfig, requireScope } from './v1.ts';
import { ForbiddenError, NotFoundError } from '../permissions.ts';
import { WebhooksDisabledError } from '../webhooks/crypto.ts';
import { InvalidDocumentError } from '../blocks/service.ts';
import { TokenLimitError } from '../tokens/service.ts';
import * as comments from '../comments/service.ts';
import { InvalidCommentError, MAX_COMMENT_BODY, MAX_MENTIONS } from '../comments/service.ts';
import {
  acceptSuggestion,
  auditConnectionAction,
  CONNECTION_KINDS,
  CONNECTION_LEVELS,
  CONNECTION_SCOPES,
  ConnectionLimitError,
  ConnectionRevokedError,
  ConnectionScopeError,
  createConnection,
  createSuggestionForConnection,
  InvalidConnectionInputError,
  listConnectionActivity,
  listConnections,
  listPageSuggestions,
  MAX_SCOPED_PAGES,
  rejectSuggestion,
  revokeConnection,
  rotateConnection,
  SUGGESTION_STATUSES,
  SuggestionAlreadyReviewedError,
  updateConnection,
} from '../connections/service.ts';
import { getRequestConnection } from '../connections/v1-guard.ts';

const createConnectionSchema = z.object({
  name: z
    .string()
    .transform((s) => s.trim())
    .pipe(z.string().min(1, 'name is required').max(100, 'name must be at most 100 characters')),
  kind: z.enum(CONNECTION_KINDS),
  level: z.enum(CONNECTION_LEVELS).optional(),
  scope: z.enum(CONNECTION_SCOPES).optional().default('workspace'),
  pageIds: z.array(z.string().uuid()).max(MAX_SCOPED_PAGES).optional(),
  readsUntrustedContent: z.boolean().optional().default(false),
  enabled: z.boolean().optional().default(true),
});

const updateConnectionSchema = z
  .object({
    name: z
      .string()
      .transform((s) => s.trim())
      .pipe(z.string().min(1).max(100))
      .optional(),
    level: z.enum(CONNECTION_LEVELS).optional(),
    scope: z.enum(CONNECTION_SCOPES).optional(),
    pageIds: z.array(z.string().uuid()).max(MAX_SCOPED_PAGES).optional(),
    readsUntrustedContent: z.boolean().optional(),
    enabled: z.boolean().optional(),
  })
  .refine(
    (d) =>
      d.name !== undefined ||
      d.level !== undefined ||
      d.scope !== undefined ||
      d.pageIds !== undefined ||
      d.readsUntrustedContent !== undefined ||
      d.enabled !== undefined,
    'at least one field is required',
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

const activityQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: cursorSchema.optional(),
});

const listSuggestionsQuerySchema = z.object({
  status: z.enum(SUGGESTION_STATUSES).optional(),
});

const createSuggestionBodySchema = z.object({
  document: z.union([z.record(z.string(), z.unknown()), z.string()]),
  summary: z.string().max(200).nullable().optional(),
});

const createV1CommentBodySchema = z.object({
  body: z.string().max(MAX_COMMENT_BODY + 200),
  blockId: z.string().min(1).max(128).nullable().optional(),
  parentId: z.string().uuid().nullable().optional(),
  mentions: z.array(z.string().uuid()).max(MAX_MENTIONS).optional(),
});

function badInput(reply: FastifyReply, issues: z.ZodIssue[]) {
  return reply.status(400).send({ error: 'invalid input', issues });
}

// Management and suggestion-review routes are strictly JWT-only (connections/tokens cannot
// manage connections or self-accept suggestions).
async function requireJwtOnly(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (req.tokenId) {
    reply.status(403).send({ error: 'api tokens cannot access this endpoint' });
  }
}

function handleConnectionError(reply: FastifyReply, err: unknown, notFoundMsg: string) {
  if (err instanceof NotFoundError) return reply.status(404).send({ error: notFoundMsg });
  if (err instanceof ForbiddenError) return reply.status(403).send({ error: 'forbidden' });
  if (err instanceof WebhooksDisabledError) return reply.status(503).send({ error: err.message });
  if (
    err instanceof ConnectionLimitError ||
    err instanceof ConnectionRevokedError ||
    err instanceof InvalidConnectionInputError ||
    err instanceof InvalidDocumentError ||
    err instanceof TokenLimitError
  ) {
    return reply.status(400).send({ error: err.message });
  }
  if (err instanceof ConnectionScopeError) return reply.status(403).send({ error: err.message });
  if (err instanceof CredentialsChangedError) return reply.status(401).send({ error: 'unauthorized' });
  if (err instanceof SuggestionAlreadyReviewedError) {
    return reply.status(409).send({ error: err.message });
  }
  throw err;
}

function v1Error(
  reply: FastifyReply,
  req: FastifyRequest,
  status: number,
  code: string,
  message: string,
) {
  return reply.status(status).send({
    error: { code, message, requestId: req.requestId },
  });
}

// /v1 page-scoped routes: the token must be in the page's workspace (404 otherwise, never a
// cross-tenant existence oracle), and the page must be readable by the token owner.
async function requireV1PageInTokenWorkspace(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const { id } = req.params as { id: string };
  try {
    const page = await pagesService.getPage(req.userId!, id);
    if (page.workspaceId !== req.tokenWorkspaceId) {
      v1Error(reply, req, 404, 'not_found', 'Page not found.');
    }
  } catch (err) {
    if (err instanceof NotFoundError) {
      v1Error(reply, req, 404, 'not_found', 'Page not found.');
      return;
    }
    throw err;
  }
}

export async function connectionRoutes(app: FastifyInstance): Promise<void> {
  const v1Limit = buildV1RateLimitConfig();
  const v1Pre = [requireAuth, requireScope('pages:read'), requireV1PageInTokenWorkspace];

  // --- Workspace connection management (JWT-only, admin+) ---

  app.post(
    '/workspaces/:id/connections',
    { preHandler: [requireAuth, requireJwtOnly] },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const parsed = createConnectionSchema.safeParse(req.body);
      if (!parsed.success) return badInput(reply, parsed.error.issues);

      try {
        const created = await createConnection(req.userId!, id, parsed.data, req.credentialVersion!, {
          ip: getClientIp(req),
          requestId: req.requestId,
        });
        return reply.status(201).send(created);
      } catch (err) {
        return handleConnectionError(reply, err, 'workspace not found');
      }
    },
  );

  app.get(
    '/workspaces/:id/connections',
    { preHandler: [requireAuth, requireJwtOnly] },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      try {
        return await listConnections(req.userId!, id);
      } catch (err) {
        return handleConnectionError(reply, err, 'workspace not found');
      }
    },
  );

  app.patch(
    '/connections/:id',
    { preHandler: [requireAuth, requireJwtOnly] },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const parsed = updateConnectionSchema.safeParse(req.body);
      if (!parsed.success) return badInput(reply, parsed.error.issues);

      try {
        return await updateConnection(req.userId!, id, parsed.data, {
          ip: getClientIp(req),
          requestId: req.requestId,
        });
      } catch (err) {
        return handleConnectionError(reply, err, 'connection not found');
      }
    },
  );

  app.delete(
    '/connections/:id',
    { preHandler: [requireAuth, requireJwtOnly] },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      try {
        return await revokeConnection(req.userId!, id, {
          ip: getClientIp(req),
          requestId: req.requestId,
        });
      } catch (err) {
        return handleConnectionError(reply, err, 'connection not found');
      }
    },
  );

  app.post(
    '/connections/:id/rotate',
    { preHandler: [requireAuth, requireJwtOnly] },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      try {
        return await rotateConnection(req.userId!, id, req.credentialVersion!, {
          ip: getClientIp(req),
          requestId: req.requestId,
        });
      } catch (err) {
        return handleConnectionError(reply, err, 'connection not found');
      }
    },
  );

  app.get(
    '/connections/:id/activity',
    { preHandler: [requireAuth, requireJwtOnly] },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const parsed = activityQuerySchema.safeParse(req.query);
      if (!parsed.success) return badInput(reply, parsed.error.issues);

      try {
        return await listConnectionActivity(req.userId!, id, parsed.data);
      } catch (err) {
        return handleConnectionError(reply, err, 'connection not found');
      }
    },
  );

  // --- Page suggestions (JWT user review) ---

  app.get(
    '/pages/:id/suggestions',
    { preHandler: [requireAuth, requireJwtOnly] },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const parsed = listSuggestionsQuerySchema.safeParse(req.query);
      if (!parsed.success) return badInput(reply, parsed.error.issues);

      try {
        return await listPageSuggestions(req.userId!, id, parsed.data);
      } catch (err) {
        return handleConnectionError(reply, err, 'page not found');
      }
    },
  );

  app.post(
    '/suggestions/:id/accept',
    { preHandler: [requireAuth, requireJwtOnly] },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      try {
        return await acceptSuggestion(req.userId!, id, {
          ip: getClientIp(req),
          requestId: req.requestId,
        });
      } catch (err) {
        return handleConnectionError(reply, err, 'suggestion not found');
      }
    },
  );

  app.post(
    '/suggestions/:id/reject',
    { preHandler: [requireAuth, requireJwtOnly] },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      try {
        return await rejectSuggestion(req.userId!, id, {
          ip: getClientIp(req),
          requestId: req.requestId,
        });
      } catch (err) {
        return handleConnectionError(reply, err, 'suggestion not found');
      }
    },
  );

  // --- Connection /v1 comment & suggestion endpoints ---

  app.get('/v1/pages/:id/comments', { config: v1Limit, preHandler: v1Pre }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      const res = await comments.listPageComments(req.userId!, id);
      return { threads: res.threads };
    } catch (err) {
      if (err instanceof NotFoundError) {
        return v1Error(reply, req, 404, 'not_found', 'Page not found.');
      }
      throw err;
    }
  });

  app.post('/v1/pages/:id/comments', { config: v1Limit, preHandler: v1Pre }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const conn = getRequestConnection(req);
    if (!conn) {
      return v1Error(reply, req, 403, 'forbidden', 'Connection token required.');
    }
    if (conn.effectiveLevel !== 'comment' && conn.effectiveLevel !== 'edit') {
      return v1Error(
        reply,
        req,
        403,
        'insufficient_level',
        'Connection level does not allow creating comments.',
      );
    }

    const parsed = createV1CommentBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return v1Error(reply, req, 400, 'invalid_input', 'Invalid comment body.');
    }

    try {
      const created = await comments.createComment(req.userId!, id, parsed.data, {
        ip: getClientIp(req),
        requestId: req.requestId,
      });
      await auditConnectionAction({
        ownerUserId: conn.createdBy,
        connectionId: conn.id,
        workspaceId: conn.workspaceId,
        action: 'comment.create',
        targetType: 'comment',
        targetId: created.id,
        ip: getClientIp(req),
        requestId: req.requestId,
        meta: { pageId: id, via: 'v1' },
      });
      return reply.status(201).send({ comment: created });
    } catch (err) {
      if (err instanceof NotFoundError) {
        return v1Error(reply, req, 404, 'not_found', 'Page not found.');
      }
      if (err instanceof ForbiddenError) {
        return v1Error(reply, req, 403, 'forbidden', 'Forbidden.');
      }
      if (err instanceof InvalidCommentError) {
        return v1Error(reply, req, 400, 'invalid_input', err.message);
      }
      throw err;
    }
  });

  app.get('/v1/pages/:id/suggestions', { config: v1Limit, preHandler: v1Pre }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = listSuggestionsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return v1Error(reply, req, 400, 'invalid_input', 'Invalid query parameters.');
    }
    try {
      const res = await listPageSuggestions(req.userId!, id, parsed.data);
      return { items: res.items };
    } catch (err) {
      if (err instanceof NotFoundError) {
        return v1Error(reply, req, 404, 'not_found', 'Page not found.');
      }
      throw err;
    }
  });

  app.post('/v1/pages/:id/suggestions', { config: v1Limit, ...wholePageOfCaller, preHandler: v1Pre }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const conn = getRequestConnection(req);
    if (!conn) {
      return v1Error(reply, req, 403, 'forbidden', 'Connection token required.');
    }
    if (conn.effectiveLevel !== 'suggest' && conn.effectiveLevel !== 'edit') {
      return v1Error(
        reply,
        req,
        403,
        'insufficient_level',
        'Connection level does not allow creating suggestions.',
      );
    }

    const parsed = createSuggestionBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return v1Error(reply, req, 400, 'invalid_input', 'Invalid suggestion payload.');
    }

    try {
      const suggestion = await createSuggestionForConnection(conn, id, parsed.data, {
        ip: getClientIp(req),
        requestId: req.requestId,
      });
      return reply.status(201).send({ suggestion });
    } catch (err) {
      if (err instanceof NotFoundError) {
        return v1Error(reply, req, 404, 'not_found', 'Page not found.');
      }
      if (err instanceof ForbiddenError) {
        return v1Error(reply, req, 403, 'forbidden', 'Forbidden.');
      }
      if (err instanceof ConnectionScopeError) {
        return v1Error(reply, req, 403, 'out_of_scope', err.message);
      }
      if (err instanceof InvalidDocumentError) {
        return v1Error(reply, req, 400, 'invalid_document', err.message);
      }
      throw err;
    }
  });
}
