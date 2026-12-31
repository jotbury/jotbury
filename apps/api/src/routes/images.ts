import fs from 'node:fs';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { requireAuth } from '../middleware/auth.ts';
import { byAddress, byPerson, oneLimit } from '../rate-limit.ts';
import * as images from '../images/service.ts';
import { fetchRemoteImage, RemoteImageError } from '../images/remote-fetch.ts';
import { extractFilePart } from '../images/multipart.ts';
import * as share from '../share/service.ts';
import { NotFoundError } from '../pages/service.ts';
import { ForbiddenError } from '../permissions.ts';

// Jotbury — page image routes (v1).
//
// POST /pages/:pageId/images  (Bearer) — upload; RLS page check, magic-byte
//   allowlist, 5 MB cap; stores under $IMAGE_DIR/<uuid>.<ext>.
// GET  /images/:id            (Bearer) — serve; RLS row check (404 otherwise).
// GET  /p/:token/images/:id   (no user) — serve an image of the shared page via
//   the share-token-scoped SECURITY DEFINER function.
//
// Serving headers (both routes): nosniff + sandbox CSP so a file can never be
// interpreted as HTML/script, plus a long immutable private cache.

// Image ids are uuids (Prisma @default(uuid())). Anything else is a 404 — this
// also keeps the route from ever turning a crafted id into a file lookup.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// 25 MB upload + multipart framing headroom (boundary lines, part headers).
// Bigger bodies are rejected by Fastify itself (413) before any handler runs,
// so an oversized upload can never reach disk.
const UPLOAD_BODY_LIMIT = images.MAX_UPLOAD_BYTES + 64 * 1024;

function notFound(reply: FastifyReply, what: string) {
  return reply.status(404).send({ error: `${what} not found` });
}

function handleImageUploadError(reply: FastifyReply, e: unknown) {
  if (e instanceof NotFoundError) return notFound(reply, 'page');
  if (e instanceof ForbiddenError) return reply.status(403).send({ error: 'forbidden' });
  if (e instanceof images.UnsupportedMediaTypeError) {
    return reply.status(415).send({ error: 'unsupported media type' });
  }
  if (e instanceof images.PayloadTooLargeError) {
    return reply.status(413).send({ error: 'image too large' });
  }
  if (e instanceof images.QuotaExceededError) {
    return reply.status(507).send({ error: 'workspace image quota exceeded' });
  }
  if (e instanceof images.StorageFullError) {
    return reply.status(507).send({ error: 'server storage full' });
  }
  if (e instanceof images.ImageBusyError) {
    return reply.header('retry-after', '5').status(503).send({ error: 'image processing busy, try again' });
  }
  if (e instanceof images.ImageWriteError) {
    return reply.status(500).send({ error: 'image could not be stored' });
  }
  throw e;
}

function streamImage(reply: FastifyReply, row: { id: string; mime: string; ext: string }) {
  const filePath = images.imagePath(row);
  if (!fs.existsSync(filePath)) return notFound(reply, 'image');
  reply
    .header('Content-Type', row.mime)
    .header('Content-Disposition', `inline; filename="image.${row.ext}"`)
    .header('X-Content-Type-Options', 'nosniff')
    .header('Content-Security-Policy', "default-src 'none'; sandbox")
    .header('Cache-Control', 'private, max-age=31536000, immutable');
  return reply.send(fs.createReadStream(filePath));
}

// onRequest hook: authenticate and authorise the target page BEFORE any request body is read or parsed, so an anonymous or
// unauthorised client never makes the server buffer an upload (multipart, up to 25 MB) or parse JSON for it (run-6).
async function authorisePageWrite(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  await requireAuth(req, reply);
  if (reply.sent) return;
  const { pageId } = req.params as { pageId: string };
  try {
    await images.assertCanWriteImages(req.userId!, pageId);
  } catch (e) {
    return handleImageUploadError(reply, e);
  }
}

export async function imageRoutes(app: FastifyInstance): Promise<void> {
  // Counted before anything is looked up, so that somebody who may not write to the page is counted too.
  const uploads = oneLimit(app, 'POST /pages/:pageId/images', [30, byPerson]);
  const copies = oneLimit(app, 'POST /pages/:pageId/images/from-url', [20, byPerson]);

  // Multipart bodies arrive as a raw Buffer; the file part is extracted in
  // images/multipart.ts and validated in the service (magic bytes, size).
  app.addContentTypeParser('multipart/form-data', { parseAs: 'buffer' }, (_req, body, done) => {
    done(null, body);
  });

  app.post(
    '/pages/:pageId/images',
    {
      // Authenticate and authorise the target page in onRequest, which runs BEFORE the content-type parser reads the
      // body: an anonymous or unauthorised client is refused without Fastify buffering up to 25 MB for it (run-6).
      ...uploads,
      onRequest: [...uploads.onRequest, authorisePageWrite],
      bodyLimit: UPLOAD_BODY_LIMIT,
    },
    async (req, reply) => {
      const { pageId } = req.params as { pageId: string };
      const body = req.body as Buffer | undefined;
      if (!Buffer.isBuffer(body)) {
        return reply.status(400).send({ error: 'expected a multipart file upload' });
      }
      const file = extractFilePart(req.headers['content-type'], body);
      if (file === null) {
        return reply.status(400).send({ error: 'no file part found' });
      }
      try {
        const row = await images.uploadImage(req.userId!, pageId, file);
        return { id: row.id, url: `/api/images/${row.id}` };
      } catch (e) {
        return handleImageUploadError(reply, e);
      }
    },
  );

  app.post(
    '/pages/:pageId/images/from-url',
    {
      ...copies,
      onRequest: [...copies.onRequest, authorisePageWrite],
      bodyLimit: 4096,
    },
    async (req, reply) => {
      const { pageId } = req.params as { pageId: string };
      const body = req.body as Record<string, unknown> | null | undefined;
      if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.url !== 'string') {
        return reply.status(400).send({ error: 'expected { url: string }' });
      }
      try {
        const bytes = await fetchRemoteImage(body.url);
        const row = await images.uploadImage(req.userId!, pageId, bytes);
        return { id: row.id, url: `/api/images/${row.id}` };
      } catch (e) {
        if (e instanceof RemoteImageError) {
          if (e.code === 'invalid_url') return reply.status(400).send({ error: 'invalid url' });
          if (e.code === 'blocked') return reply.status(400).send({ error: 'url not allowed' });
          if (e.code === 'too_large') return reply.status(413).send({ error: 'image too large' });
          if (e.code === 'timeout') return reply.status(504).send({ error: 'image download timed out' });
          if (e.code === 'busy') return reply.status(503).send({ error: 'too many image downloads, retry shortly' });
          return reply.status(502).send({ error: 'image download failed' });
        }
        return handleImageUploadError(reply, e);
      }
    },
  );

  app.get('/images/:id', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) return notFound(reply, 'image');
    const row = await images.getImageRow(req.userId!, id);
    if (!row) return notFound(reply, 'image');
    return streamImage(reply, row);
  });

  // Public shared pages: the share token is already in the public URL, so this
  // route needs no user. It resolves ONLY through share_get_image (token ->
  // that one page), so a token for page A cannot fetch an image of page B.
  app.get('/p/:token/images/:id', oneLimit(app, 'GET /p/:token/images/:id', [30, byAddress]), async (req, reply) => {
    const { token, id } = req.params as { token: string; id: string };
    if (!UUID_RE.test(id)) return notFound(reply, 'image');
    const row = await share.getSharedImage(token, id);
    if (!row) return notFound(reply, 'image');
    return streamImage(reply, row);
  });
}
