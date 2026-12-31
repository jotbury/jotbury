import { Extension } from '@tiptap/core';
import { isChangeOrigin } from '@tiptap/extension-collaboration';
import { Fragment, Slice, type Mark, type Node as PmNode } from '@tiptap/pm/model';
import { Plugin, type EditorState, type Transaction } from '@tiptap/pm/state';
import {
  calloutIcon, canToggleHeading, canonicalHighlightColor, canonicalTextColor, clampTodoIndent, normalizeBlockColor, normalizeCodeLanguage,
  normalizeImageLayout, resolveEmbedUrl, sanitizeLinkHref,
} from '@jotbury/shared';
import { isLink, takeOut } from './refused-links.ts';

// The live-editing server refuses an update when its sanitiser (apps/api/src/blocks) would change anything in it. Typing
// and pasting make such things all the time: ```mermaid, a link copied with its class, <ol type="a">, a table cell over
// 30 columns. So everything done in this editor is brought into the stored form in the same step, before it is sent,
// whichever way it came in: typed, pasted, dropped, from Markdown or from a command. What is lost here is what the server
// would not store either. apps/api/test/collab-editor-schema.test.ts tries odd values on every attribute of the editor's
// schema and fails when one of them gets past these rules and is refused.

type Attrs = Record<string, unknown>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isId = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);

function whole(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback;
}

function textOf(value: unknown, maxLength: number): string {
  return typeof value === 'string' ? value.slice(0, maxLength) : '';
}

function isDay(value: unknown): boolean {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const day = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().startsWith(value);
}

function webAddress(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim().length > 2048) return null;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url.toString() : null;
}

function cell({ colspan, rowspan, colwidth }: Attrs): Attrs {
  const widths = Array.isArray(colwidth) && colwidth.length <= 20 && colwidth.every((w) => Number.isInteger(w) && w >= 20 && w <= 2000);
  return { colspan: whole(colspan, 1, 20, 1), rowspan: whole(rowspan, 1, 20, 1), colwidth: widths ? colwidth : null };
}

const media = ({ fileId, caption }: Attrs): Attrs | null => (isId(fileId) ? { caption: textOf(caption, 500) } : null);
const math = ({ latex }: Attrs): Attrs => ({ latex: textOf(latex, 2000) });

/** Per node, the stored form of its attributes (those that are left out are stored as they are); null: it is not stored. */
const NODES: Readonly<Record<string, (attrs: Attrs) => Attrs | null>> = {
  heading: ({ level, collapsible, open }) => {
    const stored = whole(level, 1, 4, 1);
    return { level: stored, collapsible: collapsible === true && canToggleHeading(stored), open: open !== false };
  },
  orderedList: ({ start }) => ({ start: whole(start, 1, 1_000_000, 1), type: null }),
  codeBlock: ({ language }) => ({ language: normalizeCodeLanguage(language) }),
  taskItem: ({ checked, indent }) => ({ checked: checked === true, indent: clampTodoIndent(indent) || null }),
  toggle: ({ open }) => ({ open: open === true }),
  callout: ({ icon, color }) => ({
    icon: calloutIcon(icon),
    color: normalizeBlockColor(typeof color === 'string' ? color : null)?.background ?? null,
  }),
  tableCell: cell,
  tableHeader: cell,
  image: (attrs) =>
    isId(attrs.imageId) ? { alt: attrs.alt === null ? null : textOf(attrs.alt, 1000), ...normalizeImageLayout(attrs) } : null,
  pageLink: ({ pageId }) => (isId(pageId) ? {} : null),
  databaseView: ({ databaseId, viewId }) => (isId(databaseId) ? { viewId: isId(viewId) ? viewId : null } : null),
  mention: ({ kind, id, label }) => {
    const known = kind === 'date' ? isDay(id) : (kind === 'user' || kind === 'page') && isId(id);
    return known ? { label: textOf(label, 200) } : null;
  },
  video: media,
  audio: media,
  fileBlock: media,
  mathInline: math,
  mathBlock: math,
  bookmark: ({ url, title, description, image, siteName }) => {
    const address = webAddress(url);
    if (!address) return null;
    return {
      url: address,
      title: textOf(title, 200),
      description: textOf(description, 300),
      image: /^\/api\/link-preview\/image\/[0-9a-f]{64}$/.test(textOf(image, 200)) ? image : '',
      siteName: textOf(siteName, 100),
    };
  },
  embed: ({ url }) => {
    const embed = resolveEmbedUrl(textOf(url, 4096));
    return embed ? { url: embed.originalUrl, provider: embed.provider } : null;
  },
};

const MARKS: Readonly<Record<string, (attrs: Attrs) => Attrs | null>> = {
  link: ({ href }) => (sanitizeLinkHref(href) ? { target: '_blank', rel: 'noopener noreferrer nofollow', class: null } : null),
  textStyle: ({ color }) => named(canonicalTextColor(color)),
  highlight: ({ color }) => named(canonicalHighlightColor(color)),
};
const named = (color: string | null): Attrs | null => (color ? { color } : null);

/** A list or an object is compared by what is in it; NaN is not null, though JSON writes it like that. */
function same(a: unknown, b: unknown): boolean {
  return (a ?? null) === (b ?? null) || (typeof a === 'object' && typeof b === 'object' && JSON.stringify(a) === JSON.stringify(b));
}

/** The attributes to change so that `attrs` are in their stored form, empty when they are; null: not stored at all. */
function repairs(rules: typeof NODES, name: string, attrs: Attrs): Array<[string, unknown]> | null {
  const stored = Object.hasOwn(rules, name) ? rules[name](attrs) : {};
  if (stored === null) return null;
  const all = 'blockColor' in attrs ? { ...stored, blockColor: normalizeBlockColor(attrs.blockColor) } : stored;
  return Object.entries(all).filter(([key, value]) => !same(value, attrs[key]));
}

/** What a mention becomes on a page that takes none: what is copied of it as plain text. The others hold no words. */
const wordsOf = ({ attrs: { label } }: PmNode): string => (label ? `@${textOf(label, 200)}` : '');

/** Brings what changed between two states into the form the server stores. Null when it is already. `linksRefused`: see refused-links.ts. */
export function storableChange(before: PmNode, state: EditorState, linksRefused = false): Transaction | null {
  const start = before.content.findDiffStart(state.doc.content);
  const end = before.content.findDiffEnd(state.doc.content);
  if (start === null || !end) return null;
  const tr = state.tr;
  const refused: Array<{ node: PmNode; pos: number }> = [];
  // When the ends cross (a copy of a neighbour was inserted) everything equals what was there before: nothing to visit.
  state.doc.nodesBetween(start, end.b, (node, pos) => {
    const changes = linksRefused && isLink(node.type.name) ? null : repairs(NODES, node.type.name, node.attrs);
    if (!changes) {
      refused.push({ node, pos });
      return false;
    }
    for (const [key, value] of changes) tr.setNodeAttribute(pos, key, value);
    if (node.isInline) node.marks.forEach((mark) => repairMark(tr, mark, pos, pos + node.nodeSize));
    return true;
  });
  // Last, from the end: the other changes leave every position as it was.
  for (const { node, pos } of refused.reverse()) takeOut(tr, node, pos, linksRefused ? wordsOf(node) : '');
  return tr.docChanged ? tr : null;
}

function repairMark(tr: Transaction, mark: Mark, from: number, to: number): void {
  const changes = repairs(MARKS, mark.type.name, mark.attrs);
  if (changes?.length === 0) return;
  tr.removeMark(from, to, mark);
  if (changes) tr.addMark(from, to, mark.type.create({ ...mark.attrs, ...Object.fromEntries(changes) }));
}

/** What is pasted or dropped, with every table cell in its stored form. */
function storableCells(content: Fragment): Fragment {
  const nodes: PmNode[] = [];
  content.forEach((node) => {
    const inside = storableCells(node.content);
    const isCell = node.type.name === 'tableCell' || node.type.name === 'tableHeader';
    nodes.push(isCell ? node.type.create({ ...node.attrs, ...cell(node.attrs) }, inside) : node.copy(inside));
  });
  return Fragment.from(nodes);
}

export const Storable = Extension.create<object, { linksRefused: boolean }>({
  name: 'storable',
  addStorage: () => ({ linksRefused: false }),
  addProseMirrorPlugins() {
    const { storage } = this;
    return [
      new Plugin({
        // What arrives from other people was checked by the server, and is theirs: someone who may only read must not
        // send a repair of it.
        appendTransaction: (transactions, before, state) =>
          transactions.some((tr) => tr.docChanged && !isChangeOrigin(tr)) ? storableChange(before.doc, state, storage.linksRefused) : null,
        props: {
          // Afterwards is too late for these: the table a cell is pasted into gets a cell for every column and row it speaks of.
          transformPasted: (slice) => new Slice(storableCells(slice.content), slice.openStart, slice.openEnd),
        },
      }),
    ];
  },
});
