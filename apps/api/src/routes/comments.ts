import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.ts';
import { ForbiddenError, NotFoundError } from '../permissions.ts';
import * as comments from '../comments/service.ts';
import { InvalidCommentError, MAX_ANCHOR_QUOTE, MAX_COMMENT_BODY, MAX_MENTIONS } from '../comments/service.ts';
import { listInviteNotifications } from '../members/invite-notifications.ts';
import { getClientIp } from '../client-ip.ts';

const COMMENT_RATE_MAX = 30;
const COMMENT_RATE_WINDOW_MS = 60_000;
const userCommentHits = new Map<string, number[]>();

/** Per-user comment rate (30 a minute). Exported for the guest comment handler (guests/gate.ts), which answers before this route runs. */
export function checkPerUserCommentRate(userId: string): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  const cutoff = now - COMMENT_RATE_WINDOW_MS;
  const existing = userCommentHits.get(userId);
  const fresh = existing ? existing.filter((ts) => ts > cutoff) : [];

  if (fresh.length >= COMMENT_RATE_MAX) {
    userCommentHits.set(userId, fresh);
    const retryAfterSec = Math.max(1, Math.ceil((fresh[0] + COMMENT_RATE_WINDOW_MS - now) / 1000));
    return { allowed: false, retryAfterSec };
  }

  fresh.push(now);
  userCommentHits.set(userId, fresh);

  if (userCommentHits.size > 10_000) {
    for (const [uid, times] of userCommentHits) {
      if (times.length === 0 || times[times.length - 1] <= cutoff) {
        userCommentHits.delete(uid);
      }
    }
  }
  return { allowed: true, retryAfterSec: 0 };
}

const createCommentSchema = z.object({
  body: z.string().max(MAX_COMMENT_BODY + 200),
  blockId: z.string().min(1).max(128).nullable().optional(),
  anchorQuote: z.string().max(MAX_ANCHOR_QUOTE + 200).nullable().optional(),
  parentId: z.string().uuid().nullable().optional(),
  mentions: z.array(z.string().uuid()).max(MAX_MENTIONS).optional(),
});

const updateCommentSchema = z.object({
  body: z.string().max(MAX_COMMENT_BODY + 200),
});

const markReadSchema = z
  .object({
    ids: z.array(z.string().uuid()).min(1).max(100).optional(),
    all: z.boolean().optional(),
  })
  .refine((v) => v.all === true || (Array.isArray(v.ids) && v.ids.length > 0), {
    message: 'provide ids or all: true',
  });

function mapError(reply: FastifyReply, err: unknown, what: string) {
  if (err instanceof NotFoundError) return reply.status(404).send({ error: `${what} not found` });
  if (err instanceof ForbiddenError) return reply.status(403).send({ error: 'forbidden' });
  if (err instanceof InvalidCommentError) return reply.status(400).send({ error: err.message });
  throw err;
}

export async function commentRoutes(app: FastifyInstance): Promise<void> {
  app.get('/pages/:pageId/comments', { preHandler: [requireAuth] }, async (req, reply) => {
    const { pageId } = req.params as { pageId: string };
    try {
      return await comments.listPageComments(req.userId!, pageId);
    } catch (e) {
      return mapError(reply, e, 'page');
    }
  });

  app.post('/pages/:pageId/comments', { preHandler: [requireAuth] }, async (req, reply) => {
    const { pageId } = req.params as { pageId: string };
    const rate = checkPerUserCommentRate(req.userId!);
    if (!rate.allowed) {
      reply.header('retry-after', String(rate.retryAfterSec));
      return reply.status(429).send({ error: 'rate limit exceeded' });
    }
    const parsed = createCommentSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'invalid input', issues: parsed.error.issues });
    }
    try {
      return await comments.createComment(req.userId!, pageId, parsed.data, {
        ip: getClientIp(req),
        requestId: req.requestId,
      });
    } catch (e) {
      return mapError(reply, e, 'page');
    }
  });

  app.patch('/comments/:id', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = updateCommentSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'invalid input', issues: parsed.error.issues });
    }
    try {
      return await comments.updateComment(req.userId!, id, parsed.data.body);
    } catch (e) {
      return mapError(reply, e, 'comment');
    }
  });

  app.post('/comments/:id/resolve', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return await comments.setCommentResolved(req.userId!, id, true);
    } catch (e) {
      return mapError(reply, e, 'comment');
    }
  });

  app.post('/comments/:id/reopen', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return await comments.setCommentResolved(req.userId!, id, false);
    } catch (e) {
      return mapError(reply, e, 'comment');
    }
  });

  app.delete('/comments/:id', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return await comments.deleteComment(req.userId!, id, {
        ip: getClientIp(req),
        requestId: req.requestId,
      });
    } catch (e) {
      return mapError(reply, e, 'comment');
    }
  });

  app.get('/notifications', { preHandler: [requireAuth] }, async (req, reply) => {
    const q = req.query as { unread?: string; limit?: string };
    let limit: number | undefined;
    if (q.limit !== undefined) {
      const n = Number(q.limit);
      if (!Number.isInteger(n) || n < 1 || n > 100) {
        return reply.status(400).send({ error: 'invalid input' });
      }
      limit = n;
    }
    const [list, invites] = await Promise.all([
      comments.listNotifications(req.userId!, { unreadOnly: q.unread === '1', limit }),
      // Gap 9: the caller's pending invites (Accept / Decline). Additive field; items and unreadCount are unchanged.
      listInviteNotifications(req.userId!),
    ]);
    return { ...list, invites };
  });

  app.post('/notifications/read', { preHandler: [requireAuth] }, async (req, reply) => {
    const parsed = markReadSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'invalid input', issues: parsed.error.issues });
    }
    return comments.markNotificationsRead(req.userId!, parsed.data);
  });
}
