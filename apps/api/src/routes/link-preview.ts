import fs from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAuth, withIdentity } from '../middleware/auth.ts';
import { byPerson, oneLimit } from '../rate-limit.ts';
import { ForbiddenError, NotFoundError, requireRole } from '../permissions.ts';
import { findPreviewImageOnDisk, getLinkPreview } from '../linkpreview/service.ts';
import { logWarn } from '../log.ts';
import {
  InvalidPreviewUrlError,
  NonHtmlError,
  PreviewFetchError,
  PreviewTimeoutError,
  PreviewTooLargeError,
  SsrfBlockedError,
} from '../linkpreview/ssrf.ts';

const previewSchema = z.object({
  workspaceId: z.string().uuid(),
  url: z.string().min(1).max(2048),
});

const HASH_RE = /^[0-9a-f]{64}$/;

// Bounded per-workspace sliding-window rate limiter (default 60/min; overridable for tests).
const WS_WINDOW_MS = 60_000;
const WS_BUCKET_TTL_MS = 10 * 60_000;
const MAX_WS_BUCKETS = 5_000;
const wsBuckets = new Map<string, { count: number; resetAt: number; lastSeenAt: number }>();

function workspaceLimitMax(): number {
  const env = Number(process.env.LINK_PREVIEW_WS_RATE_MAX);
  return Number.isFinite(env) && env > 0 ? env : 60;
}

function pruneExpiredBuckets(now: number): void {
  for (const [key, entry] of wsBuckets) {
    if (now - entry.lastSeenAt >= WS_BUCKET_TTL_MS) {
      wsBuckets.delete(key);
    }
  }
}

function checkWorkspaceRateLimit(workspaceId: string): boolean {
  const now = Date.now();
  const max = workspaceLimitMax();
  const bucket = wsBuckets.get(workspaceId);
  if (bucket && now - bucket.lastSeenAt < WS_BUCKET_TTL_MS) {
    // Refresh insertion order for LRU eviction.
    wsBuckets.delete(workspaceId);
    bucket.lastSeenAt = now;
    if (now >= bucket.resetAt) {
      bucket.count = 1;
      bucket.resetAt = now + WS_WINDOW_MS;
      wsBuckets.set(workspaceId, bucket);
      return true;
    }
    wsBuckets.set(workspaceId, bucket);
    if (bucket.count >= max) return false;
    bucket.count += 1;
    return true;
  }

  if (wsBuckets.size >= MAX_WS_BUCKETS) {
    pruneExpiredBuckets(now);
  }
  while (wsBuckets.size >= MAX_WS_BUCKETS) {
    const oldestKey = wsBuckets.keys().next().value;
    if (oldestKey === undefined) break;
    wsBuckets.delete(oldestKey);
  }
  wsBuckets.set(workspaceId, { count: 1, resetAt: now + WS_WINDOW_MS, lastSeenAt: now });
  return true;
}

export function resetLinkPreviewWorkspaceLimitsForTest(): void {
  if (process.env.NODE_ENV === 'test') {
    wsBuckets.clear();
  }
}

export function getLinkPreviewBucketCountForTest(): number {
  return process.env.NODE_ENV === 'test' ? wsBuckets.size : 0;
}

function safeHostFromUrl(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return '';
  }
}

export async function linkPreviewRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    '/link-preview',
    {
      preHandler: [requireAuth],
      ...oneLimit(app, 'POST /link-preview', [20, byPerson]),
    },
    async (req, reply) => {
      const parsed = previewSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'invalid input', issues: parsed.error.issues });
      }

      // Authorize membership and role BEFORE touching per-workspace rate-limit buckets.
      try {
        await withIdentity(req.userId!, async (tx) => {
          await requireRole(tx, req.userId!, parsed.data.workspaceId, 'content.write');
        });
      } catch (e) {
        if (e instanceof NotFoundError) return reply.status(404).send({ error: 'workspace not found' });
        if (e instanceof ForbiddenError) return reply.status(403).send({ error: 'forbidden' });
        throw e;
      }

      if (!checkWorkspaceRateLimit(parsed.data.workspaceId)) {
        return reply.status(429).send({ error: 'workspace link-preview rate limit exceeded' });
      }

      try {
        return await getLinkPreview(req.userId!, parsed.data.workspaceId, parsed.data.url);
      } catch (e) {
        if (e instanceof NotFoundError) return reply.status(404).send({ error: 'workspace not found' });
        if (e instanceof ForbiddenError) return reply.status(403).send({ error: 'forbidden' });
        if (e instanceof InvalidPreviewUrlError) {
          return reply.status(400).send({ error: e.message });
        }
        if (
          e instanceof SsrfBlockedError ||
          e instanceof NonHtmlError ||
          e instanceof PreviewTooLargeError ||
          e instanceof PreviewTimeoutError ||
          e instanceof PreviewFetchError
        ) {
          logWarn({
            msg: 'link preview fetch failed',
            requestId: req.requestId,
            userId: req.userId,
            workspaceId: parsed.data.workspaceId,
            host: safeHostFromUrl(parsed.data.url),
            reason: e.constructor.name,
          });
          return reply.status(422).send({ error: 'could not fetch a preview for this link' });
        }
        throw e;
      }
    },
  );

  app.get('/link-preview/image/:hash', { preHandler: [requireAuth] }, async (req, reply) => {
    const { hash } = req.params as { hash: string };
    if (!HASH_RE.test(hash)) {
      return reply.status(400).send({ error: 'invalid image hash' });
    }
    const isMember = await withIdentity(req.userId!, async (tx) => {
      const rows = await tx.$queryRaw<{ ok: number }[]>`
        SELECT 1 AS ok FROM public.workspace_members WHERE user_id = ${req.userId!} LIMIT 1
      `;
      return rows.length > 0;
    });
    if (!isMember) {
      return reply.status(403).send({ error: 'forbidden' });
    }
    const found = findPreviewImageOnDisk(hash);
    if (!found) {
      return reply.status(404).send({ error: 'image not found' });
    }
    reply
      .header('Content-Type', found.mime)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      .header('Cache-Control', 'private, max-age=86400');
    return reply.send(fs.createReadStream(found.filePath));
  });
}
