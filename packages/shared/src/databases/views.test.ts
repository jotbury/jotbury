import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FOOTER_KINDS,
  MAX_VIEW_FILTER_VALUES,
  collectViewReferencedPropertyIds,
  computeFootersSchema,
  footerKindSchema,
  isTodayToken,
  resolveViewFilter,
  storedViewConfigSchema,
  todayTokenSchema,
  unsavedViewSchema,
  validateViewConfig,
  viewConfigSchema,
  type ViewFilterValue,
  type ViewPropertySummary,
  updateViewSchema,
} from './views.ts';
import type { FilterOp } from './schema.ts';

const P_TITLE = '11111111-1111-4111-8111-111111111111';
const P_STATUS = '22222222-2222-4222-8222-222222222222';
const P_SELECT = '33333333-3333-4333-8333-333333333333';
const P_PERSON = '44444444-4444-4444-8444-444444444444';
const P_DATE = '55555555-5555-4555-8555-555555555555';
const P_CHECKBOX = '66666666-6666-4666-8666-666666666666';
const P_RELATION = '77777777-7777-4777-8777-777777777777';
const P_TEXT = '88888888-8888-4888-8888-888888888888';
const P_MISSING = '99999999-9999-4999-8999-999999999999';

const PROPS: ViewPropertySummary[] = [
  { id: P_TITLE, type: 'title' },
  { id: P_STATUS, type: 'status' },
  { id: P_SELECT, type: 'select' },
  { id: P_PERSON, type: 'person' },
  { id: P_DATE, type: 'date' },
  { id: P_CHECKBOX, type: 'checkbox' },
  { id: P_RELATION, type: 'relation' },
  { id: P_TEXT, type: 'text' },
];

/** For the filters without a column that holds moments. */
const startOfDay = (day: string) => `${day}T00:00:00.000Z`;

test('validateViewConfig accepts valid table, board, timeline, and calendar configs', () => {
  const table = validateViewConfig(
    'table',
    {
      v: 1,
      visibleProperties: [P_TITLE, P_STATUS, P_DATE],
      propertyOrder: [P_TITLE, P_STATUS, P_DATE],
      propertyWidths: { [P_TITLE]: 240 },
      filter: {
        and: [
          { propertyId: P_PERSON, op: 'has_any', value: { $me: true } },
          { propertyId: P_DATE, op: 'before', value: { $today: true } },
        ],
      },
      sorts: [{ propertyId: P_DATE, direction: 'asc' }],
      peekMode: 'centre',
    },
    PROPS,
  );
  assert.equal(table.ok, true);
  if (table.ok) {
    assert.equal(table.config.peekMode, 'centre');
  }

  const badPeek = validateViewConfig(
    'table',
    {
      v: 1,
      peekMode: 'drawer',
    },
    PROPS,
  );
  assert.equal(badPeek.ok, false);

  const board = validateViewConfig(
    'board',
    {
      v: 1,
      groupBy: { propertyId: P_STATUS, hideEmpty: false },
      board: { cardProperties: [P_SELECT, P_DATE], colorColumns: true },
    },
    PROPS,
  );
  assert.equal(board.ok, true);

  const timeline = validateViewConfig(
    'timeline',
    {
      v: 1,
      timeline: { startPropertyId: P_DATE, zoom: 'month' },
    },
    PROPS,
  );
  assert.equal(timeline.ok, true);

  const calendar = validateViewConfig(
    'calendar',
    {
      v: 1,
      calendar: { datePropertyId: P_DATE, showWeekends: false },
    },
    PROPS,
  );
  assert.equal(calendar.ok, true);
});

test('validateViewConfig rejects bad references, wrong property types, and missing required view fields', () => {
  const cases: Array<{ label: string; type: 'table' | 'board' | 'timeline' | 'calendar'; config: unknown }> = [
    { label: 'unknown visibleProperty', type: 'table', config: { v: 1, visibleProperties: [P_MISSING] } },
    { label: 'unknown propertyOrder', type: 'table', config: { v: 1, propertyOrder: [P_MISSING] } },
    { label: 'unknown propertyWidths', type: 'table', config: { v: 1, propertyWidths: { [P_MISSING]: 100 } } },
    { label: 'unknown filter property', type: 'table', config: { v: 1, filter: { propertyId: P_MISSING, op: 'eq', value: 'x' } } },
    { label: 'unknown sort property', type: 'table', config: { v: 1, sorts: [{ propertyId: P_MISSING, direction: 'asc' }] } },
    { label: 'unsortable relation property', type: 'table', config: { v: 1, sorts: [{ propertyId: P_RELATION, direction: 'asc' }] } },
    { label: 'too many sorts (> 3)', type: 'table', config: { v: 1, sorts: [
      { propertyId: P_TITLE, direction: 'asc' },
      { propertyId: P_STATUS, direction: 'asc' },
      { propertyId: P_SELECT, direction: 'asc' },
      { propertyId: P_DATE, direction: 'asc' },
    ] } },
    { label: 'board missing groupBy', type: 'board', config: { v: 1 } },
    { label: 'groupBy on relation (not supported in v1)', type: 'board', config: { v: 1, groupBy: { propertyId: P_RELATION } } },
    { label: 'groupBy on text', type: 'table', config: { v: 1, groupBy: { propertyId: P_TEXT } } },
    { label: 'groupBy on date', type: 'table', config: { v: 1, groupBy: { propertyId: P_DATE } } },
    { label: 'timeline missing config', type: 'timeline', config: { v: 1 } },
    { label: 'timeline non-date start', type: 'timeline', config: { v: 1, timeline: { startPropertyId: P_TEXT, zoom: 'week' } } },
    { label: 'timeline non-date end', type: 'timeline', config: { v: 1, timeline: { startPropertyId: P_DATE, endPropertyId: P_TEXT, zoom: 'week' } } },
    { label: 'calendar missing config', type: 'calendar', config: { v: 1 } },
    { label: 'calendar non-date property', type: 'calendar', config: { v: 1, calendar: { datePropertyId: P_STATUS } } },
    { label: 'operator not allowed for the property type', type: 'table', config: { v: 1, filter: { propertyId: P_CHECKBOX, op: 'contains', value: 'x' } } },
    { label: '$me on non-person property', type: 'table', config: { v: 1, filter: { propertyId: P_TEXT, op: 'eq', value: { $me: true } } } },
    { label: '$today on non-date property', type: 'table', config: { v: 1, filter: { propertyId: P_TEXT, op: 'eq', value: { $today: true } } } },
    { label: '$today with offsetDays on non-date property', type: 'table', config: { v: 1, filter: { propertyId: P_TEXT, op: 'eq', value: { $today: true, offsetDays: -7 } } } },
    { label: 'unsupported config version', type: 'table', config: { v: 2 } },
  ];

  for (const c of cases) {
    const res = validateViewConfig(c.type, c.config, PROPS);
    assert.equal(res.ok, false, `expected invalid for case: ${c.label}`);
  }
});

test('resolveViewFilter resolves $me and $today tokens for different callers', () => {
  const propMap = new Map(PROPS.map((p) => [p.id, p]));
  const filter = {
    and: [
      { propertyId: P_PERSON, op: 'has_any' as const, value: { $me: true as const } },
      { propertyId: P_DATE, op: 'before' as const, value: { $today: true as const } },
    ],
  };

  const userA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const userB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

  const resolvedA = resolveViewFilter(filter, { userId: userA, today: '2026-11-20', startOfDay }, propMap);
  const resolvedB = resolveViewFilter(filter, { userId: userB, today: '2026-11-21', startOfDay }, propMap);

  assert.deepEqual(resolvedA, {
    and: [
      { propertyId: P_PERSON, op: 'has_any', value: [userA] },
      { propertyId: P_DATE, op: 'before', value: '2026-11-20' },
    ],
  });
  assert.deepEqual(resolvedB, {
    and: [
      { propertyId: P_PERSON, op: 'has_any', value: [userB] },
      { propertyId: P_DATE, op: 'before', value: '2026-11-21' },
    ],
  });
});

test('collectViewReferencedPropertyIds returns deduplicated referenced property IDs only', () => {
  const res = validateViewConfig(
    'board',
    {
      v: 1,
      visibleProperties: [P_TITLE, P_STATUS],
      groupBy: { propertyId: P_STATUS },
      sorts: [{ propertyId: P_DATE, direction: 'desc' }],
    },
    PROPS,
  );
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const ids = collectViewReferencedPropertyIds(res.config).sort();
  assert.deepEqual(ids, [P_TITLE, P_STATUS, P_DATE].sort());
});

test('todayTokenSchema and isTodayToken validate $today tokens with optional offsetDays', () => {
  const validTokens: unknown[] = [
    { $today: true },
    { $today: true, offsetDays: 0 },
    { $today: true, offsetDays: -7 },
    { $today: true, offsetDays: 30 },
    { $today: true, offsetDays: 3650 },
    { $today: true, offsetDays: -3650 },
  ];

  for (const token of validTokens) {
    assert.equal(todayTokenSchema.safeParse(token).success, true, `expected schema to accept ${JSON.stringify(token)}`);
    assert.equal(isTodayToken(token), true, `expected isTodayToken to accept ${JSON.stringify(token)}`);
  }

  const invalidTokens: unknown[] = [
    { $today: true, offsetDays: 3651 },
    { $today: true, offsetDays: -3651 },
    { $today: true, offsetDays: 1.5 },
    { $today: true, offsetDays: '7' },
    { $today: true, offsetDays: null },
    { $today: true, offsetDays: 1, extra: 1 },
    { offsetDays: 1 },
    { $today: false },
  ];

  for (const token of invalidTokens) {
    assert.equal(todayTokenSchema.safeParse(token).success, false, `expected schema to reject ${JSON.stringify(token)}`);
    assert.equal(isTodayToken(token), false, `expected isTodayToken to reject ${JSON.stringify(token)}`);
  }

  const proto = Object.prototype as Record<string, unknown>;
  proto.$today = true;
  try {
    for (const inherited of [{ offsetDays: 1 }, {}]) {
      assert.equal(todayTokenSchema.safeParse(inherited).success, false);
      assert.equal(isTodayToken(inherited), false);
    }
    for (const own of [{ $today: true }, { $today: true, offsetDays: 1 }]) {
      assert.equal(todayTokenSchema.safeParse(own).success, true);
      assert.equal(isTodayToken(own), true);
    }
  } finally {
    delete proto.$today;
  }
});

test('resolveViewFilter resolves $today with offsetDays across boundaries', () => {
  const propMap = new Map(PROPS.map((p) => [p.id, p]));
  const userId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

  const cases: Array<{ today: string; value: { $today: true; offsetDays?: number }; expected: string }> = [
    { today: '2026-11-24', value: { $today: true }, expected: '2026-11-24' },
    { today: '2026-11-24', value: { $today: true, offsetDays: 0 }, expected: '2026-11-24' },
    { today: '2026-11-24', value: { $today: true, offsetDays: -7 }, expected: '2026-11-17' },
    { today: '2026-11-24', value: { $today: true, offsetDays: 30 }, expected: '2026-12-24' },
    { today: '2026-12-30', value: { $today: true, offsetDays: 5 }, expected: '2027-01-04' },
    { today: '2028-02-28', value: { $today: true, offsetDays: 1 }, expected: '2028-02-29' },
    { today: '2028-02-28', value: { $today: true, offsetDays: 2 }, expected: '2028-03-01' },
    { today: '2026-03-01', value: { $today: true, offsetDays: -1 }, expected: '2026-02-28' },
    { today: '0001-01-01', value: { $today: true, offsetDays: 1 }, expected: '0001-01-02' },
    { today: '0001-01-01', value: { $today: true, offsetDays: -1 }, expected: '0001-01-01' },
    { today: '9999-12-31', value: { $today: true, offsetDays: 1 }, expected: '9999-12-31' },
    { today: '0099-12-31', value: { $today: true, offsetDays: 1 }, expected: '0100-01-01' },
  ];

  for (const c of cases) {
    const resolved = resolveViewFilter(
      { propertyId: P_DATE, op: 'on_or_after', value: c.value },
      { userId, today: c.today, startOfDay },
      propMap,
    );
    assert.deepEqual(resolved, {
      propertyId: P_DATE,
      op: 'on_or_after',
      value: c.expected,
    });
  }
});

test('resolveViewFilter: in a column that holds moments, a day is all of that day where the person is', () => {
  const ctx = { userId: 'u', today: '2026-12-24', startOfDay: (day: string) => `${day}T05:00:00.000Z` };
  const [begins, over] = ['2026-12-25T05:00:00.000Z', '2026-12-26T05:00:00.000Z'];
  const resolve = (type: 'date' | 'created_time' | 'last_edited_time', op: FilterOp, value?: ViewFilterValue) =>
    resolveViewFilter({ propertyId: P_DATE, op, ...(value === undefined ? {} : { value }) }, ctx, new Map([[P_DATE, { type }]]));
  const leaf = (op: FilterOp, value?: string) => ({ propertyId: P_DATE, op, ...(value === undefined ? {} : { value }) });
  for (const type of ['created_time', 'last_edited_time'] as const) {
    for (const day of ['2026-12-25', { $today: true as const, offsetDays: 1 }]) {
      assert.deepEqual(resolve(type, 'before', day), leaf('before', begins));
      assert.deepEqual(resolve(type, 'on_or_after', day), leaf('on_or_after', begins));
      assert.deepEqual(resolve(type, 'after', day), leaf('on_or_after', over));
      assert.deepEqual(resolve(type, 'on_or_before', day), leaf('before', over));
      assert.deepEqual(resolve(type, 'eq', day), { and: [leaf('on_or_after', begins), leaf('before', over)] });
      assert.deepEqual(resolve(type, 'ne', day), { or: [leaf('before', begins), leaf('on_or_after', over)] });
    }
    // A moment stays one, "is empty" asks for no day, and what is no day is left for the server to refuse.
    for (const [op, value] of [['eq', '2026-12-25T10:00:00Z'], ['eq', '2026-02-30'], ['is_empty', '2026-12-25'], ['is_empty', undefined]] as const) {
      assert.deepEqual(resolve(type, op, value), leaf(op, value));
    }
  }
  assert.deepEqual([resolve('date', 'eq', '2026-12-25'), resolve('date', 'after', { $today: true })], [leaf('eq', '2026-12-25'), leaf('after', '2026-12-24')]);
});

test('validateViewConfig accepts $today with offsetDays on date property and rejects on non-date property', () => {
  const valid = validateViewConfig(
    'table',
    {
      v: 1,
      filter: {
        and: [
          { propertyId: P_DATE, op: 'on_or_after', value: { $today: true, offsetDays: -7 } },
          { propertyId: P_DATE, op: 'on_or_before', value: { $today: true } },
        ],
      },
    },
    PROPS,
  );
  assert.equal(valid.ok, true);

  const invalid = validateViewConfig(
    'table',
    {
      v: 1,
      filter: { propertyId: P_TEXT, op: 'eq', value: { $today: true, offsetDays: -7 } },
    },
    PROPS,
  );
  assert.equal(invalid.ok, false);
  if (!invalid.ok) {
    assert.match(invalid.error, /\$today token is only valid on date or timestamp properties/);
  }
});

test('resolveViewFilter rejects a malformed UTC date when an offset has to be applied', () => {
  const propMap = new Map(PROPS.map((p) => [p.id, p]));
  const userId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  for (const today of ['not-a-date', '2026-1-5', '2026-11-24T00:00:00Z']) {
    assert.throws(
      () =>
        resolveViewFilter(
          { propertyId: P_DATE, op: 'on_or_after', value: { $today: true, offsetDays: 1 } },
          { userId, today, startOfDay },
          propMap,
        ),
      { message: `Invalid UTC date string: "${today}"` },
    );
  }
});

test('validateViewConfig rejects a $today token inside an array value', () => {
  const res = validateViewConfig(
    'table',
    { v: 1, filter: { propertyId: P_DATE, op: 'on_or_after', value: [{ $today: true }] } },
    PROPS,
  );
  assert.equal(res.ok, false);
});

test('validateViewConfig accepts valid frozenColumns, wrapCells, and footers and collects footer property ids', () => {
  const res = validateViewConfig(
    'table',
    {
      v: 1,
      frozenColumns: 2,
      wrapCells: true,
      footers: {
        [P_TITLE]: 'count',
        [P_DATE]: 'earliest',
      },
    },
    PROPS,
  );
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.config.frozenColumns, 2);
  assert.equal(res.config.wrapCells, true);
  assert.deepEqual(res.config.footers, { [P_TITLE]: 'count', [P_DATE]: 'earliest' });
  assert.deepEqual(collectViewReferencedPropertyIds(res.config).sort(), [P_TITLE, P_DATE].sort());
});

test('validateViewConfig rejects unknown footer property, bad footer kind, and out-of-range frozenColumns', () => {
  const unknownProp = validateViewConfig(
    'table',
    { v: 1, footers: { [P_MISSING]: 'count' } },
    PROPS,
  );
  assert.equal(unknownProp.ok, false);
  if (!unknownProp.ok) {
    assert.match(unknownProp.error, /footers references unknown property/);
  }

  const badKind = validateViewConfig(
    'table',
    { v: 1, footers: { [P_TITLE]: 'median' } },
    PROPS,
  );
  assert.equal(badKind.ok, false);

  const tooManyFrozen = validateViewConfig(
    'table',
    { v: 1, frozenColumns: 6 },
    PROPS,
  );
  assert.equal(tooManyFrozen.ok, false);

  const negativeFrozen = validateViewConfig(
    'table',
    { v: 1, frozenColumns: -1 },
    PROPS,
  );
  assert.equal(negativeFrozen.ok, false);

  assert.equal(FOOTER_KINDS.length, 11);
  assert.equal(footerKindSchema.safeParse('average').success, true);
  assert.equal(footerKindSchema.safeParse('unknown').success, false);
});

test('validateViewConfig leaves defaults unchanged for old view configs', () => {
  const res = validateViewConfig('table', { v: 1 }, PROPS);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.deepEqual(res.config, { v: 1 });
  assert.equal(res.config.frozenColumns, undefined);
  assert.equal(res.config.wrapCells, undefined);
  assert.equal(res.config.footers, undefined);
});

test('a rename-only view update carries no config, so stored filters and grouping are not reset', () => {
  assert.deepEqual(updateViewSchema.parse({ name: 'x' }), { name: 'x' });
  assert.deepEqual(updateViewSchema.parse({ config: {} }), { config: { v: 1 } });
});

test('settings to merge, and a filter that is not saved, hold what was sent and nothing that was not', () => {
  assert.deepEqual(updateViewSchema.parse({ merge: { wrapCells: true } }), { merge: { wrapCells: true } });
  assert.equal(updateViewSchema.safeParse({ merge: { v: 1 } }).success, false);
  assert.deepEqual(unsavedViewSchema.parse({}), {});
  assert.deepEqual(unsavedViewSchema.parse({ filter: null }), { filter: null });
  assert.equal(unsavedViewSchema.safeParse({ wrapCells: true }).success, false);
});

test('calculations take an unsaved filter only together with its view', () => {
  const ask = (more: object) => computeFootersSchema.safeParse({ footers: {}, ...more }).success;
  assert.ok(ask({}));
  assert.ok(ask({ viewId: P_TEXT }));
  assert.ok(ask({ viewId: P_TEXT, unsaved: { filter: null } }));
  assert.ok(!ask({ unsaved: { filter: null } }));
});

test('one condition of a filter a client sends has 100 values at most; a stored one may have more, inside groups too', () => {
  const rel = '11111111-1111-4111-8111-111111111111';
  const config = (n: number) => ({
    v: 1,
    filter: { or: [{ propertyId: rel, op: 'is_empty' }, { and: [{ propertyId: rel, op: 'has_any', value: Array.from({ length: n }, (_, i) => `row ${i}`) }] }] },
  });
  assert.equal(viewConfigSchema.safeParse(config(MAX_VIEW_FILTER_VALUES)).success, true);
  const refused = viewConfigSchema.safeParse(config(MAX_VIEW_FILTER_VALUES + 1));
  assert.equal(refused.error?.issues[0].message, 'a filter condition cannot have more than 100 values');
  assert.equal(storedViewConfigSchema.safeParse(config(MAX_VIEW_FILTER_VALUES + 1)).success, true);

  const properties: ViewPropertySummary[] = [{ id: rel, type: 'relation' }];
  assert.deepEqual(validateViewConfig('table', config(101), properties), { ok: false, error: 'filter: a filter condition cannot have more than 100 values' });
  assert.equal(validateViewConfig('table', config(101), properties, storedViewConfigSchema).ok, true);
  assert.deepEqual(validateViewConfig('table', null, properties, storedViewConfigSchema), { ok: true, config: { v: 1 } });
});
