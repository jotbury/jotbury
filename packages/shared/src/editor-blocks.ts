// Pure logic for the Notion-style blocks: code-block languages, columns, table of contents, toggle headings.
// Everything the server sanitiser, the collab validator, the exports and the web editor must agree on lives here.

// ---------------------------------------------------------------------------------------------
// Code block languages: a fixed list. Every id is a highlight.js "common" language, so the editor's
// lowlight build can colour all of them.

export interface CodeLanguage {
  readonly id: string;
  readonly label: string;
}

/** The empty id is plain text (stored as `language: null`). */
export const CODE_LANGUAGES: readonly CodeLanguage[] = [
  { id: '', label: 'Plain text' },
  { id: 'javascript', label: 'JavaScript' },
  { id: 'typescript', label: 'TypeScript' },
  { id: 'python', label: 'Python' },
  { id: 'bash', label: 'Bash' },
  { id: 'json', label: 'JSON' },
  { id: 'xml', label: 'HTML / XML' },
  { id: 'css', label: 'CSS' },
  { id: 'sql', label: 'SQL' },
  { id: 'go', label: 'Go' },
  { id: 'rust', label: 'Rust' },
  { id: 'java', label: 'Java' },
  { id: 'kotlin', label: 'Kotlin' },
  { id: 'swift', label: 'Swift' },
  { id: 'c', label: 'C' },
  { id: 'cpp', label: 'C++' },
  { id: 'csharp', label: 'C#' },
  { id: 'php', label: 'PHP' },
  { id: 'ruby', label: 'Ruby' },
  { id: 'yaml', label: 'YAML' },
  { id: 'markdown', label: 'Markdown' },
  { id: 'diff', label: 'Diff' },
];

const CODE_LANGUAGE_IDS: ReadonlySet<string> = new Set(CODE_LANGUAGES.filter((l) => l.id !== '').map((l) => l.id));

// Common spellings (Markdown fences, imports, pasted code) mapped to the stored id.
const CODE_LANGUAGE_ALIASES: Readonly<Record<string, string>> = {
  js: 'javascript',
  jsx: 'javascript',
  ts: 'typescript',
  tsx: 'typescript',
  py: 'python',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  html: 'xml',
  svg: 'xml',
  yml: 'yaml',
  md: 'markdown',
  'c++': 'cpp',
  'c#': 'csharp',
  cs: 'csharp',
  rb: 'ruby',
  golang: 'go',
  rs: 'rust',
  kt: 'kotlin',
};

export function isCodeLanguage(id: unknown): id is string {
  return typeof id === 'string' && CODE_LANGUAGE_IDS.has(id);
}

/** The stored language id for `raw`, or null (plain text) when it is not in the fixed list or a known alias. */
export function normalizeCodeLanguage(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const key = raw.trim().toLowerCase();
  if (CODE_LANGUAGE_IDS.has(key)) return key;
  return Object.hasOwn(CODE_LANGUAGE_ALIASES, key) ? CODE_LANGUAGE_ALIASES[key] : null;
}

// ---------------------------------------------------------------------------------------------
// Columns: new layouts have 2 or 3 columns (slash menu, drop plan). Stored layouts keep up to 5: pages written before
// 2026-11-27 have 4 and 5 column layouts, and folding them in a live document would lose offline edits (review finding 6).

export const MIN_COLUMNS = 2;
export const MAX_COLUMNS = 3;
/** Most columns a stored layout keeps (sanitiser, collab validator, editor schema). Creation stays at MAX_COLUMNS. */
export const MAX_STORED_COLUMNS = 5;
export const COLUMN_COUNTS = [2, 3] as const;
export type ColumnCount = (typeof COLUMN_COUNTS)[number];

export function isColumnCount(n: unknown): n is ColumnCount {
  return n === 2 || n === 3;
}

/**
 * Folds columns beyond MAX_STORED_COLUMNS into the last kept column, so an over-wide layout (never written by the
 * editor, only by a hand-made API request) loses no block. `columns` is a list of block lists; the result has at most
 * MAX_STORED_COLUMNS entries.
 */
export function foldExtraColumns<T>(columns: readonly (readonly T[])[]): T[][] {
  const kept = columns.slice(0, MAX_STORED_COLUMNS).map((c) => [...c]);
  for (const extra of columns.slice(MAX_STORED_COLUMNS)) kept[MAX_STORED_COLUMNS - 1].push(...extra);
  return kept;
}

export type ColumnDropPlan = 'wrap' | 'insert-before' | 'insert-after' | 'reject';

/**
 * What dropping a block on the left or right edge of a top-level block does.
 * `existingColumns` is the number of columns when the target is itself a column layout, else null.
 */
export function columnDropPlan(existingColumns: number | null, side: 'left' | 'right'): ColumnDropPlan {
  if (existingColumns === null) return 'wrap';
  if (existingColumns >= MAX_COLUMNS) return 'reject';
  return side === 'left' ? 'insert-before' : 'insert-after';
}

// ---------------------------------------------------------------------------------------------
// Table of contents

export interface TocNode {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  content?: readonly TocNode[];
}

export interface TocEntry {
  level: 1 | 2 | 3;
  text: string;
  /** Position of the heading among ALL headings of the document (any level, in document order). */
  ordinal: number;
}

/** A table of contents lists at most this many headings (a page with more is cut off after the first ones). */
export const MAX_TOC_ENTRIES = 500;
/** Each table of contents entry's text is cut to this many characters. */
export const MAX_TOC_TEXT = 200;

function plainText(node: TocNode, depth: number): string {
  if (depth > 64) return '';
  if (node.type === 'text') return typeof node.text === 'string' ? node.text : '';
  if (node.type === 'hardBreak') return ' ';
  if (!Array.isArray(node.content)) return '';
  return node.content.map((c) => plainText(c, depth + 1)).join('');
}

/** The H1 to H3 headings of a document (in order) that have text. Headings inside columns, toggles and callouts count. */
export function collectToc(doc: TocNode | null | undefined): TocEntry[] {
  const out: TocEntry[] = [];
  let ordinal = 0;
  const walk = (node: TocNode, depth: number): void => {
    if (depth > 64) return;
    if (node.type === 'heading') {
      const level = node.attrs?.level;
      const text = plainText(node, 0).replace(/\s+/g, ' ').trim().slice(0, MAX_TOC_TEXT);
      if ((level === 1 || level === 2 || level === 3) && text && out.length < MAX_TOC_ENTRIES) {
        out.push({ level, text, ordinal });
      }
      ordinal += 1;
      return;
    }
    if (Array.isArray(node.content)) for (const c of node.content) walk(c, depth + 1);
  };
  if (doc && typeof doc === 'object') walk(doc, 0);
  return out;
}

// ---------------------------------------------------------------------------------------------
// Toggle headings

/** Only H1 to H3 can be toggle headings. */
export function canToggleHeading(level: unknown): boolean {
  return level === 1 || level === 2 || level === 3;
}

export interface SiblingBlock {
  /** Heading level, or null for any other block. */
  level: number | null;
  collapsible: boolean;
  open: boolean;
}

/**
 * Which siblings are hidden because a closed toggle heading above them swallows them. A closed toggle
 * heading hides everything after it up to (not including) the next heading of the same or a higher level.
 */
export function toggleHiddenFlags(blocks: readonly SiblingBlock[]): boolean[] {
  const hidden: boolean[] = [];
  let closedLevel: number | null = null;
  for (const b of blocks) {
    if (closedLevel !== null && b.level !== null && b.level <= closedLevel) closedLevel = null;
    if (closedLevel !== null) {
      hidden.push(true);
      continue;
    }
    hidden.push(false);
    if (b.level !== null && b.collapsible && !b.open) closedLevel = b.level;
  }
  return hidden;
}
