import { z } from 'zod';

export const PROPERTY_TYPES = [
  'title',
  'text',
  'number',
  'select',
  'multi_select',
  'status',
  'date',
  'person',
  'checkbox',
  'url',
  'email',
  'phone',
  'files',
  'relation',
  'rollup',
  'formula',
  'autonumber',
  'created_time',
  'last_edited_time',
  'created_by',
  'last_edited_by',
] as const;

export type PropertyType = (typeof PROPERTY_TYPES)[number];

export const propertyTypeSchema = z.enum(PROPERTY_TYPES);

export const COMPUTED_PROPERTY_TYPES: ReadonlySet<PropertyType> = new Set<PropertyType>([
  'rollup',
  'formula',
  'autonumber',
  'created_time',
  'last_edited_time',
  'created_by',
  'last_edited_by',
]);

export const TEXT_LIKE_PROPERTY_TYPES: ReadonlySet<PropertyType> = new Set<PropertyType>([
  'text',
  'url',
  'email',
  'phone',
]);

export function isComputedPropertyType(type: PropertyType): boolean {
  return COMPUTED_PROPERTY_TYPES.has(type);
}

export function canChangePropertyType(from: PropertyType, to: PropertyType): boolean {
  if (from === to) return true;
  return TEXT_LIKE_PROPERTY_TYPES.has(from) && TEXT_LIKE_PROPERTY_TYPES.has(to);
}

export const SELECT_COLORS = [
  'default',
  'gray',
  'brown',
  'orange',
  'yellow',
  'green',
  'blue',
  'purple',
  'pink',
  'red',
] as const;
export type SelectColor = (typeof SELECT_COLORS)[number];
export const selectColorSchema = z.enum(SELECT_COLORS);

export const STATUS_GROUPS = ['not_started', 'in_progress', 'done'] as const;
export type StatusGroup = (typeof STATUS_GROUPS)[number];
export const statusGroupSchema = z.enum(STATUS_GROUPS);

export const NUMBER_FORMATS = ['number', 'percent', 'currency'] as const;
export type NumberFormat = (typeof NUMBER_FORMATS)[number];
export const numberFormatSchema = z.enum(NUMBER_FORMATS);

export const RELATION_LIMITS = ['many', 'one'] as const;
export type RelationLimit = (typeof RELATION_LIMITS)[number];
export const relationLimitSchema = z.enum(RELATION_LIMITS);

export const ROLLUP_FNS = [
  'count',
  'count_values',
  'percent_done',
  'percent_checked',
  'sum',
  'min',
  'max',
  'earliest',
  'latest',
  'show_unique',
] as const;
export type RollupFn = (typeof ROLLUP_FNS)[number];
export const rollupFnSchema = z.enum(ROLLUP_FNS);

export const selectOptionSchema = z
  .object({
    id: z.string().uuid(),
    name: z.string().trim().min(1).max(100),
    color: selectColorSchema.default('default'),
  })
  .strict();

export const statusOptionSchema = z
  .object({
    id: z.string().uuid(),
    name: z.string().trim().min(1).max(100),
    color: selectColorSchema.default('default'),
    group: statusGroupSchema,
  })
  .strict();

function uniqueOptionIds<T extends { id: string }>(options: T[]): boolean {
  const seen = new Set<string>();
  for (const opt of options) {
    if (seen.has(opt.id)) return false;
    seen.add(opt.id);
  }
  return true;
}

export const emptyConfigSchema = z.object({}).strict().default({});

export const numberConfigSchema = z
  .object({
    format: numberFormatSchema.default('number'),
    precision: z.number().int().min(0).max(6).optional(),
    currency: z.string().trim().min(1).max(8).optional(),
  })
  .strict()
  .default({ format: 'number' });

export const selectConfigSchema = z
  .object({
    options: z
      .array(selectOptionSchema)
      .max(200)
      .refine(uniqueOptionIds, { message: 'option ids must be unique' })
      .default([]),
  })
  .strict()
  .default({ options: [] });

export const multiSelectConfigSchema = selectConfigSchema;

export const statusConfigSchema = z
  .object({
    options: z
      .array(statusOptionSchema)
      .max(200)
      .refine(uniqueOptionIds, { message: 'option ids must be unique' })
      .default([]),
    groups: z
      .array(statusGroupSchema)
      .min(1)
      .max(3)
      .optional(),
  })
  .strict()
  .default({ options: [] });

export const dateConfigSchema = z
  .object({
    includeTime: z.boolean().default(false),
  })
  .strict()
  .default({ includeTime: false });

export const relationConfigSchema = z
  .object({
    targetDatabaseId: z.string().uuid(),
    backPropertyId: z.string().uuid().nullable().default(null),
    limit: relationLimitSchema.default('many'),
  })
  .strict();

export const rollupConfigSchema = z
  .object({
    relationPropertyId: z.string().uuid(),
    targetPropertyId: z.string().uuid().nullable().default(null),
    fn: rollupFnSchema,
  })
  .strict();

export const FORMULA_RESULT_TYPES = ['number', 'string', 'boolean', 'date', 'list'] as const;
export type FormulaResultType = (typeof FORMULA_RESULT_TYPES)[number];
export const formulaResultTypeSchema = z.enum(FORMULA_RESULT_TYPES);

export const formulaConfigSchema = z
  .object({
    expression: z.string().trim().min(1).max(2000),
    // Computed server-side from the expression's type; optional on input, always stored.
    resultType: formulaResultTypeSchema.optional(),
  })
  .strict();

export const autonumberConfigSchema = z
  .object({
    prefix: z.string().trim().min(0).max(12).optional(),
  })
  .strict()
  .default({});

export type NumberConfig = z.infer<typeof numberConfigSchema>;
export type SelectOption = z.infer<typeof selectOptionSchema>;
export type SelectConfig = z.infer<typeof selectConfigSchema>;
export type StatusOption = z.infer<typeof statusOptionSchema>;
export type StatusConfig = z.infer<typeof statusConfigSchema>;
export type DateConfig = z.infer<typeof dateConfigSchema>;
export type RelationConfig = z.infer<typeof relationConfigSchema>;
export type RollupConfig = z.infer<typeof rollupConfigSchema>;
export type FormulaConfig = z.infer<typeof formulaConfigSchema>;
export type AutonumberConfig = z.infer<typeof autonumberConfigSchema>;

export type PropertyConfig =
  | Record<string, never>
  | NumberConfig
  | SelectConfig
  | StatusConfig
  | DateConfig
  | RelationConfig
  | RollupConfig
  | FormulaConfig
  | AutonumberConfig;

export const propertyDefinitionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('title'), config: emptyConfigSchema }),
  z.object({ type: z.literal('text'), config: emptyConfigSchema }),
  z.object({ type: z.literal('number'), config: numberConfigSchema }),
  z.object({ type: z.literal('select'), config: selectConfigSchema }),
  z.object({ type: z.literal('multi_select'), config: multiSelectConfigSchema }),
  z.object({ type: z.literal('status'), config: statusConfigSchema }),
  z.object({ type: z.literal('date'), config: dateConfigSchema }),
  z.object({ type: z.literal('person'), config: emptyConfigSchema }),
  z.object({ type: z.literal('checkbox'), config: emptyConfigSchema }),
  z.object({ type: z.literal('url'), config: emptyConfigSchema }),
  z.object({ type: z.literal('email'), config: emptyConfigSchema }),
  z.object({ type: z.literal('phone'), config: emptyConfigSchema }),
  z.object({ type: z.literal('files'), config: emptyConfigSchema }),
  z.object({ type: z.literal('relation'), config: relationConfigSchema }),
  z.object({ type: z.literal('rollup'), config: rollupConfigSchema }),
  z.object({ type: z.literal('formula'), config: formulaConfigSchema }),
  z.object({ type: z.literal('autonumber'), config: autonumberConfigSchema }),
  z.object({ type: z.literal('created_time'), config: emptyConfigSchema }),
  z.object({ type: z.literal('last_edited_time'), config: emptyConfigSchema }),
  z.object({ type: z.literal('created_by'), config: emptyConfigSchema }),
  z.object({ type: z.literal('last_edited_by'), config: emptyConfigSchema }),
]);

export type PropertyDefinition = z.infer<typeof propertyDefinitionSchema>;

export function validatePropertyConfig(
  type: PropertyType,
  config: unknown,
): { ok: true; config: PropertyConfig } | { ok: false; error: string } {
  const parsed = propertyDefinitionSchema.safeParse({ type, config: config ?? {} });
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return { ok: false, error: first ? `${first.path.join('.')}: ${first.message}` : 'invalid property config' };
  }
  return { ok: true, config: parsed.data.config as PropertyConfig };
}
