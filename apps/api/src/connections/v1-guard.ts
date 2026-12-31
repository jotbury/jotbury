import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { appUserPrisma } from '../db.ts';
import { withIdentity } from '../middleware/auth.ts';
import { hashApiToken, TOKEN_PREFIX } from '../tokens/service.ts';
import { isApiTokenFormat } from '../tokens/auth.ts';
import {
  checkDatabaseConnectionScope,
  checkRowConnectionScope,
} from '../databases/v1-helpers.ts';
import {
  auditConnectionAction,
  effectiveConnectionLevel,
  getAllowedSubtreePageIds,
  isConnectionCreatorActive,
  isPageInConnectionScope,
  touchConnection,
  type ConnectionKind,
  type ConnectionLevel,
  type ConnectionRuntimeRecord,
  type ConnectionScope,
} from './service.ts';
import { getClientIp } from '../client-ip.ts';

interface ConnectionByTokenRow {
  id: string;
  workspace_id: string;
  name: string;
  kind: string;
  level: string;
  scope: string;
  page_ids: string[];
  reads_untrusted_content: boolean;
  created_by: string;
  token_id: string;
  enabled: boolean;
  revoked_at: Date | null;
}

const requestConnections = new WeakMap<FastifyRequest, ConnectionRuntimeRecord>();
// Requests answered from an idempotency record: nothing ran, so nothing is audited a second time.
const idempotentReplays = new WeakSet<FastifyRequest>();

export function markIdempotentReplay(req: FastifyRequest): void {
  idempotentReplays.add(req);
}

export function getRequestConnection(req: FastifyRequest): ConnectionRuntimeRecord | undefined {
  return requestConnections.get(req);
}

function normalizePath(url: string): string {
  let path = url.split('?')[0];
  if (path.startsWith('/api/')) path = path.slice('/api'.length);
  return path;
}

/**
 * The path the guard decides on. It is built from the route Fastify actually matched and its decoded parameters,
 * never from the raw URL: Fastify decodes percent-escapes before routing, so `/v1/%70ages/<id>/%62locks` reaches
 * the same handler as `/v1/pages/<id>/blocks` and must be held to the same rules (audit WH-02). A parameter is
 * re-encoded so a value containing a slash stays one segment. A URL that matched no route has no pattern; it ends
 * in the not-found handler, so the raw path is only used to decide whether the guard applies at all.
 */
function canonicalPath(req: FastifyRequest): string {
  const pattern = req.routeOptions?.url;
  if (typeof pattern !== 'string') return normalizePath(req.url);
  const params = req.params as Record<string, unknown>;
  const filled = pattern.replace(/:([A-Za-z0-9_]+)/g, (_match, name: string) => encodeURIComponent(String(params[name])));
  return normalizePath(filled);
}

function v1GuardError(
  reply: FastifyReply,
  req: FastifyRequest,
  status: number,
  code: string,
  message: string,
) {
  return reply.status(status).send({
    error: {
      code,
      message,
      requestId: req.requestId,
    },
  });
}

function extractPageIdFromV1Path(path: string): string | null {
  const m = /^\/v1\/pages\/([^/]+)(?:\/(?:blocks|content|comments|suggestions))?$/.exec(path);
  return m ? decodeURIComponent(m[1]) : null;
}

function extractDatabaseIdFromV1Path(path: string): string | null {
  const m = /^\/v1\/databases\/([^/]+)(?:\/(?:query|rows|properties))?$/.exec(path);
  return m ? decodeURIComponent(m[1]) : null;
}

function extractRowIdFromV1Path(path: string): string | null {
  const m = /^\/v1\/rows\/([^/]+)$/.exec(path);
  return m ? decodeURIComponent(m[1]) : null;
}

/**
 * The connection whose token the request carries; null when it carries none, and when the connection may not be used any
 * more, and then the refusal is sent. Routes that take a whole page also ask before they read a large one (document-body.ts).
 */
export async function connectionOf(req: FastifyRequest, reply: FastifyReply): Promise<ConnectionRuntimeRecord | null> {
  const path = canonicalPath(req);
  if (path !== '/v1' && !path.startsWith('/v1/')) return null;

  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) return null;
  const raw = auth.slice('Bearer '.length);
  if (!raw.startsWith(TOKEN_PREFIX) || !isApiTokenFormat(raw)) return null;

  const hash = hashApiToken(raw);
  const rows = await appUserPrisma.$queryRawUnsafe<ConnectionByTokenRow[]>(
    `SELECT id, workspace_id, name, kind, level, scope, page_ids, reads_untrusted_content,
            created_by, token_id, enabled, revoked_at
       FROM public.get_connection_by_token_hash($1::text)`,
    hash,
  );
  const row = rows[0];
  if (!row) return null; // Normal personal API token — let /v1 handle as usual.

  if (!row.enabled || row.revoked_at !== null) {
    v1GuardError(reply, req, 401, 'invalid_token', 'Connection is disabled or revoked.');
    return null;
  }

  const creatorState = await isConnectionCreatorActive(row.created_by, row.workspace_id);
  if (creatorState === 'removed') {
    v1GuardError(reply, req, 401, 'invalid_token', 'Connection creator no longer has access.');
    return null;
  }
  if (creatorState === 'demoted') {
    v1GuardError(reply, req, 403, 'creator_access_lost', 'Connection creator no longer has access.');
    return null;
  }

  const effLevel = effectiveConnectionLevel(
    row.level as ConnectionLevel,
    row.reads_untrusted_content,
  );
  const conn: ConnectionRuntimeRecord = {
    id: row.id,
    workspaceId: row.workspace_id,
    name: row.name,
    kind: row.kind as ConnectionKind,
    level: row.level as ConnectionLevel,
    effectiveLevel: effLevel,
    scope: row.scope as ConnectionScope,
    pageIds: row.page_ids,
    readsUntrustedContent: row.reads_untrusted_content,
    createdBy: row.created_by,
    tokenId: row.token_id,
    enabled: row.enabled,
    revokedAt: row.revoked_at,
  };
  requestConnections.set(req, conn);
  return conn;
}

/**
 * Enforce connection level matrix, `reads_untrusted_content` suggest-forcing,
 * `scope = 'pages'` subtree isolation, creator access intersection, and
 * `actor_kind = 'connection'` auditing across all `/v1/*` routes without
 * modifying `routes/v1.ts` or `middleware/auth.ts`.
 *
 * Non-connection personal API tokens are untouched.
 */
export function registerConnectionV1Guard(app: FastifyInstance): void {
  app.addHook('preHandler', async (req, reply) => {
    const conn = await connectionOf(req, reply);
    if (!conn) return reply.sent ? reply : undefined;
    const path = canonicalPath(req);
    const effLevel = conn.effectiveLevel;

    const method = req.method.toUpperCase();
    const isDatabaseQuery = /^\/v1\/databases\/[^/]+\/query$/.test(path) && method === 'POST';

    // 1. Enforce level matrix per route (POST /v1/databases/:id/query is a read operation).
    if (method !== 'GET' && !isDatabaseQuery) {
      if (path.endsWith('/comments') && method === 'POST') {
        if (effLevel !== 'comment' && effLevel !== 'edit') {
          return v1GuardError(
            reply,
            req,
            403,
            'insufficient_level',
            'Connection level does not allow creating comments.',
          );
        }
      } else if (path.endsWith('/suggestions') && method === 'POST') {
        if (effLevel !== 'suggest' && effLevel !== 'edit') {
          return v1GuardError(
            reply,
            req,
            403,
            'insufficient_level',
            'Connection level does not allow creating suggestions.',
          );
        }
      } else if (effLevel !== 'edit') {
        return v1GuardError(
          reply,
          req,
          403,
          'insufficient_level',
          'Connection level does not allow direct writes.',
        );
      }
    }

    // 2. Enforce page-subtree scope for page-targeted routes and page creation.
    if (conn.scope === 'pages') {
      const targetPageId = extractPageIdFromV1Path(path);
      if (targetPageId) {
        const check = await withIdentity(conn.createdBy, async (tx) => {
          const page = await tx.page.findFirst({
            where: { id: targetPageId, workspaceId: conn.workspaceId, deletedAt: null },
            select: { id: true },
          });
          if (!page) return 'not_found' as const;
          const inScope = await isPageInConnectionScope(
            tx,
            conn.workspaceId,
            conn.pageIds,
            page.id,
          );
          return inScope ? ('ok' as const) : ('out_of_scope' as const);
        });
        if (check === 'not_found') {
          return v1GuardError(reply, req, 404, 'not_found', 'Page not found.');
        }
        if (check === 'out_of_scope') {
          return v1GuardError(
            reply,
            req,
            403,
            'out_of_scope',
            'Page is outside this connection’s allowed scope.',
          );
        }
      } else if (path === '/v1/pages' && method === 'POST') {
        const body = (req.body ?? {}) as { parentId?: unknown };
        const parentId = typeof body.parentId === 'string' && body.parentId.length > 0 ? body.parentId : null;
        if (!parentId) {
          return v1GuardError(
            reply,
            req,
            403,
            'out_of_scope',
            'Page-scoped connections must specify a parentId inside their scope.',
          );
        }
        const check = await withIdentity(conn.createdBy, async (tx) => {
          const parent = await tx.page.findFirst({
            where: { id: parentId, workspaceId: conn.workspaceId, deletedAt: null },
            select: { id: true },
          });
          if (!parent) return 'not_found' as const;
          const inScope = await isPageInConnectionScope(
            tx,
            conn.workspaceId,
            conn.pageIds,
            parent.id,
          );
          return inScope ? ('ok' as const) : ('out_of_scope' as const);
        });
        if (check === 'not_found') {
          return v1GuardError(reply, req, 404, 'not_found', 'Parent page not found.');
        }
        if (check === 'out_of_scope') {
          return v1GuardError(
            reply,
            req,
            403,
            'out_of_scope',
            'Parent page is outside this connection’s allowed scope.',
          );
        }
      } else if (path === '/v1/pages' && method === 'GET') {
        const query = (req.query ?? {}) as { parentId?: unknown };
        if (typeof query.parentId === 'string' && query.parentId.length > 0) {
          const check = await withIdentity(conn.createdBy, async (tx) => {
            const parent = await tx.page.findFirst({
              where: { id: query.parentId as string, workspaceId: conn.workspaceId, deletedAt: null },
              select: { id: true },
            });
            if (!parent) return 'not_found' as const;
            const inScope = await isPageInConnectionScope(
              tx,
              conn.workspaceId,
              conn.pageIds,
              parent.id,
            );
            return inScope ? ('ok' as const) : ('out_of_scope' as const);
          });
          if (check === 'not_found') {
            return v1GuardError(reply, req, 404, 'not_found', 'Page not found.');
          }
          if (check === 'out_of_scope') {
            return v1GuardError(
              reply,
              req,
              403,
              'out_of_scope',
              'Page is outside this connection’s allowed scope.',
            );
          }
        }
      } else if (
        (path === '/v1/me' && method === 'GET') ||
        (path === '/v1/openapi.json' && method === 'GET') ||
        (path === '/v1/search' && method === 'GET') ||
        (path === '/v1/databases' && method === 'GET')
      ) {
        // Allowed for page-scoped connections; list/search results are filtered in onSend.
      } else if (extractDatabaseIdFromV1Path(path)) {
        const dbId = extractDatabaseIdFromV1Path(path)!;
        const check = await checkDatabaseConnectionScope(conn, dbId);
        if (check === 'not_found') {
          return v1GuardError(reply, req, 404, 'not_found', 'Database not found.');
        }
        if (check === 'out_of_scope') {
          return v1GuardError(
            reply,
            req,
            403,
            'out_of_scope',
            'Database is outside this connection’s allowed scope.',
          );
        }
      } else if (extractRowIdFromV1Path(path)) {
        const rowId = extractRowIdFromV1Path(path)!;
        const check = await checkRowConnectionScope(conn, rowId);
        if (check === 'not_found') {
          return v1GuardError(reply, req, 404, 'not_found', 'Row not found.');
        }
        if (check === 'out_of_scope') {
          return v1GuardError(
            reply,
            req,
            403,
            'out_of_scope',
            'Row is outside this connection’s allowed scope.',
          );
        }
      } else {
        // Deny by default for any other /v1 route on a page-scoped connection.
        return v1GuardError(
          reply,
          req,
          403,
          'out_of_scope',
          'Endpoint is outside this connection’s allowed scope.',
        );
      }
    }

    void touchConnection(conn.id);
  });

  app.addHook('onSend', async (req, reply, payload) => {
    const conn = requestConnections.get(req);
    if (!conn) return payload;
    if (reply.statusCode < 200 || reply.statusCode >= 300) return payload;

    const path = canonicalPath(req);
    const method = req.method.toUpperCase();

    // Filter list/search results for page-scoped connections.
    if (
      conn.scope === 'pages' &&
      method === 'GET' &&
      (path === '/v1/pages' || path === '/v1/search' || path === '/v1/databases') &&
      typeof payload === 'string'
    ) {
      try {
        const parsed = JSON.parse(payload) as { items?: Array<{ id?: string; pageId?: string }> };
        if (Array.isArray(parsed.items)) {
          const allowed = await withIdentity(conn.createdBy, (tx) =>
            getAllowedSubtreePageIds(tx, conn.workspaceId, conn.pageIds),
          );
          parsed.items = parsed.items.filter((item) => {
            const pid = path === '/v1/databases' ? item.pageId : (item.id ?? item.pageId);
            return typeof pid === 'string' && allowed.has(pid);
          });
          return JSON.stringify(parsed);
        }
      } catch {
        // Leave non-JSON payloads untouched.
      }
    }

    // A replay re-sends the first response; the first execution already wrote its audit row.
    if (idempotentReplays.has(req)) return payload;

    // Record connection-attributed audit log for direct /v1 page/content writes.
    if (
      (path === '/v1/pages' && method === 'POST') ||
      (/^\/v1\/pages\/[^/]+$/.test(path) && method === 'PATCH') ||
      (/^\/v1\/pages\/[^/]+\/content$/.test(path) && (method === 'PUT' || method === 'PATCH'))
    ) {
      let targetId = extractPageIdFromV1Path(path);
      if (!targetId && typeof payload === 'string') {
        try {
          const parsed = JSON.parse(payload) as { page?: { id?: string } };
          targetId = parsed.page?.id ?? null;
        } catch {
          targetId = null;
        }
      }
      const isContentWrite = path.endsWith('/content');
      const action =
        method === 'POST'
          ? 'page.create'
          : method === 'PATCH' && !isContentWrite
            ? 'page.update'
            : 'page.content_update';
      await auditConnectionAction({
        ownerUserId: conn.createdBy,
        connectionId: conn.id,
        workspaceId: conn.workspaceId,
        action,
        targetType: 'page',
        targetId,
        ip: getClientIp(req),
        requestId: req.requestId,
        meta: { via: 'v1' },
      });
    } else if (/^\/v1\/databases\/[^/]+\/rows$/.test(path) && method === 'POST') {
      const databaseId = extractDatabaseIdFromV1Path(path);
      let targetId: string | null = null;
      if (typeof payload === 'string') {
        try {
          const parsed = JSON.parse(payload) as { row?: { id?: string } };
          targetId = parsed.row?.id ?? null;
        } catch {
          targetId = null;
        }
      }
      await auditConnectionAction({
        ownerUserId: conn.createdBy,
        connectionId: conn.id,
        workspaceId: conn.workspaceId,
        action: 'row.create',
        targetType: 'row',
        targetId,
        ip: getClientIp(req),
        requestId: req.requestId,
        meta: { via: 'v1', ...(databaseId ? { databaseId } : {}) },
      });
    } else if (/^\/v1\/rows\/[^/]+$/.test(path) && (method === 'PATCH' || method === 'DELETE')) {
      const targetId = extractRowIdFromV1Path(path);
      await auditConnectionAction({
        ownerUserId: conn.createdBy,
        connectionId: conn.id,
        workspaceId: conn.workspaceId,
        action: method === 'PATCH' ? 'row.update' : 'row.delete',
        targetType: 'row',
        targetId,
        ip: getClientIp(req),
        requestId: req.requestId,
        meta: { via: 'v1' },
      });
    } else if (path === '/v1/databases' && method === 'POST') {
      let targetId: string | null = null;
      if (typeof payload === 'string') {
        try {
          const parsed = JSON.parse(payload) as { database?: { id?: string } };
          targetId = parsed.database?.id ?? null;
        } catch {
          targetId = null;
        }
      }
      await auditConnectionAction({
        ownerUserId: conn.createdBy,
        connectionId: conn.id,
        workspaceId: conn.workspaceId,
        action: 'database.create',
        targetType: 'database',
        targetId,
        ip: getClientIp(req),
        requestId: req.requestId,
        meta: { via: 'v1' },
      });
    } else if (/^\/v1\/databases\/[^/]+\/properties\/[^/]+$/.test(path) && method === 'PATCH') {
      const propId = (req.params as { propId?: string }).propId ?? null;
      await auditConnectionAction({
        ownerUserId: conn.createdBy,
        connectionId: conn.id,
        workspaceId: conn.workspaceId,
        action: 'property.change',
        targetType: 'database_property',
        targetId: propId,
        ip: getClientIp(req),
        requestId: req.requestId,
        meta: { via: 'v1' },
      });
    } else if (/^\/v1\/databases\/[^/]+\/properties$/.test(path) && method === 'POST') {
      const databaseId = extractDatabaseIdFromV1Path(path);
      let targetId: string | null = null;
      if (typeof payload === 'string') {
        try {
          const parsed = JSON.parse(payload) as { property?: { id?: string } };
          targetId = parsed.property?.id ?? null;
        } catch {
          targetId = null;
        }
      }
      await auditConnectionAction({
        ownerUserId: conn.createdBy,
        connectionId: conn.id,
        workspaceId: conn.workspaceId,
        action: 'property.create',
        targetType: 'database_property',
        targetId,
        ip: getClientIp(req),
        requestId: req.requestId,
        meta: { via: 'v1', ...(databaseId ? { databaseId } : {}) },
      });
    }

    return payload;
  });
}
