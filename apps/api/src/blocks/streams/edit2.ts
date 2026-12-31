import { STORED_COLOR_NAMES, calloutIcon, foldExtraColumns } from '@jotbury/shared';
import { INLINE_NODES } from '../callout-lines.ts';
import type { DocStreamSanitizers } from './types.ts';

export const ALLOWED_PALETTE_IDS: ReadonlySet<string> = new Set(STORED_COLOR_NAMES);

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidIsoDate(val: string): boolean {
  if (!DATE_RE.test(val)) return false;
  const [y, m, d] = val.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

function sanitizePaletteId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const norm = raw.trim().toLowerCase();
  return ALLOWED_PALETTE_IDS.has(norm) ? norm : null;
}

export function sanitizeBlockColor(raw: unknown): { text?: string; background?: string } | null {
  if (typeof raw === 'string') {
    const id = sanitizePaletteId(raw);
    return id ? { background: id } : null;
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const text = sanitizePaletteId(rec.text);
  const background = sanitizePaletteId(rec.background);
  if (!text && !background) return null;
  return {
    ...(text ? { text } : {}),
    ...(background ? { background } : {}),
  };
}

// What must never sit directly under a column: text and what stands in a line of it, and columns.
const NON_BLOCK_COLUMN_CHILDREN = new Set<unknown>([...INLINE_NODES, 'columnList', 'column']);

// Owned by the "edit2" build stream: register its node and mark sanitizers here only.
const sanitizers: DocStreamSanitizers = {
  nodes: {
    callout: (attrs, h) => {
      const color = sanitizePaletteId(attrs.color);
      const blockColor = sanitizeBlockColor(attrs.blockColor);
      return {
        type: 'callout',
        attrs: {
          icon: calloutIcon(attrs.icon),
          color,
          ...(blockColor ? { blockColor } : {}),
        },
        ...h.children(),
      };
    },

    columnList: (_attrs, h) => {
      const rawChildren = h.children().content ?? [];
      const columns = rawChildren.filter(
        (c): c is { type: string; content?: unknown[] } =>
          c !== null &&
          typeof c === 'object' &&
          !Array.isArray(c) &&
          (c as { type?: unknown }).type === 'column',
      );
      if (columns.length < 2) return null;
      // Stored layouts keep 2 to 5 columns (pages from before 2026-11-27 have 4 and 5; new ones are 2 or 3). Any beyond
      // the fifth (only a hand-made request) are folded into it, so no block is lost.
      const folded = foldExtraColumns(columns.map((c) => c.content ?? []));
      return {
        type: 'columnList',
        content: folded.map((content, i) => ({ ...columns[i], content })),
      };
    },

    column: (_attrs, h) => {
      const rawChildren = h.children().content ?? [];
      // Columns hold block-level nodes only: drop inline nodes and nested columns.
      const safeChildren = rawChildren.filter((c) => {
        if (c === null || typeof c !== 'object' || Array.isArray(c)) return false;
        const t = (c as { type?: unknown }).type;
        return typeof t === 'string' && !NON_BLOCK_COLUMN_CHILDREN.has(t);
      });
      return {
        type: 'column',
        content: safeChildren.length > 0 ? safeChildren : [h.addChild({ type: 'paragraph' })],
      };
    },

    tableOfContents: () => ({
      type: 'tableOfContents',
    }),

    mention: (attrs, h) => {
      const kind = attrs.kind;
      if (kind !== 'user' && kind !== 'page' && kind !== 'date') return null;
      const id = attrs.id;
      if (typeof id !== 'string') return null;
      if (kind === 'user' || kind === 'page') {
        if (!h.UUID_RE.test(id)) return null;
      } else if (!isValidIsoDate(id)) {
        return null;
      }
      const label = typeof attrs.label === 'string' ? attrs.label.slice(0, 200) : '';
      return {
        type: 'mention',
        attrs: { kind, id, label },
      };
    },
  },
  marks: {},
};

export default sanitizers;
