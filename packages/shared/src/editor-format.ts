// Editor formatting rules that must agree between the web editor, the REST sanitiser and the live
// (Yjs) collab validator: the named colour palette, link href validation, the "Turn into" mapping
// and the block-handle menu. Pure functions only, so the three sides cannot drift.
import { canToggleHeading } from './editor-blocks.ts';

/** Notion's ten named colours. `default` means "no colour" and is never stored. */
export const COLOR_NAMES = [
  'default',
  'gray',
  'brown',
  'orange',
  'yellow',
  'green',
  'blue',
  'purple',
  'pink',
  'red',
] as const;

export type ColorName = (typeof COLOR_NAMES)[number];
/** A colour that can be stored in a document (everything except `default`). */
export type StoredColorName = Exclude<ColorName, 'default'>;

export const STORED_COLOR_NAMES: readonly StoredColorName[] = COLOR_NAMES.filter(
  (n): n is StoredColorName => n !== 'default',
);

const STORED_SET: ReadonlySet<string> = new Set(STORED_COLOR_NAMES);

export function colorLabel(name: ColorName): string {
  return name === 'default' ? 'Default' : name.charAt(0).toUpperCase() + name.slice(1);
}

/** True only for an exact, lowercase stored colour name. */
export function isStoredColorName(value: unknown): value is StoredColorName {
  return typeof value === 'string' && STORED_SET.has(value);
}

// Hex values written by the first edit1 build (before named colours). Read-only migration table:
// they are accepted from old documents and rewritten to the name; nothing else is ever accepted.
const LEGACY_TEXT_HEX: Readonly<Record<string, StoredColorName>> = {
  '#787774': 'gray',
  '#9f6b53': 'brown',
  '#d9730d': 'orange',
  '#cb912f': 'yellow',
  '#448361': 'green',
  '#337ea9': 'blue',
  '#9065b0': 'purple',
  '#c14c8a': 'pink',
  '#d44c47': 'red',
};

const LEGACY_HIGHLIGHT_HEX: Readonly<Record<string, StoredColorName>> = {
  '#e5e7eb': 'gray',
  '#efe6e0': 'brown',
  '#fdecc8': 'orange',
  '#fef3c7': 'yellow',
  '#d1fae5': 'green',
  '#dbeafe': 'blue',
  '#ede9fe': 'purple',
  '#fce7f3': 'pink',
  '#fee2e2': 'red',
};

function canonical(raw: unknown, legacy: Readonly<Record<string, StoredColorName>>): StoredColorName | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim().toLowerCase();
  if (isStoredColorName(v)) return v;
  return Object.hasOwn(legacy, v) ? legacy[v] : null;
}

/** Name for a text-colour mark value (a stored name, or an old palette hex), else null. */
export function canonicalTextColor(raw: unknown): StoredColorName | null {
  return canonical(raw, LEGACY_TEXT_HEX);
}

/** Name for a highlight mark value (a stored name, or an old palette hex), else null. */
export function canonicalHighlightColor(raw: unknown): StoredColorName | null {
  return canonical(raw, LEGACY_HIGHLIGHT_HEX);
}

export function textColorClass(raw: unknown): string | null {
  const name = canonicalTextColor(raw);
  return name ? `wc-text-${name}` : null;
}

export function highlightColorClass(raw: unknown): string | null {
  const name = canonicalHighlightColor(raw);
  return name ? `wc-bg-${name}` : null;
}

export interface BlockColorValue {
  text?: StoredColorName;
  background?: StoredColorName;
}

/** Block colour attr: a bare name means background (older docs); objects keep only named values. */
export function normalizeBlockColor(raw: unknown): BlockColorValue | null {
  if (typeof raw === 'string') {
    const id = raw.trim().toLowerCase();
    return isStoredColorName(id) ? { background: id } : null;
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const text = canonical(rec.text, {});
  const background = canonical(rec.background, {});
  if (!text && !background) return null;
  return { ...(text ? { text } : {}), ...(background ? { background } : {}) };
}

// ---------------------------------------------------------------------------------------------
// Links: http(s) and mailto only.

export const MAX_LINK_HREF_LENGTH = 2048;

/**
 * The href exactly as given when it is allowed, else null. It is never rewritten, so the editor, the
 * REST sanitiser and the collab validator all see the same string (a rewrite such as adding a
 * trailing slash would make the validator reject a document the editor just produced).
 */
export function sanitizeLinkHref(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (raw.length === 0 || raw.length > MAX_LINK_HREF_LENGTH) return null;
  if (/[\s\u0000-\u001f\u007f]/.test(raw)) return null;
  if (!/^(https?:\/\/|mailto:)/i.test(raw)) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol === 'mailto:') return parsed.pathname ? raw : null;
  // new URL() already throws for an http(s) URL without a host.
  return raw;
}

export function isSafeLinkHref(raw: unknown): boolean {
  return sanitizeLinkHref(raw) !== null;
}

export type LinkInputResult = { ok: true; href: string } | { ok: false; error: string };

/** Turn what a person typed in the link box into a safe href (adds https:// when no scheme). */
export function normalizeLinkInput(raw: string): LinkInputResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: 'Enter a URL.' };
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return { ok: false, error: 'URL contains invalid characters.' };
  if (trimmed.startsWith('//')) {
    return { ok: false, error: 'Enter a full URL starting with https:// or http://.' };
  }
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed);
  if (hasScheme && !/^(https?:|mailto:)/i.test(trimmed)) {
    return { ok: false, error: 'Only http, https, and mailto links are allowed.' };
  }
  const candidate = hasScheme ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return { ok: false, error: 'Enter a valid URL.' };
  }
  if (!hasScheme && parsed.hostname !== 'localhost' && !parsed.hostname.includes('.')) {
    return { ok: false, error: 'Enter a valid domain (e.g. example.com).' };
  }
  if (parsed.protocol === 'mailto:' && !parsed.pathname) {
    return { ok: false, error: 'Enter a valid email address.' };
  }
  if (parsed.href.length > MAX_LINK_HREF_LENGTH) {
    return { ok: false, error: 'URL is too long (max 2048 characters).' };
  }
  // parsed.href has no whitespace or control characters, so it passes the server check (tested).
  return { ok: true, href: parsed.href };
}

// ---------------------------------------------------------------------------------------------
// Turn into

export const TURN_INTO_IDS = [
  'paragraph',
  'h1',
  'h2',
  'h3',
  'h4',
  'toggleH1',
  'toggleH2',
  'toggleH3',
  'bulletList',
  'orderedList',
  'taskList',
  'toggle',
  'blockquote',
  'callout',
  'codeBlock',
] as const;

export type TurnIntoId = (typeof TURN_INTO_IDS)[number];

export interface TurnIntoItem {
  id: TurnIntoId;
  label: string;
  /** ProseMirror node name that is active when the block already is this type. */
  node: string;
  level?: number;
  /** A heading that collapses the blocks below it. */
  toggle?: true;
}

export const TURN_INTO_ITEMS: readonly TurnIntoItem[] = [
  { id: 'paragraph', label: 'Text', node: 'paragraph' },
  { id: 'h1', label: 'Heading 1', node: 'heading', level: 1 },
  { id: 'h2', label: 'Heading 2', node: 'heading', level: 2 },
  { id: 'h3', label: 'Heading 3', node: 'heading', level: 3 },
  { id: 'h4', label: 'Heading 4', node: 'heading', level: 4 },
  { id: 'toggleH1', label: 'Toggle heading 1', node: 'heading', level: 1, toggle: true },
  { id: 'toggleH2', label: 'Toggle heading 2', node: 'heading', level: 2, toggle: true },
  { id: 'toggleH3', label: 'Toggle heading 3', node: 'heading', level: 3, toggle: true },
  { id: 'bulletList', label: 'Bulleted list', node: 'bulletList' },
  { id: 'orderedList', label: 'Numbered list', node: 'orderedList' },
  { id: 'taskList', label: 'To-do list', node: 'taskList' },
  { id: 'toggle', label: 'Toggle list', node: 'toggle' },
  { id: 'blockquote', label: 'Quote', node: 'blockquote' },
  { id: 'callout', label: 'Callout', node: 'callout' },
  { id: 'codeBlock', label: 'Code', node: 'codeBlock' },
];

export function turnIntoItem(id: string): TurnIntoItem | null {
  return TURN_INTO_ITEMS.find((i) => i.id === id) ?? null;
}

// ---------------------------------------------------------------------------------------------
// Block handle menu

export type BlockMenuAction = 'turnInto' | 'toggleHeading' | 'color' | 'duplicate' | 'delete';

export interface BlockMenuItem {
  action: BlockMenuAction;
  label: string;
  danger?: boolean;
  /** Opens a submenu. */
  submenu?: boolean;
}

/** Blocks that carry a colour (text and background). */
export const COLORABLE_BLOCKS: readonly string[] = ['paragraph', 'heading', 'listItem', 'blockquote', 'callout'];
/** Blocks whose type can be changed with "Turn into". */
export const TURNABLE_BLOCKS: readonly string[] = [
  'paragraph',
  'heading',
  'bulletList',
  'orderedList',
  'taskList',
  'toggle',
  'blockquote',
  'callout',
  'codeBlock',
  'listItem',
  'taskItem',
];

export function blockMenuItems(
  nodeType: string,
  opts: { collapsibleHeading?: boolean; headingLevel?: number } = {},
): BlockMenuItem[] {
  const items: BlockMenuItem[] = [];
  if (TURNABLE_BLOCKS.includes(nodeType)) {
    items.push({ action: 'turnInto', label: 'Turn into', submenu: true });
  }
  // Only H1 to H3 can be toggle headings; an H4 that somehow is one may still be turned back.
  if (nodeType === 'heading' && (opts.collapsibleHeading || opts.headingLevel === undefined || canToggleHeading(opts.headingLevel))) {
    items.push({
      action: 'toggleHeading',
      label: opts.collapsibleHeading ? 'Make normal heading' : 'Make toggle heading',
    });
  }
  if (COLORABLE_BLOCKS.includes(nodeType)) {
    items.push({ action: 'color', label: 'Color', submenu: true });
  }
  items.push({ action: 'duplicate', label: 'Duplicate' });
  items.push({ action: 'delete', label: 'Delete', danger: true });
  return items;
}

/** The part of an editor the turn-into helpers use (Tiptap's Editor satisfies it). */
export interface TurnIntoEditor {
  isActive(name: string, attrs?: Record<string, unknown>): boolean;
}

export function isTurnIntoActive(editor: TurnIntoEditor, item: TurnIntoItem): boolean {
  return item.level ? editor.isActive(item.node, { level: item.level }) : editor.isActive(item.node);
}

/** Label of the block type the cursor is in, for the toolbar's turn-into button. */
export function currentBlockLabel(editor: TurnIntoEditor): string {
  const active = TURN_INTO_ITEMS.find((item) => isTurnIntoActive(editor, item));
  return active ? active.label : 'Text';
}
