import { appWorkerPrisma } from '../db.ts';
import { logError, logWarn, scrub } from '../log.ts';
import { notifyWebhookDisabled } from '../mail/notify.ts';
import { decryptWebhookSecret, isWebhooksConfigured, signWebhookPayload } from './crypto.ts';
import { deliverHttpRequest, DELIVERY_TIMEOUT_MS, type SsrfOptions } from './ssrf.ts';

/** Exponential backoff delays after failed attempts 1..5: 1m, 5m, 30m, 2h, 12h. */
export const RETRY_DELAYS_MS = [
  60_000,
  300_000,
  1_800_000,
  7_200_000,
  43_200_000,
] as const;

/** Total delivery attempts before giving up (1 initial attempt + 5 retries). */
export const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;

/** Consecutive failed deliveries after which a webhook is auto-disabled. */
export const AUTO_DISABLE_FAILURES = 10;

/**
 * Compute the next retry delay in ms after a failed attempt (1-indexed).
 * Returns null when all retries have been exhausted and the delivery should be marked failed.
 */
export function computeNextRetryDelayMs(attemptNumber: number): number | null {
  if (attemptNumber < 1 || attemptNumber > RETRY_DELAYS_MS.length) return null;
  return RETRY_DELAYS_MS[attemptNumber - 1];
}

export interface ClaimedDelivery {
  id: string;
  webhook_id: string;
  workspace_id: string;
  event: string;
  payload: unknown;
  attempts: number;
  created_at: Date;
  url: string;
  secret_encrypted: string;
  claim_nonce: string;
  actor_user_id?: string | null;
}

export interface ProcessDeliveriesOptions {
  batchSize?: number;
  timeoutMs?: number;
  ssrfOptions?: SsrfOptions;
  now?: () => Date;
  /** Test seam: claim only deliveries of these workspaces. Unset (production) claims every workspace. */
  claimWorkspaceIds?: string[];
}

export interface ProcessDeliveriesSummary {
  claimed: number;
  delivered: number;
  retried: number;
  failed: number;
  autoDisabled: number;
}

async function claimDueDeliveries(batchSize: number, workspaceIds?: string[]): Promise<ClaimedDelivery[]> {
  return appWorkerPrisma.$queryRawUnsafe<ClaimedDelivery[]>(
    `SELECT * FROM public.claim_webhook_deliveries($1::integer, $2::text[])`,
    batchSize,
    workspaceIds ?? null,
  );
}

async function completeDelivery(params: {
  deliveryId: string;
  claimNonce: string;
  status: 'pending' | 'delivered' | 'failed';
  attempts: number;
  nextAttemptAt: Date | null;
  responseStatus: number | null;
  lastError: string | null;
}): Promise<boolean> {
  const rows = await appWorkerPrisma.$queryRawUnsafe<Array<{ complete_webhook_delivery: boolean }>>(
    `SELECT public.complete_webhook_delivery($1, $2, $3::integer, $4::timestamptz, $5::integer, $6, $7::integer, $8)`,
    params.deliveryId,
    params.status,
    params.attempts,
    params.nextAttemptAt,
    params.responseStatus,
    params.lastError,
    AUTO_DISABLE_FAILURES,
    params.claimNonce,
  );
  return rows[0]?.complete_webhook_delivery === true;
}

/**
 * Claim and process up to `batchSize` due webhook deliveries.
 * Concurrency-safe via Postgres FOR UPDATE SKIP LOCKED inside claim_webhook_deliveries().
 */
export async function processPendingDeliveries(
  opts: ProcessDeliveriesOptions = {},
): Promise<ProcessDeliveriesSummary> {
  const summary: ProcessDeliveriesSummary = {
    claimed: 0,
    delivered: 0,
    retried: 0,
    failed: 0,
    autoDisabled: 0,
  };

  if (!isWebhooksConfigured()) {
    return summary;
  }

  const batchSize = opts.batchSize ?? 10;
  const timeoutMs = opts.timeoutMs ?? DELIVERY_TIMEOUT_MS;
  const nowFn = opts.now ?? (() => new Date());

  const claimed = await claimDueDeliveries(batchSize, opts.claimWorkspaceIds);
  summary.claimed = claimed.length;

  for (const row of claimed) {
    try {
      const attemptNumber = row.attempts + 1;
      const now = nowFn();
      const timestamp = String(Math.floor(now.getTime() / 1000));
      const body = JSON.stringify(row.payload);

      let secret: string;
      try {
        secret = decryptWebhookSecret(row.secret_encrypted);
      } catch {
        const retryDelay = computeNextRetryDelayMs(attemptNumber);
        const status = retryDelay !== null ? 'pending' : 'failed';
        const disabled = await completeDelivery({
          deliveryId: row.id,
          claimNonce: row.claim_nonce,
          status,
          attempts: attemptNumber,
          nextAttemptAt: retryDelay !== null ? new Date(now.getTime() + retryDelay) : now,
          responseStatus: null,
          lastError: 'failed to decrypt signing key',
        });
        if (status === 'pending') summary.retried++;
        else summary.failed++;
        if (disabled) {
          summary.autoDisabled++;
          await notifyWebhookDisabled({
            workspaceId: row.workspace_id,
            actorUserId: row.actor_user_id ?? null,
            targetUrl: row.url,
            occurredAt: now,
          });
        }
        logError({
          msg: 'webhook delivery secret decrypt failed',
          workspaceId: row.workspace_id,
        });
        continue;
      }

      const signature = signWebhookPayload(secret, timestamp, body);
      const result = await deliverHttpRequest({
        url: row.url,
        body,
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'Jotbury-Webhooks/1.0',
          'X-Jotbury-Event': row.event,
          'X-Jotbury-Delivery': row.id,
          'X-Jotbury-Timestamp': timestamp,
          'X-Jotbury-Signature': signature,
        },
        timeoutMs,
        ssrfOptions: opts.ssrfOptions,
      });

      if (result.ok) {
        await completeDelivery({
          deliveryId: row.id,
          claimNonce: row.claim_nonce,
          status: 'delivered',
          attempts: attemptNumber,
          nextAttemptAt: now,
          responseStatus: result.statusCode,
          lastError: null,
        });
        summary.delivered++;
        continue;
      }

      const retryDelay = computeNextRetryDelayMs(attemptNumber);
      const nextStatus = retryDelay !== null ? 'pending' : 'failed';
      const nextAttemptAt = retryDelay !== null ? new Date(now.getTime() + retryDelay) : now;
      const scrubbedErr = result.error ? scrub(result.error, 200) : 'delivery failed';

      const disabled = await completeDelivery({
        deliveryId: row.id,
        claimNonce: row.claim_nonce,
        status: nextStatus,
        attempts: attemptNumber,
        nextAttemptAt,
        responseStatus: result.statusCode,
        lastError: scrubbedErr,
      });

      if (nextStatus === 'pending') {
        summary.retried++;
      } else {
        summary.failed++;
        logWarn({
          msg: 'webhook delivery failed permanently',
          workspaceId: row.workspace_id,
          event: row.event,
          statusCode: result.statusCode,
          error: scrubbedErr,
          autoDisabled: disabled,
        });
      }
      if (disabled) {
        summary.autoDisabled++;
        await notifyWebhookDisabled({
          workspaceId: row.workspace_id,
          actorUserId: row.actor_user_id ?? null,
          targetUrl: row.url,
          occurredAt: now,
        });
      }
    } catch (err) {
      logError({
        msg: 'webhook delivery processing error',
        workspaceId: row.workspace_id,
        error: scrub(err instanceof Error ? err.message : 'unknown error', 200),
      });
    }
  }

  return summary;
}

const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
let lastPruneAt = 0;

/**
 * Delete settled webhook deliveries past retention (14 days), at most once an hour per process.
 * Returns the number deleted, or null when it was not due yet.
 */
export async function pruneWebhookDeliveriesIfDue(nowMs: number = Date.now()): Promise<number | null> {
  if (nowMs - lastPruneAt < PRUNE_INTERVAL_MS) return null;
  lastPruneAt = nowMs;
  const rows = await appWorkerPrisma.$queryRawUnsafe<Array<{ prune_webhook_deliveries: number }>>(
    `SELECT public.prune_webhook_deliveries() AS prune_webhook_deliveries`,
  );
  return rows[0]?.prune_webhook_deliveries ?? 0;
}

export function resetWebhookPruneClock(): void {
  lastPruneAt = 0;
}

export interface WebhookWorkerHandle {
  stop: () => void;
}

/**
 * Start the in-process webhook delivery polling loop.
 * Callers should NOT start this when NODE_ENV === 'test' (tests invoke processPendingDeliveries directly).
 */
export function startWebhookWorker(intervalMs = 5_000): WebhookWorkerHandle {
  let running = false;
  let stopped = false;

  const tick = async () => {
    if (running || stopped) return;
    running = true;
    try {
      await processPendingDeliveries();
      try {
        await pruneWebhookDeliveriesIfDue();
      } catch (err) {
        logError({
          msg: 'webhook delivery prune failed',
          error: scrub(err instanceof Error ? err.message : 'unknown error', 200),
        });
      }
    } catch (err) {
      logError({
        msg: 'webhook worker tick failed',
        error: scrub(err instanceof Error ? err.message : 'unknown error', 200),
      });
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => {
    void tick();
  }, intervalMs);
  timer.unref();

  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}
