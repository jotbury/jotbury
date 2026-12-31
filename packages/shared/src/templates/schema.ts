import { z } from 'zod';
import {
  ALLOWED_OPS_BY_TYPE,
  GROUPABLE_PROPERTY_TYPES,
  MAX_FILTER_CONDITIONS,
  MAX_FILTER_DEPTH,
  MAX_SORT_FIELDS,
  ME_TOKEN_PROPERTY_TYPES,
  TODAY_TOKEN_PROPERTY_TYPES,
  UNSORTABLE_PROPERTY_TYPES,
  filterOpSchema,
  groupSortModeSchema,
  isComputedPropertyType,
  isMeToken,
  isTodayToken,
  meTokenSchema,
  numberConfigSchema,
  dateConfigSchema,
  relationLimitSchema,
  rollupFnSchema,
  selectColorSchema,
  statusGroupSchema,
  timelineZoomSchema,
  todayTokenSchema,
  viewTypeSchema,
  type FilterOp,
  type PropertyType,
} from '../databases/index.ts';

export const TEMPLATE_SCHEMA_VERSION = 1 as const;

export const templateKeySchema = z
  .string()
  .regex(/^[a-z][a-z0-9_-]{0,63}$/, 'key must be lowercase alphanumeric/underscore/hyphen starting with a letter');

export const templateCategorySchema = z.enum([
  'project_management',
  'personal',
  'product',
  'engineering',
  'operations',
  'docs',
]);
export type TemplateCategory = z.infer<typeof templateCategorySchema>;

export const templateSelectOptionSchema = z
  .object({
    key: templateKeySchema,
    name: z.string().trim().min(1).max(100),
    color: selectColorSchema.default('default'),
  })
  .strict();

export const templateStatusOptionSchema = z
  .object({
    key: templateKeySchema,
    name: z.string().trim().min(1).max(100),
    color: selectColorSchema.default('default'),
    group: statusGroupSchema,
  })
  .strict();

export type TemplateSelectOption = z.infer<typeof templateSelectOptionSchema>;
export type TemplateStatusOption = z.infer<typeof templateStatusOptionSchema>;

const emptyPropConfig = z.object({}).strict().default({});

export const templatePropertySchema = z.discriminatedUnion('type', [
  z.object({ key: templateKeySchema, name: z.string().trim().min(1).max(100), type: z.literal('title'), config: emptyPropConfig.optional() }).strict(),
  z.object({ key: templateKeySchema, name: z.string().trim().min(1).max(100), type: z.literal('text'), config: emptyPropConfig.optional() }).strict(),
  z.object({ key: templateKeySchema, name: z.string().trim().min(1).max(100), type: z.literal('number'), config: numberConfigSchema.optional() }).strict(),
  z.object({
    key: templateKeySchema,
    name: z.string().trim().min(1).max(100),
    type: z.literal('select'),
    config: z.object({ options: z.array(templateSelectOptionSchema).max(200) }).strict(),
  }).strict(),
  z.object({
    key: templateKeySchema,
    name: z.string().trim().min(1).max(100),
    type: z.literal('multi_select'),
    config: z.object({ options: z.array(templateSelectOptionSchema).max(200) }).strict(),
  }).strict(),
  z.object({
    key: templateKeySchema,
    name: z.string().trim().min(1).max(100),
    type: z.literal('status'),
    config: z.object({
      options: z.array(templateStatusOptionSchema).max(200),
      groups: z.array(statusGroupSchema).min(1).max(3).optional(),
    }).strict(),
  }).strict(),
  z.object({ key: templateKeySchema, name: z.string().trim().min(1).max(100), type: z.literal('date'), config: dateConfigSchema.optional() }).strict(),
  z.object({ key: templateKeySchema, name: z.string().trim().min(1).max(100), type: z.literal('person'), config: emptyPropConfig.optional() }).strict(),
  z.object({ key: templateKeySchema, name: z.string().trim().min(1).max(100), type: z.literal('checkbox'), config: emptyPropConfig.optional() }).strict(),
  z.object({ key: templateKeySchema, name: z.string().trim().min(1).max(100), type: z.literal('url'), config: emptyPropConfig.optional() }).strict(),
  z.object({ key: templateKeySchema, name: z.string().trim().min(1).max(100), type: z.literal('email'), config: emptyPropConfig.optional() }).strict(),
  z.object({ key: templateKeySchema, name: z.string().trim().min(1).max(100), type: z.literal('created_time'), config: emptyPropConfig.optional() }).strict(),
  z.object({ key: templateKeySchema, name: z.string().trim().min(1).max(100), type: z.literal('last_edited_time'), config: emptyPropConfig.optional() }).strict(),
  z.object({ key: templateKeySchema, name: z.string().trim().min(1).max(100), type: z.literal('created_by'), config: emptyPropConfig.optional() }).strict(),
  z.object({ key: templateKeySchema, name: z.string().trim().min(1).max(100), type: z.literal('last_edited_by'), config: emptyPropConfig.optional() }).strict(),
]);

export type TemplatePropertyDef = z.infer<typeof templatePropertySchema>;

export const optionTokenSchema = z.object({ $option: templateKeySchema }).strict();
export type OptionToken = z.infer<typeof optionTokenSchema>;

export function isOptionToken(v: unknown): v is OptionToken {
  return (
    typeof v === 'object' &&
    v !== null &&
    !Array.isArray(v) &&
    Object.keys(v).length === 1 &&
    typeof (v as Record<string, unknown>).$option === 'string'
  );
}

export const templateFilterValueSchema = z.union([
  z.string().max(1000),
  z.number().finite(),
  z.boolean(),
  z.null(),
  meTokenSchema,
  todayTokenSchema,
  optionTokenSchema,
  z.array(z.union([z.string().max(1000), meTokenSchema, optionTokenSchema])).max(100),
]);
export type TemplateFilterValue = z.infer<typeof templateFilterValueSchema>;

export interface TemplateFilterLeaf {
  propertyKey: string;
  op: FilterOp;
  value?: TemplateFilterValue;
}

export type TemplateFilterNode =
  | TemplateFilterLeaf
  | { and: TemplateFilterNode[] }
  | { or: TemplateFilterNode[] };

const templateFilterLeafSchema = z
  .object({
    propertyKey: templateKeySchema,
    op: filterOpSchema,
    value: templateFilterValueSchema.optional(),
  })
  .strict();

const rawTemplateFilterNodeSchema: z.ZodType<TemplateFilterNode> = z.lazy(() =>
  z.union([
    templateFilterLeafSchema,
    z.object({ and: z.array(rawTemplateFilterNodeSchema).min(1).max(MAX_FILTER_CONDITIONS) }).strict(),
    z.object({ or: z.array(rawTemplateFilterNodeSchema).min(1).max(MAX_FILTER_CONDITIONS) }).strict(),
  ]),
);

function inspectTemplateFilterTree(node: TemplateFilterNode, depth: number): { maxDepth: number; conditions: number } {
  if ('and' in node || 'or' in node) {
    const children = 'and' in node ? node.and : node.or;
    let maxDepth = depth;
    let conditions = 0;
    for (const child of children) {
      const sub = inspectTemplateFilterTree(child, depth + 1);
      if (sub.maxDepth > maxDepth) maxDepth = sub.maxDepth;
      conditions += sub.conditions;
    }
    return { maxDepth, conditions };
  }
  return { maxDepth: depth, conditions: 1 };
}

export const templateFilterAstSchema = rawTemplateFilterNodeSchema.superRefine((node, ctx) => {
  const { maxDepth, conditions } = inspectTemplateFilterTree(node, 1);
  if (maxDepth > MAX_FILTER_DEPTH) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `filter nesting depth exceeds maximum of ${MAX_FILTER_DEPTH}`,
    });
  }
  if (conditions > MAX_FILTER_CONDITIONS) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `filter condition count exceeds maximum of ${MAX_FILTER_CONDITIONS}`,
    });
  }
});

export const templateSortItemSchema = z
  .object({
    propertyKey: templateKeySchema,
    direction: z.enum(['asc', 'desc']).default('asc'),
  })
  .strict();

export const templateViewConfigSchema = z
  .object({
    visibleProperties: z.array(templateKeySchema).max(200).optional(),
    propertyOrder: z.array(templateKeySchema).max(200).optional(),
    propertyWidths: z.record(templateKeySchema, z.number().int().min(40).max(1200)).optional(),
    filter: templateFilterAstSchema.nullable().optional(),
    sorts: z.array(templateSortItemSchema).max(MAX_SORT_FIELDS).optional(),
    groupBy: z
      .object({
        propertyKey: templateKeySchema,
        hideEmpty: z.boolean().optional(),
        sortGroups: groupSortModeSchema.optional(),
      })
      .strict()
      .nullable()
      .optional(),
    board: z
      .object({
        cardProperties: z.array(templateKeySchema).max(20).optional(),
        colorColumns: z.boolean().optional(),
      })
      .strict()
      .optional(),
    timeline: z
      .object({
        startPropertyKey: templateKeySchema,
        endPropertyKey: templateKeySchema.nullable().optional(),
        zoom: timelineZoomSchema.default('month'),
      })
      .strict()
      .optional(),
    calendar: z
      .object({
        datePropertyKey: templateKeySchema,
        showWeekends: z.boolean().default(true),
      })
      .strict()
      .optional(),
  })
  .strict()
  .default({});

export const templateViewSchema = z
  .object({
    key: templateKeySchema,
    name: z.string().trim().min(1).max(120),
    type: viewTypeSchema,
    config: templateViewConfigSchema.optional(),
  })
  .strict();

export type TemplateViewDef = z.infer<typeof templateViewSchema>;

export const templateInlineViewSchema = z
  .object({
    key: templateKeySchema,
    targetDb: templateKeySchema,
    propertyKey: templateKeySchema,
    viewKey: templateKeySchema.optional(),
    viewType: viewTypeSchema,
    filter: templateFilterAstSchema.optional(),
  })
  .strict();

export type TemplateInlineViewDef = z.infer<typeof templateInlineViewSchema>;

export const templateBlockDescriptorSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('heading'),
    level: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]).default(2),
    text: z.string().min(1).max(500),
  }).strict(),
  z.object({
    type: z.literal('paragraph'),
    text: z.string().max(2000),
  }).strict(),
  z.object({
    type: z.literal('database_view'),
    inlineViewKey: templateKeySchema,
  }).strict(),
]);

export type TemplateBlockDescriptor = z.infer<typeof templateBlockDescriptorSchema>;

export const templateDatabaseSchema = z
  .object({
    key: templateKeySchema,
    name: z.string().trim().min(1).max(200),
    icon: z.string().max(16).nullable().optional(),
    description: z.string().max(2000).nullable().optional(),
    properties: z.array(templatePropertySchema).min(1).max(100),
    views: z.array(templateViewSchema).min(1).max(50),
    rowPageBody: z.array(templateBlockDescriptorSchema).max(50).optional(),
    inlineViews: z.array(templateInlineViewSchema).max(10).optional(),
  })
  .strict();

export type TemplateDatabaseDef = z.infer<typeof templateDatabaseSchema>;

export const templateRelationSchema = z
  .object({
    from: z
      .object({
        db: templateKeySchema,
        prop: templateKeySchema,
        name: z.string().trim().min(1).max(100),
        limit: relationLimitSchema.default('many'),
      })
      .strict(),
    to: z
      .object({
        db: templateKeySchema,
        prop: templateKeySchema,
      })
      .strict(),
    backName: z.string().trim().min(1).max(100),
    backLimit: relationLimitSchema.default('many'),
  })
  .strict();

export type TemplateRelationDef = z.infer<typeof templateRelationSchema>;

export const templateRollupSchema = z
  .object({
    db: templateKeySchema,
    key: templateKeySchema,
    name: z.string().trim().min(1).max(100),
    relationPropertyKey: templateKeySchema,
    targetPropertyKey: templateKeySchema.nullable().optional(),
    fn: rollupFnSchema,
  })
  .strict();

export type TemplateRollupDef = z.infer<typeof templateRollupSchema>;

export const templateSampleValueSchema = z.union([
  z.string().max(10_000),
  z.number().finite(),
  z.boolean(),
  z.null(),
  optionTokenSchema,
  z.object({ $options: z.array(templateKeySchema).max(100) }).strict(),
  z.object({ $ref: templateKeySchema }).strict(),
  z.object({ $refs: z.array(templateKeySchema).max(100) }).strict(),
  meTokenSchema,
  z.object({
    $dateOffsetDays: z.number().int().min(-3650).max(3650),
    endOffsetDays: z.number().int().min(-3650).max(3650).optional(),
  }).strict(),
  z.object({
    start: z.string().min(1).max(64),
    end: z.string().min(1).max(64).nullable().optional(),
  }).strict(),
  z.array(z.string().max(1000)).max(100),
]);

export type TemplateSampleValue = z.infer<typeof templateSampleValueSchema>;

export const templateSampleRowSchema = z
  .object({
    key: templateKeySchema,
    db: templateKeySchema,
    title: z.string().trim().min(1).max(500),
    icon: z.string().max(16).nullable().optional(),
    values: z.record(templateKeySchema, templateSampleValueSchema).default({}),
  })
  .strict();

export type TemplateSampleRowDef = z.infer<typeof templateSampleRowSchema>;

export const templateDefinitionSchema = z
  .object({
    schemaVersion: z.literal(TEMPLATE_SCHEMA_VERSION),
    id: templateKeySchema,
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().min(1).max(1000),
    icon: z.string().max(16),
    category: templateCategorySchema,
    version: z.number().int().min(1),
    databases: z.array(templateDatabaseSchema).min(1).max(20),
    relations: z.array(templateRelationSchema).max(50).default([]),
    rollups: z.array(templateRollupSchema).max(50).default([]),
    sampleRows: z.array(templateSampleRowSchema).max(200).optional(),
  })
  .strict();

export type TemplateDefinition = z.infer<typeof templateDefinitionSchema>;

interface ResolvedPropInfo {
  key: string;
  name: string;
  type: PropertyType;
  optionKeys?: Set<string>;
  relationTargetDb?: string;
}

function collectTemplateFilterLeaves(node: TemplateFilterNode, out: TemplateFilterLeaf[]): void {
  if ('and' in node) {
    for (const c of node.and) collectTemplateFilterLeaves(c, out);
    return;
  }
  if ('or' in node) {
    for (const c of node.or) collectTemplateFilterLeaves(c, out);
    return;
  }
  out.push(node);
}

/**
 * Exhaustively validate a template definition: Zod schema, key uniqueness,
 * property/option/relation/rollup/view/inlineView/sampleRow cross-references.
 */
export function validateTemplate(
  raw: unknown,
): { ok: true; template: TemplateDefinition } | { ok: false; errors: string[] } {
  const parsed = templateDefinitionSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`),
    };
  }

  const def = parsed.data;
  const errors: string[] = [];

  const dbByKey = new Map<string, TemplateDatabaseDef>();
  const dbNames = new Set<string>();
  const propsByDb = new Map<string, Map<string, ResolvedPropInfo>>();
  const propNamesByDb = new Map<string, Set<string>>();

  // 1) Databases & base properties.
  for (const db of def.databases) {
    if (dbByKey.has(db.key)) {
      errors.push(`duplicate database key "${db.key}"`);
      continue;
    }
    dbByKey.set(db.key, db);

    if (dbNames.has(db.name)) {
      errors.push(`duplicate database name "${db.name}"`);
    }
    dbNames.add(db.name);

    const propMap = new Map<string, ResolvedPropInfo>();
    const nameSet = new Set<string>();
    propsByDb.set(db.key, propMap);
    propNamesByDb.set(db.key, nameSet);

    let titleCount = 0;
    for (const prop of db.properties) {
      if (prop.type === 'title') titleCount++;
      if (propMap.has(prop.key)) {
        errors.push(`database "${db.key}": duplicate property key "${prop.key}"`);
      }
      if (nameSet.has(prop.name)) {
        errors.push(`database "${db.key}": duplicate property name "${prop.name}"`);
      }
      nameSet.add(prop.name);

      let optionKeys: Set<string> | undefined;
      if (prop.type === 'select' || prop.type === 'multi_select' || prop.type === 'status') {
        optionKeys = new Set<string>();
        for (const opt of prop.config.options) {
          if (optionKeys.has(opt.key)) {
            errors.push(`database "${db.key}" property "${prop.key}": duplicate option key "${opt.key}"`);
          }
          optionKeys.add(opt.key);
        }
      }
      propMap.set(prop.key, { key: prop.key, name: prop.name, type: prop.type, optionKeys });
    }

    if (titleCount !== 1) {
      errors.push(`database "${db.key}": must have exactly 1 title property, found ${titleCount}`);
    }
  }

  // 2) Relations (two-way, including self-relations).
  for (let i = 0; i < def.relations.length; i++) {
    const rel = def.relations[i];
    const fromDb = dbByKey.get(rel.from.db);
    const toDb = dbByKey.get(rel.to.db);
    if (!fromDb) {
      errors.push(`relation[${i}]: unknown from.db "${rel.from.db}"`);
      continue;
    }
    if (!toDb) {
      errors.push(`relation[${i}]: unknown to.db "${rel.to.db}"`);
      continue;
    }
    if (rel.from.db === rel.to.db && rel.from.prop === rel.to.prop) {
      errors.push(`relation[${i}]: self-relation must use distinct property keys ("${rel.from.prop}")`);
      continue;
    }
    if (rel.from.db === rel.to.db && rel.from.name === rel.backName) {
      errors.push(`relation[${i}]: self-relation must use distinct property names ("${rel.from.name}")`);
      continue;
    }

    const fromProps = propsByDb.get(rel.from.db)!;
    const fromNames = propNamesByDb.get(rel.from.db)!;
    if (fromProps.has(rel.from.prop)) {
      errors.push(`relation[${i}]: property key "${rel.from.prop}" already exists on "${rel.from.db}"`);
    }
    if (fromNames.has(rel.from.name)) {
      errors.push(`relation[${i}]: property name "${rel.from.name}" already exists on "${rel.from.db}"`);
    }
    fromProps.set(rel.from.prop, {
      key: rel.from.prop,
      name: rel.from.name,
      type: 'relation',
      relationTargetDb: rel.to.db,
    });
    fromNames.add(rel.from.name);

    const toProps = propsByDb.get(rel.to.db)!;
    const toNames = propNamesByDb.get(rel.to.db)!;
    if (toProps.has(rel.to.prop)) {
      errors.push(`relation[${i}]: back property key "${rel.to.prop}" already exists on "${rel.to.db}"`);
    }
    if (toNames.has(rel.backName)) {
      errors.push(`relation[${i}]: back property name "${rel.backName}" already exists on "${rel.to.db}"`);
    }
    toProps.set(rel.to.prop, {
      key: rel.to.prop,
      name: rel.backName,
      type: 'relation',
      relationTargetDb: rel.from.db,
    });
    toNames.add(rel.backName);
  }

  // 3) Rollups.
  for (let i = 0; i < def.rollups.length; i++) {
    const roll = def.rollups[i];
    const dbProps = propsByDb.get(roll.db);
    const dbPropNames = propNamesByDb.get(roll.db);
    if (!dbProps || !dbPropNames) {
      errors.push(`rollup[${i}]: unknown db "${roll.db}"`);
      continue;
    }
    if (dbProps.has(roll.key)) {
      errors.push(`rollup[${i}]: property key "${roll.key}" already exists on "${roll.db}"`);
    }
    if (dbPropNames.has(roll.name)) {
      errors.push(`rollup[${i}]: property name "${roll.name}" already exists on "${roll.db}"`);
    }

    const relProp = dbProps.get(roll.relationPropertyKey);
    if (!relProp || relProp.type !== 'relation' || !relProp.relationTargetDb) {
      errors.push(`rollup[${i}]: relationPropertyKey "${roll.relationPropertyKey}" is not a relation on "${roll.db}"`);
      continue;
    }

    if (roll.targetPropertyKey) {
      const targetProps = propsByDb.get(relProp.relationTargetDb);
      const targetProp = targetProps?.get(roll.targetPropertyKey);
      if (!targetProp) {
        errors.push(
          `rollup[${i}]: targetPropertyKey "${roll.targetPropertyKey}" does not exist on target db "${relProp.relationTargetDb}"`,
        );
      } else {
        if (roll.fn === 'percent_done' && targetProp.type !== 'status') {
          errors.push(`rollup[${i}]: percent_done requires a status target property, got "${targetProp.type}"`);
        }
        if (roll.fn === 'percent_checked' && targetProp.type !== 'checkbox') {
          errors.push(`rollup[${i}]: percent_checked requires a checkbox target property, got "${targetProp.type}"`);
        }
        if (roll.fn === 'show_unique' && targetProp.type === 'checkbox') {
          errors.push(`rollup[${i}]: show_unique cannot show a checkbox target property`);
        }
      }
    }

    dbProps.set(roll.key, { key: roll.key, name: roll.name, type: 'rollup' });
    dbPropNames.add(roll.name);
  }

  // 4) Views, inlineViews, and rowPageBody.
  const viewKeysByDb = new Map<string, Set<string>>();
  for (const db of def.databases) {
    const propMap = propsByDb.get(db.key)!;
    const viewKeys = new Set<string>();
    viewKeysByDb.set(db.key, viewKeys);

    for (const view of db.views) {
      if (viewKeys.has(view.key)) {
        errors.push(`database "${db.key}": duplicate view key "${view.key}"`);
      }
      viewKeys.add(view.key);

      const cfg = view.config ?? {};
      const checkProp = (pk: string, ctx: string): ResolvedPropInfo | undefined => {
        const p = propMap.get(pk);
        if (!p) errors.push(`database "${db.key}" view "${view.key}" ${ctx}: unknown property "${pk}"`);
        return p;
      };

      if (cfg.visibleProperties) {
        for (const pk of cfg.visibleProperties) checkProp(pk, 'visibleProperties');
      }
      if (cfg.propertyOrder) {
        for (const pk of cfg.propertyOrder) checkProp(pk, 'propertyOrder');
      }
      if (cfg.propertyWidths) {
        for (const pk of Object.keys(cfg.propertyWidths)) checkProp(pk, 'propertyWidths');
      }
      if (cfg.filter) {
        const leaves: TemplateFilterLeaf[] = [];
        collectTemplateFilterLeaves(cfg.filter, leaves);
        for (const leaf of leaves) {
          const prop = checkProp(leaf.propertyKey, 'filter');
          if (!prop) continue;
          if (!ALLOWED_OPS_BY_TYPE[prop.type].includes(leaf.op)) {
            errors.push(
              `database "${db.key}" view "${view.key}" filter: op "${leaf.op}" not allowed on "${prop.type}"`,
            );
          }
          const val = leaf.value;
          const hasMe = isMeToken(val) || (Array.isArray(val) && val.some((el) => isMeToken(el)));
          if (hasMe && !ME_TOKEN_PROPERTY_TYPES.has(prop.type)) {
            errors.push(`database "${db.key}" view "${view.key}" filter: $me token invalid on "${prop.type}"`);
          }
          if (isTodayToken(val) && !TODAY_TOKEN_PROPERTY_TYPES.has(prop.type)) {
            errors.push(`database "${db.key}" view "${view.key}" filter: $today token invalid on "${prop.type}"`);
          }
          if (isOptionToken(val)) {
            if (!prop.optionKeys || !prop.optionKeys.has(val.$option)) {
              errors.push(
                `database "${db.key}" view "${view.key}" filter: unknown option "${val.$option}" on "${prop.key}"`,
              );
            }
          } else if (Array.isArray(val)) {
            for (const el of val) {
              if (isOptionToken(el) && (!prop.optionKeys || !prop.optionKeys.has(el.$option))) {
                errors.push(
                  `database "${db.key}" view "${view.key}" filter: unknown option "${el.$option}" on "${prop.key}"`,
                );
              }
            }
          }
        }
      }
      if (cfg.sorts) {
        for (const s of cfg.sorts) {
          const prop = checkProp(s.propertyKey, 'sorts');
          if (prop && UNSORTABLE_PROPERTY_TYPES.has(prop.type)) {
            errors.push(`database "${db.key}" view "${view.key}" sorts: cannot sort on "${prop.type}"`);
          }
        }
      }
      if (cfg.groupBy) {
        const prop = checkProp(cfg.groupBy.propertyKey, 'groupBy');
        if (prop && !GROUPABLE_PROPERTY_TYPES.has(prop.type)) {
          errors.push(`database "${db.key}" view "${view.key}" groupBy: cannot group by "${prop.type}"`);
        }
      }
      if (view.type === 'board' && !cfg.groupBy) {
        errors.push(`database "${db.key}" view "${view.key}": board view requires groupBy`);
      }
      if (cfg.board?.cardProperties) {
        for (const pk of cfg.board.cardProperties) checkProp(pk, 'board.cardProperties');
      }
      if (view.type === 'timeline' && !cfg.timeline) {
        errors.push(`database "${db.key}" view "${view.key}": timeline view requires timeline config`);
      }
      if (cfg.timeline) {
        const sp = checkProp(cfg.timeline.startPropertyKey, 'timeline.startPropertyKey');
        if (sp && sp.type !== 'date') {
          errors.push(`database "${db.key}" view "${view.key}": timeline.startPropertyKey must be date`);
        }
        if (cfg.timeline.endPropertyKey) {
          const ep = checkProp(cfg.timeline.endPropertyKey, 'timeline.endPropertyKey');
          if (ep && ep.type !== 'date') {
            errors.push(`database "${db.key}" view "${view.key}": timeline.endPropertyKey must be date`);
          }
        }
      }
      if (view.type === 'calendar' && !cfg.calendar) {
        errors.push(`database "${db.key}" view "${view.key}": calendar view requires calendar config`);
      }
      if (cfg.calendar) {
        const dp = checkProp(cfg.calendar.datePropertyKey, 'calendar.datePropertyKey');
        if (dp && dp.type !== 'date') {
          errors.push(`database "${db.key}" view "${view.key}": calendar.datePropertyKey must be date`);
        }
      }
    }
  }

  // Validate inlineViews and rowPageBody after viewKeysByDb is populated.
  for (const db of def.databases) {
    const inlineKeys = new Set<string>();
    for (const iv of db.inlineViews ?? []) {
      if (inlineKeys.has(iv.key)) {
        errors.push(`database "${db.key}": duplicate inlineView key "${iv.key}"`);
      }
      inlineKeys.add(iv.key);

      const targetProps = propsByDb.get(iv.targetDb);
      if (!targetProps) {
        errors.push(`database "${db.key}" inlineView "${iv.key}": unknown targetDb "${iv.targetDb}"`);
        continue;
      }
      const relProp = targetProps.get(iv.propertyKey);
      if (!relProp || relProp.type !== 'relation' || relProp.relationTargetDb !== db.key) {
        errors.push(
          `database "${db.key}" inlineView "${iv.key}": property "${iv.propertyKey}" on "${iv.targetDb}" must be a relation targeting "${db.key}"`,
        );
      }
      if (iv.viewKey) {
        const targetViewKeys = viewKeysByDb.get(iv.targetDb);
        if (!targetViewKeys?.has(iv.viewKey)) {
          errors.push(
            `database "${db.key}" inlineView "${iv.key}": viewKey "${iv.viewKey}" does not exist on "${iv.targetDb}"`,
          );
        }
      }
    }

    for (const block of db.rowPageBody ?? []) {
      if (block.type === 'database_view' && !inlineKeys.has(block.inlineViewKey)) {
        errors.push(
          `database "${db.key}" rowPageBody: unknown inlineViewKey "${block.inlineViewKey}"`,
        );
      }
    }
  }

  // 5) Sample rows.
  if (def.sampleRows) {
    const sampleRowDbByKey = new Map<string, string>();
    for (const row of def.sampleRows) {
      if (sampleRowDbByKey.has(row.key)) {
        errors.push(`sampleRows: duplicate sample row key "${row.key}"`);
      }
      if (!dbByKey.has(row.db)) {
        errors.push(`sampleRow "${row.key}": unknown db "${row.db}"`);
      } else {
        sampleRowDbByKey.set(row.key, row.db);
      }
    }

    for (const row of def.sampleRows) {
      const propMap = propsByDb.get(row.db);
      if (!propMap) continue;
      for (const [pk, val] of Object.entries(row.values)) {
        const prop = propMap.get(pk);
        if (!prop) {
          errors.push(`sampleRow "${row.key}": unknown property "${pk}" on "${row.db}"`);
          continue;
        }
        if (isComputedPropertyType(prop.type)) {
          errors.push(`sampleRow "${row.key}": cannot set computed property "${pk}"`);
          continue;
        }
        if (isOptionToken(val)) {
          if (!prop.optionKeys?.has(val.$option)) {
            errors.push(`sampleRow "${row.key}"."${pk}": unknown option "${val.$option}"`);
          }
        } else if (val && typeof val === 'object' && '$options' in val && Array.isArray(val.$options)) {
          for (const ok of val.$options) {
            if (!prop.optionKeys?.has(ok)) {
              errors.push(`sampleRow "${row.key}"."${pk}": unknown option "${ok}"`);
            }
          }
        } else if (val && typeof val === 'object' && '$ref' in val && typeof val.$ref === 'string') {
          if (prop.type !== 'relation') {
            errors.push(`sampleRow "${row.key}"."${pk}": $ref only valid on relation property`);
          } else {
            const targetRowDb = sampleRowDbByKey.get(val.$ref);
            if (!targetRowDb) {
              errors.push(`sampleRow "${row.key}"."${pk}": unknown sampleRow ref "${val.$ref}"`);
            } else if (targetRowDb !== prop.relationTargetDb) {
              errors.push(
                `sampleRow "${row.key}"."${pk}": ref "${val.$ref}" belongs to "${targetRowDb}", expected "${prop.relationTargetDb}"`,
              );
            }
          }
        } else if (val && typeof val === 'object' && '$refs' in val && Array.isArray(val.$refs)) {
          if (prop.type !== 'relation') {
            errors.push(`sampleRow "${row.key}"."${pk}": $refs only valid on relation property`);
          } else {
            for (const rk of val.$refs) {
              const targetRowDb = sampleRowDbByKey.get(rk);
              if (!targetRowDb) {
                errors.push(`sampleRow "${row.key}"."${pk}": unknown sampleRow ref "${rk}"`);
              } else if (targetRowDb !== prop.relationTargetDb) {
                errors.push(
                  `sampleRow "${row.key}"."${pk}": ref "${rk}" belongs to "${targetRowDb}", expected "${prop.relationTargetDb}"`,
                );
              }
            }
          }
        }
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, template: def };
}
