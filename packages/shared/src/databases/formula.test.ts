import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MAX_FORMULA_DEPTH,
  MAX_FORMULA_EVAL_STEPS,
  MAX_FORMULA_LENGTH,
  evaluateFormula,
  parseFormula,
  propertyTypeToFormulaType,
  tokenizeFormula,
  validateFormulaExpression,
  type FormulaEvalContext,
  type FormulaNode,
  type FormulaType,
} from './formula.ts';

const PROPS: Array<{ name: string; type: FormulaType }> = [
  { name: 'Qty', type: 'number' },
  { name: 'Price', type: 'number' },
  { name: 'Label', type: 'string' },
  { name: 'Done', type: 'boolean' },
  { name: 'Due', type: 'date' },
  { name: 'Tags', type: 'list<string>' },
  { name: 'Scores', type: 'list<number>' },
  { name: 'Total', type: 'number' },
];

function validate(expr: string) {
  return validateFormulaExpression(expr, PROPS);
}

function evalExpr(expr: string, values: Record<string, unknown> = {}) {
  const parsed = parseFormula(expr);
  assert.ok(parsed.ok, `parse: ${parsed.ok ? '' : parsed.error}`);
  const ctx: FormulaEvalContext = {
    resolveProp: (name) => values[name] as never,
    nowMs: Date.parse('2026-07-15T12:30:00Z'),
    todayMs: Date.parse('2026-07-15T00:00:00Z'),
  };
  return evaluateFormula(parsed.ast, ctx);
}

/** Evaluate and assert success, returning the value. */
function val(expr: string, values: Record<string, unknown> = {}): unknown {
  const r = evalExpr(expr, values);
  assert.ok(r.ok, `eval ${expr}: ${r.ok ? '' : r.error}`);
  return (r as { ok: true; value: unknown }).value;
}

test('tokeniser: numbers, strings, identifiers, operators', () => {
  const t = tokenizeFormula('  1.5e3 + "a\\"b" + _x == ( 2 )');
  assert.ok(t.ok);
  assert.equal(t.tokens.length, 10);
  assert.deepEqual(
    t.tokens.map((x) => (x.kind === 'eof' ? 'eof' : `${x.kind}:${'value' in x ? x.value : ''}`)),
    ['number:1500', 'op:+', 'string:a"b', 'op:+', 'ident:_x', 'op:==', 'op:(', 'number:2', 'op:)', 'eof'],
  );
  const bad = tokenizeFormula('5 @ 3');
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.equal(bad.position, 2);
});

test('arithmetic operators', () => {
  assert.equal(val('1 + 2 * 3'), 7);
  assert.equal(val('(1 + 2) * 3'), 9);
  assert.equal(val('10 - 4'), 6);
  assert.equal(val('7 % 3'), 1);
  assert.equal(val('2 ^ 10'), 1024);
  assert.equal(val('2 ^ 3 ^ 2'), 512); // right-associative
  assert.equal(val('-5 + 2'), -3);
  assert.equal(val('1 / 4'), 0.25);
});

test('division by zero is a real error', () => {
  const r = evalExpr('1 / 0');
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.error, 'Division by zero');
  const r2 = evalExpr('1 % 0');
  assert.equal(r2.ok, false);
  if (!r2.ok) assert.equal(r2.error, 'Division by zero');
});

test('comparison and logic', () => {
  assert.equal(val('1 < 2'), true);
  assert.equal(val('2 <= 2'), true);
  assert.equal(val('3 > 4'), false);
  assert.equal(val('3 >= 3'), true);
  assert.equal(val('"a" == "a"'), true);
  assert.equal(val('"a" != "b"'), true);
  assert.equal(val('and(true, false)'), false);
  assert.equal(val('or(false, true)'), true);
  assert.equal(val('not(true)'), false);
  assert.equal(val('null == null'), true);
  assert.equal(val('null == 5'), false);
  assert.equal(val('null != 5'), true);
});

test('ternary if()', () => {
  assert.equal(val('if(1 < 2, "y", "n")'), 'y');
  assert.equal(val('if(1 > 2, 1, 2)'), 2);
});

test('string functions', () => {
  assert.equal(val('lower("AbC")'), 'abc');
  assert.equal(val('upper("abc")'), 'ABC');
  assert.equal(val('trim("  x  ")'), 'x');
  assert.equal(val('replace("a-b-c", "-", "/")'), 'a/b/c');
  assert.equal(val('substring("hello", 1, 3)'), 'el');
  assert.equal(val('substring("hello", 1)'), 'ello');
  assert.equal(val('concat("a", "b", "c")'), 'abc');
  assert.equal(val('"a" + "b"'), 'ab');
  assert.equal(val('contains("hello", "ell")'), true);
  assert.equal(val('contains("hello", "xyz")'), false);
  assert.equal(val('length("abcd")'), 4);
});

test('list functions', () => {
  assert.equal(val('sum(prop("Scores"))', { Scores: [1, 2, 3] }), 6);
  assert.equal(val('avg(prop("Scores"))', { Scores: [1, 2, 3, 4] }), 2.5);
  assert.equal(val('count(prop("Tags"))', { Tags: ['a', 'b'] }), 2);
  assert.equal(val('count(null)'), 0);
  assert.equal(val('join(prop("Tags"), ", ")', { Tags: ['a', 'b'] }), 'a, b');
  assert.equal(val('contains(prop("Tags"), "b")', { Tags: ['a', 'b'] }), true);
  assert.equal(val('min(prop("Scores"))', { Scores: [4, 1, 3] }), 1);
  assert.equal(val('max(prop("Scores"))', { Scores: [4, 1, 3] }), 4);
  assert.equal(val('length(prop("Tags"))', { Tags: ['a'] }), 1);
});

test('number functions', () => {
  assert.equal(val('abs(-5)'), 5);
  assert.equal(val('round(2.4)'), 2);
  assert.equal(val('round(2.5)'), 3);
  assert.equal(val('floor(2.9)'), 2);
  assert.equal(val('ceil(2.1)'), 3);
  assert.equal(val('min(3, 1, 2)'), 1);
  assert.equal(val('max(3, 1, 2)'), 3);
  assert.equal(val('toNumber("42")'), 42);
  assert.equal(val('toString(42)'), '42');
  assert.equal(val('toString(true)'), 'true');
  const bad = evalExpr('toNumber("abc")');
  assert.equal(bad.ok, false);
});

test('date functions', () => {
  const due = Date.parse('2026-01-31T00:00:00Z');
  assert.equal(val('year(prop("Due"))', { Due: due }), 2026);
  assert.equal(val('month(prop("Due"))', { Due: due }), 1);
  assert.equal(val('day(prop("Due"))', { Due: due }), 31);
  assert.equal(val('dateAdd(prop("Due"), 1, "days")', { Due: due }), due + 86400000);
  assert.equal(val('dateAdd(prop("Due"), 1, "weeks")', { Due: due }), due + 7 * 86400000);
  // month math clamps the day (Jan 31 + 1 month = Feb 28 in 2026)
  assert.equal(
    val('dateAdd(prop("Due"), 1, "months")', { Due: due }),
    Date.parse('2026-02-28T00:00:00Z'),
  );
  assert.equal(
    val('dateAdd(prop("Due"), 1, "years")', { Due: due }),
    Date.parse('2027-01-31T00:00:00Z'),
  );
  assert.equal(
    val('dateBetween(prop("Due"), dateAdd(prop("Due"), 10, "days"), "days")', { Due: due }),
    10,
  );
  assert.equal(val('formatDate(prop("Due"), "YYYY-MM-DD")', { Due: due }), '2026-01-31');
  assert.equal(val('formatDate(prop("Due"), "MM/DD/YYYY")', { Due: due }), '01/31/2026');
  assert.equal(val('today()'), Date.parse('2026-07-15T00:00:00Z'));
  assert.equal(val('now()'), Date.parse('2026-07-15T12:30:00Z'));
});

test('empty() and prop() of missing cells', () => {
  assert.equal(val('empty(null)'), true);
  assert.equal(val('empty("")'), true);
  assert.equal(val('empty(prop("Qty"))', { Qty: 5 }), false);
  // Empty cell used in other arithmetic than a sum → real per-cell error, not a crash.
  const r = evalExpr('prop("Qty") * 2');
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.error, /expected a number/);
});

test('an empty cell in a sum counts for nothing, as in Notion', () => {
  assert.equal(val('prop("Qty") + 1'), 1);
  assert.equal(val('1 + prop("Qty") + 2 + prop("Qty")'), 3);
  assert.equal(val('"a" + prop("Name")'), 'a');
  assert.equal(val('prop("Qty") + prop("Qty")'), null);
  assert.equal(val('if(prop("Qty") + 80 >= 75, "high", "low")'), 'high');
});

test('type errors are reported with messages', () => {
  const cases: Array<[string, RegExp]> = [
    ['prop("Nope") + 1', /Unknown property 'Nope'/],
    ['1 + "a"', /\+ requires/],
    ['"a" < 1', /< requires/],
    ['if(1, 2, 3)', /if\(\) argument 1 must be boolean/],
    ['if(true, 1, "a")', /if\(\) branches must have the same type/],
    ['unknownfn(1)', /Unknown function 'unknownfn'/],
    ['abs("x")', /abs\(\) argument 1 must be number/],
    ['sum(1)', /sum\(\) argument 1 must be list<number>/],
    ['dateAdd(1, 1, "days")', /dateAdd\(\) argument 1 must be date/],
    ['dateAdd(today(), 1, "fortnights")', /unit must be one of/],
    ['formatDate(today(), "ZZ")', /pattern must be one of/],
    ['and(true)', /and\(\) takes 2 argument\(s\), got 1/],
    ['bare_ident', /unknown identifier/],
  ];
  for (const [expr, re] of cases) {
    const r = validate(expr);
    assert.equal(r.ok, false, `expected type error for: ${expr}`);
    if (!r.ok) assert.match(r.error, re, `for: ${expr} got: ${r.error}`);
  }
});

test('parse errors carry positions', () => {
  const r = parseFormula('1 +');
  assert.equal(r.ok, false);
  if (!r.ok) assert.ok(r.position >= 3);
  const r2 = parseFormula('"unterminated');
  assert.equal(r2.ok, false);
});

test('limits: length, depth, steps', () => {
  const long = '1 + '.repeat(600).trim(); // > 2000 chars
  const r = parseFormula(long);
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.error, /exceeds 2000/);
  assert.ok(long.length > MAX_FORMULA_LENGTH);

  const deep = '(' .repeat(MAX_FORMULA_DEPTH + 2) + '1' + ')'.repeat(MAX_FORMULA_DEPTH + 2);
  const rd = parseFormula(deep);
  assert.equal(rd.ok, false);
  if (!rd.ok) assert.match(rd.error, /depth/);

  // Step limit: build an AST directly (a 2000-char expression cannot exceed the
  // step budget, so the guard is exercised at the AST level).
  let node: FormulaNode = { kind: 'number', value: 1, pos: 0 };
  for (let i = 0; i < MAX_FORMULA_EVAL_STEPS + 10; i++) {
    node = { kind: 'unary', op: 'neg', operand: node, pos: 0 };
  }
  const rs = evaluateFormula(node, {
    resolveProp: () => null,
    nowMs: 0,
    todayMs: 0,
  });
  assert.equal(rs.ok, false);
  if (!rs.ok) assert.match(rs.error, /step limit/);
});

test('hostile input: proto pollution, huge numbers, unicode', () => {
  // __proto__ / constructor as property names: unknown → clean type error, no state change.
  const r1 = validate('prop("__proto__") + 1');
  assert.equal(r1.ok, false);
  const r2 = validate('prop("constructor") == 1');
  assert.equal(r2.ok, false);
  assert.equal(({} as Record<string, unknown>).__proto__, Object.prototype);

  const huge = evalExpr('1e308 * 10');
  assert.equal(huge.ok, false);
  if (!huge.ok) assert.match(huge.error, /out of range|expected a number/);
  const hugeLit = parseFormula('1e999');
  assert.equal(hugeLit.ok, false);

  // Unicode in strings and identifiers.
  assert.equal(val('"héllo" == "héllo"'), true);
  const uni = validate('prop("Название") + 1');
  assert.equal(uni.ok, false); // unknown property, not a crash
  assert.equal(val('upper("ß")'), 'ß'.toUpperCase());
  });

test('deps are collected for cycle detection', () => {
  const p = parseFormula('if(prop("B") > 0, prop("A") + prop("C"), 0)');
  assert.ok(p.ok);
  if (p.ok) assert.deepEqual(p.deps, ['B', 'A', 'C']);
});

test('property type mapping', () => {
  assert.equal(propertyTypeToFormulaType('title', {}), 'string');
  assert.equal(propertyTypeToFormulaType('number', {}), 'number');
  assert.equal(propertyTypeToFormulaType('checkbox', {}), 'boolean');
  assert.equal(propertyTypeToFormulaType('date', {}), 'date');
  assert.equal(propertyTypeToFormulaType('multi_select', {}), 'list<string>');
  assert.equal(propertyTypeToFormulaType('relation', {}), 'list<string>');
  assert.equal(propertyTypeToFormulaType('rollup', { fn: 'sum' }), 'number');
  assert.equal(propertyTypeToFormulaType('rollup', { fn: 'earliest' }), 'date');
  assert.equal(propertyTypeToFormulaType('rollup', { fn: 'show_unique' }), 'list<string>');
  assert.equal(propertyTypeToFormulaType('formula', { resultType: 'date' }), 'date');
  assert.equal(propertyTypeToFormulaType('formula', { resultType: 'list' }), 'list<string>');
});

test('evaluator is a pure tree walk: no eval/Function/regex-from-user', () => {
  // A string that looks like code must stay data.
  assert.equal(val('toString("1 + 1")'), '1 + 1');
  assert.equal(val('prop("Label")', { Label: 'alert(1)' }), 'alert(1)');
  // The AST is a plain data tree.
  const p = parseFormula('1 + 1');
  assert.ok(p.ok);
  if (p.ok) {
    const ast: FormulaNode = p.ast;
    assert.deepEqual(Object.keys(ast).sort(), ['kind', 'left', 'op', 'pos', 'right']);
  }
});

test('review fixes: prototype function lookup, dateAdd range, toString(list), volatile', () => {
  for (const fn of ['constructor()', '__proto__()', 'valueOf()', 'hasOwnProperty("a")']) {
    const r = validate(fn);
    assert.equal(r.ok, false, `${fn} should be rejected`);
    if (!r.ok) assert.match(r.error, /Unknown function/);
  }

  for (const expr of [
    'dateAdd(today(), 1e308, "days")',
    'dateAdd(today(), -1e308, "days")',
    'dateAdd(today(), 1e308, "months")',
    'dateAdd(today(), 1e12, "years")',
  ]) {
    const r = evalExpr(expr);
    assert.equal(r.ok, false, `${expr} should fail`);
    if (!r.ok) assert.match(r.error, /Date out of range/);
  }

  assert.equal(val('toString(prop("Tags"))', { Tags: ['a', 'b'] }), 'a, b');
  assert.equal(val('toString(prop("Tags"))', { Tags: [] }), '');

  const v1 = validateFormulaExpression('now()', PROPS, { allowVolatile: false });
  assert.equal(v1.ok, false);
  if (!v1.ok) {
    assert.equal(
      v1.error,
      'volatile functions are not allowed in stored formulas; use them only in the live preview',
    );
  }
  const v2 = validateFormulaExpression('dateAdd(today(), 1, "days")', PROPS, { allowVolatile: false });
  assert.equal(v2.ok, false);
  const v3 = validateFormulaExpression('now()', PROPS, { allowVolatile: true });
  assert.equal(v3.ok, true);
});

test('new scalar functions: sqrt, sign, clamp, startsWith, endsWith, weekday, startOfMonth, endOfMonth', () => {
  // sqrt
  assert.equal(val('sqrt(9)'), 3);
  assert.equal(val('sqrt(2)'), Math.SQRT2);
  assert.equal(val('sqrt(0)'), 0);
  const negSqrt = evalExpr('sqrt(-1)');
  assert.equal(negSqrt.ok, false);
  if (!negSqrt.ok) assert.equal(negSqrt.error, 'sqrt() of a negative number');

  // sign
  assert.equal(val('sign(42)'), 1);
  assert.equal(val('sign(-42)'), -1);
  assert.equal(val('sign(0)'), 0);
  assert.equal(val('sign(-0)'), 0);
  assert.equal(val('sign(prop("Qty"))', { Qty: -0 }), 0);

  // clamp
  assert.equal(val('clamp(5, 0, 10)'), 5);
  assert.equal(val('clamp(-3, 0, 10)'), 0);
  assert.equal(val('clamp(25, 0, 10)'), 10);
  assert.equal(val('clamp(0, 0, 10)'), 0);
  assert.equal(val('clamp(10, 0, 10)'), 10);
  const badClamp = evalExpr('clamp(5, 10, 0)');
  assert.equal(badClamp.ok, false);
  if (!badClamp.ok) assert.equal(badClamp.error, 'clamp() needs min to be at most max');

  // startsWith & endsWith
  assert.equal(val('startsWith("hello world", "hello")'), true);
  assert.equal(val('startsWith("hello world", "Hello")'), false);
  assert.equal(val('startsWith("hello", "")'), true);
  assert.equal(val('startsWith("", "")'), true);
  assert.equal(val('endsWith("hello world", "world")'), true);
  assert.equal(val('endsWith("hello world", "World")'), false);
  assert.equal(val('endsWith("hello", "")'), true);
  assert.equal(val('endsWith("", "")'), true);

  // weekday (ISO: Monday 1 .. Sunday 7, UTC)
  assert.equal(val('weekday(prop("Due"))', { Due: Date.parse('2026-07-13T23:59:59Z') }), 1); // Monday
  assert.equal(val('weekday(prop("Due"))', { Due: Date.parse('2026-07-15T12:00:00Z') }), 3); // Wednesday
  assert.equal(val('weekday(prop("Due"))', { Due: Date.parse('2026-07-19T00:00:00Z') }), 7); // Sunday

  // startOfMonth & endOfMonth (UTC 00:00:00)
  const jan31 = Date.parse('2026-01-31T15:45:00Z');
  assert.equal(val('startOfMonth(prop("Due"))', { Due: jan31 }), Date.parse('2026-01-01T00:00:00Z'));
  assert.equal(val('endOfMonth(prop("Due"))', { Due: jan31 }), Date.parse('2026-01-31T00:00:00Z'));

  const febLeap = Date.parse('2028-02-15T10:00:00Z');
  assert.equal(val('startOfMonth(prop("Due"))', { Due: febLeap }), Date.parse('2028-02-01T00:00:00Z'));
  assert.equal(val('endOfMonth(prop("Due"))', { Due: febLeap }), Date.parse('2028-02-29T00:00:00Z'));

  const febNonLeap = Date.parse('2026-02-15T10:00:00Z');
  assert.equal(val('startOfMonth(prop("Due"))', { Due: febNonLeap }), Date.parse('2026-02-01T00:00:00Z'));
  assert.equal(val('endOfMonth(prop("Due"))', { Due: febNonLeap }), Date.parse('2026-02-28T00:00:00Z'));

  const apr = Date.parse('2026-04-10T08:00:00Z');
  assert.equal(val('startOfMonth(prop("Due"))', { Due: apr }), Date.parse('2026-04-01T00:00:00Z'));
  assert.equal(val('endOfMonth(prop("Due"))', { Due: apr }), Date.parse('2026-04-30T00:00:00Z'));

  const dec = Date.parse('2026-12-20T23:59:59Z');
  assert.equal(val('startOfMonth(prop("Due"))', { Due: dec }), Date.parse('2026-12-01T00:00:00Z'));
  assert.equal(val('endOfMonth(prop("Due"))', { Due: dec }), Date.parse('2026-12-31T00:00:00Z'));

  const yearOne = Date.parse('0001-02-15T10:00:00Z');
  assert.equal(val('startOfMonth(prop("Due"))', { Due: yearOne }), Date.parse('0001-02-01T00:00:00Z'));
  assert.equal(val('endOfMonth(prop("Due"))', { Due: yearOne }), Date.parse('0001-02-28T00:00:00Z'));

  const year99 = Date.parse('0099-12-15T10:00:00Z');
  assert.equal(val('startOfMonth(prop("Due"))', { Due: year99 }), Date.parse('0099-12-01T00:00:00Z'));
  assert.equal(val('endOfMonth(prop("Due"))', { Due: year99 }), Date.parse('0099-12-31T00:00:00Z'));
});

test('new scalar functions: type checking, arity, null handling, and prop validation', () => {
  const typeErrors: Array<[string, RegExp]> = [
    ['sqrt("4")', /sqrt\(\) argument 1 must be number, got string/],
    ['sign("1")', /sign\(\) argument 1 must be number, got string/],
    ['clamp("1", 0, 10)', /clamp\(\) argument 1 must be number, got string/],
    ['clamp(1, "0", 10)', /clamp\(\) argument 2 must be number, got string/],
    ['clamp(1, 0, "10")', /clamp\(\) argument 3 must be number, got string/],
    ['startsWith(1, "a")', /startsWith\(\) argument 1 must be string, got number/],
    ['startsWith("a", 1)', /startsWith\(\) argument 2 must be string, got number/],
    ['endsWith(1, "a")', /endsWith\(\) argument 1 must be string, got number/],
    ['endsWith("a", 1)', /endsWith\(\) argument 2 must be string, got number/],
    ['weekday(1)', /weekday\(\) argument 1 must be date, got number/],
    ['startOfMonth("2026-01-01")', /startOfMonth\(\) argument 1 must be date, got string/],
    ['endOfMonth(true)', /endOfMonth\(\) argument 1 must be date, got boolean/],
    // wrong argument counts
    ['sqrt()', /sqrt\(\) takes 1 argument\(s\), got 0/],
    ['sqrt(1, 2)', /sqrt\(\) takes 1 argument\(s\), got 2/],
    ['sign()', /sign\(\) takes 1 argument\(s\), got 0/],
    ['sign(1, 2)', /sign\(\) takes 1 argument\(s\), got 2/],
    ['clamp(1, 2)', /clamp\(\) takes 3 argument\(s\), got 2/],
    ['clamp(1, 2, 3, 4)', /clamp\(\) takes 3 argument\(s\), got 4/],
    ['startsWith("a")', /startsWith\(\) takes 2 argument\(s\), got 1/],
    ['endsWith("a", "b", "c")', /endsWith\(\) takes 2 argument\(s\), got 3/],
    ['weekday()', /weekday\(\) takes 1 argument\(s\), got 0/],
    ['startOfMonth(today(), 1)', /startOfMonth\(\) takes 1 argument\(s\), got 2/],
    ['endOfMonth()', /endOfMonth\(\) takes 1 argument\(s\), got 0/],
    // literal null arguments
    ['sqrt(null)', /sqrt\(\) argument 1 must be number, not empty/],
    ['sign(null)', /sign\(\) argument 1 must be number, not empty/],
    ['clamp(null, 0, 10)', /clamp\(\) argument 1 must be number, not empty/],
    ['startsWith(null, "a")', /startsWith\(\) argument 1 must be string, not empty/],
    ['endsWith("a", null)', /endsWith\(\) argument 2 must be string, not empty/],
    ['weekday(null)', /weekday\(\) argument 1 must be date, not empty/],
    ['startOfMonth(null)', /startOfMonth\(\) argument 1 must be date, not empty/],
    ['endOfMonth(null)', /endOfMonth\(\) argument 1 must be date, not empty/],
  ];
  for (const [expr, re] of typeErrors) {
    const r = validate(expr);
    assert.equal(r.ok, false, `expected type error for: ${expr}`);
    if (!r.ok) assert.match(r.error, re, `for: ${expr} got: ${r.error}`);
  }

  // Runtime null property cells behave like year() / lower()
  for (const [expr, re] of [
    ['sqrt(prop("Qty"))', /expected a number/],
    ['sign(prop("Qty"))', /expected a number/],
    ['clamp(prop("Qty"), 0, 10)', /expected a number/],
    ['startsWith(prop("Label"), "a")', /expected a string/],
    ['endsWith(prop("Label"), "a")', /expected a string/],
    ['weekday(prop("Due"))', /expected a date/],
    ['startOfMonth(prop("Due"))', /expected a date/],
    ['endOfMonth(prop("Due"))', /expected a date/],
  ] as Array<[string, RegExp]>) {
    const r = evalExpr(expr, {});
    assert.equal(r.ok, false, `expected runtime error for null prop in: ${expr}`);
    if (!r.ok) assert.match(r.error, re);
  }

  // Property reference validation
  const validPropFormulas: Array<[string, FormulaType]> = [
    ['sqrt(prop("Qty"))', 'number'],
    ['sign(prop("Qty"))', 'number'],
    ['clamp(prop("Qty"), 0, 10)', 'number'],
    ['startsWith(prop("Label"), "pre")', 'boolean'],
    ['endsWith(prop("Label"), "suf")', 'boolean'],
    ['weekday(prop("Due"))', 'number'],
    ['startOfMonth(prop("Due"))', 'date'],
    ['endOfMonth(prop("Due"))', 'date'],
  ];
  for (const [expr, expectedType] of validPropFormulas) {
    const v = validate(expr);
    assert.equal(v.ok, true, `expected valid formula: ${expr}`);
    if (v.ok) assert.equal(v.resultType, expectedType);
  }
});

test('FormulaEditorPopover lists all 41 formula functions with no duplicates', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const popoverPath = resolve(here, '../../../../apps/web/src/databases/FormulaEditorPopover.tsx');
  const src = readFileSync(popoverPath, 'utf8');
  const blockMatch = /export const FORMULA_FUNCTION_REFERENCE[^=]*=\s*\[([\s\S]*?)\n\];/.exec(src);
  assert.ok(blockMatch, 'FORMULA_FUNCTION_REFERENCE block not found');
  const names = Array.from(blockMatch[1].matchAll(/\{\s*name:\s*'([^']+)'/g), (m) => m[1]);
  const expected = [
    'abs', 'round', 'floor', 'ceil', 'sqrt', 'sign', 'clamp', 'min', 'max', 'sum', 'avg', 'count', 'length',
    'concat', 'contains', 'startsWith', 'endsWith', 'lower', 'upper', 'trim', 'replace', 'substring', 'join',
    'toNumber', 'toString', 'empty', 'now', 'today', 'dateAdd', 'dateBetween', 'formatDate', 'year', 'month',
    'day', 'weekday', 'startOfMonth', 'endOfMonth', 'if', 'and', 'or', 'not',
  ];
  assert.equal(names.length, expected.length);
  assert.equal(new Set(names).size, expected.length, 'duplicate function names in FORMULA_FUNCTION_REFERENCE');
  assert.deepEqual(new Set(names), new Set(expected));
});

test('propertyTypeToFormulaType maps files to list<string>', () => {
  assert.equal(propertyTypeToFormulaType('files', {}), 'list<string>');
});
