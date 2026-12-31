import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { ALPHABET, positionAfter } from '@jotbury/shared';
import { PAGE_ORDER, moveInList, placePage, positionsForCopies, renumbered, spotOf, takeTurn } from '../ordering.ts';
import { PageMovedConflictError } from '../page-locks.ts';
import { withIdentity } from '../middleware/auth.ts';
import { ForbiddenError, NotFoundError, can, requireRole, type Role } from '../permissions.ts';
import { audit, AUDIT_ACTIONS, type AuditContext } from '../audit.ts';
import { completeIdempotency, reserveIdempotency } from '../databases/idempotency.ts';
import { sanitizeDocContent } from '../blocks/service.ts';
import { BULK_WRITE, canWritePageById } from '../databases/page-access.ts';
import { linkIds, readableRowIds } from '../databases/relation-links.ts';
import { shownViews } from '../databases/view-filters.ts';
import { copyImagesToPages, removeCopiedFiles, type ImageCopyRequest } from '../images/service.ts';
import { docImageIds, swapDocImages } from '../images/doc-images.ts';
import { cutText } from '../storable-text.ts';
import { PAGE_VIEW } from './page-view.ts';

export const MAX_DUPLICATE_PAGES = 500;
export const MAX_DUPLICATE_ROWS = 2000;
export const MAX_RECENT_VISITS_PER_USER = 50;
export const RECENT_VISIT_RETENTION_DAYS = 90;

const BLOCK_INSERT_CHUNK = 500;

export class PayloadTooLargeError extends Error {
  constructor(message: string) {
    super(message);
  }
}

export class UnprocessableEntityError extends Error {
  constructor(message: string) {
    super(message);
  }
}

export class BadRequestError extends Error {
  constructor(message: string) {
    super(message);
  }
}

export function isValidPosition(pos: string): boolean {
  if (pos.length < 1 || pos.length > 64) return false;
  for (const ch of pos) {
    if (ALPHABET.indexOf(ch) === -1) return false;
  }
  return true;
}

async function assertWorkspace(tx: Prisma.TransactionClient, workspaceId: string): Promise<void> {
  const ws = await tx.workspace.findFirst({ where: { id: workspaceId }, select: { id: true } });
  if (!ws) throw new NotFoundError();
}

async function assertTeamspaceWriteAccess(
  tx: Prisma.TransactionClient,
  userId: string,
  workspaceId: string,
  wsRole: Role,
  teamspaceId: string,
): Promise<void> {
  const ts = await tx.teamspace.findFirst({
    where: { id: teamspaceId, workspaceId },
    select: { id: true },
  });
  if (!ts) throw new NotFoundError();
  const membership = await tx.teamspaceMember.findUnique({
    where: { teamspaceId_userId: { teamspaceId, userId } },
    select: { role: true },
  });
  if (!membership) throw new ForbiddenError();
  const isWsAdmin = can(wsRole, 'members.manage');
  if (!isWsAdmin && membership.role !== 'owner' && membership.role !== 'editor') {
    throw new ForbiddenError();
  }
}

/** Refuse anchors that are not other items of the list, or that are given in the wrong order. */
function checkAnchors(ids: readonly string[], movingId: string, input: { beforeId?: string | null; afterId?: string | null }): void {
  const others = ids.filter((id) => id !== movingId);
  const before = input.beforeId ? others.indexOf(input.beforeId) : 0;
  const after = input.afterId ? others.indexOf(input.afterId) : 0;
  if (input.beforeId && input.afterId && (before === -1 || after === -1 || before >= after)) {
    throw new BadRequestError('invalid reorder anchors');
  }
  if (before === -1) throw new BadRequestError('invalid beforeId anchor');
  if (after === -1) throw new BadRequestError('invalid afterId anchor');
}

// ---------------------------------------------------------------------------
// 1. Favourites
// ---------------------------------------------------------------------------

const FAVORITE_ORDER = [{ position: 'asc' }, { createdAt: 'asc' }, { pageId: 'asc' }] satisfies Prisma.PageFavoriteOrderByWithRelationInput[];

export async function addFavorite(userId: string, pageId: string) {
  return withIdentity(userId, async (tx) => {
    const page = await tx.page.findFirst({
      where: { id: pageId, deletedAt: null, isArchived: false },
      select: { id: true, workspaceId: true, title: true, icon: true, parentId: true, visibility: true, teamspaceId: true },
    });
    if (!page) throw new NotFoundError();

    const existing = await tx.pageFavorite.findUnique({
      where: { userId_pageId: { userId, pageId: page.id } },
    });
    if (existing) {
      return {
        pageId: existing.pageId,
        workspaceId: existing.workspaceId,
        position: existing.position,
        createdAt: existing.createdAt.toISOString(),
        title: page.title,
        icon: page.icon,
        parentId: page.parentId,
        visibility: page.visibility,
        teamspaceId: page.teamspaceId,
      };
    }

    const last = await tx.pageFavorite.findFirst({
      where: { userId, workspaceId: page.workspaceId },
      orderBy: { position: 'desc' },
      select: { position: true },
    });
    const created = await tx.pageFavorite.create({
      data: {
        userId,
        pageId: page.id,
        workspaceId: page.workspaceId,
        position: positionAfter(last?.position),
      },
    });
    return {
      pageId: created.pageId,
      workspaceId: created.workspaceId,
      position: created.position,
      createdAt: created.createdAt.toISOString(),
      title: page.title,
      icon: page.icon,
      parentId: page.parentId,
      visibility: page.visibility,
      teamspaceId: page.teamspaceId,
    };
  });
}

export async function removeFavorite(userId: string, pageId: string) {
  return withIdentity(userId, async (tx) => {
    const res = await tx.pageFavorite.deleteMany({
      where: { userId, pageId },
    });
    return { ok: true, removed: res.count > 0 };
  });
}

export async function reorderFavorite(
  userId: string,
  pageId: string,
  input: { position?: string; beforeId?: string | null; afterId?: string | null },
) {
  return withIdentity(userId, async (tx) => {
    const existing = await tx.pageFavorite.findUnique({
      where: { userId_pageId: { userId, pageId } },
    });
    if (!existing) throw new NotFoundError();

    let nextPosition: string;
    if (input.position !== undefined) {
      if (!isValidPosition(input.position)) {
        throw new BadRequestError('invalid position');
      }
      nextPosition = input.position;
      await tx.pageFavorite.update({
        where: { userId_pageId: { userId, pageId } },
        data: { position: nextPosition },
      });
    } else {
      await takeTurn(tx, `jotbury:favorite-order:${existing.workspaceId}:${userId}`);
      const favorites = await tx.pageFavorite.findMany({
        where: { userId, workspaceId: existing.workspaceId },
        orderBy: FAVORITE_ORDER,
        select: { pageId: true, position: true },
      });
      const all = favorites.map((f) => ({ id: f.pageId, position: f.position }));
      const ids = all.map((f) => f.id);
      checkAnchors(ids, pageId, input);
      const changes = renumbered(all, moveInList(ids, pageId, spotOf(input)));
      for (const { id, position } of changes) {
        await tx.pageFavorite.update({ where: { userId_pageId: { userId, pageId: id } }, data: { position } });
      }
      nextPosition = changes.find((c) => c.id === pageId)?.position ?? existing.position;
    }

    return {
      pageId: existing.pageId,
      workspaceId: existing.workspaceId,
      position: nextPosition,
      createdAt: existing.createdAt.toISOString(),
    };
  });
}

export async function listFavorites(userId: string, workspaceId: string) {
  return withIdentity(userId, async (tx) => {
    await assertWorkspace(tx, workspaceId);
    const rows = await tx.pageFavorite.findMany({
      where: {
        userId,
        workspaceId,
        page: { deletedAt: null, isArchived: false },
      },
      orderBy: FAVORITE_ORDER,
      include: {
        page: {
          select: {
            id: true,
            title: true,
            icon: true,
            parentId: true,
            visibility: true,
            teamspaceId: true,
          },
        },
      },
    });
    return {
      items: rows.map((r) => ({
        pageId: r.pageId,
        workspaceId: r.workspaceId,
        position: r.position,
        createdAt: r.createdAt.toISOString(),
        title: r.page.title,
        icon: r.page.icon,
        parentId: r.page.parentId,
        visibility: r.page.visibility,
        teamspaceId: r.page.teamspaceId,
      })),
    };
  });
}

// What a duplicate rewrites: only the fields that hold ids of pages, databases, properties or views, so that an id
// typed as an option name, a formula literal, a filter's text or a paragraph stays as typed.

type Fields = Record<string, unknown>;
type IdMap = ReadonlyMap<string, string>;

/** The new id for a copied one; anything else (an id outside the copy, a missing field) as it was. */
function newId(value: unknown, idMap: IdMap): unknown {
  return typeof value === 'string' ? (idMap.get(value) ?? value) : value;
}

/** A copy of `obj` with the named fields, where present, passed through `map`. */
function remapFields(obj: unknown, names: readonly string[], idMap: IdMap): Fields {
  const next = { ...(obj as Fields) };
  for (const name of names) if (name in next) next[name] = newId(next[name], idMap);
  return next;
}

const newIds = (value: unknown, idMap: IdMap): unknown =>
  Array.isArray(value) ? value.map((v) => newId(v, idMap)) : newId(value, idMap);

const newKeys = (value: unknown, idMap: IdMap): unknown =>
  Object.fromEntries(Object.entries(value as Fields).map(([k, v]) => [idMap.get(k) ?? k, v]));

/** A view filter: property ids everywhere, and the compared value only where it names related rows. */
function copiedFilter(node: unknown, idMap: IdMap, relationPropIds: ReadonlySet<string>): unknown {
  const n = node as Fields & { and?: unknown[]; or?: unknown[]; propertyId?: string };
  if (n.and) return { and: n.and.map((c) => copiedFilter(c, idMap, relationPropIds)) };
  if (n.or) return { or: n.or.map((c) => copiedFilter(c, idMap, relationPropIds)) };
  const next = remapFields(n, ['propertyId'], idMap);
  if (relationPropIds.has(n.propertyId!) && 'value' in next) next.value = newIds(next.value, idMap);
  return next;
}

function copiedViewConfig(config: unknown, idMap: IdMap, relationPropIds: ReadonlySet<string>): Fields {
  const next = { ...(config as Fields) };
  const change = (key: string, map: (value: unknown) => unknown) => {
    if (next[key]) next[key] = map(next[key]);
  };
  change('visibleProperties', (v) => newIds(v, idMap));
  change('propertyOrder', (v) => newIds(v, idMap));
  change('propertyWidths', (v) => newKeys(v, idMap));
  change('footers', (v) => newKeys(v, idMap));
  change('filter', (v) => copiedFilter(v, idMap, relationPropIds));
  change('sorts', (v) => (v as unknown[]).map((sort) => remapFields(sort, ['propertyId'], idMap)));
  change('groupBy', (v) => remapFields(v, ['propertyId'], idMap));
  change('board', (v) => {
    const board = v as Fields;
    return board.cardProperties ? { ...board, cardProperties: newIds(board.cardProperties, idMap) } : board;
  });
  change('timeline', (v) => remapFields(v, ['startPropertyId', 'endPropertyId'], idMap));
  change('calendar', (v) => remapFields(v, ['datePropertyId'], idMap));
  change('colorRules', (v) => (v as Fields[]).map((rule) => ({ ...rule, when: remapFields(rule.when, ['propertyId'], idMap) })));
  return next;
}

/** A database_view block: the database and view it shows, and the relation it filters rows by. */
function copiedViewBlockProps(props: unknown, idMap: IdMap): Fields {
  const next = remapFields(props, ['databaseId', 'viewId'], idMap);
  if (next.rowFilter) next.rowFilter = remapFields(next.rowFilter, ['relationProperty'], idMap);
  return next;
}

/** A copy of a document whose page links and inline database views point into the copy. All text stays as typed. */
function remapDocLinks(node: unknown, idMap: IdMap): unknown {
  if (Array.isArray(node)) return node.map((n) => remapDocLinks(n, idMap));
  const n = node as { type?: unknown; attrs?: unknown; content?: unknown } | null;
  if (n?.type === 'databaseView' || n?.type === 'pageLink') {
    return { ...n, attrs: remapFields(n.attrs, ['databaseId', 'viewId', 'pageId'], idMap) };
  }
  if (n?.type === 'mention' && (n.attrs as Fields | undefined)?.kind === 'page') {
    return { ...n, attrs: remapFields(n.attrs, ['id'], idMap) };
  }
  return n?.content === undefined ? node : { ...n, content: remapDocLinks(n.content, idMap) };
}

/** A two-way relation to a database outside the copy becomes one-way: the other side still belongs to the original. */
function copiedPropertyConfig(config: unknown, idMap: IdMap, propIdMap: IdMap): Fields {
  const back = (config as { backPropertyId?: unknown }).backPropertyId;
  // relation: targetDatabaseId, backPropertyId; rollup: relationPropertyId, targetPropertyId. No other type has ids.
  const next = remapFields(config, ['targetDatabaseId', 'backPropertyId', 'relationPropertyId', 'targetPropertyId'], idMap);
  return typeof back === 'string' && !propIdMap.has(back) ? { ...next, backPropertyId: null } : next;
}

// ---------------------------------------------------------------------------
// 2. Duplicate page (deep copy incl. hosted databases; page cap 500, row cap 2000)
// ---------------------------------------------------------------------------

export async function duplicatePage(
  userId: string,
  pageId: string,
  opts?: { idempotencyKey?: string; auditCtx?: AuditContext },
) {
  const idemRoute = `POST:/pages/${pageId}/duplicate`;
  const idemKey = opts?.idempotencyKey?.trim() || undefined;
  const copiedImagePaths: string[] = [];

  return withIdentity(userId, async (tx) => {
    let idemRequestHash: string | null = null;
    if (idemKey) {
      const reserved = await reserveIdempotency<{
        page: Record<string, unknown>;
        pageCount: number;
        blockCount: number;
      }>(tx, userId, idemRoute, idemKey, { pageId });
      if (reserved.kind === 'replay') {
        return reserved.response;
      }
      idemRequestHash = reserved.requestHash;
    }

    /** The page to copy, for someone who may copy it; otherwise the refusal. */
    const readSource = async () => {
      const source = await tx.page.findFirst({ where: { id: pageId, deletedAt: null } });
      if (!source) throw new NotFoundError();
      const wsRole = await requireRole(tx, userId, source.workspaceId, 'content.write');
      if (source.visibility === 'teamspace' && source.teamspaceId) {
        await assertTeamspaceWriteAccess(tx, userId, source.workspaceId, wsRole, source.teamspaceId);
      }
      // The copy lands under the source's parent, so the caller must be able to write that parent, as for a new child
      // page (audit NV-05; run-6 2026-12-18): a view or comment grant on someone's private page is not enough.
      if (source.parentId !== null && !(await canWritePageById(tx, source.parentId))) {
        throw new ForbiddenError();
      }
      if (source.databaseId !== null) {
        throw new UnprocessableEntityError('Database rows are duplicated from their database.');
      }
      return { source, wsRole };
    };

    // The root copy goes directly after the source page among its siblings. This may wait for others who move pages
    // there, so it comes before everything the copy is made from, and the rights are looked at again afterwards.
    const known = (await readSource()).source;
    const rootPosition = await placePage(
      tx,
      { workspaceId: known.workspaceId, parentId: known.parentId },
      { side: 'after', id: known.id },
      null,
    );
    const { source, wsRole } = await readSource();
    if (source.parentId !== known.parentId) throw new PageMovedConflictError();

    const treeRows = await tx.$queryRaw<{ id: string; depth: number }[]>`
      WITH RECURSIVE tree(id, depth) AS (
        SELECT id, 0
        FROM pages
        WHERE id = ${source.id}
          AND workspace_id = ${source.workspaceId}
          AND deleted_at IS NULL
        UNION ALL
        SELECT p.id, t.depth + 1
        FROM pages p
        JOIN tree t ON p.parent_id = t.id
        WHERE p.workspace_id = ${source.workspaceId}
          AND p.deleted_at IS NULL
          AND t.depth < 100
      )
      SELECT id, depth FROM tree LIMIT ${MAX_DUPLICATE_PAGES + 1}
    `;

    if (treeRows.length > MAX_DUPLICATE_PAGES) {
      throw new PayloadTooLargeError(
        `Cannot duplicate more than ${MAX_DUPLICATE_PAGES} pages at once.`,
      );
    }

    const depthById = new Map<string, number>();
    const ids: string[] = [];
    for (const r of treeRows) {
      if (!depthById.has(r.id)) {
        depthById.set(r.id, r.depth);
        ids.push(r.id);
      }
    }

    const subtreePages = await tx.page.findMany({
      where: { id: { in: ids }, workspaceId: source.workspaceId, deletedAt: null },
      orderBy: PAGE_ORDER,
    });

    // Databases hosted anywhere in the subtree are copied with their properties, views and rows.
    const hosted = await tx.database.findMany({
      where: { pageId: { in: ids }, workspaceId: source.workspaceId },
      include: { properties: true, views: true, counter: true },
    });
    const rowPages = await tx.page.findMany({
      where: {
        databaseId: { in: hosted.map((d) => d.id) },
        workspaceId: source.workspaceId,
        deletedAt: null,
        isArchived: false,
      },
      orderBy: [{ position: 'asc' }, { id: 'asc' }],
      take: MAX_DUPLICATE_ROWS + 1,
    });
    if (rowPages.length > MAX_DUPLICATE_ROWS) {
      throw new PayloadTooLargeError(`Cannot duplicate more than ${MAX_DUPLICATE_ROWS} database rows at once.`);
    }

    if (!can(wsRole, 'members.manage') && [...subtreePages, ...rowPages].some((p) => p.locked)) {
      throw new ForbiddenError();
    }

    // Verify write permission on any distinct teamspace in the subtree.
    const checkedSpaces = new Set<string>(source.teamspaceId ? [source.teamspaceId] : []);
    for (const p of subtreePages) {
      if (p.visibility === 'teamspace' && p.teamspaceId && !checkedSpaces.has(p.teamspaceId)) {
        await assertTeamspaceWriteAccess(tx, userId, source.workspaceId, wsRole, p.teamspaceId);
        checkedSpaces.add(p.teamspaceId);
      }
    }

    // Parents before their children. The sort is stable, so siblings keep the order they were read in.
    subtreePages.sort((a, b) => depthById.get(a.id)! - depthById.get(b.id)!);

    const pageIdMap = new Map<string, string>();
    for (const p of [...subtreePages, ...rowPages]) {
      pageIdMap.set(p.id, randomUUID());
    }
    const dbIdMap = new Map(hosted.map((d) => [d.id, randomUUID()]));
    const propIdMap = new Map(hosted.flatMap((d) => d.properties).map((p) => [p.id, randomUUID()]));
    const viewIdMap = new Map(hosted.flatMap((d) => d.views).map((v) => [v.id, randomUUID()]));
    // Every id a property config, view config or inline view can point at inside the copied set.
    const idMap = new Map([...pageIdMap, ...dbIdMap, ...propIdMap, ...viewIdMap]);

    const sourceTitle = source.title.trim();
    const rootTitle = cutText(sourceTitle ? `Copy of ${sourceTitle}` : 'Copy of Untitled', 500);
    const newRootId = pageIdMap.get(source.id)!;

    const pagePositions = positionsForCopies(subtreePages, (p) => p.parentId);
    const pagesToCreate: Prisma.PageCreateManyInput[] = subtreePages.map((p) => {
      const isRoot = p.id === source.id;
      const newParentId = isRoot
        ? source.parentId
        : p.parentId
          ? (pageIdMap.get(p.parentId) ?? null)
          : null;
      return {
        id: pageIdMap.get(p.id)!,
        workspaceId: source.workspaceId,
        parentId: newParentId,
        teamspaceId: p.teamspaceId,
        visibility: p.visibility,
        databaseId: null,
        title: isRoot ? rootTitle : p.title,
        icon: p.icon,
        position: isRoot ? rootPosition : pagePositions.get(p.id)!,
        isArchived: false,
        createdBy: userId,
        updatedBy: userId,
      };
    });

    await tx.page.createMany({ data: pagesToCreate });

    const relationPropIds = new Set(
      hosted.flatMap((d) => d.properties).filter((p) => p.type === 'relation').map((p) => p.id),
    );

    for (const d of hosted) {
      await tx.database.create({
        data: {
          id: dbIdMap.get(d.id)!,
          workspaceId: source.workspaceId,
          pageId: pageIdMap.get(d.pageId)!,
          name: d.pageId === source.id ? cutText(rootTitle, 200) : d.name,
          icon: d.icon,
          description: d.description,
          createdBy: userId,
        },
      });
      await tx.databaseProperty.createMany({
        data: d.properties.map((p) => ({
          id: propIdMap.get(p.id)!,
          databaseId: dbIdMap.get(d.id)!,
          workspaceId: source.workspaceId,
          name: p.name,
          type: p.type,
          config: copiedPropertyConfig(p.config, idMap, propIdMap) as Prisma.InputJsonValue,
          position: p.position,
        })),
      });
      await tx.databaseView.createMany({
        data: (await shownViews(tx, d.views)).map((v) => ({
          id: viewIdMap.get(v.id)!,
          databaseId: dbIdMap.get(d.id)!,
          workspaceId: source.workspaceId,
          name: v.name,
          type: v.type,
          config: copiedViewConfig(v.config, idMap, relationPropIds) as Prisma.InputJsonValue,
          position: v.position,
          createdBy: userId,
        })),
      });
      if (d.counter) {
        await tx.databaseCounter.create({
          data: {
            databaseId: dbIdMap.get(d.id)!,
            workspaceId: source.workspaceId,
            lastValue: d.counter.lastValue,
          },
        });
      }
    }

    const rowPositions = positionsForCopies(rowPages, (p) => p.databaseId);
    const rowsToCreate: Prisma.PageCreateManyInput[] = rowPages.map((p) => ({
      id: pageIdMap.get(p.id)!,
      workspaceId: source.workspaceId,
      parentId: null,
      teamspaceId: p.teamspaceId,
      visibility: p.visibility,
      databaseId: dbIdMap.get(p.databaseId!)!,
      title: p.title,
      icon: p.icon,
      position: rowPositions.get(p.id)!,
      isArchived: false,
      createdBy: userId,
      updatedBy: userId,
    }));
    for (let i = 0; i < rowsToCreate.length; i += BLOCK_INSERT_CHUNK) {
      await tx.page.createMany({ data: rowsToCreate.slice(i, i + BLOCK_INSERT_CHUNK) });
    }

    const values = await tx.databaseRowValue.findMany({
      where: { pageId: { in: rowPages.map((p) => p.id) }, workspaceId: source.workspaceId },
    });
    // Only relation cells hold ids of the copied set; in any other cell an id is something a person typed. A link to a
    // row outside the copy is kept if the person who makes the copy can read that row.
    for (let i = 0; i < values.length; i += BLOCK_INSERT_CHUNK) {
      const chunk = values.slice(i, i + BLOCK_INSERT_CHUNK);
      const outside = chunk.flatMap((v) => (relationPropIds.has(v.propertyId) ? linkIds(v.value).filter((id) => !pageIdMap.has(id)) : []));
      const readable = await readableRowIds(tx, outside);
      const copiedLinks = (cell: unknown) => linkIds(cell).flatMap((id) => pageIdMap.get(id) ?? (readable.has(id) ? [id] : []));
      await tx.databaseRowValue.createMany({
        data: chunk.map((v) => ({
          pageId: pageIdMap.get(v.pageId)!,
          propertyId: propIdMap.get(v.propertyId)!,
          workspaceId: source.workspaceId,
          value: (relationPropIds.has(v.propertyId) ? copiedLinks(v.value) : v.value) as Prisma.InputJsonValue,
        })),
      });
    }

    // Deep-copy all active blocks. Every image of this workspace that a copied page shows gets its own image row
    // and file, owned by the copy (audit run-7: a shared id was destroyed with the source page). A foreign or
    // missing imageId is dropped from the copy, so a duplicate never carries a cross-workspace reference.
    const sourceBlocks = await tx.block.findMany({
      where: { pageId: { in: [...pageIdMap.keys()] }, workspaceId: source.workspaceId, deletedAt: null },
      orderBy: [{ pageId: 'asc' }, { position: 'asc' }],
    });

    const blockIdMap = new Map<string, string>();
    for (const b of sourceBlocks) {
      blockIdMap.set(b.id, randomUUID());
    }

    const wantedImages: ImageCopyRequest[] = [];
    const parsedDocs = new Map<string, unknown>();
    for (const b of sourceBlocks) {
      if (b.type !== 'doc' || typeof b.content !== 'string' || b.content.length === 0) continue;
      try {
        const doc = JSON.parse(b.content) as unknown;
        parsedDocs.set(b.id, doc);
        for (const imageId of docImageIds(doc)) wantedImages.push({ imageId, pageId: pageIdMap.get(b.pageId)! });
      } catch {
        // not JSON: copied verbatim
      }
    }
    const copiedImages = await copyImagesToPages(tx, source.workspaceId, userId, wantedImages, copiedImagePaths);
    const copiedContent = (b: (typeof sourceBlocks)[number]): string | null => {
      const doc = parsedDocs.get(b.id);
      if (doc === undefined) return b.content;
      const filtered = JSON.stringify(remapDocLinks(swapDocImages(doc, copiedImages, pageIdMap.get(b.pageId)!), idMap));
      try {
        return sanitizeDocContent(b.type, filtered) ?? filtered;
      } catch {
        return filtered;
      }
    };

    const blocksToCreate: Prisma.BlockCreateManyInput[] = sourceBlocks.map((b) => ({
      id: blockIdMap.get(b.id)!,
      pageId: pageIdMap.get(b.pageId)!,
      workspaceId: source.workspaceId,
      parentId: b.parentId ? (blockIdMap.get(b.parentId) ?? null) : null,
      position: b.position,
      type: b.type,
      content: copiedContent(b),
      // Only a database_view block's props hold ids; other blocks' props are copied as they are.
      props: (b.type === 'database_view' ? copiedViewBlockProps(b.props, idMap) : b.props) as Prisma.InputJsonValue,
      version: 1,
      createdBy: userId,
      updatedBy: userId,
    }));

    for (let i = 0; i < blocksToCreate.length; i += BLOCK_INSERT_CHUNK) {
      await tx.block.createMany({ data: blocksToCreate.slice(i, i + BLOCK_INSERT_CHUNK) });
    }

    await audit(
      {
        workspaceId: source.workspaceId,
        actorUserId: userId,
        action: AUDIT_ACTIONS.PAGE_CREATE,
        targetType: 'page',
        targetId: newRootId,
        ip: opts?.auditCtx?.ip ?? null,
        requestId: opts?.auditCtx?.requestId ?? null,
        meta: {
          duplicatedFrom: source.id,
          pageCount: pagesToCreate.length,
          rowCount: rowsToCreate.length,
          visibility: source.visibility,
          ...(source.teamspaceId ? { teamspaceId: source.teamspaceId } : {}),
        },
      },
      tx,
      { strict: true },
    );

    const createdRoot = await tx.page.findFirst({ where: { id: newRootId }, select: PAGE_VIEW });
    const result = {
      page: createdRoot,
      pageCount: pagesToCreate.length,
      blockCount: blocksToCreate.length,
    };

    if (idemKey && idemRequestHash) {
      const jsonResult = JSON.parse(JSON.stringify(result)) as {
        page: Record<string, unknown>;
        pageCount: number;
        blockCount: number;
      };
      await completeIdempotency(tx, userId, idemRoute, idemKey, idemRequestHash, jsonResult);
    }

    return result;
  }, BULK_WRITE).catch(async (e: unknown) => {
    await removeCopiedFiles(copiedImagePaths); // the copies' rows rolled back with the transaction
    throw e;
  });
}

// ---------------------------------------------------------------------------
// 3. Breadcrumbs (ancestors)
// ---------------------------------------------------------------------------

export interface BreadcrumbAncestor {
  id: string | null;
  title: string;
  icon: string | null;
  restricted: boolean;
}

async function canReadPageById(tx: Prisma.TransactionClient, pageId: string): Promise<boolean> {
  const rows = await tx.$queryRawUnsafe<{ ok: boolean }[]>(
    `SELECT public.can_read_page_by_id($1::text) AS ok`,
    pageId,
  );
  return rows[0]?.ok === true;
}

export async function getPageAncestors(userId: string, pageId: string) {
  return withIdentity(userId, async (tx) => {
    const page = await tx.page.findFirst({
      where: { id: pageId, deletedAt: null },
      select: { id: true, workspaceId: true, parentId: true, title: true, icon: true },
    });
    if (!page) throw new NotFoundError();
    if (!(await canReadPageById(tx, page.id))) throw new NotFoundError();

    const ancestors: BreadcrumbAncestor[] = [];
    const seen = new Set<string>([page.id]);
    let curChildId = page.id;
    let curParentId = page.parentId;

    while (curParentId && ancestors.length < 100) {
      if (seen.has(curParentId)) break;
      seen.add(curParentId);

      // Page-level read check BEFORE selecting the row: page_select RLS is workspace-level, so a
      // private / foreign-teamspace parent would otherwise be returned with its real id and title.
      const readable = await tx.$queryRawUnsafe<{ ok: boolean }[]>(
        `SELECT public.can_read_page_by_id($1::text) AS ok`,
        curParentId,
      );
      const parent = readable[0]?.ok === true
        ? await tx.page.findFirst({
            where: { id: curParentId, workspaceId: page.workspaceId, deletedAt: null },
            select: { id: true, parentId: true, title: true, icon: true },
          })
        : null;

      if (!parent) {
        const restrictedRows = await tx.$queryRawUnsafe<{ restricted: boolean }[]>(
          `SELECT public.is_page_restricted_ancestor($1::text, $2::text) AS restricted`,
          curChildId,
          curParentId,
        );
        if (restrictedRows[0]?.restricted) {
          ancestors.push({
            id: null,
            title: 'Restricted',
            icon: null,
            restricted: true,
          });
        }
        break;
      }

      ancestors.push({
        id: parent.id,
        title: parent.title,
        icon: parent.icon,
        restricted: false,
      });
      curChildId = parent.id;
      curParentId = parent.parentId;
    }

    ancestors.reverse();
    return {
      pageId: page.id,
      current: { id: page.id, title: page.title, icon: page.icon },
      ancestors,
    };
  });
}

// ---------------------------------------------------------------------------
// 4. Server-side recently visited pages
// ---------------------------------------------------------------------------

export async function recordPageVisit(userId: string, pageId: string) {
  return withIdentity(userId, async (tx) => {
    const page = await tx.page.findFirst({
      where: { id: pageId, deletedAt: null, isArchived: false },
      select: { id: true, workspaceId: true },
    });
    if (!page) throw new NotFoundError();

    const now = new Date();
    await tx.pageVisit.upsert({
      where: { userId_pageId: { userId, pageId: page.id } },
      create: {
        userId,
        pageId: page.id,
        workspaceId: page.workspaceId,
        lastVisitedAt: now,
      },
      update: {
        workspaceId: page.workspaceId,
        lastVisitedAt: now,
      },
    });

    const cutoff = new Date(now.getTime() - RECENT_VISIT_RETENTION_DAYS * 24 * 60 * 60 * 1000);
    await tx.$executeRaw`
      DELETE FROM page_visits
      WHERE user_id = ${userId}
        AND (
          last_visited_at < ${cutoff}
          OR page_id IN (
            SELECT page_id
            FROM page_visits
            WHERE user_id = ${userId}
            ORDER BY last_visited_at DESC, page_id ASC
            OFFSET ${MAX_RECENT_VISITS_PER_USER}
          )
        )
    `;

    return { ok: true, pageId: page.id, lastVisitedAt: now.toISOString() };
  });
}

export async function listRecentPages(userId: string, workspaceId: string, limit = 20) {
  return withIdentity(userId, async (tx) => {
    await assertWorkspace(tx, workspaceId);
    const take = Math.min(Math.max(Math.floor(limit), 1), MAX_RECENT_VISITS_PER_USER);
    const cutoff = new Date(Date.now() - RECENT_VISIT_RETENTION_DAYS * 24 * 60 * 60 * 1000);

    const rows = await tx.pageVisit.findMany({
      where: {
        userId,
        workspaceId,
        lastVisitedAt: { gte: cutoff },
        page: { deletedAt: null, isArchived: false },
      },
      orderBy: [{ lastVisitedAt: 'desc' }, { pageId: 'asc' }],
      take,
      include: {
        page: {
          select: {
            id: true,
            title: true,
            icon: true,
            parentId: true,
            visibility: true,
            teamspaceId: true,
          },
        },
      },
    });

    return {
      items: rows.map((r) => ({
        pageId: r.pageId,
        title: r.page.title,
        icon: r.page.icon,
        parentId: r.page.parentId,
        visibility: r.page.visibility,
        teamspaceId: r.page.teamspaceId,
        lastVisitedAt: r.lastVisitedAt.toISOString(),
      })),
    };
  });
}

// ---------------------------------------------------------------------------
// 5. Tree move helper (cycle prevention + sibling position computation)
// ---------------------------------------------------------------------------

export async function prepareTreeMove(
  tx: Prisma.TransactionClient,
  userId: string,
  wsRole: Role,
  before: {
    id: string;
    workspaceId: string;
    parentId: string | null;
    visibility: string;
    teamspaceId: string | null;
    databaseId: string | null;
    position: string;
  },
  input: {
    parentId?: string | null;
    position?: string;
    beforeId?: string | null;
    afterId?: string | null;
  },
): Promise<{ parentId: string | null; position: string } | null> {
  if (input.position !== undefined && !isValidPosition(input.position)) {
    throw new BadRequestError('invalid position');
  }
  if (before.databaseId !== null) {
    // Rows have an order of their own (POST /databases/:id/rows/reorder), and no pages next to them in the tree.
    if ((input.parentId !== undefined && input.parentId !== before.parentId) || input.beforeId || input.afterId) {
      throw new UnprocessableEntityError('Database rows cannot be moved in the page tree.');
    }
    return input.position === undefined ? null : { parentId: before.parentId, position: input.position };
  }

  if (before.visibility === 'teamspace' && before.teamspaceId) {
    await assertTeamspaceWriteAccess(tx, userId, before.workspaceId, wsRole, before.teamspaceId);
  }

  const targetParentId = input.parentId !== undefined ? input.parentId : before.parentId;

  if (targetParentId !== null) {
    if (targetParentId === before.id) {
      throw new UnprocessableEntityError('Cannot move a page into itself.');
    }
    const targetParent = await tx.page.findFirst({
      where: {
        id: targetParentId,
        workspaceId: before.workspaceId,
        deletedAt: null,
        isArchived: false,
      },
      select: { id: true, visibility: true, teamspaceId: true, databaseId: true, locked: true },
    });
    if (!targetParent) throw new NotFoundError();
    if (targetParent.locked && !can(wsRole, 'members.manage')) {
      throw new ForbiddenError();
    }
    // Moving a page under a new parent adds a child to it: the caller must be able to write that parent, as for a new
    // child page (audit NV-05; run-6 2026-12-18). Reordering under the current parent is not a new child.
    if (targetParentId !== before.parentId && !(await canWritePageById(tx, targetParentId))) {
      throw new ForbiddenError();
    }
    if (targetParent.databaseId !== null) {
      throw new UnprocessableEntityError('Cannot nest a page under a database row.');
    }
    if (
      targetParent.visibility !== before.visibility ||
      targetParent.teamspaceId !== before.teamspaceId
    ) {
      throw new UnprocessableEntityError('Move the page to the target space first.');
    }

    // A page cannot go under itself: walk up from the target through every page the caller can see (parent, or for a
    // database row the page showing its database; in the trash or not). page_loop_guard in rls.sql refuses the rest.
    // UNION ends it on a loop already stored; one lookup by id per page, as in move-rights.ts.
    const cycleRows = await tx.$queryRaw<{ hit: number }[]>`
      WITH RECURSIVE way_up(id) AS (
        SELECT ${targetParentId}::text
        UNION
        SELECT up.id
          FROM way_up w
          CROSS JOIN LATERAL (SELECT parent_id, database_id FROM pages WHERE id = w.id AND workspace_id = ${before.workspaceId} LIMIT 1) p
          LEFT JOIN LATERAL (SELECT page_id FROM databases WHERE id = p.database_id AND workspace_id = ${before.workspaceId} LIMIT 1) d ON true
          CROSS JOIN LATERAL (VALUES (p.parent_id), (d.page_id)) up(id)
         WHERE up.id IS NOT NULL
      )
      SELECT 1 AS hit FROM way_up WHERE id = ${before.id} LIMIT 1
    `;
    if (cycleRows.length > 0) {
      throw new UnprocessableEntityError('Cannot move a page into its own subtree.');
    }
  }

  if (input.position !== undefined) return { parentId: targetParentId, position: input.position };

  // The anchors must lie in the section of the sidebar the page is in. The place next to them is found among all pages
  // under that parent, since the sections share one order.
  const section = await tx.page.findMany({
    where: {
      workspaceId: before.workspaceId,
      parentId: targetParentId,
      visibility: before.visibility,
      teamspaceId: before.teamspaceId,
      databaseId: null,
      isArchived: false,
      deletedAt: null,
    },
    orderBy: PAGE_ORDER,
    select: { id: true },
  });
  checkAnchors(section.map((s) => s.id), before.id, input);
  const list = { workspaceId: before.workspaceId, parentId: targetParentId };
  return { parentId: targetParentId, position: await placePage(tx, list, spotOf(input), before.id) };
}
