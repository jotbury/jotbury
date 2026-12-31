import { z } from 'zod';
import { STORED_COLOR_NAMES, type StoredColorName } from '../editor-format.ts';
import { type PropertyType } from './property-types.ts';
import {
  ALLOWED_OPS_BY_TYPE,
  MAX_FILTER_CONDITIONS,
  MAX_FILTER_DEPTH,
  filterOpSchema,
  filterValueSchema,
  sortSpecSchema,
  type FilterLeaf,
  type FilterNode,
  type FilterOp,
  type FilterValue,
} from './schema.ts';
import { isIsoDay } from './values.ts';

export const VIEW_TYPES = ['table', 'board', 'timeline', 'calendar', 'list', 'gallery'] as const;
export type ViewType = (typeof VIEW_TYPES)[number];
export const viewTypeSchema = z.enum(VIEW_TYPES);

export const TIMELINE_ZOOMS = ['week', 'month', 'quarter'] as const;
export type TimelineZoom = (typeof TIMELINE_ZOOMS)[number];
export const timelineZoomSchema = z.enum(TIMELINE_ZOOMS);

export const GROUP_SORT_MODES = ['manual', 'asc', 'desc'] as const;
export type GroupSortMode = (typeof GROUP_SORT_MODES)[number];
export const groupSortModeSchema = z.enum(GROUP_SORT_MODES);

export const PEEK_MODES = ['side', 'centre'] as const;
export type PeekMode = (typeof PEEK_MODES)[number];
export const peekModeSchema = z.enum(PEEK_MODES);

export const FOOTER_KINDS = [
  'count',
  'count_values',
  'count_empty',
  'percent_empty',
  'percent_filled',
  'sum',
  'average',
  'min',
  'max',
  'earliest',
  'latest',
] as const;
export type FooterKind = (typeof FOOTER_KINDS)[number];
export const footerKindSchema = z.enum(FOOTER_KINDS);

// Property types that support view grouping in v1 (relation grouping is not supported in v1).
export const GROUPABLE_PROPERTY_TYPES: ReadonlySet<PropertyType> = new Set<PropertyType>([
  'select',
  'status',
  'person',
  'checkbox',
]);

// Property types that cannot be sorted in SQL (mirrors S11 compileSortItem).
export const UNSORTABLE_PROPERTY_TYPES: ReadonlySet<PropertyType> = new Set<PropertyType>([
  'rollup',
  'multi_select',
  'person',
  'files',
  'relation',
]);

export const ME_TOKEN_PROPERTY_TYPES: ReadonlySet<PropertyType> = new Set<PropertyType>([
  'person',
  'created_by',
  'last_edited_by',
]);

export const TODAY_TOKEN_PROPERTY_TYPES: ReadonlySet<PropertyType> = new Set<PropertyType>([
  'date',
  'created_time',
  'last_edited_time',
]);

export const TODAY_OFFSET_MIN_DAYS = -3650;
export const TODAY_OFFSET_MAX_DAYS = 3650;

export const meTokenSchema = z.object({ $me: z.literal(true) }).strict();
export type TodayToken = { $today: true; offsetDays?: number };
// A custom check on the raw input (strict keys, own properties only, integer offset in range): zod copies parsed values
// into a new object, so an object schema plus a refine would see an own `$today` even when the input only inherited it.
export const todayTokenSchema = z.custom<TodayToken>((v) => isTodayToken(v), { message: 'invalid $today token' });

export type MeToken = z.infer<typeof meTokenSchema>;

export function isMeToken(v: unknown): v is MeToken {
  return (
    typeof v === 'object' &&
    v !== null &&
    !Array.isArray(v) &&
    Object.keys(v).length === 1 &&
    (v as Record<string, unknown>).$me === true
  );
}

export function isTodayToken(v: unknown): v is TodayToken {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) {
    return false;
  }
  const obj = v as Record<string, unknown>;
  if (!Object.hasOwn(obj, '$today') || obj.$today !== true) {
    return false;
  }
  const keys = Object.keys(obj);
  if (keys.length === 1) {
    return true;
  }
  if (keys.length === 2 && Object.hasOwn(obj, 'offsetDays')) {
    const offset = obj.offsetDays;
    return (
      offset === undefined ||
      (typeof offset === 'number' &&
        Number.isInteger(offset) &&
        offset >= TODAY_OFFSET_MIN_DAYS &&
        offset <= TODAY_OFFSET_MAX_DAYS)
    );
  }
  return false;
}

export const viewFilterValueSchema = z.union([
  filterValueSchema,
  meTokenSchema,
  todayTokenSchema,
  z.array(z.union([z.string().max(1000), meTokenSchema])),
]);

/** Values in one condition of a filter that a client sends. A stored one can hold more, see storedViewConfigSchema. */
export const MAX_VIEW_FILTER_VALUES = 100;

export type ViewFilterValue = z.infer<typeof viewFilterValueSchema>;

export interface ViewFilterLeaf {
  propertyId: string;
  op: FilterOp;
  value?: ViewFilterValue;
}

export type ViewFilterNode =
  | ViewFilterLeaf
  | { and: ViewFilterNode[] }
  | { or: ViewFilterNode[] };

const viewFilterLeafSchema = z
  .object({
    propertyId: z.string().uuid(),
    op: filterOpSchema,
    value: viewFilterValueSchema.optional(),
  })
  .strict();

const rawViewFilterNodeSchema: z.ZodType<ViewFilterNode> = z.lazy(() =>
  z.union([
    viewFilterLeafSchema,
    z.object({ and: z.array(rawViewFilterNodeSchema).min(1).max(MAX_FILTER_CONDITIONS) }).strict(),
    z.object({ or: z.array(rawViewFilterNodeSchema).min(1).max(MAX_FILTER_CONDITIONS) }).strict(),
  ]),
);

function inspectViewFilterTree(node: ViewFilterNode, depth: number): { maxDepth: number; conditions: number } {
  if ('and' in node || 'or' in node) {
    const children = 'and' in node ? node.and : node.or;
    let maxDepth = depth;
    let conditions = 0;
    for (const child of children) {
      const sub = inspectViewFilterTree(child, depth + 1);
      if (sub.maxDepth > maxDepth) maxDepth = sub.maxDepth;
      conditions += sub.conditions;
    }
    return { maxDepth, conditions };
  }
  return { maxDepth: depth, conditions: 1 };
}

const storedViewFilterSchema = rawViewFilterNodeSchema.superRefine((node, ctx) => {
  const { maxDepth, conditions } = inspectViewFilterTree(node, 1);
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

export const viewFilterAstSchema = storedViewFilterSchema.superRefine((node, ctx) => {
  const leaves: ViewFilterLeaf[] = [];
  collectFilterLeaves(node, leaves);
  if (leaves.some((leaf) => Array.isArray(leaf.value) && leaf.value.length > MAX_VIEW_FILTER_VALUES)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `a filter condition cannot have more than ${MAX_VIEW_FILTER_VALUES} values`,
    });
  }
});

export const viewGroupBySchema = z
  .object({
    propertyId: z.string().uuid(),
    hideEmpty: z.boolean().optional(),
    sortGroups: groupSortModeSchema.optional(),
  })
  .strict();

export type ViewGroupBy = z.infer<typeof viewGroupBySchema>;

export const viewBoardConfigSchema = z
  .object({
    cardProperties: z.array(z.string().uuid()).max(20).optional(),
    colorColumns: z.boolean().optional(),
  })
  .strict();

export type ViewBoardConfig = z.infer<typeof viewBoardConfigSchema>;

export const viewTimelineConfigSchema = z
  .object({
    startPropertyId: z.string().uuid(),
    endPropertyId: z.string().uuid().nullable().optional(),
    zoom: timelineZoomSchema.default('month'),
  })
  .strict();

export type ViewTimelineConfig = z.infer<typeof viewTimelineConfigSchema>;

export const viewCalendarConfigSchema = z
  .object({
    datePropertyId: z.string().uuid(),
    showWeekends: z.boolean().default(true),
  })
  .strict();

export type ViewCalendarConfig = z.infer<typeof viewCalendarConfigSchema>;

export const MAX_COLOR_RULES = 20;
export const COLOR_RULE_TARGETS = ['row', 'property'] as const;

/** One rule of conditional colour (color-rules.ts): which rows, which colour, and the entire row or the cell of the condition. */
export const colorRuleSchema = z
  .object({
    when: viewFilterLeafSchema.refine((leaf) => !Array.isArray(leaf.value) || leaf.value.length <= MAX_VIEW_FILTER_VALUES, {
      message: `a color rule cannot have more than ${MAX_VIEW_FILTER_VALUES} values`,
    }),
    color: z.enum(STORED_COLOR_NAMES as [StoredColorName, ...StoredColorName[]]),
    target: z.enum(COLOR_RULE_TARGETS).default('row'),
  })
  .strict();
export type ColorRule = z.infer<typeof colorRuleSchema>;

/**
 * Whether a color rule on this type of property may ask this. Not for certain rows of a relation: everybody who opens the
 * view gets its rules, and would get the ids of rows that they cannot read (for filters see view-filters.ts in the API).
 */
export const colorRuleFits = (type: PropertyType, op: FilterOp): boolean =>
  type !== 'relation' || op === 'is_empty' || op === 'is_not_empty';

const viewConfigObject = z
  .object({
    v: z.literal(1).default(1),
    visibleProperties: z.array(z.string().uuid()).max(200).optional(),
    propertyOrder: z.array(z.string().uuid()).max(200).optional(),
    propertyWidths: z.record(z.string().uuid(), z.number().int().min(40).max(1200)).optional(),
    frozenColumns: z.number().int().min(0).max(5).optional(),
    wrapCells: z.boolean().optional(),
    peekMode: peekModeSchema.optional(),
    footers: z.record(z.string().uuid(), footerKindSchema).optional(),
    filter: viewFilterAstSchema.nullable().optional(),
    sorts: sortSpecSchema.optional(),
    groupBy: viewGroupBySchema.nullable().optional(),
    board: viewBoardConfigSchema.optional(),
    timeline: viewTimelineConfigSchema.optional(),
    calendar: viewCalendarConfigSchema.optional(),
    /** The highest rule that is met wins. */
    colorRules: z.array(colorRuleSchema).max(MAX_COLOR_RULES).optional(),
  })
  .strict();
export const viewConfigSchema = viewConfigObject.default({ v: 1 });

export type ViewConfig = z.infer<typeof viewConfigSchema>;

/**
 * The settings of a view as they are stored. A condition on a relation holds the row ids of everybody who saved it, also
 * those that the others cannot read and were never told about, so it can be longer than what one of them may send.
 */
export const storedViewConfigSchema = viewConfigObject.extend({ filter: storedViewFilterSchema.nullable().optional() }).default({ v: 1 });

/**
 * What one person has changed in the filter and the sorts of a view without saving it: only for what they read now, never
 * stored. A part that is left out is as it is saved; `filter: null` is no filter. Only from somebody who may change the view.
 */
export const unsavedViewSchema = z
  .object({
    filter: viewFilterAstSchema.nullable().optional(),
    sorts: sortSpecSchema.optional(),
  })
  .strict();
export type UnsavedView = z.infer<typeof unsavedViewSchema>;

export const MAX_FOOTER_REQUEST_ENTRIES = 50;

export const computeFootersSchema = z
  .object({
    viewId: z.string().uuid().optional(),
    unsaved: unsavedViewSchema.optional(),
    footers: z
      .record(z.string().uuid(), footerKindSchema)
      .refine((rec) => Object.keys(rec).length <= MAX_FOOTER_REQUEST_ENTRIES, {
        message: `footers cannot exceed ${MAX_FOOTER_REQUEST_ENTRIES} entries`,
      }),
  })
  .strict()
  .refine((input) => !input.unsaved || input.viewId !== undefined, { message: 'unsaved needs a viewId' });

export const createViewSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    type: viewTypeSchema,
    config: viewConfigSchema.optional(),
  })
  .strict();

export const updateViewSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    type: viewTypeSchema.optional(),
    // No default here: a default would turn a rename into "rename and reset filters, sorts and grouping".
    config: viewConfigSchema.removeDefault().optional(),
    /** Only these settings; the others stay as they are stored by now. */
    merge: viewConfigObject.omit({ v: true }).optional(),
  })
  .strict();

export const reorderViewsSchema = z.union([
  z
    .object({
      viewId: z.string().uuid(),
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

const sortToRemove = { pageId: z.string().uuid(), sorts: sortSpecSchema, unsaved: unsavedViewSchema.optional() };

/**
 * "Remove the sort", after the row `pageId` was dropped in a sorted view: directly below the row `beforeId`, or above
 * `afterId`. `sorts` is what the person was asked about; when the view has another one by now, nothing is changed. With
 * `unsaved` the rows are put in the order this person sees, and the view itself stays as it is saved.
 */
export const removeSortSchema = z.union([
  z.object({ ...sortToRemove, beforeId: z.string().uuid() }).strict(),
  z.object({ ...sortToRemove, afterId: z.string().uuid() }).strict(),
]);
export type RemoveSortInput = z.infer<typeof removeSortSchema>;

export interface ViewPropertySummary {
  id: string;
  type: PropertyType;
}

function collectFilterLeaves(node: ViewFilterNode, out: ViewFilterLeaf[]): void {
  if ('and' in node) {
    for (const c of node.and) collectFilterLeaves(c, out);
    return;
  }
  if ('or' in node) {
    for (const c of node.or) collectFilterLeaves(c, out);
    return;
  }
  out.push(node);
}

function valueContainsMeToken(val: ViewFilterValue | undefined): boolean {
  if (isMeToken(val)) return true;
  if (Array.isArray(val)) return val.some((el) => isMeToken(el));
  return false;
}

// Array values only hold strings and $me tokens (viewFilterValueSchema), so a $today token can only
// be the whole value.
function valueContainsTodayToken(val: ViewFilterValue | undefined): boolean {
  return isTodayToken(val);
}

export function isDateCapableProperty(p: { type: string; config?: unknown }): boolean {
  if (p.type === 'date') return true;
  if (p.type === 'formula') {
    return (p.config as { resultType?: string } | undefined)?.resultType === 'date';
  }
  return false;
}

export function validateViewConfig(
  viewType: ViewType,
  rawConfig: unknown,
  properties: readonly ViewPropertySummary[],
  schema: typeof viewConfigSchema | typeof storedViewConfigSchema = viewConfigSchema,
): { ok: true; config: ViewConfig } | { ok: false; error: string } {
  const parsed = schema.safeParse(rawConfig ?? { v: 1 });
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return { ok: false, error: first ? `${first.path.join('.')}: ${first.message}` : 'invalid view config' };
  }
  const cfg = parsed.data;
  const byId = new Map<string, ViewPropertySummary>(properties.map((p) => [p.id, p]));

  const requireProp = (id: string, context: string): ViewPropertySummary | null => {
    const p = byId.get(id);
    if (!p) return null;
    void context;
    return p;
  };

  if (cfg.visibleProperties) {
    for (const id of cfg.visibleProperties) {
      if (!requireProp(id, 'visibleProperties')) {
        return { ok: false, error: `visibleProperties references unknown property "${id}"` };
      }
    }
  }

  if (cfg.propertyOrder) {
    for (const id of cfg.propertyOrder) {
      if (!requireProp(id, 'propertyOrder')) {
        return { ok: false, error: `propertyOrder references unknown property "${id}"` };
      }
    }
  }

  if (cfg.propertyWidths) {
    for (const id of Object.keys(cfg.propertyWidths)) {
      if (!requireProp(id, 'propertyWidths')) {
        return { ok: false, error: `propertyWidths references unknown property "${id}"` };
      }
    }
  }

  if (cfg.footers) {
    for (const id of Object.keys(cfg.footers)) {
      if (!requireProp(id, 'footers')) {
        return { ok: false, error: `footers references unknown property "${id}"` };
      }
    }
  }

  if (cfg.filter) {
    const leaves: ViewFilterLeaf[] = [];
    collectFilterLeaves(cfg.filter, leaves);
    for (const leaf of leaves) {
      const prop = byId.get(leaf.propertyId);
      if (!prop) {
        return { ok: false, error: `filter references unknown property "${leaf.propertyId}"` };
      }
      const allowed = ALLOWED_OPS_BY_TYPE[prop.type];
      if (!allowed.includes(leaf.op)) {
        return { ok: false, error: `filter operator "${leaf.op}" is not allowed for property type "${prop.type}"` };
      }
      if (valueContainsMeToken(leaf.value) && !ME_TOKEN_PROPERTY_TYPES.has(prop.type)) {
        return { ok: false, error: `$me token is only valid on person or user properties, not "${prop.type}"` };
      }
      if (valueContainsTodayToken(leaf.value) && !TODAY_TOKEN_PROPERTY_TYPES.has(prop.type)) {
        return { ok: false, error: `$today token is only valid on date or timestamp properties, not "${prop.type}"` };
      }
    }
  }

  if (cfg.sorts) {
    for (const s of cfg.sorts) {
      const prop = byId.get(s.propertyId);
      if (!prop) {
        return { ok: false, error: `sorts references unknown property "${s.propertyId}"` };
      }
      if (UNSORTABLE_PROPERTY_TYPES.has(prop.type)) {
        return { ok: false, error: `cannot sort on property type "${prop.type}"` };
      }
    }
  }

  if (cfg.groupBy) {
    const prop = byId.get(cfg.groupBy.propertyId);
    if (!prop) {
      return { ok: false, error: `groupBy references unknown property "${cfg.groupBy.propertyId}"` };
    }
    if (!GROUPABLE_PROPERTY_TYPES.has(prop.type)) {
      return { ok: false, error: `groupBy is not supported for property type "${prop.type}"` };
    }
  }

  if (viewType === 'board' && !cfg.groupBy) {
    return { ok: false, error: 'board view requires groupBy' };
  }

  if (cfg.board?.cardProperties) {
    for (const id of cfg.board.cardProperties) {
      if (!byId.has(id)) {
        return { ok: false, error: `board.cardProperties references unknown property "${id}"` };
      }
    }
  }

  if (viewType === 'timeline' && !cfg.timeline) {
    return { ok: false, error: 'timeline view requires timeline.startPropertyId' };
  }
  if (cfg.timeline) {
    const startProp = byId.get(cfg.timeline.startPropertyId);
    if (!startProp) {
      return { ok: false, error: `timeline.startPropertyId references unknown property "${cfg.timeline.startPropertyId}"` };
    }
    if (!isDateCapableProperty(startProp)) {
      return { ok: false, error: `timeline.startPropertyId must be a date property, got "${startProp.type}"` };
    }
    if (cfg.timeline.endPropertyId) {
      const endProp = byId.get(cfg.timeline.endPropertyId);
      if (!endProp) {
        return { ok: false, error: `timeline.endPropertyId references unknown property "${cfg.timeline.endPropertyId}"` };
      }
      if (!isDateCapableProperty(endProp)) {
        return { ok: false, error: `timeline.endPropertyId must be a date property, got "${endProp.type}"` };
      }
    }
  }

  if (viewType === 'calendar' && !cfg.calendar) {
    return { ok: false, error: 'calendar view requires calendar.datePropertyId' };
  }
  if (cfg.calendar) {
    const dateProp = byId.get(cfg.calendar.datePropertyId);
    if (!dateProp) {
      return { ok: false, error: `calendar.datePropertyId references unknown property "${cfg.calendar.datePropertyId}"` };
    }
    if (!isDateCapableProperty(dateProp)) {
      return { ok: false, error: `calendar.datePropertyId must be a date property, got "${dateProp.type}"` };
    }
  }

  // A rule may outlive its property, or the property its type: it colors nothing then, and must not keep the other
  // settings of the view from being saved.
  for (const { when } of cfg.colorRules ?? []) {
    const type = byId.get(when.propertyId)?.type;
    if (type && !colorRuleFits(type, when.op)) {
      return { ok: false, error: `a color rule on a relation can only ask whether it is empty, not "${when.op}"` };
    }
  }

  return { ok: true, config: cfg };
}

/** Collect all unique property IDs referenced by a view config (safe for audit metadata). */
export function collectViewReferencedPropertyIds(cfg: ViewConfig): string[] {
  const ids = new Set<string>();
  if (cfg.visibleProperties) for (const id of cfg.visibleProperties) ids.add(id);
  if (cfg.propertyOrder) for (const id of cfg.propertyOrder) ids.add(id);
  if (cfg.propertyWidths) for (const id of Object.keys(cfg.propertyWidths)) ids.add(id);
  if (cfg.footers) for (const id of Object.keys(cfg.footers)) ids.add(id);
  if (cfg.filter) {
    const leaves: ViewFilterLeaf[] = [];
    collectFilterLeaves(cfg.filter, leaves);
    for (const l of leaves) ids.add(l.propertyId);
  }
  if (cfg.sorts) for (const s of cfg.sorts) ids.add(s.propertyId);
  if (cfg.groupBy) ids.add(cfg.groupBy.propertyId);
  if (cfg.board?.cardProperties) for (const id of cfg.board.cardProperties) ids.add(id);
  if (cfg.timeline) {
    ids.add(cfg.timeline.startPropertyId);
    if (cfg.timeline.endPropertyId) ids.add(cfg.timeline.endPropertyId);
  }
  if (cfg.calendar) ids.add(cfg.calendar.datePropertyId);
  for (const rule of cfg.colorRules ?? []) ids.add(rule.when.propertyId);
  return [...ids];
}

export interface FilterResolveContext {
  userId: string;
  today: string; // YYYY-MM-DD, where the person is
  /** The moment a day begins where the person is, for columns that hold moments. */
  startOfDay: (day: string) => string;
}

function shiftUtcDate(dateStr: string, offsetDays: number): string {
  if (offsetDays === 0) return dateStr;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!match) {
    throw new Error(`Invalid UTC date string: "${dateStr}"`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const d = new Date(Date.UTC(2000, 0, 1));
  d.setUTCFullYear(year, month - 1, day + offsetDays);
  const resYear = d.getUTCFullYear();
  if (resYear < 1) return '0001-01-01';
  if (resYear > 9999) return '9999-12-31';
  const yyyy = String(resYear).padStart(4, '0');
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function resolveLeafValue(
  leaf: ViewFilterLeaf,
  propType: PropertyType | undefined,
  ctx: FilterResolveContext,
): FilterValue | undefined {
  const val = leaf.value;
  if (val === undefined) return undefined;

  if (isMeToken(val)) {
    if (propType === 'person' || leaf.op === 'has_any' || leaf.op === 'has_none' || leaf.op === 'in') {
      return [ctx.userId];
    }
    return ctx.userId;
  }

  if (isTodayToken(val)) {
    return shiftUtcDate(ctx.today, val.offsetDays ?? 0);
  }

  if (Array.isArray(val)) {
    return val.map((el) => (isMeToken(el) ? ctx.userId : el));
  }

  return val;
}

/** "Created" and "last edited" hold moments, so a day in their filter is all of that day, from when it begins until the next one does. */
function wholeDay({ propertyId, op }: ViewFilterLeaf, day: string, startOfDay: FilterResolveContext['startOfDay']): FilterNode | undefined {
  const begins = (is: FilterOp): FilterLeaf => ({ propertyId, op: is, value: startOfDay(day) });
  const over = (is: FilterOp): FilterLeaf => ({ propertyId, op: is, value: startOfDay(shiftUtcDate(day, 1)) });
  switch (op) {
    case 'before':
    case 'on_or_after':
      return begins(op);
    case 'on_or_before':
      return over('before');
    case 'after':
      return over('on_or_after');
    case 'eq':
      return { and: [begins('on_or_after'), over('before')] };
    case 'ne':
      return { or: [begins('before'), over('on_or_after')] };
    default:
      return undefined; // "is empty" asks for no day
  }
}

/**
 * Resolve dynamic tokens (`{"$me": true}`, `{"$today": true}`) in a view filter AST
 * into concrete values accepted by the S11 rows query.
 */
export function resolveViewFilter(
  node: ViewFilterNode | null | undefined,
  ctx: FilterResolveContext,
  propertiesById: ReadonlyMap<string, { type: PropertyType }>,
): FilterNode | undefined {
  if (!node) return undefined;
  if ('and' in node) {
    return {
      and: node.and.map((c) => resolveViewFilter(c, ctx, propertiesById)!),
    };
  }
  if ('or' in node) {
    return {
      or: node.or.map((c) => resolveViewFilter(c, ctx, propertiesById)!),
    };
  }
  const prop = propertiesById.get(node.propertyId);
  const resolvedValue = resolveLeafValue(node, prop?.type, ctx);
  if ((prop?.type === 'created_time' || prop?.type === 'last_edited_time') && typeof resolvedValue === 'string' && isIsoDay(resolvedValue)) {
    const range = wholeDay(node, resolvedValue, ctx.startOfDay);
    if (range) return range;
  }
  const out: FilterLeaf = {
    propertyId: node.propertyId,
    op: node.op,
    ...(resolvedValue !== undefined ? { value: resolvedValue } : {}),
  };
  return out;
}
