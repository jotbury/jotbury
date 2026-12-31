import { chargeExportBudget, chargeExportText, ExportBudgetError, MAX_TABLE_CELLS, withExportBudget } from './budget.ts';
import { collectToc, normalizeCodeLanguage, type TocEntry } from '../editor-blocks.ts';
import { clampTodoIndent } from '../todo-indent.ts';

export interface DocNode {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: Array<{ type?: string; attrs?: Record<string, unknown> }>;
  content?: DocNode[];
}

export interface DocToMarkdownOptions {
  /** Optional page title prepended as `# Title` when provided. */
  title?: string;
  /** Map of pageId -> page title for rendering `pageLink` nodes. */
  pageTitles?: Readonly<Record<string, string>> | ReadonlyMap<string, string>;
  /** Map of pageId -> archive-relative path (e.g. `Engineering/Runbook.md`) for workspace ZIP exports. */
  pagePaths?: Readonly<Record<string, string>> | ReadonlyMap<string, string>;
  /** Current page's archive-relative path (e.g. `Engineering/Runbook.md`) for computing relative links. */
  currentPath?: string;
  /** Map of imageId -> file extension (e.g. 'png', 'jpg') for `![alt](assets/<id>.<ext>)`. */
  imageExts?: Readonly<Record<string, string>> | ReadonlyMap<string, string>;
  /** Set/map of imageIds whose files are missing or invalid on disk. */
  missingImageIds?: ReadonlySet<string> | Readonly<Record<string, boolean>>;
  /** Prefix for image asset paths (default `'assets/'`). */
  assetPrefix?: string;
  /** Set by docToMarkdown itself: the page's headings, for the table of contents block. */
  toc?: readonly TocEntry[];
}

/** What the renderers carry: the page's table of contents (computed once) and whether a TOC block already showed it. */
interface MarkdownRenderOptions extends DocToMarkdownOptions {
  toc: readonly TocEntry[];
  tocState: { shown: boolean };
}

const MAX_DEPTH = 128;
const ALLOWED_LINK_SCHEMES = new Set(['http:', 'https:', 'mailto:']);
const SAFE_EXT_RE = /^[a-z0-9]{1,8}$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isSafeExportUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed !== raw || /[\u0000-\u001f\u007f]/.test(raw)) return false;
  try {
    const parsed = new URL(trimmed);
    if (!ALLOWED_LINK_SCHEMES.has(parsed.protocol)) return false;
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && !parsed.hostname) {
      return false;
    }
    if (parsed.protocol === 'mailto:' && !parsed.pathname) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function escapeMarkdownText(text: string): string {
  return text.replace(/([\\`*{}\[\]()#+\-!|<>~])/g, '\\$1');
}

function lookupMap(
  map: Readonly<Record<string, string>> | ReadonlyMap<string, string> | undefined,
  key: string,
): string | undefined {
  if (!map) return undefined;
  if (map instanceof Map) return map.get(key);
  return Object.hasOwn(map, key) ? (map as Record<string, string>)[key] : undefined;
}

function hasMissingImage(
  setOrMap: ReadonlySet<string> | Readonly<Record<string, boolean>> | undefined,
  key: string,
): boolean {
  if (!setOrMap) return false;
  if (setOrMap instanceof Set) return setOrMap.has(key);
  return Object.hasOwn(setOrMap, key) && Boolean((setOrMap as Record<string, boolean>)[key]);
}

function relativePosixPath(fromFile: string, toFile: string): string {
  const fromDir = fromFile.includes('/')
    ? fromFile.slice(0, fromFile.lastIndexOf('/')).split('/').filter(Boolean)
    : [];
  const toParts = toFile.split('/').filter(Boolean);
  if (toParts.length === 0) return toFile;

  let common = 0;
  while (
    common < fromDir.length &&
    common < toParts.length - 1 &&
    fromDir[common] === toParts[common]
  ) {
    common++;
  }
  const ups = Array(fromDir.length - common).fill('..');
  const rest = toParts.slice(common);
  return [...ups, ...rest].join('/');
}

function wrapInlineCode(text: string): string {
  // Find longest run of backticks in text so the delimiter never collides.
  let maxRun = 0;
  for (const m of text.matchAll(/`+/g)) {
    if (m[0].length > maxRun) maxRun = m[0].length;
  }
  const fence = '`'.repeat(maxRun + 1);
  const needsPad = text.startsWith('`') || text.endsWith('`');
  return needsPad ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
}

function renderTextNode(node: DocNode): string {
  return chargeExportText(renderTextNodeRaw(node));
}

function renderTextNodeRaw(node: DocNode): string {
  const raw = typeof node.text === 'string' ? node.text : '';
  const marks = Array.isArray(node.marks) ? node.marks : [];

  const hasCode = marks.some((m) => m?.type === 'code');
  let out = hasCode ? wrapInlineCode(raw) : escapeMarkdownText(raw);

  // Apply non-code marks in deterministic order.
  // Drop highlight and textStyle (colour) marks while keeping the text.
  for (const mark of marks) {
    if (!mark || typeof mark.type !== 'string') continue;
    switch (mark.type) {
      case 'code':
      case 'highlight':
      case 'textStyle':
        break;
      case 'bold':
        out = `**${out}**`;
        break;
      case 'italic':
        out = `*${out}*`;
        break;
      case 'strike':
        out = `~~${out}~~`;
        break;
      case 'underline':
        out = `<u>${out}</u>`;
        break;
      case 'link': {
        const href = mark.attrs?.href;
        if (isSafeExportUrl(href)) {
          const safeHref = href.replace(/\)/g, '%29').replace(/\s/g, '%20');
          out = `[${out}](${safeHref})`;
        }
        break;
      }
      default:
        break;
    }
  }
  return out;
}

function renderInline(nodes: DocNode[] | undefined, depth: number): string {
  if (!Array.isArray(nodes) || depth > MAX_DEPTH) return '';
  let out = '';
  for (const child of nodes) {
    if (!child || typeof child !== 'object') continue;
    if (child.type === 'text') {
      out += renderTextNode(child);
    } else if (child.type === 'hardBreak') {
      out += '  \n';
    } else if (Array.isArray(child.content)) {
      out += renderInline(child.content, depth + 1);
    }
  }
  return out;
}

function extractPlainText(node: DocNode, depth: number): string {
  if (!node || typeof node !== 'object' || depth > MAX_DEPTH) return '';
  if (node.type === 'text' && typeof node.text === 'string') {
    return chargeExportText(escapeMarkdownText(node.text));
  }
  if (node.type === 'hardBreak') return ' ';
  if (!Array.isArray(node.content)) return '';
  return node.content.map((c) => extractPlainText(c, depth + 1)).join('');
}

function extractRawCodeText(nodes: DocNode[] | undefined, depth: number): string {
  if (!Array.isArray(nodes) || depth > MAX_DEPTH) return '';
  let out = '';
  for (const child of nodes) {
    if (!child || typeof child !== 'object') continue;
    if (child.type === 'text' && typeof child.text === 'string') {
      out += chargeExportText(child.text);
    } else if (child.type === 'hardBreak') {
      out += '\n';
    } else if (Array.isArray(child.content)) {
      out += extractRawCodeText(child.content, depth + 1);
    }
  }
  return out;
}

function indentContinuation(text: string, indent: string): string {
  const lines = text.split('\n');
  return lines
    .map((line, i) => (i === 0 ? line : line.length > 0 ? `${indent}${line}` : ''))
    .join('\n');
}

function renderListItem(
  item: DocNode,
  marker: string,
  indentWidth: number,
  opts: MarkdownRenderOptions,
  depth: number,
): string {
  const children = Array.isArray(item.content) ? item.content : [];
  if (children.length === 0) return `${marker}`;
  const pad = ' '.repeat(indentWidth);
  const parts: string[] = [];
  for (let i = 0; i < children.length; i++) {
    const rendered = renderBlock(children[i], opts, depth + 1);
    if (!rendered) continue;
    if (i === 0) {
      parts.push(`${marker}${indentContinuation(rendered, pad)}`);
    } else {
      const indented = rendered
        .split('\n')
        .map((l) => (l.length > 0 ? `${pad}${l}` : ''))
        .join('\n');
      const isNestedList =
        children[i].type === 'bulletList' ||
        children[i].type === 'orderedList' ||
        children[i].type === 'taskList';
      parts.push(isNestedList ? `\n${indented}` : `\n\n${indented}`);
    }
  }
  return parts.join('');
}

function renderTable(node: DocNode, opts: MarkdownRenderOptions, depth: number): string {
  const rows = (Array.isArray(node.content) ? node.content : []).filter(
    (r) => r && r.type === 'tableRow',
  );
  if (rows.length === 0) return '';

  const grid: string[][] = [];
  let maxCols = 0;
  for (const row of rows) {
    const cells = (Array.isArray(row.content) ? row.content : []).filter(
      (c) => c && (c.type === 'tableCell' || c.type === 'tableHeader'),
    );
    const renderedCells = cells.map((cell) => {
      const inner = renderBlocks(cell.content, opts, depth + 1)
        .replace(/\n+/g, '<br>')
        .trim();
      return inner;
    });
    if (renderedCells.length > maxCols) maxCols = renderedCells.length;
    grid.push(renderedCells);
  }
  if (maxCols === 0) return '';
  // Rows are padded to the widest row: refuse the table before that multiplies a ragged one, and count the padding.
  if (grid.length * maxCols > MAX_TABLE_CELLS) throw new ExportBudgetError();
  chargeExportBudget(grid.length * maxCols * 3);

  const padRow = (r: string[]) => {
    const padded = [...r];
    while (padded.length < maxCols) padded.push('');
    return `| ${padded.join(' | ')} |`;
  };

  const lines: string[] = [];
  lines.push(padRow(grid[0]));
  lines.push(`| ${Array(maxCols).fill('---').join(' | ')} |`);
  for (let i = 1; i < grid.length; i++) {
    lines.push(padRow(grid[i]));
  }
  return lines.join('\n');
}

function renderBlock(node: DocNode, opts: MarkdownRenderOptions, depth: number): string {
  if (!node || typeof node !== 'object' || depth > MAX_DEPTH) return '';
  const type = node.type;
  if (typeof type !== 'string') return '';

  switch (type) {
    case 'paragraph':
      return renderInline(node.content, depth + 1);

    case 'heading': {
      const rawLevel = node.attrs?.level;
      const level =
        typeof rawLevel === 'number' && Number.isFinite(rawLevel)
          ? Math.min(4, Math.max(1, Math.trunc(rawLevel)))
          : 1;
      const text = renderInline(node.content, depth + 1);
      return `${'#'.repeat(level)} ${text}`;
    }

    case 'bulletList': {
      const items = (Array.isArray(node.content) ? node.content : []).filter(
        (c) => c?.type === 'listItem',
      );
      return items
        .map((item) => renderListItem(item, '- ', 2, opts, depth + 1))
        .filter(Boolean)
        .join('\n');
    }

    case 'orderedList': {
      const rawStart = node.attrs?.start;
      const start =
        typeof rawStart === 'number' && Number.isFinite(rawStart) && rawStart >= 1
          ? Math.trunc(rawStart)
          : 1;
      const items = (Array.isArray(node.content) ? node.content : []).filter(
        (c) => c?.type === 'listItem',
      );
      return items
        .map((item, idx) => {
          const marker = `${start + idx}. `;
          return renderListItem(item, marker, marker.length, opts, depth + 1);
        })
        .filter(Boolean)
        .join('\n');
    }

    case 'taskList': {
      const items = (Array.isArray(node.content) ? node.content : []).filter(
        (c) => c?.type === 'taskItem',
      );
      return items
        .map((item) => {
          const checked = item.attrs?.checked === true;
          const indent = clampTodoIndent(item.attrs?.indent);
          const prefix = '  '.repeat(indent);
          const text = renderInline(item.content, depth + 1);
          return `${prefix}- [${checked ? 'x' : ' '}] ${text}`;
        })
        .join('\n');
    }

    case 'blockquote': {
      const inner = renderBlocks(node.content, opts, depth + 1);
      if (!inner) return '>';
      return inner
        .split('\n')
        .map((line) => (line.length > 0 ? `> ${line}` : '>'))
        .join('\n');
    }

    case 'callout': {
      const icon =
        typeof node.attrs?.icon === 'string' && node.attrs.icon.trim()
          ? node.attrs.icon.trim()
          : '💡';
      const text = renderInline(node.content, depth + 1);
      return text ? `> **${icon}** ${text}` : `> **${icon}**`;
    }

    case 'toggle': {
      const children = Array.isArray(node.content) ? node.content : [];
      const summaryNode = children.find((c) => c?.type === 'toggleSummary');
      const contentNode = children.find((c) => c?.type === 'toggleContent');
      const summaryText = summaryNode ? renderInline(summaryNode.content, depth + 1) : '';
      const bodyText = contentNode ? renderBlocks(contentNode.content, opts, depth + 1) : '';
      return `<details>\n<summary>${summaryText}</summary>\n\n${bodyText}\n\n</details>`;
    }

    case 'codeBlock': {
      const lang = normalizeCodeLanguage(node.attrs?.language) ?? '';
      const code = extractRawCodeText(node.content, depth + 1);
      let maxTicks = 2;
      for (const m of code.matchAll(/`+/g)) {
        if (m[0].length > maxTicks) maxTicks = m[0].length;
      }
      const fence = '`'.repeat(maxTicks + 1);
      return `${fence}${lang}\n${code}\n${fence}`;
    }

    case 'columnList': {
      // Markdown has no columns: each column's blocks follow one another, left to right.
      const columns = (Array.isArray(node.content) ? node.content : []).filter((c) => c?.type === 'column');
      return columns
        .map((c) => renderBlocks(c.content, opts, depth + 1))
        .filter(Boolean)
        .join('\n\n');
    }

    case 'tableOfContents': {
      // Listed once, at the first table of contents block; later ones render nothing (output stays bounded).
      if (opts.tocState.shown) return '';
      opts.tocState.shown = true;
      return opts.toc
        .map((t) => `${'  '.repeat(t.level - 1)}- ${escapeMarkdownText(t.text)}`)
        .join('\n');
    }

    case 'horizontalRule':
      return '---';

    case 'table':
      return renderTable(node, opts, depth + 1);

    case 'image': {
      const imageId = typeof node.attrs?.imageId === 'string' ? node.attrs.imageId : '';
      if (!UUID_RE.test(imageId)) return '';
      if (hasMissingImage(opts.missingImageIds, imageId)) {
        return chargeExportText(`![missing image](missing:${imageId})`);
      }
      const rawExt = lookupMap(opts.imageExts, imageId);
      const ext = rawExt && SAFE_EXT_RE.test(rawExt) ? rawExt.toLowerCase() : 'png';
      const rawAlt = typeof node.attrs?.alt === 'string' ? node.attrs.alt : '';
      const safeAlt = escapeMarkdownText(rawAlt.replace(/[\r\n]+/g, ' '));
      const prefix = opts.assetPrefix ?? 'assets/';
      return chargeExportText(`![${safeAlt}](${prefix}${imageId}.${ext})`);
    }

    case 'pageLink': {
      // Charged: a page title (or a deep relative path) is copied once per link node.
      const pageId = typeof node.attrs?.pageId === 'string' ? node.attrs.pageId : '';
      if (!UUID_RE.test(pageId)) return '';
      const mappedTitle = lookupMap(opts.pageTitles, pageId);
      const targetPath = lookupMap(opts.pagePaths, pageId);
      if (targetPath !== undefined && opts.currentPath !== undefined) {
        const display = escapeMarkdownText((mappedTitle ?? 'Untitled').trim() || 'Untitled');
        const rel = relativePosixPath(opts.currentPath, targetPath);
        const safeRel = encodeURI(rel).replace(/\)/g, '%29');
        return chargeExportText(`[${display}](${safeRel})`);
      }
      if (mappedTitle !== undefined) {
        return chargeExportText(escapeMarkdownText(mappedTitle.trim() || 'Untitled'));
      }
      return chargeExportText(pageId);
    }

    case 'text':
      return renderTextNode(node);

    default:
      // Unknown node types render their text content only (never throw).
      return extractPlainText(node, depth + 1);
  }
}

function renderBlocks(
  nodes: DocNode[] | undefined,
  opts: MarkdownRenderOptions,
  depth: number,
): string {
  if (!Array.isArray(nodes) || depth > MAX_DEPTH) return '';
  const parts: string[] = [];
  for (const child of nodes) {
    const rendered = renderBlock(child, opts, depth);
    if (rendered !== '') {
      parts.push(rendered);
    }
  }
  return parts.join('\n\n');
}

/**
 * Convert a stored Tiptap `doc` JSON object to Markdown.
 * Pure, deterministic, never throws on unknown or hostile inputs.
 */
export function docToMarkdown(doc: unknown, opts: DocToMarkdownOptions = {}): string {
  return withExportBudget(() => docToMarkdownBudgeted(doc, opts));
}

function docToMarkdownBudgeted(doc: unknown, opts: DocToMarkdownOptions): string {
  const parts: string[] = [];
  if (typeof opts.title === 'string' && opts.title.trim().length > 0) {
    parts.push(`# ${escapeMarkdownText(opts.title.trim())}`);
  }
  if (doc && typeof doc === 'object' && !Array.isArray(doc)) {
    const root = doc as DocNode;
    const body = renderBlocks(root.content, { ...opts, toc: collectToc(root), tocState: { shown: false } }, 0);
    if (body) parts.push(body);
  }
  return parts.length > 0 ? `${parts.join('\n\n')}\n` : '';
}
