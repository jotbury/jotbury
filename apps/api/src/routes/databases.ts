import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  DEFAULT_ROWS_LIMIT,
  MAX_ROWS_LIMIT,
  MAX_ROW_SEARCH_LENGTH,
  bulkUpdateRowsSchema,
  computeFootersSchema,
  createDatabaseSchema,
  createPropertySchema,
  createRowSchema,
  filterAstSchema,
  idempotencyKeySchema,
  reorderPropertiesSchema,
  reorderRowsSchema,
  rowIdListSchema,
  sortSpecSchema,
  unsavedViewSchema,
  updateDatabaseSchema,
  updatePropertySchema,
  updateRowSchema,
  type FilterNode,
  type SortItem,
} from '@jotbury/shared';
import { requireAuth } from '../middleware/auth.ts';
import { byPerson, oneLimit } from '../rate-limit.ts';
import * as dbs from '../databases/service.ts';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../databases/service.ts';
import * as csv from '../databases/csv.ts';
import * as formula from '../databases/formula.ts';
import { extractFilePart } from '../images/multipart.ts';
import { parseStorableJson } from '../request-input.ts';
import { storableText } from '../storable-text.ts';
import { timeZoneOf } from '../today.ts';
import { QuotaExceededError, StorageFullError } from '../images/service.ts';
import { DatabaseLockedError } from '../databases/page-access.ts';
import { expectedTitlesSchema } from '../expected-title.ts';
import { getClientIp } from '../client-ip.ts';

function badInput(reply: FastifyReply, issues: z.ZodIssue[]) {
  return reply.status(400).send({ error: 'invalid input', issues });
}

function handleError(reply: FastifyReply, err: unknown, resource = 'resource') {
  if (err instanceof DatabaseLockedError) return reply.status(423).send({ error: err.message });
  if (err instanceof NotFoundError) return reply.status(404).send({ error: `${resource} not found` });
  if (err instanceof ForbiddenError) return reply.status(403).send({ error: 'forbidden' });
  if (err instanceof BadRequestError) return reply.status(400).send({ error: err.message });
  if (err instanceof ConflictError) return reply.status(409).send({ error: err.message });
  if (err instanceof QuotaExceededError || err instanceof StorageFullError) return reply.status(507).send({ error: err.message });
  if (err instanceof csv.PayloadTooLargeError) return reply.status(413).send({ error: err.message });
  throw err;
}

/** The web app also names the view a row is made in, for the values its filter demands, or the filter on the screen that is not saved. Not part of /v1. */
const createRowInViewSchema = createRowSchema.extend({ viewId: z.string().max(64).optional(), unsaved: unsavedViewSchema.optional() });
const renameDatabaseSchema = updateDatabaseSchema.extend({ expectedTitles: expectedTitlesSchema });
const renameRowSchema = updateRowSchema.extend({ expectedTitles: expectedTitlesSchema });

function requestMeta(req: FastifyRequest): dbs.RequestMeta {
  return {
    ip: getClientIp(req),
    requestId: req.requestId ?? null,
    timeZone: timeZoneOf(req),
  };
}

function parseIdempotencyHeader(req: FastifyRequest): { ok: true; key?: string } | { ok: false; error: string } {
  const raw = req.headers['idempotency-key'];
  if (raw === undefined) return { ok: true };
  if (Array.isArray(raw)) return { ok: false, error: 'duplicate Idempotency-Key header' };
  const parsed = idempotencyKeySchema.safeParse(raw);
  if (!parsed.success) return { ok: false, error: 'invalid Idempotency-Key header (1..64 chars)' };
  return { ok: true, key: parsed.data };
}

const rowsQuerySchema = z.object({
  limit: z.preprocess(
    (v) => (v === undefined ? DEFAULT_ROWS_LIMIT : typeof v === 'string' && v.trim() === '' ? NaN : Number(v)),
    z.number().int().min(1).max(MAX_ROWS_LIMIT),
  ),
  cursor: z.string().min(1).max(2048).optional(),
  sort: z.string().max(4096).optional(),
  filter: z.string().max(16_384).optional(),
  q: z.string().max(MAX_ROW_SEARCH_LENGTH).optional(),
  title: z.string().max(MAX_ROW_SEARCH_LENGTH).optional(),
  ids: rowIdListSchema.optional(),
});

export async function databaseRoutes(app: FastifyInstance): Promise<void> {
  // CSV import accepts a raw text/csv body (the UI posts the file text); parse it
  // as a buffer so the route can apply the byte cap. JSON bodies ({ mapping, csv })
  // are handled by the application/json parser registered in app.ts.
  app.addContentTypeParser('text/csv', { parseAs: 'buffer' }, (_req, body, done) => {
    done(null, body);
  });

  // ---- Databases ----
  app.post('/workspaces/:id/databases', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id: workspaceId } = req.params as { id: string };
    const idem = parseIdempotencyHeader(req);
    if (!idem.ok) return reply.status(400).send({ error: idem.error });

    const parsed = createDatabaseSchema.safeParse(req.body);
    if (!parsed.success) return badInput(reply, parsed.error.issues);

    try {
      return await dbs.createDatabase(req.userId!, workspaceId, parsed.data, idem.key, requestMeta(req));
    } catch (e) {
      return handleError(reply, e, 'workspace');
    }
  });

  app.get('/workspaces/:id/databases', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id: workspaceId } = req.params as { id: string };
    try {
      return await dbs.listDatabases(req.userId!, workspaceId);
    } catch (e) {
      return handleError(reply, e, 'workspace');
    }
  });

  app.get('/databases/:id', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return await dbs.getDatabase(req.userId!, id);
    } catch (e) {
      return handleError(reply, e, 'database');
    }
  });

  app.patch('/databases/:id', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = renameDatabaseSchema.safeParse(req.body);
    if (!parsed.success) return badInput(reply, parsed.error.issues);
    try {
      return await dbs.updateDatabase(req.userId!, id, parsed.data);
    } catch (e) {
      return handleError(reply, e, 'database');
    }
  });

  app.delete('/databases/:id', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return await dbs.deleteDatabase(req.userId!, id, requestMeta(req));
    } catch (e) {
      return handleError(reply, e, 'database');
    }
  });

  // ---- Properties ----
  app.post('/databases/:id/properties', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = createPropertySchema.safeParse(req.body);
    if (!parsed.success) return badInput(reply, parsed.error.issues);
    try {
      return await dbs.createProperty(req.userId!, id, parsed.data, requestMeta(req));
    } catch (e) {
      return handleError(reply, e, 'database');
    }
  });

  app.patch('/databases/:id/properties/reorder', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = reorderPropertiesSchema.safeParse(req.body);
    if (!parsed.success) return badInput(reply, parsed.error.issues);
    try {
      return await dbs.reorderProperties(req.userId!, id, parsed.data);
    } catch (e) {
      return handleError(reply, e, 'database');
    }
  });

  app.patch('/databases/:id/properties/:propId', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id, propId } = req.params as { id: string; propId: string };
    const parsed = updatePropertySchema.safeParse(req.body);
    if (!parsed.success) return badInput(reply, parsed.error.issues);
    try {
      return await dbs.updateProperty(req.userId!, id, propId, parsed.data, requestMeta(req));
    } catch (e) {
      return handleError(reply, e, 'property');
    }
  });

  app.delete('/databases/:id/properties/:propId', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id, propId } = req.params as { id: string; propId: string };
    try {
      return await dbs.deleteProperty(req.userId!, id, propId, requestMeta(req));
    } catch (e) {
      return handleError(reply, e, 'property');
    }
  });

  // ---- Rows ----
  app.post('/databases/:id/rows', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const idem = parseIdempotencyHeader(req);
    if (!idem.ok) return reply.status(400).send({ error: idem.error });

    const parsed = createRowInViewSchema.safeParse(req.body ?? {});
    if (!parsed.success) return badInput(reply, parsed.error.issues);

    try {
      return await dbs.createRow(req.userId!, id, parsed.data, idem.key, requestMeta(req));
    } catch (e) {
      return handleError(reply, e, 'database');
    }
  });

  app.get('/databases/:id/rows', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const qParsed = rowsQuerySchema.safeParse(req.query);
    if (!qParsed.success) return badInput(reply, qParsed.error.issues);

    let sort: SortItem[] | undefined;
    if (qParsed.data.sort !== undefined) {
      let rawSort: unknown;
      try {
        rawSort = parseStorableJson(qParsed.data.sort);
      } catch {
        return reply.status(400).send({ error: 'invalid sort JSON' });
      }
      const sParsed = sortSpecSchema.safeParse(rawSort);
      if (!sParsed.success) return badInput(reply, sParsed.error.issues);
      sort = sParsed.data;
    }

    let filter: FilterNode | undefined;
    if (qParsed.data.filter !== undefined) {
      let rawFilter: unknown;
      try {
        rawFilter = parseStorableJson(qParsed.data.filter);
      } catch {
        return reply.status(400).send({ error: 'invalid filter JSON' });
      }
      const fParsed = filterAstSchema.safeParse(rawFilter);
      if (!fParsed.success) return badInput(reply, fParsed.error.issues);
      filter = fParsed.data;
    }

    try {
      return await dbs.listRows(req.userId!, id, {
        limit: qParsed.data.limit,
        cursor: qParsed.data.cursor,
        sort,
        filter,
        search: qParsed.data.q,
        titleSearch: qParsed.data.title,
        rowIds: qParsed.data.ids,
      });
    } catch (e) {
      return handleError(reply, e, 'database');
    }
  });

  app.post(
    '/databases/:id/footers',
    {
      preHandler: [requireAuth],
      ...oneLimit(app, 'POST /databases/:id/footers', [60, byPerson]),
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const parsed = computeFootersSchema.safeParse(req.body ?? {});
      if (!parsed.success) return badInput(reply, parsed.error.issues);
      try {
        return await dbs.computeDatabaseFooters(req.userId!, id, parsed.data, timeZoneOf(req));
      } catch (e) {
        return handleError(reply, e, 'database');
      }
    },
  );

  app.post('/databases/:id/rows/reorder', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = reorderRowsSchema.safeParse(req.body);
    if (!parsed.success) return badInput(reply, parsed.error.issues);
    try {
      return await dbs.reorderRows(req.userId!, id, parsed.data);
    } catch (e) {
      return handleError(reply, e, 'database');
    }
  });

  app.patch(
    '/databases/:id/rows/bulk',
    {
      preHandler: [requireAuth],
      ...oneLimit(app, 'PATCH /databases/:id/rows/bulk', [30, byPerson]),
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const parsed = bulkUpdateRowsSchema.safeParse(req.body ?? {});
      if (!parsed.success) return badInput(reply, parsed.error.issues);
      try {
        return await dbs.bulkUpdateRows(req.userId!, id, parsed.data, requestMeta(req));
      } catch (e) {
        return handleError(reply, e, 'database');
      }
    },
  );

  app.post(
    '/rows/:pageId/duplicate',
    {
      preHandler: [requireAuth],
      ...oneLimit(app, 'POST /rows/:pageId/duplicate', [60, byPerson]),
    },
    async (req, reply) => {
      const { pageId } = req.params as { pageId: string };
      try {
        return await dbs.duplicateRow(req.userId!, pageId, requestMeta(req));
      } catch (e) {
        return handleError(reply, e, 'row');
      }
    },
  );

  app.get('/rows/:pageId', { preHandler: [requireAuth] }, async (req, reply) => {
    const { pageId } = req.params as { pageId: string };
    try {
      return await dbs.getRow(req.userId!, pageId);
    } catch (e) {
      return handleError(reply, e, 'row');
    }
  });

  app.patch('/rows/:pageId', { preHandler: [requireAuth] }, async (req, reply) => {
    const { pageId } = req.params as { pageId: string };
    const parsed = renameRowSchema.safeParse(req.body ?? {});
    if (!parsed.success) return badInput(reply, parsed.error.issues);
    try {
      return await dbs.updateRow(req.userId!, pageId, parsed.data, requestMeta(req));
    } catch (e) {
      return handleError(reply, e, 'row');
    }
  });

  app.delete('/rows/:pageId', { preHandler: [requireAuth] }, async (req, reply) => {
    const { pageId } = req.params as { pageId: string };
    try {
      return await dbs.softDeleteRow(req.userId!, pageId, requestMeta(req));
    } catch (e) {
      return handleError(reply, e, 'row');
    }
  });

  // ---- CSV export / import (Stream S6) ----
  app.get('/databases/:id/export.csv', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      const out = await csv.exportDatabaseCsvStream(req.userId!, id);
      reply
        .header('Content-Type', 'text/csv; charset=utf-8')
        .header('Content-Disposition', `attachment; filename="${out.filename}"`)
        .header('X-Content-Type-Options', 'nosniff');
      return reply.send(out.stream);
    } catch (e) {
      return handleError(reply, e, 'database');
    }
  });

  app.post(
    '/databases/:id/import.csv',
    {
      preHandler: [requireAuth],
      ...oneLimit(app, 'POST /databases/:id/import.csv', [20, byPerson]),
      bodyLimit: csv.CSV_MAX_BYTES + 64 * 1024,
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const q = req.query as { dryRun?: string; validate?: string };
      const dryRun = q.dryRun === '1' || q.dryRun === 'true';

      const idem = parseIdempotencyHeader(req);
      if (!idem.ok) return reply.status(400).send({ error: idem.error });

      // Body arrives as a Buffer (multipart / text/csv), a string, or a JSON
      // envelope { mapping, csv } (the UI form, and the only way to send a mapping).
      const envelope =
        req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)
          ? (req.body as { mapping?: unknown; csv?: unknown })
          : null;
      let text: string;
      if (envelope) {
        if (typeof envelope.csv !== 'string') {
          return reply.status(400).send({ error: 'JSON body must carry the CSV text in "csv"' });
        }
        text = envelope.csv;
      } else if (Buffer.isBuffer(req.body)) {
        const ct = req.headers['content-type'];
        if (typeof ct === 'string' && ct.includes('multipart/form-data')) {
          const file = extractFilePart(ct, req.body);
          if (file === null) {
            return reply.status(400).send({ error: 'no CSV file part found' });
          }
          text = file.toString('utf8');
        } else {
          text = req.body.toString('utf8');
        }
      } else if (typeof req.body === 'string') {
        text = req.body;
      } else {
        return reply
          .status(400)
          .send({ error: 'expected a CSV file (multipart), a text/csv body or a JSON { mapping, csv } body' });
      }

      text = storableText(text); // a JSON body already is: a file or a text/csv body is not looked at before this

      if (Buffer.byteLength(text, 'utf8') > csv.CSV_MAX_BYTES) {
        return reply.status(413).send({ error: `CSV exceeds ${csv.CSV_MAX_BYTES} bytes` });
      }

      let mapping: csv.CsvImportMapping | null = null;
      if (!dryRun) {
        if (envelope && envelope.mapping !== undefined) {
          const raw = envelope.mapping;
          if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
            return reply.status(400).send({ error: 'mapping must be an object' });
          }
          mapping = {} as csv.CsvImportMapping;
          for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
            if (v !== null && typeof v !== 'string') {
              return reply.status(400).send({ error: `mapping value for "${k}" must be a string or null` });
            }
            mapping[k] = v as string | null;
          }
        }
        if (mapping === null) {
          return reply.status(400).send({ error: 'import requires a mapping object (see dryRun)' });
        }
      }

      try {
        const result = await csv.importDatabaseCsv(req.userId!, id, text, {
          dryRun,
          mapping,
          idempotencyKey: idem.key,
        });
        if (dryRun) return result;
        if (!result.dryRun && result.errors.length > 0) {
          return reply.status(400).send(result);
        }
        return result;
      } catch (e) {
        return handleError(reply, e, 'database');
      }
    },
  );

  // ---- Formula validation (Stream S6) ----
  const formulaValidateSchema = z.object({
    expression: z.string().min(1).max(2000),
    rowId: z.string().uuid().optional(),
  });

  app.post('/databases/:id/formula/validate', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = formulaValidateSchema.safeParse(req.body ?? {});
    if (!parsed.success) return badInput(reply, parsed.error.issues);
    try {
      return await formula.validateFormulaRequest(req.userId!, id, parsed.data, timeZoneOf(req));
    } catch (e) {
      if (e instanceof BadRequestError) {
        // Validation failures are 200 with ok:false so the editor can show
        // the message inline; 400 is reserved for unknown db/row.
        const m = /^formula: (.*)$/.exec(e.message);
        return { ok: false, error: m ? m[1] : e.message };
      }
      return handleError(reply, e, 'database');
    }
  });
}
