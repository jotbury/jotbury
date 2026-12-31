// Per-stream additions to the ALLOWLIST document sanitiser (service.ts). One module per build stream so parallel
// work never edits the same lines. A node or mark type is added here only together with the matching editor
// extension in apps/web/src/editor/streams/<stream>.ts. Anything not registered is dropped.

export interface SanitizeHelpers {
  clampInt: (val: unknown, min: number, max: number, fallback: number) => number;
  UUID_RE: RegExp;
  /** Sanitised children of the node being processed (already recursed, depth and node budget enforced). */
  children: () => { content?: unknown[] };
  /** A child the node must have but did not come with, held to the same limits as the ones that came (InvalidDocumentError). */
  addChild: (node: { type: string }) => unknown;
}

/** Return the sanitised node, or null to drop it (with its subtree). Never return unknown attributes. */
export type NodeSanitizer = (attrs: Record<string, unknown>, h: SanitizeHelpers) => unknown | null;

/** Return the sanitised attrs for the mark (use {} for none), or null to drop the mark. */
export type MarkSanitizer = (attrs: Record<string, unknown>) => Record<string, unknown> | null;

export interface DocStreamSanitizers {
  nodes: Record<string, NodeSanitizer>;
  marks: Record<string, MarkSanitizer>;
}

export const emptySanitizers = (): DocStreamSanitizers => ({ nodes: {}, marks: {} });
