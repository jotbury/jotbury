import { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { requireAuth, withIdentity } from '../middleware/auth.ts';
import { guardsOf, readableContent, redactEntry, type Redacted } from '../redaction.ts';

export const MAX_EXPORT_ROWS = 50_000;
const EXPORT_BATCH_SIZE = 500;
const EXPORT_RATE_MAX = 5;
const EXPORT_RATE_WINDOW_MS = 60_000;

const exportRateBuckets = new Map<string, number[]>();

function checkExportRateLimit(userId: string): { limited: boolean; retryAfterSec: number } {
  const now = Date.now();
  const cutoff = now - EXPORT_RATE_WINDOW_MS;
  if (exportRateBuckets.size > 10_000) {
    for (const [key, stamps] of exportRateBuckets) {
      const fresh = stamps.filter((t) => t > cutoff);
      if (fresh.length === 0) exportRateBuckets.delete(key);
      else exportRateBuckets.set(key, fresh);
    }
  }
  const existing = (exportRateBuckets.get(userId) ?? []).filter((t) => t > cutoff);
  if (existing.length >= EXPORT_RATE_MAX) {
    const oldest = existing[0];
    const retryAfterSec = Math.max(1, Math.ceil((oldest + EXPORT_RATE_WINDOW_MS - now) / 1000));
    exportRateBuckets.set(userId, existing);
    return { limited: true, retryAfterSec };
  }
  existing.push(now);
  exportRateBuckets.set(userId, existing);
  return { limited: false, retryAfterSec: 0 };
}

function getExportRowCap(): number {
  const raw = Number(process.env.AUDIT_EXPORT_MAX_ROWS);
  if (Number.isInteger(raw) && raw > 0) {
    return Math.min(raw, MAX_EXPORT_ROWS);
  }
  return MAX_EXPORT_ROWS;
}

/**
 * Format one CSV cell safely.
 * Defends against spreadsheet formula injection by prefixing cells that begin with
 * =, +, -, @, tab, or CR with a leading single quote, then applying RFC 4180 quoting.
 */
export function sanitizeCsvCell(value: unknown): string {
  let str = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function formatCsvRow(values: unknown[]): string {
  return `${values.map(sanitizeCsvCell).join(',')}\r\n`;
}

const isoDateSchema = z
  .string()
  .refine((v) => !Number.isNaN(Date.parse(v)), 'invalid ISO timestamp');

const cursorSchema = z
  .string()
  .min(1)
  .max(160)
  .refine((v) => {
    const sep = v.indexOf('|');
    const ts = sep === -1 ? v : v.slice(0, sep);
    const id = sep === -1 ? null : v.slice(sep + 1);
    if (Number.isNaN(Date.parse(ts))) return false;
    if (id !== null && id.length === 0) return false;
    return true;
  }, 'invalid cursor');

const filterFields = {
  action: z.string().min(1).max(100).optional(),
  actor: z.string().min(1).max(100).optional(),
  targetType: z.string().min(1).max(64).optional(),
  from: isoDateSchema.optional(),
  to: isoDateSchema.optional(),
};

const auditQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  before: isoDateSchema.optional(),
  cursor: cursorSchema.optional(),
  ...filterFields,
});

const auditExportQuerySchema = z.object(filterFields);

interface CursorSpec {
  date: Date;
  id: string | null;
}

function parseCursor(cursor?: string, before?: string): CursorSpec | null {
  if (cursor) {
    const sep = cursor.indexOf('|');
    if (sep === -1) return { date: new Date(cursor), id: null };
    return { date: new Date(cursor.slice(0, sep)), id: cursor.slice(sep + 1) };
  }
  if (before) {
    return { date: new Date(before), id: null };
  }
  return null;
}

function buildAuditWhere(
  workspaceId: string,
  filters: {
    action?: string;
    actor?: string;
    targetType?: string;
    from?: string;
    to?: string;
  },
  cursorSpec: CursorSpec | null,
): Prisma.AuditLogWhereInput {
  const andClauses: Prisma.AuditLogWhereInput[] = [];
  if (filters.action) andClauses.push({ action: { startsWith: filters.action } });
  if (filters.actor) andClauses.push({ actorUserId: filters.actor });
  if (filters.targetType) andClauses.push({ targetType: filters.targetType });
  if (filters.from) andClauses.push({ createdAt: { gte: new Date(filters.from) } });
  if (filters.to) andClauses.push({ createdAt: { lte: new Date(filters.to) } });
  if (cursorSpec) {
    if (cursorSpec.id) {
      andClauses.push({
        OR: [
          { createdAt: { lt: cursorSpec.date } },
          { createdAt: cursorSpec.date, id: { lt: cursorSpec.id } },
        ],
      });
    } else {
      andClauses.push({ createdAt: { lt: cursorSpec.date } });
    }
  }
  return {
    workspaceId,
    ...(andClauses.length > 0 ? { AND: andClauses } : {}),
  };
}

type AuditRow = { targetType: string | null; targetId: string | null; meta: Prisma.JsonValue | null };

/**
 * L-1: redact each id of each row the caller cannot read (page, row, database, comment), one lookup per kind per batch.
 * A redacted row is still listed: its unreadable ids are removed, its readable ids and non-id meta stay.
 */
async function redactRows(tx: Prisma.TransactionClient, workspaceId: string, rows: AuditRow[]): Promise<Redacted[]> {
  const guards = rows.map((r) => guardsOf(r));
  const readable = await readableContent(tx, workspaceId, guards);
  return rows.map((r) => redactEntry(r, readable));
}

export async function auditRoutes(app: FastifyInstance): Promise<void> {
  app.get('/workspaces/:id/audit', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = auditQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'invalid input', issues: parsed.error.issues });
    }
    const { limit, before, cursor, action, actor, targetType, from, to } = parsed.data;
    const cursorSpec = parseCursor(cursor, before);

    const result = await withIdentity(req.userId!, async (tx) => {
      const membership = await tx.workspaceMember.findFirst({
        where: { workspaceId: id, userId: req.userId! },
        select: { role: true },
      });
      if (!membership) return { kind: 'not_found' as const };
      if (membership.role !== 'owner' && membership.role !== 'admin') {
        return { kind: 'forbidden' as const };
      }

      const rows = await tx.auditLog.findMany({
        where: buildAuditWhere(id, { action, actor, targetType, from, to }, cursorSpec),
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
      });

      const hasMore = rows.length > limit;
      const page = hasMore ? rows.slice(0, limit) : rows;
      const lastRow = hasMore ? page[page.length - 1] : null;
      const nextBefore = lastRow ? lastRow.createdAt.toISOString() : null;
      const nextCursor = lastRow ? `${lastRow.createdAt.toISOString()}|${lastRow.id}` : null;
      const isOwner = membership.role === 'owner';

      const actorIds = [
        ...new Set(page.map((r) => r.actorUserId).filter((v): v is string => typeof v === 'string' && v.length > 0)),
      ];
      const users =
        actorIds.length > 0
          ? await tx.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, name: true } })
          : [];
      const nameById = new Map(users.map((u) => [u.id, u.name]));

      const redacted = await redactRows(tx, id, page);
      const items = page.map((row, i) => ({
        id: row.id,
        workspaceId: row.workspaceId,
        actorUserId: row.actorUserId,
        actorName: row.actorUserId ? (nameById.get(row.actorUserId) ?? null) : null,
        actorKind: row.actorKind,
        action: row.action,
        targetType: row.targetType,
        targetId: redacted[i].targetId,
        ...(isOwner ? { ip: row.ip } : {}),
        requestId: row.requestId,
        meta: redacted[i].meta,
        createdAt: row.createdAt.toISOString(),
      }));

      return { kind: 'ok' as const, items, nextBefore, nextCursor };
    });

    if (result.kind === 'not_found') {
      return reply.status(404).send({ error: 'workspace not found' });
    }
    if (result.kind === 'forbidden') {
      return reply.status(403).send({ error: 'forbidden' });
    }
    return { items: result.items, nextBefore: result.nextBefore, nextCursor: result.nextCursor };
  });

  app.get('/workspaces/:id/audit/export.csv', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = auditExportQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'invalid input', issues: parsed.error.issues });
    }
    const filters = parsed.data;
    const callerId = req.userId!;

    const access = await withIdentity(callerId, async (tx) => {
      const membership = await tx.workspaceMember.findFirst({
        where: { workspaceId: id, userId: callerId },
        select: { role: true },
      });
      if (!membership) return { kind: 'not_found' as const };
      if (membership.role !== 'owner' && membership.role !== 'admin') {
        return { kind: 'forbidden' as const };
      }
      return { kind: 'ok' as const, isOwner: membership.role === 'owner' };
    });

    if (access.kind === 'not_found') {
      return reply.status(404).send({ error: 'workspace not found' });
    }
    if (access.kind === 'forbidden') {
      return reply.status(403).send({ error: 'forbidden' });
    }

    const rate = checkExportRateLimit(callerId);
    if (rate.limited) {
      return reply
        .header('Retry-After', String(rate.retryAfterSec))
        .status(429)
        .send({ error: 'too many export requests' });
    }

    const isOwner = access.isOwner;
    const rowCap = getExportRowCap();
    const safeWsId = id.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) || 'workspace';

    reply
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="jotbury-audit-${safeWsId}.csv"`)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'no-store');

    async function* generateCsv(): AsyncGenerator<string> {
      yield formatCsvRow(
        isOwner
          ? [
              'created_at',
              'action',
              'actor_user_id',
              'actor_name',
              'actor_kind',
              'target_type',
              'target_id',
              'ip',
              'request_id',
              'meta',
            ]
          : [
              'created_at',
              'action',
              'actor_user_id',
              'actor_name',
              'actor_kind',
              'target_type',
              'target_id',
              'request_id',
              'meta',
            ],
      );

      let emitted = 0;
      let cursorSpec: CursorSpec | null = null;
      const nameCache = new Map<string, string | null>();

      while (emitted < rowCap) {
        const take = Math.min(EXPORT_BATCH_SIZE, rowCap - emitted);
        const { rows: batch, redacted } = await withIdentity(callerId, async (tx) => {
          const rows = await tx.auditLog.findMany({
            where: buildAuditWhere(id, filters, cursorSpec),
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take,
          });
          const missingIds = [
            ...new Set(
              rows
                .map((r) => r.actorUserId)
                .filter((uid): uid is string => typeof uid === 'string' && uid.length > 0 && !nameCache.has(uid)),
            ),
          ];
          if (missingIds.length > 0) {
            const users = await tx.user.findMany({
              where: { id: { in: missingIds } },
              select: { id: true, name: true },
            });
            for (const uid of missingIds) nameCache.set(uid, null);
            for (const u of users) nameCache.set(u.id, u.name);
          }
          return { rows, redacted: await redactRows(tx, id, rows) };
        });

        if (batch.length === 0) break;

        for (const [i, row] of batch.entries()) {
          const actorName = row.actorUserId ? (nameCache.get(row.actorUserId) ?? '') : '';
          const metaStr = redacted[i].meta ? JSON.stringify(redacted[i].meta) : '{}';
          yield formatCsvRow(
            isOwner
              ? [
                  row.createdAt.toISOString(),
                  row.action,
                  row.actorUserId ?? '',
                  actorName,
                  row.actorKind,
                  row.targetType ?? '',
                  redacted[i].targetId ?? '',
                  row.ip ?? '',
                  row.requestId ?? '',
                  metaStr,
                ]
              : [
                  row.createdAt.toISOString(),
                  row.action,
                  row.actorUserId ?? '',
                  actorName,
                  row.actorKind,
                  row.targetType ?? '',
                  redacted[i].targetId ?? '',
                  row.requestId ?? '',
                  metaStr,
                ],
          );
          emitted++;
        }

        if (batch.length < take) break;
        const tail = batch[batch.length - 1];
        cursorSpec = { date: tail.createdAt, id: tail.id };
      }
    }

    return reply.send(Readable.from(generateCsv()));
  });
}
