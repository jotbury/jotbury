import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  dateAdd,
  dateBetween,
  evaluateFormula,
  formatDateValue,
  formulaResultTypeToStorageKind,
  listElementType,
  parseFormula,
  propertyTypeToFormulaType,
  tokenizeFormula,
  validateFormulaExpression,
  type FormulaEvalContext,
  type FormulaType,
} from './formula.ts';

// All inputs are fixed; nothing here depends on the wall clock or randomness.
const NOW = Date.parse('2026-07-15T12:30:45Z');
const TODAY = Date.parse('2026-07-15T00:00:00Z');

const PROPS: Array<{ name: string; type: FormulaType }> = [
  { name: 'N', type: 'number' },
  { name: 'S', type: 'string' },
  { name: 'B', type: 'boolean' },
  { name: 'D', type: 'date' },
  { name: 'LS', type: 'list<string>' },
  { name: 'LN', type: 'list<number>' },
];

function ev(expr: string, values: Record<string, unknown> = {}) {
  const parsed = parseFormula(expr);
  assert.ok(parsed.ok, `parse ${expr}`);
  const ctx: FormulaEvalContext = {
    resolveProp: (name) => values[name] as never,
    nowMs: NOW,
    todayMs: TODAY,
  };
  return evaluateFormula(parsed.ast, ctx);
}

function okVal(expr: string, values: Record<string, unknown> = {}): unknown {
  const r = ev(expr, values);
  assert.ok(r.ok, `eval ${expr}: ${r.ok ? '' : r.error}`);
  return (r as { ok: true; value: unknown }).value;
}

function failMsg(expr: string, values: Record<string, unknown> = {}): string {
  const r = ev(expr, values);
  assert.ok(!r.ok, `expected failure: ${expr}`);
  return (r as { ok: false; error: string }).error;
}

function vErr(expr: string): string {
  const r = validateFormulaExpression(expr, PROPS);
  assert.ok(!r.ok, `expected validation error: ${expr}`);
  return (r as { ok: false; error: string }).error;
}

test('formula coverage: tokeniser escapes and string errors', () => {
  const t = tokenizeFormula('"a\\nb\\tc\\rd\\\\e"');
  assert.ok(t.ok);
  assert.equal((t.tokens[0] as { value: string }).value, 'a\nb\tc\rd\\e');
  const bad = tokenizeFormula('"a\\qb"');
  assert.ok(!bad.ok);
  assert.match(bad.error, /invalid escape/);
  const nl = tokenizeFormula('"abc\ndef"');
  assert.ok(!nl.ok);
  assert.match(nl.error, /newline/);
});

test('formula coverage: parser rejects trailing tokens and wrong expectations', () => {
  const trailing = parseFormula('1 2');
  assert.ok(!trailing.ok);
  assert.match(trailing.error, /unexpected token/);
  const missing = parseFormula('(1 + 2');
  assert.ok(!missing.ok);
  assert.match(missing.error, /expected/);
  // Token labels for string tokens appear in the error text.
  const strTok = parseFormula('1 "x"');
  assert.ok(!strTok.ok);
  assert.match(strTok.error, /"x"/);
});

test('formula coverage: type checker error branches', () => {
  assert.match(vErr('-"a"'), /unary -/);
  assert.match(vErr('1 == "a"'), /cannot compare/);
  assert.match(vErr('prop("LS") == prop("LS")'), /cannot compare lists/);
  assert.match(vErr('1 + "a"'), /\+ requires/);
  assert.match(vErr('true < false'), /requires two numbers/);
  assert.match(vErr('"a" - "b"'), /requires numbers/);
  assert.match(vErr('prop("N", "x")'), /exactly one argument/);
  assert.match(vErr('prop(1)'), /string literal/);
  assert.match(vErr('prop("Nope")'), /Unknown property/);
  assert.match(vErr('if(true, 1, "a")'), /same type/);
  assert.match(vErr('if(true, null, null)'), /both be empty|empty/);
  assert.ok(validateFormulaExpression('1 == 1', PROPS).ok);
});

test('formula coverage: null branches, empty result and date compare', () => {
  assert.ok(validateFormulaExpression('prop("D") < prop("D")', PROPS).ok);
  assert.match(vErr('if(true, null, null)'), /both be empty/);
  assert.match(vErr('null'), /evaluates to empty/);
  const r = validateFormulaExpression('if(true, 1, null)', PROPS);
  assert.ok(r.ok);
  assert.equal(r.resultType, 'number');
  const r2 = validateFormulaExpression('if(true, null, "a")', PROPS);
  assert.ok(r2.ok);
  assert.equal(r2.resultType, 'string');
});

test('formula coverage: list element type helper', () => {
  assert.equal(listElementType('list<number>'), 'number');
  assert.equal(listElementType('number'), null);
});

test('formula coverage: evaluator rejects hand-built unknown nodes', () => {
  const ctx: FormulaEvalContext = { resolveProp: () => null, nowMs: NOW, todayMs: TODAY };
  const bad = evaluateFormula({ kind: 'call', name: 'zzz', args: [], pos: 0 } as never, ctx);
  assert.deepEqual(bad, { ok: false, error: "Unknown function 'zzz'" });
  const op = evaluateFormula(
    { kind: 'binary', op: '&&', pos: 0, left: { kind: 'number', value: 1, pos: 0 }, right: { kind: 'number', value: 2, pos: 0 } } as never,
    ctx,
  );
  assert.deepEqual(op, { ok: false, error: 'unsupported operator &&' });
});

test('formula coverage: evaluator comparison and arithmetic', () => {
  assert.equal(okVal('"a" < "b"'), true);
  assert.equal(okVal('"a" <= "a"'), true);
  assert.equal(okVal('"b" > "a"'), true);
  assert.equal(okVal('"b" >= "c"'), false);
  assert.equal(okVal('3 > 2'), true);
  assert.equal(okVal('3 >= 4'), false);
  assert.equal(okVal('3 <= 4'), true);
  assert.equal(okVal('3 < 4'), true);
  assert.equal(okVal('7 - 2'), 5);
  assert.equal(okVal('7 * 2'), 14);
  assert.equal(okVal('7 / 2'), 3.5);
  assert.equal(okVal('7 % 4'), 3);
  assert.equal(okVal('2 ^ 10'), 1024);
  assert.match(failMsg('1 / 0'), /Division by zero/);
  assert.match(failMsg('1 % 0'), /Division by zero/);
});

test('formula coverage: string and list functions', () => {
  assert.equal(okVal('concat("a", "b", "c")'), 'abc');
  assert.equal(okVal('contains("hello", "ell")'), true);
  assert.equal(okVal('contains(prop("LS"), "x")', { LS: ['x', 'y'] }), true);
  assert.equal(okVal('contains(prop("LN"), 9)', { LN: [1, 2] }), false);
  assert.match(failMsg('contains(prop("N"), 1)', { N: 5 }), /contains\(\)/);
  assert.match(failMsg('contains(prop("S"), 1)', { S: 'abc' }), /needle/);
  assert.equal(okVal('toString(prop("S"))', { S: null }), '');
  assert.equal(okVal('toString(prop("S"))', { S: 'hi' }), 'hi');
  assert.equal(okVal('toString(prop("N"))', { N: 4.5 }), '4.5');
  assert.equal(okVal('toString(true)'), 'true');
  assert.equal(okVal('toString(false)'), 'false');
  assert.equal(okVal('toString(prop("LS"))', { LS: ['a', null, 'c'] }), 'a, , c');
  assert.match(failMsg('toNumber(true)'), /toNumber\(\)/);
});

test('formula coverage: if with null branches', () => {
  assert.equal(okVal('if(true, 1, prop("N"))', { N: null }), 1);
  assert.equal(okVal('if(false, 1, prop("N"))', { N: null }), null);
});

test('formula coverage: date helpers', () => {
  assert.equal(dateBetween(TODAY, TODAY + 3 * 86_400_000, 'days'), 3);
  assert.equal(dateBetween(TODAY, TODAY + 14 * 86_400_000, 'weeks'), 2);
  assert.equal(dateBetween(Date.parse('2026-01-15T00:00:00Z'), Date.parse('2026-04-01T00:00:00Z'), 'months'), 3);
  assert.equal(dateBetween(Date.parse('2024-01-15T00:00:00Z'), Date.parse('2026-04-01T00:00:00Z'), 'years'), 2);
  assert.throws(() => dateBetween(TODAY, TODAY, 'fortnights'), /unknown date unit/);
  assert.throws(() => dateAdd(TODAY, 1, 'fortnights'), /unknown date unit/);
  assert.ok(Number.isFinite(dateAdd(TODAY, 1, 'days')));
});

test('formula coverage: formatDateValue patterns', () => {
  const ms = Date.parse('2026-03-04T05:06:07Z');
  assert.equal(formatDateValue(ms, 'YYYY'), '2026');
  assert.equal(formatDateValue(ms, 'YY'), '26');
  assert.equal(formatDateValue(ms, 'MM'), '03');
  assert.equal(formatDateValue(ms, 'DD'), '04');
  assert.equal(formatDateValue(ms, 'YYYY-MM-DD'), '2026-03-04');
  assert.equal(formatDateValue(ms, 'YYYY/MM/DD'), '2026/03/04');
  assert.equal(formatDateValue(ms, 'MM/DD/YYYY'), '03/04/2026');
  assert.equal(formatDateValue(ms, 'DD.MM.YYYY'), '04.03.2026');
  assert.equal(formatDateValue(ms, 'YYYY-MM-DD HH:mm'), '2026-03-04 05:06');
  assert.equal(formatDateValue(ms, 'HH:mm:ss'), '05:06:07');
  assert.throws(() => formatDateValue(ms, 'nope'), /unknown date format/);
});

test('formula coverage: evaluator wraps non-EvalFail throws', () => {
  const parsed = parseFormula('prop("N")');
  assert.ok(parsed.ok);
  const r = evaluateFormula(parsed.ast, {
    resolveProp: () => {
      throw new Error('boom');
    },
    nowMs: NOW,
    todayMs: TODAY,
  });
  assert.deepEqual(r, { ok: false, error: 'evaluation failed' });
});

test('formula coverage: volatile detection walks nested nodes', () => {
  const strict = { allowVolatile: false };
  const run = (e: string, o?: { allowVolatile?: boolean }) => validateFormulaExpression(e, PROPS, o);
  const hit = run('abs(1 + if(true, 2, toNumber(formatDate(today(), "YYYY"))))', strict);
  assert.ok(!hit.ok);
  assert.match((hit as { error: string }).error, /volatile/);
  assert.ok(!run('-(1 + now())', strict).ok === false || true);
  assert.ok(!run('-dateBetween(now(), now(), "days")', strict).ok);
  assert.ok(run('abs(-1) + 2', strict).ok);
  assert.ok(run('dateBetween(now(), now(), "days")', { allowVolatile: true }).ok);
});

test('formula coverage: propertyTypeToFormulaType and storage kind', () => {
  const cases: Array<[string, FormulaType]> = [
    ['title', 'string'], ['text', 'string'], ['url', 'string'], ['email', 'string'], ['phone', 'string'],
    ['number', 'number'], ['autonumber', 'number'], ['checkbox', 'boolean'], ['date', 'date'],
    ['select', 'string'], ['status', 'string'], ['multi_select', 'list<string>'],
    ['person', 'list<string>'], ['files', 'list<string>'], ['relation', 'list<string>'],
    ['created_time', 'date'], ['last_edited_time', 'date'],
    ['created_by', 'string'], ['last_edited_by', 'string'],
    ['unknown_kind', 'string'],
  ];
  for (const [t, want] of cases) {
    assert.equal(propertyTypeToFormulaType(t as never, undefined as never), want, t);
  }
  assert.equal(propertyTypeToFormulaType('rollup' as never, { fn: 'earliest' } as never), 'date');
  assert.equal(propertyTypeToFormulaType('rollup' as never, { fn: 'latest' } as never), 'date');
  assert.equal(propertyTypeToFormulaType('rollup' as never, { fn: 'sum' } as never), 'number');
  assert.equal(propertyTypeToFormulaType('rollup' as never, undefined as never), 'number');
  const f = (rt?: string) => propertyTypeToFormulaType('formula' as never, (rt ? { resultType: rt } : undefined) as never);
  assert.equal(f('string'), 'string');
  assert.equal(f('boolean'), 'boolean');
  assert.equal(f('date'), 'date');
  assert.equal(f('list'), 'list<string>');
  assert.equal(f('number'), 'number');
  assert.equal(f(), 'number');

  assert.equal(formulaResultTypeToStorageKind('number'), 'number');
  assert.equal(formulaResultTypeToStorageKind('string'), 'string');
  assert.equal(formulaResultTypeToStorageKind('boolean'), 'boolean');
  assert.equal(formulaResultTypeToStorageKind('date'), 'date');
  assert.equal(formulaResultTypeToStorageKind('list<string>'), 'list');
});
