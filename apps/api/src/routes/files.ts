import fs from 'node:fs';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { getClientIp } from '../client-ip.ts';
import { appAuthPrisma } from '../db.ts';
import { requireAuth, withIdentity } from '../middleware/auth.ts';
import { byAddress, byPerson, oneLimit } from '../rate-limit.ts';
import * as files from '../files/service.ts';
import { extractMultipartFile } from '../files/multipart.ts';
import { requirePageWriteAccess } from '../databases/page-access.ts';
import { NotFoundError } from '../pages/service.ts';
import { ForbiddenError } from '../permissions.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MAX_CONCURRENT_UPLOADS_PER_USER = 2;
const MAX_CONCURRENT_UPLOADS_GLOBAL = 8;
let globalActiveUploads = 0;
const userActiveUploads = new Map<string, number>();
const uploadSlotReleases = new WeakMap<FastifyRequest, () => void>();

function acquireUploadSlot(req: FastifyRequest, reply: FastifyReply, userId: string): boolean {
  const userCount = userActiveUploads.get(userId) ?? 0;
  if (globalActiveUploads >= MAX_CONCURRENT_UPLOADS_GLOBAL || userCount >= MAX_CONCURRENT_UPLOADS_PER_USER) {
    reply.header('Retry-After', '5');
    reply.status(429).send({ error: 'too many concurrent uploads' });
    return false;
  }
  globalActiveUploads += 1;
  userActiveUploads.set(userId, userCount + 1);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    globalActiveUploads = Math.max(0, globalActiveUploads - 1);
    const cur = userActiveUploads.get(userId) ?? 0;
    if (cur <= 1) userActiveUploads.delete(userId);
    else userActiveUploads.set(userId, cur - 1);
  };
  uploadSlotReleases.set(req, release);
  req.raw.on('close', release);
  return true;
}

function releaseUploadSlot(req: FastifyRequest): void {
  uploadSlotReleases.get(req)?.();
}

function notFound(reply: FastifyReply, what: string) {
  return reply.status(404).send({ error: `${what} not found` });
}

function safeDispositionFilename(originalName: string, ext: string): string {
  const cleaned = originalName
    .replace(/["\\\r\n;]/g, '_')
    .replace(/[^\x20-\x7e]/g, '_')
    .trim()
    .slice(0, 120);
  return cleaned || `file.${ext}`;
}

function isInlineAllowed(row: { kind: string; mime: string }): boolean {
  return row.kind === 'video' || row.kind === 'audio' || row.mime === 'application/pdf';
}

function parseRange(rangeHeader: string | undefined, size: number): { start: number; end: number } | 'invalid' | null {
  if (!rangeHeader) return null;
  const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!m) return 'invalid';
  const [, startStr, endStr] = m;
  if (!startStr && !endStr) return 'invalid';

  let start: number;
  let end: number;
  if (!startStr) {
    const suffix = Number(endStr);
    if (!Number.isInteger(suffix) || suffix <= 0) return 'invalid';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(startStr);
    end = endStr ? Number(endStr) : size - 1;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= size || end < start) {
      return 'invalid';
    }
    end = Math.min(end, size - 1);
  }
  return { start, end };
}

function streamFile(
  req: FastifyRequest,
  reply: FastifyReply,
  row: files.StoredFile,
  cacheControl = 'private, max-age=31536000, immutable',
) {
  const targetPath = files.filePath(row);
  if (!fs.existsSync(targetPath)) return notFound(reply, 'file');
  const stat = fs.statSync(targetPath);
  const total = stat.size;
  const dispType = isInlineAllowed(row) ? 'inline' : 'attachment';
  const dispName = safeDispositionFilename(row.originalName, row.ext);

  reply
    .header('Content-Type', row.mime)
    .header('Content-Disposition', `${dispType}; filename="${dispName}"`)
    .header('X-Content-Type-Options', 'nosniff')
    .header('Content-Security-Policy', "default-src 'none'; sandbox")
    .header('Accept-Ranges', 'bytes')
    .header('Cache-Control', cacheControl);

  const range = parseRange(req.headers.range, total);
  if (range === 'invalid') {
    reply.header('Content-Range', `bytes */${total}`);
    return reply.status(416).send({ error: 'range not satisfiable' });
  }
  if (range) {
    const chunkSize = range.end - range.start + 1;
    reply
      .status(206)
      .header('Content-Range', `bytes ${range.start}-${range.end}/${total}`)
      .header('Content-Length', chunkSize);
    return reply.send(fs.createReadStream(targetPath, { start: range.start, end: range.end }));
  }

  reply.header('Content-Length', total);
  return reply.send(fs.createReadStream(targetPath));
}

export async function fileRoutes(app: FastifyInstance): Promise<void> {
  // Ensure multipart parser is registered even if fileRoutes is tested standalone.
  if (!app.hasContentTypeParser('multipart/form-data')) {
    app.addContentTypeParser('multipart/form-data', { parseAs: 'buffer' }, (_req, body, done) => {
      done(null, body);
    });
  }

  const uploads = oneLimit(app, 'POST /pages/:pageId/files', [30, byPerson]);
  app.post(
    '/pages/:pageId/files',
    {
      ...uploads,
      onRequest: [...uploads.onRequest, async (req, reply) => {
        await requireAuth(req, reply);
        if (reply.sent) return;

        const { pageId } = req.params as { pageId: string };
        try {
          await withIdentity(req.userId!, async (tx) => {
            await requirePageWriteAccess(tx, req.userId!, pageId);
          });
        } catch (e) {
          if (e instanceof NotFoundError) return notFound(reply, 'page');
          if (e instanceof ForbiddenError) return reply.status(403).send({ error: 'forbidden' });
          throw e;
        }

        const clHeader = req.headers['content-length'];
        if (clHeader !== undefined) {
          const declared = Number(clHeader);
          const qKind = (req.query as { kind?: string } | undefined)?.kind;
          const kindMax =
            qKind === 'video' || qKind === 'audio' || qKind === 'file'
              ? files.maxBytesForKind(qKind) + 64 * 1024
              : files.maxUploadRouteBodyBytes();
          if (Number.isFinite(declared) && declared > kindMax) {
            return reply.status(413).send({ error: 'file too large' });
          }
        }

        if (!acquireUploadSlot(req, reply, req.userId!)) {
          return;
        }
      }],
      onResponse: async (req) => {
        releaseUploadSlot(req);
      },
      bodyLimit: files.maxUploadRouteBodyBytes(),
    },
    async (req, reply) => {
      try {
        const { pageId } = req.params as { pageId: string };
        const body = req.body as Buffer | undefined;
        if (!Buffer.isBuffer(body)) {
          return reply.status(400).send({ error: 'expected a multipart file upload' });
        }
        const part = extractMultipartFile(req.headers['content-type'], body);
        if (part === null) {
          return reply.status(400).send({ error: 'no file part found' });
        }
        try {
          const row = await files.uploadFile(
            req.userId!,
            pageId,
            {
              bytes: part.bytes,
              filename: part.filename,
              claimedMime: part.claimedMime,
              preferredKind: part.kind,
            },
            { ip: getClientIp(req), requestId: req.requestId ?? null },
          );
          return {
            id: row.id,
            url: `/api/files/${row.id}`,
            kind: row.kind,
            originalName: row.originalName,
            mime: row.mime,
            ext: row.ext,
            sizeBytes: row.sizeBytes,
          };
        } catch (e) {
          if (e instanceof NotFoundError) return notFound(reply, 'page');
          if (e instanceof ForbiddenError) return reply.status(403).send({ error: 'forbidden' });
          if (e instanceof files.UnsupportedMediaTypeError) {
            return reply.status(415).send({ error: 'unsupported media type' });
          }
          if (e instanceof files.PayloadTooLargeError) {
            return reply.status(413).send({ error: 'file too large' });
          }
          if (e instanceof files.QuotaExceededError) {
            return reply.status(507).send({ error: 'workspace storage quota exceeded' });
          }
          if (e instanceof files.StorageFullError) {
            return reply.status(507).send({ error: 'server storage full' });
          }
          if (e instanceof files.FileWriteError) {
            return reply.status(500).send({ error: 'file could not be stored' });
          }
          throw e;
        }
      } finally {
        releaseUploadSlot(req);
      }
    },
  );

  app.post('/files/:id/stream-url', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) return notFound(reply, 'file');
    const row = await files.getFileRow(req.userId!, id);
    if (!row) return notFound(reply, 'file');
    const { token, expiresAt } = files.signFileStreamToken(req.userId!, id);
    return {
      url: `/api/files/${id}/stream?t=${encodeURIComponent(token)}`,
      expiresAt,
    };
  });

  app.get('/files/:id/stream', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) return notFound(reply, 'file');
    const token = (req.query as { t?: string } | undefined)?.t;
    if (!token) {
      return reply.status(401).send({ error: 'unauthorized' });
    }
    const verified = files.verifyFileStreamToken(token, id);
    if (!verified) {
      return reply.status(401).send({ error: 'unauthorized' });
    }
    const user = await appAuthPrisma.user.findUnique({
      where: { id: verified.userId },
      select: { id: true, disabledAt: true },
    });
    if (!user || user.disabledAt !== null) {
      return reply.status(401).send({ error: 'unauthorized' });
    }
    // Re-check current read access (membership / page grant) even when token is unexpired.
    const row = await files.getFileRow(verified.userId, id);
    if (!row) {
      return reply.status(403).send({ error: 'forbidden' });
    }
    return streamFile(req, reply, row, 'private, no-store');
  });

  app.get('/files/:id', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) return notFound(reply, 'file');
    const row = await files.getFileRow(req.userId!, id);
    if (!row) return notFound(reply, 'file');
    return streamFile(req, reply, row);
  });

  app.get('/files/:id/meta', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) return notFound(reply, 'file');
    const row = await files.getFileRow(req.userId!, id);
    if (!row) return notFound(reply, 'file');
    return {
      id: row.id,
      kind: row.kind,
      originalName: row.originalName,
      mime: row.mime,
      ext: row.ext,
      sizeBytes: row.sizeBytes,
    };
  });

  app.get('/p/:token/files/:id', oneLimit(app, 'GET /p/:token/files/:id', [30, byAddress]), async (req, reply) => {
    const { token, id } = req.params as { token: string; id: string };
    if (!UUID_RE.test(id)) return notFound(reply, 'file');
    const row = await files.getSharedFileRow(token, id);
    if (!row) return notFound(reply, 'file');
    return streamFile(req, reply, row);
  });

  app.get('/p/:token/files/:id/meta', oneLimit(app, 'GET /p/:token/files/:id/meta', [30, byAddress]), async (req, reply) => {
    const { token, id } = req.params as { token: string; id: string };
    if (!UUID_RE.test(id)) return notFound(reply, 'file');
    const row = await files.getSharedFileRow(token, id);
    if (!row) return notFound(reply, 'file');
    return {
      id: row.id,
      kind: row.kind,
      originalName: row.originalName,
      mime: row.mime,
      ext: row.ext,
      sizeBytes: row.sizeBytes,
    };
  });
}
