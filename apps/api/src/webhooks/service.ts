import type { Prisma } from '@prisma/client';
import { withIdentity } from '../middleware/auth.ts';
import { ForbiddenError, NotFoundError, requireRole } from '../permissions.ts';
import { audit, AUDIT_ACTIONS, type AuditContext } from '../audit.ts';
import {
  encryptWebhookSecret,
  generateWebhookSecret,
  isWebhooksConfigured,
  WebhooksDisabledError,
} from './crypto.ts';
import { guardsOf, readableContent, redactEntry, type Entry, type ReadableContent } from '../redaction.ts';
import { WEBHOOK_PING_EVENT, type WebhookEvent, type WebhookPayload } from './events.ts';
import { validateWebhookUrl, type SsrfOptions } from './ssrf.ts';

export const MAX_WEBHOOKS_PER_WORKSPACE = 10;

export class WebhookLimitError extends Error {
  constructor() {
    super(`maximum webhooks per workspace reached (${MAX_WEBHOOKS_PER_WORKSPACE})`);
  }
}

export const MAX_WEBHOOK_DATABASE_IDS = 50;

/**
 * A database id in a webhook's filter is not a database of the webhook's workspace that the caller can read. One answer
 * for every case (unknown, another workspace, not readable, in the trash), so the filter is no existence oracle.
 */
export class WebhookDatabaseFilterError extends Error {
  constructor() {
    super('each databaseIds entry must be a database in this workspace that you can read');
  }
}

/**
 * Any change but `{ enabled: false }` by a caller who cannot read every database in the current filter: refused, so an
 * admin can neither silently drop nor learn a database it cannot read (review 2026-12-18), nor redirect its row
 * events by changing the url, the events or switching the webhook back on (review 2). Disabling stays allowed.
 */
export class WebhookHiddenDatabasesError extends Error {
  constructor() {
    super('this webhook filters databases you cannot read; only an admin who can read all of them can change it (you may disable it)');
  }
}

/**
 * Any change but `{ enabled: false }` by an admin who is not the webhook's creator while the creator is in a teamspace the
 * caller is not in (pen test 2026-12-18 item 1): delivery follows the creator's teamspaces, so a new url, new events or
 * switching it back on would redirect events of a teamspace the caller cannot read. Disabling and deleting stay allowed.
 * One answer however many teamspaces are hidden, and it names none.
 */
export class WebhookHiddenTeamspacesError extends Error {
  constructor() {
    super("this webhook's creator is in a teamspace you are not in; only its creator or an admin in all of those teamspaces can change it (you may disable it)");
  }
}

/** True when the caller may not change this webhook beyond disabling it because of its creator's teamspaces. */
async function creatorTeamspaceHidden(tx: Prisma.TransactionClient, webhookId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ hidden: boolean }[]>`SELECT public.webhook_creator_teamspace_hidden(${webhookId}) AS hidden`;
  return rows[0].hidden; // SELECT f(...) always returns exactly one row
}

/** True when the update is exactly `{ enabled: false }`: the one change allowed on a filter the caller cannot fully read. */
function isDisableOnly(input: UpdateWebhookInput): boolean {
  return input.enabled === false && input.url === undefined && input.events === undefined && input.databaseIds === undefined;
}

export const MAX_TEST_PINGS_PER_HOUR = 5;

export class WebhookPingLimitError extends Error {
  constructor() {
    super(`test ping limit reached (${MAX_TEST_PINGS_PER_HOUR} per workspace per hour)`);
  }
}

export interface WebhookView {
  id: string;
  workspaceId: string;
  url: string;
  events: WebhookEvent[];
  /** Row events are delivered only for these databases; empty = no filter. Only the ones the caller can read. */
  databaseIds: string[];
  /** Filter databases the caller cannot read: left out of databaseIds, counted here so a non-empty filter shows. */
  hiddenDatabaseCount: number;
  enabled: boolean;
  createdBy: string;
  failureCount: number;
  disabledReason: string | null;
  createdAt: string;
}

export interface CreatedWebhook extends WebhookView {
  secret: string;
}

export interface WebhookDeliveryView {
  id: string;
  webhookId: string;
  workspaceId: string;
  event: string;
  payload: unknown;
  status: string;
  attempts: number;
  nextAttemptAt: string;
  responseStatus: number | null;
  lastError: string | null;
  createdAt: string;
}

export interface CallerContext extends AuditContext {
  tokenWorkspaceId?: string;
  ssrfOptions?: SsrfOptions;
}

const WEBHOOK_PUBLIC_SELECT = {
  id: true,
  workspaceId: true,
  url: true,
  events: true,
  databaseIds: true,
  enabled: true,
  createdBy: true,
  failureCount: true,
  disabledReason: true,
  createdAt: true,
} as const;

/** `readable`: the filter ids the caller can read (readableDatabaseIds); the others are hidden and only counted. */
function toWebhookView(
  row: {
    id: string;
    workspaceId: string;
    url: string;
    events: string[];
    databaseIds: string[];
    enabled: boolean;
    createdBy: string;
    failureCount: number;
    disabledReason: string | null;
    createdAt: Date;
  },
  readable: ReadonlySet<string>,
): WebhookView {
  const databaseIds = row.databaseIds.filter((id) => readable.has(id));
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    url: row.url,
    events: row.events as WebhookEvent[],
    databaseIds,
    hiddenDatabaseCount: row.databaseIds.length - databaseIds.length,
    enabled: row.enabled,
    createdBy: row.createdBy,
    failureCount: row.failureCount,
    disabledReason: row.disabledReason,
    createdAt: row.createdAt.toISOString(),
  };
}

/** A delivery payload as a redaction entry (see redaction.ts). Payloads are always objects (enqueue_webhook_event). */
function payloadEntry(payload: Prisma.JsonValue): Entry {
  const p = payload as Prisma.JsonObject;
  return {
    targetType: typeof p.targetType === 'string' ? p.targetType : null,
    targetId: typeof p.targetId === 'string' ? p.targetId : null,
    databaseId: p.databaseId,
  };
}

/**
 * `readable`: when given, each id of the payload the caller cannot read (targetId, databaseId) is returned as null, and
 * auditId too when any id of the event is hidden (the audit row names the content). Ids the caller can read stay.
 */
function toDeliveryView(
  row: {
    id: string;
    webhookId: string;
    workspaceId: string;
    event: string;
    payload: Prisma.JsonValue;
    status: string;
    attempts: number;
    nextAttemptAt: Date;
    responseStatus: number | null;
    lastError: string | null;
    createdAt: Date;
  },
  readable?: ReadableContent,
): WebhookDeliveryView {
  const base = row.payload as Prisma.JsonObject;
  let payload: Prisma.JsonValue = row.payload;
  if (readable) {
    const r = redactEntry(payloadEntry(row.payload), readable);
    if (r.anyHidden) {
      payload = {
        ...base,
        targetId: r.targetId,
        auditId: null,
        ...('databaseId' in base ? { databaseId: (r.databaseId ?? null) as Prisma.JsonValue } : {}),
      };
    }
  }
  return {
    id: row.id,
    webhookId: row.webhookId,
    workspaceId: row.workspaceId,
    event: row.event,
    payload,
    status: row.status,
    attempts: row.attempts,
    nextAttemptAt: row.nextAttemptAt.toISOString(),
    responseStatus: row.responseStatus,
    lastError: row.lastError,
    createdAt: row.createdAt.toISOString(),
  };
}

function assertTokenWorkspace(workspaceId: string, tokenWorkspaceId?: string): void {
  if (tokenWorkspaceId && tokenWorkspaceId !== workspaceId) {
    throw new ForbiddenError();
  }
}

/**
 * Every id must be a database of `workspaceId` whose host page is not in the trash and that the caller can read. Runs
 * under the caller's identity, so database RLS (can_read_page_in_workspace) decides readability.
 */
async function assertReadableDatabases(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  databaseIds: string[],
): Promise<void> {
  const found = await tx.database.findMany({
    where: { id: { in: databaseIds }, workspaceId, page: { deletedAt: null } },
    select: { id: true },
  });
  if (found.length !== databaseIds.length) throw new WebhookDatabaseFilterError();
}

/**
 * The ids among `databaseIds` the caller can read, by the same rule as assertReadableDatabases (a database of the
 * workspace, host page not in the trash, database RLS). Webhook and delivery reads show only these.
 */
async function readableDatabaseIds(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  databaseIds: string[],
): Promise<Set<string>> {
  if (databaseIds.length === 0) return new Set();
  const found = await tx.database.findMany({
    where: { id: { in: databaseIds }, workspaceId, page: { deletedAt: null } },
    select: { id: true },
  });
  return new Set(found.map((d) => d.id));
}

export interface CreateWebhookInput {
  url: string;
  events: WebhookEvent[];
  /** Unique ids (the route checks), at most MAX_WEBHOOK_DATABASE_IDS. Absent or empty = no filter. */
  databaseIds?: string[];
  enabled?: boolean;
}

export async function createWebhook(
  userId: string,
  workspaceId: string,
  input: CreateWebhookInput,
  ctx?: CallerContext,
): Promise<CreatedWebhook> {
  assertTokenWorkspace(workspaceId, ctx?.tokenWorkspaceId);
  const uniqueEvents = [...new Set(input.events)];

  // Validate role and config before DNS lookup so unauthorized callers never trigger outbound DNS.
  await withIdentity(userId, async (tx) => {
    await requireRole(tx, userId, workspaceId, 'members.manage');
  });

  if (!isWebhooksConfigured()) {
    throw new WebhooksDisabledError();
  }

  await validateWebhookUrl(input.url, ctx?.ssrfOptions);

  const plaintextSecret = generateWebhookSecret();
  const secretEncrypted = encryptWebhookSecret(plaintextSecret);

  return withIdentity(userId, async (tx) => {
    await requireRole(tx, userId, workspaceId, 'members.manage');

    const count = await tx.webhook.count({ where: { workspaceId } });
    if (count >= MAX_WEBHOOKS_PER_WORKSPACE) {
      throw new WebhookLimitError();
    }
    const databaseIds = input.databaseIds ?? [];
    if (databaseIds.length > 0) await assertReadableDatabases(tx, workspaceId, databaseIds);

    const created = await tx.webhook.create({
      data: {
        workspaceId,
        url: input.url,
        secretEncrypted,
        events: uniqueEvents,
        databaseIds,
        enabled: input.enabled ?? true,
        createdBy: userId,
        urlSetBy: userId,
      },
      select: WEBHOOK_PUBLIC_SELECT,
    });

    await audit(
      {
        workspaceId,
        actorUserId: userId,
        actorKind: 'user',
        action: AUDIT_ACTIONS.WEBHOOK_CREATE,
        targetType: 'webhook',
        targetId: created.id,
        ip: ctx?.ip,
        requestId: ctx?.requestId,
        meta: { events: uniqueEvents, enabled: created.enabled, databaseFilter: databaseIds.length },
      },
      tx,
      { strict: true },
    );

    return {
      // Every id was just checked readable by this caller.
      ...toWebhookView(created, new Set(databaseIds)),
      secret: plaintextSecret,
    };
  });
}

export async function listWebhooks(
  userId: string,
  workspaceId: string,
  ctx?: CallerContext,
): Promise<{ items: WebhookView[] }> {
  assertTokenWorkspace(workspaceId, ctx?.tokenWorkspaceId);

  return withIdentity(userId, async (tx) => {
    await requireRole(tx, userId, workspaceId, 'members.manage');
    const rows = await tx.webhook.findMany({
      where: { workspaceId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: WEBHOOK_PUBLIC_SELECT,
    });
    const readable = await readableDatabaseIds(tx, workspaceId, [...new Set(rows.flatMap((r) => r.databaseIds))]);
    return { items: rows.map((r) => toWebhookView(r, readable)) };
  });
}

export interface UpdateWebhookInput {
  url?: string;
  events?: WebhookEvent[];
  /** Replaces the filter; [] clears it. */
  databaseIds?: string[];
  enabled?: boolean;
}

export async function updateWebhook(
  userId: string,
  webhookId: string,
  input: UpdateWebhookInput,
  ctx?: CallerContext,
): Promise<WebhookView> {
  if (input.url !== undefined) {
    // Verify caller can access this webhook (and may change its url) before triggering DNS lookup.
    await withIdentity(userId, async (tx) => {
      const row = await tx.webhook.findFirst({
        where: { id: webhookId },
        select: { id: true, workspaceId: true, databaseIds: true },
      });
      if (!row) throw new NotFoundError();
      assertTokenWorkspace(row.workspaceId, ctx?.tokenWorkspaceId);
      const readable = await readableDatabaseIds(tx, row.workspaceId, row.databaseIds);
      if (readable.size !== row.databaseIds.length) throw new WebhookHiddenDatabasesError();
      if (await creatorTeamspaceHidden(tx, row.id)) throw new WebhookHiddenTeamspacesError();
    });
    await validateWebhookUrl(input.url, ctx?.ssrfOptions);
  }

  return withIdentity(userId, async (tx) => {
    const existing = await tx.webhook.findFirst({
      where: { id: webhookId },
      select: WEBHOOK_PUBLIC_SELECT,
    });
    if (!existing) throw new NotFoundError();
    assertTokenWorkspace(existing.workspaceId, ctx?.tokenWorkspaceId);

    const uniqueEvents = input.events !== undefined ? [...new Set(input.events)] : undefined;
    const readableExisting = await readableDatabaseIds(tx, existing.workspaceId, existing.databaseIds);
    // A filter the caller cannot fully read allows only { enabled: false }: replacing it would drop ids the caller cannot
    // see, and a new url, new events or re-enabling would redirect row events of databases the caller cannot read.
    if (readableExisting.size !== existing.databaseIds.length && !isDisableOnly(input)) {
      throw new WebhookHiddenDatabasesError();
    }
    // Read in the same transaction as the write, through the definer function, so the answer is the creator's real
    // teamspaces, not what the caller's row policies show.
    if (!isDisableOnly(input) && (await creatorTeamspaceHidden(tx, existing.id))) {
      throw new WebhookHiddenTeamspacesError();
    }
    if (input.databaseIds !== undefined && input.databaseIds.length > 0) {
      await assertReadableDatabases(tx, existing.workspaceId, input.databaseIds);
    }
    const reEnabling = input.enabled === true && !existing.enabled;
    const changedFields: string[] = [];
    if (input.url !== undefined) changedFields.push('url');
    if (uniqueEvents !== undefined) changedFields.push('events');
    if (input.databaseIds !== undefined) changedFields.push('databaseIds');
    if (input.enabled !== undefined) changedFields.push('enabled');

    const updated = await tx.webhook.update({
      where: { id: existing.id },
      data: {
        ...(input.url !== undefined ? { url: input.url } : {}),
        ...(uniqueEvents !== undefined ? { events: uniqueEvents } : {}),
        ...(input.databaseIds !== undefined ? { databaseIds: input.databaseIds } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(reEnabling ? { failureCount: 0, disabledReason: null } : {}),
        // Whoever sets the url or turns the webhook back on chooses where its events go (audit run-6): the
        // teamspace-join trigger in rls.sql disables a webhook whose creator joins a teamspace this person is not in.
        ...(input.url !== undefined || reEnabling ? { urlSetBy: userId } : {}),
      },
      select: WEBHOOK_PUBLIC_SELECT,
    });

    await audit(
      {
        workspaceId: existing.workspaceId,
        actorUserId: userId,
        actorKind: 'user',
        action: AUDIT_ACTIONS.WEBHOOK_UPDATE,
        targetType: 'webhook',
        targetId: updated.id,
        ip: ctx?.ip,
        requestId: ctx?.requestId,
        meta: { fields: changedFields, enabled: updated.enabled },
      },
      tx,
      { strict: true },
    );

    // A new filter was just checked readable; otherwise the stored one shows as far as the caller can read it.
    return toWebhookView(updated, input.databaseIds !== undefined ? new Set(input.databaseIds) : readableExisting);
  });
}

export async function deleteWebhook(
  userId: string,
  webhookId: string,
  ctx?: CallerContext,
): Promise<{ ok: true; id: string }> {
  return withIdentity(userId, async (tx) => {
    const existing = await tx.webhook.findFirst({
      where: { id: webhookId },
      select: { id: true, workspaceId: true, events: true },
    });
    if (!existing) throw new NotFoundError();
    assertTokenWorkspace(existing.workspaceId, ctx?.tokenWorkspaceId);

    await tx.webhook.delete({ where: { id: existing.id } });

    await audit(
      {
        workspaceId: existing.workspaceId,
        actorUserId: userId,
        actorKind: 'user',
        action: AUDIT_ACTIONS.WEBHOOK_DELETE,
        targetType: 'webhook',
        targetId: existing.id,
        ip: ctx?.ip,
        requestId: ctx?.requestId,
        meta: { events: existing.events },
      },
      tx,
      { strict: true },
    );

    return { ok: true, id: existing.id };
  });
}

export async function enqueueTestPing(
  userId: string,
  webhookId: string,
  ctx?: CallerContext,
): Promise<WebhookDeliveryView> {
  return withIdentity(userId, async (tx) => {
    const existing = await tx.webhook.findFirst({
      where: { id: webhookId },
      select: { id: true, workspaceId: true },
    });
    if (!existing) throw new NotFoundError();
    assertTokenWorkspace(existing.workspaceId, ctx?.tokenWorkspaceId);

    // Per-workspace cap, serialised by a transaction-scoped advisory lock so concurrent pings cannot all pass the count.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('webhook_ping:' || ${existing.workspaceId}::text))`;
    const recentPings = await tx.webhookDelivery.count({
      where: {
        workspaceId: existing.workspaceId,
        event: WEBHOOK_PING_EVENT,
        createdAt: { gte: new Date(Date.now() - 60 * 60 * 1000) },
      },
    });
    if (recentPings >= MAX_TEST_PINGS_PER_HOUR) throw new WebhookPingLimitError();

    const payload: WebhookPayload = {
      event: WEBHOOK_PING_EVENT,
      workspaceId: existing.workspaceId,
      timestamp: new Date().toISOString(),
      actorId: userId,
      targetType: 'webhook',
      targetId: existing.id,
    };

    const created = await tx.webhookDelivery.create({
      data: {
        webhookId: existing.id,
        workspaceId: existing.workspaceId,
        event: WEBHOOK_PING_EVENT,
        payload: payload as unknown as Prisma.InputJsonValue,
        status: 'pending',
        attempts: 0,
        nextAttemptAt: new Date(),
      },
    });

    return toDeliveryView(created);
  });
}

export async function listWebhookDeliveries(
  userId: string,
  webhookId: string,
  opts: { limit: number; cursor?: string },
  ctx?: CallerContext,
): Promise<{ items: WebhookDeliveryView[]; nextCursor: string | null }> {
  return withIdentity(userId, async (tx) => {
    const existing = await tx.webhook.findFirst({
      where: { id: webhookId },
      select: { id: true, workspaceId: true },
    });
    if (!existing) throw new NotFoundError();
    assertTokenWorkspace(existing.workspaceId, ctx?.tokenWorkspaceId);

    const andClauses: Prisma.WebhookDeliveryWhereInput[] = [];
    if (opts.cursor) {
      const sep = opts.cursor.indexOf('|');
      if (sep === -1) {
        andClauses.push({ createdAt: { lt: new Date(opts.cursor) } });
      } else {
        const cursorDate = new Date(opts.cursor.slice(0, sep));
        const cursorId = opts.cursor.slice(sep + 1);
        andClauses.push({
          OR: [
            { createdAt: { lt: cursorDate } },
            { createdAt: cursorDate, id: { lt: cursorId } },
          ],
        });
      }
    }

    const rows = await tx.webhookDelivery.findMany({
      where: {
        webhookId: existing.id,
        ...(andClauses.length > 0 ? { AND: andClauses } : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: opts.limit + 1,
    });

    const hasMore = rows.length > opts.limit;
    const page = hasMore ? rows.slice(0, opts.limit) : rows;
    const tail = hasMore ? page[page.length - 1] : null;
    const nextCursor = tail ? `${tail.createdAt.toISOString()}|${tail.id}` : null;

    // Ids of content the caller cannot read are returned as null (L-1), batched: three lookups per page of history.
    const guards = page.map((r) => guardsOf(payloadEntry(r.payload)));
    const readable = await readableContent(tx, existing.workspaceId, guards);
    return {
      items: page.map((r) => toDeliveryView(r, readable)),
      nextCursor,
    };
  });
}

export async function rotateWebhookSecret(
  userId: string,
  webhookId: string,
  ctx?: CallerContext,
): Promise<CreatedWebhook> {
  return withIdentity(userId, async (tx) => {
    const existing = await tx.webhook.findFirst({
      where: { id: webhookId },
      select: { id: true, workspaceId: true },
    });
    if (!existing) throw new NotFoundError();
    assertTokenWorkspace(existing.workspaceId, ctx?.tokenWorkspaceId);

    if (!isWebhooksConfigured()) {
      throw new WebhooksDisabledError();
    }

    const plaintextSecret = generateWebhookSecret();
    const secretEncrypted = encryptWebhookSecret(plaintextSecret);

    const updated = await tx.webhook.update({
      where: { id: existing.id },
      data: { secretEncrypted },
      select: WEBHOOK_PUBLIC_SELECT,
    });

    await audit(
      {
        workspaceId: existing.workspaceId,
        actorUserId: userId,
        actorKind: 'user',
        action: AUDIT_ACTIONS.WEBHOOK_UPDATE,
        targetType: 'webhook',
        targetId: updated.id,
        ip: ctx?.ip,
        requestId: ctx?.requestId,
        meta: { rotatedSecret: true },
      },
      tx,
      { strict: true },
    );

    return {
      ...toWebhookView(updated, await readableDatabaseIds(tx, existing.workspaceId, updated.databaseIds)),
      secret: plaintextSecret,
    };
  });
}
