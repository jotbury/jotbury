import { createHash, randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import {
  positionAfter,
  getTemplate,
  isMeToken,
  isOptionToken,
  validateCellValue,
  validatePropertyConfig,
  validateTemplate,
  validateViewConfig,
  type PropertyType,
  type RelationConfig,
  type TemplateDefinition,
  type TemplateFilterNode,
  type TemplateSampleValue,
  type ViewConfig,
  type ViewFilterNode,
  type ViewFilterValue,
} from '@jotbury/shared';
import { withIdentity } from '../middleware/auth.ts';
import { requireRole } from '../permissions.ts';
import { audit, AUDIT_ACTIONS } from '../audit.ts';
import { sanitizeDocContent } from '../blocks/service.ts';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  type RequestMeta,
} from '../databases/service.ts';
import { completeIdempotency, reserveIdempotency } from '../databases/idempotency.ts';
import { buildInheritedPageData, resolveInheritedPageScope } from '../databases/page-access.ts';
import { todayIn } from '../today.ts';

export { BadRequestError, ConflictError, ForbiddenError, NotFoundError };

export interface InstantiateTemplateInput {
  includeSamples?: boolean;
  parentId?: string | null;
}

export interface InstantiatedDatabaseResult {
  key: string;
  id: string;
  pageId: string;
  name: string;
  viewIds: string[];
}

export interface InstantiateTemplateResult {
  databases: InstantiatedDatabaseResult[];
}

/**
 * Deterministic RFC-4122-shaped UUID derived from an instantiation salt, namespace, and local key.
 * Keeps every cross-reference deterministic within a single instantiation while avoiding collisions
 * across separate instantiations.
 */
function deterministicUuid(salt: string, kind: string, key: string): string {
  const hash = createHash('sha256').update(`${salt}:${kind}:${key}`).digest();
  hash[6] = (hash[6] & 0x0f) | 0x40;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function isoDateWithOffsetDays(today: string, offsetDays: number): string {
  return new Date(Date.parse(today) + offsetDays * 86_400_000).toISOString().slice(0, 10);
}

function mapTemplateFilterNode(
  node: TemplateFilterNode,
  propIdByKey: Map<string, string>,
  optionIdsByPropKey: Map<string, Map<string, string>>,
): ViewFilterNode {
  if ('and' in node) {
    return { and: node.and.map((c) => mapTemplateFilterNode(c, propIdByKey, optionIdsByPropKey)) };
  }
  if ('or' in node) {
    return { or: node.or.map((c) => mapTemplateFilterNode(c, propIdByKey, optionIdsByPropKey)) };
  }

  const propertyId = propIdByKey.get(node.propertyKey);
  if (!propertyId) {
    throw new BadRequestError(`template filter references unknown property "${node.propertyKey}"`);
  }

  const optMap = optionIdsByPropKey.get(node.propertyKey);
  let mappedValue: ViewFilterValue | undefined;
  if (node.value !== undefined) {
    if (isOptionToken(node.value)) {
      const optId = optMap?.get(node.value.$option);
      if (!optId) {
        throw new BadRequestError(`template filter references unknown option "${node.value.$option}"`);
      }
      mappedValue = optId;
    } else if (Array.isArray(node.value)) {
      mappedValue = node.value.map((el) => {
        if (isOptionToken(el)) {
          const optId = optMap?.get(el.$option);
          if (!optId) {
            throw new BadRequestError(`template filter references unknown option "${el.$option}"`);
          }
          return optId;
        }
        return el;
      });
    } else {
      mappedValue = node.value;
    }
  }

  return {
    propertyId,
    op: node.op,
    ...(mappedValue !== undefined ? { value: mappedValue } : {}),
  };
}

function resolveSampleValue(
  raw: TemplateSampleValue,
  propType: PropertyType,
  userId: string,
  optMap: Map<string, string> | undefined,
  rowIdByKey: Map<string, string>,
  today: string,
): unknown {
  if (isMeToken(raw)) {
    return [userId];
  }
  if (isOptionToken(raw)) {
    const id = optMap?.get(raw.$option);
    if (!id) throw new BadRequestError(`unknown sample option "${raw.$option}"`);
    return id;
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    if ('$options' in raw) {
      return raw.$options.map((k) => {
        const id = optMap?.get(k);
        if (!id) throw new BadRequestError(`unknown sample option "${k}"`);
        return id;
      });
    }
    if ('$ref' in raw) {
      const targetId = rowIdByKey.get(raw.$ref);
      if (!targetId) throw new BadRequestError(`unknown sample row ref "${raw.$ref}"`);
      return [targetId];
    }
    if ('$refs' in raw) {
      return raw.$refs.map((k) => {
        const targetId = rowIdByKey.get(k);
        if (!targetId) throw new BadRequestError(`unknown sample row ref "${k}"`);
        return targetId;
      });
    }
    if ('$dateOffsetDays' in raw) {
      const start = isoDateWithOffsetDays(today, raw.$dateOffsetDays);
      if (raw.endOffsetDays !== undefined) {
        return { start, end: isoDateWithOffsetDays(today, raw.endOffsetDays) };
      }
      return { start };
    }
  }
  if (propType === 'person' && typeof raw === 'string') {
    return [raw];
  }
  return raw;
}

async function upsertRowValue(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  pageId: string,
  propertyId: string,
  value: unknown,
): Promise<void> {
  if (value === null) {
    await tx.databaseRowValue.deleteMany({ where: { pageId, propertyId } });
    return;
  }
  const json = value as Prisma.InputJsonValue;
  await tx.databaseRowValue.upsert({
    where: { pageId_propertyId: { pageId, propertyId } },
    create: { pageId, propertyId, workspaceId, value: json },
    update: { value: json },
  });
}

async function readRelationArray(
  tx: Prisma.TransactionClient,
  pageId: string,
  propertyId: string,
): Promise<string[]> {
  const row = await tx.databaseRowValue.findUnique({
    where: { pageId_propertyId: { pageId, propertyId } },
    select: { value: true },
  });
  if (!row || !Array.isArray(row.value)) return [];
  return row.value.filter((x): x is string => typeof x === 'string');
}

/**
 * Generic template instantiator. Looks up the template strictly from the server-side
 * registry (never client JSON), validates it, enforces idempotency, and creates all
 * databases, properties, two-way relations, rollups, views, sample rows, and row page
 * bodies in a single atomic RLS-scoped transaction.
 */
export async function instantiateTemplate(
  userId: string,
  workspaceId: string,
  templateId: string,
  input: InstantiateTemplateInput,
  idempotencyKey: string,
  meta?: RequestMeta,
): Promise<InstantiateTemplateResult> {
  const def: TemplateDefinition | undefined = getTemplate(templateId);
  if (!def) {
    throw new NotFoundError();
  }

  const check = validateTemplate(def);
  if (!check.ok) {
    throw new BadRequestError(`invalid template definition: ${check.errors[0]}`);
  }
  const template = check.template;
  const route = `POST /workspaces/${workspaceId}/templates/${templateId}/instantiate`;

  return withIdentity(userId, async (tx) => {
    await requireRole(tx, userId, workspaceId, 'content.write');

    // Atomically reserve (key, userId, route) before any side effects.
    const idem = await reserveIdempotency<InstantiateTemplateResult>(
      tx,
      userId,
      route,
      idempotencyKey,
      { includeSamples: Boolean(input.includeSamples), parentId: input.parentId ?? null },
    );
    if (idem.kind === 'replay') {
      return idem.response;
    }

    const parentScope = await resolveInheritedPageScope(tx, workspaceId, input.parentId, {
      requireNonRowParent: true,
    });

    const salt = `${idempotencyKey}:${randomUUID()}`;
    const today = todayIn(meta?.timeZone);

    // Track deterministic mappings across all steps.
    const dbIdByKey = new Map<string, string>();
    const dbHostPageIdByKey = new Map<string, string>();
    const propIdByDbKey = new Map<string, Map<string, string>>();
    const propRecordByDbKey = new Map<
      string,
      Array<{ id: string; key: string; name: string; type: PropertyType; config: unknown }>
    >();
    const optionIdsByDbPropKey = new Map<string, Map<string, Map<string, string>>>();
    const viewIdByDbKey = new Map<string, Map<string, string>>();

    // Determine starting page position under parentId.
    const lastSibling = await tx.page.findFirst({
      where: { workspaceId, parentId: input.parentId ?? null, databaseId: null, isArchived: false },
      orderBy: { position: 'desc' },
      select: { position: true },
    });
    let prevPagePos: string | null = lastSibling?.position ?? null;

    // 1) Create each database (hosting page + database record + title property).
    for (const dbDef of template.databases) {
      const pagePos = positionAfter(prevPagePos);
      prevPagePos = pagePos;

      const hostPageId = deterministicUuid(salt, 'host_page', dbDef.key);
      const dbId = deterministicUuid(salt, 'database', dbDef.key);

      await tx.page.create({
        data: buildInheritedPageData({
          id: hostPageId,
          workspaceId,
          parentId: input.parentId ?? null,
          databaseId: null,
          title: dbDef.name,
          icon: dbDef.icon ?? null,
          position: pagePos,
          userId,
          scope: parentScope,
        }),
      });

      await tx.database.create({
        data: {
          id: dbId,
          workspaceId,
          pageId: hostPageId,
          name: dbDef.name,
          icon: dbDef.icon ?? null,
          description: dbDef.description ?? null,
          createdBy: userId,
        },
      });

      dbIdByKey.set(dbDef.key, dbId);
      dbHostPageIdByKey.set(dbDef.key, hostPageId);
      propIdByDbKey.set(dbDef.key, new Map());
      propRecordByDbKey.set(dbDef.key, []);
      optionIdsByDbPropKey.set(dbDef.key, new Map());
      viewIdByDbKey.set(dbDef.key, new Map());

      // Create base properties (title first, then others in order).
      let prevPropPos: string | null = null;
      for (const propDef of dbDef.properties) {
        const propId = deterministicUuid(salt, `prop:${dbDef.key}`, propDef.key);
        const pos = positionAfter(prevPropPos);
        prevPropPos = pos;

        let rawConfig: Record<string, unknown> = {};
        if (propDef.type === 'select' || propDef.type === 'multi_select') {
          const optMap = new Map<string, string>();
          const options = propDef.config.options.map((opt) => {
            const optId = deterministicUuid(salt, `opt:${dbDef.key}:${propDef.key}`, opt.key);
            optMap.set(opt.key, optId);
            return { id: optId, name: opt.name, color: opt.color };
          });
          optionIdsByDbPropKey.get(dbDef.key)!.set(propDef.key, optMap);
          rawConfig = { options };
        } else if (propDef.type === 'status') {
          const optMap = new Map<string, string>();
          const options = propDef.config.options.map((opt) => {
            const optId = deterministicUuid(salt, `opt:${dbDef.key}:${propDef.key}`, opt.key);
            optMap.set(opt.key, optId);
            return { id: optId, name: opt.name, color: opt.color, group: opt.group };
          });
          optionIdsByDbPropKey.get(dbDef.key)!.set(propDef.key, optMap);
          rawConfig = {
            options,
            ...(propDef.config.groups ? { groups: propDef.config.groups } : {}),
          };
        } else if (propDef.config) {
          rawConfig = { ...propDef.config };
        }

        const cfgCheck = validatePropertyConfig(propDef.type, rawConfig);
        if (!cfgCheck.ok) {
          throw new BadRequestError(`invalid config for ${dbDef.key}.${propDef.key}: ${cfgCheck.error}`);
        }

        await tx.databaseProperty.create({
          data: {
            id: propId,
            databaseId: dbId,
            workspaceId,
            name: propDef.name,
            type: propDef.type,
            config: cfgCheck.config as Prisma.InputJsonValue,
            position: pos,
          },
        });

        propIdByDbKey.get(dbDef.key)!.set(propDef.key, propId);
        propRecordByDbKey.get(dbDef.key)!.push({
          id: propId,
          key: propDef.key,
          name: propDef.name,
          type: propDef.type,
          config: cfgCheck.config,
        });
      }
    }

    // Track last property position per database for appending relations and rollups.
    const lastPropPosByDbKey = new Map<string, string | null>();
    for (const dbDef of template.databases) {
      const last = await tx.databaseProperty.findFirst({
        where: { databaseId: dbIdByKey.get(dbDef.key)! },
        orderBy: { position: 'desc' },
        select: { position: true },
      });
      lastPropPosByDbKey.set(dbDef.key, last?.position ?? null);
    }

    // 2) Create two-way relations (including self-relations).
    for (const rel of template.relations) {
      const fromDbId = dbIdByKey.get(rel.from.db)!;
      const toDbId = dbIdByKey.get(rel.to.db)!;
      const fromPropId = deterministicUuid(salt, `prop:${rel.from.db}`, rel.from.prop);
      const toPropId = deterministicUuid(salt, `prop:${rel.to.db}`, rel.to.prop);

      const fromPos = positionAfter(lastPropPosByDbKey.get(rel.from.db));
      lastPropPosByDbKey.set(rel.from.db, fromPos);

      const toPos = positionAfter(lastPropPosByDbKey.get(rel.to.db));
      lastPropPosByDbKey.set(rel.to.db, toPos);

      const fromConfig: RelationConfig = {
        targetDatabaseId: toDbId,
        backPropertyId: toPropId,
        limit: rel.from.limit,
      };
      const toConfig: RelationConfig = {
        targetDatabaseId: fromDbId,
        backPropertyId: fromPropId,
        limit: rel.backLimit,
      };

      const fromCheck = validatePropertyConfig('relation', fromConfig);
      if (!fromCheck.ok) throw new BadRequestError(fromCheck.error);
      const toCheck = validatePropertyConfig('relation', toConfig);
      if (!toCheck.ok) throw new BadRequestError(toCheck.error);

      await tx.databaseProperty.create({
        data: {
          id: fromPropId,
          databaseId: fromDbId,
          workspaceId,
          name: rel.from.name,
          type: 'relation',
          config: fromCheck.config as Prisma.InputJsonValue,
          position: fromPos,
        },
      });

      await tx.databaseProperty.create({
        data: {
          id: toPropId,
          databaseId: toDbId,
          workspaceId,
          name: rel.backName,
          type: 'relation',
          config: toCheck.config as Prisma.InputJsonValue,
          position: toPos,
        },
      });

      propIdByDbKey.get(rel.from.db)!.set(rel.from.prop, fromPropId);
      propRecordByDbKey.get(rel.from.db)!.push({
        id: fromPropId,
        key: rel.from.prop,
        name: rel.from.name,
        type: 'relation',
        config: fromCheck.config,
      });

      propIdByDbKey.get(rel.to.db)!.set(rel.to.prop, toPropId);
      propRecordByDbKey.get(rel.to.db)!.push({
        id: toPropId,
        key: rel.to.prop,
        name: rel.backName,
        type: 'relation',
        config: toCheck.config,
      });
    }

    // 3) Create rollups.
    for (const roll of template.rollups) {
      const dbId = dbIdByKey.get(roll.db)!;
      const rollPropId = deterministicUuid(salt, `prop:${roll.db}`, roll.key);
      const relPropId = propIdByDbKey.get(roll.db)!.get(roll.relationPropertyKey)!;

      let targetPropId: string | null = null;
      if (roll.targetPropertyKey) {
        const relRec = propRecordByDbKey.get(roll.db)!.find((p) => p.id === relPropId)!;
        const relTargetDbId = (relRec.config as RelationConfig).targetDatabaseId;
        const targetDbKey = [...dbIdByKey.entries()].find(([, id]) => id === relTargetDbId)?.[0];
        if (!targetDbKey) throw new BadRequestError('rollup target database not found');
        targetPropId = propIdByDbKey.get(targetDbKey)!.get(roll.targetPropertyKey) ?? null;
      }

      const rollCfgCheck = validatePropertyConfig('rollup', {
        relationPropertyId: relPropId,
        targetPropertyId: targetPropId,
        fn: roll.fn,
      });
      if (!rollCfgCheck.ok) throw new BadRequestError(rollCfgCheck.error);

      const pos = positionAfter(lastPropPosByDbKey.get(roll.db));
      lastPropPosByDbKey.set(roll.db, pos);

      await tx.databaseProperty.create({
        data: {
          id: rollPropId,
          databaseId: dbId,
          workspaceId,
          name: roll.name,
          type: 'rollup',
          config: rollCfgCheck.config as Prisma.InputJsonValue,
          position: pos,
        },
      });

      propIdByDbKey.get(roll.db)!.set(roll.key, rollPropId);
      propRecordByDbKey.get(roll.db)!.push({
        id: rollPropId,
        key: roll.key,
        name: roll.name,
        type: 'rollup',
        config: rollCfgCheck.config,
      });
    }

    // 4) Create views for every database (rewriting template keys to real UUIDs).
    const viewIdsListByDbKey = new Map<string, string[]>();
    for (const dbDef of template.databases) {
      const dbId = dbIdByKey.get(dbDef.key)!;
      const propIdMap = propIdByDbKey.get(dbDef.key)!;
      const optMapByProp = optionIdsByDbPropKey.get(dbDef.key)!;
      const propSummaries = propRecordByDbKey.get(dbDef.key)!.map((p) => ({ id: p.id, type: p.type }));

      const viewIds: string[] = [];
      let prevViewPos: string | null = null;

      for (const viewDef of dbDef.views) {
        const viewId = deterministicUuid(salt, `view:${dbDef.key}`, viewDef.key);
        const pos = positionAfter(prevViewPos);
        prevViewPos = pos;

        const rawCfg = viewDef.config ?? {};
        const mappedConfig: ViewConfig = {
          v: 1,
          ...(rawCfg.visibleProperties
            ? { visibleProperties: rawCfg.visibleProperties.map((k) => propIdMap.get(k)!) }
            : {}),
          ...(rawCfg.propertyOrder
            ? { propertyOrder: rawCfg.propertyOrder.map((k) => propIdMap.get(k)!) }
            : {}),
          ...(rawCfg.propertyWidths
            ? {
                propertyWidths: Object.fromEntries(
                  Object.entries(rawCfg.propertyWidths).map(([k, w]) => [propIdMap.get(k)!, w]),
                ),
              }
            : {}),
          ...(rawCfg.filter
            ? { filter: mapTemplateFilterNode(rawCfg.filter, propIdMap, optMapByProp) }
            : {}),
          ...(rawCfg.sorts
            ? { sorts: rawCfg.sorts.map((s) => ({ propertyId: propIdMap.get(s.propertyKey)!, direction: s.direction })) }
            : {}),
          ...(rawCfg.groupBy
            ? {
                groupBy: {
                  propertyId: propIdMap.get(rawCfg.groupBy.propertyKey)!,
                  ...(rawCfg.groupBy.hideEmpty !== undefined ? { hideEmpty: rawCfg.groupBy.hideEmpty } : {}),
                  ...(rawCfg.groupBy.sortGroups !== undefined ? { sortGroups: rawCfg.groupBy.sortGroups } : {}),
                },
              }
            : {}),
          ...(rawCfg.board
            ? {
                board: {
                  ...(rawCfg.board.cardProperties
                    ? { cardProperties: rawCfg.board.cardProperties.map((k) => propIdMap.get(k)!) }
                    : {}),
                  ...(rawCfg.board.colorColumns !== undefined ? { colorColumns: rawCfg.board.colorColumns } : {}),
                },
              }
            : {}),
          ...(rawCfg.timeline
            ? {
                timeline: {
                  startPropertyId: propIdMap.get(rawCfg.timeline.startPropertyKey)!,
                  ...(rawCfg.timeline.endPropertyKey
                    ? { endPropertyId: propIdMap.get(rawCfg.timeline.endPropertyKey)! }
                    : {}),
                  zoom: rawCfg.timeline.zoom,
                },
              }
            : {}),
          ...(rawCfg.calendar
            ? {
                calendar: {
                  datePropertyId: propIdMap.get(rawCfg.calendar.datePropertyKey)!,
                  showWeekends: rawCfg.calendar.showWeekends,
                },
              }
            : {}),
        };

        const viewCheck = validateViewConfig(viewDef.type, mappedConfig, propSummaries);
        if (!viewCheck.ok) {
          throw new BadRequestError(`invalid view ${dbDef.key}.${viewDef.key}: ${viewCheck.error}`);
        }

        await tx.databaseView.create({
          data: {
            id: viewId,
            databaseId: dbId,
            workspaceId,
            name: viewDef.name,
            type: viewDef.type,
            config: viewCheck.config as Prisma.InputJsonValue,
            position: pos,
            createdBy: userId,
          },
        });

        viewIdByDbKey.get(dbDef.key)!.set(viewDef.key, viewId);
        viewIds.push(viewId);
      }

      viewIdsListByDbKey.set(dbDef.key, viewIds);
    }

    // 5) Optional sample rows + row page bodies.
    if (input.includeSamples && template.sampleRows && template.sampleRows.length > 0) {
      const rowIdByKey = new Map<string, string>();
      const prevRowPosByDbKey = new Map<string, string | null>();

      // Pass 1: create all sample row pages so cross-row $ref relations can resolve.
      for (const rowDef of template.sampleRows) {
        const dbId = dbIdByKey.get(rowDef.db)!;
        const rowPageId = deterministicUuid(salt, 'sample_row', rowDef.key);
        const pos = positionAfter(prevRowPosByDbKey.get(rowDef.db));
        prevRowPosByDbKey.set(rowDef.db, pos);

        await tx.page.create({
          data: buildInheritedPageData({
            id: rowPageId,
            workspaceId,
            parentId: null,
            databaseId: dbId,
            title: rowDef.title,
            icon: rowDef.icon ?? null,
            position: pos,
            userId,
            scope: parentScope,
          }),
        });
        rowIdByKey.set(rowDef.key, rowPageId);
      }

      // Pass 2: validate and write cell values + symmetric two-way back-relations.
      const dbDefByKey = new Map(template.databases.map((d) => [d.key, d]));
      const allPersonIds = new Set<string>();

      for (const rowDef of template.sampleRows) {
        const rowPageId = rowIdByKey.get(rowDef.key)!;
        const props = propRecordByDbKey.get(rowDef.db)!;
        const propByKey = new Map(props.map((p) => [p.key, p]));
        const optMapByProp = optionIdsByDbPropKey.get(rowDef.db)!;

        for (const [propKey, rawVal] of Object.entries(rowDef.values)) {
          const prop = propByKey.get(propKey);
          if (!prop) throw new BadRequestError(`unknown sample property "${propKey}"`);

          const resolved = resolveSampleValue(
            rawVal,
            prop.type,
            userId,
            optMapByProp.get(propKey),
            rowIdByKey,
            today,
          );
          const valCheck = validateCellValue({ type: prop.type, config: prop.config }, resolved);
          if (!valCheck.ok) {
            throw new BadRequestError(`sample row "${rowDef.key}"."${propKey}": ${valCheck.error}`);
          }

          if (prop.type === 'person' && Array.isArray(valCheck.value)) {
            for (const uid of valCheck.value as string[]) allPersonIds.add(uid);
          }

          if (prop.type === 'title') {
            await tx.page.update({ where: { id: rowPageId }, data: { title: valCheck.value as string } });
            continue;
          }

          await upsertRowValue(tx, workspaceId, rowPageId, prop.id, valCheck.value);

          // Sync two-way back-relation symmetrically.
          if (prop.type === 'relation' && Array.isArray(valCheck.value)) {
            const relCfg = prop.config as RelationConfig;
            if (relCfg.backPropertyId) {
              for (const targetRowId of valCheck.value as string[]) {
                const cur = await readRelationArray(tx, targetRowId, relCfg.backPropertyId);
                if (!cur.includes(rowPageId)) {
                  await upsertRowValue(tx, workspaceId, targetRowId, relCfg.backPropertyId, [
                    ...cur,
                    rowPageId,
                  ]);
                }
              }
            }
          }
        }

        // Pass 3: create row page body skeleton (headings/paragraphs as a sanitised `doc` block
        // + dedicated `database_view` blocks for inlineViews).
        const dbDef = dbDefByKey.get(rowDef.db)!;
        if (dbDef.rowPageBody && dbDef.rowPageBody.length > 0) {
          const inlineViewByKey = new Map((dbDef.inlineViews ?? []).map((iv) => [iv.key, iv]));
          const docContentNodes: Array<Record<string, unknown>> = [];
          const databaseViewBlocks: Array<{
            databaseId: string;
            viewId: string;
            rowFilter: { relationProperty: string; equalsThisPage: true };
          }> = [];

          for (const block of dbDef.rowPageBody) {
            if (block.type === 'heading') {
              docContentNodes.push({
                type: 'heading',
                attrs: { level: block.level },
                content: [{ type: 'text', text: block.text }],
              });
            } else if (block.type === 'paragraph') {
              docContentNodes.push({
                type: 'paragraph',
                ...(block.text.length > 0 ? { content: [{ type: 'text', text: block.text }] } : {}),
              });
            } else if (block.type === 'database_view') {
              const iv = inlineViewByKey.get(block.inlineViewKey);
              if (iv) {
                const targetDbId = dbIdByKey.get(iv.targetDb)!;
                const targetPropId = propIdByDbKey.get(iv.targetDb)!.get(iv.propertyKey)!;
                const targetViewId = iv.viewKey
                  ? viewIdByDbKey.get(iv.targetDb)!.get(iv.viewKey)!
                  : viewIdsListByDbKey.get(iv.targetDb)![0];
                databaseViewBlocks.push({
                  databaseId: targetDbId,
                  viewId: targetViewId,
                  rowFilter: {
                    relationProperty: targetPropId,
                    equalsThisPage: true,
                  },
                });
              }
            }
          }

          let prevBlockPos: string | null = null;
          if (docContentNodes.length > 0) {
            const pos = positionAfter(prevBlockPos);
            prevBlockPos = pos;
            const rawDocJson = JSON.stringify({ type: 'doc', content: docContentNodes });
            await tx.block.create({
              data: {
                pageId: rowPageId,
                workspaceId,
                parentId: null,
                position: pos,
                type: 'doc',
                content: sanitizeDocContent('doc', rawDocJson) ?? null,
                props: {},
                createdBy: userId,
                updatedBy: userId,
              },
            });
          }

          for (const dvProps of databaseViewBlocks) {
            const pos = positionAfter(prevBlockPos);
            prevBlockPos = pos;
            await tx.block.create({
              data: {
                pageId: rowPageId,
                workspaceId,
                parentId: null,
                position: pos,
                type: 'database_view',
                content: null,
                props: dvProps as unknown as Prisma.InputJsonValue,
                createdBy: userId,
                updatedBy: userId,
              },
            });
          }
        }
      }

      // Verify all person IDs referenced in sample rows are members of this workspace.
      if (allPersonIds.size > 0) {
        const uidList = [...allPersonIds];
        const members = await tx.workspaceMember.findMany({
          where: { workspaceId, userId: { in: uidList } },
          select: { userId: true },
        });
        if (members.length !== uidList.length) {
          throw new BadRequestError('sample person values must be members of the workspace');
        }
      }
    }

    const result: InstantiateTemplateResult = {
      databases: template.databases.map((dbDef) => ({
        key: dbDef.key,
        id: dbIdByKey.get(dbDef.key)!,
        pageId: dbHostPageIdByKey.get(dbDef.key)!,
        name: dbDef.name,
        viewIds: viewIdsListByDbKey.get(dbDef.key)!,
      })),
    };

    await audit(
      {
        workspaceId,
        actorUserId: userId,
        action: AUDIT_ACTIONS.TEMPLATE_INSTANTIATE,
        targetType: 'workspace',
        targetId: workspaceId,
        ip: meta?.ip,
        requestId: meta?.requestId,
        meta: {
          templateId: template.id,
          databaseCount: result.databases.length,
        },
      },
      tx,
      { strict: true },
    );

    await completeIdempotency(tx, userId, route, idempotencyKey, idem.requestHash, result);

    return result;
  });
}
