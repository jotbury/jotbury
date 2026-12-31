import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import {
  ALLOWED_OPS_BY_TYPE,
  DEFAULT_ROWS_LIMIT,
  MAX_ROWS_LIMIT,
  MAX_TITLE_LENGTH,
  positionAfter,
  canChangePropertyType,
  computeFooter,
  coverForImage,
  isComputedPropertyType,
  isValidUuid,
  parseCover,
  parseFormula,
  parseIsoDateToEpochMs,
  resolveViewFilter,
  validateCellValue,
  validatePropertyConfig,
  storedViewConfigSchema,
  type FileRefValue,
  type FilterLeaf,
  type FilterNode,
  type FooterKind,
  type PropertyType,
  type RelationConfig,
  type RollupConfig,
  type SelectConfig,
  type SortItem,
  type StatusConfig,
  type UnsavedView,
} from '@jotbury/shared';
import { withIdentity } from '../middleware/auth.ts';
import { ForbiddenError, NotFoundError, requireRole } from '../permissions.ts';
import { audit, AUDIT_ACTIONS } from '../audit.ts';
import {
  hydrateRows,
  planLiveFormulas,
  upsertRowValue,
  type DbPropertyRecord,
  type HydratedRow,
  type HydratableRowPage,
} from './values.ts';
import { NO_LIVE_COLUMNS, loadLiveColumns, readLiveColumn, readerFormulaValues, type LiveColumns } from './live-columns.ts';
import { withRowQuery } from './row-query.ts';
import { linkIds, livingLinks, mergeSentLinks, readableRowIds, relationFilterSql } from './relation-links.ts';
import { findRowsContaining, inBothLists, shownTitleContainsSql } from './row-search.ts';
import { valuesForView } from './view-defaults.ts';
import {
  MAX_AUTONUMBER,
  allocateAutonumber,
  backfillAutonumber,
  findFormulaCycle,
  storedResultType,
  recomputeDependentRollupFormulas,
  recomputeFormulasForRows,
  validateFormulaForProperties,
} from './formula.ts';
import {
  ConflictError,
  completeIdempotency,
  reserveIdempotency,
} from './idempotency.ts';
import {
  BULK_WRITE,
  editablePageIds,
  buildInheritedPageData,
  canWriteDatabaseRows,
  isPageLocked,
  requireDatabaseUnlocked,
  requirePageWriteAccess,
  requireRowWriteAccess,
  resolveInheritedPageScope,
} from './page-access.ts';
import { sanitizeDocContent } from '../blocks/service.ts';
import { copyImagesToPages, imageCopyKey, removeCopiedFiles, type ImageCopyRequest } from '../images/service.ts';
import { docImageIds, swapDocImages } from '../images/doc-images.ts';
import { pruneDeadViewReferences, withUnsaved } from './views.ts';
import { ensurePagesLocked, markPagesCreated } from '../page-locks.ts';
import { watched, type WriteWatch } from '../write-watch.ts';
import { checkStoredTitle } from '../expected-title.ts';
import { arrangeRows, listCursor, moveInList, placeRow, renumbered, spotOf } from '../ordering.ts';
import { parseStorableJson } from '../request-input.ts';
import { filterContext } from '../today.ts';

export { ConflictError, ForbiddenError, NotFoundError };

export class BadRequestError extends Error {
  constructor(message: string) {
    super(message);
  }
}

export interface RequestMeta {
  ip?: string | null;
  requestId?: string | null;
  tokenId?: string | null;
  /** Where the person is (today.ts). Only the web app says so; without it "today" is the day in UTC. */
  timeZone?: string;
  /** Called when an Idempotency-Key request is answered from the stored first response (nothing was executed). */
  onReplay?: () => void;
}

function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, '\\$&');
}

async function assertWorkspaceMember(tx: Prisma.TransactionClient, workspaceId: string): Promise<void> {
  const ws = await tx.workspace.findFirst({ where: { id: workspaceId }, select: { id: true } });
  if (!ws) throw new NotFoundError();
}

export async function pruneIdempotencyKeys(userId: string): Promise<number> {
  return withIdentity(userId, async (tx) => {
    const rows = await tx.$queryRaw<{ prune_idempotency_keys: number }[]>`
      SELECT public.prune_idempotency_keys()
    `;
    return rows[0]?.prune_idempotency_keys ?? 0;
  });
}

export function toPropertyRecord(p: {
  id: string;
  databaseId: string;
  workspaceId: string;
  name: string;
  type: string;
  config: Prisma.JsonValue;
  position: string;
  createdAt: Date;
}): DbPropertyRecord {
  return {
    ...p,
    type: p.type as PropertyType,
  };
}

// ============================================================================
// Databases CRUD
// ============================================================================

export interface CreateDatabaseInput {
  name: string;
  icon?: string | null;
  description?: string | null;
  parentId?: string | null;
}

export async function createDatabase(
  userId: string,
  workspaceId: string,
  input: CreateDatabaseInput,
  idempotencyKey?: string,
  meta?: RequestMeta,
  /** Notion import only: the database's id, and that at the top level only its maker sees it. */
  id?: string,
  isPrivate = false,
  /** Notion import only (write-watch.ts). */
  watch?: WriteWatch,
) {
  const route = `POST /workspaces/${workspaceId}/databases`;
  return withIdentity(userId, watched(watch, async (tx) => {
    await requireRole(tx, userId, workspaceId, 'content.write');

    let idemRequestHash: string | null = null;
    if (idempotencyKey) {
      const idem = await reserveIdempotency<Record<string, unknown>>(
        tx,
        userId,
        route,
        idempotencyKey,
        {
          name: input.name,
          icon: input.icon ?? null,
          description: input.description ?? null,
          parentId: input.parentId ?? null,
        },
      );
      if (idem.kind === 'replay') {
        meta?.onReplay?.();
        return idem.response;
      }
      idemRequestHash = idem.requestHash;
    }

    const parentScope = await resolveInheritedPageScope(tx, workspaceId, input.parentId, {
      requireNonRowParent: true,
    });

    const lastPage = await tx.page.findFirst({
      where: { workspaceId, parentId: input.parentId ?? null, databaseId: null, isArchived: false },
      orderBy: { position: 'desc' },
      select: { position: true },
    });
    const position = positionAfter(lastPage?.position);

    const hostingPage = await tx.page.create({
      data: buildInheritedPageData({
        workspaceId,
        parentId: input.parentId ?? null,
        databaseId: null,
        title: input.name,
        icon: input.icon ?? null,
        position,
        userId,
        scope: isPrivate && !input.parentId ? { visibility: 'private', teamspaceId: null } : parentScope,
      }),
    });
    // New in this transaction: invisible to every other one, so it needs no lock (page-locks.ts).
    markPagesCreated(tx, [hostingPage.id]);

    const db = await tx.database.create({
      data: {
        id,
        workspaceId,
        pageId: hostingPage.id,
        name: input.name,
        icon: input.icon ?? null,
        description: input.description ?? null,
        createdBy: userId,
      },
    });

    const titleProp = await tx.databaseProperty.create({
      data: {
        databaseId: db.id,
        workspaceId,
        name: 'Name',
        type: 'title',
        config: {},
        position: positionAfter(null),
      },
    });

    // A view-less database must not exist: viewers (who cannot create views) would see nothing.
    await tx.databaseView.create({
      data: {
        databaseId: db.id,
        workspaceId,
        name: 'All',
        type: 'table',
        config: { v: 1 },
        position: positionAfter(null),
        createdBy: userId,
      },
    });

    await audit(
      {
        workspaceId,
        actorUserId: userId,
        action: AUDIT_ACTIONS.DATABASE_CREATE,
        targetType: 'database',
        targetId: db.id,
        ip: meta?.ip,
        requestId: meta?.requestId,
        tokenId: meta?.tokenId,
        meta: { pageId: hostingPage.id },
      },
      tx,
      { strict: true },
    );

    const result = { ...db, properties: [titleProp] };
    if (idempotencyKey && idemRequestHash) {
      await completeIdempotency(tx, userId, route, idempotencyKey, idemRequestHash, result);
    }
    return result;
  }));
}

export async function listDatabases(userId: string, workspaceId: string) {
  return withIdentity(userId, async (tx) => {
    await assertWorkspaceMember(tx, workspaceId);
    return tx.database.findMany({
      where: { workspaceId, page: { deletedAt: null } },
      orderBy: { createdAt: 'asc' },
    });
  });
}

export async function getDatabase(userId: string, databaseId: string) {
  return withIdentity(userId, async (tx) => {
    const db = await tx.database.findFirst({
      where: { id: databaseId },
      include: {
        properties: {
          orderBy: [{ position: 'asc' }, { id: 'asc' }],
        },
      },
    });
    if (!db) throw new NotFoundError();
    // Rows: a locked database stays writable; `locked` tells the client its structure is frozen.
    const canWrite = await canWriteDatabaseRows(tx, db.pageId);
    return { ...db, canWrite, locked: await isPageLocked(tx, db.pageId) };
  });
}

export async function updateDatabase(
  userId: string,
  databaseId: string,
  input: { name?: string; icon?: string | null; description?: string | null; expectedTitles?: string[] },
  meta?: RequestMeta,
  /** Notion import only (write-watch.ts). */
  watch?: WriteWatch,
) {
  return withIdentity(userId, watched(watch, async (tx) => {
    const db = await tx.database.findFirst({ where: { id: databaseId } });
    if (!db) throw new NotFoundError();
    await requirePageWriteAccess(tx, userId, db.pageId);
    await requireDatabaseUnlocked(tx, db.pageId);
    await ensurePagesLocked(tx, db.workspaceId, [db.pageId]);
    await watch?.before?.(tx);
    // Read again under the lock: somebody else may have renamed or deleted the database since.
    const current = await tx.database.findFirst({ where: { id: databaseId }, select: { name: true } });
    if (!current) throw new NotFoundError();
    if (input.expectedTitles) checkStoredTitle(current.name, input.expectedTitles, input.name);

    const updated = await tx.database.update({
      where: { id: databaseId },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.icon !== undefined ? { icon: input.icon } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
      },
      include: {
        properties: { orderBy: [{ position: 'asc' }, { id: 'asc' }] },
      },
    });

    if (input.name !== undefined || input.icon !== undefined) {
      await tx.page.update({
        where: { id: db.pageId },
        data: {
          ...(input.name !== undefined ? { title: input.name } : {}),
          ...(input.icon !== undefined ? { icon: input.icon } : {}),
          updatedBy: userId,
        },
      });
    }

    await audit(
      {
        workspaceId: db.workspaceId,
        actorUserId: userId,
        action: AUDIT_ACTIONS.DATABASE_UPDATE,
        targetType: 'database',
        targetId: db.id,
        ip: meta?.ip,
        requestId: meta?.requestId,
        meta: { pageId: db.pageId },
      },
      tx,
      { strict: true },
    );

    return { ...updated, canWrite: true, locked: false };
  }));
}

export async function deleteDatabase(userId: string, databaseId: string, meta?: RequestMeta) {
  return withIdentity(userId, async (tx) => {
    const db = await tx.database.findFirst({ where: { id: databaseId } });
    if (!db) throw new NotFoundError();
    // Deleting a database permanently cascades all rows and values (no trash yet), so require owner/admin.
    await requireRole(tx, userId, db.workspaceId, 'members.manage');
    await requirePageWriteAccess(tx, userId, db.pageId);

    // Deleting the hosting page cascades to databases -> database_properties, row pages -> database_row_values.
    await ensurePagesLocked(tx, db.workspaceId, [db.pageId], [db.id]);
    await tx.page.delete({ where: { id: db.pageId } });

    await audit(
      {
        workspaceId: db.workspaceId,
        actorUserId: userId,
        action: AUDIT_ACTIONS.DATABASE_DELETE,
        targetType: 'database',
        targetId: db.id,
        ip: meta?.ip,
        requestId: meta?.requestId,
        meta: { pageId: db.pageId },
      },
      tx,
      { strict: true },
    );

    return { ok: true };
  });
}

// ============================================================================
// Properties CRUD
// ============================================================================

async function nextPropertyPosition(tx: Prisma.TransactionClient, databaseId: string): Promise<string> {
  const last = await tx.databaseProperty.findFirst({
    where: { databaseId },
    orderBy: { position: 'desc' },
    select: { position: true },
  });
  return positionAfter(last?.position);
}

export interface CreatePropertyInput {
  name: string;
  type: PropertyType;
  config?: Record<string, unknown>;
  createBack?: boolean;
  backName?: string;
}

export async function createProperty(
  userId: string,
  databaseId: string,
  input: CreatePropertyInput,
  meta?: RequestMeta,
  /**
   * numberTakenNames: a name (or back name) already taken is stored as the first free numbered one ("Name 2", ...)
   * instead of refused. For callers that may not read the schema, so the answer does not tell them the name exists. The
   * database page lock taken below serialises creates, so two at once never get the same number.
   */
  opts: { numberTakenNames?: boolean } = {},
  /** Notion import only (write-watch.ts). */
  watch?: WriteWatch,
) {
  return withIdentity(userId, watched(watch, async (tx) => {
    const db = await tx.database.findFirst({ where: { id: databaseId } });
    if (!db) throw new NotFoundError();
    await requirePageWriteAccess(tx, userId, db.pageId);
    await requireDatabaseUnlocked(tx, db.pageId);
    // The new column marks this database's page, a back relation the target's page too, and a formula or autonumber
    // column writes a value on every row: all of them in one ordered lock before the first write.
    const backTarget = input.type === 'relation' && input.createBack
      ? (input.config as { targetDatabaseId?: unknown } | undefined)?.targetDatabaseId
      : undefined;
    const hostDbs = typeof backTarget === 'string' ? [db.id, backTarget] : [db.id];
    const hosts = await tx.database.findMany({ where: { id: { in: hostDbs } }, select: { pageId: true } });
    await ensurePagesLocked(
      tx,
      db.workspaceId,
      hosts.map((h) => h.pageId),
      input.type === 'formula' || input.type === 'autonumber' ? [db.id] : [],
    );
    await watch?.before?.(tx);

    if (input.type === 'title') {
      throw new BadRequestError('database already has a title property');
    }

    const cfgCheck = validatePropertyConfig(input.type, input.config);
    if (!cfgCheck.ok) {
      throw new BadRequestError(cfgCheck.error);
    }

    let name = input.name;
    const dup = await tx.databaseProperty.findFirst({
      where: { databaseId, name },
      select: { id: true },
    });
    if (dup) {
      if (!opts.numberTakenNames) throw new ConflictError('property name already exists');
      const taken = await tx.databaseProperty.findMany({ where: { databaseId }, select: { name: true } });
      name = firstFreeName(new Set(taken.map((p) => p.name)), name);
    }

    if (input.type === 'relation') {
      const relCfg = cfgCheck.config as RelationConfig;
      const targetDb = await tx.database.findFirst({
        where: { id: relCfg.targetDatabaseId, workspaceId: db.workspaceId },
      });
      if (!targetDb) {
        throw new BadRequestError('target database not found in workspace');
      }

      if (input.createBack) {
        await requirePageWriteAccess(tx, userId, targetDb.pageId);
        await requireDatabaseUnlocked(tx, targetDb.pageId);
        const existingTargetNames = new Set(
          (
            await tx.databaseProperty.findMany({
              where: { databaseId: targetDb.id },
              select: { name: true },
            })
          ).map((p) => p.name),
        );
        if (targetDb.id === db.id) existingTargetNames.add(name);

        let backName: string;
        if (input.backName) {
          backName = input.backName;
          if (existingTargetNames.has(backName)) {
            if (!opts.numberTakenNames) throw new ConflictError('back property name already exists on target database');
            backName = firstFreeName(existingTargetNames, backName);
          }
        } else {
          backName = db.name;
          if (existingTargetNames.has(backName)) {
            backName = `Related ${db.name}`;
          }
          let suffix = 2;
          while (existingTargetNames.has(backName)) {
            backName = `${db.name} (${suffix++})`;
          }
        }

        const propId = randomUUID();
        const backPropId = randomUUID();
        const pos = await nextPropertyPosition(tx, db.id);
        const backPos =
          targetDb.id === db.id ? positionAfter(pos) : await nextPropertyPosition(tx, targetDb.id);

        const prop = await tx.databaseProperty.create({
          data: {
            id: propId,
            databaseId: db.id,
            workspaceId: db.workspaceId,
            name: name,
            type: 'relation',
            config: {
              targetDatabaseId: targetDb.id,
              backPropertyId: backPropId,
              limit: relCfg.limit,
            },
            position: pos,
          },
        });

        const backProp = await tx.databaseProperty.create({
          data: {
            id: backPropId,
            databaseId: targetDb.id,
            workspaceId: db.workspaceId,
            name: backName,
            type: 'relation',
            config: {
              targetDatabaseId: db.id,
              backPropertyId: propId,
              limit: 'many',
            },
            position: backPos,
          },
        });

        await audit(
          {
            workspaceId: db.workspaceId,
            actorUserId: userId,
            action: AUDIT_ACTIONS.PROPERTY_CREATE,
            targetType: 'database_property',
            targetId: prop.id,
            ip: meta?.ip,
            requestId: meta?.requestId,
            tokenId: meta?.tokenId,
            meta: { databaseId: db.id, type: 'relation', backPropertyId: backProp.id },
          },
          tx,
          { strict: true },
        );

        return { ...prop, backProperty: backProp };
      }

      const pos = await nextPropertyPosition(tx, db.id);
      const prop = await tx.databaseProperty.create({
        data: {
          databaseId: db.id,
          workspaceId: db.workspaceId,
          name: name,
          type: 'relation',
          config: {
            targetDatabaseId: targetDb.id,
            backPropertyId: null,
            limit: relCfg.limit,
          },
          position: pos,
        },
      });

      await audit(
        {
          workspaceId: db.workspaceId,
          actorUserId: userId,
          action: AUDIT_ACTIONS.PROPERTY_CREATE,
          targetType: 'database_property',
          targetId: prop.id,
          ip: meta?.ip,
          requestId: meta?.requestId,
          tokenId: meta?.tokenId,
          meta: { databaseId: db.id, type: 'relation' },
        },
        tx,
        { strict: true },
      );

      return prop;
    }

    if (input.type === 'rollup') {
      const rollCfg = cfgCheck.config as RollupConfig;
      const relProp = await tx.databaseProperty.findFirst({
        where: { id: rollCfg.relationPropertyId, databaseId: db.id, type: 'relation' },
      });
      if (!relProp) {
        throw new BadRequestError('rollup relationPropertyId must reference a relation property on this database');
      }
      if (rollCfg.targetPropertyId) {
        const relTargetDbId = (relProp.config as Partial<RelationConfig>).targetDatabaseId;
        const targetProp = await tx.databaseProperty.findFirst({
          where: { id: rollCfg.targetPropertyId, databaseId: relTargetDbId, workspaceId: db.workspaceId },
          select: { id: true },
        });
        if (!targetProp) {
          throw new BadRequestError('rollup targetPropertyId must exist on the relation target database');
        }
      }
    }

    let finalConfig: unknown = cfgCheck.config;
    if (input.type === 'formula') {
      const existing = await tx.databaseProperty.findMany({ where: { databaseId: db.id } });
      const existingProps = existing.map(toPropertyRecord);
      const expression = (cfgCheck.config as { expression?: string }).expression;
      if (typeof expression !== 'string') {
        throw new BadRequestError('formula property requires a config.expression');
      }
      const { resultType, deps } = validateFormulaForProperties(existingProps, expression);
      const cycle = findFormulaCycle(existingProps, { id: '__new__', name: name, deps });
      if (cycle) {
        throw new BadRequestError(`formula dependency cycle: ${cycle.join(' → ')}`);
      }
      finalConfig = { expression, resultType: storedResultType(resultType) };
    }

    const pos = await nextPropertyPosition(tx, db.id);
    const prop = await tx.databaseProperty.create({
      data: {
        databaseId: db.id,
        workspaceId: db.workspaceId,
        name: name,
        type: input.type,
        config: finalConfig as Prisma.InputJsonValue,
        position: pos,
      },
    });

    if (input.type === 'formula' || input.type === 'autonumber') {
      // Both types populate existing rows inside this transaction:
      //  - formula: evaluate every row with the new expression
      //  - autonumber: assign creation-order numbers and seed the counter
      const allRows = await tx.page.findMany({
        where: { databaseId: db.id, isArchived: false },
        select: { id: true },
      });
      if (input.type === 'formula') {
        const allProps = (
          await tx.databaseProperty.findMany({ where: { databaseId: db.id } })
        ).map(toPropertyRecord);
        await recomputeFormulasForRows(tx, db, allProps, allRows.map((r) => r.id));
      } else {
        await backfillAutonumber(tx, db, prop.id);
      }
    }

    await audit(
      {
        workspaceId: db.workspaceId,
        actorUserId: userId,
        action: AUDIT_ACTIONS.PROPERTY_CREATE,
        targetType: 'database_property',
        targetId: prop.id,
        ip: meta?.ip,
        requestId: meta?.requestId,
        tokenId: meta?.tokenId,
        meta: { databaseId: db.id, type: input.type },
      },
      tx,
      { strict: true },
    );

    return prop;
  }));
}

/** `base 2`, `base 3`, ...: the first that is not taken. */
function firstFreeName(taken: ReadonlySet<string>, base: string): string {
  let n = 2;
  while (taken.has(`${base} ${n}`)) n++;
  return `${base} ${n}`;
}

/** Names of formula properties in this database that reference the given property name. */
export async function propertiesReferencing(
  tx: Prisma.TransactionClient,
  databaseId: string,
  propertyName: string,
): Promise<string[]> {
  const formulas = await tx.databaseProperty.findMany({
    where: { databaseId, type: 'formula' },
    select: { name: true, config: true },
  });
  const out: string[] = [];
  for (const f of formulas) {
    const expr = (f.config as { expression?: string } | undefined)?.expression;
    if (typeof expr !== 'string') continue;
    const parsed = parseFormula(expr);
    if (parsed.ok && parsed.deps.includes(propertyName)) out.push(f.name);
  }
  return out;
}

function extractOptionIds(config: unknown): Set<string> {
  const opts = (config as Partial<SelectConfig | StatusConfig> | undefined)?.options;
  const out = new Set<string>();
  if (Array.isArray(opts)) {
    for (const o of opts) {
      if (o && typeof o === 'object' && typeof o.id === 'string') out.add(o.id);
    }
  }
  return out;
}

export async function updateProperty(
  userId: string,
  databaseId: string,
  propId: string,
  input: { name?: string; type?: PropertyType; config?: Record<string, unknown> },
  meta?: RequestMeta,
  /** Notion import only (write-watch.ts). */
  watch?: WriteWatch,
) {
  return withIdentity(userId, watched(watch, async (tx) => {
    const db = await tx.database.findFirst({ where: { id: databaseId } });
    if (!db) throw new NotFoundError();
    await requirePageWriteAccess(tx, userId, db.pageId);
    await requireDatabaseUnlocked(tx, db.pageId);

    // The lock comes before the property is read (review 2026-12-21): every check below (formula references on a
    // rename or a rollup change, the rollup and relation settings) must see what committed before this write, or a
    // formula create queued ahead of it could commit between the check and the write. A config change may rewrite values
    // on every row (a new formula, fewer options), so it locks the rows too; a rename alone marks only the page.
    await ensurePagesLocked(tx, db.workspaceId, [db.pageId], input.config !== undefined ? [db.id] : []);
    await watch?.before?.(tx);

    const prop = await tx.databaseProperty.findFirst({
      where: { id: propId, databaseId },
    });
    if (!prop) throw new NotFoundError();

    const currentType = prop.type as PropertyType;
    const nextType = input.type ?? currentType;

    if (nextType !== currentType && !canChangePropertyType(currentType, nextType)) {
      throw new BadRequestError(`cannot change property type from "${currentType}" to "${nextType}"`);
    }

    if (input.name !== undefined && input.name !== prop.name) {
      const dup = await tx.databaseProperty.findFirst({
        where: { databaseId, name: input.name, id: { not: propId } },
        select: { id: true },
      });
      if (dup) throw new ConflictError('property name already exists');
      // Formulas reference properties by name: renaming a referenced property
      // would silently break them, so it is refused (delete/recreate instead).
      const referencing = await propertiesReferencing(tx, databaseId, prop.name);
      if (referencing.length > 0) {
        throw new PropertyReferencedError(referencing[0]);
      }
    }

    let nextConfig: unknown = prop.config;
    if (input.config !== undefined) {
      const cfgCheck = validatePropertyConfig(nextType, input.config);
      if (!cfgCheck.ok) throw new BadRequestError(cfgCheck.error);
      nextConfig = cfgCheck.config;

      if (nextType === 'formula') {
        const allProps = (
          await tx.databaseProperty.findMany({ where: { databaseId } })
        ).map(toPropertyRecord);
        const expression = (input.config as { expression?: string }).expression;
        if (typeof expression !== 'string') {
          throw new BadRequestError('formula property requires a config.expression');
        }
        const { resultType, deps } = validateFormulaForProperties(allProps, expression);
        const cycle = findFormulaCycle(
          allProps.filter((p) => p.id !== propId),
          { id: propId, name: input.name ?? prop.name, deps },
        );
        if (cycle) {
          throw new BadRequestError(`formula dependency cycle: ${cycle.join(' → ')}`);
        }
        nextConfig = { expression, resultType: storedResultType(resultType) };
      }

      // A rollup's settings are checked as on create. The settings of a rollup that a formula reads cannot change: the
      // stored formula values were worked out with the old ones, possibly from rows others cannot read (pen test
      // 2026-12-21, risk batch). Remove the formula reference first, as for a rename.
      if (nextType === 'rollup') {
        const nextRoll = nextConfig as RollupConfig;
        const relProp = await tx.databaseProperty.findFirst({
          where: { id: nextRoll.relationPropertyId, databaseId, type: 'relation' },
        });
        if (!relProp) {
          throw new BadRequestError('rollup relationPropertyId must reference a relation property on this database');
        }
        if (nextRoll.targetPropertyId) {
          const relTargetDbId = (relProp.config as Partial<RelationConfig>).targetDatabaseId;
          const targetProp = await tx.databaseProperty.findFirst({
            where: { id: nextRoll.targetPropertyId, databaseId: relTargetDbId, workspaceId: db.workspaceId },
            select: { id: true },
          });
          if (!targetProp) {
            throw new BadRequestError('rollup targetPropertyId must exist on the relation target database');
          }
        }
        const oldRoll = prop.config as Partial<RollupConfig>;
        const changed =
          oldRoll.relationPropertyId !== nextRoll.relationPropertyId ||
          (oldRoll.targetPropertyId ?? null) !== (nextRoll.targetPropertyId ?? null) ||
          oldRoll.fn !== nextRoll.fn;
        if (changed) {
          const referencing = await propertiesReferencing(tx, databaseId, prop.name);
          if (referencing.length > 0) {
            throw new BadRequestError(`cannot change rollup: referenced by formula ${referencing[0]}`);
          }
        }
      }

      // Keep relation target/back links immutable via PATCH config to preserve two-way integrity.
      if (nextType === 'relation') {
        const oldRel = prop.config as RelationConfig;
        const newRel = nextConfig as RelationConfig;
        if (
          newRel.targetDatabaseId !== oldRel.targetDatabaseId ||
          newRel.backPropertyId !== oldRel.backPropertyId
        ) {
          throw new BadRequestError('cannot retarget an existing relation property');
        }
      }

      // If select/status/multi_select removed option IDs, clear them from existing row values atomically.
      if (nextType === 'select' || nextType === 'status' || nextType === 'multi_select') {
        const oldIds = extractOptionIds(prop.config);
        const newIds = extractOptionIds(nextConfig);
        const removedIds = [...oldIds].filter((id) => !newIds.has(id));
        if (removedIds.length > 0) {
          if (nextType === 'select' || nextType === 'status') {
            await tx.$executeRawUnsafe(
              `DELETE FROM database_row_values
               WHERE property_id = $1
                 AND workspace_id = $2
                 AND jsonb_typeof(value) = 'string'
                 AND (value #>> '{}') = ANY($3::text[])`,
              propId,
              db.workspaceId,
              removedIds,
            );
          } else {
            await tx.$executeRawUnsafe(
              `UPDATE database_row_values
               SET value = COALESCE(
                     (SELECT jsonb_agg(elem)
                      FROM jsonb_array_elements_text(value) AS elem
                      WHERE NOT (elem = ANY($3::text[]))),
                     '[]'::jsonb
                   ),
                   updated_at = now()
               WHERE property_id = $1
                 AND workspace_id = $2
                 AND jsonb_typeof(value) = 'array'`,
              propId,
              db.workspaceId,
              removedIds,
            );
          }
        }
      }
    }

    const updated = await tx.databaseProperty.update({
      where: { id: propId },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(nextType !== currentType ? { type: nextType } : {}),
        ...(input.config !== undefined ? { config: nextConfig as Prisma.InputJsonValue } : {}),
      },
    });

    // A changed formula expression changes every row's stored value.
    if (nextType === 'formula' && input.config !== undefined) {
      const allProps = (
        await tx.databaseProperty.findMany({ where: { databaseId } })
      ).map(toPropertyRecord);
      const allRows = await tx.page.findMany({
        where: { databaseId, isArchived: false },
        select: { id: true },
      });
      await recomputeFormulasForRows(tx, db, allProps, allRows.map((r) => r.id));
    }

    await audit(
      {
        workspaceId: db.workspaceId,
        actorUserId: userId,
        action: AUDIT_ACTIONS.PROPERTY_CHANGE,
        targetType: 'database_property',
        targetId: propId,
        ip: meta?.ip,
        requestId: meta?.requestId,
        tokenId: meta?.tokenId,
        meta: { databaseId, typeChanged: nextType !== currentType },
      },
      tx,
      { strict: true },
    );

    return updated;
  }));
}

export async function deleteProperty(
  userId: string,
  databaseId: string,
  propId: string,
  meta?: RequestMeta,
) {
  return withIdentity(userId, async (tx) => {
    const db = await tx.database.findFirst({ where: { id: databaseId } });
    if (!db) throw new NotFoundError();
    await requirePageWriteAccess(tx, userId, db.pageId);
    await requireDatabaseUnlocked(tx, db.pageId);

    // Deleting a column deletes its value on every row (and a two-way relation's back column on the target's rows).
    // Only the lock is planned from this first read (a property's type and a relation's back link never change); every
    // check is made on the property as read AFTER the lock (review 2026-12-21: checking formula references before
    // it let a formula create queued ahead commit in between, leaving a formula over a deleted property).
    const planned = await tx.databaseProperty.findFirst({
      where: { id: propId, databaseId },
      select: { type: true, config: true },
    });
    const backDbId =
      planned?.type === 'relation'
        ? (
            await tx.databaseProperty.findFirst({
              where: { id: String((planned.config as Partial<RelationConfig>).backPropertyId ?? ''), workspaceId: db.workspaceId },
              select: { databaseId: true },
            })
          )?.databaseId
        : undefined;
    await ensurePagesLocked(tx, db.workspaceId, [db.pageId], backDbId ? [db.id, backDbId] : [db.id]);

    const prop = await tx.databaseProperty.findFirst({
      where: { id: propId, databaseId },
    });
    if (!prop) throw new NotFoundError();
    if (prop.type === 'title') {
      throw new BadRequestError('cannot delete title property');
    }

    const referencing = await propertiesReferencing(tx, databaseId, prop.name);
    if (referencing.length > 0) {
      throw new BadRequestError(
        `cannot delete property: referenced by formula ${referencing[0]}`,
      );
    }

    let deletedBackId: string | null = null;
    if (prop.type === 'relation') {
      const relCfg = prop.config as Partial<RelationConfig>;
      if (typeof relCfg.backPropertyId === 'string') {
        // Two-way relation delete policy: delete both sides and their values in the same transaction.
        const back = await tx.databaseProperty.findFirst({
          where: { id: relCfg.backPropertyId, workspaceId: db.workspaceId },
          select: { id: true, databaseId: true },
        });
        if (back) {
          if (back.databaseId !== db.id) {
            const backDb = await tx.database.findFirst({
              where: { id: back.databaseId },
              select: { pageId: true },
            });
            if (backDb) {
              await requirePageWriteAccess(tx, userId, backDb.pageId);
              await requireDatabaseUnlocked(tx, backDb.pageId);
            }
          }
          await tx.databaseProperty.delete({ where: { id: back.id } });
          deletedBackId = back.id;
        }
      }
    }

    await tx.databaseProperty.delete({ where: { id: propId } });

    await audit(
      {
        workspaceId: db.workspaceId,
        actorUserId: userId,
        action: AUDIT_ACTIONS.PROPERTY_DELETE,
        targetType: 'database_property',
        targetId: propId,
        ip: meta?.ip,
        requestId: meta?.requestId,
        meta: { databaseId, type: prop.type, ...(deletedBackId ? { deletedBackId } : {}) },
      },
      tx,
      { strict: true },
    );

    return { ok: true, ...(deletedBackId ? { deletedBackId } : {}) };
  });
}

/** The whole new order of a database's properties or views that a request asks for. */
export function requestedOrder(
  kind: 'property' | 'view',
  ids: readonly string[],
  input: { movingId: string; beforeId?: string | null; afterId?: string | null } | { orderedIds: string[] },
): string[] {
  const known = new Set(ids);
  if ('orderedIds' in input) {
    if (input.orderedIds.length !== ids.length || new Set(input.orderedIds).size !== ids.length) {
      throw new BadRequestError(`orderedIds must contain every ${kind} id of the database exactly once`);
    }
    if (!input.orderedIds.every((id) => known.has(id))) throw new BadRequestError(`unknown ${kind} id in orderedIds`);
    return input.orderedIds;
  }
  if (!known.has(input.movingId)) throw new NotFoundError();
  known.delete(input.movingId);
  if (input.beforeId && !known.has(input.beforeId)) throw new BadRequestError('invalid beforeId');
  if (input.afterId && !known.has(input.afterId)) throw new BadRequestError('invalid afterId');
  return moveInList(ids, input.movingId, spotOf(input));
}

export async function reorderProperties(
  userId: string,
  databaseId: string,
  input:
    | { propertyId: string; beforeId?: string | null; afterId?: string | null }
    | { orderedIds: string[] },
) {
  return withIdentity(userId, async (tx) => {
    const db = await tx.database.findFirst({ where: { id: databaseId } });
    if (!db) throw new NotFoundError();
    await requirePageWriteAccess(tx, userId, db.pageId);
    await requireDatabaseUnlocked(tx, db.pageId);
    await ensurePagesLocked(tx, db.workspaceId, [db.pageId]);

    const inOrder = { where: { databaseId }, orderBy: [{ position: 'asc' as const }, { id: 'asc' as const }] };
    const all = await tx.databaseProperty.findMany(inOrder);
    const ordered = requestedOrder(
      'property',
      all.map((p) => p.id),
      'orderedIds' in input ? input : { ...input, movingId: input.propertyId },
    );
    for (const { id, position } of renumbered(all, ordered)) await tx.databaseProperty.update({ where: { id }, data: { position } });
    return { properties: await tx.databaseProperty.findMany(inOrder) };
  });
}

// ============================================================================
// Cell value validation & two-way relation sync
// ============================================================================

async function readRelationArray(
  tx: Prisma.TransactionClient,
  pageId: string,
  propertyId: string,
): Promise<string[]> {
  const row = await tx.databaseRowValue.findUnique({
    where: { pageId_propertyId: { pageId, propertyId } },
    select: { value: true },
  });
  return linkIds(row?.value);
}

/**
 * A link of a two-way relation stands in the cells of both rows, and nobody can write a cell of a row they cannot edit
 * (row-level security). Of `linkedIds`, rows the caller can read whose link with row `pageId` is to be added or removed,
 * the ones whose link the caller cannot change on both sides, with the reason:
 * - all of them, when they cannot read the other database: a linked row can be shared with them without it;
 * - those they cannot edit, or can only add by taking them from a row they cannot edit (the other side allows one link).
 * None in a one-way relation, or when the other column is gone.
 */
async function linksOutOfReach(
  tx: Prisma.TransactionClient,
  prop: DbPropertyRecord,
  pageId: string,
  linkedIds: readonly string[],
): Promise<{ ids: Set<string>; reason: string }> {
  const cfg = prop.config as RelationConfig;
  const reason = 'this relation is two-way, and a row whose links would change with it is locked or read-only for you';
  if (!cfg.backPropertyId || linkedIds.length === 0) return { ids: new Set(), reason };
  if (!(await tx.database.findFirst({ where: { id: cfg.targetDatabaseId }, select: { id: true } }))) {
    return { ids: new Set(linkedIds), reason: 'this relation is two-way and its other database is not readable, so its links cannot be changed' };
  }
  const back = await tx.databaseProperty.findFirst({ where: { id: cfg.backPropertyId }, select: { config: true } });
  if (!back) return { ids: new Set(), reason };

  /** The rows that lose their link when this one is linked to the row (syncBackRelation), as far as the caller can read them. */
  const takenFrom = new Map<string, string[]>();
  if ((back.config as Partial<RelationConfig>).limit === 'one') {
    for (const id of linkedIds) {
      const holders = await readRelationArray(tx, id, cfg.backPropertyId);
      if (!holders.includes(pageId)) takenFrom.set(id, [...(await readableRowIds(tx, holders))]);
    }
  }
  const editable = await editablePageIds(tx, [...linkedIds, ...[...takenFrom.values()].flat()]);
  return { ids: new Set(linkedIds.filter((id) => ![id, ...(takenFrom.get(id) ?? [])].every((row) => editable.has(row)))), reason };
}

/**
 * Lock, in the global order (page-locks.ts), every page a save of `values` on these rows will touch: each row, the
 * rows its relation cells point at before and after the save, and, where the back relation allows one link, the
 * rows those targets are linked from now. The pages hosting their databases come with them. Rows found only later
 * (a link a concurrent save added, a rollup that reads one of these rows) are locked by upsertRowValue.
 */
async function lockRowWrite(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  databaseId: string,
  pageIds: readonly string[],
  values: Record<string, unknown> | undefined,
): Promise<void> {
  const ids = new Set<string>(pageIds);
  const relIds = Object.keys(values ?? {});
  const relProps = relIds.length
    ? await tx.databaseProperty.findMany({ where: { id: { in: relIds }, databaseId, type: 'relation' } })
    : [];
  for (const prop of relProps) {
    const next = Array.isArray(values![prop.id]) ? (values![prop.id] as unknown[]) : [];
    const added = next.filter((t): t is string => typeof t === 'string');
    for (const t of added) ids.add(t);
    for (const pageId of pageIds) {
      for (const t of await readRelationArray(tx, pageId, prop.id)) ids.add(t);
    }
    const backId = (prop.config as Partial<RelationConfig> | null)?.backPropertyId;
    if (backId && added.length > 0) {
      const back = await tx.databaseProperty.findFirst({ where: { id: backId, workspaceId }, select: { config: true } });
      if ((back?.config as Partial<RelationConfig> | null)?.limit === 'one') {
        for (const t of added) for (const s of await readRelationArray(tx, t, backId)) ids.add(s);
      }
    }
  }
  await ensurePagesLocked(tx, workspaceId, ids);
}

async function syncBackRelation(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  pageId: string,
  prop: DbPropertyRecord,
  oldTargets: readonly string[],
  newTargets: readonly string[],
): Promise<void> {
  const relCfg = prop.config as RelationConfig;
  if (!relCfg.backPropertyId) return;

  const backProp = await tx.databaseProperty.findFirst({
    where: { id: relCfg.backPropertyId, workspaceId },
  });
  if (!backProp) return;
  const backCfg = backProp.config as Partial<RelationConfig>;

  const oldSet = new Set(oldTargets);
  const newSet = new Set(newTargets);

  const removed = oldTargets.filter((id) => !newSet.has(id));
  const added = newTargets.filter((id) => !oldSet.has(id));

  for (const targetId of removed) {
    const cur = await readRelationArray(tx, targetId, backProp.id);
    const next = cur.filter((id) => id !== pageId);
    await upsertRowValue(tx, workspaceId, targetId, backProp.id, next);
  }

  for (const targetId of added) {
    const cur = await readRelationArray(tx, targetId, backProp.id);
    if (backCfg.limit === 'one') {
      // Remove targetId from any previously linked source row to keep one-to-many consistent. A source row the caller
      // cannot read keeps its link, on both sides (see relation-links.ts).
      const { links: sources, readable } = await livingLinks(tx, cur);
      for (const prevSourceId of sources) {
        if (prevSourceId !== pageId && readable.has(prevSourceId)) {
          const prevList = await readRelationArray(tx, prevSourceId, prop.id);
          await upsertRowValue(
            tx,
            workspaceId,
            prevSourceId,
            prop.id,
            prevList.filter((id) => id !== targetId),
          );
        }
      }
      await upsertRowValue(tx, workspaceId, targetId, backProp.id, [...sources.filter((id) => !readable.has(id)), pageId]);
    } else {
      if (!cur.includes(pageId)) {
        await upsertRowValue(tx, workspaceId, targetId, backProp.id, [...cur, pageId]);
      }
    }
  }
}

async function applyCellValues(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  propertiesById: Map<string, DbPropertyRecord>,
  pageId: string,
  rawValues: Record<string, unknown>,
  /**
   * Values that a caller which may not read the schema addressed by property NAME. Such a value that does not fit its
   * property (wrong type, a computed property, a person, file or row that is not there) is dropped instead of refused,
   * as a name that matches no property is: the answer must not tell the caller whether the name exists or what type it
   * has. Values addressed by property id are refused as always (ids are not guessable).
   */
  skipInvalid: ReadonlySet<string> = new Set(),
): Promise<{
  changedPropertyIds: string[];
  changedRelationPropertyIds: string[];
  titleFromValues?: string;
}> {
  const entries = Object.entries(rawValues);
  const validated: Array<{ prop: DbPropertyRecord; value: unknown }> = [];
  const allPersonIds = new Set<string>();
  const allFileIds = new Set<string>();
  const relationChecks: Array<{ prop: DbPropertyRecord; targetDbId: string; targetIds: string[] }> = [];

  for (const [propId, raw] of entries) {
    const prop = propertiesById.get(propId);
    if (!prop) {
      throw new BadRequestError(`unknown property "${propId}"`);
    }
    let check = validateCellValue({ type: prop.type, config: prop.config }, raw);
    if (!check.ok && prop.type === 'relation') {
      // Only links this person can read count as there: a refusal must not depend on one they cannot see.
      check = validateCellValue({ type: prop.type, config: prop.config }, raw, await readableRowIds(tx, await readRelationArray(tx, pageId, prop.id)));
    }
    if (!check.ok) {
      if (skipInvalid.has(propId)) continue;
      throw new CellValueError(`${prop.name}: ${check.error}`);
    }
    validated.push({ prop, value: check.value });

    if (prop.type === 'person' && Array.isArray(check.value)) {
      for (const uid of check.value as string[]) allPersonIds.add(uid);
    }
    if (prop.type === 'files' && Array.isArray(check.value)) {
      for (const item of check.value as FileRefValue[]) allFileIds.add(item.fileId);
    }
    if (prop.type === 'relation' && Array.isArray(check.value) && check.value.length > 0) {
      const relCfg = prop.config as RelationConfig;
      relationChecks.push({ prop, targetDbId: relCfg.targetDatabaseId, targetIds: check.value as string[] });
    }
  }

  // A value failing a check below is refused, or dropped when skipInvalid holds its property.
  const dropped = new Set<string>();
  const refuseOrDrop = (bad: (v: { prop: DbPropertyRecord; value: unknown }) => boolean, message: string) => {
    for (const v of validated) {
      if (!bad(v)) continue;
      if (!skipInvalid.has(v.prop.id)) throw new BadRequestError(message);
      dropped.add(v.prop.id);
    }
  };

  // Validate person userIds belong to the SAME workspace.
  if (allPersonIds.size > 0) {
    const uidList = [...allPersonIds];
    const members = await tx.workspaceMember.findMany({
      where: { workspaceId, userId: { in: uidList } },
      select: { userId: true },
    });
    if (members.length !== uidList.length) {
      const memberIds = new Set(members.map((m) => m.userId));
      refuseOrDrop(
        (v) => v.prop.type === 'person' && (v.value as string[]).some((u) => !memberIds.has(u)),
        'person values must be members of the same workspace',
      );
    }
  }

  // Validate files fileIds exist in the SAME workspace and are readable by the caller (RLS).
  if (allFileIds.size > 0) {
    const fileIdList = [...allFileIds];
    const foundFiles = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM public.files
      WHERE id = ANY(${fileIdList}::text[])
        AND workspace_id = ${workspaceId}
    `;
    if (foundFiles.length !== fileIdList.length) {
      const found = new Set(foundFiles.map((f) => f.id));
      refuseOrDrop(
        (v) => v.prop.type === 'files' && (v.value as FileRefValue[]).some((f) => !found.has(f.fileId)),
        'files values must reference readable files in the same workspace',
      );
    }
  }

  // Validate relation target pageIds are rows of the target database in the SAME workspace.
  for (const rc of relationChecks) {
    const rows = await tx.page.findMany({
      where: {
        id: { in: rc.targetIds },
        databaseId: rc.targetDbId,
        workspaceId,
      },
      select: { id: true },
    });
    if (rows.length !== rc.targetIds.length) {
      refuseOrDrop((v) => v.prop === rc.prop, 'relation targets must be rows of the target database in the same workspace');
    }
  }

  let titleFromValues: string | undefined;
  const changedPropertyIds: string[] = [];
  const changedRelationPropertyIds: string[] = [];

  for (const { prop, value } of validated) {
    if (dropped.has(prop.id)) continue;
    if (prop.type === 'relation') {
      // The caller sends the whole list as they see it: links to rows they cannot read are kept, on both sides, and
      // nothing in the answer says so.
      const { links: oldTargets, readable } = await livingLinks(tx, await readRelationArray(tx, pageId, prop.id));
      const nextTargets = mergeSentLinks(oldTargets, readable, value as string[]);
      // A two-way link changes on both sides or not at all.
      const changed = [...oldTargets.filter((id) => !nextTargets.includes(id)), ...nextTargets.filter((id) => !oldTargets.includes(id))];
      const { ids: outOfReach, reason } = await linksOutOfReach(tx, prop, pageId, changed);
      if (outOfReach.size > 0) {
        if (!skipInvalid.has(prop.id)) throw new BadRequestError(reason);
        continue;
      }
      changedPropertyIds.push(prop.id);
      await upsertRowValue(tx, workspaceId, pageId, prop.id, nextTargets);
      await syncBackRelation(tx, workspaceId, pageId, prop, oldTargets, nextTargets);
      changedRelationPropertyIds.push(prop.id);
      continue;
    }
    changedPropertyIds.push(prop.id);
    if (prop.type === 'title') {
      titleFromValues = value as string;
      continue;
    }
    await upsertRowValue(tx, workspaceId, pageId, prop.id, value);
  }

  return { changedPropertyIds, changedRelationPropertyIds, titleFromValues };
}

// ============================================================================
// Rows CRUD
// ============================================================================

/**
 * Public API additions to a row write, for a caller that may not read the schema: `skipInvalidPropIds` are the
 * properties it addressed by name (see applyCellValues), and `sentValues` are its values as it sent them. The
 * idempotency fingerprint of a create uses them instead of the resolved values, so a reused key is refused or replayed
 * the same way whether its names exist or not; an update that sent any value writes the row (its version moves) even
 * when every value was dropped, as when one was kept.
 */
export interface RowWriteOnlyInput {
  skipInvalidPropIds?: ReadonlySet<string>;
  sentValues?: Record<string, unknown>;
}

export async function createRow(
  userId: string,
  databaseId: string,
  /** `viewId` (web app only): the view the row is made in; the row gets the values its filter demands. `unsaved`: see withUnsaved. */
  input: { title?: string; icon?: string | null; values?: Record<string, unknown>; viewId?: string; unsaved?: UnsavedView } & RowWriteOnlyInput,
  idempotencyKey?: string,
  meta?: RequestMeta,
  /** Public API and Notion import: writes the row's page body in the same transaction as the row (all or nothing). */
  withBody?: { fingerprint: unknown; write: (tx: Prisma.TransactionClient, rowPageId: string) => Promise<void> },
  /** Notion import only: the row's id. */
  id?: string,
  /** Notion import only (write-watch.ts). */
  watch?: WriteWatch,
): Promise<HydratedRow> {
  const route = `POST /databases/${databaseId}/rows`;
  return withIdentity(userId, watched(watch, async (tx) => {
    const db = await tx.database.findFirst({
      where: { id: databaseId },
      include: { properties: { orderBy: [{ position: 'asc' }, { id: 'asc' }] } },
    });
    if (!db) throw new NotFoundError();
    await requireRowWriteAccess(tx, userId, db.pageId);

    let idemRequestHash: string | null = null;
    if (idempotencyKey) {
      const idem = await reserveIdempotency<HydratedRow>(tx, userId, route, idempotencyKey, {
        title: input.title ?? '',
        icon: input.icon ?? null,
        values: input.sentValues ?? input.values ?? null,
        ...(input.viewId ? { viewId: input.viewId } : {}),
        ...(input.unsaved ? { unsaved: input.unsaved } : {}),
        ...(withBody ? { body: withBody.fingerprint } : {}),
      });
      if (idem.kind === 'replay') {
        meta?.onReplay?.();
        return idem.response;
      }
      idemRequestHash = idem.requestHash;
    }

    const properties = db.properties.map(toPropertyRecord);
    const demanded = input.viewId ? await valuesForView(tx, userId, db, input.viewId, properties, input, meta?.timeZone, input.unsaved) : {};
    const values = { ...demanded, ...input.values };

    await lockRowWrite(tx, db.workspaceId, db.id, [db.pageId], values);
    const hostScope = await resolveInheritedPageScope(tx, db.workspaceId, db.pageId, { requireWrite: false });

    const propertiesById = new Map(properties.map((p) => [p.id, p]));

    const lastRow = await tx.page.findFirst({
      where: { databaseId: db.id, isArchived: false },
      orderBy: { position: 'desc' },
      select: { position: true },
    });
    const position = positionAfter(lastRow?.position);

    let rowPage = await tx.page.create({
      data: buildInheritedPageData({
        id,
        workspaceId: db.workspaceId,
        parentId: null,
        databaseId: db.id,
        title: input.title ?? '',
        icon: input.icon ?? null,
        position,
        userId,
        scope: hostScope,
      }),
    });
    markPagesCreated(tx, [rowPage.id]);

    let changedPropertyIds: string[] = [];
    let changedRelationPropertyIds: string[] = [];
    if (Object.keys(values).length > 0) {
      const mayDrop = new Set([...(input.skipInvalidPropIds ?? []), ...Object.keys(demanded)]);
      const applied = await applyCellValues(tx, db.workspaceId, propertiesById, rowPage.id, values, mayDrop);
      changedPropertyIds = applied.changedPropertyIds;
      changedRelationPropertyIds = applied.changedRelationPropertyIds;
      if (applied.titleFromValues !== undefined && applied.titleFromValues !== rowPage.title) {
        rowPage = await tx.page.update({
          where: { id: rowPage.id },
          data: { title: applied.titleFromValues },
        });
      }
    }

    if (withBody) await withBody.write(tx, rowPage.id);

    // Autonumber cells: allocate the per-database counter value atomically in
    // this same transaction (never reused, even after row deletes).
    const autoProps = properties.filter((p) => p.type === 'autonumber');
    if (autoProps.length > 0) {
      for (const p of autoProps) {
        const n = await allocateAutonumber(tx, db.id, db.workspaceId);
        await upsertRowValue(tx, db.workspaceId, rowPage.id, p.id, n);
      }
    }

    // Formula cells are stored values: evaluate them for the new row now, so the
    // returned hydrated row and any sort/filter see the computed result.
    if (properties.some((p) => p.type === 'formula')) {
      await recomputeFormulasForRows(tx, db, properties, [rowPage.id]);
    }

    await audit(
      {
        workspaceId: db.workspaceId,
        actorUserId: userId,
        action: AUDIT_ACTIONS.ROW_CREATE,
        targetType: 'row',
        targetId: rowPage.id,
        ip: meta?.ip,
        requestId: meta?.requestId,
        tokenId: meta?.tokenId,
        meta: { databaseId: db.id, propertyIds: changedPropertyIds },
      },
      tx,
      { strict: true },
    );

    if (changedRelationPropertyIds.length > 0) {
      await audit(
        {
          workspaceId: db.workspaceId,
          actorUserId: userId,
          action: AUDIT_ACTIONS.RELATION_CHANGE,
          targetType: 'row',
          targetId: rowPage.id,
          ip: meta?.ip,
          requestId: meta?.requestId,
          tokenId: meta?.tokenId,
          meta: { databaseId: db.id, propertyIds: changedRelationPropertyIds },
        },
        tx,
        { strict: true },
      );
    }

    await stampTouchedPagesNow(tx);
    const stamped = await tx.page.findUniqueOrThrow({ where: { id: rowPage.id } });
    const hydrated = (await hydrateRows(tx, properties, [stamped]))[0];
    if (idempotencyKey && idemRequestHash) {
      await completeIdempotency(tx, userId, route, idempotencyKey, idemRequestHash, hydrated);
    }
    return hydrated;
  }));
}

/**
 * A rename refused because a formula reads the property. The message names that formula property (schema detail); only
 * a caller that may read the schema renames (a key without databases:read is refused every rename up front).
 */
export class PropertyReferencedError extends BadRequestError {
  constructor(formulaName: string) {
    super(`cannot rename property: referenced by formula ${formulaName}`);
  }
}

/**
 * A cell value that does not fit its property. The detailed message names the property and its type (schema), which a
 * caller that may not read the schema must not learn from an id it sent; such a caller gets the fixed message instead.
 */
export class CellValueError extends BadRequestError {
  static readonly CONTENT_FREE_MESSAGE = 'a value does not fit its property';
}

/** Optional optimistic check on a row update: the row changed since the caller last read it. */
export class RowConflictError extends ConflictError {
  readonly currentUpdatedAt: Date;
  readonly currentVersion: number;
  constructor(currentUpdatedAt: Date, currentVersion: number, checked: 'expectedUpdatedAt' | 'expectedVersion') {
    super(`row was changed since ${checked}; read it again and retry`);
    this.currentUpdatedAt = currentUpdatedAt;
    this.currentVersion = currentVersion;
  }
}

const STAMP_TRIGGERS = [
  'touch_stamp_blocks',
  'touch_stamp_values',
  'touch_stamp_properties',
  'touch_stamp_views',
  'touch_stamp_databases',
  'touch_stamp_row_deletes',
  'touch_stamp_rows',
].join(', ');

/**
 * Run the commit-time page stamps (edited time, row version) now, so the row we are about to return already carries
 * the version it will have once this transaction commits. Writes made afterwards queue and stamp at commit as usual.
 */
async function stampTouchedPagesNow(tx: Prisma.TransactionClient): Promise<void> {
  await tx.$executeRawUnsafe(`SET CONSTRAINTS ${STAMP_TRIGGERS} IMMEDIATE`);
  await tx.$executeRawUnsafe(`SET CONSTRAINTS ${STAMP_TRIGGERS} DEFERRED`);
}

/**
 * Importer-only: give rows the autonumber values they had in the source system (Notion `unique_id`), and raise the
 * database counter to at least the largest of them, so the next row created by any path continues after it and a gap
 * is never reused. Not reachable from any route: autonumber cells stay read-only to every writer.
 *
 * One transaction. The counter row is upserted first, so its row lock serialises this against concurrent row creates
 * (which allocate through the same row). Values already equal are not rewritten (a re-run changes nothing), the counter
 * only ever goes up (GREATEST), and the call fails as a whole with ConflictError if any two rows of the database
 * would then hold the same number.
 */
export async function setImportedAutonumbers(
  userId: string,
  databaseId: string,
  propertyId: string,
  assignments: ReadonlyArray<{ rowId: string; value: number }>,
): Promise<{ updated: number; lastValue: number }> {
  return withIdentity(userId, async (tx) => {
    const db = await tx.database.findFirst({ where: { id: databaseId } });
    if (!db) throw new NotFoundError();
    await requireRowWriteAccess(tx, userId, db.pageId);
    const prop = await tx.databaseProperty.findFirst({ where: { id: propertyId, databaseId: db.id } });
    if (prop?.type !== 'autonumber') throw new BadRequestError('property is not an autonumber property of this database');

    const seen = new Set<number>();
    let max = 0;
    for (const a of assignments) {
      if (!Number.isInteger(a.value) || a.value < 1 || a.value > MAX_AUTONUMBER) {
        throw new BadRequestError(`autonumber values must be whole numbers from 1 to ${MAX_AUTONUMBER}`);
      }
      if (seen.has(a.value)) throw new BadRequestError(`autonumber value ${a.value} is assigned twice`);
      seen.add(a.value);
      max = Math.max(max, a.value);
    }
    const rowIds = assignments.map((a) => a.rowId);
    const found = await tx.page.findMany({ where: { id: { in: rowIds }, databaseId: db.id }, select: { id: true } });
    if (found.length !== rowIds.length) throw new BadRequestError('every row must belong to this database');

    // Same lock order as createRow (page locks, then the counter row), so the two never deadlock.
    await lockRowWrite(tx, db.workspaceId, db.id, [db.pageId, ...rowIds], undefined);
    const counter = await tx.$queryRaw<{ last_value: bigint }[]>`
      INSERT INTO database_counters (database_id, workspace_id, last_value)
      VALUES (${db.id}, ${db.workspaceId}, ${max}::bigint)
      ON CONFLICT (database_id)
      DO UPDATE SET last_value = GREATEST(database_counters.last_value, ${max}::bigint)
      RETURNING last_value
    `;

    const current = await tx.databaseRowValue.findMany({
      where: { propertyId: prop.id, pageId: { in: rowIds } },
      select: { pageId: true, value: true },
    });
    const currentByRow = new Map(current.map((v) => [v.pageId, v.value]));
    const changed = assignments.filter((a) => currentByRow.get(a.rowId) !== a.value);
    for (const a of changed) {
      await upsertRowValue(tx, db.workspaceId, a.rowId, prop.id, a.value);
    }

    const clash = await tx.$queryRaw<{ n: string }[]>`
      SELECT v.value #>> '{}' AS n FROM database_row_values v
      WHERE v.property_id = ${prop.id} AND jsonb_typeof(v.value) = 'number'
      GROUP BY 1 HAVING count(*) > 1 LIMIT 1
    `;
    if (clash.length > 0) throw new ConflictError(`autonumber value ${clash[0].n} would be held by more than one row`);

    if (changed.length > 0) {
      const changedIds = changed.map((a) => a.rowId);
      const properties = (
        await tx.databaseProperty.findMany({ where: { databaseId: db.id }, orderBy: [{ position: 'asc' }, { id: 'asc' }] })
      ).map(toPropertyRecord);
      await recomputeFormulasForRows(tx, db, properties, changedIds);
      await recomputeDependentRollupFormulas(tx, db.workspaceId, db.id, changedIds);
      // One entry per changed row, shaped like a normal row update, so each row's own history shows its number.
      for (const rowId of changedIds) {
        await audit(
          {
            workspaceId: db.workspaceId,
            actorUserId: userId,
            action: AUDIT_ACTIONS.ROW_UPDATE,
            targetType: 'row',
            targetId: rowId,
            meta: { databaseId: db.id, propertyIds: [prop.id] },
          },
          tx,
          { strict: true },
        );
      }
    }
    return { updated: changed.length, lastValue: Number(counter[0].last_value) };
  });
}

/** The last autonumber this database handed out (0 if none yet), read under the caller's access. Importer dry runs. */
export async function readAutonumberCounter(userId: string, databaseId: string): Promise<number> {
  return withIdentity(userId, async (tx) => {
    const db = await tx.database.findFirst({ where: { id: databaseId }, select: { id: true } });
    if (!db) throw new NotFoundError();
    const counter = await tx.databaseCounter.findUnique({ where: { databaseId: db.id }, select: { lastValue: true } });
    return counter ? Number(counter.lastValue) : 0;
  });
}

export async function getRow(userId: string, pageId: string): Promise<HydratedRow> {
  return withIdentity(userId, async (tx) => {
    const page = await tx.page.findFirst({ where: { id: pageId, deletedAt: null } });
    if (!page || !page.databaseId) throw new NotFoundError();

    const props = await tx.databaseProperty.findMany({
      where: { databaseId: page.databaseId },
      orderBy: [{ position: 'asc' }, { id: 'asc' }],
    });
    const hydrated = await hydrateRows(tx, props.map(toPropertyRecord), [page]);
    return hydrated[0];
  });
}

async function updateRowInTx(
  tx: Prisma.TransactionClient,
  userId: string,
  pageId: string,
  input: {
    title?: string;
    icon?: string | null;
    values?: Record<string, unknown>;
    expectedUpdatedAt?: Date;
    expectedVersion?: number;
    expectedTitles?: string[];
  } & RowWriteOnlyInput,
  meta?: RequestMeta,
  watch?: WriteWatch,
): Promise<HydratedRow> {
  await requirePageWriteAccess(tx, userId, pageId);
  const before = await tx.page.findFirst({ where: { id: pageId }, select: { workspaceId: true, databaseId: true } });
  if (before?.databaseId) await lockRowWrite(tx, before.workspaceId, before.databaseId, [pageId], input.values);
  await watch?.before?.(tx);
  // Read after the lock: a concurrent delete or save has committed by now.
  const page = await tx.page.findFirst({ where: { id: pageId, deletedAt: null } });
  if (!page || !page.databaseId) throw new NotFoundError();
  // Opt-in version check. lockRowWrite above already holds this page FOR NO KEY UPDATE (taken with every other page this
  // save touches, in the global order of page-locks.ts), so the values read here cannot move before commit: a second
  // writer holding the same version waits on that lock, then reads the first writer's new version and is refused,
  // before it has written anything.
  if (input.expectedVersion !== undefined && page.rowVersion !== input.expectedVersion) {
    throw new RowConflictError(page.updatedAt, page.rowVersion, 'expectedVersion');
  }
  if (input.expectedUpdatedAt && page.updatedAt.getTime() !== input.expectedUpdatedAt.getTime()) {
    throw new RowConflictError(page.updatedAt, page.rowVersion, 'expectedUpdatedAt');
  }
  if (input.expectedTitles) checkStoredTitle(page.title, input.expectedTitles, input.title);

  const dbProps = await tx.databaseProperty.findMany({
    where: { databaseId: page.databaseId },
    orderBy: [{ position: 'asc' }, { id: 'asc' }],
  });
  const properties = dbProps.map(toPropertyRecord);
  const propertiesById = new Map(properties.map((p) => [p.id, p]));

  let changedPropertyIds: string[] = [];
  let changedRelationPropertyIds: string[] = [];
  let nextTitle = input.title;

  if (input.values && Object.keys(input.values).length > 0) {
    const applied = await applyCellValues(tx, page.workspaceId, propertiesById, page.id, input.values, input.skipInvalidPropIds);
    changedPropertyIds = applied.changedPropertyIds;
    changedRelationPropertyIds = applied.changedRelationPropertyIds;
    if (applied.titleFromValues !== undefined) {
      nextTitle = applied.titleFromValues;
    }
  }

  // Values a write-only caller sent write the row whether they were kept or dropped: the title is set (to itself) so the
  // row's version moves and the formulas are recomputed, as for a value that was written.
  const touchRow = input.sentValues !== undefined && Object.keys(input.sentValues).length > 0;
  const updatedPage = await tx.page.update({
    where: { id: page.id },
    data: {
      ...(nextTitle !== undefined ? { title: nextTitle } : touchRow ? { title: page.title } : {}),
      ...(input.icon !== undefined ? { icon: input.icon } : {}),
      updatedBy: userId,
      updatedAt: new Date(),
    },
  });

  const didChangeData = (input.values && Object.keys(input.values).length > 0) || nextTitle !== undefined || touchRow;
  // A changed dependency (title or cell write) may change stored formula values.
  if (didChangeData && properties.some((p) => p.type === 'formula')) {
    await recomputeFormulasForRows(tx, updatedPage, properties, [updatedPage.id]);
  }
  if (didChangeData && page.databaseId) {
    await recomputeDependentRollupFormulas(tx, page.workspaceId, page.databaseId, [page.id]);
  }

  await audit(
    {
      workspaceId: page.workspaceId,
      actorUserId: userId,
      action: AUDIT_ACTIONS.ROW_UPDATE,
      targetType: 'row',
      targetId: page.id,
      ip: meta?.ip,
      requestId: meta?.requestId,
      tokenId: meta?.tokenId,
      meta: { databaseId: page.databaseId, propertyIds: changedPropertyIds },
    },
    tx,
    { strict: true },
  );

  if (changedRelationPropertyIds.length > 0) {
    await audit(
      {
        workspaceId: page.workspaceId,
        actorUserId: userId,
        action: AUDIT_ACTIONS.RELATION_CHANGE,
        targetType: 'row',
        targetId: page.id,
        ip: meta?.ip,
        requestId: meta?.requestId,
        tokenId: meta?.tokenId,
        meta: { databaseId: page.databaseId, propertyIds: changedRelationPropertyIds },
      },
      tx,
      { strict: true },
    );
  }

  await stampTouchedPagesNow(tx);
  const stamped = await tx.page.findUniqueOrThrow({ where: { id: updatedPage.id } });
  return (await hydrateRows(tx, properties, [stamped]))[0];
}

export async function updateRow(
  userId: string,
  pageId: string,
  input: {
    title?: string;
    icon?: string | null;
    values?: Record<string, unknown>;
    expectedUpdatedAt?: Date;
    expectedVersion?: number;
    expectedTitles?: string[];
  } & RowWriteOnlyInput,
  meta?: RequestMeta,
  /** Notion import only (write-watch.ts). */
  watch?: WriteWatch,
): Promise<HydratedRow> {
  return withIdentity(userId, watched(watch, (tx) => updateRowInTx(tx, userId, pageId, input, meta, watch)));
}

// Choice: run all row updates inside a single withIdentity transaction via updateRowInTx
// so validation, permissions, relation sync, and rollups match updateRow atomically.
export async function bulkUpdateRows(
  userId: string,
  databaseId: string,
  input: { pageIds: string[]; values: Record<string, unknown> },
  meta?: RequestMeta,
): Promise<{ updated: number; failed: Array<{ pageId: string; error: string }> }> {
  return withIdentity(userId, async (tx) => {
    const db = await tx.database.findFirst({
      where: { id: databaseId },
      include: { properties: { orderBy: [{ position: 'asc' }, { id: 'asc' }] } },
    });
    if (!db) throw new NotFoundError();
    await requireRowWriteAccess(tx, userId, db.pageId);

    const properties = db.properties.map(toPropertyRecord);
    const propertiesById = new Map(properties.map((p) => [p.id, p]));

    for (const propId of Object.keys(input.values)) {
      const prop = propertiesById.get(propId);
      if (!prop) {
        throw new BadRequestError(`unknown property "${propId}"`);
      }
      if (prop.type === 'title') {
        throw new BadRequestError('title cannot be bulk-updated');
      }
      if (isComputedPropertyType(prop.type)) {
        throw new BadRequestError(`property of type "${prop.type}" is read-only`);
      }
    }

    const rows = await tx.page.findMany({
      where: { id: { in: input.pageIds }, databaseId: db.id, deletedAt: null },
      select: { id: true },
    });
    if (rows.length !== input.pageIds.length) {
      throw new BadRequestError('all pageIds must belong to this database');
    }
    // Every row of the batch and every row their relation cells touch, in one ordered lock, before the first write.
    await lockRowWrite(tx, db.workspaceId, db.id, input.pageIds, input.values);

    for (const pageId of input.pageIds) {
      await updateRowInTx(tx, userId, pageId, { values: input.values }, meta);
    }

    return { updated: input.pageIds.length, failed: [] };
  });
}

async function copyRowBlocks(
  tx: Prisma.TransactionClient,
  sourcePageId: string,
  targetPageId: string,
  workspaceId: string,
  userId: string,
  copiedImagePaths: string[],
): Promise<void> {
  const sourceBlocks = await tx.block.findMany({
    where: { pageId: sourcePageId, workspaceId, deletedAt: null },
    orderBy: [{ position: 'asc' }],
  });
  if (sourceBlocks.length === 0) return;

  const blockIdMap = new Map<string, string>();
  for (const b of sourceBlocks) {
    blockIdMap.set(b.id, randomUUID());
  }

  // Each image of this workspace the row shows gets its own row and file, owned by the copy (audit run-7); a foreign
  // or missing imageId is dropped from the copy, so a duplicate never carries a cross-workspace reference.
  const wantedImages: ImageCopyRequest[] = [];
  const parsedDocs = new Map<string, unknown>();
  for (const b of sourceBlocks) {
    if (b.type !== 'doc' || typeof b.content !== 'string' || b.content.length === 0) continue;
    try {
      const doc = JSON.parse(b.content) as unknown;
      parsedDocs.set(b.id, doc);
      for (const imageId of docImageIds(doc)) wantedImages.push({ imageId, pageId: targetPageId });
    } catch {
      // not JSON: copied verbatim
    }
  }
  const copiedImages = await copyImagesToPages(tx, workspaceId, userId, wantedImages, copiedImagePaths);

  const copiedContent = (b: (typeof sourceBlocks)[number]): string | null => {
    const doc = parsedDocs.get(b.id);
    if (doc === undefined) return b.content;
    const filtered = JSON.stringify(swapDocImages(doc, copiedImages, targetPageId));
    try {
      return sanitizeDocContent(b.type, filtered) ?? filtered;
    } catch {
      return null; // fail closed: never copy content the sanitiser could not clean
    }
  };

  const blocksToCreate: Prisma.BlockCreateManyInput[] = sourceBlocks.map((b) => ({
    id: blockIdMap.get(b.id)!,
    pageId: targetPageId,
    workspaceId,
    parentId: b.parentId ? (blockIdMap.get(b.parentId) ?? null) : null,
    position: b.position,
    type: b.type,
    content: copiedContent(b),
    props: (b.props ?? {}) as Prisma.InputJsonValue,
    version: 1,
    createdBy: userId,
    updatedBy: userId,
  }));

  for (let i = 0; i < blocksToCreate.length; i += 500) {
    await tx.block.createMany({ data: blocksToCreate.slice(i, i + 500) });
  }
}

export async function duplicateRow(
  userId: string,
  pageId: string,
  meta?: RequestMeta,
): Promise<HydratedRow> {
  const copiedImagePaths: string[] = [];
  return withIdentity(userId, async (tx) => {
    const seen = await tx.page.findFirst({ where: { id: pageId, deletedAt: null } });
    if (!seen || !seen.databaseId) throw new NotFoundError();

    const db = await tx.database.findFirst({
      where: { id: seen.databaseId },
      include: { properties: { orderBy: [{ position: 'asc' }, { id: 'asc' }] } },
    });
    if (!db) throw new NotFoundError();
    await requireRowWriteAccess(tx, userId, db.pageId);

    // The copy links to the same rows as the source, so it writes their back relations: lock the source itself, those
    // rows and the hosting page (and every row, when the copy's slot needs renumbering) before the first write, then
    // read the source again (a concurrent save or delete has committed by now). Holding the source keeps its title,
    // cells and body at one version while they are copied (review, 2026-12-17); until then only the hosting
    // page lock, which every row writer also takes, kept them together.
    const relationPropIds = db.properties.filter((p) => p.type === 'relation').map((p) => p.id);
    const linked = relationPropIds.length
      ? await tx.databaseRowValue.findMany({ where: { pageId, propertyId: { in: relationPropIds } }, select: { value: true } })
      : [];
    const position = await placeRow(tx, { workspaceId: db.workspaceId, databaseId: db.id }, { side: 'after', id: pageId }, null, [
      pageId,
      db.pageId,
      ...linked.flatMap((v) => (Array.isArray(v.value) ? v.value.filter((x): x is string => typeof x === 'string') : [])),
    ]);
    await requireRowWriteAccess(tx, userId, db.pageId); // the caller's role may be gone since they began to wait
    const source = await tx.page.findFirst({ where: { id: pageId, deletedAt: null } });
    if (!source) throw new NotFoundError();

    const hostScope = await resolveInheritedPageScope(tx, db.workspaceId, db.pageId, { requireWrite: false });
    const properties = db.properties.map(toPropertyRecord);
    const propertiesById = new Map(properties.map((p) => [p.id, p]));

    const copySuffix = ' (copy)';
    const newTitle = `${source.title.slice(0, MAX_TITLE_LENGTH - copySuffix.length)}${copySuffix}`;

    const parsedCover = parseCover(source.cover);
    const coverImageId = parsedCover?.kind === 'image' ? parsedCover.imageId : null;
    const rowPage = await tx.page.create({
      data: {
        ...buildInheritedPageData({
          workspaceId: db.workspaceId,
          parentId: null,
          databaseId: db.id,
          title: newTitle,
          icon: source.icon,
          position,
          userId,
          scope: hostScope,
        }),
        // An image cover is copied below to an image the copy owns; a gradient cover is a plain value.
        cover: coverImageId ? null : source.cover,
        coverPosition: source.coverPosition,
      },
    });
    markPagesCreated(tx, [rowPage.id]);

    const sourceValues = await tx.databaseRowValue.findMany({ where: { pageId: source.id } });
    const changedPropertyIds: string[] = [];
    const changedRelationPropertyIds: string[] = [];

    for (const sv of sourceValues) {
      const prop = propertiesById.get(sv.propertyId);
      if (!prop || prop.type === 'title' || isComputedPropertyType(prop.type)) continue;
      if (prop.type === 'relation') {
        // A copy links only to rows its maker can read, as any new link does, and never to one side of a two-way relation.
        const readable = await readableRowIds(tx, linkIds(sv.value));
        const { ids: outOfReach } = await linksOutOfReach(tx, prop, rowPage.id, [...readable]);
        const targets = linkIds(sv.value).filter((id) => readable.has(id) && !outOfReach.has(id));
        await upsertRowValue(tx, db.workspaceId, rowPage.id, prop.id, targets);
        if (targets.length > 0) {
          await syncBackRelation(tx, db.workspaceId, rowPage.id, prop, [], targets);
          changedRelationPropertyIds.push(prop.id);
        }
        changedPropertyIds.push(prop.id);
        continue;
      }
      await upsertRowValue(tx, db.workspaceId, rowPage.id, prop.id, sv.value);
      changedPropertyIds.push(prop.id);
    }

    const autoProps = properties.filter((p) => p.type === 'autonumber');
    for (const p of autoProps) {
      const n = await allocateAutonumber(tx, db.id, db.workspaceId);
      await upsertRowValue(tx, db.workspaceId, rowPage.id, p.id, n);
    }

    if (properties.some((p) => p.type === 'formula')) {
      await recomputeFormulasForRows(tx, db, properties, [rowPage.id]);
    }

    await copyRowBlocks(tx, source.id, rowPage.id, db.workspaceId, userId, copiedImagePaths);
    let hydratedPage = rowPage;
    if (coverImageId) {
      const coverCopies = await copyImagesToPages(
        tx,
        db.workspaceId,
        userId,
        [{ imageId: coverImageId, pageId: rowPage.id }],
        copiedImagePaths,
      );
      const coverCopy = coverCopies.get(imageCopyKey(rowPage.id, coverImageId));
      if (coverCopy) hydratedPage = await tx.page.update({ where: { id: rowPage.id }, data: { cover: coverForImage(coverCopy) } });
    }

    await audit(
      {
        workspaceId: db.workspaceId,
        actorUserId: userId,
        action: AUDIT_ACTIONS.ROW_CREATE,
        targetType: 'row',
        targetId: rowPage.id,
        ip: meta?.ip,
        requestId: meta?.requestId,
        tokenId: meta?.tokenId,
        meta: { databaseId: db.id, propertyIds: changedPropertyIds, duplicatedFrom: source.id },
      },
      tx,
      { strict: true },
    );

    if (changedRelationPropertyIds.length > 0) {
      await audit(
        {
          workspaceId: db.workspaceId,
          actorUserId: userId,
          action: AUDIT_ACTIONS.RELATION_CHANGE,
          targetType: 'row',
          targetId: rowPage.id,
          ip: meta?.ip,
          requestId: meta?.requestId,
          tokenId: meta?.tokenId,
          meta: { databaseId: db.id, propertyIds: changedRelationPropertyIds },
        },
        tx,
        { strict: true },
      );
    }

    return (await hydrateRows(tx, properties, [hydratedPage]))[0];
  }, BULK_WRITE).catch(async (e: unknown) => {
    await removeCopiedFiles(copiedImagePaths); // the copies' rows rolled back with the transaction
    throw e;
  });
}

// Rows are only ever trashed here (audit run-7): removing one for good goes through the trash's permanent delete,
// which requires members.manage.
async function deleteRowInternal(userId: string, pageId: string, meta?: RequestMeta) {
  return withIdentity(userId, async (tx) => {
    await requirePageWriteAccess(tx, userId, pageId);
    const seen = await tx.page.findFirst({ where: { id: pageId, deletedAt: null } });
    if (!seen || !seen.databaseId) throw new NotFoundError();
    // Lock the row, every row it links to and every row that links to it (their cells are rewritten below), then
    // look again: nobody can add a link to a locked row, so the second look is complete.
    await ensurePagesLocked(tx, seen.workspaceId, await rowsLinkedWith(tx, seen.workspaceId, seen.databaseId, pageId));
    await ensurePagesLocked(tx, seen.workspaceId, await rowsLinkedWith(tx, seen.workspaceId, seen.databaseId, pageId));
    const page = await tx.page.findFirst({ where: { id: pageId, deletedAt: null } });
    if (!page || !page.databaseId) throw new NotFoundError();

    const affectedRowIds = new Set<string>();

    // Clean up two-way back-relation links pointing to this row before deleting/trashing it.
    const relProps = await tx.databaseProperty.findMany({
      where: { databaseId: page.databaseId, type: 'relation' },
    });
    for (const rp of relProps) {
      const prop = toPropertyRecord(rp);
      const oldTargets = await readRelationArray(tx, page.id, prop.id);
      // A link the caller cannot read, or can only change on one side, stays on both; the delete goes through either
      // way, so it does not tell that there is one.
      const removable = await readableRowIds(tx, oldTargets);
      for (const id of (await linksOutOfReach(tx, prop, page.id, [...removable])).ids) removable.delete(id);
      if (removable.size > 0) {
        const kept = oldTargets.filter((id) => !removable.has(id));
        for (const tid of removable) affectedRowIds.add(tid);
        await syncBackRelation(tx, page.workspaceId, page.id, prop, oldTargets, kept);
        await upsertRowValue(tx, page.workspaceId, page.id, prop.id, kept);
      }
    }

    // Remove this row id from every relation value in the same workspace whose property targets this database
    // (including one-way relations and self-relations).
    const allRelProps = await tx.databaseProperty.findMany({
      where: { workspaceId: page.workspaceId, type: 'relation' },
      select: { id: true, config: true },
    });
    const targetingPropIds = allRelProps
      .filter((rp) => (rp.config as Partial<RelationConfig> | null)?.targetDatabaseId === page.databaseId)
      .map((rp) => rp.id);
    if (targetingPropIds.length > 0) {
      const cleanedRows = await tx.$queryRawUnsafe<Array<{ page_id: string }>>(
        `UPDATE database_row_values
         SET value = COALESCE(
               (SELECT jsonb_agg(elem)
                FROM jsonb_array_elements_text(value) AS elem
                WHERE elem <> $3),
               '[]'::jsonb
             ),
             updated_at = now()
         WHERE workspace_id = $1
           AND property_id = ANY($2::text[])
           AND jsonb_typeof(value) = 'array'
           AND EXISTS (
             SELECT 1 FROM jsonb_array_elements_text(value) AS el
             WHERE el = $3
           )
         RETURNING page_id`,
        page.workspaceId,
        targetingPropIds,
        page.id,
      );
      for (const r of cleanedRows) affectedRowIds.add(r.page_id);
    }

    await tx.page.update({
      where: { id: page.id },
      data: { deletedAt: new Date(), deletedBy: userId },
    });
    await recomputeDependentRollupFormulas(
      tx,
      page.workspaceId,
      page.databaseId,
      [page.id],
      affectedRowIds,
    );

    await audit(
      {
        workspaceId: page.workspaceId,
        actorUserId: userId,
        action: AUDIT_ACTIONS.ROW_DELETE,
        targetType: 'row',
        targetId: page.id,
        ip: meta?.ip,
        requestId: meta?.requestId,
        tokenId: meta?.tokenId,
        meta: { databaseId: page.databaseId, softDelete: true },
      },
      tx,
      { strict: true },
    );

    return { ok: true };
  });
}

/** The row, the rows its relation cells point at and the rows whose relation cells point at it. */
async function rowsLinkedWith(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  databaseId: string,
  pageId: string,
): Promise<string[]> {
  const rows = await tx.$queryRawUnsafe<Array<{ id: string }>>(
    `SELECT el AS id
       FROM database_row_values v
       JOIN database_properties dp ON dp.id = v.property_id AND dp.type = 'relation'
       CROSS JOIN LATERAL jsonb_array_elements_text(v.value) AS el
      WHERE v.page_id = $3 AND v.workspace_id = $1 AND jsonb_typeof(v.value) = 'array'
     UNION
     SELECT v.page_id AS id
       FROM database_row_values v
       JOIN database_properties dp ON dp.id = v.property_id AND dp.type = 'relation'
      WHERE v.workspace_id = $1
        AND dp.workspace_id = $1
        AND dp.config ->> 'targetDatabaseId' = $2
        AND jsonb_typeof(v.value) = 'array'
        AND v.value ? $3`,
    workspaceId,
    databaseId,
    pageId,
  );
  return [pageId, ...rows.map((r) => r.id)];
}

export async function softDeleteRow(userId: string, pageId: string, meta?: RequestMeta) {
  return deleteRowInternal(userId, pageId, meta);
}

export async function reorderRows(
  userId: string,
  databaseId: string,
  input:
    | { pageId: string; beforeId?: string | null; afterId?: string | null }
    | { orderedIds: string[] },
) {
  return withIdentity(userId, async (tx) => {
    const db = await tx.database.findFirst({ where: { id: databaseId } });
    if (!db) throw new NotFoundError();
    await requireRowWriteAccess(tx, userId, db.pageId);

    const list = { workspaceId: db.workspaceId, databaseId };
    const inDatabase = (ids: string[]) => tx.page.count({ where: { id: { in: ids }, databaseId } });

    if ('orderedIds' in input) {
      if ((await inDatabase(input.orderedIds)) !== input.orderedIds.length) {
        throw new BadRequestError('orderedIds contains unknown row id');
      }
      if (!(await arrangeRows(tx, list, input.orderedIds, db.pageId))) throw new ForbiddenError();
      return { ok: true };
    }

    const { pageId, beforeId, afterId } = input;
    if (!(await inDatabase([pageId]))) throw new NotFoundError();
    if (beforeId && (beforeId === pageId || !(await inDatabase([beforeId])))) throw new BadRequestError('invalid beforeId');
    if (afterId && (afterId === pageId || !(await inDatabase([afterId])))) throw new BadRequestError('invalid afterId');
    const position = await placeRow(tx, list, spotOf(input), pageId, [pageId, db.pageId]);
    const { count } = await tx.page.updateMany({ where: { id: pageId }, data: { position } });
    if (count === 0) throw new ForbiddenError(); // the row can be read but not written
    return { ok: true, position };
  }, BULK_WRITE);
}

// ============================================================================
// Parameterised SQL Filter, Sort & Cursor Pagination for GET /databases/:id/rows
// ============================================================================

class SqlBuilder {
  readonly params: unknown[] = [];
  /** What the reader sees in the live formulas this query reads. */
  liveColumns: LiveColumns = NO_LIVE_COLUMNS;

  param(value: unknown): string {
    this.params.push(value);
    return `$${this.params.length}`;
  }

  /** As text: the database library drops the last digit of a long decimal, and "equals" then misses the value. */
  number(value: unknown): string {
    return `${this.param(String(value))}::text::double precision`;
  }
}

function compileFilterLeaf(
  leaf: FilterLeaf,
  propertiesById: Map<string, DbPropertyRecord>,
  sql: SqlBuilder,
): string {
  return readLiveColumn(compileStoredFilterLeaf(leaf, propertiesById, sql), leaf.propertyId, sql.liveColumns);
}

function compileStoredFilterLeaf(
  leaf: FilterLeaf,
  propertiesById: Map<string, DbPropertyRecord>,
  sql: SqlBuilder,
): string {
  const prop = propertiesById.get(leaf.propertyId);
  if (!prop) throw new BadRequestError(`unknown filter property "${leaf.propertyId}"`);

  const allowed = ALLOWED_OPS_BY_TYPE[prop.type];
  if (!allowed.includes(leaf.op)) {
    throw new BadRequestError(`operator "${leaf.op}" is not supported for property type "${prop.type}"`);
  }

  const op = leaf.op;
  const val = leaf.value;

  // Built-in columns on pages table.
  if (prop.type === 'title') {
    if (op === 'is_empty') return `(p.title = '')`;
    if (op === 'is_not_empty') return `(p.title <> '')`;
    if (typeof val !== 'string') throw new BadRequestError('title filter value must be a string');
    if (op === 'eq') return `(p.title = ${sql.param(val)})`;
    if (op === 'ne') return `(p.title <> ${sql.param(val)})`;
    if (op === 'contains') return `(p.title ILIKE ${sql.param(`%${escapeLike(val)}%`)} ESCAPE '\\')`;
  }

  if (prop.type === 'created_time' || prop.type === 'last_edited_time') {
    const col = prop.type === 'created_time' ? 'p.created_at' : 'p.updated_at';
    if (op === 'is_empty') return 'FALSE';
    if (op === 'is_not_empty') return 'TRUE';
    const ms = typeof val === 'string' ? parseIsoDateToEpochMs(val) : null;
    if (ms === null) throw new BadRequestError('date filter value must be a valid ISO date or datetime');
    // The columns hold UTC without saying so, and so may the value. Postgres would read both in the time zone of the database.
    const p = `(${sql.param(new Date(ms).toISOString())}::timestamptz AT TIME ZONE 'UTC')`;
    if (op === 'eq') return `(${col} = ${p})`;
    if (op === 'ne') return `(${col} <> ${p})`;
    if (op === 'before') return `(${col} < ${p})`;
    if (op === 'after') return `(${col} > ${p})`;
    if (op === 'on_or_before') return `(${col} <= ${p})`;
    if (op === 'on_or_after') return `(${col} >= ${p})`;
  }

  if (prop.type === 'created_by' || prop.type === 'last_edited_by') {
    const col = prop.type === 'created_by' ? 'p.created_by' : 'p.updated_by';
    if (op === 'is_empty') return `(${col} IS NULL)`;
    if (op === 'is_not_empty') return `(${col} IS NOT NULL)`;
    if (op === 'eq') {
      if (typeof val !== 'string') throw new BadRequestError('user filter value must be a string');
      return `(${col} = ${sql.param(val)})`;
    }
    if (op === 'ne') {
      if (typeof val !== 'string') throw new BadRequestError('user filter value must be a string');
      return `(${col} IS DISTINCT FROM ${sql.param(val)})`;
    }
    if (op === 'in') {
      if (!Array.isArray(val)) throw new BadRequestError('in filter value must be an array');
      return `(${col} = ANY(${sql.param(val)}::text[]))`;
    }
  }

  // Stored JSONB values in database_row_values.
  const propParam = sql.param(prop.id);

  switch (prop.type) {
    case 'text':
    case 'url':
    case 'email':
    case 'phone': {
      if (op === 'is_empty') {
        return `NOT EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'string' AND v.value #>> '{}' <> '')`;
      }
      if (op === 'is_not_empty') {
        return `EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'string' AND v.value #>> '{}' <> '')`;
      }
      if (typeof val !== 'string') throw new BadRequestError(`${prop.type} filter value must be a string`);
      if (op === 'eq') {
        return `EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND v.value @> to_jsonb(${sql.param(val)}::text))`;
      }
      if (op === 'ne') {
        return `NOT EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND v.value @> to_jsonb(${sql.param(val)}::text))`;
      }
      if (op === 'contains') {
        return `EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'string' AND (v.value #>> '{}') ILIKE ${sql.param(`%${escapeLike(val)}%`)} ESCAPE '\\')`;
      }
      break;
    }

    case 'number':
    case 'autonumber': {
      if (op === 'is_empty') {
        return `NOT EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'number')`;
      }
      if (op === 'is_not_empty') {
        return `EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'number')`;
      }
      if (typeof val !== 'number' || !Number.isFinite(val)) {
        throw new BadRequestError('number filter value must be a finite number');
      }
      const vParam = sql.number(val);
      if (op === 'ne') {
        return `NOT EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'number' AND (v.value #>> '{}')::double precision = ${vParam})`;
      }
      const cmp =
        op === 'eq' ? '=' : op === 'gt' ? '>' : op === 'gte' ? '>=' : op === 'lt' ? '<' : '<=';
      return `EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'number' AND (v.value #>> '{}')::double precision ${cmp} ${vParam})`;
    }

    case 'select':
    case 'status': {
      if (op === 'is_empty') {
        return `NOT EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'string' AND v.value #>> '{}' <> '')`;
      }
      if (op === 'is_not_empty') {
        return `EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'string' AND v.value #>> '{}' <> '')`;
      }
      if (op === 'eq') {
        if (typeof val !== 'string') throw new BadRequestError(`${prop.type} filter value must be a string`);
        return `EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND v.value @> to_jsonb(${sql.param(val)}::text))`;
      }
      if (op === 'ne') {
        if (typeof val !== 'string') throw new BadRequestError(`${prop.type} filter value must be a string`);
        return `NOT EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND v.value @> to_jsonb(${sql.param(val)}::text))`;
      }
      if (op === 'in') {
        if (!Array.isArray(val)) throw new BadRequestError('in filter value must be an array');
        return `EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'string' AND (v.value #>> '{}') = ANY(${sql.param(val)}::text[]))`;
      }
      break;
    }

    case 'multi_select':
    case 'person':
    case 'files': {
      if (op === 'is_empty') {
        return `NOT EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'array' AND jsonb_array_length(v.value) > 0)`;
      }
      if (op === 'is_not_empty') {
        return `EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'array' AND jsonb_array_length(v.value) > 0)`;
      }
      if (!Array.isArray(val)) throw new BadRequestError(`${op} filter value must be an array of strings`);
      const arrParam = `${sql.param(val)}::text[]`;
      if (op === 'has_any') {
        return `EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'array' AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(v.value) AS el WHERE el = ANY(${arrParam})))`;
      }
      if (op === 'has_none') {
        return `NOT EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'array' AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(v.value) AS el WHERE el = ANY(${arrParam})))`;
      }
      break;
    }

    case 'relation': {
      if (op === 'is_empty' || op === 'is_not_empty') return relationFilterSql(op, propParam);
      if (!Array.isArray(val)) throw new BadRequestError(`${op} filter value must be an array of strings`);
      return relationFilterSql(op, propParam, `${sql.param(val)}::text[]`);
    }

    case 'checkbox': {
      if (typeof val !== 'boolean') throw new BadRequestError('checkbox filter value must be a boolean');
      const wantTrue = op === 'eq' ? val : !val;
      if (wantTrue) {
        return `EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND v.value = 'true'::jsonb)`;
      }
      return `NOT EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND v.value = 'true'::jsonb)`;
    }

    case 'date': {
      if (op === 'is_empty') {
        return `NOT EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'object' AND (v.value ->> 'start') IS NOT NULL)`;
      }
      if (op === 'is_not_empty') {
        return `EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'object' AND (v.value ->> 'start') IS NOT NULL)`;
      }
      if (typeof val !== 'string' || parseIsoDateToEpochMs(val) === null) {
        throw new BadRequestError('date filter value must be a valid ISO date or datetime');
      }
      const dParam = `${sql.param(val)}::timestamptz`;
      if (op === 'ne') {
        return `NOT EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'object' AND (v.value ->> 'start') IS NOT NULL AND (v.value ->> 'start')::timestamptz = ${dParam})`;
      }
      const cmp =
        op === 'eq'
          ? '='
          : op === 'before'
            ? '<'
            : op === 'after'
              ? '>'
              : op === 'on_or_before'
                ? '<='
                : '>=';
      return `EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'object' AND (v.value ->> 'start') IS NOT NULL AND (v.value ->> 'start')::timestamptz ${cmp} ${dParam})`;
    }

    case 'formula': {
      // Stored formula results are plain scalars; the supported ops depend on
      // the declared result type (validated at configuration time).
      const rt = (prop.config as { resultType?: string } | undefined)?.resultType ?? 'number';
      if (op === 'is_empty') {
        return `NOT EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam})`;
      }
      if (op === 'is_not_empty') {
        return `EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam})`;
      }
      if (rt === 'number') {
        if (typeof val !== 'number' || !Number.isFinite(val)) {
          throw new BadRequestError('formula (number) filter value must be a finite number');
        }
        const vParam = sql.number(val);
        if (op === 'ne') {
          return `NOT EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'number' AND (v.value #>> '{}')::double precision = ${vParam})`;
        }
        const cmp = op === 'eq' ? '=' : op === 'gt' ? '>' : op === 'gte' ? '>=' : op === 'lt' ? '<' : '<=';
        return `EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'number' AND (v.value #>> '{}')::double precision ${cmp} ${vParam})`;
      }
      if (rt === 'string') {
        if (typeof val !== 'string') throw new BadRequestError('formula (string) filter value must be a string');
        if (op === 'ne') {
          return `NOT EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'string' AND (v.value #>> '{}') = ${sql.param(val)})`;
        }
        if (op === 'eq') {
          return `EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'string' AND (v.value #>> '{}') = ${sql.param(val)})`;
        }
        if (op === 'contains') {
          return `EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'string' AND (v.value #>> '{}') ILIKE ${sql.param(`%${escapeLike(val)}%`)} ESCAPE '\\')`;
        }
      }
      if (rt === 'boolean') {
        if (typeof val !== 'boolean') throw new BadRequestError('formula (boolean) filter value must be a boolean');
        const wantTrue = op === 'eq' ? val : !val;
        if (wantTrue) {
          return `EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND v.value = 'true'::jsonb)`;
        }
        return `NOT EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND v.value = 'true'::jsonb)`;
      }
      if (rt === 'date') {
        if (typeof val !== 'string' || parseIsoDateToEpochMs(val) === null) {
          throw new BadRequestError('formula (date) filter value must be a valid ISO date or datetime');
        }
        // The result is stored in UTC. Postgres would read a day without a time in the time zone of the database.
        const dParam = `${sql.param(new Date(parseIsoDateToEpochMs(val)!).toISOString())}::timestamptz`;
        if (op === 'ne') {
          return `NOT EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'string' AND (v.value #>> '{}')::timestamptz = ${dParam})`;
        }
        const cmp =
          op === 'eq'
            ? '='
            : op === 'before'
              ? '<'
              : op === 'after'
                ? '>'
                : op === 'on_or_before'
                  ? '<='
                  : '>=';
        return `EXISTS (SELECT 1 FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${propParam} AND jsonb_typeof(v.value) = 'string' AND (v.value #>> '{}')::timestamptz ${cmp} ${dParam})`;
      }
      // list result type: only emptiness checks are supported.
    }

    default:
      break;
  }

  throw new BadRequestError(`unsupported filter operator "${op}" for property type "${prop.type}"`);
}

function compileFilterNode(
  node: FilterNode,
  propertiesById: Map<string, DbPropertyRecord>,
  sql: SqlBuilder,
): string {
  if ('and' in node) {
    return `(${node.and.map((c) => compileFilterNode(c, propertiesById, sql)).join(' AND ')})`;
  }
  if ('or' in node) {
    return `(${node.or.map((c) => compileFilterNode(c, propertiesById, sql)).join(' OR ')})`;
  }
  return compileFilterLeaf(node, propertiesById, sql);
}

type SortKind = 'text' | 'number' | 'boolean' | 'timestamptz';

interface CompiledSort {
  expr: string;
  alias: string;
  direction: 'asc' | 'desc';
  kind: SortKind;
}

function compileSortItem(
  item: SortItem,
  idx: number,
  propertiesById: Map<string, DbPropertyRecord>,
  sql: SqlBuilder,
): CompiledSort {
  const compiled = compileStoredSortItem(item, idx, propertiesById, sql);
  return { ...compiled, expr: readLiveColumn(compiled.expr, item.propertyId, sql.liveColumns) };
}

function compileStoredSortItem(
  item: SortItem,
  idx: number,
  propertiesById: Map<string, DbPropertyRecord>,
  sql: SqlBuilder,
): CompiledSort {
  const prop = propertiesById.get(item.propertyId);
  if (!prop) throw new BadRequestError(`unknown sort property "${item.propertyId}"`);
  if (
    prop.type === 'rollup' ||
    prop.type === 'multi_select' ||
    prop.type === 'person' ||
    prop.type === 'files' ||
    prop.type === 'relation'
  ) {
    throw new BadRequestError(`cannot sort on property type "${prop.type}"`);
  }

  const alias = `sk_${idx}`;
  if (prop.type === 'title') {
    return { expr: 'p.title', alias, direction: item.direction, kind: 'text' };
  }
  if (prop.type === 'created_time') {
    return { expr: 'p.created_at', alias, direction: item.direction, kind: 'timestamptz' };
  }
  if (prop.type === 'last_edited_time') {
    return { expr: 'p.updated_at', alias, direction: item.direction, kind: 'timestamptz' };
  }
  if (prop.type === 'created_by') {
    return { expr: 'p.created_by', alias, direction: item.direction, kind: 'text' };
  }
  if (prop.type === 'last_edited_by') {
    return { expr: 'p.updated_by', alias, direction: item.direction, kind: 'text' };
  }

  if (prop.type === 'formula') {
    const rt = (prop.config as { resultType?: string } | undefined)?.resultType ?? 'number';
    if (rt === 'list') {
      throw new BadRequestError('cannot sort on a formula with a list result');
    }
    if (rt === 'boolean') {
      return {
        expr: `COALESCE((SELECT (v.value = 'true'::jsonb) FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${sql.param(prop.id)}), false)`,
        alias,
        direction: item.direction,
        kind: 'boolean',
      };
    }
    if (rt === 'date') {
      return {
        expr: `(SELECT (v.value #>> '{}')::timestamptz FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${sql.param(prop.id)} AND jsonb_typeof(v.value) = 'string')`,
        alias,
        direction: item.direction,
        kind: 'timestamptz',
      };
    }
    if (rt === 'number') {
      return {
        expr: `(SELECT (v.value #>> '{}')::double precision FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${sql.param(prop.id)} AND jsonb_typeof(v.value) = 'number')`,
        alias,
        direction: item.direction,
        kind: 'number',
      };
    }
    // string falls through to the text branch below.
  }

  const pParam = sql.param(prop.id);
  if (prop.type === 'number' || prop.type === 'autonumber') {
    return {
      expr: `(SELECT (v.value #>> '{}')::double precision FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${pParam} AND jsonb_typeof(v.value) = 'number')`,
      alias,
      direction: item.direction,
      kind: 'number',
    };
  }
  if (prop.type === 'checkbox') {
    return {
      expr: `COALESCE((SELECT (v.value = 'true'::jsonb) FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${pParam}), false)`,
      alias,
      direction: item.direction,
      kind: 'boolean',
    };
  }
  if (prop.type === 'date') {
    return {
      expr: `(SELECT (v.value ->> 'start')::timestamptz FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${pParam} AND jsonb_typeof(v.value) = 'object' AND (v.value ->> 'start') IS NOT NULL)`,
      alias,
      direction: item.direction,
      kind: 'timestamptz',
    };
  }
  // text, url, email, select, status
  return {
    expr: `(SELECT v.value #>> '{}' FROM database_row_values v WHERE v.page_id = p.id AND v.property_id = ${pParam} AND jsonb_typeof(v.value) = 'string')`,
    alias,
    direction: item.direction,
    kind: 'text',
  };
}

interface CursorPayload {
  pos: string;
  /** `pos` is only the beginning of a very long older position (ListCursor in ordering.ts). */
  cut?: boolean;
  id: string;
  s: Array<string | number | boolean | null>;
}

function encodeCursor(last: { position: string; id: string }, s: CursorPayload['s']): string {
  const { position: pos, cut, id } = listCursor(last);
  return Buffer.from(JSON.stringify({ pos, cut, id, s } satisfies CursorPayload), 'utf8').toString('base64url');
}

function decodeCursor(raw: string, expectedSortLen: number): CursorPayload {
  let parsed: unknown;
  try {
    parsed = parseStorableJson(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw new BadRequestError('invalid cursor');
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    typeof (parsed as CursorPayload).pos !== 'string' ||
    !isValidUuid((parsed as CursorPayload).id) ||
    !Array.isArray((parsed as CursorPayload).s) ||
    (parsed as CursorPayload).s.length !== expectedSortLen
  ) {
    throw new BadRequestError('invalid cursor');
  }
  return parsed as CursorPayload;
}

function sqlCastForSortKind(kind: Exclude<SortKind, 'number'>): string {
  switch (kind) {
    case 'boolean':
      return '::boolean';
    case 'timestamptz':
      return '::timestamptz';
    default:
      return '::text';
  }
}

function compileCursorCondition(
  cursor: CursorPayload,
  sorts: readonly CompiledSort[],
  sql: SqlBuilder,
  dbIdParam: string,
): string {
  const posParam = `${sql.param(cursor.pos)}::text`;
  const idParam = sql.param(cursor.id);
  // The rows may have been renumbered since the page before this one was read, so the last row's position now counts
  // too: continuing from the lower of the two may repeat a row, but never leaves one out.
  const lastNow = `(SELECT a.position FROM pages a WHERE a.id = ${idParam} AND a.database_id = ${dbIdParam})`;
  const from = `(SELECT ${cursor.cut ? 'COALESCE' : 'LEAST'}(${lastNow}, ${posParam}))`;
  const tieBreaker = `((r.position, r.id) > (${from}, ${idParam}))`;

  if (sorts.length === 0) return tieBreaker;

  // Lexicographic keyset comparison across sort columns (NULLS LAST) + (position ASC, id ASC).
  const branches: string[] = [];
  const eqPrefix: string[] = [];

  for (let i = 0; i < sorts.length; i++) {
    const s = sorts[i];
    const cVal = cursor.s[i];
    const col = `r.${s.alias}`;

    if (cVal !== null && cVal !== undefined) {
      const cParam = s.kind === 'number' ? sql.number(cVal) : `${sql.param(cVal)}${sqlCastForSortKind(s.kind)}`;
      const cmp = s.direction === 'asc' ? '>' : '<';
      const afterExpr = `(${col} IS NULL OR ${col} ${cmp} ${cParam})`;
      branches.push(eqPrefix.length > 0 ? `(${eqPrefix.join(' AND ')} AND ${afterExpr})` : afterExpr);
      eqPrefix.push(`(${col} = ${cParam})`);
    } else {
      // With NULLS LAST, nothing sorts strictly after NULL; only rows where col IS NULL can follow.
      eqPrefix.push(`(${col} IS NULL)`);
    }
  }

  branches.push(`(${eqPrefix.join(' AND ')} AND ${tieBreaker})`);
  return `(${branches.join(' OR ')})`;
}

interface RawListRow {
  id: string;
  workspace_id: string;
  database_id: string;
  title: string;
  icon: string | null;
  position: string;
  created_by: string | null;
  created_at: Date;
  updated_by: string | null;
  updated_at: Date;
  row_version: number;
  sk_0?: unknown;
  sk_1?: unknown;
  sk_2?: unknown;
}

interface RowSelection {
  sort?: SortItem[];
  filter?: FilterNode;
  titleSearch?: string;
  rowIds?: readonly string[] | null;
}

/** The query for the rows of a database that match, and the order they are shown in. */
async function rankRows(
  tx: Prisma.TransactionClient,
  db: { id: string; workspaceId: string },
  properties: readonly DbPropertyRecord[],
  opts: RowSelection,
  heavy: boolean,
) {
  const propertiesById = new Map(properties.map((p) => [p.id, p]));
  const sortItems = opts.sort ?? [];
  const sql = new SqlBuilder();
  sql.liveColumns = await loadLiveColumns(tx, db.id, properties, { filter: opts.filter, sorts: sortItems }, (v) => sql.param(v), heavy);
  const dbIdParam = sql.param(db.id);
  const wsIdParam = sql.param(db.workspaceId);

  const whereClauses: string[] = [
    `p.database_id = ${dbIdParam}`,
    `p.workspace_id = ${wsIdParam}`,
    `p.is_archived = false`,
    `p.deleted_at IS NULL`,
  ];

  if (opts.rowIds) whereClauses.push(`p.id = ANY(${sql.param(opts.rowIds)}::text[])`);
  if (opts.titleSearch) whereClauses.push(shownTitleContainsSql(opts.titleSearch, (v) => sql.param(v)));
  if (opts.filter) {
    whereClauses.push(compileFilterNode(opts.filter, propertiesById, sql));
  }

  const compiledSorts = sortItems.map((s, i) => compileSortItem(s, i, propertiesById, sql));
  const sortSelectCols = compiledSorts.map((s) => `, ${s.expr} AS ${s.alias}`).join('');

  const orderBy = [
    ...compiledSorts.map((s) => `r.${s.alias} ${s.direction.toUpperCase()} NULLS LAST`),
    'r.position ASC',
    'r.id ASC',
  ].join(', ');

  // Uses pages_database_id_position_idx for base scan and the primary key of database_row_values for filters and sorts (readLiveColumn).
  const ranked = `
        SELECT
          p.id,
          p.workspace_id,
          p.database_id,
          p.title,
          p.icon,
          p.position,
          p.created_by,
          p.created_at,
          p.updated_by,
          p.updated_at,
          p.row_version${sortSelectCols}
        FROM ${sql.liveColumns.from}
        WHERE ${whereClauses.join(' AND ')}`;
  return { sql, dbIdParam, compiledSorts, ranked, orderBy };
}

/** Every row that matches, not only the first ones, in the order listRows returns them in. */
export async function orderedRowIds(
  tx: Prisma.TransactionClient,
  db: { id: string; workspaceId: string },
  properties: readonly DbPropertyRecord[],
  opts: RowSelection,
  heavy: boolean,
): Promise<string[]> {
  const { sql, ranked, orderBy } = await rankRows(tx, db, properties, opts, heavy);
  const rows = await tx.$queryRawUnsafe<Array<{ id: string }>>(`WITH ranked AS (${ranked}) SELECT r.id FROM ranked r ORDER BY ${orderBy}`, ...sql.params);
  return rows.map((r) => r.id);
}

export async function listRows(
  userId: string,
  databaseId: string,
  opts: {
    limit?: number;
    cursor?: string;
    sort?: SortItem[];
    filter?: FilterNode;
    /** When the request has to be done, if it has asked for rows before (see requestDeadline). */
    deadline?: number;
    /** Only rows that contain this text (row-search.ts). */
    search?: string;
    /** Only rows whose title contains this text (the picker of a relation). */
    titleSearch?: string;
    /** Only these rows: the answer of a search the caller ran already, or rows the browser asks for by id. */
    rowIds?: readonly string[] | null;
  } = {},
): Promise<{ items: HydratedRow[]; nextCursor: string | null; linkTitles: Record<string, string> }> {
  const limit = Math.min(Math.max(opts.limit ?? DEFAULT_ROWS_LIMIT, 1), MAX_ROWS_LIMIT);

  return withRowQuery(userId, async (tx, heavy) => {
    const db = await tx.database.findFirst({
      where: { id: databaseId },
      include: { properties: { orderBy: [{ position: 'asc' }, { id: 'asc' }] } },
    });
    if (!db) throw new NotFoundError();

    const properties = db.properties.map(toPropertyRecord);
    const found = opts.search === undefined ? null : await findRowsContaining(tx, db, properties, opts.search, heavy);
    const rowIds = inBothLists(opts.rowIds ?? null, found);
    const { sql, dbIdParam, compiledSorts, ranked, orderBy } = await rankRows(tx, db, properties, { ...opts, rowIds }, heavy);

    let outerWhere = '';
    if (opts.cursor) {
      const decoded = decodeCursor(opts.cursor, compiledSorts.length);
      outerWhere = `WHERE ${compileCursorCondition(decoded, compiledSorts, sql, dbIdParam)}`;
    }

    const takeParam = sql.param(limit + 1);

    const query = `
      WITH ranked AS (${ranked}
      )
      SELECT *
      FROM ranked r
      ${outerWhere}
      ORDER BY ${orderBy}
      LIMIT ${takeParam}
    `;

    const rawRows = await tx.$queryRawUnsafe<RawListRow[]>(query, ...sql.params);
    const hasMore = rawRows.length > limit;
    const pageSlice = hasMore ? rawRows.slice(0, limit) : rawRows;

    const pageRecords: HydratableRowPage[] = pageSlice.map((r) => ({
      id: r.id,
      workspaceId: r.workspace_id,
      databaseId: r.database_id,
      title: r.title,
      icon: r.icon,
      position: r.position,
      createdBy: r.created_by,
      createdAt: r.created_at instanceof Date ? r.created_at : new Date(r.created_at),
      updatedBy: r.updated_by,
      updatedAt: r.updated_at instanceof Date ? r.updated_at : new Date(r.updated_at),
      rowVersion: Number(r.row_version),
    }));

    const linkTitles: Record<string, string> = {};
    const items = await hydrateRows(tx, properties, pageRecords, linkTitles);

    let nextCursor: string | null = null;
    if (hasMore && pageSlice.length > 0) {
      const last = pageSlice[pageSlice.length - 1];
      const sortVals: Array<string | number | boolean | null> = compiledSorts.map((_, i) => {
        const raw = (last as unknown as Record<string, unknown>)[`sk_${i}`];
        if (raw === null || raw === undefined) return null;
        if (raw instanceof Date) return raw.toISOString();
        if (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') return raw;
        return String(raw);
      });
      nextCursor = encodeCursor(last, sortVals);
    }

    return { items, nextCursor, linkTitles };
  }, opts.deadline);
}

// ============================================================================
// Footer values
// ============================================================================

const BUILTIN_FOOTER_PROPERTY_TYPES: ReadonlySet<PropertyType> = new Set<PropertyType>([
  'title',
  'created_time',
  'last_edited_time',
  'created_by',
  'last_edited_by',
]);

interface RawFooterRow {
  id: string;
  title: string;
  created_by: string | null;
  created_at: Date;
  updated_by: string | null;
  updated_at: Date;
  row_values: Record<string, unknown> | null;
}

export interface ComputeFootersResult {
  values: Record<string, number | string | null>;
  rowCount: number;
  truncated?: true;
}

export async function computeDatabaseFooters(
  userId: string,
  databaseId: string,
  input: { viewId?: string; unsaved?: UnsavedView; footers: Record<string, FooterKind> },
  timeZone?: string,
): Promise<ComputeFootersResult> {
  return withRowQuery(userId, async (tx, heavy) => {
    const db = await tx.database.findFirst({
      where: { id: databaseId },
      include: { properties: { orderBy: [{ position: 'asc' }, { id: 'asc' }] } },
    });
    if (!db) throw new NotFoundError();

    const properties = db.properties.map(toPropertyRecord);
    const propertiesById = new Map(properties.map((p) => [p.id, p]));

    const footerEntries = Object.entries(input.footers);
    for (const [propId] of footerEntries) {
      if (!propertiesById.has(propId)) {
        throw new BadRequestError(`unknown footer property "${propId}"`);
      }
    }

    let resolvedFilter: FilterNode | undefined;
    if (input.viewId !== undefined) {
      const view = await tx.databaseView.findFirst({
        where: { id: input.viewId, databaseId: db.id },
      });
      if (!view) throw new NotFoundError();

      const parsedConfig = storedViewConfigSchema.safeParse(view.config ?? { v: 1 });
      if (!parsedConfig.success) {
        throw new BadRequestError('stored view config is invalid');
      }
      const saved = pruneDeadViewReferences(parsedConfig.data, new Set(properties.map((p) => p.id)));
      const config = await withUnsaved(tx, userId, db, saved, input.unsaved);
      resolvedFilter = resolveViewFilter(config.filter, filterContext(userId, timeZone), propertiesById);
    }

    const sql = new SqlBuilder();
    sql.liveColumns = await loadLiveColumns(tx, db.id, properties, { filter: resolvedFilter }, (v) => sql.param(v), heavy);
    const dbIdParam = sql.param(db.id);
    const wsIdParam = sql.param(db.workspaceId);
    const whereClauses: string[] = [
      `p.database_id = ${dbIdParam}`,
      `p.workspace_id = ${wsIdParam}`,
      `p.is_archived = false`,
      `p.deleted_at IS NULL`,
    ];
    if (resolvedFilter) {
      whereClauses.push(compileFilterNode(resolvedFilter, propertiesById, sql));
    }

    const storedPropIds = footerEntries
      .map(([propId]) => propId)
      .filter((propId) => {
        const prop = propertiesById.get(propId);
        return prop && !BUILTIN_FOOTER_PROPERTY_TYPES.has(prop.type);
      });

    const valuesSelect =
      storedPropIds.length > 0
        ? `COALESCE(
            (
              SELECT jsonb_object_agg(v.property_id, v.value)
              FROM database_row_values v
              WHERE v.page_id = mp.id
                AND v.property_id = ANY(${sql.param(storedPropIds)}::text[])
            ),
            '{}'::jsonb
          ) AS row_values`
        : `'{}'::jsonb AS row_values`;

    const takeParam = sql.param(MAX_ROWS_LIMIT + 1);
    const query = `
      WITH matched_pages AS (
        SELECT p.id, p.title, p.created_by, p.created_at, p.updated_by, p.updated_at
        FROM ${sql.liveColumns.from}
        WHERE ${whereClauses.join(' AND ')}
        ORDER BY p.position ASC, p.id ASC
        LIMIT ${takeParam}
      )
      SELECT
        mp.id,
        mp.title,
        mp.created_by,
        mp.created_at,
        mp.updated_by,
        mp.updated_at,
        ${valuesSelect}
      FROM matched_pages mp
    `;

    const rawRows = await tx.$queryRawUnsafe<RawFooterRow[]>(query, ...sql.params);
    const truncated = rawRows.length > MAX_ROWS_LIMIT;
    const rows = truncated ? rawRows.slice(0, MAX_ROWS_LIMIT) : rawRows;

    // A relation footer counts the links the reader can read, like the cells above it.
    const relationFooterIds = storedPropIds.filter((propId) => propertiesById.get(propId)!.type === 'relation');
    const readable = await readableRowIds(tx, rows.flatMap((r) => relationFooterIds.flatMap((id) => linkIds(r.row_values?.[id]))));

    // And the footer of a live formula sums what the reader sees in its cells (live-columns.ts).
    const liveIds = planLiveFormulas(properties).map((f) => f.prop.id).filter((id) => storedPropIds.includes(id));
    const shown = await readerFormulaValues(
      tx,
      properties,
      rows.map((r) => ({
        id: r.id,
        workspaceId: db.workspaceId,
        databaseId: db.id,
        title: r.title,
        icon: null,
        position: '',
        createdBy: r.created_by,
        createdAt: r.created_at,
        updatedBy: r.updated_by,
        updatedAt: r.updated_at,
      })),
      liveIds,
    );

    const values: Record<string, number | string | null> = {};
    for (const [propId, kind] of footerEntries) {
      const prop = propertiesById.get(propId)!;
      const propValues = rows.map((r) => {
        if (liveIds.includes(propId)) return shown[r.id][propId] ?? null;
        switch (prop.type) {
          case 'title':
            return r.title;
          case 'created_time':
            return r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at;
          case 'last_edited_time':
            return r.updated_at instanceof Date ? r.updated_at.toISOString() : r.updated_at;
          case 'created_by':
            return r.created_by;
          case 'last_edited_by':
            return r.updated_by;
          case 'relation':
            return linkIds(r.row_values?.[propId]).filter((id) => readable.has(id));
          default:
            return r.row_values?.[propId] ?? null;
        }
      });
      values[propId] = computeFooter(kind, prop.type, propValues);
    }

    return {
      values,
      rowCount: rows.length,
      ...(truncated ? { truncated: true } : {}),
    };
  });
}
