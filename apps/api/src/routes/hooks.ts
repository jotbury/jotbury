import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ForbiddenError, NotFoundError } from '../permissions.ts';
import { WebhooksDisabledError } from '../webhooks/crypto.ts';
import { InvalidDocumentError } from '../blocks/service.ts';
import { getClientIp } from '../client-ip.ts';
import {
  ConnectionScopeError,
  executeInboundHook,
  HOOK_MAX_BODY_BYTES,
  HookAuthError,
  HookBusyError,
  HookReplayError,
  InvalidConnectionInputError,
} from '../connections/service.ts';

const HOOK_RATE_WINDOW_MS = 60_000;
const HOOK_RATE_MAX_DEFAULT = 60;
const MAX_RATE_KEYS = 10_000;

const hookRateBuckets = new Map<string, number[]>();

export function resetHookRateLimiter(): void {
  hookRateBuckets.clear();
}

export function getHookRateBucketCount(): number {
  return hookRateBuckets.size;
}

function pruneAndCapRateBuckets(cutoff: number, incomingKey: string): void {
  if (hookRateBuckets.has(incomingKey) || hookRateBuckets.size < MAX_RATE_KEYS) {
    return;
  }
  for (const [k, stamps] of hookRateBuckets) {
    const fresh = stamps.filter((t) => t > cutoff);
    if (fresh.length === 0) hookRateBuckets.delete(k);
    else hookRateBuckets.set(k, fresh);
  }
  while (hookRateBuckets.size >= MAX_RATE_KEYS) {
    const oldestKey = hookRateBuckets.keys().next().value;
    if (oldestKey === undefined) break;
    hookRateBuckets.delete(oldestKey);
  }
}

function checkBucket(
  key: string,
  maxPerMin: number,
  now: number,
  cutoff: number,
): { limited: boolean; retryAfterSec: number } {
  pruneAndCapRateBuckets(cutoff, key);
  const existing = (hookRateBuckets.get(key) ?? []).filter((t) => t > cutoff);
  if (existing.length >= maxPerMin) {
    const oldest = existing[0];
    const retryAfterSec = Math.max(1, Math.ceil((oldest + HOOK_RATE_WINDOW_MS - now) / 1000));
    hookRateBuckets.delete(key);
    hookRateBuckets.set(key, existing);
    return { limited: true, retryAfterSec };
  }
  existing.push(now);
  hookRateBuckets.delete(key);
  hookRateBuckets.set(key, existing);
  return { limited: false, retryAfterSec: 0 };
}

function checkHookRateLimit(
  connectionId: string,
  ip: string,
  maxPerMin: number,
): { limited: boolean; retryAfterSec: number } {
  const now = Date.now();
  const cutoff = now - HOOK_RATE_WINDOW_MS;
  const ipRate = checkBucket(`ip:${ip}`, maxPerMin, now, cutoff);
  if (ipRate.limited) return ipRate;
  return checkBucket(`conn:${connectionId}:${ip}`, maxPerMin, now, cutoff);
}

const rawBodies = new WeakMap<FastifyRequest, string>();

const hookPayloadSchema = z.object({
  action: z.enum(['create', 'append']),
  pageId: z.string().uuid().optional(),
  parentId: z.string().uuid().nullable().optional(),
  title: z.string().max(500).optional(),
  document: z.union([z.record(z.string(), z.unknown()), z.string()]).optional(),
  summary: z.string().max(200).optional(),
});

export interface HookRouteOptions {
  rateLimitMax?: number;
}

export async function hooksRoutes(
  app: FastifyInstance,
  opts: HookRouteOptions = {},
): Promise<void> {
  const maxPerMin = opts.rateLimitMax ?? HOOK_RATE_MAX_DEFAULT;

  // Encapsulated JSON parser for /hooks/:connectionId that preserves the exact raw string
  // for HMAC-SHA256 verification before delegating to Fastify's safe JSON parser.
  const defaultJsonParser = app.getDefaultJsonParser('error', 'error');
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'string', bodyLimit: HOOK_MAX_BODY_BYTES },
    (req, body, done) => {
      const raw = typeof body === 'string' ? body : body.toString('utf8');
      rawBodies.set(req, raw);
      if (raw.trim() === '') {
        done(null, undefined);
        return;
      }
      defaultJsonParser(req, raw, done);
    },
  );

  app.post(
    '/hooks/:connectionId',
    { bodyLimit: HOOK_MAX_BODY_BYTES },
    async (req, reply) => {
      const { connectionId } = req.params as { connectionId: string };
      const clientIp = getClientIp(req);

      const rate = checkHookRateLimit(connectionId, clientIp, maxPerMin);
      if (rate.limited) {
        return reply
          .header('Retry-After', String(rate.retryAfterSec))
          .status(429)
          .send({ error: 'rate limit exceeded' });
      }

      const rawBody = rawBodies.get(req);
      if (typeof rawBody !== 'string') {
        return reply.status(400).send({ error: 'expected application/json body' });
      }

      const parsed = hookPayloadSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'invalid input', issues: parsed.error.issues });
      }

      const sigHeader = req.headers['x-jotbury-signature'];
      const tsHeader = req.headers['x-jotbury-timestamp'];
      const deliveryHeader = req.headers['x-jotbury-delivery'];

      try {
        const result = await executeInboundHook(
          connectionId,
          {
            signature: typeof sigHeader === 'string' ? sigHeader : undefined,
            timestamp: typeof tsHeader === 'string' ? tsHeader : undefined,
            deliveryId: typeof deliveryHeader === 'string' ? deliveryHeader : undefined,
          },
          rawBody,
          parsed.data,
          { ip: clientIp, requestId: req.requestId },
        );
        return reply.status(result.status).send(result.body);
      } catch (err) {
        if (err instanceof WebhooksDisabledError) {
          return reply.status(503).send({ error: err.message });
        }
        if (err instanceof HookBusyError) {
          return reply.header('Retry-After', '2').status(503).send({ error: err.message });
        }
        if (err instanceof HookAuthError) {
          return reply.status(401).send({ error: err.message });
        }
        if (err instanceof HookReplayError) {
          return reply.status(409).send({ error: err.message });
        }
        if (err instanceof ForbiddenError || err instanceof ConnectionScopeError) {
          return reply.status(403).send({ error: err.message });
        }
        if (err instanceof NotFoundError) {
          return reply.status(404).send({ error: 'page not found' });
        }
        if (err instanceof InvalidConnectionInputError || err instanceof InvalidDocumentError) {
          return reply.status(400).send({ error: err.message });
        }
        throw err;
      }
    },
  );
}
