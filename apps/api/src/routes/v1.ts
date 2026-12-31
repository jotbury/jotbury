import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  DEFAULT_ROWS_LIMIT,
  MAX_SORT_FIELDS,
  createDatabaseSchema,
  createPropertySchema,
  createRowSchema,
  idempotencyKeySchema,
  updateRowSchema,
} from '@jotbury/shared';
import { requireAuth } from '../middleware/auth.ts';
import { wholePageOfCaller } from '../document-body.ts';
import * as pages from '../pages/service.ts';
import { NotFoundError } from '../pages/service.ts';
import * as blocks from '../blocks/service.ts';
import { ConflictError, InvalidDocumentError, assertDocWithinLimits, type BlockWriteSink } from '../blocks/service.ts';
import { sendDocMentionEmails } from '../blocks/mentions.ts';
import { LiveEditsNotSavedError } from '../collab/invalidate.ts';
import { DocEditError, docEditFailure, insertAfter, replaceSection, type DocNode, type InsertAnchor } from '../blocks/doc-edit.ts';
import * as dbs from '../databases/service.ts';
import { RowQueryStoppedError } from '../databases/row-query.ts';
import {
  BadRequestError,
  CellValueError,
  ConflictError as DbConflictError,
  RowConflictError,
  type RowWriteOnlyInput,
} from '../databases/service.ts';
import {
  assertPropertyTypeAllowedForConnection,
  formatV1Row,
  formatV1RowWriteResult,
  getOmittedPropIdsForConnection,
  resolveFilterAndSorts,
  resolveValuesForWriteOnly,
  resolveValuesKeysToIds,
  type MinimalProperty,
} from '../databases/v1-helpers.ts';
import { ConnectionScopeError } from '../connections/service.ts';
import { getRequestConnection, markIdempotentReplay } from '../connections/v1-guard.ts';
import { searchWorkspace } from '../search/service.ts';
import { ForbiddenError } from '../permissions.ts';
import { DatabaseLockedError } from '../databases/page-access.ts';
import {
  getTokenMe,
  hashApiToken,
  isScopeAllowedForRole,
  type ApiTokenScope,
} from '../tokens/service.ts';
import { listCursor, type ListCursor } from '../ordering.ts';
import { isApiTokenFormat } from '../tokens/auth.ts';
import { getClientIp } from '../client-ip.ts';
import { parseStorableJson } from '../request-input.ts';
import { buildOpenApiDocument } from '../openapi.ts';

const V1_RATE_LIMIT_MAX = 120;
const V1_RATE_LIMIT_WINDOW = '1 minute';

export interface V1RouteOptions {
  rateLimitMax?: number;
}

function v1Error(
  reply: FastifyReply,
  req: FastifyRequest,
  status: number,
  code: string,
  message: string,
  extra?: Record<string, unknown>,
) {
  return reply.status(status).send({
    error: {
      code,
      message,
      requestId: req.requestId,
      ...(extra ?? {}),
    },
  });
}

function liveEditsNotSaved(reply: FastifyReply, req: FastifyRequest, e: LiveEditsNotSavedError) {
  return v1Error(reply.header('retry-after', '2'), req, 503, 'live_edits_not_saved', e.message);
}

function encodeCursor(last: { position: string; id: string }): string {
  const { position: p, cut: c, id: i } = listCursor(last);
  return Buffer.from(JSON.stringify({ p, c, i }), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): ListCursor | null {
  try {
    const raw = Buffer.from(cursor, 'base64url').toString('utf8');
    const parsed = parseStorableJson(raw) as { p?: unknown; c?: unknown; i?: unknown } | null;
    if (parsed !== null && typeof parsed === 'object' && typeof parsed.p === 'string' && typeof parsed.i === 'string') {
      return { position: parsed.p, cut: parsed.c === true, id: parsed.i };
    }
    return null;
  } catch {
    return null;
  }
}

/** The page asked for, out of one item more than it: that one only tells that there is a next page. */
function pageOf<T extends { id: string; position: string }>(rows: T[], limit: number): { items: T[]; nextCursor: string | null } {
  const items = rows.slice(0, limit);
  const last = items[items.length - 1];
  return { items, nextCursor: rows.length > limit ? encodeCursor(last) : null };
}

export function requireScope(scope: ApiTokenScope) {
  return async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (!req.tokenId || !req.tokenWorkspaceId || !req.tokenScopes) {
      v1Error(reply, req, 401, 'invalid_token', 'Invalid API token.');
      return;
    }
    if (!req.tokenScopes.includes(scope)) {
      v1Error(reply, req, 403, 'insufficient_scope', `Token requires the '${scope}' scope.`);
      return;
    }
    if (!isScopeAllowedForRole(req.tokenRole ?? null, scope)) {
      v1Error(
        reply,
        req,
        403,
        'forbidden',
        'Token owner’s current workspace role does not allow this action.',
      );
      return;
    }
  };
}

const listPagesQuerySchema = z.object({
  parentId: z.string().min(1).optional(),
  limit: z.preprocess(
    (v) => (v === undefined ? 50 : typeof v === 'string' && v.trim() === '' ? NaN : Number(v)),
    z.number().int().min(1).max(100),
  ),
  cursor: z.string().min(1).max(512).optional(),
});

const listBlocksQuerySchema = z.object({
  limit: z.preprocess(
    (v) => (v === undefined ? 50 : typeof v === 'string' && v.trim() === '' ? NaN : Number(v)),
    z.number().int().min(1).max(100),
  ),
  cursor: z.string().min(1).max(512).optional(),
});

const createPageBodySchema = z.object({
  title: z.string().max(500).optional(),
  parentId: z.string().min(1).nullable().optional(),
  icon: z.string().max(16).nullable().optional(),
});

const updatePageBodySchema = z.object({
  title: z.string().max(500).optional(),
  icon: z.string().max(16).nullable().optional(),
});

export const documentInputSchema = z.union([z.record(z.string(), z.unknown()), z.string()]);

/** A document object is size-checked iteratively first: JSON.stringify of a very deep one overflows the stack. */
export function documentToString(doc: z.infer<typeof documentInputSchema>): string {
  if (typeof doc === 'string') return doc;
  assertDocWithinLimits(doc);
  return JSON.stringify(doc);
}

const putContentBodySchema = z.object({
  document: documentInputSchema,
  baseVersion: z.number().int().min(1).optional(),
  force: z.boolean().optional(),
});

export const headingRefSchema = z
  .object({
    text: z.string().min(1).max(500),
    level: z.number().int().min(1).max(4).optional(),
    occurrence: z.number().int().min(0).max(1000).optional(),
  })
  .strict();

// Top-level block nodes only. Each node still goes through the document sanitiser when saved.
export const contentNodesSchema = z
  .array(z.record(z.string(), z.unknown()).refine((n) => typeof n.type === 'string', 'node needs a string type'))
  .max(2000);

export const patchContentBodySchema = z.union([
  z
    .object({
      op: z.literal('replace_section'),
      heading: headingRefSchema,
      until: headingRefSchema.optional(),
      content: contentNodesSchema,
      baseVersion: z.number().int().min(0).optional(),
    })
    .strict(),
  z
    .object({
      op: z.literal('insert_after'),
      afterIndex: z.number().int().min(-1).optional(),
      afterHeading: headingRefSchema.optional(),
      content: contentNodesSchema,
      baseVersion: z.number().int().min(0).optional(),
    })
    .strict(),
]);
export type PatchContentBody = z.infer<typeof patchContentBodySchema>;

/**
 * A page as a /v1 key may see it: searchText is the page body as plain text, so it is content and needs blocks:read, the
 * scope that gates GET /v1/pages/:id/content. Without it the page goes out without searchText (audit run-6).
 */
function v1PageView<T extends { searchText: string }>(page: T, scopes: readonly string[]): Omit<T, 'searchText'> {
  if (scopes.includes('blocks:read')) return page;
  const { searchText: _omitted, ...rest } = page;
  return rest;
}

/** Validate a partial-edit body. Shared by PATCH /v1/pages/:id/content and the MCP edit_page_section tool. */
export function parsePatchContentBody(raw: unknown): { ok: true; body: PatchContentBody } | { ok: false; message: string } {
  const parsed = patchContentBodySchema.safeParse(raw);
  if (!parsed.success) return { ok: false, message: 'Invalid request body.' };
  const body = parsed.data;
  // Refused before any anchor is looked at: an empty edit changes nothing, so its only effect would be to tell the
  // caller whether the anchor exists (a probe for a key that may not read the page).
  if (body.content.length === 0) return { ok: false, message: 'content must hold at least one block.' };
  if (body.op === 'insert_after' && body.afterIndex !== undefined && body.afterHeading !== undefined) {
    return { ok: false, message: 'Pass afterIndex or afterHeading, not both.' };
  }
  return { ok: true, body };
}

/** Code of the one answer a write-only caller gets for a write that would need it to read first. */
export const READ_SCOPE_REQUIRED = 'read_scope_required';
export const READ_EDIT_MESSAGE = 'This edit needs blocks:read.';

/**
 * Whether the edit is placed by the page's content: a heading, an index into the body, or a section. A caller that may
 * not read the page may only insert at its start (afterIndex -1) or its end (no anchor): whether any other anchor
 * applies (the heading is there, the index is in range) would describe the page, so such an edit is refused, with one
 * answer, before the page is read.
 */
export function editNeedsPageRead(body: PatchContentBody): boolean {
  if (body.op === 'replace_section') return true;
  return body.afterHeading !== undefined || (body.afterIndex !== undefined && body.afterIndex >= 0);
}

/**
 * The edit a partial-edit body describes, for blocks.editPageDoc. Size-checks the new nodes first (InvalidDocumentError).
 * Shared by PATCH /v1/pages/:id/content and the MCP edit_page_section tool, so both edit a page the same way.
 */
export function buildPageContentEdit(body: PatchContentBody): (doc: DocNode) => DocNode {
  const nodes = body.content as unknown as DocNode[];
  assertDocWithinLimits(nodes);
  return (doc) => {
    if (body.op === 'replace_section') return replaceSection(doc, body.heading, body.until, nodes);
    let anchor: InsertAnchor = null;
    if (body.afterIndex !== undefined) anchor = { afterIndex: body.afterIndex };
    else if (body.afterHeading !== undefined) anchor = { afterHeading: body.afterHeading };
    return insertAfter(doc, anchor, nodes);
  };
}

/**
 * Create a row, and when `docString` is given its page body in the same transaction (all or nothing; the body is part
 * of the idempotency fingerprint). Mention emails from the body go out after commit. Shared by
 * POST /v1/databases/:id/rows and the MCP create_row tool.
 */
export async function createRowWithBody(
  userId: string,
  databaseId: string,
  input: { title?: string; icon?: string | null; values?: Record<string, unknown> } & RowWriteOnlyInput,
  idempotencyKey: string | undefined,
  auditCtx: { ip: string | null; requestId: string | null; tokenId: string; onReplay?: () => void },
  docString: string | undefined,
) {
  const bodySink: BlockWriteSink = { mentionPlan: null };
  const created = await dbs.createRow(
    userId,
    databaseId,
    input,
    idempotencyKey,
    auditCtx,
    docString === undefined
      ? undefined
      : {
          fingerprint: docString,
          write: async (tx, rowPageId) => {
            await blocks.createBlockInTx(tx, userId, rowPageId, { type: 'doc', content: docString }, auditCtx, bodySink);
          },
        },
  );
  if (bodySink.mentionPlan) await sendDocMentionEmails(bodySink.mentionPlan);
  return created;
}

/**
 * Row values keyed by property id or name, for dbs.createRow / dbs.updateRow. A caller that may read the schema gets
 * resolveValuesKeysToIds and its errors; one that may not gets resolveValuesForWriteOnly (a name is never refused) and
 * its values as sent for the idempotency fingerprint. Shared by the REST row routes and the MCP row tools.
 */
export function resolveRowValues(
  values: Record<string, unknown> | undefined,
  properties: readonly MinimalProperty[],
  opts: { omittedPropIds?: ReadonlySet<string>; isPageScoped?: boolean },
  canReadSchema: boolean,
): { values?: Record<string, unknown> } & RowWriteOnlyInput {
  if (!values) return {};
  if (canReadSchema) return { values: resolveValuesKeysToIds(values, properties, opts) };
  const r = resolveValuesForWriteOnly(values, properties, opts);
  return { values: r.values, skipInvalidPropIds: r.skipInvalid, sentValues: values };
}

// Public API additions on top of the shared schemas: a page body on row create, and an opt-in version check on row update.
const v1CreateRowSchema = createRowSchema.extend({ document: documentInputSchema.optional() });
const v1UpdateRowSchema = updateRowSchema.extend({
  expectedUpdatedAt: z.string().datetime({ offset: true }).optional(),
  expectedVersion: z.number().int().min(0).max(2_147_483_647).optional(),
});
export const renamePropertySchema = z.object({ name: z.string().trim().min(1).max(100) }).strict();

const searchQuerySchema = z.object({
  q: z
    .string()
    .transform((s) => s.trim())
    .pipe(z.string().min(1).max(100)),
  limit: z.preprocess(
    (v) => (v === undefined ? 20 : typeof v === 'string' && v.trim() === '' ? NaN : Number(v)),
    z.number().int().min(1).max(100),
  ),
});

const queryDatabaseBodySchema = z
  .object({
    filter: z.unknown().optional(),
    sorts: z.array(z.unknown()).max(MAX_SORT_FIELDS).optional(),
    limit: z.number().int().min(1).max(100).default(DEFAULT_ROWS_LIMIT),
    cursor: z.string().min(1).max(2048).optional(),
  })
  .strict();


function parseV1IdempotencyHeader(
  req: FastifyRequest,
): { ok: true; key?: string } | { ok: false; error: string } {
  const raw = req.headers['idempotency-key'];
  if (raw === undefined) return { ok: true };
  const parsed = idempotencyKeySchema.safeParse(raw);
  if (!parsed.success) return { ok: false, error: 'Invalid Idempotency-Key header (1..64 chars).' };
  return { ok: true, key: parsed.data };
}

// One strict token-attributed audit row is written by the service inside the mutation's own
// transaction (record_token_audit_log); the service must NOT also write a user-attributed row.
function v1AuditCtx(req: FastifyRequest): { ip: string | null; requestId: string | null; tokenId: string; onReplay: () => void } {
  // requestId is always set: the request-context onRequest hook (registered before v1Routes in app.ts) assigns every request one.
  const ctx = { ip: getClientIp(req), requestId: req.requestId, tokenId: req.tokenId! };
  return { ...ctx, onReplay: () => markIdempotentReplay(req) };
}

function v1RateLimitKey(req: FastifyRequest): string {
  const auth = req.headers.authorization;
  if (auth && auth.startsWith('Bearer ')) {
    const raw = auth.slice('Bearer '.length);
    if (isApiTokenFormat(raw)) {
      return `pat:${hashApiToken(raw).slice(0, 16)}`;
    }
  }
  return `ip:${getClientIp(req)}`;
}

export function buildV1RateLimitConfig(rateLimitMax?: number) {
  const maxPerToken = rateLimitMax != null ? Math.min(V1_RATE_LIMIT_MAX, rateLimitMax) : V1_RATE_LIMIT_MAX;
  return {
    rateLimit: {
      max: maxPerToken,
      timeWindow: V1_RATE_LIMIT_WINDOW,
      keyGenerator: v1RateLimitKey,
      errorResponseBuilder: (req: FastifyRequest) => ({
        statusCode: 429,
        message: 'Rate limit exceeded.',
        error: {
          code: 'rate_limited',
          message: 'Rate limit exceeded.',
          requestId: req.requestId,
        },
      }),
    },
  };
}

export async function v1Routes(app: FastifyInstance, opts: V1RouteOptions = {}): Promise<void> {
  const v1RateLimitConfig = buildV1RateLimitConfig(opts.rateLimitMax);

  // Public OpenAPI 3.1 specification (no auth required).
  app.get('/v1/openapi.json', async () => buildOpenApiDocument());

  app.get(
    '/v1/me',
    { config: v1RateLimitConfig, preHandler: [requireAuth, requireScope('workspace:read')] },
    async (req, reply) => {
      try {
        return await getTokenMe(req.userId!, req.tokenId!, req.tokenWorkspaceId!);
      } catch (e) {
        if (e instanceof NotFoundError) {
          return v1Error(reply, req, 401, 'invalid_token', 'Invalid API token.');
        }
        throw e;
      }
    },
  );

  app.get(
    '/v1/pages',
    { config: v1RateLimitConfig, preHandler: [requireAuth, requireScope('pages:read')] },
    async (req, reply) => {
      const parsed = listPagesQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        return v1Error(reply, req, 400, 'invalid_input', 'Invalid query parameters.');
      }
      let cursor: ListCursor | null = null;
      if (parsed.data.cursor) {
        cursor = decodeCursor(parsed.data.cursor);
        if (!cursor) {
          return v1Error(reply, req, 400, 'invalid_input', 'Invalid pagination cursor.');
        }
      }
      try {
        const rows = await pages.listPages(
          req.userId!,
          req.tokenWorkspaceId!,
          parsed.data.parentId ?? null,
          undefined,
          false,
          undefined,
          { take: parsed.data.limit + 1, cursor },
        );
        const result = pageOf(rows, parsed.data.limit);
        return { ...result, items: result.items.map((r) => v1PageView(r, req.tokenScopes!)) };
      } catch (e) {
        if (e instanceof NotFoundError) {
          return v1Error(reply, req, 404, 'not_found', 'Workspace not found.');
        }
        throw e;
      }
    },
  );

  app.get(
    '/v1/pages/:id',
    { config: v1RateLimitConfig, preHandler: [requireAuth, requireScope('pages:read')] },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      try {
        const page = await pages.getPageWithText(req.userId!, id);
        if (page.workspaceId !== req.tokenWorkspaceId) {
          return v1Error(reply, req, 404, 'not_found', 'Page not found.');
        }
        return { page: v1PageView(page, req.tokenScopes!) };
      } catch (e) {
        if (e instanceof NotFoundError) {
          return v1Error(reply, req, 404, 'not_found', 'Page not found.');
        }
        throw e;
      }
    },
  );

  app.post(
    '/v1/pages',
    { config: v1RateLimitConfig, preHandler: [requireAuth, requireScope('pages:write')] },
    async (req, reply) => {
      const idem = parseV1IdempotencyHeader(req);
      if (!idem.ok) {
        return v1Error(reply, req, 400, 'invalid_input', idem.error);
      }
      const parsed = createPageBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return v1Error(reply, req, 400, 'invalid_input', 'Invalid request body.');
      }
      try {
        if (parsed.data.parentId) {
          const parent = await pages.getPage(req.userId!, parsed.data.parentId);
          if (parent.workspaceId !== req.tokenWorkspaceId) {
            return v1Error(reply, req, 404, 'not_found', 'Parent page not found.');
          }
        }
        const page = await pages.createPage(req.userId!, req.tokenWorkspaceId!, parsed.data, v1AuditCtx(req), idem.key);
        // Without pages:read only the new page's identity: an idempotent replay returns the page as it is now, and its
        // title and body text (searchText) may have been changed since by people the key may not read.
        if (!req.tokenScopes!.includes('pages:read')) {
          return reply.status(201).send({ page: { id: page.id, parentId: page.parentId, updatedAt: page.updatedAt } });
        }
        return reply.status(201).send({ page: v1PageView(page, req.tokenScopes!) });
      } catch (e) {
        if (e instanceof NotFoundError) {
          return v1Error(reply, req, 404, 'not_found', 'Resource not found.');
        }
        if (e instanceof DbConflictError) {
          return v1Error(reply, req, 409, 'conflict', e.message);
        }
        if (e instanceof ForbiddenError) {
          return v1Error(reply, req, 403, 'forbidden', 'Forbidden.');
        }
        throw e;
      }
    },
  );

  app.patch(
    '/v1/pages/:id',
    { config: v1RateLimitConfig, preHandler: [requireAuth, requireScope('pages:write')] },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const parsed = updatePageBodySchema.safeParse(req.body);
      if (!parsed.success) {
        return v1Error(reply, req, 400, 'invalid_input', 'Invalid request body.');
      }
      try {
        const existing = await pages.getPage(req.userId!, id);
        if (existing.workspaceId !== req.tokenWorkspaceId) {
          return v1Error(reply, req, 404, 'not_found', 'Page not found.');
        }
        const canRead = req.tokenScopes!.includes('pages:read');
        // Without pages:read a title or icon equal to the stored one is recorded like a change: the write must not tell the
        // key its guess matched the page.
        const page = await pages.updatePage(req.userId!, id, parsed.data, v1AuditCtx(req), { alwaysWrite: !canRead });
        // Without pages:read only id and updatedAt: an empty update would otherwise read the title and body text back.
        if (!canRead) {
          return { page: { id: page.id, updatedAt: page.updatedAt } };
        }
        return { page: v1PageView(page, req.tokenScopes!) };
      } catch (e) {
        if (e instanceof NotFoundError) {
          return v1Error(reply, req, 404, 'not_found', 'Page not found.');
        }
        if (e instanceof ForbiddenError) {
          return v1Error(reply, req, 403, 'forbidden', 'Forbidden.');
        }
        throw e;
      }
    },
  );

  app.get(
    '/v1/pages/:id/blocks',
    { config: v1RateLimitConfig, preHandler: [requireAuth, requireScope('blocks:read')] },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const parsed = listBlocksQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        return v1Error(reply, req, 400, 'invalid_input', 'Invalid query parameters.');
      }
      let cursor: ListCursor | null = null;
      if (parsed.data.cursor) {
        cursor = decodeCursor(parsed.data.cursor);
        if (!cursor) {
          return v1Error(reply, req, 400, 'invalid_input', 'Invalid pagination cursor.');
        }
      }
      try {
        const page = await pages.getPage(req.userId!, id);
        if (page.workspaceId !== req.tokenWorkspaceId) {
          return v1Error(reply, req, 404, 'not_found', 'Page not found.');
        }
        return pageOf(await blocks.listBlocks(req.userId!, id, { part: { take: parsed.data.limit + 1, cursor } }), parsed.data.limit);
      } catch (e) {
        if (e instanceof NotFoundError) {
          return v1Error(reply, req, 404, 'not_found', 'Page not found.');
        }
        throw e;
      }
    },
  );

  app.put(
    '/v1/pages/:id/content',
    { config: v1RateLimitConfig, ...wholePageOfCaller, preHandler: [requireAuth, requireScope('blocks:write')] },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const parsed = putContentBodySchema.safeParse(req.body);
      if (!parsed.success) {
        return v1Error(reply, req, 400, 'invalid_input', 'Invalid request body.');
      }

      try {
        const docString = documentToString(parsed.data.document);
        const page = await pages.getPage(req.userId!, id);
        if (page.workspaceId !== req.tokenWorkspaceId) {
          return v1Error(reply, req, 404, 'not_found', 'Page not found.');
        }

        const update = async () => {
          const docBlock = (await blocks.listBlocks(req.userId!, id)).find((b) => b.type === 'doc');
          if (!docBlock) return null;
          return blocks.updateBlock(req.userId!, docBlock.id, {
            type: 'doc',
            content: docString,
            baseVersion: parsed.data.baseVersion,
            force: parsed.data.force,
            // Without blocks:read the same document is written like a new one: a version, history and audit either way,
            // so the write does not tell the key its guess matched the page.
            alwaysWrite: !req.tokenScopes!.includes('blocks:read'),
          }, v1AuditCtx(req));
        };
        let saved = await update();
        if (!saved) {
          if (parsed.data.baseVersion !== undefined && !parsed.data.force) {
            return v1Error(reply, req, 409, 'conflict', 'Document version conflict.', {
              currentVersion: 0,
              updatedAt: null,
            });
          }
          try {
            saved = await blocks.createBlock(req.userId!, id, {
              type: 'doc',
              content: docString,
            }, v1AuditCtx(req));
          } catch (e) {
            // Someone has the page open and their first words were saved as its document: this write replaces that one.
            if (!(e instanceof ConflictError) || !(saved = await update())) throw e;
          }
        }

        // As PATCH: without blocks:read only the mutation metadata, never the saved document.
        if (!req.tokenScopes!.includes('blocks:read')) {
          return { block: { id: saved.id, pageId: saved.pageId, version: saved.version, updatedAt: saved.updatedAt } };
        }
        return { block: saved };
      } catch (e) {
        if (e instanceof NotFoundError) {
          return v1Error(reply, req, 404, 'not_found', 'Page not found.');
        }
        if (e instanceof ForbiddenError) {
          return v1Error(reply, req, 403, 'forbidden', 'Forbidden.');
        }
        if (e instanceof ConflictError) {
          return v1Error(reply, req, 409, 'conflict', 'Document version conflict.', {
            currentVersion: e.currentVersion,
            updatedAt: e.updatedAt.toISOString(),
          });
        }
        if (e instanceof InvalidDocumentError) {
          return v1Error(reply, req, 400, 'invalid_document', e.message);
        }
        if (e instanceof LiveEditsNotSavedError) return liveEditsNotSaved(reply, req, e);
        throw e;
      }
    },
  );

  // Partial edits of a page body: replace the content under a heading, or insert blocks after an anchor. Same scope,
  // role, lock, sanitising, version history and audit as PUT; baseVersion is the same opt-in check (409 on mismatch).
  app.patch(
    '/v1/pages/:id/content',
    { config: v1RateLimitConfig, ...wholePageOfCaller, preHandler: [requireAuth, requireScope('blocks:write')] },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const parsed = parsePatchContentBody(req.body);
      if (!parsed.ok) {
        return v1Error(reply, req, 400, 'invalid_input', parsed.message);
      }
      const body = parsed.body;
      const canRead = req.tokenScopes!.includes('blocks:read');
      // Before the page is read: the same answer for a page that exists or not, with the anchor or without it.
      if (!canRead && editNeedsPageRead(body)) {
        return v1Error(reply, req, 403, READ_SCOPE_REQUIRED, READ_EDIT_MESSAGE);
      }
      try {
        const edit = buildPageContentEdit(body);
        const page = await pages.getPage(req.userId!, id);
        if (page.workspaceId !== req.tokenWorkspaceId) {
          return v1Error(reply, req, 404, 'not_found', 'Page not found.');
        }
        const saved = await blocks.editPageDoc(
          req.userId!,
          id,
          edit,
          { baseVersion: body.baseVersion, alwaysWrite: !canRead },
          v1AuditCtx(req),
        );
        // A write must not hand back more than the key may read: without blocks:read only the mutation metadata
        // returns, never the resulting document (an empty insert would otherwise read the whole page).
        if (!canRead) {
          return { block: { id: saved.id, pageId: saved.pageId, version: saved.version, updatedAt: saved.updatedAt } };
        }
        return { block: saved };
      } catch (e) {
        if (e instanceof NotFoundError) {
          return v1Error(reply, req, 404, 'not_found', 'Page not found.');
        }
        if (e instanceof ForbiddenError) {
          return v1Error(reply, req, 403, 'forbidden', 'Forbidden.');
        }
        if (e instanceof ConflictError) {
          return v1Error(reply, req, 409, 'conflict', 'Document version conflict.', {
            currentVersion: e.currentVersion,
            updatedAt: e.updatedAt.toISOString(),
          });
        }
        if (e instanceof InvalidDocumentError) {
          return v1Error(reply, req, 400, 'invalid_document', e.message);
        }
        if (e instanceof DocEditError) {
          // Only a key that may read the page gets here: a write-only key's start and end inserts cannot miss.
          const f = docEditFailure(e);
          return v1Error(reply, req, f.status, f.code, f.message);
        }
        if (e instanceof LiveEditsNotSavedError) return liveEditsNotSaved(reply, req, e);
        throw e;
      }
    },
  );

  app.get(
    '/v1/search',
    { config: v1RateLimitConfig, preHandler: [requireAuth, requireScope('search:read')] },
    async (req, reply) => {
      const parsed = searchQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        return v1Error(reply, req, 400, 'invalid_input', 'Invalid search query.');
      }
      try {
        const items = await searchWorkspace(
          req.userId!,
          req.tokenWorkspaceId!,
          parsed.data.q,
          parsed.data.limit,
        );
        return { items };
      } catch (e) {
        if (e instanceof NotFoundError) {
          return v1Error(reply, req, 404, 'not_found', 'Workspace not found.');
        }
        throw e;
      }
    },
  );

  app.get(
    '/v1/databases',
    { config: v1RateLimitConfig, preHandler: [requireAuth, requireScope('databases:read')] },
    async (req, reply) => {
      try {
        const rows = await dbs.listDatabases(req.userId!, req.tokenWorkspaceId!);
        return {
          items: rows.map((d) => ({
            id: d.id,
            pageId: d.pageId,
            name: d.name,
            icon: d.icon,
          })),
        };
      } catch (e) {
        if (e instanceof NotFoundError) {
          return v1Error(reply, req, 404, 'not_found', 'Workspace not found.');
        }
        throw e;
      }
    },
  );

  app.post(
    '/v1/databases',
    { config: v1RateLimitConfig, preHandler: [requireAuth, requireScope('databases:write')] },
    async (req, reply) => {
      const idem = parseV1IdempotencyHeader(req);
      if (!idem.ok) {
        return v1Error(reply, req, 400, 'invalid_input', idem.error);
      }
      const parsed = createDatabaseSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return v1Error(reply, req, 400, 'invalid_input', 'Invalid request body.');
      }
      try {
        const created = await dbs.createDatabase(
          req.userId!,
          req.tokenWorkspaceId!,
          parsed.data,
          idem.key,
          v1AuditCtx(req),
        );
        // Without databases:read only the new database's identity: an idempotent replay returns the database as it is
        // now, whose name and properties others may have changed since.
        if (!req.tokenScopes!.includes('databases:read')) {
          return reply.status(201).send({ database: { id: created.id, pageId: created.pageId } });
        }
        return reply.status(201).send({
          database: {
            id: created.id,
            pageId: created.pageId,
            name: created.name,
            icon: created.icon,
            properties: (created.properties as Array<{ id: string; name: string; type: string; config: unknown }>).map((p) => ({
              id: p.id,
              name: p.name,
              type: p.type,
              config: p.config,
            })),
          },
        });
      } catch (e) {
        if (e instanceof NotFoundError) {
          return v1Error(reply, req, 404, 'not_found', 'Workspace or parent page not found.');
        }
        if (e instanceof BadRequestError) {
          return v1Error(reply, req, 400, 'invalid_input', e.message);
        }
        if (e instanceof DbConflictError) {
          return v1Error(reply, req, 409, 'conflict', e.message);
        }
        if (e instanceof ForbiddenError) {
          return v1Error(reply, req, 403, 'forbidden', 'Forbidden.');
        }
        throw e;
      }
    },
  );

  app.get(
    '/v1/databases/:id',
    { config: v1RateLimitConfig, preHandler: [requireAuth, requireScope('databases:read')] },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      try {
        const db = await dbs.getDatabase(req.userId!, id);
        if (db.workspaceId !== req.tokenWorkspaceId) {
          return v1Error(reply, req, 404, 'not_found', 'Database not found.');
        }
        const conn = getRequestConnection(req);
        const omittedPropIds = await getOmittedPropIdsForConnection(req.userId!, conn, db.properties);
        return {
          database: {
            id: db.id,
            pageId: db.pageId,
            name: db.name,
            icon: db.icon,
            properties: db.properties
              .filter((p) => !omittedPropIds?.has(p.id))
              .map((p) => ({
                id: p.id,
                name: p.name,
                type: p.type,
                config: p.config,
              })),
          },
        };
      } catch (e) {
        if (e instanceof NotFoundError) {
          return v1Error(reply, req, 404, 'not_found', 'Database not found.');
        }
        throw e;
      }
    },
  );

  app.post(
    '/v1/databases/:id/query',
    { config: v1RateLimitConfig, preHandler: [requireAuth, requireScope('databases:read')] },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const parsed = queryDatabaseBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return v1Error(reply, req, 400, 'invalid_input', 'Invalid query body.');
      }
      try {
        const db = await dbs.getDatabase(req.userId!, id);
        if (db.workspaceId !== req.tokenWorkspaceId) {
          return v1Error(reply, req, 404, 'not_found', 'Database not found.');
        }
        const conn = getRequestConnection(req);
        const omittedPropIds = await getOmittedPropIdsForConnection(req.userId!, conn, db.properties);
        const { filter, sorts } = resolveFilterAndSorts(
          parsed.data.filter,
          parsed.data.sorts,
          db.properties,
          omittedPropIds,
        );
        const result = await dbs.listRows(req.userId!, id, {
          limit: parsed.data.limit,
          cursor: parsed.data.cursor,
          sort: sorts,
          filter,
        });
        return {
          items: result.items.map((r) => formatV1Row(r, db.properties, omittedPropIds)),
          nextCursor: result.nextCursor,
        };
      } catch (e) {
        if (e instanceof NotFoundError) {
          return v1Error(reply, req, 404, 'not_found', 'Database not found.');
        }
        if (e instanceof BadRequestError) {
          return v1Error(reply, req, 400, 'invalid_input', e.message);
        }
        if (e instanceof RowQueryStoppedError) {
          return v1Error(reply.header('retry-after', '5'), req, 503, 'unavailable', e.message);
        }
        if (e instanceof ConnectionScopeError) {
          return v1Error(reply, req, 403, 'out_of_scope', e.message);
        }
        if (e instanceof ForbiddenError) {
          return v1Error(reply, req, 403, 'forbidden', 'Forbidden.');
        }
        throw e;
      }
    },
  );

  app.post(
    '/v1/databases/:id/rows',
    { config: v1RateLimitConfig, ...wholePageOfCaller, preHandler: [requireAuth, requireScope('databases:write')] },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const idem = parseV1IdempotencyHeader(req);
      if (!idem.ok) {
        return v1Error(reply, req, 400, 'invalid_input', idem.error);
      }
      const parsed = v1CreateRowSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return v1Error(reply, req, 400, 'invalid_input', 'Invalid request body.');
      }
      const { document, ...rowInput } = parsed.data;
      try {
        const db = await dbs.getDatabase(req.userId!, id);
        if (db.workspaceId !== req.tokenWorkspaceId) {
          return v1Error(reply, req, 404, 'not_found', 'Database not found.');
        }
        const conn = getRequestConnection(req);
        const omittedPropIds = await getOmittedPropIdsForConnection(req.userId!, conn, db.properties);
        const rowValues = resolveRowValues(
          rowInput.values,
          db.properties,
          { omittedPropIds, isPageScoped: conn?.scope === 'pages' },
          req.tokenScopes!.includes('databases:read'),
        );
        const docString = document === undefined ? undefined : documentToString(document);
        const created = await createRowWithBody(
          req.userId!,
          id,
          { ...rowInput, ...rowValues },
          idem.key,
          v1AuditCtx(req),
          docString,
        );
        // A write hands back no more than the key may read: without databases:read only the row metadata (an idempotent
        // replay goes through here too, so it answers the same shape).
        if (!req.tokenScopes!.includes('databases:read')) {
          return reply.status(201).send({ row: formatV1RowWriteResult(created) });
        }
        return reply.status(201).send({ row: formatV1Row(created, db.properties, omittedPropIds) });
      } catch (e) {
        if (e instanceof NotFoundError) {
          return v1Error(reply, req, 404, 'not_found', 'Database not found.');
        }
        if (e instanceof ConnectionScopeError) {
          return v1Error(reply, req, 403, 'out_of_scope', e.message);
        }
        if (e instanceof CellValueError && !req.tokenScopes!.includes('databases:read')) {
          return v1Error(reply, req, 400, 'invalid_input', CellValueError.CONTENT_FREE_MESSAGE);
        }
        if (e instanceof BadRequestError) {
          return v1Error(reply, req, 400, 'invalid_input', e.message);
        }
        if (e instanceof DbConflictError) {
          return v1Error(reply, req, 409, 'conflict', e.message);
        }
        if (e instanceof InvalidDocumentError) {
          return v1Error(reply, req, 400, 'invalid_document', e.message);
        }
        if (e instanceof ForbiddenError) {
          return v1Error(reply, req, 403, 'forbidden', 'Forbidden.');
        }
        throw e;
      }
    },
  );

  app.post(
    '/v1/databases/:id/properties',
    { config: v1RateLimitConfig, preHandler: [requireAuth, requireScope('databases:write')] },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const canRead = req.tokenScopes!.includes('databases:read');
      // A formula names other properties, and whether it is accepted tells which names exist and their types: refused
      // to a key that may not read the schema, before anything is read.
      if (!canRead && (req.body as { type?: unknown } | undefined)?.type === 'formula') {
        return v1Error(reply, req, 403, READ_SCOPE_REQUIRED, 'A formula property needs databases:read.');
      }
      try {
        const db = await dbs.getDatabase(req.userId!, id);
        if (db.workspaceId !== req.tokenWorkspaceId) {
          return v1Error(reply, req, 404, 'not_found', 'Database not found.');
        }
        const parsed = createPropertySchema.safeParse(req.body ?? {});
        if (!parsed.success) {
          return v1Error(reply, req, 400, 'invalid_input', 'Invalid request body.');
        }
        const conn = getRequestConnection(req);
        assertPropertyTypeAllowedForConnection(conn, parsed.data.type);
        // Without databases:read a taken name is stored numbered ("Name 2") rather than refused, and the answer names no
        // name, so a taken and a free name answer alike; position and the stored config describe the schema.
        const prop = await dbs.createProperty(req.userId!, id, parsed.data, v1AuditCtx(req), { numberTakenNames: !canRead });
        if (!canRead) {
          return reply.status(201).send({ property: { id: prop.id, databaseId: prop.databaseId, type: prop.type } });
        }
        return reply.status(201).send({
          property: {
            id: prop.id,
            databaseId: prop.databaseId,
            name: prop.name,
            type: prop.type,
            config: prop.config,
            position: prop.position,
            createdAt: prop.createdAt,
          },
        });
      } catch (e) {
        if (e instanceof DatabaseLockedError) {
          return v1Error(reply, req, 423, 'locked', e.message);
        }
        if (e instanceof NotFoundError) {
          return v1Error(reply, req, 404, 'not_found', 'Database not found.');
        }
        if (e instanceof ConnectionScopeError) {
          return v1Error(reply, req, 403, 'out_of_scope', e.message);
        }
        if (e instanceof BadRequestError) {
          return v1Error(reply, req, 400, 'invalid_input', e.message);
        }
        if (e instanceof DbConflictError) {
          return v1Error(reply, req, 409, 'conflict', e.message);
        }
        if (e instanceof ForbiddenError) {
          return v1Error(reply, req, 403, 'forbidden', 'Forbidden.');
        }
        throw e;
      }
    },
  );

  app.patch(
    '/v1/databases/:id/properties/:propId',
    { config: v1RateLimitConfig, preHandler: [requireAuth, requireScope('databases:write')] },
    async (req, reply) => {
      const { id, propId } = req.params as { id: string; propId: string };
      // A rename is refused while a formula reads the property, and a taken name is refused: both describe the schema.
      // A key that may not read it gets one answer for every rename, before anything is read.
      if (!req.tokenScopes!.includes('databases:read')) {
        return v1Error(reply, req, 403, READ_SCOPE_REQUIRED, 'Renaming a property needs databases:read.');
      }
      try {
        const db = await dbs.getDatabase(req.userId!, id);
        if (db.workspaceId !== req.tokenWorkspaceId) {
          return v1Error(reply, req, 404, 'not_found', 'Database not found.');
        }
        const parsed = renamePropertySchema.safeParse(req.body ?? {});
        if (!parsed.success) {
          return v1Error(reply, req, 400, 'invalid_input', 'Invalid request body.');
        }
        const prop = await dbs.updateProperty(req.userId!, id, propId, { name: parsed.data.name }, v1AuditCtx(req));
        return {
          property: {
            id: prop.id,
            databaseId: prop.databaseId,
            name: prop.name,
            type: prop.type,
            config: prop.config,
            position: prop.position,
            createdAt: prop.createdAt,
          },
        };
      } catch (e) {
        if (e instanceof DatabaseLockedError) {
          return v1Error(reply, req, 423, 'locked', e.message);
        }
        if (e instanceof NotFoundError) {
          return v1Error(reply, req, 404, 'not_found', 'Property not found.');
        }
        if (e instanceof BadRequestError) {
          return v1Error(reply, req, 400, 'invalid_input', e.message);
        }
        if (e instanceof DbConflictError) {
          return v1Error(reply, req, 409, 'conflict', e.message);
        }
        if (e instanceof ForbiddenError) {
          return v1Error(reply, req, 403, 'forbidden', 'Forbidden.');
        }
        throw e;
      }
    },
  );

  app.get(
    '/v1/rows/:id',
    { config: v1RateLimitConfig, preHandler: [requireAuth, requireScope('databases:read')] },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      try {
        const row = await dbs.getRow(req.userId!, id);
        if (row.workspaceId !== req.tokenWorkspaceId) {
          return v1Error(reply, req, 404, 'not_found', 'Row not found.');
        }
        const db = await dbs.getDatabase(req.userId!, row.databaseId);
        const conn = getRequestConnection(req);
        const omittedPropIds = await getOmittedPropIdsForConnection(req.userId!, conn, db.properties);
        return { row: formatV1Row(row, db.properties, omittedPropIds) };
      } catch (e) {
        if (e instanceof NotFoundError) {
          return v1Error(reply, req, 404, 'not_found', 'Row not found.');
        }
        throw e;
      }
    },
  );

  app.patch(
    '/v1/rows/:id',
    { config: v1RateLimitConfig, preHandler: [requireAuth, requireScope('databases:write')] },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const parsed = v1UpdateRowSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return v1Error(reply, req, 400, 'invalid_input', 'Invalid request body.');
      }
      try {
        const existing = await dbs.getRow(req.userId!, id);
        if (existing.workspaceId !== req.tokenWorkspaceId) {
          return v1Error(reply, req, 404, 'not_found', 'Row not found.');
        }
        const db = await dbs.getDatabase(req.userId!, existing.databaseId);
        const conn = getRequestConnection(req);
        const omittedPropIds = await getOmittedPropIdsForConnection(req.userId!, conn, db.properties);
        const { expectedUpdatedAt, expectedVersion, ...patchInput } = parsed.data;
        const { values: resolvedValues, skipInvalidPropIds, sentValues } = resolveRowValues(
          patchInput.values,
          db.properties,
          { omittedPropIds, isPageScoped: conn?.scope === 'pages' },
          req.tokenScopes!.includes('databases:read'),
        );
        const updated = await dbs.updateRow(
          req.userId!,
          id,
          {
            ...patchInput,
            ...(resolvedValues ? { values: resolvedValues, skipInvalidPropIds, sentValues } : {}),
            ...(expectedUpdatedAt ? { expectedUpdatedAt: new Date(expectedUpdatedAt) } : {}),
            ...(expectedVersion !== undefined ? { expectedVersion } : {}),
          },
          v1AuditCtx(req),
        );
        // Without databases:read only the row metadata: an empty update would otherwise read every cell back.
        if (!req.tokenScopes!.includes('databases:read')) {
          return { row: formatV1RowWriteResult(updated) };
        }
        return { row: formatV1Row(updated, db.properties, omittedPropIds) };
      } catch (e) {
        if (e instanceof RowConflictError) {
          return v1Error(reply, req, 409, 'conflict', e.message, { currentUpdatedAt: e.currentUpdatedAt.toISOString(), currentVersion: e.currentVersion });
        }
        if (e instanceof NotFoundError) {
          return v1Error(reply, req, 404, 'not_found', 'Row not found.');
        }
        if (e instanceof ConnectionScopeError) {
          return v1Error(reply, req, 403, 'out_of_scope', e.message);
        }
        if (e instanceof CellValueError && !req.tokenScopes!.includes('databases:read')) {
          return v1Error(reply, req, 400, 'invalid_input', CellValueError.CONTENT_FREE_MESSAGE);
        }
        if (e instanceof BadRequestError) {
          return v1Error(reply, req, 400, 'invalid_input', e.message);
        }
        if (e instanceof ForbiddenError) {
          return v1Error(reply, req, 403, 'forbidden', 'Forbidden.');
        }
        throw e;
      }
    },
  );

  app.delete(
    '/v1/rows/:id',
    { config: v1RateLimitConfig, preHandler: [requireAuth, requireScope('databases:write')] },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      try {
        const existing = await dbs.getRow(req.userId!, id);
        if (existing.workspaceId !== req.tokenWorkspaceId) {
          return v1Error(reply, req, 404, 'not_found', 'Row not found.');
        }
        await dbs.softDeleteRow(req.userId!, id, v1AuditCtx(req));
        return { ok: true, id };
      } catch (e) {
        if (e instanceof NotFoundError) {
          return v1Error(reply, req, 404, 'not_found', 'Row not found.');
        }
        if (e instanceof ForbiddenError) {
          return v1Error(reply, req, 403, 'forbidden', 'Forbidden.');
        }
        throw e;
      }
    },
  );
}
