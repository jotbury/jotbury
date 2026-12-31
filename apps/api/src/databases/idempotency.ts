import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';

export const IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;

export class ConflictError extends Error {
  readonly statusCode = 409;
  constructor(message: string) {
    super(message);
  }
}

interface IdempotencyEnvelope<T> {
  __idem: 1;
  status: 'pending' | 'done';
  requestHash: string;
  data?: T;
}

function canonicalStringify(val: unknown): string {
  if (val === null || typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map(canonicalStringify).join(',')}]`;
  const entries = Object.entries(val as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalStringify(v)}`).join(',')}}`;
}

export function hashIdempotencyRequest(payload: unknown): string {
  return createHash('sha256').update(canonicalStringify(payload)).digest('hex');
}

function isEnvelope(val: unknown): val is IdempotencyEnvelope<unknown> {
  return (
    val !== null &&
    typeof val === 'object' &&
    !Array.isArray(val) &&
    (val as Record<string, unknown>).__idem === 1 &&
    typeof (val as Record<string, unknown>).requestHash === 'string' &&
    ((val as Record<string, unknown>).status === 'pending' ||
      (val as Record<string, unknown>).status === 'done')
  );
}

export type ReserveIdempotencyResult<T> =
  | { kind: 'reserved'; requestHash: string }
  | { kind: 'replay'; response: T };

/**
 * Atomically reserve (key, userId, route) before any side effects.
 *
 * Uses `INSERT ... ON CONFLICT (key, user_id, route) DO NOTHING`:
 * - The first transaction inserts a 'pending' reservation row with the requestHash and holds
 *   Postgres's unique-index row lock until it commits or rolls back.
 * - Concurrent contenders block on the conflicting index tuple until the winner commits (then
 *   see 0 inserted rows and immediately read the committed 'done' response under READ COMMITTED)
 *   or rolls back (then one contender wins the reservation and proceeds).
 * - Reusing the same key with a different request payload raises 409 Conflict.
 */
export async function reserveIdempotency<T>(
  tx: Prisma.TransactionClient,
  userId: string,
  route: string,
  key: string,
  requestPayload: unknown,
): Promise<ReserveIdempotencyResult<T>> {
  const requestHash = hashIdempotencyRequest(requestPayload);

  await tx.$executeRawUnsafe(
    `DELETE FROM public.idempotency_keys
      WHERE key = $1
        AND user_id = $2
        AND route = $3
        AND created_at <= (now() AT TIME ZONE 'UTC') - interval '10 minutes'`,
    key,
    userId,
    route,
  );

  const pendingEnvelope: IdempotencyEnvelope<never> = {
    __idem: 1,
    status: 'pending',
    requestHash,
  };

  const inserted = await tx.$queryRawUnsafe<Array<{ key: string }>>(
    `INSERT INTO public.idempotency_keys (key, user_id, route, response, created_at)
     VALUES ($1, $2, $3, $4::jsonb, (now() AT TIME ZONE 'UTC'))
     ON CONFLICT (key, user_id, route) DO NOTHING
     RETURNING key`,
    key,
    userId,
    route,
    JSON.stringify(pendingEnvelope),
  );

  if (inserted.length > 0) {
    return { kind: 'reserved', requestHash };
  }

  const existing = await tx.idempotencyKey.findUnique({
    where: { key_userId_route: { key, userId, route } },
  });
  if (!existing) {
    throw new ConflictError('idempotency key conflict; retry the request');
  }

  const raw = existing.response;
  if (isEnvelope(raw)) {
    if (raw.requestHash !== requestHash) {
      throw new ConflictError('idempotency key reused with different request parameters');
    }
    if (raw.status !== 'done') {
      throw new ConflictError('request with this Idempotency-Key is already in progress');
    }
    return { kind: 'replay', response: raw.data as T };
  }

  return { kind: 'replay', response: raw as unknown as T };
}

export async function completeIdempotency<T>(
  tx: Prisma.TransactionClient,
  userId: string,
  route: string,
  key: string,
  requestHash: string,
  response: T,
): Promise<void> {
  const envelope: IdempotencyEnvelope<T> = {
    __idem: 1,
    status: 'done',
    requestHash,
    data: response,
  };
  await tx.$executeRawUnsafe(
    `UPDATE public.idempotency_keys
        SET response = $4::jsonb
      WHERE key = $1
        AND user_id = $2
        AND route = $3`,
    key,
    userId,
    route,
    JSON.stringify(envelope),
  );
}
