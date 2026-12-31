import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_RELATION_ITEMS,
  PROPERTY_TYPES,
  canChangePropertyType,
  validatePropertyConfig,
  validateCellValue,
  parseIsoDateToEpochMs,
  filterAstSchema,
  sortSpecSchema,
  type PropertyDescriptor,
  isLinkableEmail,
} from './index.ts';

const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const UUID_3 = '33333333-3333-4333-8333-333333333333';
const UUID_MISSING = '99999999-9999-4999-8999-999999999999';

const SELECT_CONFIG = {
  options: [
    { id: UUID_1, name: 'Low', color: 'gray' },
    { id: UUID_2, name: 'High', color: 'red' },
  ],
};

const STATUS_CONFIG = {
  options: [
    { id: UUID_1, name: 'Todo', color: 'gray', group: 'not_started' },
    { id: UUID_2, name: 'Doing', color: 'blue', group: 'in_progress' },
    { id: UUID_3, name: 'Done', color: 'green', group: 'done' },
  ],
};

const RELATION_MANY_CONFIG = {
  targetDatabaseId: UUID_1,
  backPropertyId: null,
  limit: 'many',
};

const RELATION_ONE_CONFIG = {
  targetDatabaseId: UUID_1,
  backPropertyId: null,
  limit: 'one',
};

const ROLLUP_CONFIG = {
  relationPropertyId: UUID_1,
  targetPropertyId: UUID_2,
  fn: 'percent_done',
};

test('every property type has valid and invalid cell value cases (table-driven)', () => {
  const cases: Array<{
    name: string;
    prop: PropertyDescriptor;
    valid: Array<{ input: unknown; expected: unknown }>;
    invalid: unknown[];
  }> = [
    {
      name: 'title',
      prop: { type: 'title', config: {} },
      valid: [
        { input: 'Hello', expected: 'Hello' },
        { input: '', expected: '' },
        { input: null, expected: '' },
      ],
      invalid: [123, true, {}, ['a'], 'x'.repeat(501)],
    },
    {
      name: 'text',
      prop: { type: 'text', config: {} },
      valid: [
        { input: 'Notes', expected: 'Notes' },
        { input: '', expected: '' },
        { input: null, expected: null },
        { input: 'a'.repeat(10_000), expected: 'a'.repeat(10_000) },
      ],
      invalid: [42, false, {}, 'a'.repeat(10_001)],
    },
    {
      name: 'number',
      prop: { type: 'number', config: { format: 'number', precision: 2 } },
      valid: [
        { input: 0, expected: 0 },
        { input: -42.5, expected: -42.5 },
        { input: null, expected: null },
      ],
      invalid: [NaN, Infinity, -Infinity, '42', true, {}],
    },
    {
      name: 'select',
      prop: { type: 'select', config: SELECT_CONFIG },
      valid: [
        { input: UUID_1, expected: UUID_1 },
        { input: null, expected: null },
      ],
      invalid: [UUID_MISSING, 'Low', 123, [UUID_1]],
    },
    {
      name: 'multi_select',
      prop: { type: 'multi_select', config: SELECT_CONFIG },
      valid: [
        { input: [UUID_1, UUID_2], expected: [UUID_1, UUID_2] },
        { input: [UUID_1, UUID_1], expected: [UUID_1] },
        { input: [], expected: [] },
        { input: null, expected: [] },
      ],
      invalid: [[UUID_MISSING], UUID_1, [123], 'Low'],
    },
    {
      name: 'status',
      prop: { type: 'status', config: STATUS_CONFIG },
      valid: [
        { input: UUID_1, expected: UUID_1 },
        { input: UUID_3, expected: UUID_3 },
        { input: null, expected: null },
      ],
      invalid: [UUID_MISSING, 'Done', 1, []],
    },
    {
      name: 'date',
      prop: { type: 'date', config: { includeTime: true } },
      valid: [
        { input: { start: '2026-11-20' }, expected: { start: '2026-11-20' } },
        { input: { start: '2026-11-20', end: '2026-11-20' }, expected: { start: '2026-11-20', end: '2026-11-20' } },
        {
          input: { start: '2026-11-20T09:00:00Z', end: '2026-11-20T10:30:00Z' },
          expected: { start: '2026-11-20T09:00:00Z', end: '2026-11-20T10:30:00Z' },
        },
        { input: { start: '2026-11-20', end: null }, expected: { start: '2026-11-20' } },
        { input: null, expected: null },
      ],
      invalid: [
        '2026-11-20',
        {},
        { start: '2026-02-30' },
        { start: '2026-13-01' },
        { start: '2026-11-21', end: '2026-11-20' },
        { start: '2026-11-20T10:00:00Z', end: '2026-11-20T09:00:00Z' },
        { start: '2026-11-20', extra: true },
      ],
    },
    {
      name: 'person',
      prop: { type: 'person', config: {} },
      valid: [
        { input: [UUID_1, UUID_2], expected: [UUID_1, UUID_2] },
        { input: [UUID_1, UUID_1], expected: [UUID_1] },
        { input: [], expected: [] },
        { input: null, expected: [] },
      ],
      invalid: [['not-a-uuid'], UUID_1, [123]],
    },
    {
      name: 'checkbox',
      prop: { type: 'checkbox', config: {} },
      valid: [
        { input: true, expected: true },
        { input: false, expected: false },
      ],
      invalid: [null, 'true', 1, 0, {}],
    },
    {
      name: 'url',
      prop: { type: 'url', config: {} },
      valid: [
        { input: 'https://example.com/path?a=1', expected: 'https://example.com/path?a=1' },
        { input: 'http://localhost:3000', expected: 'http://localhost:3000' },
        { input: 'mailto:test@example.com', expected: 'mailto:test@example.com' },
        // Notion accepts any text in a link field; it is shown as plain text when not a safe link.
        { input: 'ftp://example.com/file', expected: 'ftp://example.com/file' },
        { input: '  not a url  ', expected: 'not a url' },
        { input: 'Note: see the folder', expected: 'Note: see the folder' },
        { input: null, expected: null },
      ],
      invalid: [
        '',
        '   ',
        'javascript:alert(1)',
        '  JavaScript:alert(1)',
        'data:text/html,<script>alert(1)</script>',
        'vbscript:msgbox(1)',
        'file:///etc/passwd',
        'blob:https://example.com/x',
        'https://example.com/\r\nX-Injected: 1',
        'x'.repeat(2049),
        123,
      ],
    },
    {
      name: 'email',
      prop: { type: 'email', config: {} },
      valid: [
        { input: 'user@example.com', expected: 'user@example.com' },
        // Notion accepts any text in an email field; only a real address becomes a mailto link.
        { input: 'not-an-email', expected: 'not-an-email' },
        { input: 'a b@example.com', expected: 'a b@example.com' },
        { input: null, expected: null },
      ],
      invalid: ['', '   ', 'a@example.com\nBcc:x@y.com', 'x'.repeat(321), 123],
    },
    {
      name: 'files',
      prop: { type: 'files', config: {} },
      valid: [
        { input: null, expected: [] },
        { input: [], expected: [] },
        {
          input: [{ fileId: '11111111-1111-4111-8111-111111111111', name: ' a.pdf ' }],
          expected: [{ fileId: '11111111-1111-4111-8111-111111111111', name: 'a.pdf' }],
        },
      ],
      invalid: ['x', {}, [1], [{ fileId: 'nope', name: 'a' }], [{ fileId: '11111111-1111-4111-8111-111111111111', name: '' }]],
    },
    {
      name: 'phone',
      prop: { type: 'phone', config: {} },
      valid: [
        { input: '+1 (415) 555-0132', expected: '+1 (415) 555-0132' },
        { input: '020 7946 0958', expected: '020 7946 0958' },
        { input: '+49 30 123456', expected: '+49 30 123456' },
        { input: '5551234', expected: '5551234' },
        { input: '  +1 415 555 0132  ', expected: '+1 415 555 0132' },
        { input: null, expected: null },
        { input: '', expected: null },
      ],
      invalid: [
        'abc',
        '1',
        '555 1234 5678 9012 3456',
        '555 1234 5678 9012 345 7',
        'a@b.com',
        '555\n1234',
        'https://example.com',
        123,
        true,
      ],
    },
    {
      name: 'relation (many)',
      prop: { type: 'relation', config: RELATION_MANY_CONFIG },
      valid: [
        { input: [UUID_1, UUID_2], expected: [UUID_1, UUID_2] },
        { input: [UUID_1, UUID_1], expected: [UUID_1] },
        { input: [], expected: [] },
        { input: null, expected: [] },
      ],
      invalid: [['bad-id'], UUID_1, [42]],
    },
    {
      name: 'relation (one)',
      prop: { type: 'relation', config: RELATION_ONE_CONFIG },
      valid: [
        { input: [UUID_1], expected: [UUID_1] },
        { input: [], expected: [] },
      ],
      invalid: [[UUID_1, UUID_2]],
    },
    {
      name: 'rollup (read-only)',
      prop: { type: 'rollup', config: ROLLUP_CONFIG },
      valid: [],
      invalid: [0, null, '100%'],
    },
    {
      name: 'formula (read-only)',
      prop: { type: 'formula', config: { expression: '1 + 1', resultType: 'number' } },
      valid: [],
      invalid: [2, null, '2', { error: 'x' }],
    },
    {
      name: 'autonumber (read-only)',
      prop: { type: 'autonumber', config: { prefix: 'ID' } },
      valid: [],
      invalid: [1, null, 'ID-1'],
    },
    {
      name: 'created_time (read-only)',
      prop: { type: 'created_time', config: {} },
      valid: [],
      invalid: ['2026-11-20T00:00:00Z', null],
    },
    {
      name: 'last_edited_time (read-only)',
      prop: { type: 'last_edited_time', config: {} },
      valid: [],
      invalid: ['2026-11-20T00:00:00Z', null],
    },
    {
      name: 'created_by (read-only)',
      prop: { type: 'created_by', config: {} },
      valid: [],
      invalid: [UUID_1, null],
    },
    {
      name: 'last_edited_by (read-only)',
      prop: { type: 'last_edited_by', config: {} },
      valid: [],
      invalid: [UUID_1, null],
    },
  ];

  // Ensure every single property type is covered.
  const coveredTypes = new Set(cases.map((c) => c.prop.type));
  for (const t of PROPERTY_TYPES) {
    assert.ok(coveredTypes.has(t), `missing test coverage for property type ${t}`);
  }

  for (const tc of cases) {
    for (const v of tc.valid) {
      const res = validateCellValue(tc.prop, v.input);
      assert.equal(res.ok, true, `${tc.name} should accept ${JSON.stringify(v.input)}: ${!res.ok ? res.error : ''}`);
      if (res.ok) {
        assert.deepEqual(res.value, v.expected, `${tc.name} normalized value`);
      }
    }
    for (const bad of tc.invalid) {
      const res = validateCellValue(tc.prop, bad);
      assert.equal(res.ok, false, `${tc.name} should reject ${JSON.stringify(bad)}`);
    }
  }
});

test('property config validation and type-change compatibility', () => {
  assert.equal(validatePropertyConfig('number', { format: 'currency', precision: 2, currency: 'CAD' }).ok, true);
  assert.equal(validatePropertyConfig('number', { format: 'bogus' }).ok, false);
  assert.equal(validatePropertyConfig('select', SELECT_CONFIG).ok, true);
  // Duplicate option ids rejected.
  assert.equal(
    validatePropertyConfig('select', {
      options: [
        { id: UUID_1, name: 'A', color: 'gray' },
        { id: UUID_1, name: 'B', color: 'blue' },
      ],
    }).ok,
    false,
  );
  assert.equal(validatePropertyConfig('status', STATUS_CONFIG).ok, true);
  assert.equal(
    validatePropertyConfig('status', {
      options: [{ id: UUID_1, name: 'X', color: 'gray', group: 'invalid_group' }],
    }).ok,
    false,
  );
  assert.equal(validatePropertyConfig('relation', { targetDatabaseId: UUID_1, limit: 'one' }).ok, true);
  assert.equal(validatePropertyConfig('relation', {}).ok, false);
  assert.equal(validatePropertyConfig('rollup', ROLLUP_CONFIG).ok, true);
  assert.equal(validatePropertyConfig('rollup', { relationPropertyId: UUID_1, fn: 'unknown' }).ok, false);

  // Type change rules: only text <-> url <-> email.
  assert.equal(canChangePropertyType('text', 'url'), true);
  assert.equal(canChangePropertyType('url', 'email'), true);
  assert.equal(canChangePropertyType('email', 'text'), true);
  assert.equal(canChangePropertyType('title', 'text'), false);
  assert.equal(canChangePropertyType('text', 'title'), false);
  assert.equal(canChangePropertyType('text', 'number'), false);
  assert.equal(canChangePropertyType('select', 'multi_select'), false);
});

test('parseIsoDateToEpochMs rejects impossible calendar dates', () => {
  assert.notEqual(parseIsoDateToEpochMs('2024-02-29'), null); // leap year
  assert.equal(parseIsoDateToEpochMs('2026-02-29'), null); // non-leap year
  assert.equal(parseIsoDateToEpochMs('2026-04-31'), null);
  assert.notEqual(parseIsoDateToEpochMs('2026-11-20T12:30:00-05:00'), null);
  assert.equal(parseIsoDateToEpochMs('2026-11-20T25:00:00Z'), null);
  // a date-time whose calendar day does not exist is refused whatever its offset
  assert.equal(parseIsoDateToEpochMs('2026-02-30T10:00:00Z'), null);
  assert.equal(parseIsoDateToEpochMs('2026-04-31T10:00:00+01:00'), null);
  assert.equal(parseIsoDateToEpochMs('2026-02-29T00:00:00Z'), null);
  assert.notEqual(parseIsoDateToEpochMs('2024-02-29T00:00:00Z'), null);
});

test('filter AST validation enforces op allowlist, depth <= 4, conditions <= 20, and scalar/array values', () => {
  // Valid nested filter at depth 4.
  const depth4 = {
    and: [
      {
        or: [
          {
            and: [{ propertyId: UUID_1, op: 'eq', value: 'x' }],
          },
        ],
      },
    ],
  };
  assert.equal(filterAstSchema.safeParse(depth4).success, true);

  // Depth 5 rejected.
  const depth5 = {
    and: [{ or: [{ and: [{ or: [{ propertyId: UUID_1, op: 'eq', value: 'x' }] }] }] }],
  };
  assert.equal(filterAstSchema.safeParse(depth5).success, false);

  // 20 conditions allowed, 21 rejected.
  const leaf = { propertyId: UUID_1, op: 'eq', value: 'v' };
  assert.equal(filterAstSchema.safeParse({ and: Array.from({ length: 20 }, () => leaf) }).success, true);
  assert.equal(filterAstSchema.safeParse({ and: Array.from({ length: 21 }, () => leaf) }).success, false);

  // Unknown op rejected.
  assert.equal(filterAstSchema.safeParse({ propertyId: UUID_1, op: 'sql_raw', value: '1=1' }).success, false);

  // Non-parameterisable object payload rejected.
  assert.equal(filterAstSchema.safeParse({ propertyId: UUID_1, op: 'eq', value: { $ne: 1 } }).success, false);

  // Sort capped at 3.
  assert.equal(
    sortSpecSchema.safeParse([
      { propertyId: UUID_1, direction: 'asc' },
      { propertyId: UUID_2, direction: 'desc' },
      { propertyId: UUID_3, direction: 'asc' },
    ]).success,
    true,
  );
  assert.equal(
    sortSpecSchema.safeParse([
      { propertyId: UUID_1, direction: 'asc' },
      { propertyId: UUID_2, direction: 'desc' },
      { propertyId: UUID_3, direction: 'asc' },
      { propertyId: UUID_1, direction: 'desc' },
    ]).success,
    false,
  );
});

test('text cells: null clears, only strings are stored, and the length limit is enforced', () => {
  const prop = { type: 'text' as const, config: {} };
  assert.deepEqual(validateCellValue(prop, null), { ok: true, value: null });
  assert.deepEqual(validateCellValue(prop, 'hello'), { ok: true, value: 'hello' });
  assert.deepEqual(validateCellValue(prop, 12), { ok: false, error: 'text must be a string or null' });
  assert.equal(validateCellValue(prop, 'x'.repeat(10_000)).ok, true);
  assert.deepEqual(validateCellValue(prop, 'x'.repeat(10_001)), { ok: false, error: 'text exceeds 10000 characters' });
});

test('isLinkableEmail links real addresses only', () => {
  assert.equal(isLinkableEmail('user@example.com'), true);
  assert.equal(isLinkableEmail('not-an-email'), false);
  assert.equal(isLinkableEmail('a b@example.com'), false);
});

test('relation cells: a list over a limit is accepted when the cell already shows every link of it', () => {
  const ids = Array.from({ length: MAX_RELATION_ITEMS + 1 }, (_, i) => `${String(i).padStart(8, '0')}-1111-4111-8111-111111111111`);
  const many = { type: 'relation' as const, config: RELATION_MANY_CONFIG };
  const one = { type: 'relation' as const, config: RELATION_ONE_CONFIG };
  const tooMany = { ok: false, error: `relation exceeds ${MAX_RELATION_ITEMS} items` };
  const onlyOne = { ok: false, error: 'relation property allows at most one linked row' };
  assert.deepEqual(validateCellValue(many, ids), tooMany);
  assert.deepEqual(validateCellValue(many, ids, new Set(ids)), { ok: true, value: ids });
  assert.deepEqual(validateCellValue(many, ids, new Set(ids.slice(1))), tooMany, 'one link is new');
  const two = ids.slice(0, 2);
  assert.deepEqual(validateCellValue(one, two), onlyOne);
  assert.deepEqual(validateCellValue(one, two, new Set(ids)), { ok: true, value: two });
  assert.deepEqual(validateCellValue(one, two, new Set(two.slice(1))), onlyOne);
  assert.deepEqual(validateCellValue(one, ids.slice(5, 6), new Set(two)), { ok: true, value: ids.slice(5, 6) }, 'one link can always be set');
});
