// Jotbury — database formula engine (Stream S6).
//
// A formula is a small expression language evaluated SERVER-SIDE against a row's own
// property values (via prop("Name")). There is NO eval/Function: the expression is
// tokenised, parsed to an AST with a recursive-descent parser, type-checked, and run
// by a bounded tree-walking interpreter. Limits: max 2000 chars, max AST depth 32,
// max 10_000 evaluation steps, capped string length, no recursion, no access to
// anything except the row's own property values.

export const MAX_FORMULA_LENGTH = 2000;
export const MAX_FORMULA_DEPTH = 32;
export const MAX_FORMULA_EVAL_STEPS = 10_000;
export const MAX_FORMULA_STRING_LENGTH = 100_000;

export type FormulaScalarType = 'number' | 'string' | 'boolean' | 'date';
export type FormulaType = FormulaScalarType | `list<${FormulaScalarType}>`;

const LIST_TYPES: ReadonlySet<string> = new Set([
  'list<number>',
  'list<string>',
  'list<boolean>',
  'list<date>',
]);

export function isListType(t: FormulaType): boolean {
  return LIST_TYPES.has(t);
}

export function listElementType(t: FormulaType): FormulaScalarType | null {
  if (!isListType(t)) return null;
  return t.slice(5, -1) as FormulaScalarType;
}

// ---------------------------------------------------------------------------
// Tokeniser
// ---------------------------------------------------------------------------

export type FormulaToken =
  | { kind: 'number'; value: number; pos: number }
  | { kind: 'string'; value: string; pos: number }
  | { kind: 'ident'; value: string; pos: number }
  | { kind: 'op'; value: string; pos: number }
  | { kind: 'eof'; pos: number };

const TWO_CHAR_OPS = ['==', '!=', '<=', '>='];
const ONE_CHAR_OPS = ['+', '-', '*', '/', '%', '^', '<', '>', '(', ')', ','];

export interface TokenizeResult {
  ok: true;
  tokens: FormulaToken[];
}
export interface TokenizeError {
  ok: false;
  error: string;
  position: number;
}

export function tokenizeFormula(input: string): TokenizeResult | TokenizeError {
  const tokens: FormulaToken[] = [];
  let i = 0;
  const n = input.length;

  while (i < n) {
    const ch = input[i];

    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i++;
      continue;
    }

    // Number
    if ((ch >= '0' && ch <= '9') || (ch === '.' && i + 1 < n && input[i + 1] >= '0' && input[i + 1] <= '9')) {
      const start = i;
      while (i < n && input[i] >= '0' && input[i] <= '9') i++;
      if (i < n && input[i] === '.') {
        i++;
        while (i < n && input[i] >= '0' && input[i] <= '9') i++;
      }
      if (i < n && (input[i] === 'e' || input[i] === 'E')) {
        let j = i + 1;
        if (j < n && (input[j] === '+' || input[j] === '-')) j++;
        if (j < n && input[j] >= '0' && input[j] <= '9') {
          j++;
          while (j < n && input[j] >= '0' && input[j] <= '9') j++;
          i = j;
        }
      }
      const text = input.slice(start, i);
      const value = Number(text);
      if (!Number.isFinite(value)) {
        return { ok: false, error: 'number literal out of range', position: start };
      }
      tokens.push({ kind: 'number', value, pos: start });
      continue;
    }

    // String
    if (ch === '"' || ch === "'") {
      const start = i;
      const quote = ch;
      i++;
      let value = '';
      let closed = false;
      while (i < n) {
        const c = input[i];
        if (c === '\\' && i + 1 < n) {
          const esc = input[i + 1];
          if (esc === 'n') value += '\n';
          else if (esc === 't') value += '\t';
          else if (esc === 'r') value += '\r';
          else if (esc === '\\' || esc === quote) value += esc;
          else return { ok: false, error: `invalid escape sequence '\\${esc}' in string`, position: i };
          i += 2;
          continue;
        }
        if (c === quote) {
          closed = true;
          i++;
          break;
        }
        if (c === '\n') {
          return { ok: false, error: 'unterminated string (newline)', position: start };
        }
        value += c;
        i++;
      }
      if (!closed) return { ok: false, error: 'unterminated string', position: start };
      tokens.push({ kind: 'string', value, pos: start });
      continue;
    }

    // Identifier
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_') {
      const start = i;
      while (i < n) {
        const c = input[i];
        if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c === '_') i++;
        else break;
      }
      tokens.push({ kind: 'ident', value: input.slice(start, i), pos: start });
      continue;
    }

    // Operators
    const two = input.slice(i, i + 2);
    if (TWO_CHAR_OPS.includes(two)) {
      tokens.push({ kind: 'op', value: two, pos: i });
      i += 2;
      continue;
    }
    if (ONE_CHAR_OPS.includes(ch)) {
      tokens.push({ kind: 'op', value: ch, pos: i });
      i++;
      continue;
    }

    return { ok: false, error: `unexpected character "${ch}"`, position: i };
  }

  tokens.push({ kind: 'eof', pos: n });
  return { ok: true, tokens };
}

// ---------------------------------------------------------------------------
// AST + parser
// ---------------------------------------------------------------------------

export type FormulaNode =
  | { kind: 'number'; value: number; pos: number }
  | { kind: 'string'; value: string; pos: number }
  | { kind: 'bool'; value: boolean; pos: number }
  | { kind: 'null'; pos: number }
  | { kind: 'prop'; name: string; pos: number }
  | { kind: 'unary'; op: 'neg'; operand: FormulaNode; pos: number }
  | { kind: 'binary'; op: FormulaBinaryOp; left: FormulaNode; right: FormulaNode; pos: number }
  | { kind: 'call'; name: string; args: FormulaNode[]; pos: number };

export type FormulaBinaryOp = '+' | '-' | '*' | '/' | '%' | '^' | '==' | '!=' | '<' | '<=' | '>' | '>=';

export interface ParseResult {
  ok: true;
  ast: FormulaNode;
  /** Property names referenced via prop("..."), in first-use order. */
  deps: string[];
}
export interface ParseError {
  ok: false;
  error: string;
  position: number;
}

class Parser {
  private idx = 0;
  private tokens: FormulaToken[];
  private currentDepth = 0;
  private maxDepth = 0;

  get deepest(): number {
    return this.maxDepth;
  }

  constructor(tokens: FormulaToken[]) {
    this.tokens = tokens;
  }

  private peek(): FormulaToken {
    return this.tokens[this.idx];
  }

  private next(): FormulaToken {
    const t = this.tokens[this.idx];
    this.idx++;
    return t;
  }

  private expectOp(value: string): FormulaToken {
    const t = this.peek();
    if (t.kind !== 'op' || t.value !== value) {
      throw {
        error: `expected "${value}" but found ${tokenLabel(t)}`,
        position: t.pos,
      };
    }
    return this.next();
  }

  parse(): FormulaNode {
    const node = this.parseComparison();
    const t = this.peek();
    if (t.kind !== 'eof') {
      throw {
        error: `unexpected token ${tokenLabel(t)}`,
        position: t.pos,
      };
    }
    return node;
  }

  private parseComparison(): FormulaNode {
    let left = this.parseAdditive();
    for (;;) {
      const t = this.peek();
      if (t.kind === 'op' && ['==', '!=', '<', '<=', '>', '>='].includes(t.value)) {
        this.next();
        const right = this.parseAdditive();
        left = { kind: 'binary', op: t.value as FormulaBinaryOp, left, right, pos: t.pos };
      } else {
        return left;
      }
    }
  }

  private parseAdditive(): FormulaNode {
    let left = this.parseMultiplicative();
    for (;;) {
      const t = this.peek();
      if (t.kind === 'op' && (t.value === '+' || t.value === '-')) {
        this.next();
        const right = this.parseMultiplicative();
        left = { kind: 'binary', op: t.value, left, right, pos: t.pos };
      } else {
        return left;
      }
    }
  }

  private parseMultiplicative(): FormulaNode {
    let left = this.parseExponent();
    for (;;) {
      const t = this.peek();
      if (t.kind === 'op' && (t.value === '*' || t.value === '/' || t.value === '%')) {
        this.next();
        const right = this.parseExponent();
        left = { kind: 'binary', op: t.value, left, right, pos: t.pos };
      } else {
        return left;
      }
    }
  }

  private parseExponent(): FormulaNode {
    const base = this.parseUnary();
    const t = this.peek();
    if (t.kind === 'op' && t.value === '^') {
      this.next();
      const exp = this.parseExponent(); // right-associative
      return { kind: 'binary', op: '^', left: base, right: exp, pos: t.pos };
    }
    return base;
  }

  private parseUnary(): FormulaNode {
    const t = this.peek();
    if (t.kind === 'op' && t.value === '-') {
      this.next();
      const operand = this.parseUnary();
      return { kind: 'unary', op: 'neg', operand, pos: t.pos };
    }
    return this.parsePrimary();
  }

  private parsePrimary(): FormulaNode {
    this.currentDepth++;
    if (this.currentDepth > this.maxDepth) this.maxDepth = this.currentDepth;
    try {
      return this.parsePrimaryInner();
    } finally {
      this.currentDepth--;
    }
  }

  private parsePrimaryInner(): FormulaNode {
    const t = this.peek();
    if (t.kind === 'number') {
      this.next();
      return { kind: 'number', value: t.value, pos: t.pos };
    }
    if (t.kind === 'string') {
      this.next();
      return { kind: 'string', value: t.value, pos: t.pos };
    }
    if (t.kind === 'ident') {
      this.next();
      if (t.value === 'true' || t.value === 'false') {
        return { kind: 'bool', value: t.value === 'true', pos: t.pos };
      }
      if (t.value === 'null') {
        return { kind: 'null', pos: t.pos };
      }
      const nxt = this.peek();
      if (nxt.kind === 'op' && nxt.value === '(') {
        this.next();
        const args: FormulaNode[] = [];
        const close = this.peek();
        if (close.kind === 'op' && close.value === ')') {
          this.next();
        } else {
          for (;;) {
            args.push(this.parseComparison());
            const after = this.peek();
            if (after.kind === 'op' && after.value === ',') {
              this.next();
              continue;
            }
            break;
          }
          this.expectOp(')');
        }
        if (t.value === 'prop' && args.length === 1 && args[0].kind === 'string') {
          return { kind: 'prop', name: (args[0] as { value: string }).value, pos: t.pos };
        }
        return { kind: 'call', name: t.value, args, pos: t.pos };
      }
      throw {
        error: `unknown identifier "${t.value}" (properties are read with prop("Name"))`,
        position: t.pos,
      };
    }
    if (t.kind === 'op' && t.value === '(') {
      this.next();
      const inner = this.parseComparison();
      this.expectOp(')');
      return inner;
    }
    throw {
      error: `unexpected token ${tokenLabel(t)}`,
      position: t.pos,
    };
  }
}

function tokenLabel(t: FormulaToken): string {
  if (t.kind === 'eof') return 'end of expression';
  return `"${t.value}"`;
}

function collectDeps(node: FormulaNode, out: string[]): void {
  switch (node.kind) {
    case 'prop':
      if (!out.includes(node.name)) out.push(node.name);
      return;
    case 'unary':
      collectDeps(node.operand, out);
      return;
    case 'binary':
      collectDeps(node.left, out);
      collectDeps(node.right, out);
      return;
    case 'call':
      for (const a of node.args) collectDeps(a, out);
      return;
    default:
      return;
  }
}

export function parseFormula(input: string): ParseResult | ParseError {
  if (typeof input !== 'string') return { ok: false, error: 'expression must be a string', position: 0 };
  if (input.length === 0) return { ok: false, error: 'expression is empty', position: 0 };
  if (input.length > MAX_FORMULA_LENGTH) {
    return { ok: false, error: `expression exceeds ${MAX_FORMULA_LENGTH} characters`, position: MAX_FORMULA_LENGTH };
  }

  const tok = tokenizeFormula(input);
  if (!tok.ok) return tok;

  const parser = new Parser(tok.tokens);
  try {
    const ast = parser.parse();
    if (parser.deepest > MAX_FORMULA_DEPTH) {
      return { ok: false, error: `expression nesting depth exceeds ${MAX_FORMULA_DEPTH}`, position: 0 };
    }
    const deps: string[] = [];
    collectDeps(ast, deps);
    return { ok: true, ast, deps };
  } catch (e) {
    const err = e as { error?: string; position?: number };
    return {
      ok: false,
      error: err?.error ?? 'invalid expression',
      position: typeof err?.position === 'number' ? err.position : 0,
    };
  }
}

// ---------------------------------------------------------------------------
// Type checking
// ---------------------------------------------------------------------------

const DATE_UNITS = new Set(['days', 'weeks', 'months', 'years']);
export const FORMAT_DATE_PATTERNS = [
  'YYYY',
  'YY',
  'MM',
  'DD',
  'YYYY-MM-DD',
  'YYYY/MM/DD',
  'MM/DD/YYYY',
  'DD.MM.YYYY',
  'YYYY-MM-DD HH:mm',
  'HH:mm:ss',
] as const;
export type FormatDatePattern = (typeof FORMAT_DATE_PATTERNS)[number];

export interface FormulaTypeError {
  ok: false;
  error: string;
  position?: number;
}

interface FnSpec {
  minArgs: number;
  maxArgs: number;
  /** Argument types; `*` accepts any type. */
  args: Array<FormulaType | 'any'>;
  result: FormulaType | 'branch'; // 'branch' = if(): result is the branch type
}

// NB: the "toString" entry is defined separately — an object-literal key named
// toString loses contextual typing against Record<string, FnSpec> (TS quirk).
const toStringSpec: FnSpec = { minArgs: 1, maxArgs: 1, args: ['any'], result: 'string' };

const FN_SPECS = new Map<string, FnSpec>([
  ['abs', { minArgs: 1, maxArgs: 1, args: ['number'], result: 'number' }],
  ['round', { minArgs: 1, maxArgs: 1, args: ['number'], result: 'number' }],
  ['floor', { minArgs: 1, maxArgs: 1, args: ['number'], result: 'number' }],
  ['ceil', { minArgs: 1, maxArgs: 1, args: ['number'], result: 'number' }],
  ['sqrt', { minArgs: 1, maxArgs: 1, args: ['number'], result: 'number' }],
  ['sign', { minArgs: 1, maxArgs: 1, args: ['number'], result: 'number' }],
  ['clamp', { minArgs: 3, maxArgs: 3, args: ['number', 'number', 'number'], result: 'number' }],
  ['min', { minArgs: 1, maxArgs: 10, args: ['number'], result: 'number' }],
  ['max', { minArgs: 1, maxArgs: 10, args: ['number'], result: 'number' }],
  ['sum', { minArgs: 1, maxArgs: 1, args: ['list<number>'], result: 'number' }],
  ['avg', { minArgs: 1, maxArgs: 1, args: ['list<number>'], result: 'number' }],
  ['count', { minArgs: 1, maxArgs: 1, args: ['any'], result: 'number' }],
  ['length', { minArgs: 1, maxArgs: 1, args: ['any'], result: 'number' }],
  ['concat', { minArgs: 2, maxArgs: 10, args: ['string'], result: 'string' }],
  ['contains', { minArgs: 2, maxArgs: 2, args: ['any', 'any'], result: 'boolean' }],
  ['startsWith', { minArgs: 2, maxArgs: 2, args: ['string', 'string'], result: 'boolean' }],
  ['endsWith', { minArgs: 2, maxArgs: 2, args: ['string', 'string'], result: 'boolean' }],
  ['lower', { minArgs: 1, maxArgs: 1, args: ['string'], result: 'string' }],
  ['upper', { minArgs: 1, maxArgs: 1, args: ['string'], result: 'string' }],
  ['trim', { minArgs: 1, maxArgs: 1, args: ['string'], result: 'string' }],
  ['replace', { minArgs: 3, maxArgs: 3, args: ['string', 'string', 'string'], result: 'string' }],
  ['substring', { minArgs: 2, maxArgs: 3, args: ['string', 'number', 'number'], result: 'string' }],
  ['join', { minArgs: 2, maxArgs: 2, args: ['any', 'string'], result: 'string' }],
  ['toNumber', { minArgs: 1, maxArgs: 1, args: ['any'], result: 'number' }],
  ['toString', toStringSpec],
  ['empty', { minArgs: 1, maxArgs: 1, args: ['any'], result: 'boolean' }],
  ['now', { minArgs: 0, maxArgs: 0, args: [], result: 'date' }],
  ['today', { minArgs: 0, maxArgs: 0, args: [], result: 'date' }],
  ['dateAdd', { minArgs: 3, maxArgs: 3, args: ['date', 'number', 'string'], result: 'date' }],
  ['dateBetween', { minArgs: 3, maxArgs: 3, args: ['date', 'date', 'string'], result: 'number' }],
  ['formatDate', { minArgs: 2, maxArgs: 2, args: ['date', 'string'], result: 'string' }],
  ['year', { minArgs: 1, maxArgs: 1, args: ['date'], result: 'number' }],
  ['month', { minArgs: 1, maxArgs: 1, args: ['date'], result: 'number' }],
  ['day', { minArgs: 1, maxArgs: 1, args: ['date'], result: 'number' }],
  ['weekday', { minArgs: 1, maxArgs: 1, args: ['date'], result: 'number' }],
  ['startOfMonth', { minArgs: 1, maxArgs: 1, args: ['date'], result: 'date' }],
  ['endOfMonth', { minArgs: 1, maxArgs: 1, args: ['date'], result: 'date' }],
  ['if', { minArgs: 3, maxArgs: 3, args: ['boolean', 'any', 'any'], result: 'branch' }],
  ['and', { minArgs: 2, maxArgs: 2, args: ['boolean', 'boolean'], result: 'boolean' }],
  ['or', { minArgs: 2, maxArgs: 2, args: ['boolean', 'boolean'], result: 'boolean' }],
  ['not', { minArgs: 1, maxArgs: 1, args: ['boolean'], result: 'boolean' }],
]);

function sameType(a: FormulaType, b: FormulaType): boolean {
  return a === b;
}

function typeName(t: FormulaType | 'null'): string {
  return t === 'null' ? 'empty' : t;
}

class TypeChecker {
  private props: Map<string, FormulaType>;

  constructor(props: Map<string, FormulaType>) {
    this.props = props;
  }

  check(node: FormulaNode): FormulaType | 'null' {
    switch (node.kind) {
      case 'number':
        return 'number';
      case 'string':
        return 'string';
      case 'bool':
        return 'boolean';
      case 'null':
        return 'null';
      case 'prop': {
        const t = this.props.get(node.name);
        if (!t) throw { error: `Unknown property '${node.name}'`, position: node.pos };
        return t;
      }
      case 'unary': {
        const t = this.check(node.operand);
        if (t !== 'number') throw { error: `unary - requires a number, got ${typeName(t)}`, position: node.pos };
        return 'number';
      }
      case 'binary':
        return this.checkBinary(node);
      case 'call':
        return this.checkCall(node);
    }
  }

  private checkBinary(node: Extract<FormulaNode, { kind: 'binary' }>): FormulaType | 'null' {
    const op = node.op;
    const lt = this.check(node.left);
    const rt = this.check(node.right);

    if (op === '==' || op === '!=') {
      // null compares with anything: null == null is true, null == value is false.
      if (lt === 'null' || rt === 'null') return 'boolean';
      if (!sameType(lt, rt)) {
        throw { error: `cannot compare ${typeName(lt)} with ${typeName(rt)} using ${op}`, position: node.pos };
      }
      if (isListType(lt) || isListType(rt)) {
        throw { error: `cannot compare lists using ${op}`, position: node.pos };
      }
      return 'boolean';
    }

    if (op === '+' ) {
      if (lt === 'number' && rt === 'number') return 'number';
      if (lt === 'string' && rt === 'string') return 'string';
      throw {
        error: `+ requires two numbers or two strings, got ${typeName(lt)} and ${typeName(rt)}`,
        position: node.pos,
      };
    }
    if (op === '<' || op === '<=' || op === '>' || op === '>=') {
      if ((lt === 'number' && rt === 'number') || (lt === 'date' && rt === 'date') || (lt === 'string' && rt === 'string')) {
        return 'boolean';
      }
      throw {
        error: `${op} requires two numbers, two dates, or two strings, got ${typeName(lt)} and ${typeName(rt)}`,
        position: node.pos,
      };
    }
    // -, *, /, %, ^
    if (lt === 'number' && rt === 'number') return 'number';
    throw {
      error: `${op} requires numbers, got ${typeName(lt)} and ${typeName(rt)}`,
      position: node.pos,
    };
  }

  private checkCall(node: Extract<FormulaNode, { kind: 'call' }>): FormulaType | 'null' {
    const name = node.name;
    if (name === 'prop') {
      if (node.args.length !== 1) throw { error: 'prop() takes exactly one argument', position: node.pos };
      const arg = node.args[0];
      if (arg.kind !== 'string') {
        throw { error: 'prop() argument must be a string literal', position: node.pos };
      }
      const t = this.props.get(arg.value);
      if (!t) throw { error: `Unknown property '${arg.value}'`, position: node.pos };
      return t;
    }

    const spec = FN_SPECS.get(name);
    if (!spec) throw { error: `Unknown function '${name}'`, position: node.pos };
    if (node.args.length < spec.minArgs || node.args.length > spec.maxArgs) {
      throw {
        error: `${name}() takes ${spec.minArgs === spec.maxArgs ? spec.minArgs : `${spec.minArgs}-${spec.maxArgs}`} argument(s), got ${node.args.length}`,
        position: node.pos,
      };
    }

    const argTypes: Array<FormulaType | 'null'> = [];
    for (let i = 0; i < node.args.length; i++) {
      const at = this.check(node.args[i]);
      argTypes.push(at);
      const expected = i < spec.args.length ? spec.args[i] : spec.args[spec.args.length - 1];
      if (expected === 'any') continue;
      if (at === 'null') {
        throw { error: `${name}() argument ${i + 1} must be ${expected}, not empty`, position: node.args[i].pos };
      }
      if (expected === 'number' && at === 'number') continue;
      if (expected === 'string' && at === 'string') continue;
      if (expected === 'boolean' && at === 'boolean') continue;
      if (expected === 'date' && at === 'date') continue;
      if (expected === 'list<number>' && at === 'list<number>') continue;
      throw {
        error: `${name}() argument ${i + 1} must be ${expected}, got ${typeName(at)}`,
        position: node.args[i].pos,
      };
    }

    // Function-specific literal checks.
    if ((name === 'dateAdd' || name === 'dateBetween') && node.args.length === 3) {
      const unit = node.args[2];
      if (unit.kind !== 'string' || !DATE_UNITS.has(unit.value)) {
        throw {
          error: `${name}() unit must be one of "days", "weeks", "months", "years"`,
          position: node.pos,
        };
      }
    }
    if (name === 'formatDate' && node.args.length === 2) {
      const pat = node.args[1];
      if (pat.kind !== 'string' || !(FORMAT_DATE_PATTERNS as readonly string[]).includes(pat.value)) {
        throw {
          error: `formatDate() pattern must be one of: ${FORMAT_DATE_PATTERNS.join(', ')}`,
          position: node.pos,
        };
      }
    }
    if (name === 'if') {
      const a = argTypes[1];
      const b = argTypes[2];
      if (a === 'null' || b === 'null') {
        // if(cond, x, null) / if(cond, null, x) is allowed; the result is the non-null branch.
        if (a === 'null' && b === 'null') throw { error: 'if() branches must not both be empty', position: node.pos };
        return a === 'null' ? (b as FormulaType) : (a as FormulaType);
      }
      if (!sameType(a as FormulaType, b as FormulaType)) {
        throw {
          error: `if() branches must have the same type, got ${typeName(a)} and ${typeName(b)}`,
          position: node.pos,
        };
      }
      return a as FormulaType;
    }

    return spec.result as FormulaType;
  }
}

export interface TypeCheckResult {
  ok: true;
  resultType: FormulaType;
}

export function typeCheckFormula(
  ast: FormulaNode,
  properties: Map<string, FormulaType>,
): TypeCheckResult | FormulaTypeError {
  try {
    const resultType = new TypeChecker(properties).check(ast);
    if (resultType === 'null') {
      return { ok: false, error: 'expression evaluates to empty', position: 0 };
    }
    return { ok: true, resultType };
  } catch (e) {
    const err = e as { error?: string; position?: number };
    return {
      ok: false,
      error: err?.error ?? 'type error',
      position: typeof err?.position === 'number' ? err.position : undefined,
    };
  }
}

// ---------------------------------------------------------------------------
// Evaluator
// ---------------------------------------------------------------------------

/**
 * Engine value. Dates are epoch milliseconds internally; the storage layer converts
 * to/from ISO strings. `null` is an empty cell; lists are arrays of scalars.
 */
export type FormulaValue = number | string | boolean | null;
export type FormulaResult = FormulaValue | FormulaValue[];

export interface FormulaEvalContext {
  /** Resolve a property name to the row's current engine value (null = empty). */
  resolveProp: (name: string) => FormulaResult | undefined;
  nowMs: number;
  todayMs: number;
}

export interface EvalResult {
  ok: true;
  value: FormulaResult;
}
export interface EvalError {
  ok: false;
  error: string;
}

function isDateValue(v: FormulaResult): v is number {
  return typeof v === 'number';
}

type EvalJob =
  | { kind: 'node'; node: FormulaNode }
  | { kind: 'combine'; op: FormulaBinaryOp }
  | { kind: 'neg' }
  | { kind: 'call'; node: Extract<FormulaNode, { kind: 'call' }> };

class Evaluator {
  private steps = 0;
  private ctx: FormulaEvalContext;

  constructor(ctx: FormulaEvalContext) {
    this.ctx = ctx;
  }

  /**
   * Iterative post-order tree walk (explicit stack): a pathological AST cannot
   * overflow the call stack, and every visited node counts against the step budget.
   */
  eval(root: FormulaNode): FormulaResult {
    const stack: EvalJob[] = [{ kind: 'node', node: root }];
    const values: FormulaResult[] = [];
    for (;;) {
      const job = stack.pop() as EvalJob;
      if (job.kind === 'node') {
        if (++this.steps > MAX_FORMULA_EVAL_STEPS) {
          throw new EvalFail('evaluation exceeded the step limit');
        }
        const n = job.node;
        switch (n.kind) {
          case 'number':
          case 'string':
          case 'bool':
            values.push(n.value);
            break;
          case 'null':
            values.push(null);
            break;
          case 'prop': {
            const v = this.ctx.resolveProp(n.name);
            values.push(v === undefined ? null : v);
            break;
          }
          case 'unary':
            stack.push({ kind: 'neg' });
            stack.push({ kind: 'node', node: n.operand });
            break;
          case 'binary':
            stack.push({ kind: 'combine', op: n.op });
            stack.push({ kind: 'node', node: n.right });
            stack.push({ kind: 'node', node: n.left });
            break;
          case 'call':
            stack.push({ kind: 'call', node: n });
            for (let i = n.args.length - 1; i >= 0; i--) {
              stack.push({ kind: 'node', node: n.args[i] });
            }
            break;
        }
      } else if (job.kind === 'neg') {
        const v = values.pop() as FormulaResult;
        if (!isDateValue(v)) throw new EvalFail('cannot apply - to an empty value');
        values.push(-v); // negation of a finite number is finite
      } else if (job.kind === 'combine') {
        const r = values.pop() as FormulaResult;
        const l = values.pop() as FormulaResult;
        values.push(this.applyBinary(job.op, l, r));
      } else {
        const count = job.node.args.length;
        const args = values.splice(values.length - count, count);
        values.push(this.applyCall(job.node.name, job.node, args));
      }
      if (stack.length === 0) return values[0] as FormulaResult;
    }
  }

  private needNumber(v: FormulaResult, what: string): number {
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new EvalFail(`${what}: expected a number`);
    return v;
  }

  private needString(v: FormulaResult, what: string): string {
    if (typeof v !== 'string') throw new EvalFail(`${what}: expected a string`);
    return v;
  }

  private needBoolean(v: FormulaResult, what: string): boolean {
    if (typeof v !== 'boolean') throw new EvalFail(`${what}: expected a boolean`);
    return v;
  }

  private needDate(v: FormulaResult, what: string): number {
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new EvalFail(`${what}: expected a date`);
    return v;
  }

  private needList(v: FormulaResult, what: string): FormulaValue[] {
    if (!Array.isArray(v)) throw new EvalFail(`${what}: expected a list`);
    return v;
  }

  private checkStringLen(s: string): string {
    if (s.length > MAX_FORMULA_STRING_LENGTH) throw new EvalFail('string too long');
    return s;
  }

  private applyBinary(op: FormulaBinaryOp, l: FormulaResult, r: FormulaResult): FormulaResult {
    if (op === '==' || op === '!=') {
      let eq: boolean;
      if (l === null && r === null) eq = true;
      else if (l === null || r === null) eq = false;
      else if (Array.isArray(l) || Array.isArray(r)) eq = false;
      else eq = l === r;
      return op === '==' ? eq : !eq;
    }

    if (op === '+') {
      if (typeof l === 'string' && typeof r === 'string') return this.checkStringLen(l + r);
      // As in Notion, an empty cell in a sum counts for nothing: a total of four scores is there before all four are.
      const other = l === null ? r : r === null ? l : undefined;
      if (other === null || typeof other === 'number' || typeof other === 'string') return other;
      const ln = this.needNumber(l, 'addition');
      const rn = this.needNumber(r, 'addition');
      return this.finite(ln + rn);
    }

    if (op === '<' || op === '<=' || op === '>' || op === '>=') {
      if (typeof l === 'string' && typeof r === 'string') {
        const c = l.localeCompare(r);
        return op === '<' ? c < 0 : op === '<=' ? c <= 0 : op === '>' ? c > 0 : c >= 0;
      }
      const ln = this.needNumber(l, op);
      const rn = this.needNumber(r, op);
      return op === '<' ? ln < rn : op === '<=' ? ln <= rn : op === '>' ? ln > rn : ln >= rn;
    }

    const ln = this.needNumber(l, op);
    const rn = this.needNumber(r, op);
    switch (op) {
      case '-':
        return this.finite(ln - rn);
      case '*':
        return this.finite(ln * rn);
      case '/':
        if (rn === 0) throw new EvalFail('Division by zero');
        return this.finite(ln / rn);
      case '%':
        if (rn === 0) throw new EvalFail('Division by zero');
        return this.finite(ln % rn);
      case '^':
        return this.finite(Math.pow(ln, rn));
      default:
        throw new EvalFail(`unsupported operator ${op}`);
    }
  }

  private finite(out: number): number {
    if (!Number.isFinite(out)) throw new EvalFail('Number out of range');
    return out;
  }

  private applyCall(name: string, node: Extract<FormulaNode, { kind: 'call' }>, args: FormulaResult[]): FormulaResult {
    switch (name) {
      case 'abs':
        return this.finite(Math.abs(this.needNumber(args[0], 'abs')));
      case 'round':
        return this.finite(Math.round(this.needNumber(args[0], 'round')));
      case 'floor':
        return this.finite(Math.floor(this.needNumber(args[0], 'floor')));
      case 'ceil':
        return this.finite(Math.ceil(this.needNumber(args[0], 'ceil')));
      case 'sqrt': {
        const n = this.needNumber(args[0], 'sqrt');
        if (n < 0) throw new EvalFail('sqrt() of a negative number');
        return this.finite(Math.sqrt(n));
      }
      case 'sign': {
        const n = this.needNumber(args[0], 'sign');
        return n === 0 ? 0 : Math.sign(n);
      }
      case 'clamp': {
        const n = this.needNumber(args[0], 'clamp');
        const lo = this.needNumber(args[1], 'clamp');
        const hi = this.needNumber(args[2], 'clamp');
        if (lo > hi) throw new EvalFail('clamp() needs min to be at most max');
        return n < lo ? lo : n > hi ? hi : n;
      }
      case 'min': {
        const nums = this.collectNumbers(args, 'min');
        return nums.length === 0 ? null : this.finite(Math.min(...nums));
      }
      case 'max': {
        const nums = this.collectNumbers(args, 'max');
        return nums.length === 0 ? null : this.finite(Math.max(...nums));
      }
      case 'sum': {
        const list = this.needList(args[0], 'sum');
        let total = 0;
        for (const v of list) total += this.needNumber(v, 'sum');
        return this.finite(total);
      }
      case 'avg': {
        const list = this.needList(args[0], 'avg');
        if (list.length === 0) return null;
        let total = 0;
        for (const v of list) total += this.needNumber(v, 'avg');
        return this.finite(total / list.length);
      }
      case 'count': {
        const v = args[0];
        if (Array.isArray(v)) return v.length;
        return v === null ? 0 : 1;
      }
      case 'length': {
        const v = args[0];
        if (typeof v === 'string') return v.length;
        if (Array.isArray(v)) return v.length;
        throw new EvalFail('length() expects a string or a list');
      }
      case 'concat': {
        let out = '';
        for (const a of args) out += this.needString(a, 'concat');
        return this.checkStringLen(out);
      }
      case 'contains': {
        const hay = args[0];
        const needle = args[1];
        if (typeof hay === 'string') {
          if (typeof needle !== 'string') throw new EvalFail('contains() needle must be a string for a string haystack');
          return hay.includes(needle);
        }
        if (Array.isArray(hay)) {
          const n = needle as FormulaValue;
          return hay.some((v) => v === n);
        }
        throw new EvalFail('contains() expects a string or a list');
      }
      case 'startsWith': {
        const s = this.needString(args[0], 'startsWith');
        const prefix = this.needString(args[1], 'startsWith');
        return s.startsWith(prefix);
      }
      case 'endsWith': {
        const s = this.needString(args[0], 'endsWith');
        const suffix = this.needString(args[1], 'endsWith');
        return s.endsWith(suffix);
      }
      case 'lower':
        return this.needString(args[0], 'lower').toLowerCase();
      case 'upper':
        return this.needString(args[0], 'upper').toUpperCase();
      case 'trim':
        return this.needString(args[0], 'trim').trim();
      case 'replace': {
        const s = this.needString(args[0], 'replace');
        const find = this.needString(args[1], 'replace');
        const rep = this.needString(args[2], 'replace');
        if (find.length === 0) return s;
        return this.checkStringLen(s.split(find).join(rep));
      }
      case 'substring': {
        const s = this.needString(args[0], 'substring');
        let start = Math.trunc(this.needNumber(args[1], 'substring'));
        if (start < 0) start = 0;
        if (node.args.length === 3) {
          let end = Math.trunc(this.needNumber(args[2], 'substring'));
          if (end < start) end = start;
          return s.slice(start, end);
        }
        return s.slice(start);
      }
      case 'join': {
        const list = this.needList(args[0], 'join');
        const sep = this.needString(args[1], 'join');
        return this.checkStringLen(list.map((v) => String(v === null ? '' : v)).join(sep));
      }
      case 'toNumber': {
        const v = args[0];
        if (typeof v === 'number') return v;
        if (typeof v === 'string') {
          const t = v.trim();
          if (t.length === 0) throw new EvalFail('toNumber() of an empty string');
          const n = Number(t);
          if (!Number.isFinite(n)) throw new EvalFail(`toNumber() of "${t}" is not a number`);
          return n;
        }
        throw new EvalFail('toNumber() expects a string or a number');
      }
      case 'toString': {
        const v = args[0];
        if (v === null) return '';
        if (typeof v === 'string') return v;
        if (typeof v === 'number') return String(v);
        if (typeof v === 'boolean') return v ? 'true' : 'false';
        if (Array.isArray(v)) {
          return this.checkStringLen(v.map((x) => (x === null ? '' : String(x))).join(', '));
        }
        return String(v);
      }
      case 'empty': {
        const v = args[0];
        if (v === null) return true;
        if (typeof v === 'string') return v.length === 0;
        if (Array.isArray(v)) return v.length === 0;
        return false;
      }
      case 'now':
        return this.ctx.nowMs;
      case 'today':
        return this.ctx.todayMs;
      case 'dateAdd':
        return dateAdd(this.needDate(args[0], 'dateAdd'), Math.trunc(this.needNumber(args[1], 'dateAdd')), unitOf(node));
      case 'dateBetween':
        return dateBetween(this.needDate(args[0], 'dateBetween'), this.needDate(args[1], 'dateBetween'), unitOf(node));
      case 'formatDate':
        return formatDateValue(this.needDate(args[0], 'formatDate'), patternOf(node));
      case 'year':
        return new Date(this.needDate(args[0], 'year')).getUTCFullYear();
      case 'month':
        return new Date(this.needDate(args[0], 'month')).getUTCMonth() + 1;
      case 'day':
        return new Date(this.needDate(args[0], 'day')).getUTCDate();
      case 'weekday': {
        const d = new Date(assertValidDateMs(this.needDate(args[0], 'weekday'))).getUTCDay();
        return d === 0 ? 7 : d;
      }
      case 'startOfMonth': {
        const d = new Date(assertValidDateMs(this.needDate(args[0], 'startOfMonth')));
        return utcDateMs(d.getUTCFullYear(), d.getUTCMonth(), 1);
      }
      case 'endOfMonth': {
        const d = new Date(assertValidDateMs(this.needDate(args[0], 'endOfMonth')));
        return utcDateMs(d.getUTCFullYear(), d.getUTCMonth() + 1, 0);
      }
      case 'if': {
        const cond = this.needBoolean(args[0], 'if');
        return cond ? args[1] : args[2];
      }
      case 'and':
        return this.needBoolean(args[0], 'and') && this.needBoolean(args[1], 'and');
      case 'or':
        return this.needBoolean(args[0], 'or') || this.needBoolean(args[1], 'or');
      case 'not':
        return !this.needBoolean(args[0], 'not');
      default:
        throw new EvalFail(`Unknown function '${name}'`);
    }
  }

  private collectNumbers(args: FormulaResult[], fn: string): number[] {
    const out: number[] = [];
    for (const a of args) {
      if (Array.isArray(a)) {
        for (const v of a) {
          if (v === null) continue;
          out.push(this.needNumber(v, fn));
        }
      } else if (a !== null) {
        out.push(this.needNumber(a, fn));
      }
    }
    return out;
  }
}

function unitOf(node: Extract<FormulaNode, { kind: 'call' }>): string {
  const a = node.args[2];
  if (a.kind !== 'string') throw new EvalFail('unit must be a string literal');
  return a.value;
}

function patternOf(node: Extract<FormulaNode, { kind: 'call' }>): string {
  const a = node.args[1];
  if (a.kind !== 'string') throw new EvalFail('pattern must be a string literal');
  return a.value;
}

class EvalFail extends Error {}

const MS_PER_DAY = 86_400_000;
const MAX_DATE_MS = 8_640_000_000_000_000;

function assertValidDateMs(ms: number): number {
  if (!Number.isFinite(ms) || Math.abs(ms) > MAX_DATE_MS || Number.isNaN(new Date(ms).getTime())) {
    throw new EvalFail('Date out of range');
  }
  return ms;
}

function utcDateMs(year: number, monthIndex: number, day: number): number {
  const out = new Date(0);
  out.setUTCFullYear(year, monthIndex, day);
  out.setUTCHours(0, 0, 0, 0);
  return assertValidDateMs(out.getTime());
}

function addCalendarMonths(ms: number, months: number): number {
  assertValidDateMs(ms);
  if (!Number.isFinite(months)) throw new EvalFail('Date out of range');
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  const day = d.getUTCDate();
  const total = y * 12 + m + months;
  if (!Number.isFinite(total)) throw new EvalFail('Date out of range');
  const ny = Math.floor(total / 12);
  const nm = ((total % 12) + 12) % 12;
  const daysInTarget = new Date(Date.UTC(ny, nm + 1, 0)).getUTCDate();
  return assertValidDateMs(Date.UTC(ny, nm, Math.min(day, daysInTarget)));
}

export function dateAdd(ms: number, n: number, unit: string): number {
  assertValidDateMs(ms);
  if (!Number.isFinite(n)) throw new EvalFail('Date out of range');
  if (unit === 'days') return assertValidDateMs(ms + n * MS_PER_DAY);
  if (unit === 'weeks') return assertValidDateMs(ms + n * 7 * MS_PER_DAY);
  if (unit === 'months') return addCalendarMonths(ms, n);
  if (unit === 'years') return addCalendarMonths(ms, n * 12);
  throw new EvalFail(`unknown date unit "${unit}"`);
}

export function dateBetween(aMs: number, bMs: number, unit: string): number {
  assertValidDateMs(aMs);
  assertValidDateMs(bMs);
  const d = new Date(aMs);
  const e = new Date(bMs);
  let out: number;
  if (unit === 'days') out = Math.round((bMs - aMs) / MS_PER_DAY);
  else if (unit === 'weeks') out = Math.round((bMs - aMs) / (7 * MS_PER_DAY));
  else if (unit === 'months') {
    out = (e.getUTCFullYear() - d.getUTCFullYear()) * 12 + (e.getUTCMonth() - d.getUTCMonth());
  } else if (unit === 'years') {
    out = e.getUTCFullYear() - d.getUTCFullYear();
  } else {
    throw new EvalFail(`unknown date unit "${unit}"`);
  }
  if (!Number.isFinite(out)) throw new EvalFail('Number out of range');
  return out;
}

export function formatDateValue(ms: number, pattern: string): string {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const mo = String(d.getUTCMonth() + 1).padStart(2, '0');
  const da = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mi = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  switch (pattern) {
    case 'YYYY':
      return String(y);
    case 'YY':
      return String(y).slice(-2);
    case 'MM':
      return mo;
    case 'DD':
      return da;
    case 'YYYY-MM-DD':
      return `${y}-${mo}-${da}`;
    case 'YYYY/MM/DD':
      return `${y}/${mo}/${da}`;
    case 'MM/DD/YYYY':
      return `${mo}/${da}/${y}`;
    case 'DD.MM.YYYY':
      return `${da}.${mo}.${y}`;
    case 'YYYY-MM-DD HH:mm':
      return `${y}-${mo}-${da} ${hh}:${mi}`;
    case 'HH:mm:ss':
      return `${hh}:${mi}:${ss}`;
    default:
      throw new EvalFail(`unknown date format pattern "${pattern}"`);
  }
}

export interface EvalOutcome {
  ok: true;
  value: FormulaResult;
}

export function evaluateFormula(
  ast: FormulaNode,
  ctx: FormulaEvalContext,
): EvalOutcome | EvalError {
  try {
    const value = new Evaluator(ctx).eval(ast);
    return { ok: true, value };
  } catch (e) {
    if (e instanceof EvalFail) return { ok: false, error: e.message };
    return { ok: false, error: 'evaluation failed' };
  }
}

// ---------------------------------------------------------------------------
// One-shot validation (used by the API validate endpoint and property create/update)
// ---------------------------------------------------------------------------

export interface FormulaPropertySpec {
  name: string;
  /** Engine type of the property's values. */
  type: FormulaType;
}

export type FormulaValidation =
  | { ok: true; resultType: FormulaType; deps: string[] }
  | { ok: false; error: string; position?: number };

export interface FormulaValidationOptions {
  allowVolatile?: boolean;
}

const VOLATILE_FUNCTIONS = new Set(['now', 'today']);

function findVolatileCall(node: FormulaNode): Extract<FormulaNode, { kind: 'call' }> | null {
  switch (node.kind) {
    case 'unary':
      return findVolatileCall(node.operand);
    case 'binary':
      return findVolatileCall(node.left) ?? findVolatileCall(node.right);
    case 'call':
      if (VOLATILE_FUNCTIONS.has(node.name)) return node;
      for (const arg of node.args) {
        const hit = findVolatileCall(arg);
        if (hit) return hit;
      }
      return null;
    default:
      return null;
  }
}

export function validateFormulaExpression(
  expression: string,
  properties: FormulaPropertySpec[],
  opts?: FormulaValidationOptions,
): FormulaValidation {
  const parsed = parseFormula(expression);
  if (!parsed.ok) return parsed;
  const map = new Map<string, FormulaType>();
  for (const p of properties) map.set(p.name, p.type);
  const checked = typeCheckFormula(parsed.ast, map);
  if (!checked.ok) return checked;
  if (opts?.allowVolatile === false) {
    const volatile = findVolatileCall(parsed.ast);
    if (volatile) {
      return {
        ok: false,
        error: 'volatile functions are not allowed in stored formulas; use them only in the live preview',
        position: volatile.pos,
      };
    }
  }
  return { ok: true, resultType: checked.resultType, deps: parsed.deps };
}

// ---------------------------------------------------------------------------
// Property type → engine type mapping
// ---------------------------------------------------------------------------

import type { PropertyType, RollupConfig } from './property-types.ts';

/**
 * Map a database property to the engine type its values take inside a formula:
 * - select/status → the option NAME (string)
 * - multi_select → list of option names
 * - person/relation → list of ids (strings)
 * - rollup → number (count/sum/percent/min/max), date (earliest/latest), list of texts (show_unique)
 * - formula → its declared result type
 */
export function propertyTypeToFormulaType(
  type: PropertyType,
  config: unknown,
): FormulaType {
  switch (type) {
    case 'title':
    case 'text':
    case 'url':
    case 'email':
    case 'phone':
      return 'string';
    case 'number':
    case 'autonumber':
      return 'number';
    case 'checkbox':
      return 'boolean';
    case 'date':
      return 'date';
    case 'select':
    case 'status':
      return 'string';
    case 'multi_select':
      return 'list<string>';
    case 'person':
    case 'files':
    case 'relation':
      return 'list<string>';
    case 'created_time':
    case 'last_edited_time':
      return 'date';
    case 'created_by':
    case 'last_edited_by':
      return 'string';
    case 'rollup': {
      const fn = (config as Partial<RollupConfig> | undefined)?.fn;
      if (fn === 'earliest' || fn === 'latest') return 'date';
      if (fn === 'show_unique') return 'list<string>';
      return 'number';
    }
    case 'formula': {
      const rt = (config as { resultType?: string } | undefined)?.resultType;
      if (rt === 'string') return 'string';
      if (rt === 'boolean') return 'boolean';
      if (rt === 'date') return 'date';
      if (rt === 'list') return 'list<string>';
      return 'number';
    }
    default:
      return 'string';
  }
}

export function formulaResultTypeToStorageKind(
  resultType: FormulaType,
): 'number' | 'string' | 'boolean' | 'date' | 'list' {
  if (resultType === 'number') return 'number';
  if (resultType === 'string') return 'string';
  if (resultType === 'boolean') return 'boolean';
  if (resultType === 'date') return 'date';
  return 'list';
}
