// Pure document edits for the public API: replace the content under a heading, or insert blocks after an anchor.
// These work on the parsed Tiptap JSON only. Storage, permissions, versioning and sanitising stay in blocks/service.ts,
// and the whole edited document goes through the same sanitiser as every other write path.

export interface DocNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: DocNode[];
  text?: string;
  [key: string]: unknown;
}

export interface HeadingRef {
  text: string;
  level?: number;
  /** Zero-based. Required when the same heading text appears more than once. */
  occurrence?: number;
}

export type DocEditErrorCode = 'heading_not_found' | 'ambiguous_heading' | 'anchor_out_of_range';

export class DocEditError extends Error {
  readonly code: DocEditErrorCode;
  constructor(code: DocEditErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * Status, code and message for this error. Only a caller that may read the page meets one: a caller that may not is
 * refused every content-dependent anchor before the page is read (editNeedsPageRead in routes/v1.ts), and inserting at
 * the start or the end of a page cannot fail.
 */
export function docEditFailure(e: DocEditError): { status: number; code: string; message: string } {
  return { status: e.code === 'heading_not_found' ? 404 : 400, code: e.code, message: e.message };
}

function nodeText(node: DocNode): string {
  if (typeof node.text === 'string') return node.text;
  return (node.content ?? []).map(nodeText).join('');
}

function headingLevel(node: DocNode): number {
  const lvl = node.attrs?.level;
  return typeof lvl === 'number' ? lvl : 1;
}

function matchingHeadings(nodes: DocNode[], ref: HeadingRef, from: number): number[] {
  const want = ref.text.trim();
  const hits: number[] = [];
  for (let i = from; i < nodes.length; i++) {
    const n = nodes[i];
    if (n.type !== 'heading') continue;
    if (nodeText(n).trim() !== want) continue;
    if (ref.level !== undefined && headingLevel(n) !== ref.level) continue;
    hits.push(i);
  }
  return hits;
}

/** Index of the heading the reference names, searching from `from`. Ambiguity is an error, never a guess. */
export function findHeading(nodes: DocNode[], ref: HeadingRef, from = 0): number {
  const hits = matchingHeadings(nodes, ref, from);
  if (hits.length === 0) {
    throw new DocEditError('heading_not_found', `heading "${ref.text}" not found`);
  }
  if (ref.occurrence === undefined) {
    if (hits.length > 1) {
      throw new DocEditError(
        'ambiguous_heading',
        `heading "${ref.text}" appears ${hits.length} times; pass occurrence`,
      );
    }
    return hits[0];
  }
  const hit = hits[ref.occurrence];
  if (hit === undefined) {
    throw new DocEditError('heading_not_found', `heading "${ref.text}" has no occurrence ${ref.occurrence}`);
  }
  return hit;
}

function topLevel(doc: DocNode): DocNode[] {
  return Array.isArray(doc.content) ? doc.content : [];
}

/**
 * Replace everything between the `heading` and the end of its section with `content`. The section ends at `until`
 * when given, otherwise at the next heading of the same or a higher level, otherwise at the end of the document.
 * Both boundary headings stay. Every node outside the range is returned untouched.
 */
export function replaceSection(doc: DocNode, heading: HeadingRef, until: HeadingRef | undefined, content: DocNode[]): DocNode {
  const nodes = topLevel(doc);
  const start = findHeading(nodes, heading);
  let end = nodes.length;
  if (until) {
    end = findHeading(nodes, until, start + 1);
  } else {
    const level = headingLevel(nodes[start]);
    for (let i = start + 1; i < nodes.length; i++) {
      if (nodes[i].type === 'heading' && headingLevel(nodes[i]) <= level) {
        end = i;
        break;
      }
    }
  }
  return { ...doc, content: [...nodes.slice(0, start + 1), ...content, ...nodes.slice(end)] };
}

export type InsertAnchor = { afterIndex: number } | { afterHeading: HeadingRef } | null;

/** Insert `content` after the anchored top-level block. No anchor appends to the end; afterIndex -1 inserts first. */
export function insertAfter(doc: DocNode, anchor: InsertAnchor, content: DocNode[]): DocNode {
  const nodes = topLevel(doc);
  let at = nodes.length;
  if (anchor && 'afterIndex' in anchor) {
    if (anchor.afterIndex < -1 || anchor.afterIndex >= nodes.length) {
      throw new DocEditError('anchor_out_of_range', `afterIndex ${anchor.afterIndex} is outside the document (${nodes.length} blocks)`);
    }
    at = anchor.afterIndex + 1;
  } else if (anchor) {
    at = findHeading(nodes, anchor.afterHeading) + 1;
  }
  return { ...doc, content: [...nodes.slice(0, at), ...content, ...nodes.slice(at)] };
}
