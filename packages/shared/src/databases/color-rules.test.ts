import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  colorRuleOps,
  rowColorer,
  usableColorRules,
  type ColoredRow,
  type ColorRuleProperty,
  type RowColors,
} from './color-rules.ts';
import type { PropertyType } from './property-types.ts';
import type { FilterOp } from './schema.ts';
import {
  MAX_COLOR_RULES,
  MAX_VIEW_FILTER_VALUES,
  collectViewReferencedPropertyIds,
  validateViewConfig,
  type ColorRule,
  type FilterResolveContext,
  type ViewFilterValue,
} from './views.ts';

const P_ID = '11111111-1111-4111-8111-111111111111';
const P_OTHER = '22222222-2222-4222-8222-222222222222';
const P_MISSING = '99999999-9999-4999-8999-999999999999';

const CTX: FilterResolveContext = {
  userId: 'u1',
  today: '2026-12-27',
  startOfDay: (d: string) => `${d}T05:00:00.000Z`,
};

const ROW_COLOR: RowColors = { row: 'blue', cells: {} };
const NO_COLOR: RowColors = { row: null, cells: {} };

function makeRow(patch: Partial<ColoredRow> = {}): ColoredRow {
  return {
    title: '',
    createdAt: '2026-12-20T12:00:00.000Z',
    updatedAt: '2026-12-21T12:00:00.000Z',
    createdBy: null,
    updatedBy: null,
    values: {},
    ...patch,
  };
}

function colorFor(
  type: PropertyType,
  op: FilterOp,
  wanted: ViewFilterValue | undefined,
  row: ColoredRow,
): RowColors {
  const properties: ColorRuleProperty[] = [{ id: P_ID, type }];
  const rule: ColorRule = {
    when: { propertyId: P_ID, op, ...(wanted === undefined ? {} : { value: wanted }) },
    color: 'blue',
    target: 'row',
  };
  return rowColorer([rule], properties, CTX)(row);
}

interface OpCase {
  op: FilterOp;
  wanted?: ViewFilterValue;
  match: ColoredRow;
  miss: ColoredRow;
  note?: string;
}

const STRING_TYPE_CASES = (rowWith: (v: string | null) => ColoredRow): OpCase[] => [
  { op: 'eq', wanted: 'Alpha', match: rowWith('Alpha'), miss: rowWith('alpha') },
  { op: 'ne', wanted: 'Alpha', match: rowWith(null), miss: rowWith('Alpha'), note: 'missing value matches ne' },
  { op: 'contains', wanted: 'lPh', match: rowWith('Alpha'), miss: rowWith('Beta'), note: 'case-insensitive' },
  { op: 'is_empty', match: rowWith(null), miss: rowWith('Alpha') },
  { op: 'is_not_empty', match: rowWith('Alpha'), miss: rowWith('') },
];

const NUMBER_TYPE_CASES: OpCase[] = [
  { op: 'eq', wanted: 10, match: makeRow({ values: { [P_ID]: 10 } }), miss: makeRow({ values: { [P_ID]: 11 } }) },
  { op: 'ne', wanted: 10, match: makeRow({ values: {} }), miss: makeRow({ values: { [P_ID]: 10 } }), note: 'missing value matches ne' },
  { op: 'gt', wanted: 10, match: makeRow({ values: { [P_ID]: 11 } }), miss: makeRow({ values: { [P_ID]: 10 } }) },
  { op: 'gte', wanted: 10, match: makeRow({ values: { [P_ID]: 10 } }), miss: makeRow({ values: { [P_ID]: 9 } }) },
  { op: 'lt', wanted: 10, match: makeRow({ values: { [P_ID]: 9 } }), miss: makeRow({ values: { [P_ID]: 10 } }) },
  { op: 'lte', wanted: 10, match: makeRow({ values: { [P_ID]: 10 } }), miss: makeRow({ values: { [P_ID]: 11 } }) },
  { op: 'is_empty', match: makeRow({ values: {} }), miss: makeRow({ values: { [P_ID]: 0 } }) },
  { op: 'is_not_empty', match: makeRow({ values: { [P_ID]: 0 } }), miss: makeRow({ values: { [P_ID]: null } }) },
];

const CHOICE_TYPE_CASES = (rowWith: (v: string | null) => ColoredRow): OpCase[] => [
  { op: 'eq', wanted: 'opt-a', match: rowWith('opt-a'), miss: rowWith('opt-b') },
  { op: 'ne', wanted: 'opt-a', match: rowWith(null), miss: rowWith('opt-a'), note: 'missing value matches ne' },
  { op: 'in', wanted: ['opt-a', 'opt-b'], match: rowWith('opt-b'), miss: rowWith('opt-c') },
  { op: 'is_empty', match: rowWith(null), miss: rowWith('opt-a') },
  { op: 'is_not_empty', match: rowWith('opt-a'), miss: rowWith('') },
];

const MULTI_TYPE_CASES: OpCase[] = [
  { op: 'has_any', wanted: ['a', 'b'], match: makeRow({ values: { [P_ID]: ['b', 'c'] } }), miss: makeRow({ values: { [P_ID]: ['c'] } }) },
  { op: 'has_none', wanted: ['a', 'b'], match: makeRow({ values: {} }), miss: makeRow({ values: { [P_ID]: ['a'] } }), note: 'missing value matches has_none' },
  { op: 'is_empty', match: makeRow({ values: { [P_ID]: [] } }), miss: makeRow({ values: { [P_ID]: ['a'] } }) },
  { op: 'is_not_empty', match: makeRow({ values: { [P_ID]: ['a'] } }), miss: makeRow({ values: {} }) },
];

const DATE_CASES = (rowWith: (v: string | null) => ColoredRow, neMatch: string | null = null): OpCase[] => [
  { op: 'eq', wanted: '2026-12-27', match: rowWith('2026-12-27'), miss: rowWith('2026-12-26') },
  { op: 'ne', wanted: '2026-12-27', match: rowWith(neMatch), miss: rowWith('2026-12-27'), note: neMatch === null ? 'missing value matches ne' : 'other day matches ne' },
  { op: 'before', wanted: '2026-12-27', match: rowWith('2026-12-26'), miss: rowWith('2026-12-27') },
  { op: 'after', wanted: '2026-12-27', match: rowWith('2026-12-28'), miss: rowWith('2026-12-27') },
  { op: 'on_or_before', wanted: '2026-12-27', match: rowWith('2026-12-27'), miss: rowWith('2026-12-28') },
  { op: 'on_or_after', wanted: '2026-12-27', match: rowWith('2026-12-27'), miss: rowWith('2026-12-26') },
  { op: 'is_empty', match: rowWith(null), miss: rowWith('2026-12-27') },
  { op: 'is_not_empty', match: rowWith('2026-12-27'), miss: rowWith(null) },
];

const CASES_BY_TYPE: Record<Exclude<PropertyType, 'rollup'>, OpCase[]> = {
  title: STRING_TYPE_CASES((v) => makeRow({ title: v ?? '' })),
  text: STRING_TYPE_CASES((v) => makeRow({ values: { [P_ID]: v } })),
  url: STRING_TYPE_CASES((v) => makeRow({ values: { [P_ID]: v } })),
  email: STRING_TYPE_CASES((v) => makeRow({ values: { [P_ID]: v } })),
  phone: STRING_TYPE_CASES((v) => makeRow({ values: { [P_ID]: v } })),
  number: NUMBER_TYPE_CASES,
  autonumber: NUMBER_TYPE_CASES,
  select: CHOICE_TYPE_CASES((v) => makeRow({ values: { [P_ID]: v } })),
  status: CHOICE_TYPE_CASES((v) => makeRow({ values: { [P_ID]: v } })),
  created_by: CHOICE_TYPE_CASES((v) => makeRow({ createdBy: v })),
  last_edited_by: CHOICE_TYPE_CASES((v) => makeRow({ updatedBy: v })),
  multi_select: MULTI_TYPE_CASES,
  person: MULTI_TYPE_CASES,
  files: [
    { op: 'is_empty', match: makeRow({ values: { [P_ID]: [] } }), miss: makeRow({ values: { [P_ID]: [{ fileId: 'f1', name: 'a.png' }] } }) },
    { op: 'is_not_empty', match: makeRow({ values: { [P_ID]: [{ fileId: 'f1', name: 'a.png' }] } }), miss: makeRow({ values: {} }) },
  ],
  relation: [
    { op: 'is_empty', match: makeRow({ values: { [P_ID]: [] } }), miss: makeRow({ values: { [P_ID]: ['r1'] } }) },
    { op: 'is_not_empty', match: makeRow({ values: { [P_ID]: ['r1'] } }), miss: makeRow({ values: {} }) },
  ],
  checkbox: [
    { op: 'eq', wanted: true, match: makeRow({ values: { [P_ID]: true } }), miss: makeRow({ values: { [P_ID]: false } }) },
    { op: 'ne', wanted: true, match: makeRow({ values: {} }), miss: makeRow({ values: { [P_ID]: true } }), note: 'missing value matches ne true' },
  ],
  formula: [
    { op: 'eq', wanted: 42, match: makeRow({ values: { [P_ID]: 42 } }), miss: makeRow({ values: { [P_ID]: 41 } }) },
    { op: 'ne', wanted: 'done', match: makeRow({ values: {} }), miss: makeRow({ values: { [P_ID]: 'done' } }) },
    { op: 'gt', wanted: 5, match: makeRow({ values: { [P_ID]: 6 } }), miss: makeRow({ values: { [P_ID]: '6' } }) },
    { op: 'gte', wanted: 5, match: makeRow({ values: { [P_ID]: 5 } }), miss: makeRow({ values: { [P_ID]: 4 } }) },
    { op: 'lt', wanted: 5, match: makeRow({ values: { [P_ID]: 4 } }), miss: makeRow({ values: { [P_ID]: 5 } }) },
    { op: 'lte', wanted: 5, match: makeRow({ values: { [P_ID]: 5 } }), miss: makeRow({ values: { [P_ID]: 6 } }) },
    { op: 'contains', wanted: 'oK', match: makeRow({ values: { [P_ID]: 'look' } }), miss: makeRow({ values: { [P_ID]: 123 } }) },
    { op: 'before', wanted: '2026-12-27', match: makeRow({ values: { [P_ID]: '2026-12-26' } }), miss: makeRow({ values: { [P_ID]: 'not-a-date' } }) },
    { op: 'after', wanted: '2026-12-27', match: makeRow({ values: { [P_ID]: '2026-12-28' } }), miss: makeRow({ values: { [P_ID]: '2026-12-27' } }) },
    { op: 'on_or_before', wanted: '2026-12-27', match: makeRow({ values: { [P_ID]: '2026-12-27' } }), miss: makeRow({ values: { [P_ID]: '2026-12-28' } }) },
    { op: 'on_or_after', wanted: '2026-12-27', match: makeRow({ values: { [P_ID]: '2026-12-27' } }), miss: makeRow({ values: { [P_ID]: null } }) },
    { op: 'is_empty', match: makeRow({ values: { [P_ID]: null } }), miss: makeRow({ values: { [P_ID]: false } }) },
    { op: 'is_not_empty', match: makeRow({ values: { [P_ID]: 'hi' } }), miss: makeRow({ values: {} }) },
  ],
  date: DATE_CASES((v) => makeRow({ values: { [P_ID]: v === null ? null : { start: v } } })),
  created_time: DATE_CASES((v) => makeRow({ createdAt: v === null ? '' : `${v}T12:00:00.000Z` }), '2026-12-26'),
  last_edited_time: DATE_CASES((v) => makeRow({ updatedAt: v === null ? '' : `${v}T12:00:00.000Z` }), '2026-12-26'),
};

test('every property type except rollup covers every operator from colorRuleOps', () => {
  const types = Object.keys(CASES_BY_TYPE) as Array<Exclude<PropertyType, 'rollup'>>;
  for (const type of types) {
    const cases = CASES_BY_TYPE[type];
    assert.deepEqual(
      cases.map((c) => c.op),
      [...colorRuleOps(type)],
      `operator list mismatch for ${type}`,
    );
    for (const c of cases) {
      assert.deepEqual(colorFor(type, c.op, c.wanted, c.match), ROW_COLOR, `${type} ${c.op} should colour match row`);
      assert.deepEqual(colorFor(type, c.op, c.wanted, c.miss), NO_COLOR, `${type} ${c.op} should not colour miss row`);
    }
  }
});

test('checkbox false and missing are treated as the same value', () => {
  assert.deepEqual(colorFor('checkbox', 'eq', false, makeRow({ values: { [P_ID]: false } })), ROW_COLOR);
  assert.deepEqual(colorFor('checkbox', 'eq', false, makeRow({ values: {} })), ROW_COLOR);
  assert.deepEqual(colorFor('checkbox', 'eq', false, makeRow({ values: { [P_ID]: true } })), NO_COLOR);
});

test('formula supports number, string, boolean, and ISO date values', () => {
  assert.deepEqual(colorFor('formula', 'eq', true, makeRow({ values: { [P_ID]: true } })), ROW_COLOR);
  assert.deepEqual(colorFor('formula', 'eq', true, makeRow({ values: { [P_ID]: false } })), NO_COLOR);
  assert.deepEqual(colorFor('formula', 'eq', '2026-12-27T05:00:00.000Z', makeRow({ values: { [P_ID]: '2026-12-27T00:00:00-05:00' } })), ROW_COLOR);
  assert.deepEqual(colorFor('formula', 'ne', '2026-12-27T05:00:00.000Z', makeRow({ values: { [P_ID]: '2026-12-27T00:00:00-05:00' } })), NO_COLOR);
  assert.deepEqual(colorFor('formula', 'eq', '2026-12-27T00:00:00.000Z', makeRow({ values: { [P_ID]: '2026-12-27' } })), ROW_COLOR);
  assert.deepEqual(colorFor('formula', 'before', 'not-a-date', makeRow({ values: { [P_ID]: '2026-12-26' } })), NO_COLOR);
});

test('date rules with $today and offsetDays use the start of a range and ignore empty dates', () => {
  assert.deepEqual(colorFor('date', 'before', { $today: true }, makeRow({ values: { [P_ID]: { start: '2026-12-26' } } })), ROW_COLOR);
  assert.deepEqual(colorFor('date', 'before', { $today: true }, makeRow({ values: { [P_ID]: { start: '2026-12-27' } } })), NO_COLOR);
  assert.deepEqual(colorFor('date', 'before', { $today: true }, makeRow({ values: { [P_ID]: null } })), NO_COLOR);
  assert.deepEqual(colorFor('date', 'before', { $today: true }, makeRow({ values: {} })), NO_COLOR);
  assert.deepEqual(
    colorFor('date', 'before', { $today: true }, makeRow({ values: { [P_ID]: { start: '2026-12-26', end: '2026-12-30' } } })),
    ROW_COLOR,
  );
  assert.deepEqual(
    colorFor('date', 'before', { $today: true }, makeRow({ values: { [P_ID]: { start: '2026-12-27', end: '2026-12-30' } } })),
    NO_COLOR,
  );
  assert.deepEqual(
    colorFor('date', 'eq', { $today: true, offsetDays: 2 }, makeRow({ values: { [P_ID]: { start: '2026-12-29' } } })),
    ROW_COLOR,
  );
  assert.deepEqual(
    colorFor('date', 'eq', { $today: true, offsetDays: -1 }, makeRow({ values: { [P_ID]: { start: '2026-12-26' } } })),
    ROW_COLOR,
  );
});

test('created_time eq and ne today match the local day boundaries exactly', () => {
  const beforeStart = makeRow({ createdAt: '2026-12-27T04:59:59.999Z' });
  const atStart = makeRow({ createdAt: '2026-12-27T05:00:00.000Z' });
  const atEnd = makeRow({ createdAt: '2026-12-28T04:59:59.999Z' });
  const afterEnd = makeRow({ createdAt: '2026-12-28T05:00:00.000Z' });

  assert.deepEqual(colorFor('created_time', 'eq', { $today: true }, beforeStart), NO_COLOR);
  assert.deepEqual(colorFor('created_time', 'eq', { $today: true }, atStart), ROW_COLOR);
  assert.deepEqual(colorFor('created_time', 'eq', { $today: true }, atEnd), ROW_COLOR);
  assert.deepEqual(colorFor('created_time', 'eq', { $today: true }, afterEnd), NO_COLOR);

  assert.deepEqual(colorFor('created_time', 'ne', { $today: true }, beforeStart), ROW_COLOR);
  assert.deepEqual(colorFor('created_time', 'ne', { $today: true }, atStart), NO_COLOR);
  assert.deepEqual(colorFor('created_time', 'ne', { $today: true }, atEnd), NO_COLOR);
  assert.deepEqual(colorFor('created_time', 'ne', { $today: true }, afterEnd), ROW_COLOR);
});

test('$me matches the caller on person and created_by', () => {
  assert.deepEqual(colorFor('person', 'has_any', { $me: true }, makeRow({ values: { [P_ID]: ['u1', 'u2'] } })), ROW_COLOR);
  assert.deepEqual(colorFor('person', 'has_any', { $me: true }, makeRow({ values: { [P_ID]: ['u2'] } })), NO_COLOR);
  assert.deepEqual(colorFor('person', 'has_none', { $me: true }, makeRow({ values: { [P_ID]: ['u2'] } })), ROW_COLOR);
  assert.deepEqual(colorFor('person', 'has_none', { $me: true }, makeRow({ values: { [P_ID]: ['u1'] } })), NO_COLOR);

  assert.deepEqual(colorFor('created_by', 'eq', { $me: true }, makeRow({ createdBy: 'u1' })), ROW_COLOR);
  assert.deepEqual(colorFor('created_by', 'eq', { $me: true }, makeRow({ createdBy: 'u2' })), NO_COLOR);
  assert.deepEqual(colorFor('created_by', 'ne', { $me: true }, makeRow({ createdBy: 'u2' })), ROW_COLOR);
  assert.deepEqual(colorFor('created_by', 'ne', { $me: true }, makeRow({ createdBy: 'u1' })), NO_COLOR);
});

test('an unfilled condition colours nothing for every operator that needs a value, including ne and has_none', () => {
  const emptyValues: Array<ViewFilterValue | undefined> = ['', [], null, undefined];
  const opsWithValues: Array<{ type: PropertyType; op: FilterOp; row: ColoredRow }> = [
    { type: 'text', op: 'eq', row: makeRow({ values: { [P_ID]: '' } }) },
    { type: 'text', op: 'ne', row: makeRow({ values: { [P_ID]: 'x' } }) },
    { type: 'text', op: 'contains', row: makeRow({ values: { [P_ID]: 'x' } }) },
    { type: 'select', op: 'in', row: makeRow({ values: { [P_ID]: 'opt-a' } }) },
    { type: 'multi_select', op: 'has_any', row: makeRow({ values: { [P_ID]: ['a'] } }) },
    { type: 'multi_select', op: 'has_none', row: makeRow({ values: {} }) },
    { type: 'number', op: 'gt', row: makeRow({ values: { [P_ID]: 10 } }) },
    { type: 'number', op: 'gte', row: makeRow({ values: { [P_ID]: 10 } }) },
    { type: 'number', op: 'lt', row: makeRow({ values: { [P_ID]: 10 } }) },
    { type: 'number', op: 'lte', row: makeRow({ values: { [P_ID]: 10 } }) },
    { type: 'date', op: 'before', row: makeRow({ values: { [P_ID]: { start: '2026-12-26' } } }) },
    { type: 'date', op: 'after', row: makeRow({ values: { [P_ID]: { start: '2026-12-28' } } }) },
    { type: 'date', op: 'on_or_before', row: makeRow({ values: { [P_ID]: { start: '2026-12-26' } } }) },
    { type: 'date', op: 'on_or_after', row: makeRow({ values: { [P_ID]: { start: '2026-12-28' } } }) },
  ];

  for (const { type, op, row } of opsWithValues) {
    for (const wanted of emptyValues) {
      assert.deepEqual(colorFor(type, op, wanted, row), NO_COLOR, `${type} ${op} with ${JSON.stringify(wanted)}`);
    }
  }
});

test('the highest matching rule wins separately for the row and each cell, and both can apply together', () => {
  const properties: ColorRuleProperty[] = [
    { id: P_ID, type: 'text' },
    { id: P_OTHER, type: 'number' },
  ];
  const rules: ColorRule[] = [
    { when: { propertyId: P_ID, op: 'contains', value: 'a' }, color: 'red', target: 'row' },
    { when: { propertyId: P_ID, op: 'contains', value: 'b' }, color: 'green', target: 'row' },
    { when: { propertyId: P_ID, op: 'is_not_empty' }, color: 'yellow', target: 'property' },
    { when: { propertyId: P_ID, op: 'contains', value: 'a' }, color: 'purple', target: 'property' },
    { when: { propertyId: P_OTHER, op: 'gt', value: 5 }, color: 'orange', target: 'property' },
    { when: { propertyId: P_OTHER, op: 'gt', value: 1 }, color: 'pink', target: 'property' },
  ];
  const color = rowColorer(rules, properties, CTX);

  assert.deepEqual(color(makeRow({ values: { [P_ID]: 'abc', [P_OTHER]: 10 } })), {
    row: 'red',
    cells: { [P_ID]: 'yellow', [P_OTHER]: 'orange' },
  });
  assert.deepEqual(color(makeRow({ values: { [P_ID]: 'bcd', [P_OTHER]: 3 } })), {
    row: 'green',
    cells: { [P_ID]: 'yellow', [P_OTHER]: 'pink' },
  });
});

test('usableColorRules drops missing properties, mismatched operators, and relation has_any rules', () => {
  const properties: ColorRuleProperty[] = [
    { id: P_ID, type: 'text' },
    { id: P_OTHER, type: 'relation' },
  ];
  const keepText: ColorRule = { when: { propertyId: P_ID, op: 'contains', value: 'hi' }, color: 'blue', target: 'row' };
  const keepRelationEmpty: ColorRule = { when: { propertyId: P_OTHER, op: 'is_empty' }, color: 'gray', target: 'row' };
  const rules: ColorRule[] = [
    keepText,
    { when: { propertyId: P_MISSING, op: 'is_empty' }, color: 'red', target: 'row' },
    { when: { propertyId: P_ID, op: 'gt', value: 5 }, color: 'orange', target: 'row' },
    { when: { propertyId: P_OTHER, op: 'has_any', value: ['r1'] }, color: 'green', target: 'row' },
    keepRelationEmpty,
  ];

  assert.deepEqual(usableColorRules(undefined, properties), []);
  assert.deepEqual(usableColorRules(rules, properties), [keepText, keepRelationEmpty]);
});

test('validateViewConfig handles colorRules constraints and collectViewReferencedPropertyIds includes rule properties', () => {
  const properties = [
    { id: P_ID, type: 'text' as const },
    { id: P_OTHER, type: 'relation' as const },
  ];

  const valid = validateViewConfig(
    'table',
    { v: 1, colorRules: [{ when: { propertyId: P_ID, op: 'eq', value: 'x' }, color: 'blue' }] },
    properties,
  );
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.deepEqual(valid.config.colorRules, [
      { when: { propertyId: P_ID, op: 'eq', value: 'x' }, color: 'blue', target: 'row' },
    ]);
    assert.deepEqual(collectViewReferencedPropertyIds(valid.config), [P_ID]);
  }

  // Missing property and mismatched operator on a non-relation property are accepted.
  assert.equal(
    validateViewConfig(
      'table',
      { v: 1, colorRules: [{ when: { propertyId: P_MISSING, op: 'eq', value: 'x' }, color: 'red' }] },
      properties,
    ).ok,
    true,
  );
  assert.equal(
    validateViewConfig(
      'table',
      { v: 1, colorRules: [{ when: { propertyId: P_ID, op: 'gt', value: 1 }, color: 'green' }] },
      properties,
    ).ok,
    true,
  );

  // Refused configs.
  const tooMany = Array.from({ length: MAX_COLOR_RULES + 1 }, () => ({
    when: { propertyId: P_ID, op: 'is_empty' },
    color: 'blue',
  }));
  const tooManyValues = Array.from({ length: MAX_VIEW_FILTER_VALUES + 1 }, (_, i) => `v${i}`);
  const refused: Array<{ label: string; colorRules: unknown }> = [
    { label: 'more than 20 rules', colorRules: tooMany },
    { label: 'unknown colour name', colorRules: [{ when: { propertyId: P_ID, op: 'is_empty' }, color: 'teal' }] },
    { label: 'default colour', colorRules: [{ when: { propertyId: P_ID, op: 'is_empty' }, color: 'default' }] },
    { label: 'unknown key', colorRules: [{ when: { propertyId: P_ID, op: 'is_empty' }, color: 'blue', extra: true }] },
    { label: 'more than 100 values', colorRules: [{ when: { propertyId: P_ID, op: 'in', value: tooManyValues }, color: 'blue' }] },
    { label: 'has_any on relation', colorRules: [{ when: { propertyId: P_OTHER, op: 'has_any', value: ['r1'] }, color: 'blue' }] },
    { label: 'has_none on relation', colorRules: [{ when: { propertyId: P_OTHER, op: 'has_none', value: ['r1'] }, color: 'blue' }] },
  ];
  for (const c of refused) {
    assert.equal(
      validateViewConfig('table', { v: 1, colorRules: c.colorRules }, properties).ok,
      false,
      `expected refusal for: ${c.label}`,
    );
  }
});
