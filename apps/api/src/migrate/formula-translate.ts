// Translates Notion formula expressions into Jotbury's formula language and validates them
// against the target database's property list.

import { validateFormulaForProperties } from '../databases/formula.ts';
import type { DbPropertyRecord } from '../databases/values.ts';

export type FormulaTranslationResult =
  | { ok: true; expression: string }
  | { ok: false; reason: string };

const SIMPLE_RENAME: Record<string, string> = {
  format: 'toString',
  replaceAll: 'replace',
  slice: 'substring',
};

const BINARY_OP_FNS: Record<string, string> = {
  equal: '==',
  unequal: '!=',
  add: '+',
  subtract: '-',
  multiply: '*',
  divide: '/',
  larger: '>',
  smaller: '<',
  largerEq: '>=',
  smallerEq: '<=',
};

function findMatchingParen(src: string, openIdx: number): number {
  let depth = 0;
  let inQuote: string | null = null;
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i];
    if (inQuote) {
      if (ch === '\\') {
        i++;
      } else if (ch === inQuote) {
        inQuote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevelArgs(inner: string): string[] {
  const args: string[] = [];
  let depth = 0;
  let inQuote: string | null = null;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (inQuote) {
      if (ch === '\\') {
        i++;
      } else if (ch === inQuote) {
        inQuote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
    } else if (ch === ',' && depth === 0) {
      args.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = inner.slice(start).trim();
  if (tail.length > 0 || args.length > 0) args.push(tail);
  return args;
}

function rewriteNotionSyntax(expr: string): string {
  let out = '';
  let i = 0;
  let inQuote: string | null = null;

  while (i < expr.length) {
    const ch = expr[i];
    if (inQuote) {
      out += ch;
      if (ch === '\\' && i + 1 < expr.length) {
        out += expr[i + 1];
        i += 2;
        continue;
      }
      if (ch === inQuote) inQuote = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      out += ch;
      i++;
      continue;
    }

    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_') {
      const start = i;
      while (
        i < expr.length &&
        ((expr[i] >= 'a' && expr[i] <= 'z') ||
          (expr[i] >= 'A' && expr[i] <= 'Z') ||
          (expr[i] >= '0' && expr[i] <= '9') ||
          expr[i] === '_')
      ) {
        i++;
      }
      const ident = expr.slice(start, i);
      if (i < expr.length && expr[i] === '(') {
        const closeIdx = findMatchingParen(expr, i);
        if (closeIdx !== -1) {
          const inner = expr.slice(i + 1, closeIdx);
          const args = splitTopLevelArgs(inner).map(rewriteNotionSyntax);
          if (ident in BINARY_OP_FNS && args.length === 2) {
            out += `(${args[0]} ${BINARY_OP_FNS[ident]} ${args[1]})`;
            i = closeIdx + 1;
            continue;
          }
          if (ident === 'unaryMinus' && args.length === 1) {
            out += `(-${args[0]})`;
            i = closeIdx + 1;
            continue;
          }
          const mappedName = SIMPLE_RENAME[ident] ?? ident;
          out += `${mappedName}(${args.join(', ')})`;
          i = closeIdx + 1;
          continue;
        }
      }
      out += ident;
      continue;
    }

    out += ch;
    i++;
  }

  return out;
}

export function translateNotionFormula(
  notionExpr: string | undefined,
  existingProps: DbPropertyRecord[],
  /** What the columns that Notion names are called in Jotbury. */
  names: ReadonlyMap<string, string> = new Map(),
): FormulaTranslationResult {
  if (!notionExpr || notionExpr.trim().length === 0) {
    return { ok: false, reason: 'empty formula expression' };
  }
  const named = notionExpr.trim().replace(/\bprop\(("(?:[^"\\]|\\.)*")\)/g, (all, quoted: string) => {
    const name = names.get(quoted.slice(1, -1).replace(/\\(.)/g, '$1'));
    return name === undefined ? all : `prop(${JSON.stringify(name)})`;
  });
  const translated = rewriteNotionSyntax(named);
  try {
    validateFormulaForProperties(existingProps, translated);
    return { ok: true, expression: translated };
  } catch (err) {
    return {
      ok: false,
      reason: (err as Error).message,
    };
  }
}
