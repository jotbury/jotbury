import { isDeepStrictEqual } from 'node:util';
import type { Prisma } from '@prisma/client';
import { STREAM_MARK_SANITIZERS, STREAM_NODE_SANITIZERS } from './streams/registry.ts';
import { sanitizeBlockColor } from './streams/edit2.ts';
import { splitCallout, splitCallouts } from './callout-lines.ts';
import { positionAfter, canToggleHeading, clampTodoIndent, normalizeCodeLanguage, normalizeImageLayout } from '@jotbury/shared';
import { withIdentity } from '../middleware/auth.ts';
import { appUserPrisma } from '../db.ts';
import { NotFoundError } from '../pages/service.ts';
import { can, ForbiddenError, getMemberRole, requireRole } from '../permissions.ts';
import { canWritePageById, requirePageWriteAccess } from '../databases/page-access.ts';
import { parseDocJson, recordVersion } from '../history/service.ts';
import { audit, AUDIT_ACTIONS, type AuditContext } from '../audit.ts';
import { mentionsBefore, noMentionAuthors, notifyLiveMentions, noteUnconfirmed, type MentionAuthors } from './live-mentions.ts';
import { collectDocMentionNotifications, sendDocMentionEmails, type DocMentionPlan } from './mentions.ts';
import { flushCollabRoom, hasLiveEdits, refuseIfOthersLive, replaceLiveDoc } from '../collab/invalidate.ts';
import { assertFitsLive } from '../collab/live-size.ts';
import { BODY_LIMIT, partsCounter } from '../page-size.ts';
import { ensurePagesLocked } from '../page-locks.ts';
import { watched, type WriteWatch } from '../write-watch.ts';
import { afterCursor, type ListPage } from '../ordering.ts';
import { storableJson } from '../storable-text.ts';
import type { DocNode } from './doc-edit.ts';

export async function acquirePageDocLock(tx: Prisma.TransactionClient, pageId: string): Promise<void> {
  await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtextextended(${pageId}, 0))) AS l`;
}

const CONTENT_AUDIT_WINDOW_MS = 5 * 60 * 1000;

async function shouldAuditContentUpdate(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  pageId: string,
  userId: string,
  canReadAudit: boolean,
): Promise<boolean> {
  const cutoff = new Date(Date.now() - CONTENT_AUDIT_WINDOW_MS);
  if (canReadAudit) {
    const recent = await tx.auditLog.findFirst({
      where: {
        workspaceId,
        actorUserId: userId,
        action: AUDIT_ACTIONS.PAGE_CONTENT_UPDATE,
        targetId: pageId,
        createdAt: { gte: cutoff },
      },
      select: { id: true },
    });
    return !recent;
  }
  const recentVersion = await tx.pageVersion.findFirst({
    where: {
      pageId,
      authorUserId: userId,
      reason: 'edit',
      OR: [{ createdAt: { gte: cutoff } }, { mergedAt: { gte: cutoff } }],
      // The words of a refused save have changed nothing on the page (keep-refused.ts).
      NOT: { contentHash: { startsWith: 'asked:' } },
    },
    select: { id: true },
  });
  return !recentVersion;
}

// A page is accessible only if RLS returns it (i.e. the caller is in its
// workspace). Returns the page (with its workspace id, needed to stamp blocks).
async function assertPage(tx: Prisma.TransactionClient, pageId: string) {
  const page = await tx.page.findFirst({ where: { id: pageId }, select: { id: true, workspaceId: true } });
  if (!page) throw new NotFoundError();
  return page;
}

// API-boundary sanitisation of the image node (review 2026-11-17): the {imageId, alt}
// invariant is enforced where the doc is STORED, not only in the web client, so an alternate
// client (or a direct API call) cannot persist a src / data: URI / arbitrary URL in an image
// node. An image node without a valid UUID imageId is dropped; every other attr is stripped.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A document deeper or larger than this is refused (400), not walked: sanitizeNode is recursive, so an
// attacker-chosen nesting depth would otherwise overflow the stack (500) on the authenticated and the
// anonymous share-write path (review 2026-11-19). Real pages are a few levels deep.
export const MAX_DOC_DEPTH = 64;
export const MAX_DOC_NODES = 50_000;

/**
 * Iterative size check for a document object that came from a caller, run BEFORE anything recursive touches it
 * (JSON.stringify overflows the stack on deep nesting). Counts every object and array, in `content` and in `attrs`
 * alike, so no part of the value can be nested deeper than a real document ever is. Throws InvalidDocumentError.
 */
export function assertDocWithinLimits(value: object): void {
  const maxDepth = MAX_DOC_DEPTH * 2 + 8; // a node nests through its content array: two JSON levels per document level
  const maxContainers = MAX_DOC_NODES * 2;
  const stack: Array<{ v: object; d: number }> = [{ v: value, d: 1 }];
  let seen = 0;
  while (stack.length > 0) {
    const { v, d } = stack.pop()!;
    if (d > maxDepth || ++seen > maxContainers) throw new InvalidDocumentError();
    for (const child of Array.isArray(v) ? v : Object.values(v)) {
      if (child !== null && typeof child === 'object') stack.push({ v: child, d: d + 1 });
    }
  }
}

/** Why a document was refused: a size limit (depth, node count), or content that is not a document at all. Callers
 *  that only refuse keep refusing either way; collab uses it so that crossing a size limit is not treated as
 *  forbidden content (pen test 2026-12-21 F3). The default message is the size-limit one. */
export type InvalidDocumentKind = 'limit' | 'content';

export class InvalidDocumentError extends Error {
  readonly kind: InvalidDocumentKind;
  constructor(message?: string) {
    super(message ?? 'document too deeply nested or too large');
    this.kind = message === undefined ? 'limit' : 'content';
  }
}

export interface ConflictDetails {
  currentVersion: number;
  updatedAt: Date;
  updatedBy: string | null;
}

export class ConflictError extends Error {
  readonly currentVersion: number;
  readonly updatedAt: Date;
  readonly updatedBy: string | null;

  constructor(details: ConflictDetails) {
    super('conflict');
    this.currentVersion = details.currentVersion;
    this.updatedAt = details.updatedAt;
    this.updatedBy = details.updatedBy;
  }
}

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.min(max, Math.max(min, Math.round(val)));
}

// ALLOWLIST sanitiser built from the editor's real schema (apps/web/src/Editor.tsx: StarterKit with heading levels 1 to 4,
// Image, TaskList/TaskItem, Toggle/ToggleSummary/ToggleContent, Callout, Table/TableRow/TableHeader/TableCell, PageLink).
// Anything not listed is dropped: unknown node types (script, iframe, svg, ...), unknown marks (including link: the editor
// has no link mark, and a stored mark the schema does not know would also fail to load in the editor), unknown attributes,
// and unknown keys on a node. A node type is only added here together with the matching editor extension.
const MAX_TEXT_LENGTH = 200_000;

const ALLOWED_MARKS = new Set(['bold', 'italic', 'strike', 'code']);

// Node types that carry no attributes at all.
const PLAIN_NODES = new Set([
  'bulletList',
  'horizontalRule',
  'hardBreak',
  'taskList',
  'toggleSummary',
  'toggleContent',
]);

// Node types that carry only optional blockColor (edit2 stream).
const BLOCK_COLOR_NODES = new Set(['paragraph', 'listItem', 'blockquote']);

function sanitizeMarks(marks: unknown): Array<{ type: string; attrs?: Record<string, unknown> }> {
  if (!Array.isArray(marks)) return [];
  const out: Array<{ type: string; attrs?: Record<string, unknown> }> = [];
  for (const m of marks) {
    if (m === null || typeof m !== 'object' || Array.isArray(m)) continue;
    const rec = m as Record<string, unknown>;
    const type = rec.type;
    if (typeof type !== 'string' || out.some((x) => x.type === type)) continue;
    if (ALLOWED_MARKS.has(type)) {
      out.push({ type });
      continue;
    }
    // Marks registered by a build stream (apps/api/src/blocks/streams/*.ts) sanitise their own attrs.
    const ext = Object.hasOwn(STREAM_MARK_SANITIZERS, type) ? STREAM_MARK_SANITIZERS[type] : undefined;
    if (ext) {
      const a = ext(attrsOf(rec));
      if (a !== null) out.push(Object.keys(a).length > 0 ? { type, attrs: a } : { type });
    }
  }
  return out;
}

function attrsOf(n: Record<string, unknown>): Record<string, unknown> {
  return n.attrs !== null && typeof n.attrs === 'object' && !Array.isArray(n.attrs)
    ? (n.attrs as Record<string, unknown>)
    : {};
}

function sanitizeChildren(
  n: Record<string, unknown>,
  depth: number,
  budget: { nodes: number },
  enforceLimits: boolean,
): unknown[] | undefined {
  if (!Array.isArray(n.content)) return undefined;
  return (n.content as unknown[])
    .map((c) => sanitizeNode(c, depth + 1, budget, enforceLimits))
    .filter((c) => c !== null)
    .flatMap((c) => splitCallout(c, n.type));
}

function sanitizeNode(node: unknown, depth: number, budget: { nodes: number }, enforceLimits: boolean): unknown {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return null;
  if (enforceLimits && (depth > MAX_DOC_DEPTH || ++budget.nodes > MAX_DOC_NODES)) throw new InvalidDocumentError();
  const n = node as Record<string, unknown>;
  const type = n.type;
  if (typeof type !== 'string') return null;
  const attrs = attrsOf(n);
  const children = (): { content?: unknown[] } => {
    const c = sanitizeChildren(n, depth, budget, enforceLimits);
    return c === undefined ? {} : { content: c };
  };

  if (type === 'doc') return { type: 'doc', ...children() };
  if (type === 'text') {
    if (typeof n.text !== 'string') return null;
    const marks = sanitizeMarks(n.marks);
    const text = enforceLimits ? n.text.slice(0, MAX_TEXT_LENGTH) : n.text;
    // Left out when nothing would be stored of it (storableJson drops NULs): no editor can open a page with an empty text.
    if (!/[^\0]/.test(text)) return null;
    return { type: 'text', text, ...(marks.length > 0 ? { marks } : {}) };
  }
  if (PLAIN_NODES.has(type)) return { type, ...children() };
  if (BLOCK_COLOR_NODES.has(type)) {
    const blockColor = sanitizeBlockColor(attrs.blockColor);
    return blockColor ? { type, attrs: { blockColor }, ...children() } : { type, ...children() };
  }
  // table and tableRow keep an empty attrs object (the existing storage shape).
  if (type === 'table' || type === 'tableRow') return { type, attrs: {}, ...children() };
  if (type === 'heading') {
    const blockColor = sanitizeBlockColor(attrs.blockColor);
    const level = clampInt(attrs.level, 1, 4, 1);
    // Only H1 to H3 can be toggle headings.
    const collapsible = typeof attrs.collapsible === 'boolean' ? attrs.collapsible && canToggleHeading(level) : undefined;
    const open = typeof attrs.open === 'boolean' ? attrs.open : undefined;
    return {
      type,
      attrs: {
        level,
        ...(collapsible !== undefined ? { collapsible } : {}),
        ...(open !== undefined ? { open } : {}),
        ...(blockColor ? { blockColor } : {}),
      },
      ...children(),
    };
  }
  if (type === 'orderedList') {
    return { type, attrs: { start: clampInt(attrs.start, 1, 1_000_000, 1) }, ...children() };
  }
  if (type === 'codeBlock') {
    // Fixed language list (packages/shared editor-blocks.ts); a known alias is stored as its id, anything else as plain text.
    return { type, attrs: { language: normalizeCodeLanguage(attrs.language) }, ...children() };
  }
  if (type === 'taskItem') {
    const indent = clampTodoIndent(attrs.indent);
    return { type, attrs: { checked: attrs.checked === true, ...(indent > 0 ? { indent } : {}) }, ...children() };
  }
  if (type === 'toggle') return { type, attrs: { open: attrs.open === true }, ...children() };
  if (type === 'image') {
    const imageId = typeof attrs.imageId === 'string' && UUID_RE.test(attrs.imageId) ? attrs.imageId : null;
    if (!imageId) return null; // an image node with no valid imageId is dropped
    const alt = typeof attrs.alt === 'string' ? attrs.alt.slice(0, 1000) : '';
    return { type: 'image', attrs: { imageId, alt, ...normalizeImageLayout(attrs) } };
  }
  if (type === 'pageLink') {
    const pageId = typeof attrs.pageId === 'string' && UUID_RE.test(attrs.pageId) ? attrs.pageId : null;
    if (!pageId) return null;
    return { type: 'pageLink', attrs: { pageId } };
  }
  if (type === 'tableCell' || type === 'tableHeader') {
    const colspan = clampInt(attrs.colspan, 1, 20, 1);
    const rowspan = clampInt(attrs.rowspan, 1, 20, 1);
    const colwidth =
      Array.isArray(attrs.colwidth) &&
      attrs.colwidth.length <= 20 &&
      attrs.colwidth.every((w) => typeof w === 'number' && Number.isInteger(w) && w >= 20 && w <= 2000)
        ? [...(attrs.colwidth as number[])]
        : null;
    return { type, attrs: { colspan, rowspan, colwidth }, ...children() };
  }
  // Node types registered by a build stream (apps/api/src/blocks/streams/*.ts).
  const ext = Object.hasOwn(STREAM_NODE_SANITIZERS, type) ? STREAM_NODE_SANITIZERS[type] : undefined;
  if (ext) {
    const addChild = (child: { type: string }) => sanitizeNode(child, depth + 1, budget, enforceLimits);
    return ext(attrs, { clampInt, UUID_RE, children, addChild });
  }
  return null; // not in the editor schema: dropped (with its whole subtree)
}

// Only "doc" blocks carry the Tiptap document; other block types are left untouched.
// `enforceLimits: false` is for collab's classification only (collab/validate.ts): it lifts the depth and node-count
// limits and the text cut, to tell a document that is refused only for its size from one with forbidden content. The
// caller must bound the document's depth itself (sanitizeNode is recursive). Every other caller keeps the default.
export function sanitizeDocContent(
  type: string,
  content: string | null | undefined,
  opts: { enforceLimits?: boolean } = {},
): string | null | undefined {
  if (type !== 'doc' || typeof content !== 'string') return content;
  // An empty string would skip parsing and be stored as-is; normalise it to the canonical empty document.
  if (content.length === 0) return JSON.stringify({ type: 'doc', content: [] });
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new InvalidDocumentError('invalid document JSON');
  }
  if (
    parsed === null ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    (parsed as Record<string, unknown>).type !== 'doc'
  ) {
    throw new InvalidDocumentError('document root must be a doc object');
  }
  // Last, so that it also covers a text or an attribute that sanitizeNode has just cut in the middle of an emoji.
  return storableJson(sanitizeNode(parsed, 0, { nodes: 0 }, opts.enforceLimits !== false));
}

export interface CreateBlockInput {
  type: string;
  content?: string | null;
  props?: Record<string, unknown>;
  parentId?: string | null;
  position?: string | null;
  /** Only if nobody else is live on the page (OthersLiveError). */
  onlyIfAlone?: boolean;
  /** Refused with a ConflictError once the caller's right to write is checked, before anything is written (keep-refused.ts). */
  neverWrite?: boolean;
}

/** Carries work that must happen AFTER the surrounding transaction commits (e-mails). */
export interface BlockWriteSink {
  mentionPlan: DocMentionPlan | null;
}

/** sanitizeDocContent for content that a caller sent to be stored: a page that live editing could not keep is refused. */
export function contentToStore(type: string, content: string | null | undefined): string | null | undefined {
  if (type === 'doc' && content && content.length > BODY_LIMIT && partsCounter()(Buffer.from(content))) {
    throw new InvalidDocumentError(); // before it is parsed: see partsCounter
  }
  const sanitized = sanitizeDocContent(type, content);
  if (type === 'doc' && sanitized) assertFitsLive(sanitized);
  return sanitized;
}

export async function createBlockInTx(
  tx: Prisma.TransactionClient,
  userId: string,
  pageId: string,
  input: CreateBlockInput,
  auditCtx?: AuditContext,
  sink?: BlockWriteSink,
  watch?: WriteWatch,
) {
  const page = await requirePageWriteAccess(tx, userId, pageId);
  if (input.neverWrite) {
    const doc = await tx.block.findFirst({
      where: { pageId, type: 'doc', deletedAt: null },
      select: { version: true, updatedAt: true, updatedBy: true },
    });
    throw new ConflictError({ currentVersion: doc?.version ?? 0, updatedAt: doc?.updatedAt ?? new Date(), updatedBy: doc?.updatedBy ?? null });
  }
  if (input.type === 'doc') {
    await acquirePageDocLock(tx, pageId);
  }
  // The page (and a row's hosting page), after the per-page doc lock and before the block: the global order.
  await ensurePagesLocked(tx, page.workspaceId, [pageId]);
  await watch?.before?.(tx);
  if (input.type === 'doc') {
    await replaceLiveDoc(pageId, tx, { onlyIfAlone: input.onlyIfAlone });
    // A page shows its first document only. If somebody else has saved that one meanwhile, a second would never be seen.
    const existing = await tx.block.findFirst({
      where: { pageId, type: 'doc', deletedAt: null },
      select: { version: true, updatedAt: true, updatedBy: true },
    });
    if (existing) {
      throw new ConflictError({ currentVersion: existing.version, updatedAt: existing.updatedAt, updatedBy: existing.updatedBy });
    }
  }
  let position = input.position ?? null;
  if (position === null) {
    const last = await tx.block.findFirst({
      where: { pageId, parentId: input.parentId ?? null, deletedAt: null },
      orderBy: { position: 'desc' },
      select: { position: true },
    });
    position = positionAfter(last?.position);
  }
  const created = await tx.block.create({
    data: {
      pageId,
      workspaceId: page.workspaceId,
      parentId: input.parentId ?? null,
      position,
      type: input.type,
      content: contentToStore(input.type, input.content) ?? null,
      props: (input.props ?? {}) as Prisma.InputJsonValue,
      createdBy: userId,
      updatedBy: userId,
    },
  });
  if (created.type === 'doc') {
    const wsRole = await requireRole(tx, userId, page.workspaceId, 'content.write');
    // Token (REST v1) writes always audit: the debounce reads user-attributed rows, which a
    // token row (actor_user_id = token id) would never match.
    const emitContentAudit =
      Boolean(auditCtx?.tokenId) ||
      (await shouldAuditContentUpdate(
        tx,
        page.workspaceId,
        pageId,
        userId,
        wsRole === 'owner' || wsRole === 'admin',
      ));
    const pageMeta = await tx.page.findFirst({
      where: { id: pageId },
      select: { title: true, icon: true },
    });
    await recordVersion(tx, {
      userId,
      authorKind: 'user',
      pageId,
      workspaceId: page.workspaceId,
      reason: 'edit',
      title: pageMeta?.title ?? '',
      icon: pageMeta?.icon ?? null,
      content: parseDocJson(created.content),
      byProgram: Boolean(auditCtx?.tokenId || auditCtx?.program),
    });
    if (emitContentAudit) {
      await audit(
        {
          workspaceId: page.workspaceId,
          actorUserId: userId,
          action: auditCtx?.tokenId ? AUDIT_ACTIONS.BLOCK_WRITE : AUDIT_ACTIONS.PAGE_CONTENT_UPDATE,
          targetType: 'page',
          targetId: pageId,
          ip: auditCtx?.ip ?? null,
          requestId: auditCtx?.requestId ?? null,
          tokenId: auditCtx?.tokenId ?? null,
          meta: { blockId: created.id },
        },
        tx,
        { strict: true },
      );
    }
    const plan = await collectDocMentionNotifications(tx, {
      workspaceId: page.workspaceId,
      pageId,
      blockId: created.id,
      actorUserId: userId,
      prevContent: null,
      nextContent: created.content,
    });
    if (sink) sink.mentionPlan = plan;
  }
  return created;
}

export async function createBlock(
  userId: string,
  pageId: string,
  input: CreateBlockInput,
  auditCtx?: AuditContext,
  /** Notion import only (write-watch.ts). */
  watch?: WriteWatch,
) {
  const sink: BlockWriteSink = { mentionPlan: null };
  const created = await withIdentity(userId, watched(watch, (tx) => createBlockInTx(tx, userId, pageId, input, auditCtx, sink, watch)));
  if (sink.mentionPlan) await sendDocMentionEmails(sink.mentionPlan);
  return created;
}

/**
 * `withLiveEdits`: include what the page's live session has accepted but not saved yet, for a caller who may write the
 * page (it is saved first). For the app: a person whose live session ends reads the page at once, and must find their
 * own last words in it. When they cannot be saved now, the page is returned as it is stored.
 * `part`: one page of the list instead of all of it.
 */
export async function listBlocks(userId: string, pageId: string, opts: { withLiveEdits?: boolean; part?: ListPage } = {}) {
  const { part } = opts;
  const read = (saveFirst: boolean) =>
    withIdentity(userId, async (tx) => {
      const page = await assertPage(tx, pageId);
      if (saveFirst && hasLiveEdits(pageId)) {
        const role = await getMemberRole(tx, userId, page.workspaceId);
        if (can(role, 'content.write') && (await canWritePageById(tx, pageId))) return null;
      }
      const last = part?.cursor && (await tx.block.findFirst({ where: { id: part.cursor.id, pageId }, select: { position: true } }));
      return tx.block.findMany({
        where: { pageId, deletedAt: null, ...(part?.cursor ? { OR: afterCursor(part.cursor, last?.position) } : {}) },
        orderBy: [{ position: 'asc' }, { id: 'asc' }],
        take: part?.take,
      });
    });
  const blocks = await read(opts.withLiveEdits === true);
  if (blocks) return blocks;
  await flushCollabRoom(pageId, userId).catch(() => undefined); // logged where it failed (rooms.ts)
  return (await read(false))!;
}

export async function getBlockVersion(userId: string, blockId: string) {
  return withIdentity(userId, async (tx) => {
    const block = await tx.block.findFirst({
      where: { id: blockId, deletedAt: null },
      select: { id: true, version: true, updatedAt: true, updatedBy: true },
    });
    if (!block) throw new NotFoundError();
    return block;
  });
}

export async function updateBlockInTx(
  tx: Prisma.TransactionClient,
  userId: string,
  blockId: string,
  input: {
    type?: string;
    content?: string | null;
    props?: Record<string, unknown>;
    position?: string;
    baseVersion?: number;
    force?: boolean;
    /** Only if nobody else is live on the page (OthersLiveError). */
    onlyIfAlone?: boolean;
    /** As in CreateBlockInput. */
    neverWrite?: boolean;
    /** Write an unchanged document like a changed one (audit row, history entry): see editPageDocInTx. */
    alwaysWrite?: boolean;
    /**
     * With alwaysWrite, the document whose mentions are notified (default: the saved one). Set by editPageDocInTx to
     * just the inserted part, so a partial edit notifies what the caller sent, not what the page already held.
     */
    mentionContent?: string | null;
  },
  auditCtx?: AuditContext,
  sink?: BlockWriteSink,
  watch?: WriteWatch,
) {
  const existing = await tx.block.findFirst({
    where: { id: blockId },
    select: { id: true, pageId: true, workspaceId: true, type: true, content: true, version: true, updatedAt: true, updatedBy: true },
  });
  if (!existing) throw new NotFoundError();
  const callerRole = await requireRole(tx, userId, existing.workspaceId, 'content.write');
  if (!(await canWritePageById(tx, existing.pageId))) throw new ForbiddenError();
  if (input.onlyIfAlone) refuseIfOthersLive(existing.pageId, userId);
  const checkVersion = input.baseVersion !== undefined && !input.force;
  if (input.neverWrite || (checkVersion && input.baseVersion !== existing.version)) {
    throw new ConflictError({
      currentVersion: existing.version,
      updatedAt: existing.updatedAt,
      updatedBy: existing.updatedBy,
    });
  }
  const effType = input.type ?? existing.type;
  if (existing.type === 'doc' || effType === 'doc') {
    await acquirePageDocLock(tx, existing.pageId);
  }
  await ensurePagesLocked(tx, existing.workspaceId, [existing.pageId]);
  await watch?.before?.(tx);
  // A block of another type can hold arbitrary content; turning it into a "doc" without sending new content
  // would otherwise promote that unsanitised content (type-only PATCH bypass, review 2026-11-19).
  const promoteExisting = input.content === undefined && effType === 'doc' && existing.type !== 'doc';
  const writesDoc = effType === 'doc' && (input.content !== undefined || promoteExisting);
  if (writesDoc || (existing.type === 'doc' && effType !== 'doc')) await replaceLiveDoc(existing.pageId, tx, { onlyIfAlone: input.onlyIfAlone });
  if (effType === 'doc' && existing.type !== 'doc') {
    // A page shows its first document only (createBlockInTx). The block itself is one when somebody else has just turned it.
    const other = await tx.block.findFirst({
      where: { pageId: existing.pageId, type: 'doc', deletedAt: null, id: { not: blockId } },
      select: { version: true, updatedAt: true, updatedBy: true },
    });
    if (other) throw new ConflictError({ currentVersion: other.version, updatedAt: other.updatedAt, updatedBy: other.updatedBy });
  }
  const data = {
    ...(input.type !== undefined ? { type: input.type } : {}),
    ...(input.content !== undefined ? { content: contentToStore(effType, input.content) } : {}),
    ...(promoteExisting ? { content: contentToStore('doc', existing.content) } : {}),
    ...(input.props !== undefined ? { props: input.props as Prisma.InputJsonValue } : {}),
    ...(input.position !== undefined ? { position: input.position } : {}),
    updatedBy: userId,
    updatedAt: new Date(),
    version: { increment: 1 },
  };
  let updated;
  if (checkVersion) {
    const res = await tx.block.updateMany({
      where: { id: blockId, version: input.baseVersion },
      data,
    });
    if (res.count === 0) {
      const current = await tx.block.findFirst({
        where: { id: blockId },
        select: { version: true, updatedAt: true, updatedBy: true },
      });
      if (!current) throw new NotFoundError();
      throw new ConflictError({
        currentVersion: current.version,
        updatedAt: current.updatedAt,
        updatedBy: current.updatedBy,
      });
    }
    updated = await tx.block.findFirst({ where: { id: blockId } });
    if (!updated) throw new NotFoundError();
  } else {
    updated = await tx.block.update({
      where: { id: blockId },
      data,
    });
  }
  if (writesDoc) {
    const contentChanged = updated.content !== existing.content || promoteExisting || input.alwaysWrite === true;
    const emitContentAudit =
      contentChanged &&
      (Boolean(auditCtx?.tokenId) ||
        (await shouldAuditContentUpdate(
          tx,
          updated.workspaceId,
          updated.pageId,
          userId,
          callerRole === 'owner' || callerRole === 'admin',
        )));
    const pageMeta = await tx.page.findFirstOrThrow({
      where: { id: updated.pageId },
      select: { title: true, icon: true },
    });
    await recordVersion(tx, {
      userId,
      authorKind: 'user',
      pageId: updated.pageId,
      workspaceId: updated.workspaceId,
      reason: 'edit',
      title: pageMeta.title,
      icon: pageMeta.icon,
      content: parseDocJson(updated.content),
      alwaysRecord: input.alwaysWrite,
      replaces: parseDocJson(existing.content),
      byProgram: Boolean(auditCtx?.tokenId || auditCtx?.program),
    });
    if (emitContentAudit) {
      await audit(
        {
          workspaceId: updated.workspaceId,
          actorUserId: userId,
          action: auditCtx?.tokenId ? AUDIT_ACTIONS.BLOCK_WRITE : AUDIT_ACTIONS.PAGE_CONTENT_UPDATE,
          targetType: 'page',
          targetId: updated.pageId,
          ip: auditCtx?.ip ?? null,
          requestId: auditCtx?.requestId ?? null,
          tokenId: auditCtx?.tokenId ?? null,
          meta: { blockId: updated.id },
        },
        tx,
        { strict: true },
      );
    }
    const plan = await collectDocMentionNotifications(tx, {
      workspaceId: updated.workspaceId,
      pageId: updated.pageId,
      blockId: updated.id,
      actorUserId: userId,
      // A caller that may not read the page (alwaysWrite) is not diffed against what the page held: every mention it sent
      // notifies, so whether U is notified never tells it that the page already mentioned U (review 2026-12-18).
      prevContent: input.alwaysWrite || existing.type !== 'doc' ? null : existing.content,
      nextContent: input.mentionContent ?? updated.content,
    });
    if (sink) sink.mentionPlan = plan;
  }
  return updated;
}

export async function updateBlock(
  userId: string,
  blockId: string,
  input: {
    type?: string;
    content?: string | null;
    props?: Record<string, unknown>;
    position?: string;
    baseVersion?: number;
    force?: boolean;
    onlyIfAlone?: boolean;
    neverWrite?: boolean;
    alwaysWrite?: boolean;
  },
  auditCtx?: AuditContext,
  /** Notion import only (write-watch.ts). */
  watch?: WriteWatch,
) {
  const sink: BlockWriteSink = { mentionPlan: null };
  const updated = await withIdentity(userId, watched(watch, (tx) => updateBlockInTx(tx, userId, blockId, input, auditCtx, sink, watch)));
  if (sink.mentionPlan) await sendDocMentionEmails(sink.mentionPlan);
  return updated;
}

/**
 * Materialise validated Yjs document JSON back into the page's `doc` block
 * using the constrained system projector (`collab_materialise_doc`), checking
 * `expectedVersion` under a per-page advisory lock without invalidating the room
 * unless a version conflict is detected. People newly mentioned are notified as by a REST save (live-mentions.ts), by
 * the person `mentionAuthors` names for the mention, else by `actorUserId` if that person is still allowed to edit.
 */
export async function materializeDocBlock(
  actorUserId: string | null,
  pageId: string,
  content: string,
  expectedVersion: number,
  mentionAuthors: MentionAuthors = noMentionAuthors(),
  /** Whom the database sees as the writer; nobody by default. */
  as?: string,
): Promise<{ blockId: string | null; version: number; conflict: boolean }> {
  const sanitized = sanitizeDocContent('doc', content) ?? JSON.stringify({ type: 'doc', content: [] });
  const readers = new Set([...(actorUserId ? [actorUserId] : []), ...mentionAuthors.put.values()]);
  const mentions = await mentionsBefore(readers, pageId);
  const saved = await appUserPrisma.$transaction(async (tx) => {
    if (as) await tx.$executeRawUnsafe(`SELECT set_config('app.user_id', $1, true)`, as);
    const rows = await tx.$queryRawUnsafe<
      Array<{ block_id: string | null; version: number; conflict: boolean; actor_valid: boolean }>
    >(
      `SELECT * FROM public.collab_materialise_doc($1::text, $2::text, $3::integer, $4::text)`,
      pageId,
      sanitized,
      expectedVersion,
      actorUserId ?? null,
    );
    const row = rows[0];
    if (!row) {
      throw new NotFoundError();
    }
    return row;
  }).catch((err: unknown) => {
    if (mentions) noteUnconfirmed(mentionAuthors, mentions, sanitized);
    throw err;
  });
  if (mentions && !saved.conflict) {
    await notifyLiveMentions(pageId, mentions, sanitized, mentionAuthors, saved.actor_valid ? actorUserId : null);
  }
  return { blockId: saved.block_id, version: saved.version, conflict: saved.conflict };
}

// Soft delete (deletedAt) — blocks are the unit of co-editing later, so we keep
// the row for history/undo rather than hard-removing it.
export async function deleteBlock(userId: string, blockId: string) {
  return withIdentity(userId, async (tx) => {
    const existing = await tx.block.findFirst({ where: { id: blockId }, select: { id: true, workspaceId: true, pageId: true, type: true } });
    if (!existing) throw new NotFoundError();
    await requireRole(tx, userId, existing.workspaceId, 'content.write');
    if (!(await canWritePageById(tx, existing.pageId))) throw new ForbiddenError();
    if (existing.type === 'doc') {
      await acquirePageDocLock(tx, existing.pageId);
    }
    await ensurePagesLocked(tx, existing.workspaceId, [existing.pageId]);
    if (existing.type === 'doc') {
      await replaceLiveDoc(existing.pageId, tx);
    }
    await tx.block.update({ where: { id: blockId }, data: { deletedAt: new Date(), updatedBy: userId } });
    return { ok: true };
  });
}

/**
 * Read-modify-write of a page's document, for the partial edits of the public API (replace a section, insert after
 * a block). Everything happens in one transaction under the page's document lock, so two such edits never both read
 * the same version. The edited document is saved through updateBlockInTx / createBlockInTx, so permissions, locked
 * pages, the sanitiser, version history, audit and mention e-mails behave exactly as for a whole-document PUT.
 * `baseVersion` is optional (opt-in): a mismatch is a ConflictError, as on PUT. A page with no document yet counts
 * as version 0.
 */
/**
 * Read a stored page document for a read-modify-write. Empty or missing is a genuinely empty page. Anything that is
 * not readable JSON, not a `doc` object, or nested or larger than the limits is refused (InvalidDocumentError),
 * never treated as empty: an edit built on an empty base would overwrite the whole page. The size check runs here,
 * before any recursive walk of the stored value.
 */
export function parseStoredDoc(content: string | null | undefined): DocNode {
  if (!content) return { type: 'doc', content: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new InvalidDocumentError('stored document is not readable; edit refused');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed) || (parsed as DocNode).type !== 'doc') {
    throw new InvalidDocumentError('stored document is not readable; edit refused');
  }
  assertDocWithinLimits(parsed);
  assertDocShape(parsed);
  // The sanitiser must leave the stored document exactly as it is. If it would change it (an unknown node type, an
  // attribute it strips, a clamped value), the partial write that follows would save that loss, subtree and all. Blocks in
  // a callout are no loss: every word of them is stored (callout-lines.ts).
  if (!isDeepStrictEqual(JSON.parse(sanitizeDocContent('doc', content) as string), splitCallouts(parsed))) {
    throw new InvalidDocumentError('stored document holds content the editor would change; edit refused');
  }
  return parsed as DocNode;
}

/**
 * Strict shape check of a stored document, without changing it: every node is an object with a string `type`, and
 * `content`, when present, is an array of such nodes. A body that fails is refused rather than sanitised, because the
 * sanitiser would quietly drop what it cannot read and a partial edit would then save the loss. Iterative.
 */
function assertDocShape(root: object): void {
  const bad = () => new InvalidDocumentError('stored document is not readable; edit refused');
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === null || typeof node !== 'object' || Array.isArray(node)) throw bad();
    const n = node as { type?: unknown; content?: unknown };
    if (typeof n.type !== 'string') throw bad();
    if (n.content === undefined) continue;
    if (!Array.isArray(n.content)) throw bad();
    stack.push(...n.content);
  }
}

export async function editPageDocInTx(
  tx: Prisma.TransactionClient,
  userId: string,
  pageId: string,
  edit: (doc: DocNode) => DocNode,
  /**
   * alwaysWrite: an edit that leaves the document as it was still writes a version, a history entry and an audit row.
   * Set for callers that may not read the page (write-only API keys, every MCP write key), so whether a write happened
   * does not tell them their edit matched the page. Everyone else keeps the no-op.
   */
  opts: { baseVersion?: number; alwaysWrite?: boolean },
  auditCtx?: AuditContext,
  sink?: BlockWriteSink,
) {
  const page = await requirePageWriteAccess(tx, userId, pageId);
  // Global order (page-locks.ts): the per-page doc lock, then the page (and a row's hosting page), both before the read
  // and before any write; the block save below finds them already held.
  await acquirePageDocLock(tx, pageId);
  await ensurePagesLocked(tx, page.workspaceId, [pageId]);
  const docBlock = await tx.block.findFirst({
    where: { pageId, type: 'doc', deletedAt: null },
    orderBy: { position: 'asc' },
  });
  if (opts.baseVersion !== undefined && opts.baseVersion !== (docBlock?.version ?? 0)) {
    throw new ConflictError({
      currentVersion: docBlock?.version ?? 0,
      updatedAt: docBlock?.updatedAt ?? new Date(0),
      updatedBy: docBlock?.updatedBy ?? null,
    });
  }
  const current = parseStoredDoc(docBlock?.content);
  const before = JSON.stringify(current);
  const edited = edit(current);
  assertDocWithinLimits(edited);
  const next = JSON.stringify(edited);
  if (docBlock) {
    // An edit that changes nothing writes nothing (no version, no history entry, no audit row), unless the caller may
    // not read the page: then it writes like any other edit.
    if (next === before && !opts.alwaysWrite) return docBlock;
    return updateBlockInTx(
      tx,
      userId,
      docBlock.id,
      {
        type: 'doc',
        content: next,
        baseVersion: docBlock.version,
        alwaysWrite: opts.alwaysWrite,
        // The edit applied to an empty document is exactly what the caller inserted (a write-only caller only inserts at
        // the start or the end): its mentions are the ones notified, independent of the page's prior content.
        mentionContent: opts.alwaysWrite ? sanitizeDocContent('doc', JSON.stringify(edit({ type: 'doc', content: [] }))) : undefined,
      },
      auditCtx,
      sink,
    );
  }
  return createBlockInTx(tx, userId, pageId, { type: 'doc', content: next }, auditCtx, sink);
}

export async function editPageDoc(
  userId: string,
  pageId: string,
  edit: (doc: DocNode) => DocNode,
  opts: { baseVersion?: number; alwaysWrite?: boolean },
  auditCtx?: AuditContext,
) {
  const sink: BlockWriteSink = { mentionPlan: null };
  const saved = await withIdentity(userId, (tx) => editPageDocInTx(tx, userId, pageId, edit, opts, auditCtx, sink));
  if (sink.mentionPlan) await sendDocMentionEmails(sink.mentionPlan);
  return saved;
}
