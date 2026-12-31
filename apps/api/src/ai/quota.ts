import type { Prisma } from '@prisma/client';

export const DEFAULT_AI_DAILY_QUOTA = 100;

export class AiQuotaExceededError extends Error {
  readonly limit: number;
  constructor(limit: number) {
    super(`Daily AI quota exceeded (${limit} requests/day). Please try again tomorrow.`);
    this.name = 'AiQuotaExceededError';
    this.limit = limit;
  }
}

export function getAiDailyQuota(): number {
  const raw = process.env.AI_DAILY_QUOTA;
  if (raw !== undefined && raw.trim() !== '') {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) {
      return Math.floor(n);
    }
  }
  return DEFAULT_AI_DAILY_QUOTA;
}

/**
 * Atomically check and increment the caller's daily AI request count in `ai_usage` under RLS.
 * Throws AiQuotaExceededError if the daily limit has been reached.
 */
export async function consumeAiQuota(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<{ count: number; limit: number }> {
  const limit = getAiDailyQuota();
  if (limit <= 0) {
    throw new AiQuotaExceededError(limit);
  }

  const rows = await tx.$queryRawUnsafe<{ count: number }[]>(
    `INSERT INTO public.ai_usage (user_id, day, count, updated_at)
     VALUES ($1, (now() AT TIME ZONE 'UTC')::date, 1, now())
     ON CONFLICT (user_id, day) DO UPDATE
       SET count = public.ai_usage.count + 1,
           updated_at = now()
     WHERE public.ai_usage.count < $2
     RETURNING count`,
    userId,
    limit,
  );

  if (rows.length === 0) {
    throw new AiQuotaExceededError(limit);
  }

  return { count: rows[0].count, limit };
}
