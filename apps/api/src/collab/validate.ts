import * as Y from 'yjs';
import {
  InvalidDocumentError,
  MAX_DOC_DEPTH,
  MAX_DOC_NODES,
  sanitizeDocContent,
} from '../blocks/service.ts';
import { storableText, wellFormed } from '../storable-text.ts';
import { DEFAULT_CALLOUT_ICON, canonicalHighlightColor, canonicalTextColor, normalizeCodeLanguage, normalizeImageLayout } from '@jotbury/shared';

const MAX_TEXT_LENGTH = 200_000;
/** The nesting limit of a document's JSON (checkPlainObjectSafety on the whole document): ~35 levels of elements. */
const MAX_JSON_DEPTH = MAX_DOC_DEPTH + 10;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const EMPTY_ATTR_MARKS = new Set(['bold', 'italic', 'strike', 'code', 'underline']);
const PLAIN_ATTR_NODES = new Set(['table', 'tableRow']);

export interface ValidationResult {
  valid: boolean;
  reason?: string;
  sanitizedJson?: string;
  doc?: Record<string, unknown>;
  /** Why an invalid document failed (pen test 2026-12-21 F3). 'limit': ONLY a size limit (text run length, node count,
   *  nesting): the same content with those limits lifted passes every other check. 'content': anything else, including
   *  forbidden content found beside or below a broken limit, so a limit never hides it. */
  kind?: 'limit' | 'content';
}

/** The size limits a validation applies. STRICT is what a document must meet; RELAXED lifts them to classify a failure,
 *  except nesting, which is only raised to a ceiling (the walk is recursive), past which the verdict is 'content'. */
interface SizeLimits {
  textLength: number;
  nodes: number;
  depth: number;
  jsonDepth: number;
  sanitizer: boolean;
}
const STRICT: SizeLimits = {
  textLength: MAX_TEXT_LENGTH,
  nodes: MAX_DOC_NODES,
  depth: MAX_DOC_DEPTH,
  jsonDepth: MAX_JSON_DEPTH,
  sanitizer: true,
};
const RELAXED_DEPTH = MAX_DOC_DEPTH * 4;
const RELAXED: SizeLimits = {
  textLength: Infinity,
  nodes: Infinity,
  depth: RELAXED_DEPTH,
  jsonDepth: RELAXED_DEPTH * 2 + 10,
  sanitizer: false,
};
const NESTING_TOO_DEEP = 'object nesting too deep';

/** Conversion errors that are a size limit (see ValidationResult.kind); every other one is content. */
const LIMIT_ERRORS = new Set(['text node exceeds max length', 'document exceeds max node count', 'document exceeds max depth']);

function hasForbiddenOwnKeys(obj: object): boolean {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
  }
  const proto = Object.getPrototypeOf(obj);
  if (proto !== null && proto !== Object.prototype && proto !== Array.prototype) {
    return true;
  }
  return false;
}

function checkPlainObjectSafety(val: unknown, depth = 0, maxDepth = MAX_JSON_DEPTH): string | null {
  if (depth > maxDepth) return NESTING_TOO_DEEP;
  if (val === null || typeof val !== 'object') return null;
  if (Array.isArray(val)) {
    for (const item of val) {
      const err = checkPlainObjectSafety(item, depth + 1, maxDepth);
      if (err) return err;
    }
    return null;
  }
  if (hasForbiddenOwnKeys(val)) {
    return 'forbidden prototype-pollution key';
  }
  for (const key of Object.keys(val)) {
    if (FORBIDDEN_KEYS.has(key)) return 'forbidden prototype-pollution key';
    const err = checkPlainObjectSafety((val as Record<string, unknown>)[key], depth + 1, maxDepth);
    if (err) return err;
  }
  return null;
}

function convertXmlText(
  xmlText: Y.XmlText,
  budget: { nodes: number },
  limits: SizeLimits,
): { nodes: Record<string, unknown>[]; error?: string } {
  const delta = xmlText.toDelta() as Array<{ insert: unknown; attributes?: Record<string, unknown> }>;
  const out: Record<string, unknown>[] = [];

  for (const op of delta) {
    if (typeof op.insert !== 'string') {
      return { nodes: [], error: 'non-string delta insert' };
    }
    if (op.insert.length === 0) continue;
    if (op.insert.length > limits.textLength) {
      return { nodes: [], error: 'text node exceeds max length' };
    }
    if (++budget.nodes > limits.nodes) {
      return { nodes: [], error: 'document exceeds max node count' };
    }

    const textNode: Record<string, unknown> = { type: 'text', text: op.insert };
    if (op.attributes !== undefined) {
      if (op.attributes === null || typeof op.attributes !== 'object' || Array.isArray(op.attributes)) {
        return { nodes: [], error: 'invalid delta attributes' };
      }
      // Attribute nesting keeps its limit in every mode: an editor never nests marks, so it is content.
      const safetyErr = checkPlainObjectSafety(op.attributes);
      if (safetyErr) return { nodes: [], error: safetyErr };

      const marks: Array<{ type: string; attrs?: Record<string, unknown> }> = [];
      for (const [markName, markVal] of Object.entries(op.attributes)) {
        if (FORBIDDEN_KEYS.has(markName)) {
          return { nodes: [], error: 'forbidden mark name' };
        }
        if (markVal === null || markVal === undefined || markVal === false) {
          continue;
        }
        if (markVal === true) {
          marks.push({ type: markName });
        } else if (typeof markVal === 'object' && !Array.isArray(markVal)) {
          const markAttrs = markVal as Record<string, unknown>;
          if (Object.keys(markAttrs).length > 0) {
            marks.push({ type: markName, attrs: { ...markAttrs } });
          } else {
            marks.push({ type: markName });
          }
        } else {
          return { nodes: [], error: `invalid mark value for ${markName}` };
        }
      }
      if (marks.length > 0) {
        textNode.marks = marks;
      }
    }
    out.push(textNode);
  }

  return { nodes: out };
}

function convertXmlElement(
  el: Y.XmlElement,
  depth: number,
  budget: { nodes: number },
  limits: SizeLimits,
): { node?: Record<string, unknown>; error?: string } {
  if (depth > limits.depth) {
    return { error: 'document exceeds max depth' };
  }
  if (++budget.nodes > limits.nodes) {
    return { error: 'document exceeds max node count' };
  }

  const type = el.nodeName;
  if (typeof type !== 'string' || type.length === 0 || FORBIDDEN_KEYS.has(type)) {
    return { error: 'invalid node name' };
  }

  // Attribute nesting keeps its limit in every mode: no node's attributes nest like this, so it is content.
  const rawAttrs = el.getAttributes();
  const safetyErr = checkPlainObjectSafety(rawAttrs);
  if (safetyErr) return { error: safetyErr };

  const node: Record<string, unknown> = { type };
  if (Object.keys(rawAttrs).length > 0) {
    node.attrs = { ...rawAttrs };
  }

  const children: Record<string, unknown>[] = [];
  for (const child of el.toArray()) {
    if (child instanceof Y.XmlElement) {
      const res = convertXmlElement(child, depth + 1, budget, limits);
      if (res.error) return { error: res.error };
      if (res.node) children.push(res.node);
    } else if (child instanceof Y.XmlText) {
      const res = convertXmlText(child, budget, limits);
      if (res.error) return { error: res.error };
      children.push(...res.nodes);
    } else {
      return { error: 'unsupported Yjs XML child type' };
    }
  }

  if (children.length > 0) {
    node.content = children;
  }

  return { node };
}

/** One element as JSON, `depth` levels down; undefined for one that the validator would refuse as it stands. */
export function yXmlElementToJson(el: Y.XmlElement, depth: number): Record<string, unknown> | undefined {
  return convertXmlElement(el, depth, { nodes: 0 }, STRICT).node;
}

export function yXmlFragmentToDocJson(fragment: Y.XmlFragment): {
  doc?: Record<string, unknown>;
  error?: string;
} {
  return convertFragment(fragment, STRICT);
}

function convertFragment(
  fragment: Y.XmlFragment,
  limits: SizeLimits,
): { doc?: Record<string, unknown>; error?: string } {
  const budget = { nodes: 1 };
  const content: Record<string, unknown>[] = [];

  for (const child of fragment.toArray()) {
    if (child instanceof Y.XmlElement) {
      const res = convertXmlElement(child, 1, budget, limits);
      if (res.error) return { error: res.error };
      if (res.node) content.push(res.node);
    } else if (child instanceof Y.XmlText) {
      const res = convertXmlText(child, budget, limits);
      if (res.error) return { error: res.error };
      content.push(...res.nodes);
    } else {
      return { error: 'unsupported Yjs XML root child type' };
    }
  }

  return { doc: { type: 'doc', content } };
}

function normalizeMarkForCompare(mark: Record<string, unknown>): Record<string, unknown> {
  const type = mark.type as string;
  const attrs =
    mark.attrs && typeof mark.attrs === 'object' && !Array.isArray(mark.attrs)
      ? { ...(mark.attrs as Record<string, unknown>) }
      : undefined;

  if (EMPTY_ATTR_MARKS.has(type)) {
    if (!attrs || Object.keys(attrs).length === 0) {
      return { type };
    }
    return { type, attrs };
  }

  if ((type === 'textStyle' || type === 'highlight') && attrs && typeof attrs.color === 'string') {
    // A live document written before named colours holds the old palette hex; the sanitiser rewrites it to
    // the name, so compare the two as equal (the name is what gets stored). Any other value stays as-is and
    // therefore differs from the sanitised output, which rejects the update.
    const canon = type === 'textStyle' ? canonicalTextColor(attrs.color) : canonicalHighlightColor(attrs.color);
    if (canon) attrs.color = canon;
    return { type, attrs };
  }

  if (type === 'link' && attrs) {
    // Tiptap Link extension stores `class: null` by default; allow null class only.
    if (Object.hasOwn(attrs, 'class') && attrs.class === null) {
      delete attrs.class;
    }
    return { type, attrs };
  }

  return attrs && Object.keys(attrs).length > 0 ? { type, attrs } : { type };
}

/** The plain name of a language: nothing that could be markup, a second class name or a style. */
const PLAIN_LANGUAGE_RE = /^[A-Za-z0-9+#._-]{1,32}$/;

/**
 * A known spelling of a listed language (```js) is stored as its id, so the two are the same block. An unlisted language
 * is stored as "no language". An editor opened before 2026-12-22 still sends the name a person typed (```mermaid), so a
 * plain name is accepted as that; anything else stays as it is here, and so differs from the sanitised output.
 */
function normalizeLanguageForCompare(attrs: Record<string, unknown>): void {
  const id = normalizeCodeLanguage(attrs.language);
  if (id) attrs.language = id;
  else if (typeof attrs.language === 'string' && PLAIN_LANGUAGE_RE.test(attrs.language)) delete attrs.language;
}

/** Nothing is stored of an empty text, or of one that holds only NUL characters. */
const isEmptyText = ({ type, text }: Record<string, unknown>): boolean => type === 'text' && typeof text === 'string' && !/[^\0]/.test(text);

const CELL = { colspan: 1, rowspan: 1 };

/**
 * What a setting that is missing counts as: what the editor shows without it, where the sanitiser stores the same. Yjs can
 * lose a setting: two people change it at the same moment, one of the two values stays, and when that person undoes the
 * change, the value from before does not come back. Only a missing one counts as this; any other value, null as well, has to
 * come out of the sanitiser unchanged. Not in this list, and so refused: what the sanitiser drops the whole block without
 * (the page of a page link). An image has its own rule below. collab-editor-schema.test.ts compares all this with the editor.
 */
export const DEFAULT_SETTINGS: ReadonlyMap<string, Readonly<Record<string, unknown>>> = new Map(
  Object.entries({
    heading: { level: 1 },
    orderedList: { start: 1 },
    taskItem: { checked: false },
    toggle: { open: false }, // as it is stored; the editor shows it open, but folding is no content
    callout: { icon: DEFAULT_CALLOUT_ICON },
    tableCell: CELL,
    tableHeader: CELL,
    mention: { label: '' },
    video: { caption: '' },
    audio: { caption: '' },
    fileBlock: { caption: '' },
    bookmark: { title: '', description: '', image: '', siteName: '' },
  }),
);

function normalizeNodeForCompare(node: Record<string, unknown>): Record<string, unknown> {
  const type = node.type as string;
  const out: Record<string, unknown> = { type };

  if (node.text !== undefined) {
    out.text = node.text;
  }

  if (Array.isArray(node.marks) && node.marks.length > 0) {
    out.marks = node.marks.map((m) => normalizeMarkForCompare(m as Record<string, unknown>));
  }

  const defaults = DEFAULT_SETTINGS.get(type);
  const sent = node.attrs === undefined ? defaults : node.attrs;
  if (sent && typeof sent === 'object' && !Array.isArray(sent)) {
    const attrs: Record<string, unknown> = { ...defaults, ...sent };
    if (PLAIN_ATTR_NODES.has(type) && Object.keys(attrs).length === 0) {
      // table/tableRow accept omitted or {} attrs equivalently
    } else if (type === 'image') {
      const normalizedLayout = normalizeImageLayout(attrs);
      if (attrs.width === undefined) attrs.width = normalizedLayout.width;
      if (attrs.layout === undefined) attrs.layout = normalizedLayout.layout;
      if (attrs.alt === undefined || attrs.alt === null) attrs.alt = '';
      out.attrs = attrs;
    } else {
      // y-prosemirror omits null attrs (a Y-derived node has no `language`, `color` ... where the sanitiser
      // emits null), so a null attr and an absent one are the same node. Any other value is compared exactly.
      for (const key of Object.keys(attrs)) {
        if (attrs[key] === null) delete attrs[key];
      }
      // The editor writes a to-do's `indent: 0`; the sanitiser stores "not indented" as no indent at all. Only the number
      // 0 is that; every other value has to come out of the sanitiser unchanged.
      if (type === 'taskItem' && attrs.indent === 0) delete attrs.indent;
      if (type === 'codeBlock') normalizeLanguageForCompare(attrs);
      if (Object.keys(attrs).length > 0) out.attrs = attrs;
    }
  } else if (PLAIN_ATTR_NODES.has(type)) {
    // omit empty attrs
  }

  if (Array.isArray(node.content)) {
    const content = (node.content as Record<string, unknown>[]).filter((c) => !isEmptyText(c));
    if (type === 'doc' || content.length > 0) {
      out.content = content.map(normalizeNodeForCompare);
    }
  } else if (type === 'doc') {
    out.content = [];
  }

  return out;
}

/**
 * What holds words that a person pastes, or the address of a bookmark or an embed. Nothing else: the other editors get the
 * value as it was sent, and there a NUL in a link's `rel` would switch off what the word stands for.
 */
const WORDS = new Set(['text', 'alt', 'caption', 'label', 'latex', 'title', 'description', 'siteName', 'url']);

/**
 * Words count as what is stored of them: without NUL characters, which some programs leave in copied text. The sanitiser
 * has checked an address with the NUL still in it, so one that is only allowed without it is not `stored` at all.
 */
const sameWords = (sent: unknown, stored: unknown): boolean => typeof sent === 'string' && storableText(sent) === stored;

/**
 * Whether `a`, what an editor sent, is `b`, what the sanitiser made of it. Half an emoji is U+FFFD in any value: a browser
 * reads an address that way too.
 */
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (typeof a !== 'object') return typeof a === 'string' && wellFormed(a) === b;
  if (Array.isArray(a) !== Array.isArray(b)) return false;

  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }

  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.hasOwn(objB, key)) return false;
    if (!deepEqual(objA[key], objB[key]) && !(WORDS.has(key) && sameWords(objA[key], objB[key]))) return false;
  }
  return true;
}

/**
 * Pure validator for a ProseMirror-shaped document JSON object.
 * Rejects prototype-pollution keys, oversized/deeply nested docs, and any node,
 * mark, or attribute that `sanitizeDocContent` would strip or alter.
 */
export function validateDocJson(doc: unknown): ValidationResult {
  return validateDocJsonWith(doc, STRICT);
}

/** validateDocJson under `limits`; a failure that names no size limit is content. */
function validateDocJsonWith(doc: unknown, limits: SizeLimits): ValidationResult {
  const result = checkDocJson(doc, limits);
  return result.valid || result.kind ? result : { ...result, kind: 'content' };
}

function checkDocJson(doc: unknown, limits: SizeLimits): ValidationResult {
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
    return { valid: false, reason: 'document root must be an object' };
  }
  // On the whole document this is its nesting limit; a forbidden key is content.
  const safetyErr = checkPlainObjectSafety(doc, 0, limits.jsonDepth);
  if (safetyErr) {
    return { valid: false, reason: safetyErr, ...(safetyErr === NESTING_TOO_DEEP ? { kind: 'limit' as const } : {}) };
  }
  const rec = doc as Record<string, unknown>;
  if (rec.type !== 'doc') {
    return { valid: false, reason: 'document root must have type doc' };
  }

  let serializedInput: string;
  try {
    serializedInput = JSON.stringify(doc);
  } catch {
    return { valid: false, reason: 'document is not JSON-serializable' };
  }

  let sanitizedJson: string | null | undefined;
  try {
    sanitizedJson = sanitizeDocContent('doc', serializedInput, { enforceLimits: limits.sanitizer });
  } catch (err) {
    if (err instanceof InvalidDocumentError) {
      return { valid: false, reason: err.message, kind: err.kind };
    }
    return { valid: false, reason: 'sanitization failed' };
  }

  if (typeof sanitizedJson !== 'string') {
    return { valid: false, reason: 'sanitized output missing' };
  }

  const sanitizedParsed = JSON.parse(sanitizedJson) as Record<string, unknown>;
  const normInput = normalizeNodeForCompare(rec);
  const normSanitized = normalizeNodeForCompare(sanitizedParsed);

  if (!deepEqual(normInput, normSanitized)) {
    return { valid: false, reason: 'document contains disallowed nodes, marks, or attributes' };
  }

  return { valid: true, sanitizedJson, doc: sanitizedParsed };
}

/**
 * Convert `Y.XmlFragment('default')` from a Y.Doc into ProseMirror JSON without a schema
 * and validate it against the server's ALLOWLIST sanitizer.
 */
export function validateYDoc(ydoc: Y.Doc): ValidationResult {
  const fragment = ydoc.getXmlFragment('default');
  const strict = validateFragment(fragment, STRICT);
  if (strict.valid || strict.kind === 'content') return strict;
  // Only a size limit failed so far, and checking stopped there. The same content with the size limits lifted must pass
  // every other check, or the verdict is content: forbidden content is never hidden behind a limit (pen test F3).
  const relaxed = validateFragment(fragment, RELAXED);
  return relaxed.valid ? strict : { ...relaxed, kind: 'content' };
}

function validateFragment(fragment: Y.XmlFragment, limits: SizeLimits): ValidationResult {
  const converted = convertFragment(fragment, limits);
  if (converted.error) {
    // Past the RELAXED depth ceiling the verdict is content too: validateYDoc treats any relaxed failure as content.
    return { valid: false, reason: converted.error, kind: LIMIT_ERRORS.has(converted.error) ? 'limit' : 'content' };
  }
  return validateDocJsonWith(converted.doc, limits);
}

/** The limits ownGrowthBreaksLimit holds one sender's growth to: the validator's own. */
const GROWTH_LIMITS = { text: MAX_TEXT_LENGTH, nodes: MAX_DOC_NODES, jsonDepth: MAX_JSON_DEPTH };

/**
 * Whether what `doc` holds beyond `base` (one sender's content: every Yjs item past base's state vector) breaks a size
 * limit BY ITSELF (pen test 2026-12-21 F3): more new characters in one delta run than a text run may hold; more nodes added
 * (elements and text runs, as the validator counts them) than a document may hold; or a chain of new nested elements
 * deeper than the JSON nesting limit allows even under the root with nothing in its deepest element (2 levels per
 * element plus the leaf's type). Crossing a limit that others' content had already reached is not this.
 */
export function ownGrowthBreaksLimit(doc: Y.Doc, base: Y.Doc, limits = GROWTH_LIMITS): boolean {
  const sv = Y.decodeStateVector(Y.encodeStateVector(base));
  const isNew = (item: Y.Item): boolean => item.id.clock >= (sv.get(item.id.client) ?? 0);
  const grown = sizeOf(doc, isNew);
  return (
    grown.maxNewText > limits.text ||
    grown.nodes - sizeOf(base, () => false).nodes > limits.nodes ||
    grown.maxNewChain * 2 + 1 > limits.jsonDepth
  );
}

/** Node count (as the validator counts it), and the most new characters in one text and the longest chain of new
 *  nested elements. Iterative: a document here can be deeper than any recursion should go. */
function sizeOf(doc: Y.Doc, isNew: (item: Y.Item) => boolean): { nodes: number; maxNewText: number; maxNewChain: number } {
  let nodes = 1;
  let maxNewText = 0;
  let maxNewChain = 0;
  const stack: Array<[Y.XmlElement | Y.XmlText, number]> = [];
  const push = (children: unknown[], chain: number): void => {
    for (const c of children) if (c instanceof Y.XmlElement || c instanceof Y.XmlText) stack.push([c, chain]);
  };
  push(doc.getXmlFragment('default').toArray(), 0);
  while (stack.length > 0) {
    const [node, chain] = stack.pop()!;
    if (node instanceof Y.XmlElement) {
      nodes++;
      const own = isNew(node._item!) ? chain + 1 : 0;
      if (own > maxNewChain) maxNewChain = own;
      push(node.toArray(), own);
      continue;
    }
    for (const op of node.toDelta() as Array<{ insert: unknown }>) {
      if (typeof op.insert === 'string' && op.insert.length > 0) nodes++;
    }
    // New characters per delta run, with toDelta()'s boundaries (re-review 2026-12-21 #3): a run is the visible
    // strings between visible format, embed or type items; deleted items are skipped. The validator limits each run.
    let added = 0;
    for (let it = node._start; it !== null; it = it.right) {
      if (it.deleted) continue;
      if (it.content instanceof Y.ContentString) {
        if (isNew(it)) added += it.length;
      } else if (it.content instanceof Y.ContentFormat || it.content instanceof Y.ContentEmbed || it.content instanceof Y.ContentType) {
        if (added > maxNewText) maxNewText = added;
        added = 0;
      }
    }
    if (added > maxNewText) maxNewText = added;
  }
  return { nodes, maxNewText, maxNewChain };
}
