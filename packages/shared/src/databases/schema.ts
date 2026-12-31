import { z } from 'zod';
import { propertyTypeSchema, type PropertyType } from './property-types.ts';

export const MAX_FILTER_DEPTH = 4;
export const MAX_FILTER_CONDITIONS = 20;
export const MAX_SORT_FIELDS = 3;
export const MAX_ROWS_LIMIT = 200;
/** Longest text the search box of a database takes. */
export const MAX_ROW_SEARCH_LENGTH = 200;
/** How many rows can be asked for by id at a time (they are in the address, which has to stay short). */
export const MAX_ROWS_BY_ID = 100;
/** Row ids in the address of a request, with a comma between them. */
export const rowIdListSchema = z
  .string()
  .max(MAX_ROWS_BY_ID * 37) // the length of an id and its comma
  .transform((text) => text.split(','))
  .pipe(z.array(z.string().uuid()));
export const DEFAULT_ROWS_LIMIT = 50;
export const MAX_IDEMPOTENCY_KEY_LENGTH = 64;

export const FILTER_OPS = [
  'eq',
  'ne',
  'contains',
  'is_empty',
  'is_not_empty',
  'gt',
  'gte',
  'lt',
  'lte',
  'before',
  'after',
  'on_or_before',
  'on_or_after',
  'in',
  'has_any',
  'has_none',
] as const;

export type FilterOp = (typeof FILTER_OPS)[number];
export const filterOpSchema = z.enum(FILTER_OPS);

export const ALLOWED_OPS_BY_TYPE: Record<PropertyType, readonly FilterOp[]> = {
  title: ['eq', 'ne', 'contains', 'is_empty', 'is_not_empty'],
  text: ['eq', 'ne', 'contains', 'is_empty', 'is_not_empty'],
  url: ['eq', 'ne', 'contains', 'is_empty', 'is_not_empty'],
  email: ['eq', 'ne', 'contains', 'is_empty', 'is_not_empty'],
  phone: ['eq', 'ne', 'contains', 'is_empty', 'is_not_empty'],
  number: ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'is_empty', 'is_not_empty'],
  select: ['eq', 'ne', 'in', 'is_empty', 'is_not_empty'],
  status: ['eq', 'ne', 'in', 'is_empty', 'is_not_empty'],
  multi_select: ['has_any', 'has_none', 'is_empty', 'is_not_empty'],
  person: ['has_any', 'has_none', 'is_empty', 'is_not_empty'],
  files: ['is_empty', 'is_not_empty'],
  relation: ['has_any', 'has_none', 'is_empty', 'is_not_empty'],
  checkbox: ['eq', 'ne'],
  // Formula: superset of the ops its result type supports; the server narrows by config.resultType.
  formula: ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'contains', 'before', 'after', 'on_or_before', 'on_or_after', 'is_empty', 'is_not_empty'],
  date: ['eq', 'ne', 'before', 'after', 'on_or_before', 'on_or_after', 'is_empty', 'is_not_empty'],
  created_time: ['eq', 'ne', 'before', 'after', 'on_or_before', 'on_or_after', 'is_empty', 'is_not_empty'],
  last_edited_time: ['eq', 'ne', 'before', 'after', 'on_or_before', 'on_or_after', 'is_empty', 'is_not_empty'],
  created_by: ['eq', 'ne', 'in', 'is_empty', 'is_not_empty'],
  last_edited_by: ['eq', 'ne', 'in', 'is_empty', 'is_not_empty'],
  rollup: [],
  autonumber: ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'is_empty', 'is_not_empty'],
};

// Strictly scalar or array-of-strings values so every filter parameter binds safely to SQL.
export const filterValueSchema = z.union([
  z.string().max(1000),
  z.number().finite(),
  z.boolean(),
  z.null(),
  z.array(z.string().max(1000)).max(100),
]);

export type FilterValue = z.infer<typeof filterValueSchema>;

export interface FilterLeaf {
  propertyId: string;
  op: FilterOp;
  value?: FilterValue;
}

export type FilterNode =
  | FilterLeaf
  | { and: FilterNode[] }
  | { or: FilterNode[] };

const filterLeafSchema = z
  .object({
    propertyId: z.string().uuid(),
    op: filterOpSchema,
    value: filterValueSchema.optional(),
  })
  .strict();

const rawFilterNodeSchema: z.ZodType<FilterNode> = z.lazy(() =>
  z.union([
    filterLeafSchema,
    z.object({ and: z.array(rawFilterNodeSchema).min(1).max(MAX_FILTER_CONDITIONS) }).strict(),
    z.object({ or: z.array(rawFilterNodeSchema).min(1).max(MAX_FILTER_CONDITIONS) }).strict(),
  ]),
);

function inspectFilterTree(node: FilterNode, depth: number): { maxDepth: number; conditions: number } {
  if ('and' in node || 'or' in node) {
    const children = 'and' in node ? node.and : node.or;
    let maxDepth = depth;
    let conditions = 0;
    for (const child of children) {
      const sub = inspectFilterTree(child, depth + 1);
      if (sub.maxDepth > maxDepth) maxDepth = sub.maxDepth;
      conditions += sub.conditions;
    }
    return { maxDepth, conditions };
  }
  return { maxDepth: depth, conditions: 1 };
}

export const filterAstSchema = rawFilterNodeSchema.superRefine((node, ctx) => {
  const { maxDepth, conditions } = inspectFilterTree(node, 1);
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

export const sortItemSchema = z
  .object({
    propertyId: z.string().uuid(),
    direction: z.enum(['asc', 'desc']).default('asc'),
  })
  .strict();

export const sortSpecSchema = z.array(sortItemSchema).max(MAX_SORT_FIELDS);
export type SortItem = z.infer<typeof sortItemSchema>;

export const createDatabaseSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    icon: z.string().max(16).nullable().optional(),
    description: z.string().max(2000).nullable().optional(),
    parentId: z.string().uuid().nullable().optional(),
  })
  .strict();

export const updateDatabaseSchema = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    icon: z.string().max(16).nullable().optional(),
    description: z.string().max(2000).nullable().optional(),
  })
  .strict();

export const createPropertySchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    type: propertyTypeSchema,
    config: z.record(z.string(), z.unknown()).optional(),
    createBack: z.boolean().optional(),
    backName: z.string().trim().min(1).max(100).optional(),
  })
  .strict();

export const updatePropertySchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    type: propertyTypeSchema.optional(),
    config: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export const reorderPropertiesSchema = z.union([
  z
    .object({
      propertyId: z.string().uuid(),
      beforeId: z.string().uuid().nullable().optional(),
      afterId: z.string().uuid().nullable().optional(),
    })
    .strict(),
  z
    .object({
      orderedIds: z.array(z.string().uuid()).min(1).max(200),
    })
    .strict(),
]);

export const createRowSchema = z
  .object({
    title: z.string().max(500).optional(),
    icon: z.string().max(16).nullable().optional(),
    values: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export const updateRowSchema = z
  .object({
    title: z.string().max(500).optional(),
    icon: z.string().max(16).nullable().optional(),
    values: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export const bulkUpdateRowsSchema = z
  .object({
    pageIds: z
      .array(z.string().uuid())
      .min(1)
      .max(100)
      .refine((ids) => new Set(ids).size === ids.length, {
        message: 'pageIds must be unique',
      }),
    values: z.record(z.string(), z.unknown()),
  })
  .strict();

export const reorderRowsSchema = z.union([
  z
    .object({
      pageId: z.string().uuid(),
      beforeId: z.string().uuid().nullable().optional(),
      afterId: z.string().uuid().nullable().optional(),
    })
    .strict(),
  z
    .object({
      // Browser tabs opened before 2026-12-22 send every row they have loaded; the request body limit (1 MB) comes next.
      orderedIds: z.array(z.string().uuid()).min(1).max(20_000),
    })
    .strict(),
]);

export const idempotencyKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_IDEMPOTENCY_KEY_LENGTH);
