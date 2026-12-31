import type { FastifyInstance, FastifyRequest } from 'fastify';
import { MAX_DOC_NODES } from './blocks/service.ts';
import { storableText } from './storable-text.ts';

/** What people paste or import: page titles, plain text, documents, CSV; and what a browser reports of its own errors. */
const PASTED_KEYS = new Set(['title', 'text', 'document', 'content', 'csv', 'message', 'stack']);
/** JSON of any shape, which may use any key: nothing below one of these counts as pasted. */
const FREE_JSON_KEYS = new Set(['props', 'values', 'config', 'filter', 'sorts']);

// Prisma cannot write a JSON value nested deeper than about 123 levels (nor read one deeper than about 127), and code
// that follows the nesting by calling itself overflows the stack at some thousands.
const MAX_JSON_DEPTH = 100;
const MAX_JSON_CONTAINERS = MAX_DOC_NODES * 2; // as for a document (assertDocWithinLimits)

/** Answered with its status by the error handler (app.ts). */
export class RefusedInputError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

/** The routes for programs promise errors of their own shape. */
export function shapedFor(req: FastifyRequest, err: Error, code = 'invalid_input'): Error {
  if (!/^\/(v1|mcp)\b/.test(req.url)) return err;
  return Object.assign(err, { error: { code, message: err.message, requestId: req.requestId } });
}

type Container = Record<string, unknown>;
const isContainer = (v: unknown): v is Container => v !== null && typeof v === 'object';

/**
 * Makes parsed JSON storable, in place. Half an emoji becomes U+FFFD. A NUL character is dropped from what is `pasted`
 * and refused anywhere else, and so is nesting or a size that no honest value has. A pasted document may be larger: it
 * has limits, and a 400, of its own.
 */
export function makeStorable(value: unknown, pasted = false): void {
  if (!isContainer(value)) return;
  const stack = [{ node: value, depth: 1, pasted, free: false }];
  let seen = 0;
  const storable = (text: string, isPasted: boolean): string => {
    if (!isPasted && text.includes('\0')) throw new RefusedInputError('the NUL character (U+0000) is not allowed here');
    return storableText(text);
  };
  while (stack.length > 0) {
    const at = stack.pop()!;
    if (!at.pasted && (at.depth > MAX_JSON_DEPTH || ++seen > MAX_JSON_CONTAINERS)) {
      throw new RefusedInputError('request too deeply nested or too large');
    }
    for (const [key, child] of Object.entries(at.node)) {
      const childPasted = at.pasted || (!at.free && PASTED_KEYS.has(key));
      const storableKey = storable(key, childPasted);
      if (storableKey !== key) {
        // "__pro\0to__": what Fastify refuses in a body may not appear once the NUL is dropped.
        if (storableKey in {}) throw new RefusedInputError('a name in the JSON is not allowed');
        delete at.node[key];
      }
      if (isContainer(child)) {
        at.node[storableKey] = child;
        stack.push({ node: child, depth: at.depth + 1, pasted: childPasted, free: at.free || FREE_JSON_KEYS.has(key) });
      } else {
        at.node[storableKey] = typeof child === 'string' ? storable(child, childPasted) : child;
      }
    }
  }
}

/** For JSON inside a text (a filter in the query, a cursor), which the check of the request cannot see into. */
export function parseStorableJson(text: string): unknown {
  const value = JSON.parse(text) as unknown;
  makeStorable(value);
  return value;
}

/**
 * Applies makeStorable to the address, the query and the JSON body of every request, before its route sees them. The
 * address and the query come first: some routes look into the database before they read a large body (document-body.ts).
 */
export function registerRequestInput(app: FastifyInstance): void {
  app.addHook('preParsing', async (req) => check(req, [req.params, req.query]));
  app.addHook('preValidation', async (req) => check(req, [req.body]));
}

function check(req: FastifyRequest, parts: unknown[]): void {
  try {
    for (const part of parts) {
      if (!Buffer.isBuffer(part)) makeStorable(part);
    }
  } catch (err) {
    throw shapedFor(req, err as Error);
  }
}
