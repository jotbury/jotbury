import crypto from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { appUserPrisma } from '../db.ts';
import { withIdentity } from '../middleware/auth.ts';
import { lockAndRequireShareManage } from '../databases/page-access.ts';
import { requirePageAction } from '../permissions.ts';
import { contentToStore, InvalidDocumentError } from '../blocks/service.ts';
import { BODY_LIMIT } from '../page-size.ts';
import { invalidateCollabForShare, recheckCollabPageAccess } from '../collab/invalidate.ts';
import { audit, AUDIT_ACTIONS, type AuditContext } from '../audit.ts';

// Jotbury — public page sharing (Notion-style).
//
// Two halves:
//   1. Authenticated management — a member who can see a page can create/read/
//      revoke its single share link (one high-entropy token per page).
//   2. Public access — a visitor with the token opens ONLY that page. There is no
//      logged-in user, so the workspace RLS would hide everything; instead the
//      public path reads/writes ONLY through the SECURITY DEFINER functions in
//      prisma/rls.sql, which are scoped to the single page named by the token and
//      executable only by the app role. A valid token can never reach any other
//      page, workspace, or user. Edit is gated on the share's permission = 'edit'.

export type SharePermission = 'view' | 'edit';

// 192 random bits, URL-safe (~10^58 possibilities — unguessable, brute-force safe
// in concert with the rate limiter on the public routes).
function randomToken(): string {
  return crypto.randomBytes(24).toString('base64url');
}

// --- 1) Authenticated share management -----------------------------------------

async function requirePageShareManage(
  tx: Prisma.TransactionClient,
  userId: string,
  pageId: string,
): Promise<{ id: string; workspaceId: string }> {
  const page = await requirePageAction(tx, userId, pageId, 'share.manage');
  await lockAndRequireShareManage(tx, page.workspaceId, pageId);
  return { id: page.id, workspaceId: page.workspaceId };
}

export async function createShare(
  userId: string,
  pageId: string,
  permission: SharePermission,
  auditCtx?: AuditContext,
) {
  return withIdentity(userId, async (tx) => {
    const page = await requirePageShareManage(tx, userId, pageId);
    const existing = await tx.pageShare.findUnique({
      where: { pageId },
      select: { id: true, permission: true },
    });
    const share = await tx.pageShare.upsert({
      where: { pageId },
      update: { permission },
      create: { pageId, token: randomToken(), permission, createdBy: userId },
    });
    if (!existing) {
      await audit(
        {
          workspaceId: page.workspaceId,
          actorUserId: userId,
          action: AUDIT_ACTIONS.SHARE_CREATE,
          targetType: 'page',
          targetId: pageId,
          ip: auditCtx?.ip ?? null,
          requestId: auditCtx?.requestId ?? null,
          meta: { shareId: share.id, permission: share.permission },
        },
        tx,
        { strict: true },
      );
    } else if (existing.permission !== permission) {
      await audit(
        {
          workspaceId: page.workspaceId,
          actorUserId: userId,
          action: AUDIT_ACTIONS.SHARE_PERMISSION_CHANGE,
          targetType: 'page',
          targetId: pageId,
          ip: auditCtx?.ip ?? null,
          requestId: auditCtx?.requestId ?? null,
          meta: { shareId: share.id, fromPermission: existing.permission, toPermission: permission },
        },
        tx,
        { strict: true },
      );
    }
    return share;
  });
}

export async function getShare(userId: string, pageId: string) {
  return withIdentity(userId, async (tx) => {
    // Viewers/commenters and teamspace viewers get 403 (ForbiddenError), never the share row or token.
    const page = await requirePageShareManage(tx, userId, pageId);
    return tx.pageShare.findUnique({ where: { pageId: page.id } });
  });
}

export async function revokeShare(userId: string, pageId: string, auditCtx?: AuditContext) {
  const result = await withIdentity(userId, async (tx) => {
    const page = await requirePageShareManage(tx, userId, pageId);
    const deleted = await tx.pageShare.deleteMany({ where: { pageId } });
    if (deleted.count > 0) {
      await audit(
        {
          workspaceId: page.workspaceId,
          actorUserId: userId,
          action: AUDIT_ACTIONS.SHARE_REVOKE,
          targetType: 'page',
          targetId: pageId,
          ip: auditCtx?.ip ?? null,
          requestId: auditCtx?.requestId ?? null,
        },
        tx,
        { strict: true },
      );
    }
    return { ok: true };
  });
  await recheckCollabPageAccess(pageId);
  return result;
}

// --- 2) Public access (no auth) — via the scoped SECURITY DEFINER functions ----

interface PageRowDb {
  id: string; workspace_id: string; parent_id: string | null; title: string;
  icon: string | null; cover: string | null; position: string; is_archived: boolean;
  created_by: string | null; created_at: Date; updated_by: string | null; updated_at: Date;
}
interface BlockRowDb {
  id: string; page_id: string; workspace_id: string; parent_id: string | null;
  position: string; type: string; content: string | null; props: unknown;
  version?: number;
  created_by: string | null; created_at: Date; updated_by: string | null;
  updated_at: Date; deleted_at: Date | null;
}

interface ImageRowDb {
  id: string; page_id: string; workspace_id: string; mime: string; ext: string;
  size_bytes: number; sha256: string; created_by: string; created_at: Date;
}

function mapPage(r: PageRowDb) {
  return {
    id: r.id, workspaceId: r.workspace_id, parentId: r.parent_id, title: r.title,
    icon: r.icon, cover: r.cover, position: r.position, isArchived: r.is_archived,
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}
function mapBlock(r: BlockRowDb) {
  return {
    id: r.id, pageId: r.page_id, parentId: r.parent_id, position: r.position,
    type: r.type, content: r.content, props: r.props,
    version: r.version ?? 1,
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

export interface SharedPage {
  permission: SharePermission;
  page: ReturnType<typeof mapPage>;
  blocks: ReturnType<typeof mapBlock>[];
}

// null when the token is not a valid share (the route maps this to a 404).
//
// The three reads run SEQUENTIALLY, not via Promise.all: three concurrent
// $queryRaw calls can be served on shared pooled connections and read a stale
// transaction snapshot (a share just flipped to 'edit' would still report 'view',
// and a just-added block would be missing). Sequential reads each take a fresh
// READ COMMITTED snapshot. Latency is negligible — three tiny, token-scoped
// queries.
export async function getSharedPage(token: string): Promise<SharedPage | null> {
  const pages = await appUserPrisma.$queryRaw<PageRowDb[]>`SELECT * FROM public.share_get_page(${token})`;
  const permission = await sharePermission(token);
  if (pages.length === 0 || permission === null) return null; // null for a page: withdrawn since the first read
  const blocks = await appUserPrisma.$queryRaw<BlockRowDb[]>`SELECT * FROM public.share_get_blocks(${token})`;
  return {
    permission,
    page: mapPage(pages[0]),
    blocks: blocks.map(mapBlock),
  };
}

/** What a link allows; null when it is unknown, has expired, or its page is deleted. */
export async function sharePermission(token: string): Promise<SharePermission | null> {
  const rows = await appUserPrisma.$queryRaw<{ permission: SharePermission | null }[]>`
    SELECT public.share_get_permission(${token}) AS permission`;
  return rows[0].permission;
}

async function isSharedDocument(token: string, { blockId, type }: UpsertBlockInput): Promise<boolean> {
  const rows = await appUserPrisma.$queryRaw<unknown[]>`
    SELECT 1 FROM public.share_get_blocks(${token}) WHERE id = ${blockId} AND type = 'doc'`;
  return type === 'doc' && rows.length > 0;
}

// Server-side enforcement of pages.allow_indexing: true only for a valid,
// unexpired share whose allow_indexing is true. False for an unknown token, an
// expired link, a deleted page, and every noindex (the default) link. The API
// uses this to set X-Robots-Tag on the public share responses and the /p/<token>
// page shell; an unknown or expired token is always noindex.
export async function shareAllowsIndexing(token: string): Promise<boolean> {
  const rows = await appUserPrisma.$queryRaw<{ ok: boolean }[]>`
    SELECT public.share_allows_indexing(${token}) AS ok
  `;
  return rows[0]?.ok === true;
}

export interface SharedImage {
  id: string;
  pageId: string;
  mime: string;
  ext: string;
  sizeBytes: number;
}

// null when the token is not a valid share OR the image does not belong to the
// shared page (the route maps this to a 404). The read goes through the
// SECURITY DEFINER function share_get_image (prisma/rls.sql), which is scoped
// to the single page named by the token — a valid token can never reach an
// image of any other page.
export async function getSharedImage(token: string, imageId: string): Promise<SharedImage | null> {
  const rows = await appUserPrisma.$queryRaw<ImageRowDb[]>`
    SELECT * FROM public.share_get_image(${token}, ${imageId})
  `;
  // share_get_image RETURNS a single composite, so a miss comes back as one all-NULL row, not zero rows.
  if (rows.length === 0 || rows[0].id == null) return null;
  const r = rows[0];
  return { id: r.id, pageId: r.page_id, mime: r.mime, ext: r.ext, sizeBytes: r.size_bytes };
}

export class ReadOnlyShareError extends Error {
  constructor() { super('read-only share'); }
}
export class BlockTooLargeError extends Error {}
export class InvalidShareError extends Error {
  constructor() { super('invalid share'); }
}
/** Another version of the page is stored than the one that the visitor's page shows, or the link would add something to it. */
export class SharedPageChangedError extends Error {
  /** Where the page's document is now, for a visitor who wants to replace it all the same; null when there is none. */
  stored: { id: string; position: string; version: number } | null = null;
}

/** Links have made as much page history on this page in 24 hours as they may. */
export class TooMuchLinkHistoryError extends Error {
  /** Seconds until the oldest entry is no longer counted. */
  retryAfter = 0;
}

export interface UpsertBlockInput {
  blockId: string;
  parentId?: string | null;
  position: string;
  type: string;
  content?: string | null;
  props?: Record<string, unknown>;
  baseVersion?: number;
  writer?: string;
}

// Prisma wraps a raw-query failure as code P2010 and carries the Postgres error
// code inside the message ("Raw query failed. Code: `42501`. ..."). The share
// functions raise 42501 = read-only share, P0002 = invalid share.
function mapDbError(e: unknown): Error {
  const msg = (e as { message?: string })?.message ?? '';
  const m = msg.match(/Code: `([A-Z0-9]+)`/);
  const pgCode = m?.[1];
  if (pgCode === '42501') return new ReadOnlyShareError();
  if (pgCode === 'P0002') return new InvalidShareError();
  if (pgCode === '22023') return new InvalidDocumentError();
  if (pgCode === 'WH409') return new SharedPageChangedError();
  if (pgCode === 'WH429') return Object.assign(new TooMuchLinkHistoryError(), { retryAfter: Number(/in (\d+) seconds/.exec(msg)?.[1]) });
  return e as Error;
}

export async function upsertSharedBlock(token: string, input: UpsertBlockInput): Promise<ReturnType<typeof mapBlock>> {
  // The public page only ever replaces the document it opened. Any other id is refused, or is the first document of an empty
  // page (share_upsert_block), and that keeps the size it always had.
  if (Buffer.byteLength(input.content ?? '') > BODY_LIMIT && !(await isSharedDocument(token, input))) throw new BlockTooLargeError();
  try {
    // Enforce the same id-only image invariant here as on the authenticated
    // block routes (security review, 2026-11-18): the share write path is an
    // anonymous surface, so a crafted doc with a src/data: image node must not
    // be stored verbatim. sanitizeDocContent drops the src and keeps only a
    // valid UUID imageId (or drops the node).
    const content = contentToStore(input.type, input.content ?? null);
    return await appUserPrisma.$transaction(async (tx) => {
      // Read by share_upsert_block (rls.sql, block 38), for this transaction only. '' is as good as not set.
      await tx.$executeRaw`
        SELECT set_config('app.share_base_version', ${String(input.baseVersion ?? '')}, true),
               set_config('app.share_writer', ${input.writer ?? ''}, true)`;
      const rows = await tx.$queryRaw<BlockRowDb[]>`
        SELECT * FROM public.share_upsert_block(
          ${token}, ${input.blockId}, ${input.parentId ?? null}, ${input.position},
          ${input.type}, ${content ?? null}, ${JSON.stringify(input.props ?? {})}::jsonb
        )`;
      if (rows.length === 0) throw new InvalidShareError();
      if (input.type === 'doc' || rows[0].type === 'doc') {
        await invalidateCollabForShare(token, tx);
      }
      return mapBlock(rows[0]);
    });
  } catch (e) {
    if (e instanceof InvalidDocumentError || e instanceof InvalidShareError || e instanceof ReadOnlyShareError) throw e;
    const error = mapDbError(e);
    if (error instanceof SharedPageChangedError) {
      const doc = (await getSharedPage(token))?.blocks.find((b) => b.type === 'doc');
      if (doc) error.stored = { id: doc.id, position: doc.position, version: doc.version };
    }
    throw error;
  }
}

export async function deleteSharedBlock(token: string, blockId: string): Promise<void> {
  try {
    await appUserPrisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT public.share_delete_block(${token}, ${blockId})`;
      await invalidateCollabForShare(token, tx);
    });
  } catch (e) {
    if (e instanceof InvalidShareError || e instanceof ReadOnlyShareError) throw e;
    throw mapDbError(e);
  }
}
