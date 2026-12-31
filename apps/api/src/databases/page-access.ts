import type { Prisma } from '@prisma/client';
import { ForbiddenError, NotFoundError, requirePageAction } from '../permissions.ts';
import { ensurePagesLocked, isPageLoopError } from '../page-locks.ts';

export type PageVisibility = 'workspace' | 'teamspace' | 'private';

export interface InheritedPageScope {
  visibility: PageVisibility;
  teamspaceId: string | null;
}

export async function canWritePageById(tx: Prisma.TransactionClient, pageId: string): Promise<boolean> {
  const rows = await tx.$queryRawUnsafe<{ allowed: boolean }[]>(
    `SELECT public.can_write_page_by_id($1) AS allowed`,
    pageId,
  );
  return rows[0]?.allowed === true;
}

/** Of `pageIds`, those the caller can write to: the rule row-level security applies to a page's cells. */
export async function editablePageIds(tx: Prisma.TransactionClient, pageIds: readonly string[]): Promise<Set<string>> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT t.id FROM (SELECT DISTINCT unnest(${pageIds}::text[]) AS id) t WHERE public.can_write_page_by_id(t.id)`;
  return new Set(rows.map((r) => r.id));
}

/**
 * For the write of a page that was allowed a moment ago: turns the database's own refusal into the usual 403. The
 * caller's role or the page's lock changed in between (no such row for them, P2025; not allowed, 42501), or the page
 * would end up inside itself through pages they cannot see (page_loop: not a word about what lies between).
 */
export function refusedWrite(e: unknown): never {
  const { code, message, meta } = e as { code?: string; message?: string; meta?: { code?: string } };
  const notAllowed = meta?.code === '42501' || message?.includes('code: "42501"'); // as a raw query reports it, and any other
  if (code === 'P2025' || notAllowed || isPageLoopError(e)) throw new ForbiddenError();
  throw e;
}

/**
 * Sharing rights on a page: page-level write that does not come from an editor grant, which allows editing only. On a
 * PRIVATE page that is its creator; on a page of a teamspace its editors, and owners and admins of the workspace. Backed by public.can_manage_page_share, the same check the guest-invite functions use.
 */
export async function canManagePageShare(tx: Prisma.TransactionClient, pageId: string): Promise<boolean> {
  const rows = await tx.$queryRawUnsafe<{ allowed: boolean }[]>(
    `SELECT public.can_manage_page_share($1) AS allowed`,
    pageId,
  );
  return rows[0]?.allowed === true;
}

/**
 * Take the page's lock, then require sharing rights on it, in the caller's transaction. The lock makes a concurrent
 * creator's move to private (which holds the same lock) finish first, so the check sees it and the share or grant
 * write that follows cannot land on a page that just turned private (review, audit run-6).
 */
export async function lockAndRequireShareManage(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  pageId: string,
): Promise<void> {
  await ensurePagesLocked(tx, workspaceId, [pageId]);
  if (!(await canManagePageShare(tx, pageId))) throw new ForbiddenError();
}

export async function requirePageWriteAccess(
  tx: Prisma.TransactionClient,
  userId: string,
  pageId: string,
): Promise<{ id: string; workspaceId: string }> {
  const page = await requirePageAction(tx, userId, pageId, 'content.write');
  if (!(await canWritePageById(tx, pageId))) {
    throw new ForbiddenError();
  }
  return { id: page.id, workspaceId: page.workspaceId };
}

/**
 * Resolve inherited visibility and teamspaceId from a parent page (for database host pages)
 * or a database's host page (for database rows and template sample rows).
 * If sourcePageId is null/undefined, defaults to workspace visibility.
 * When requireWrite is true (default), also verifies the caller can write to the source page
 * (throwing 404 if invisible or 403 if read-only, e.g. teamspace viewer).
 */
export async function resolveInheritedPageScope(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  sourcePageId: string | null | undefined,
  opts: { requireNonRowParent?: boolean; requireWrite?: boolean } = {},
): Promise<InheritedPageScope> {
  if (!sourcePageId) {
    return { visibility: 'workspace', teamspaceId: null };
  }
  const source = await tx.page.findFirst({
    where: {
      id: sourcePageId,
      workspaceId,
      ...(opts.requireNonRowParent ? { databaseId: null } : {}),
    },
    select: { id: true, visibility: true, teamspaceId: true },
  });
  if (!source) throw new NotFoundError();
  if (opts.requireWrite !== false && !(await canWritePageById(tx, source.id))) {
    throw new ForbiddenError();
  }
  const visibility: PageVisibility =
    source.visibility === 'private' || source.visibility === 'teamspace'
      ? source.visibility
      : 'workspace';
  return {
    visibility,
    teamspaceId: visibility === 'teamspace' ? (source.teamspaceId ?? null) : null,
  };
}

/**
 * Single page-construction helper used by database host pages, database rows,
 * and template host/sample pages so visibility and teamspaceId are always inherited.
 */
export function buildInheritedPageData(params: {
  id?: string;
  workspaceId: string;
  parentId: string | null;
  databaseId: string | null;
  title: string;
  icon: string | null;
  position: string;
  userId: string;
  scope: InheritedPageScope;
}): Prisma.PageUncheckedCreateInput {
  return {
    ...(params.id ? { id: params.id } : {}),
    workspaceId: params.workspaceId,
    parentId: params.parentId,
    databaseId: params.databaseId,
    visibility: params.scope.visibility,
    teamspaceId: params.scope.teamspaceId,
    title: params.title,
    icon: params.icon,
    position: params.position,
    createdBy: params.userId,
    updatedBy: params.userId,
  };
}

/**
 * Row writes (add, edit, delete, reorder, copy, import) on a database, checked against its hosting page: write
 * access as usual, except that "Lock database" does not apply to rows.
 */
export async function canWriteDatabaseRows(tx: Prisma.TransactionClient, hostPageId: string): Promise<boolean> {
  const rows = await tx.$queryRawUnsafe<{ allowed: boolean }[]>(
    `SELECT public.can_write_database_rows($1) AS allowed`,
    hostPageId,
  );
  return rows[0]?.allowed === true;
}

export async function requireRowWriteAccess(
  tx: Prisma.TransactionClient,
  userId: string,
  hostPageId: string,
): Promise<void> {
  await requirePageAction(tx, userId, hostPageId, 'content.write');
  if (!(await canWriteDatabaseRows(tx, hostPageId))) throw new ForbiddenError();
}

export class DatabaseLockedError extends Error {
  constructor() {
    super('database is locked: unlock it to change its properties or views');
  }
}

/**
 * "Lock database" (the hosting page's lock): schema and view changes are refused for everyone, owners and admins
 * included, until it is unlocked. Rows are not frozen (requireRowWriteAccess).
 */
export async function requireDatabaseUnlocked(tx: Prisma.TransactionClient, pageId: string): Promise<void> {
  if (await isPageLocked(tx, pageId)) throw new DatabaseLockedError();
}

export async function isPageLocked(tx: Prisma.TransactionClient, pageId: string): Promise<boolean> {
  const page = await tx.page.findFirst({ where: { id: pageId }, select: { locked: true } });
  return page?.locked === true;
}

/** Interactive transaction budget for bulk writes; stays under the 100 s gateway limit in front of the app. */
export const BULK_WRITE = { timeout: 90_000 };
