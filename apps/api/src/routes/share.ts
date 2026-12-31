import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.ts';
import { wholePage } from '../document-body.ts';
import * as share from '../share/service.ts';
import { NotFoundError } from '../pages/service.ts';
import { ForbiddenError } from '../permissions.ts';
import { InvalidDocumentError } from '../blocks/service.ts';
import { LiveEditsNotSavedError } from '../collab/invalidate.ts';
import { byAddress, byNetwork, oneLimit } from '../rate-limit.ts';
import { countWritten } from '../share/written.ts';

// Jotbury — public page sharing routes.
//
// Authenticated (a member who can see the page): create / read / revoke its
// single share link.
// Public (no auth): open the shared page, and edit it only when the share was
// created with permission = 'edit'. The public routes are rate-limited tighter
// than the global cap so a token can't be brute-forced or spammed.
//
// The visitor's URL is the SPA route /p/<token> (served as the web shell); the
// web app fetches the JSON from /share/<token> below. We deliberately do NOT put
// a JSON route at /p/<token> so it falls through to the SPA shell.

/** The visitor of a public link is not told that somebody else is writing on the page. */
const tryAgain = (reply: FastifyReply) =>
  reply.header('retry-after', '2').status(503).send({ error: 'nothing was changed; try again in a moment' });

const tooMuch = (reply: FastifyReply, { retryAfter }: { retryAfter: number }) =>
  reply.header('retry-after', String(retryAfter)).status(429).send({ error: 'too many changes through this link; try again later' });

const permissionEnum = z.enum(['view', 'edit']);
const createShareSchema = z.object({ permission: permissionEnum.default('view') });
/** Ids are UUIDs, and the position of a page's document is a letter or two. The database answers a very long one with an error. */
const shortText = z.string().max(100);
const publicBlockSchema = z.object({
  blockId: shortText.min(1),
  parentId: shortText.nullable().optional(),
  position: shortText.min(1),
  type: z.string().min(1),
  content: z.string().nullable().optional(),
  props: z.record(z.string(), z.unknown()).optional(),
  /** The version of the page's document that the sender has shown; 0 when there was none. Left out: any is replaced. */
  baseVersion: z.number().int().min(0).max(2_147_483_647).optional(),
  /** Random, made when the page was opened: only saves with the same one are joined in the page history. */
  writer: z.string().uuid().optional(),
});

function badInput(reply: FastifyReply, issues: z.ZodIssue[]) {
  return reply.status(400).send({ error: 'invalid input', issues });
}
function notFound(reply: FastifyReply, what: string) {
  return reply.status(404).send({ error: `${what} not found` });
}

/**
 * Anyone can send to a public link: a request that this link does not let anybody make is answered before a large body is
 * read, and before anything is counted.
 */
async function requireEditLink(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const permission = await share.sharePermission((req.params as { token: string }).token);
  if (permission === null) notFound(reply, 'share');
  else if (permission !== 'edit') reply.status(403).send({ error: 'read-only' });
}

/**
 * One large page in 10 seconds through a link. One takes up to 0.6 seconds of the server's time (measured 2026-12-22), so
 * somebody with the link can take a twentieth of it: no more than with 30 requests of 1 MB a minute, see saveOptions.
 */
const linkOf = (req: FastifyRequest) => ({ key: `link:${(req.params as { token: string }).token}`, pauseSeconds: 10 });

export async function shareRoutes(app: FastifyInstance): Promise<void> {
  // Tighter per-IP cap on the public (unauthenticated) surface.
  const publicRate = (route: string) => oneLimit(app, route, [30, byAddress]);

  // --- Authenticated: manage a page's share link ---
  app.post('/pages/:id/share', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const p = createShareSchema.safeParse(req.body ?? {});
    if (!p.success) return badInput(reply, p.error.issues);
    try {
      const s = await share.createShare(req.userId!, id, p.data.permission);
      return { shared: true, token: s.token, permission: s.permission, url: `/p/${s.token}` };
    } catch (e) {
      if (e instanceof NotFoundError) return notFound(reply, 'page');
      if (e instanceof ForbiddenError) return reply.status(403).send({ error: 'forbidden' });
      throw e;
    }
  });

  app.get('/pages/:id/share', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      const s = await share.getShare(req.userId!, id);
      if (!s) return { shared: false };
      return { shared: true, token: s.token, permission: s.permission, url: `/p/${s.token}` };
    } catch (e) {
      if (e instanceof NotFoundError) return notFound(reply, 'page');
      if (e instanceof ForbiddenError) return reply.status(403).send({ error: 'forbidden' });
      throw e;
    }
  });

  app.delete('/pages/:id/share', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return await share.revokeShare(req.userId!, id);
    } catch (e) {
      if (e instanceof NotFoundError) return notFound(reply, 'page');
      if (e instanceof ForbiddenError) return reply.status(403).send({ error: 'forbidden' });
      throw e;
    }
  });

  // --- Public: open a shared page (no auth) ---
  app.get('/share/:token', publicRate('GET /share/:token'), async (req, reply) => {
    const { token } = req.params as { token: string };
    // Never cached: a revoked, expired or re-configured link must stop working at once, everywhere.
    reply.header('cache-control', 'no-store');
    const page = await share.getSharedPage(token);
    const allowsIndexing = page ? await share.shareAllowsIndexing(token) : false;
    if (!allowsIndexing) reply.header('x-robots-tag', 'noindex, nofollow');
    if (!page) return reply.status(404).send({ error: 'not found' });
    return page;
  });

  // Public share page shell (the SPA route /p/<token>). The web app renders the
  // shared page client-side from /share/<token>; this route only serves the shell
  // and the indexing policy. X-Robots-Tag: noindex, nofollow is sent unless the
  // link's allow_indexing is true; an unknown or expired token is always noindex.
  app.get('/p/:token', publicRate('GET /p/:token'), async (req, reply) => {
    const { token } = req.params as { token: string };
    // The shell carries an indexing decision, so it is never cached either.
    reply.header('cache-control', 'no-store');
    let allowsIndexing = false;
    try {
      allowsIndexing = await share.shareAllowsIndexing(token);
    } catch {
      allowsIndexing = false;
    }
    if (!allowsIndexing) reply.header('x-robots-tag', 'noindex, nofollow');
    const here = path.dirname(fileURLToPath(import.meta.url));
    const webDist = process.env.WEB_DIST ?? path.resolve(here, '../../web/dist');
    const shell = path.join(webDist, 'index.html');
    if (fs.existsSync(shell)) {
      return reply.type('text/html; charset=utf-8').send(fs.readFileSync(shell));
    }
    return reply
      .type('text/html; charset=utf-8')
      .send('<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div></body></html>');
  });

  // --- Public edit (only when the share permission is 'edit') ---
  const saveOptions = {
    ...oneLimit(app, 'POST /share/:token/blocks', [30, byAddress], [120, byNetwork]),
    ...wholePage(requireEditLink, linkOf),
  };
  app.post('/share/:token/blocks', saveOptions, async (req, reply) => {
    const { token } = req.params as { token: string };
    const p = publicBlockSchema.safeParse(req.body);
    if (!p.success) return badInput(reply, p.error.issues);
    const written = countWritten(token, Buffer.byteLength(JSON.stringify(p.data)));
    if ('retryAfter' in written) return tooMuch(reply, written);
    try {
      return await share.upsertSharedBlock(token, p.data);
    } catch (e) {
      written.takeBack();
      if (e instanceof InvalidDocumentError) return reply.status(400).send({ error: 'document too deeply nested or too large' });
      if (e instanceof share.BlockTooLargeError) return reply.status(413).send({ error: 'block too large' });
      if (e instanceof share.InvalidShareError) return notFound(reply, 'share');
      if (e instanceof share.ReadOnlyShareError) return reply.status(403).send({ error: 'read-only' });
      if (e instanceof share.SharedPageChangedError) return reply.status(409).send({ error: 'conflict', stored: e.stored });
      if (e instanceof share.TooMuchLinkHistoryError) return tooMuch(reply, e);
      if (e instanceof LiveEditsNotSavedError) return tryAgain(reply);
      throw e;
    }
  });

  app.delete('/share/:token/blocks/:blockId', publicRate('DELETE /share/:token/blocks/:blockId'), async (req, reply) => {
    const { token, blockId } = req.params as { token: string; blockId: string };
    try {
      await share.deleteSharedBlock(token, blockId);
      return { ok: true };
    } catch (e) {
      if (e instanceof share.InvalidShareError) return notFound(reply, 'share');
      if (e instanceof share.ReadOnlyShareError) return reply.status(403).send({ error: 'read-only' });
      if (e instanceof share.TooMuchLinkHistoryError) return tooMuch(reply, e);
      if (e instanceof LiveEditsNotSavedError) return tryAgain(reply);
      throw e;
    }
  });
}
