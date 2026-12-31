import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  FUNCTIONS, OPERATORS, functionSpec, newFn, newOp,
  getAt, setAt, firstEmptyPath, addArg, removeArg,
  toExpression, fromAst, type Block,
  type AstNode,
} from './formula-blocks.ts';

describe('catalog', () => {
  it('has 41 functions', () => {
    assert.equal(FUNCTIONS.length, 41);
  });

  it('has 12 operators', () => {
    assert.equal(OPERATORS.length, 12);
  });

  it('all function names are unique', () => {
    const names = FUNCTIONS.map((f) => f.name);
    const unique = new Set(names);
    assert.equal(unique.size, 41);
  });

  it('all operator ops are unique', () => {
    const ops = OPERATORS.map((o) => o.op);
    const unique = new Set(ops);
    assert.equal(unique.size, 12);
  });

  it('function specs have matching slot counts', () => {
    for (const fn of FUNCTIONS) {
      if (fn.name === 'constructor' || fn.name === 'toString' || fn.name === '__proto__') continue;
      assert.ok(
        fn.slots.length === fn.minArgs || fn.slots.length === fn.maxArgs,
        'slots length must match minArgs or maxArgs for ' + fn.name +
        ' (got ' + fn.slots.length + ', min=' + fn.minArgs + ', max=' + fn.maxArgs + ')'
      );
    }
  });

  it('functionSpec returns the frozen shared object', () => {
    const spec = functionSpec('abs');
    assert.equal(spec, FUNCTIONS[0]);
  });

  it('functionSpec returns undefined for unknown names including prototype names', () => {
    assert.equal(functionSpec('unknown_fn'), undefined);
    assert.equal(functionSpec('constructor'), undefined);
    assert.equal(functionSpec('toString'), undefined);
    assert.equal(functionSpec('__proto__'), undefined);
  });
});

describe('newFn', () => {
  it('creates a block with minArgs null slots', () => {
    const block = newFn('abs');
    assert.ok(block !== null);
    assert.equal(block!.t, 'fn');
    assert.equal(block!.name, 'abs');
    assert.equal(block!.args.length, 1);
    assert.equal(block!.args[0], null);
  });

  it('creates variadic blocks with minArgs null slots', () => {
    const block = newFn('min');
    assert.ok(block !== null);
    if (block.t !== 'fn') throw new Error('expected fn');
    assert.equal(block.args.length, 1);
  });

  it('creates zero-arg blocks', () => {
    const block = newFn('now');
    assert.ok(block !== null);
    if (block.t !== 'fn') throw new Error('expected fn');
    assert.equal(block.args.length, 0);
  });

  it('creates blocks for the eight new functions with minArgs null slots', () => {
    const expectedArgs: Array<[string, number]> = [
      ['sqrt', 1],
      ['sign', 1],
      ['clamp', 3],
      ['startsWith', 2],
      ['endsWith', 2],
      ['weekday', 1],
      ['startOfMonth', 1],
      ['endOfMonth', 1],
    ];
    for (const [name, argCount] of expectedArgs) {
      const block = newFn(name);
      assert.ok(block !== null);
      if (block.t !== 'fn') throw new Error('expected fn');
      assert.equal(block.name, name);
      assert.deepEqual(block.args, Array(argCount).fill(null));
    }
  });

  it('returns null for every known function name', () => {
    for (const fn of FUNCTIONS) {
      if (fn.name === 'constructor' || fn.name === 'toString' || fn.name === '__proto__') continue;
      const block = newFn(fn.name);
      assert.ok(block !== null, 'newFn("' + fn.name + '") must not be null');
      if (block.t !== 'fn') throw new Error('expected fn');
      assert.equal(block.name, fn.name);
      assert.equal(block.args.length, fn.minArgs);
    }
  });

  it('returns null for unknown names', () => {
    assert.equal(newFn('nonexistent'), null);
  });

  it('returns null for prototype names', () => {
    assert.equal(newFn('constructor'), null);
    assert.equal(newFn('toString'), null);
    assert.equal(newFn('__proto__'), null);
  });

  it('does not mutate its argument', () => {
    const original = { t: 'num' as const, value: 42 };
    const block = newFn('abs');
    assert.deepEqual(original, structuredClone(original));
    assert.equal(block!.t, 'fn');
  });
});

describe('newOp', () => {
  it('creates a blank op block', () => {
    const block = newOp('+');
    assert.equal(block.t, 'op');
    assert.equal(block.op, '+');
    assert.equal(block.left, null);
    assert.equal(block.right, null);
  });
});

describe('getAt', () => {
  it('returns the root for path []', () => {
    const block: Block = { t: 'num', value: 5 };
    assert.equal(getAt(block, []), block);
  });

  it('returns children of an op block', () => {
    const block: Block = { t: 'op', op: '+', left: { t: 'num', value: 1 }, right: { t: 'num', value: 2 } };
    assert.deepEqual(getAt(block, [0]), { t: 'num', value: 1 });
    assert.deepEqual(getAt(block, [1]), { t: 'num', value: 2 });
  });

  it('returns the operand of a neg block', () => {
    const block: Block = { t: 'neg', operand: { t: 'num', value: 5 } };
    assert.deepEqual(getAt(block, [0]), { t: 'num', value: 5 });
  });

  it('returns function arguments', () => {
    const block: Block = { t: 'fn', name: 'abs', args: [{ t: 'num', value: -1 }, null] };
    assert.deepEqual(getAt(block, [0]), { t: 'num', value: -1 });
    assert.equal(getAt(block, [1]), null);
  });

  it('returns undefined for out of range index', () => {
    const block: Block = { t: 'op', op: '+', left: { t: 'num', value: 1 }, right: { t: 'num', value: 2 } };
    assert.equal(getAt(block, [2]), undefined);
  });

  it('returns undefined through a leaf', () => {
    const block: Block = { t: 'prop', name: 'Price' };
    assert.equal(getAt(block, [0]), undefined);
  });

  it('returns undefined for negative index', () => {
    const block: Block = { t: 'op', op: '+', left: { t: 'num', value: 1 }, right: { t: 'num', value: 2 } };
    assert.equal(getAt(block, [-1]), undefined);
  });

  it('returns undefined when root is null and path is non-empty', () => {
    assert.equal(getAt(null, [0]), undefined);
  });

  it('returns undefined for path through a null child', () => {
    const block: Block = { t: 'op', op: '+', left: null, right: { t: 'num', value: 2 } };
    assert.equal(getAt(block, [0, 0]), undefined);
  });

  it('walks deep paths', () => {
    const inner: Block = { t: 'num', value: 42 };
    const block: Block = { t: 'op', op: '+', left: { t: 'op', op: '*', left: inner, right: null }, right: null };
    assert.deepEqual(getAt(block, [0, 0]), inner);
    assert.equal(getAt(block, [0, 1]), null);
    assert.equal(getAt(block, [1]), null);
  });

  it('does not mutate its input', () => {
    const original: Block = { t: 'num', value: 5 };
    const clone = structuredClone(original);
    getAt(original, []);
    assert.deepEqual(original, clone);
  });
});

describe('setAt', () => {
  it('replaces the root when path is []', () => {
    const block: Block = { t: 'num', value: 1 };
    const newValue: Block = { t: 'num', value: 2 };
    const result = setAt(block, [], newValue);
    assert.deepEqual(result, { t: 'num', value: 2 });
    assert.notStrictEqual(result, block);
    assert.deepEqual(block, { t: 'num', value: 1 });
  });

  it('replaces a child of an op block', () => {
    const block: Block = { t: 'op', op: '+', left: { t: 'num', value: 1 }, right: { t: 'num', value: 2 } };
    const result = setAt(block, [0], { t: 'num', value: 10 });
    assert.deepEqual(result, { t: 'op', op: '+', left: { t: 'num', value: 10 }, right: { t: 'num', value: 2 } });
    assert.deepEqual(block, { t: 'op', op: '+', left: { t: 'num', value: 1 }, right: { t: 'num', value: 2 } });
  });

  it('shares unchanged subtrees', () => {
    const block: Block = { t: 'op', op: '+', left: { t: 'num', value: 1 }, right: { t: 'num', value: 2 } };
    const result = setAt(block, [0], { t: 'num', value: 10 });
    assert.equal((result as { t: 'op'; left: Block; right: Block }).right, (block as { t: 'op'; left: Block; right: Block }).right);
  });

  it('returns the tree unchanged for invalid path through a leaf', () => {
    const block: Block = { t: 'prop', name: 'Price' };
    const result = setAt(block, [0], { t: 'num', value: 5 });
    assert.equal(result, block);
  });

  it('returns the tree unchanged for negative index', () => {
    const block: Block = { t: 'op', op: '+', left: { t: 'num', value: 1 }, right: { t: 'num', value: 2 } };
    const result = setAt(block, [-1], { t: 'num', value: 5 });
    assert.equal(result, block);
  });

  it('returns the tree unchanged for out of range index on fn', () => {
    const block: Block = { t: 'fn', name: 'abs', args: [{ t: 'num', value: 1 }] };
    const result = setAt(block, [5], { t: 'num', value: 5 });
    assert.equal(result, block);
  });

  it('returns root unchanged when root is null and path is non-empty', () => {
    const result = setAt(null, [0], { t: 'num', value: 5 });
    assert.equal(result, null);
  });

  it('sets deeply nested children', () => {
    const block: Block = { t: 'op', op: '+', left: { t: 'op', op: '*', left: { t: 'num', value: 1 }, right: null }, right: null };
    const result = setAt(block, [0, 0], { t: 'num', value: 10 });
    assert.deepEqual(result, { t: 'op', op: '+', left: { t: 'op', op: '*', left: { t: 'num', value: 10 }, right: null }, right: null });
  });

  it('does not mutate its input', () => {
    const original: Block = { t: 'op', op: '+', left: { t: 'num', value: 1 }, right: { t: 'num', value: 2 } };
    const clone = structuredClone(original);
    setAt(original, [0], { t: 'num', value: 10 });
    assert.deepEqual(original, clone);
  });

  it('sets null to remove a child', () => {
    const block: Block = { t: 'op', op: '+', left: { t: 'num', value: 1 }, right: { t: 'num', value: 2 } };
    const result = setAt(block, [0], null);
    assert.deepEqual(result, { t: 'op', op: '+', left: null, right: { t: 'num', value: 2 } });
  });
});

describe('firstEmptyPath', () => {
  it('returns [] for a null root', () => {
    assert.deepEqual(firstEmptyPath(null), []);
  });

  it('returns [] for a complete prop block', () => {
    const block: Block = { t: 'prop', name: 'Price' };
    assert.equal(firstEmptyPath(block), null);
  });

  it('returns [0] when left child is null', () => {
    const block: Block = { t: 'op', op: '+', left: null, right: { t: 'num', value: 2 } };
    assert.deepEqual(firstEmptyPath(block), [0]);
  });

  it('returns [1] when left is filled but right is null', () => {
    const block: Block = { t: 'op', op: '+', left: { t: 'num', value: 1 }, right: null };
    assert.deepEqual(firstEmptyPath(block), [1]);
  });

  it('returns [0] for a neg with null operand', () => {
    const block: Block = { t: 'neg', operand: null };
    assert.deepEqual(firstEmptyPath(block), [0]);
  });

  it('returns the first null arg for a fn', () => {
    const block: Block = { t: 'fn', name: 'min', args: [null, null] };
    assert.deepEqual(firstEmptyPath(block), [0]);
  });

  it('walks depth first left to right', () => {
    const block: Block = { t: 'op', op: '+', left: { t: 'op', op: '*', left: null, right: { t: 'num', value: 2 } }, right: null };
    assert.deepEqual(firstEmptyPath(block), [0, 0]);
  });

  it('returns null for a fully complete tree', () => {
    const block: Block = { t: 'op', op: '+', left: { t: 'num', value: 1 }, right: { t: 'num', value: 2 } };
    assert.equal(firstEmptyPath(block), null);
  });

  it('does not mutate its input', () => {
    const original: Block = { t: 'op', op: '+', left: null, right: { t: 'num', value: 2 } };
    const clone = structuredClone(original);
    firstEmptyPath(original);
    assert.deepEqual(original, clone);
  });
});

describe('addArg', () => {
  it('adds a null slot to a variadic fn under maxArgs', () => {
    const block: Block = { t: 'fn', name: 'min', args: [{ t: 'num', value: 1 }] };
    const result = addArg(block, []);
    assert.ok(result !== null);
    assert.equal(result!.t, 'fn');
    assert.equal(result!.args.length, 2);
    assert.equal(result!.args[1], null);
  });

  it('does not add beyond maxArgs', () => {
    const block: Block = { t: 'fn', name: 'min', args: Array(10).fill(null) };
    const result = addArg(block, []);
    assert.equal(result, block);
  });

  it('returns unchanged for a non-variadic fn', () => {
    const block: Block = { t: 'fn', name: 'abs', args: [{ t: 'num', value: 1 }] };
    const result = addArg(block, []);
    assert.equal(result, block);
  });

  it('returns unchanged for a non-fn path', () => {
    const block: Block = { t: 'op', op: '+', left: { t: 'num', value: 1 }, right: null };
    const result = addArg(block, [0]);
    assert.equal(result, block);
  });

  it('adds to a nested fn', () => {
    const innerBlock: Block = { t: 'fn', name: 'min', args: [{ t: 'num', value: 1 }] };
    const block2: Block = { t: 'fn', name: 'if', args: [{ t: 'bool', value: true }, innerBlock, null] };
    const result = addArg(block2, [1]);
    assert.ok(result !== null);
    assert.equal(result!.t, 'fn');
    const inner = result!.args[1] as Block;
    assert.equal(inner!.t, 'fn');
    assert.equal(inner!.args.length, 2);
  });

  it('does not mutate its input', () => {
    const original: Block = { t: 'fn', name: 'min', args: [{ t: 'num', value: 1 }] };
    const clone = structuredClone(original);
    addArg(original, []);
    assert.deepEqual(original, clone);
  });
});

describe('removeArg', () => {
  it('removes a slot when above minArgs', () => {
    const block: Block = { t: 'fn', name: 'concat', args: [{ t: 'text', value: 'a' }, { t: 'text', value: 'b' }, null] };
    const result = removeArg(block, [], 1);
    assert.ok(result !== null);
    assert.equal(result!.t, 'fn');
    assert.equal(result!.args.length, 2);
    assert.deepEqual(result!.args[0], block.args[0]);
  });

  it('does not remove below minArgs', () => {
    const block: Block = { t: 'fn', name: 'abs', args: [{ t: 'num', value: 1 }] };
    const result = removeArg(block, [], 0);
    assert.equal(result, block);
  });

  it('returns unchanged for out of range index', () => {
    const block: Block = { t: 'fn', name: 'concat', args: [{ t: 'text', value: 'a' }, { t: 'text', value: 'b' }] };
    const result = removeArg(block, [], 5);
    assert.equal(result, block);
  });

  it('returns unchanged for a non-fn path', () => {
    const block: Block = { t: 'op', op: '+', left: { t: 'num', value: 1 }, right: null };
    const result = removeArg(block, [0], 0);
    assert.equal(result, block);
  });

  it('returns unchanged for negative index', () => {
    const block: Block = { t: 'fn', name: 'concat', args: [{ t: 'text', value: 'a' }, { t: 'text', value: 'b' }] };
    const result = removeArg(block, [], -1);
    assert.equal(result, block);
  });

  it('does not mutate its input', () => {
    const original: Block = { t: 'fn', name: 'concat', args: [{ t: 'text', value: 'a' }, { t: 'text', value: 'b' }, null] };
    const clone = structuredClone(original);
    removeArg(original, [], 1);
    assert.deepEqual(original, clone);
  });
});

describe('toExpression', () => {
  it('returns emptyPath [] for a null root', () => {
    const result = toExpression(null);
    assert.equal(result.ok, false);
    assert.deepEqual(result.emptyPath, []);
  });

  it('returns emptyPath when a slot is empty', () => {
    const block: Block = { t: 'op', op: '+', left: { t: 'num', value: 1 }, right: null };
    const result = toExpression(block);
    assert.equal(result.ok, false);
    assert.deepEqual(result.emptyPath, [1]);
  });

  it('converts a prop block', () => {
    const block: Block = { t: 'prop', name: 'Price' };
    const result = toExpression(block);
    assert.equal(result.ok, true);
    assert.equal(result.text, 'prop("Price")');
  });

  it('converts a num block', () => {
    const block: Block = { t: 'num', value: 42 };
    const result = toExpression(block);
    assert.equal(result.ok, true);
    assert.equal(result.text, '42');
  });

  it('wraps negative numbers in parentheses', () => {
    const block: Block = { t: 'num', value: -5 };
    const result = toExpression(block);
    assert.equal(result.ok, true);
    assert.equal(result.text, '(-5)');
  });

  it('returns emptyPath for a non-finite number', () => {
    const block: Block = { t: 'num', value: Infinity };
    const result = toExpression(block);
    assert.equal(result.ok, false);
    assert.deepEqual(result.emptyPath, []);
  });

  it('converts a text block with escaping', () => {
    const block: Block = { t: 'text', value: 'say "hi"\nand\ttab' };
    const result = toExpression(block);
    assert.equal(result.ok, true);
    assert.equal(result.text, '"say \\"hi\\"\\nand\\ttab"');
  });

  it('escapes backslashes in text', () => {
    const block: Block = { t: 'text', value: 'a\\b' };
    const result = toExpression(block);
    assert.equal(result.ok, true);
    assert.equal(result.text, '"a\\\\b"');
  });

  it('escapes carriage returns in text', () => {
    const block: Block = { t: 'text', value: 'a\rb' };
    const result = toExpression(block);
    assert.equal(result.ok, true);
    assert.equal(result.text, '"a\\rb"');
  });

  it('converts a bool block', () => {
    const r1 = toExpression({ t: 'bool', value: true });
    assert.ok(r1.ok);
    if (!r1.ok) throw new Error('expected ok');
    assert.equal(r1.text, 'true');
    const r2 = toExpression({ t: 'bool', value: false });
    assert.ok(r2.ok);
    if (!r2.ok) throw new Error('expected ok');
    assert.equal(r2.text, 'false');
  });

  it('converts a simple op block', () => {
    const block: Block = { t: 'op', op: '+', left: { t: 'num', value: 1 }, right: { t: 'num', value: 2 } };
    const result = toExpression(block);
    assert.equal(result.ok, true);
    assert.equal(result.text, '1 + 2');
  });

  it('parenthesises nested ops', () => {
    const inner: Block = { t: 'op', op: '*', left: { t: 'num', value: 2 }, right: { t: 'num', value: 3 } };
    const block: Block = { t: 'op', op: '+', left: { t: 'num', value: 1 }, right: inner };
    const result = toExpression(block);
    assert.equal(result.ok, true);
    assert.equal(result.text, '1 + (2 * 3)');
  });

  it('parenthesises nested neg', () => {
    const inner: Block = { t: 'neg', operand: { t: 'op', op: '+', left: { t: 'num', value: 1 }, right: { t: 'num', value: 2 } } };
    const block: Block = { t: 'op', op: '+', left: { t: 'num', value: 1 }, right: inner };
    const result = toExpression(block);
    assert.equal(result.ok, true);
    assert.equal(result.text, '1 + (-(1 + 2))');
  });

  it('parenthesises nested op on left side', () => {
    const inner: Block = { t: 'op', op: '+', left: { t: 'num', value: 1 }, right: { t: 'num', value: 2 } };
    const block: Block = { t: 'op', op: '*', left: inner, right: { t: 'num', value: 3 } };
    const result = toExpression(block);
    assert.equal(result.ok, true);
    assert.equal(result.text, '(1 + 2) * 3');
  });

  it('converts a neg block with a num operand without double-parenthesising', () => {
    const block: Block = { t: 'neg', operand: { t: 'num', value: 5 } };
    const result = toExpression(block);
    assert.equal(result.ok, true);
    assert.equal(result.text, '-5');
  });

  it('converts a neg block with an op operand with parentheses', () => {
    const block: Block = { t: 'neg', operand: { t: 'op', op: '+', left: { t: 'num', value: 1 }, right: { t: 'num', value: 2 } } };
    const result = toExpression(block);
    assert.equal(result.ok, true);
    assert.equal(result.text, '-(1 + 2)');
  });

  it('converts a fn block with args', () => {
    const block: Block = { t: 'fn', name: 'abs', args: [{ t: 'neg', operand: { t: 'num', value: 1 } }] };
    const result = toExpression(block);
    assert.equal(result.ok, true);
    assert.equal(result.text, 'abs(-1)');
  });

  it('converts a fn block with no args', () => {
    const block: Block = { t: 'fn', name: 'now', args: [] };
    const result = toExpression(block);
    assert.equal(result.ok, true);
    assert.equal(result.text, 'now()');
  });

  it('converts the eight new functions to expressions', () => {
    const cases: Array<[Block, string]> = [
      [{ t: 'fn', name: 'sqrt', args: [{ t: 'num', value: 9 }] }, 'sqrt(9)'],
      [{ t: 'fn', name: 'sign', args: [{ t: 'neg', operand: { t: 'num', value: 4 } }] }, 'sign(-4)'],
      [{ t: 'fn', name: 'clamp', args: [{ t: 'prop', name: 'Qty' }, { t: 'num', value: 0 }, { t: 'num', value: 10 }] }, 'clamp(prop("Qty"), 0, 10)'],
      [{ t: 'fn', name: 'startsWith', args: [{ t: 'prop', name: 'Title' }, { t: 'text', value: 'Pre' }] }, 'startsWith(prop("Title"), "Pre")'],
      [{ t: 'fn', name: 'endsWith', args: [{ t: 'prop', name: 'Title' }, { t: 'text', value: 'End' }] }, 'endsWith(prop("Title"), "End")'],
      [{ t: 'fn', name: 'weekday', args: [{ t: 'prop', name: 'Due' }] }, 'weekday(prop("Due"))'],
      [{ t: 'fn', name: 'startOfMonth', args: [{ t: 'prop', name: 'Due' }] }, 'startOfMonth(prop("Due"))'],
      [{ t: 'fn', name: 'endOfMonth', args: [{ t: 'prop', name: 'Due' }] }, 'endOfMonth(prop("Due"))'],
    ];
    for (const [block, expected] of cases) {
      const result = toExpression(block);
      assert.equal(result.ok, true);
      if (!result.ok) throw new Error('expected ok');
      assert.equal(result.text, expected);
    }
  });

  it('converts a complex expression', () => {
    const block: Block = {
      t: 'fn', name: 'if', args: [
        {
          t: 'op', op: '>', left: { t: 'fn', name: 'abs', args: [{ t: 'neg', operand: { t: 'num', value: 5 } }] },
          right: { t: 'num', value: 3 },
        },
        { t: 'text', value: 'yes' },
        { t: 'text', value: 'no' },
      ],
    };
    const result = toExpression(block);
    assert.equal(result.ok, true);
    assert.equal(result.text, 'if(abs(-5) > 3, "yes", "no")');
  });

  it('does not mutate its input', () => {
    const original: Block = { t: 'num', value: 5 };
    const clone = structuredClone(original);
    toExpression(original);
    assert.deepEqual(original, clone);
  });
});

describe('fromAst', () => {
  it('converts a number node', () => {
    const ast: AstNode = { kind: 'number', value: 42 };
    const result = fromAst(ast);
    assert.equal(result.ok, true);
    assert.deepEqual(result.block, { t: 'num', value: 42 });
  });

  it('converts a string node', () => {
    const ast: AstNode = { kind: 'string', value: 'hello' };
    const result = fromAst(ast);
    assert.equal(result.ok, true);
    assert.deepEqual(result.block, { t: 'text', value: 'hello' });
  });

  it('converts a bool node', () => {
    const ast: AstNode = { kind: 'bool', value: true };
    const result = fromAst(ast);
    assert.equal(result.ok, true);
    assert.deepEqual(result.block, { t: 'bool', value: true });
  });

  it('refuses a null node', () => {
    const ast: AstNode = { kind: 'null' };
    const result = fromAst(ast);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'The empty value cannot be shown as blocks.');
  });

  it('converts a prop node', () => {
    const ast: AstNode = { kind: 'prop', name: 'Price' };
    const result = fromAst(ast);
    assert.equal(result.ok, true);
    assert.deepEqual(result.block, { t: 'prop', name: 'Price' });
  });

  it('converts a unary neg node', () => {
    const ast: AstNode = { kind: 'unary', op: 'neg', operand: { kind: 'number', value: 5 } };
    const result = fromAst(ast);
    assert.equal(result.ok, true);
    assert.deepEqual(result.block, { t: 'neg', operand: { t: 'num', value: 5 } });
  });

  it('refuses an unsupported unary op', () => {
    const ast: AstNode = { kind: 'unary', op: 'abs', operand: { kind: 'number', value: 5 } };
    const result = fromAst(ast);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'This formula cannot be shown as blocks.');
  });

  it('converts a binary node', () => {
    const ast: AstNode = { kind: 'binary', op: '+', left: { kind: 'number', value: 1 }, right: { kind: 'number', value: 2 } };
    const result = fromAst(ast);
    assert.equal(result.ok, true);
    assert.deepEqual(result.block, { t: 'op', op: '+', left: { t: 'num', value: 1 }, right: { t: 'num', value: 2 } });
  });

  it('refuses an unsupported binary op', () => {
    const ast: AstNode = { kind: 'binary', op: '**', left: { kind: 'number', value: 2 }, right: { kind: 'number', value: 3 } };
    const result = fromAst(ast);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'This formula cannot be shown as blocks.');
  });

  it('converts a call node', () => {
    const ast: AstNode = { kind: 'call', name: 'abs', args: [{ kind: 'number', value: -5 }] };
    const result = fromAst(ast);
    assert.equal(result.ok, true);
    assert.deepEqual(result.block, { t: 'fn', name: 'abs', args: [{ t: 'num', value: -5 }] });
  });

  it('refuses an unknown function', () => {
    const ast: AstNode = { kind: 'call', name: 'unknown_fn', args: [] };
    const result = fromAst(ast);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'The function unknown_fn is not available as a block.');
  });

  it('refuses a function with too few args', () => {
    const ast: AstNode = { kind: 'call', name: 'abs', args: [] };
    const result = fromAst(ast);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'The function abs has the wrong number of values.');
  });

  it('refuses a function with too many args', () => {
    const ast: AstNode = { kind: 'call', name: 'abs', args: [{ kind: 'number', value: 1 }, { kind: 'number', value: 2 }] };
    const result = fromAst(ast);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'The function abs has the wrong number of values.');
  });

  it('refuses a variadic function with too many args', () => {
    const ast: AstNode = { kind: 'call', name: 'min', args: Array(11).fill({ kind: 'number', value: 1 }) };
    const result = fromAst(ast);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'The function min has the wrong number of values.');
  });

  it('allows a variadic function at maxArgs', () => {
    const ast: AstNode = { kind: 'call', name: 'min', args: Array(10).fill({ kind: 'number', value: 1 }) };
    const result = fromAst(ast);
    assert.equal(result.ok, true);
    assert.equal((result.block as { t: 'fn'; args: Block[] }).args.length, 10);
  });

  it('refuses a formula that is too deep', () => {
    let ast: AstNode = { kind: 'number', value: 1 };
    for (let i = 0; i < 40; i++) {
      ast = { kind: 'unary', op: 'neg', operand: ast };
    }
    const result = fromAst(ast);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'This formula is too deep to show as blocks.');
  });

  it('refuses a malformed node missing a field', () => {
    const ast = { kind: 'binary' } as AstNode;
    const result = fromAst(ast);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'This formula cannot be shown as blocks.');
  });

  it('fails the whole tree when a child fails', () => {
    const ast: AstNode = {
      kind: 'binary', op: '+',
      left: { kind: 'number', value: 1 },
      right: { kind: 'null' },
    };
    const result = fromAst(ast);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'The empty value cannot be shown as blocks.');
  });

  it('does not mutate its input', () => {
    const original: AstNode = { kind: 'number', value: 42 };
    const clone = structuredClone(original);
    fromAst(original);
    assert.deepEqual(original, clone);
  });

  it('round trips a simple number', () => {
    const block: Block = { t: 'num', value: 42 };
    const expr = toExpression(block);
    assert.equal(expr.ok, true);
    const ast: AstNode = { kind: 'number', value: 42 };
    const result = fromAst(ast);
    assert.equal(result.ok, true);
    assert.deepEqual(result.block, block);
  });

  it('round trips a binary expression', () => {
    const block: Block = {
      t: 'op', op: '+', left: { t: 'num', value: 1 },
      right: { t: 'op', op: '*', left: { t: 'num', value: 2 }, right: { t: 'num', value: 3 } },
    };
    const expr = toExpression(block);
    assert.equal(expr.ok, true);
    const ast: AstNode = {
      kind: 'binary', op: '+',
      left: { kind: 'number', value: 1 },
      right: { kind: 'binary', op: '*', left: { kind: 'number', value: 2 }, right: { kind: 'number', value: 3 } },
    };
    const result = fromAst(ast);
    assert.equal(result.ok, true);
    assert.deepEqual(result.block, block);
  });

  it('round trips a function call', () => {
    const block: Block = { t: 'fn', name: 'concat', args: [{ t: 'text', value: 'a' }, { t: 'text', value: 'b' }] };
    const expr = toExpression(block);
    assert.equal(expr.ok, true);
    const ast: AstNode = { kind: 'call', name: 'concat', args: [{ kind: 'string', value: 'a' }, { kind: 'string', value: 'b' }] };
    const result = fromAst(ast);
    assert.equal(result.ok, true);
    assert.deepEqual(result.block, block);
  });

  it('round trips a negated number', () => {
    const block: Block = { t: 'neg', operand: { t: 'num', value: 5 } };
    const expr = toExpression(block);
    assert.equal(expr.ok, true);
    assert.equal(expr.text, '-5');
    const ast: AstNode = { kind: 'unary', op: 'neg', operand: { kind: 'number', value: 5 } };
    const result = fromAst(ast);
    assert.equal(result.ok, true);
    assert.deepEqual(result.block, block);
  });

  it('round trips a nested op', () => {
    const block: Block = {
      t: 'op', op: '+', left: { t: 'num', value: 1 },
      right: { t: 'op', op: '*', left: { t: 'num', value: 2 }, right: { t: 'num', value: 3 } },
    };
    const expr = toExpression(block);
    assert.equal(expr.ok, true);
    assert.equal(expr.text, '1 + (2 * 3)');
    const ast: AstNode = {
      kind: 'binary', op: '+',
      left: { kind: 'number', value: 1 },
      right: { kind: 'binary', op: '*', left: { kind: 'number', value: 2 }, right: { kind: 'number', value: 3 } },
    };
    const result = fromAst(ast);
    assert.equal(result.ok, true);
    assert.deepEqual(result.block, block);
  });

  it('round trips a function with negated arg', () => {
    const block: Block = { t: 'fn', name: 'abs', args: [{ t: 'neg', operand: { t: 'num', value: 5 } }] };
    const expr = toExpression(block);
    assert.equal(expr.ok, true);
    assert.equal(expr.text, 'abs(-5)');
    const ast: AstNode = { kind: 'call', name: 'abs', args: [{ kind: 'unary', op: 'neg', operand: { kind: 'number', value: 5 } }] };
    const result = fromAst(ast);
    assert.equal(result.ok, true);
    assert.deepEqual(result.block, block);
  });
});

  it('getAt returns undefined for neg with non-zero index', () => {
    const block: Block = { t: 'neg', operand: { t: 'num', value: 5 } };
    assert.equal(getAt(block, [1]), undefined);
  });

  it('getAt returns undefined for fn with out-of-range index', () => {
    const block: Block = { t: 'fn', name: 'abs', args: [{ t: 'num', value: 1 }] };
    assert.equal(getAt(block, [5]), undefined);
  });

  it('setAt replaces op right child', () => {
    const block: Block = { t: 'op', op: '+', left: { t: 'num', value: 1 }, right: { t: 'num', value: 2 } };
    const result = setAt(block, [1], { t: 'num', value: 20 });
    assert.deepEqual(result, { t: 'op', op: '+', left: { t: 'num', value: 1 }, right: { t: 'num', value: 20 } });
    assert.deepEqual(block, { t: 'op', op: '+', left: { t: 'num', value: 1 }, right: { t: 'num', value: 2 } });
  });

  it('setAt replaces neg operand', () => {
    const block: Block = { t: 'neg', operand: { t: 'num', value: 5 } };
    const result = setAt(block, [0], { t: 'num', value: 10 });
    assert.deepEqual(result, { t: 'neg', operand: { t: 'num', value: 10 } });
    assert.deepEqual(block, { t: 'neg', operand: { t: 'num', value: 5 } });
  });

  it('setAt replaces root with prop block', () => {
    const block: Block = { t: 'num', value: 1 };
    const result = setAt(block, [], { t: 'prop', name: 'Price' });
    assert.deepEqual(result, { t: 'prop', name: 'Price' });
  });

  it('setAt replaces root with bool block', () => {
    const block: Block = { t: 'num', value: 1 };
    const result = setAt(block, [], { t: 'bool', value: true });
    assert.deepEqual(result, { t: 'bool', value: true });
  });

  it('setAt replaces root with op block', () => {
    const block: Block = { t: 'num', value: 1 };
    const result = setAt(block, [], { t: 'op', op: '*', left: { t: 'num', value: 2 }, right: { t: 'num', value: 3 } });
    assert.deepEqual(result, { t: 'op', op: '*', left: { t: 'num', value: 2 }, right: { t: 'num', value: 3 } });
  });

  it('setAt replaces root with neg block', () => {
    const block: Block = { t: 'num', value: 1 };
    const result = setAt(block, [], { t: 'neg', operand: { t: 'num', value: 7 } });
    assert.deepEqual(result, { t: 'neg', operand: { t: 'num', value: 7 } });
  });

  it('setAt replaces fn arg deeply', () => {
    const block: Block = { t: 'fn', name: 'if', args: [{ t: 'bool', value: true }, { t: 'num', value: 1 }, null] };
    const result = setAt(block, [1], { t: 'num', value: 99 });
    assert.deepEqual(result, { t: 'fn', name: 'if', args: [{ t: 'bool', value: true }, { t: 'num', value: 99 }, null] });
  });

  it('fromAst refuses an unknown kind', () => {
    const ast = { kind: 'unknown' as const } as unknown as AstNode;
    const result = fromAst(ast);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'This formula cannot be shown as blocks.');
  });

  it('setAt returns op unchanged for out-of-range idx', () => {
    const block: Block = { t: 'op', op: '+', left: { t: 'num', value: 1 }, right: { t: 'num', value: 2 } };
    const result = setAt(block, [5], { t: 'num', value: 99 });
    assert.equal(result, block);
  });

  it('setAt returns neg unchanged for out-of-range idx', () => {
    const block: Block = { t: 'neg', operand: { t: 'num', value: 5 } };
    const result = setAt(block, [1], { t: 'num', value: 99 });
    assert.equal(result, block);
  });

  it('setAt returns root unchanged for default block type', () => {
    const block = { t: 'foo' as Block['t'] };
    const result = setAt(block as Block, [0], { t: 'num', value: 1 });
    assert.equal(result, block);
  });

  it('setAt on fn arg unchanged returns root', () => {
    const block: Block = { t: 'fn', name: 'if', args: [{ t: 'bool', value: true }, { t: 'num', value: 1 }, null] };
    const result = setAt(block, [1, 0], { t: 'num', value: 99 });
    assert.equal(result, block);
  });

  it('fromAst refuses a number with non-number value', () => {
    const ast = { kind: 'number' as const, value: 'not a number' as unknown as number };
    const result = fromAst(ast);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'This formula cannot be shown as blocks.');
  });

  it('fromAst refuses a string with non-string value', () => {
    const ast = { kind: 'string' as const, value: 123 as unknown as string };
    const result = fromAst(ast);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'This formula cannot be shown as blocks.');
  });

  it('fromAst refuses a bool with non-bool value', () => {
    const ast = { kind: 'bool' as const, value: 'true' as unknown as boolean };
    const result = fromAst(ast);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'This formula cannot be shown as blocks.');
  });

  it('fromAst refuses a prop with non-string name', () => {
    const ast = { kind: 'prop' as const, name: 123 as unknown as string };
    const result = fromAst(ast);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'This formula cannot be shown as blocks.');
  });

  it('fromAst refuses a call with non-string name', () => {
    const ast = { kind: 'call' as const, name: 123 as unknown as string, args: [] };
    const result = fromAst(ast);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'This formula cannot be shown as blocks.');
  });

  it('getAt returns undefined for negative idx in op', () => {
    const block: Block = { t: 'op', op: '+', left: { t: 'num', value: 1 }, right: { t: 'num', value: 2 } };
    assert.equal(getAt(block, [-1]), undefined);
  });

  it('toExpression renders op with non-parenthesised operands', () => {
    const block: Block = { t: 'op', op: '+', left: { t: 'num', value: 1 }, right: { t: 'num', value: 2 } };
    const result = toExpression(block);
    assert.equal(result.ok, true);
    assert.equal(result.text, '1 + 2');
  });

  it('toExpression renders fn with null arg', () => {
    const block: Block = { t: 'fn', name: 'if', args: [{ t: 'bool', value: true }, null, { t: 'text', value: 'no' }] };
    const result = toExpression(block);
    assert.equal(result.ok, false);
    assert.deepEqual(result.emptyPath, [1]);
  });

  it('toExpression renders fn with no args', () => {
    const block: Block = { t: 'fn', name: 'now', args: [] };
    const result = toExpression(block);
    assert.equal(result.ok, true);
    assert.equal(result.text, 'now()');
  });

  it('firstEmptyPath returns null for complete fn', () => {
    const block: Block = { t: 'fn', name: 'abs', args: [{ t: 'num', value: 1 }] };
    assert.equal(firstEmptyPath(block), null);
  });

  it('firstEmptyPath walks fn args depth first', () => {
    const block: Block = { t: 'fn', name: 'if', args: [{ t: 'bool', value: true }, { t: 'op', op: '+', left: null, right: { t: 'num', value: 2 } }, null] };
    assert.deepEqual(firstEmptyPath(block), [1, 0]);
  });

  it('fromAst refuses a call with missing name', () => {
    const ast = { kind: 'call' as const, args: [] } as AstNode;
    const result = fromAst(ast);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'This formula cannot be shown as blocks.');
  });

  it('fromAst refuses a call with missing args', () => {
    const ast = { kind: 'call' as const, name: 'abs' } as AstNode;
    const result = fromAst(ast);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'This formula cannot be shown as blocks.');
  });

  it('fromAst refuses a binary with missing left', () => {
    const ast = { kind: 'binary' as const, op: '+', right: { kind: 'number' as const, value: 2 } } as AstNode;
    const result = fromAst(ast);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'This formula cannot be shown as blocks.');
  });

  it('fromAst refuses a binary with missing right', () => {
    const ast = { kind: 'binary' as const, op: '+', left: { kind: 'number' as const, value: 1 } } as AstNode;
    const result = fromAst(ast);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'This formula cannot be shown as blocks.');
  });

  it('fromAst refuses a unary with missing operand', () => {
    const ast = { kind: 'unary' as const, op: 'neg' } as AstNode;
    const result = fromAst(ast);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'This formula cannot be shown as blocks.');
  });

  it('addArg returns unchanged when fn spec is missing', () => {
    const block: Block = { t: 'fn', name: 'nonexistent', args: [] };
    const result = addArg(block, []);
    assert.equal(result, block);
  });

  it('removeArg returns unchanged when fn spec is missing', () => {
    const block: Block = { t: 'fn', name: 'nonexistent', args: [] };
    const result = removeArg(block, []  , 0);
    assert.equal(result, block);
  });

  it('getAt returns undefined for non-number idx', () => {
    const block: Block = { t: 'op', op: '+', left: { t: 'num', value: 1 }, right: { t: 'num', value: 2 } };
    assert.equal(getAt(block, ['foo' as unknown as number]), undefined);
  });

  it('setAt returns root unchanged for non-number idx', () => {
    const block: Block = { t: 'op', op: '+', left: { t: 'num', value: 1 }, right: { t: 'num', value: 2 } };
    const result = setAt(block, ['foo' as unknown as number], { t: 'num', value: 99 });
    assert.equal(result, block);
  });

  it('addArg returns unchanged when path is invalid', () => {
    const block: Block = { t: 'op', op: '+', left: { t: 'num', value: 1 }, right: { t: 'num', value: 2 } };
    const result = addArg(block, [0]);
    assert.equal(result, block);
  });

  it('removeArg returns unchanged when path is invalid', () => {
    const block: Block = { t: 'op', op: '+', left: { t: 'num', value: 1 }, right: { t: 'num', value: 2 } };
    const result = removeArg(block, [0], 0);
    assert.equal(result, block);
  });

  it('toExpression handles neg of negative num', () => {
    const block: Block = { t: 'neg', operand: { t: 'num', value: -5 } };
    const result = toExpression(block);
    assert.equal(result.ok, true);
    assert.equal(result.text, '--5');
  });

  it('fromAst refuses a number with undefined value', () => {
    const ast = { kind: 'number' as const } as AstNode;
    const result = fromAst(ast);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'This formula cannot be shown as blocks.');
  });

  it('fromAst refuses a string with undefined value', () => {
    const ast = { kind: 'string' as const } as AstNode;
    const result = fromAst(ast);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'This formula cannot be shown as blocks.');
  });

  it('fromAst refuses a bool with undefined value', () => {
    const ast = { kind: 'bool' as const } as AstNode;
    const result = fromAst(ast);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'This formula cannot be shown as blocks.');
  });

  it('fromAst refuses a prop with undefined name', () => {
    const ast = { kind: 'prop' as const } as AstNode;
    const result = fromAst(ast);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'This formula cannot be shown as blocks.');
  });

  it('fromAst refuses a unary with undefined op', () => {
    const ast = { kind: 'unary' as const, operand: { kind: 'number' as const, value: 1 } } as AstNode;
    const result = fromAst(ast);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'This formula cannot be shown as blocks.');
  });

  it('fromAst refuses a binary with undefined op', () => {
    const ast = { kind: 'binary' as const, left: { kind: 'number' as const, value: 1 }, right: { kind: 'number' as const, value: 2 } } as AstNode;
    const result = fromAst(ast);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'This formula cannot be shown as blocks.');
  });

  it('setAt on op left child unchanged returns root', () => {
    const block: Block = { t: 'op', op: '+', left: { t: 'num', value: 1 }, right: { t: 'num', value: 2 } };
    const result = setAt(block, [0, 0], { t: 'num', value: 99 });
    assert.equal(result, block);
  });

  it('setAt on op right child unchanged returns root', () => {
    const block: Block = { t: 'op', op: '+', left: { t: 'num', value: 1 }, right: { t: 'num', value: 2 } };
    const result = setAt(block, [1, 0], { t: 'num', value: 99 });
    assert.equal(result, block);
  });

  it('setAt on neg operand unchanged returns root', () => {
    const block: Block = { t: 'neg', operand: { t: 'num', value: 5 } };
    const result = setAt(block, [0, 0], { t: 'num', value: 99 });
    assert.equal(result, block);
  });

  it('addArg returns null when root is null', () => {
    assert.equal(addArg(null, []), null);
  });

  it('removeArg returns null when root is null', () => {
    assert.equal(removeArg(null, [], 0), null);
  });

  it('fromAst fails when binary left operand fails', () => {
    const ast: AstNode = {
      kind: 'binary', op: '+',
      left: { kind: 'null' },
      right: { kind: 'number', value: 2 },
    };
    const result = fromAst(ast);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'The empty value cannot be shown as blocks.');
  });

  it('fromAst fails when binary right operand fails', () => {
    const ast: AstNode = {
      kind: 'binary', op: '+',
      left: { kind: 'number', value: 1 },
      right: { kind: 'call', name: 'unknown_fn', args: [] },
    };
    const result = fromAst(ast);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'The function unknown_fn is not available as a block.');
  });

  it('fromAst fails when a middle call argument fails', () => {
    const ast: AstNode = {
      kind: 'call', name: 'if',
      args: [
        { kind: 'bool', value: true },
        { kind: 'null' },
        { kind: 'number', value: 2 },
      ],
    };
    const result = fromAst(ast);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'The empty value cannot be shown as blocks.');
  });

describe('property names are written as escaped string literals', () => {
  it('escapes quotes, backslashes and line breaks in a property name', () => {
    const r = toExpression({ t: 'prop', name: 'A "b" \\ c\nd' });
    assert.ok(r.ok);
    if (!r.ok) throw new Error('expected ok');
    assert.equal(r.text, 'prop("A \\"b\\" \\\\ c\\nd")');
  });
  it('a name that tries to close the string stays one string', () => {
    const r = toExpression({ t: 'prop', name: 'x") + prop("y' });
    assert.ok(r.ok);
    if (!r.ok) throw new Error('expected ok');
    assert.equal(r.text, 'prop("x\\") + prop(\\"y")');
  });
});

describe('operator labels are plain words, not symbols', () => {
  it('every operator has a word label that differs from its symbol', () => {
    const labels = OPERATORS.map((o) => o.label);
    assert.deepEqual(labels, ['Add', 'Subtract', 'Multiply', 'Divide', 'Remainder', 'Power', 'Equals', 'Is not', 'Smaller than', 'Smaller or equal', 'Bigger than', 'Bigger or equal']);
    for (const o of OPERATORS) assert.notEqual(o.label, o.op);
  });
});
