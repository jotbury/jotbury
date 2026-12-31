export type BinaryOp = '+' | '-' | '*' | '/' | '%' | '^' | '==' | '!=' | '<' | '<=' | '>' | '>=';
export type Block =
  | { t: 'prop'; name: string }
  | { t: 'num'; value: number }
  | { t: 'text'; value: string }
  | { t: 'bool'; value: boolean }
  | { t: 'op'; op: BinaryOp; left: Block | null; right: Block | null }
  | { t: 'neg'; operand: Block | null }
  | { t: 'fn'; name: string; args: Array<Block | null> };
export type Path = readonly number[];
export type Category = 'Maths' | 'Text' | 'Dates' | 'Logic';
export interface FnSpec { name: string; label: string; desc: string; category: Category; slots: string[]; minArgs: number; maxArgs: number }
export interface OpSpec { op: BinaryOp; label: string; desc: string }

const FUNCTIONS_DATA: readonly FnSpec[] = Object.freeze([
  { name: 'abs', label: 'abs', category: 'Maths', slots: ['number'], minArgs: 1, maxArgs: 1, desc: 'Returns the absolute value of a number.' },
  { name: 'round', label: 'round', category: 'Maths', slots: ['number'], minArgs: 1, maxArgs: 1, desc: 'Rounds a number to the nearest whole number.' },
  { name: 'floor', label: 'floor', category: 'Maths', slots: ['number'], minArgs: 1, maxArgs: 1, desc: 'Rounds a number down to the nearest whole number.' },
  { name: 'ceil', label: 'ceil', category: 'Maths', slots: ['number'], minArgs: 1, maxArgs: 1, desc: 'Rounds a number up to the nearest whole number.' },
  { name: 'min', label: 'min', category: 'Maths', slots: ['number'], minArgs: 1, maxArgs: 10, desc: 'Returns the smallest value from a list of numbers.' },
  { name: 'max', label: 'max', category: 'Maths', slots: ['number'], minArgs: 1, maxArgs: 10, desc: 'Returns the largest value from a list of numbers.' },
  { name: 'sum', label: 'sum', category: 'Maths', slots: ['list'], minArgs: 1, maxArgs: 1, desc: 'Returns the total of all numbers in a list.' },
  { name: 'avg', label: 'avg', category: 'Maths', slots: ['list'], minArgs: 1, maxArgs: 1, desc: 'Returns the average of all numbers in a list.' },
  { name: 'count', label: 'count', category: 'Maths', slots: ['list'], minArgs: 1, maxArgs: 1, desc: 'Returns the number of items in a list.' },
  { name: 'length', label: 'length', category: 'Text', slots: ['text or list'], minArgs: 1, maxArgs: 1, desc: 'Returns the length of text or the size of a list.' },
  { name: 'concat', label: 'concat', category: 'Text', slots: ['first', 'second'], minArgs: 2, maxArgs: 10, desc: 'Joins multiple text values together into one string.' },
  { name: 'contains', label: 'contains', category: 'Text', slots: ['text or list', 'value'], minArgs: 2, maxArgs: 2, desc: 'Checks whether text or a list contains a given value.' },
  { name: 'lower', label: 'lower', category: 'Text', slots: ['text'], minArgs: 1, maxArgs: 1, desc: 'Converts all letters in text to lowercase.' },
  { name: 'upper', label: 'upper', category: 'Text', slots: ['text'], minArgs: 1, maxArgs: 1, desc: 'Converts all letters in text to uppercase.' },
  { name: 'trim', label: 'trim', category: 'Text', slots: ['text'], minArgs: 1, maxArgs: 1, desc: 'Removes leading and trailing spaces from text.' },
  { name: 'replace', label: 'replace', category: 'Text', slots: ['text', 'find', 'replace with'], minArgs: 3, maxArgs: 3, desc: 'Replaces all occurrences of find text with replace with text.' },
  { name: 'substring', label: 'substring', category: 'Text', slots: ['text', 'start', 'length'], minArgs: 2, maxArgs: 3, desc: 'Extracts a portion of text starting at a given position.' },
  { name: 'join', label: 'join', category: 'Text', slots: ['list', 'separator'], minArgs: 2, maxArgs: 2, desc: 'Joins all items in a list using a separator between them.' },
  { name: 'toNumber', label: 'toNumber', category: 'Maths', slots: ['value'], minArgs: 1, maxArgs: 1, desc: 'Converts a value to a number.' },
  { name: 'sqrt', label: 'Square root', category: 'Maths', slots: ['number'], minArgs: 1, maxArgs: 1, desc: 'Returns the square root of a number.' },
  { name: 'sign', label: 'Sign of a number', category: 'Maths', slots: ['number'], minArgs: 1, maxArgs: 1, desc: 'Returns -1, 0, or 1 for the sign of a number.' },
  { name: 'clamp', label: 'Keep between', category: 'Maths', slots: ['number', 'lowest', 'highest'], minArgs: 3, maxArgs: 3, desc: 'Keeps a number between a lowest and highest value.' },
  { name: 'toString', label: 'toString', category: 'Text', slots: ['value'], minArgs: 1, maxArgs: 1, desc: 'Converts a value to text.' },
  { name: 'startsWith', label: 'Starts with', category: 'Text', slots: ['text', 'start'], minArgs: 2, maxArgs: 2, desc: 'Checks whether text starts with the given text.' },
  { name: 'endsWith', label: 'Ends with', category: 'Text', slots: ['text', 'end'], minArgs: 2, maxArgs: 2, desc: 'Checks whether text ends with the given text.' },
  { name: 'empty', label: 'empty', category: 'Logic', slots: ['value'], minArgs: 1, maxArgs: 1, desc: 'Checks whether a value is empty.' },
  { name: 'now', label: 'now', category: 'Dates', slots: [], minArgs: 0, maxArgs: 0, desc: 'Returns the current date and time.' },
  { name: 'today', label: 'today', category: 'Dates', slots: [], minArgs: 0, maxArgs: 0, desc: 'Returns the current date without the time.' },
  { name: 'dateAdd', label: 'dateAdd', category: 'Dates', slots: ['date', 'amount', 'unit'], minArgs: 3, maxArgs: 3, desc: 'Adds a number of units to a date.' },
  { name: 'dateBetween', label: 'dateBetween', category: 'Dates', slots: ['from', 'to', 'unit'], minArgs: 3, maxArgs: 3, desc: 'Returns the number of units between two dates.' },
  { name: 'formatDate', label: 'formatDate', category: 'Dates', slots: ['date', 'pattern'], minArgs: 2, maxArgs: 2, desc: 'Formats a date using a pattern string.' },
  { name: 'year', label: 'year', category: 'Dates', slots: ['date'], minArgs: 1, maxArgs: 1, desc: 'Returns the year of a date.' },
  { name: 'month', label: 'month', category: 'Dates', slots: ['date'], minArgs: 1, maxArgs: 1, desc: 'Returns the month of a date.' },
  { name: 'day', label: 'day', category: 'Dates', slots: ['date'], minArgs: 1, maxArgs: 1, desc: 'Returns the day of a date.' },
  { name: 'weekday', label: 'Weekday of', category: 'Dates', slots: ['date'], minArgs: 1, maxArgs: 1, desc: 'Returns the weekday of a date where Monday is 1.' },
  { name: 'startOfMonth', label: 'First day of month', category: 'Dates', slots: ['date'], minArgs: 1, maxArgs: 1, desc: 'Returns the first day of the month for a date.' },
  { name: 'endOfMonth', label: 'Last day of month', category: 'Dates', slots: ['date'], minArgs: 1, maxArgs: 1, desc: 'Returns the last day of the month for a date.' },
  { name: 'if', label: 'if', category: 'Logic', slots: ['condition', 'then', 'otherwise'], minArgs: 3, maxArgs: 3, desc: 'Returns one value if a condition is true, otherwise another.' },
  { name: 'and', label: 'and', category: 'Logic', slots: ['yes or no', 'yes or no'], minArgs: 2, maxArgs: 2, desc: 'Returns true when all arguments are true.' },
  { name: 'or', label: 'or', category: 'Logic', slots: ['yes or no', 'yes or no'], minArgs: 2, maxArgs: 2, desc: 'Returns true when at least one argument is true.' },
  { name: 'not', label: 'not', category: 'Logic', slots: ['yes or no'], minArgs: 1, maxArgs: 1, desc: 'Returns the opposite of a boolean value.' },
] as const);

export const FUNCTIONS: readonly FnSpec[] = Object.freeze(FUNCTIONS_DATA);

const OPERATORS_DATA: readonly OpSpec[] = Object.freeze([
  { op: '+', label: 'Add', desc: 'Adds two values together.' },
  { op: '-', label: 'Subtract', desc: 'Subtracts the right value from the left value.' },
  { op: '*', label: 'Multiply', desc: 'Multiplies two values together.' },
  { op: '/', label: 'Divide', desc: 'Divides the left value by the right value.' },
  { op: '%', label: 'Remainder', desc: 'Returns the remainder after dividing the left value by the right value.' },
  { op: '^', label: 'Power', desc: 'Raises the left value to the power of the right value.' },
  { op: '==', label: 'Equals', desc: 'Checks whether two values are equal.' },
  { op: '!=', label: 'Is not', desc: 'Checks whether two values are not equal.' },
  { op: '<', label: 'Smaller than', desc: 'Checks whether the left value is smaller than the right value.' },
  { op: '<=', label: 'Smaller or equal', desc: 'Checks whether the left value is smaller than or equal to the right value.' },
  { op: '>', label: 'Bigger than', desc: 'Checks whether the left value is bigger than the right value.' },
  { op: '>=', label: 'Bigger or equal', desc: 'Checks whether the left value is bigger than or equal to the right value.' },
] as const);

export const OPERATORS: readonly OpSpec[] = Object.freeze(OPERATORS_DATA);

const _fnMap = new Map<string, FnSpec>();
for (const fn of FUNCTIONS) {
  _fnMap.set(fn.name, fn);
}
const _opSet = new Set<BinaryOp>(OPERATORS.map((o) => o.op));

const _unsafeNames = new Set(['constructor', 'toString', '__proto__']);

export function functionSpec(name: string): FnSpec | undefined {
  if (_unsafeNames.has(name)) return undefined;
  return _fnMap.get(name);
}

export function newFn(name: string): Block | null {
  if (typeof name !== 'string' || _unsafeNames.has(name)) {
    return null;
  }
  const spec = _fnMap.get(name);
  if (!spec) {
    return null;
  }
  const args: Array<Block | null> = [];
  for (let i = 0; i < spec.minArgs; i++) {
    args.push(null);
  }
  return { t: 'fn', name, args };
}

export function newOp(op: BinaryOp): Block {
  return { t: 'op', op, left: null, right: null };
}

export function getAt(root: Block | null, path: Path): Block | null | undefined {
  let current: Block | null = root;
  for (let i = 0; i < path.length; i++) {
    if (current === null) return undefined;
    const idx = path[i];
    if (current.t === 'prop' || current.t === 'num' || current.t === 'text' || current.t === 'bool') {
      return undefined;
    }
    if (typeof idx !== 'number' || idx < 0) {
      return undefined;
    }
    if (current.t === 'op') {
      if (idx === 0) current = current.left;
      else if (idx === 1) current = current.right;
      else return undefined;
    } else if (current.t === 'neg') {
      if (idx === 0) current = current.operand;
      else return undefined;
    } else if (current.t === 'fn') {
      if (idx < current.args.length) current = current.args[idx];
      else return undefined;
    }
  }
  return current;
}

function cloneBlock(block: Block | null): Block | null {
  if (block === null) return null;
  switch (block.t) {
    case 'prop':
      return { t: 'prop', name: block.name };
    case 'num':
      return { t: 'num', value: block.value };
    case 'text':
      return { t: 'text', value: block.value };
    case 'bool':
      return { t: 'bool', value: block.value };
    case 'op':
      return { t: 'op', op: block.op, left: cloneBlock(block.left), right: cloneBlock(block.right) };
    case 'neg':
      return { t: 'neg', operand: cloneBlock(block.operand) };
    case 'fn': {
      const newArgs = block.args.map((a) => cloneBlock(a));
      return { t: 'fn', name: block.name, args: newArgs };
    }
  }
}

export function setAt(root: Block | null, path: Path, value: Block | null): Block | null {
  if (path.length === 0) {
    return cloneBlock(value);
  }
  if (root === null) {
    return root;
  }
  const idx = path[0];
  if (root.t === 'prop' || root.t === 'num' || root.t === 'text' || root.t === 'bool') {
    return root;
  }
  if (typeof idx !== 'number' || idx < 0) {
    return root;
  }
  switch (root.t) {
    case 'op': {
      if (idx === 0) {
        const newLeft = setAt(root.left, path.slice(1), value);
        if (newLeft === root.left) return root;
        return { t: 'op', op: root.op, left: newLeft, right: root.right };
      }
      if (idx === 1) {
        const newRight = setAt(root.right, path.slice(1), value);
        if (newRight === root.right) return root;
        return { t: 'op', op: root.op, left: root.left, right: newRight };
      }
      return root;
    }
    case 'neg': {
      if (idx === 0) {
        const newOperand = setAt(root.operand, path.slice(1), value);
        if (newOperand === root.operand) return root;
        return { t: 'neg', operand: newOperand };
      }
      return root;
    }
    case 'fn': {
      if (idx >= root.args.length) return root;
      const newArgs = [...root.args];
      const newVal = setAt(newArgs[idx], path.slice(1), value);
      if (newVal === newArgs[idx]) return root;
      newArgs[idx] = newVal;
      return { t: 'fn', name: root.name, args: newArgs };
    }
    default:
      return root;
  }
}

export function firstEmptyPath(root: Block | null): Path | null {
  if (root === null) return [];
  const stack: Array<{ block: Block | null; path: Path }> = [{ block: root, path: [] }];
  while (stack.length > 0) {
    const top = stack.pop()!;
    if (top.block === null) return top.path;
    const children: Array<{ child: Block | null; idx: number }> = [];
    if (top.block.t === 'op') {
      children.push({ child: top.block.left, idx: 0 });
      children.push({ child: top.block.right, idx: 1 });
    } else if (top.block.t === 'neg') {
      children.push({ child: top.block.operand, idx: 0 });
    } else if (top.block.t === 'fn') {
      for (let i = 0; i < top.block.args.length; i++) {
        children.push({ child: top.block.args[i], idx: i });
      }
    }
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i];
      const childPath = top.path.concat([child.idx]);
      stack.push({ block: child.child, path: childPath });
    }
  }
  return null;
}

export function addArg(root: Block | null, fnPath: Path): Block | null {
  if (root === null) return root;
  const block = getAt(root, fnPath);
  if (!block || block.t !== 'fn') return root;
  const spec = _fnMap.get(block.name);
  if (!spec) return root;
  if (block.args.length >= spec.maxArgs) return root;
  const newFn: Block = { t: 'fn', name: block.name, args: [...block.args, null] };
  return setAt(root, fnPath, newFn);
}

export function removeArg(root: Block | null, fnPath: Path, index: number): Block | null {
  if (root === null) return root;
  const block = getAt(root, fnPath);
  if (!block || block.t !== 'fn') return root;
  const spec = _fnMap.get(block.name);
  if (!spec) return root;
  if (block.args.length <= spec.minArgs || index < 0 || index >= block.args.length) return root;
  const newArgs = block.args.slice();
  newArgs.splice(index, 1);
  const newFn: Block = { t: 'fn', name: block.name, args: newArgs };
  return setAt(root, fnPath, newFn);
}

export type ToExpression = { ok: true; text: string } | { ok: false; emptyPath: Path };

export function toExpression(root: Block | null): ToExpression {
  if (root === null) {
    return { ok: false, emptyPath: [] };
  }
  const empty = firstEmptyPath(root);
  if (empty !== null) {
    return { ok: false, emptyPath: empty };
  }
  if (root.t === 'num' && !isFinite(root.value)) {
    return { ok: false, emptyPath: [] };
  }
  return { ok: true, text: _toExpr(root, false) };
}

// A double quoted string literal the formula tokenizer reads back unchanged (used for text and for property names).
function quoteString(value: string): string {
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t')
    .replace(/\r/g, '\\r');
  return '"' + escaped + '"';
}

function _toExpr(block: Block, noWrapNegNum: boolean): string {
  switch (block.t) {
    case 'prop':
      return 'prop(' + quoteString(block.name) + ')';
    case 'num':
      if (block.value < 0 && !noWrapNegNum) return '(' + String(block.value) + ')';
      return String(block.value);
    case 'text':
      return quoteString(block.value);
    case 'bool':
      return String(block.value);
    case 'op': {
      // toExpression() has already checked that no slot is empty.
      const l = block.left as Block;
      const r = block.right as Block;
      const left = _toExpr(l, false);
      const right = _toExpr(r, false);
      const leftParens = l.t === 'op' || l.t === 'neg';
      const rightParens = r.t === 'op' || r.t === 'neg';
      return (leftParens ? '(' + left + ')' : left) + ' ' + block.op + ' ' + (rightParens ? '(' + right + ')' : right);
    }
    case 'neg': {
      const operand = block.operand!;
      const operandText = _toExpr(operand, true);
      const operandParens = operand.t === 'op' || operand.t === 'neg';
      return '-' + (operandParens ? '(' + operandText + ')' : operandText);
    }
    case 'fn': {
      const argsText = block.args.map((a) => _toExpr(a as Block, false)).join(', ');
      return block.name + '(' + argsText + ')';
    }
  }
}

export interface AstNode {
  kind: 'number' | 'string' | 'bool' | 'null' | 'prop' | 'unary' | 'binary' | 'call';
  value?: number | string | boolean;
  name?: string;
  op?: string;
  operand?: AstNode;
  left?: AstNode;
  right?: AstNode;
  args?: AstNode[];
}

export type FromAst = { ok: true; block: Block } | { ok: false; reason: string };

function _fromAst(ast: AstNode, depth: number): FromAst {
  if (depth > 32) {
    return { ok: false, reason: 'This formula is too deep to show as blocks.' };
  }
  switch (ast.kind) {
    case 'number':
      if (ast.value === undefined || typeof ast.value !== 'number') return { ok: false, reason: 'This formula cannot be shown as blocks.' };
      return { ok: true, block: { t: 'num', value: ast.value } };
    case 'string':
      if (ast.value === undefined || typeof ast.value !== 'string') return { ok: false, reason: 'This formula cannot be shown as blocks.' };
      return { ok: true, block: { t: 'text', value: ast.value } };
    case 'bool':
      if (ast.value === undefined || typeof ast.value !== 'boolean') return { ok: false, reason: 'This formula cannot be shown as blocks.' };
      return { ok: true, block: { t: 'bool', value: ast.value } };
    case 'null':
      return { ok: false, reason: 'The empty value cannot be shown as blocks.' };
    case 'prop':
      if (ast.name === undefined || typeof ast.name !== 'string') return { ok: false, reason: 'This formula cannot be shown as blocks.' };
      return { ok: true, block: { t: 'prop', name: ast.name } };
    case 'unary':
      if (ast.op === undefined || ast.operand === undefined) return { ok: false, reason: 'This formula cannot be shown as blocks.' };
      if (ast.op !== 'neg') return { ok: false, reason: 'This formula cannot be shown as blocks.' };
      const operandResult = _fromAst(ast.operand, depth + 1);
      if (!operandResult.ok) return operandResult;
      return { ok: true, block: { t: 'neg', operand: operandResult.block } };
    case 'binary':
      if (ast.op === undefined || ast.left === undefined || ast.right === undefined) return { ok: false, reason: 'This formula cannot be shown as blocks.' };
      if (!(_opSet as Set<string>).has(ast.op)) {
        return { ok: false, reason: 'This formula cannot be shown as blocks.' };
      }
      const leftResult = _fromAst(ast.left, depth + 1);
      if (!leftResult.ok) return leftResult;
      const rightResult = _fromAst(ast.right, depth + 1);
      if (!rightResult.ok) return rightResult;
      return { ok: true, block: { t: 'op', op: ast.op as BinaryOp, left: leftResult.block, right: rightResult.block } };
    case 'call':
      if (ast.name === undefined || ast.args === undefined) return { ok: false, reason: 'This formula cannot be shown as blocks.' };
      if (typeof ast.name !== 'string') return { ok: false, reason: 'This formula cannot be shown as blocks.' };
      const fnSpec = _fnMap.get(ast.name);
      if (!fnSpec) return { ok: false, reason: 'The function ' + ast.name + ' is not available as a block.' };
      if (ast.args.length < fnSpec.minArgs) return { ok: false, reason: 'The function ' + ast.name + ' has the wrong number of values.' };
      if (ast.args.length > fnSpec.maxArgs) return { ok: false, reason: 'The function ' + ast.name + ' has the wrong number of values.' };
      const newArgs: Array<Block | null> = [];
      for (let i = 0; i < ast.args.length; i++) {
        const argResult = _fromAst(ast.args[i], depth + 1);
        if (!argResult.ok) return argResult;
        newArgs.push(argResult.block);
      }
      return { ok: true, block: { t: 'fn', name: ast.name, args: newArgs } };
  }
  // A node whose kind is none of the above (malformed input from outside the type system).
  return { ok: false, reason: 'This formula cannot be shown as blocks.' };
}

export function fromAst(ast: AstNode): FromAst {
  return _fromAst(ast, 0);
}
