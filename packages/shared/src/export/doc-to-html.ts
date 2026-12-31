import { chargeExportText, ExportBudgetError, MAX_TABLE_CELLS, withExportBudget } from './budget.ts';
import { collectToc, normalizeCodeLanguage, type TocEntry } from '../editor-blocks.ts';
import { isSafeExportUrl, type DocNode } from './doc-to-markdown.ts';
import { clampTodoIndent } from '../todo-indent.ts';

export interface DocToHtmlOptions {
  /** Page title used for `<title>` and top `<h1>`. */
  title?: string;
  /** Map of pageId -> page title for rendering `pageLink` nodes. */
  pageTitles?: Readonly<Record<string, string>> | ReadonlyMap<string, string>;
  /** Map of imageId -> file extension for `assets/<id>.<ext>`. */
  imageExts?: Readonly<Record<string, string>> | ReadonlyMap<string, string>;
  /** Map of imageId -> embedded `data:image/...;base64,...` URI for self-contained HTML exports. */
  imageDataUris?: Readonly<Record<string, string>> | ReadonlyMap<string, string>;
  /** Set by docToHtml itself: the page's headings, for the table of contents block. */
  toc?: readonly TocEntry[];
}

/** What the renderers carry: the page's table of contents (computed once) and whether a TOC block already showed it. */
interface HtmlRenderOptions extends DocToHtmlOptions {
  toc: readonly TocEntry[];
  tocState: { shown: boolean };
}

const MAX_DEPTH = 128;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_EXT_RE = /^[a-z0-9]{1,8}$/i;

/** The most columns or rows a cell is stored with (apps/api/src/blocks). */
const MAX_SPAN = 20;

/** The attribute for a cell over several columns or rows, nothing for a plain one. Only a number of our own gets into it. */
function spanAttr(name: 'colspan' | 'rowspan', value: unknown): string {
  const span = typeof value === 'number' && Number.isFinite(value) ? Math.min(MAX_SPAN, Math.round(value)) : 1;
  return span > 1 ? ` ${name}="${span}"` : '';
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function lookupMap(
  map: Readonly<Record<string, string>> | ReadonlyMap<string, string> | undefined,
  key: string,
): string | undefined {
  if (!map) return undefined;
  if (map instanceof Map) return map.get(key);
  return Object.hasOwn(map, key) ? (map as Record<string, string>)[key] : undefined;
}

const PRINT_CSS = `
:root { color-scheme: light; }
* { box-sizing: border-box; }
body {
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Noto Sans", sans-serif;
  color: #1f2328;
  background: #ffffff;
  max-width: 780px;
  margin: 0 auto;
  padding: 40px 28px 64px;
  line-height: 1.6;
  font-size: 15px;
}
h1, h2, h3, h4 {
  margin: 1.4em 0 0.5em;
  line-height: 1.25;
  font-weight: 650;
  page-break-after: avoid;
}
h1.doc-title { margin-top: 0; font-size: 2em; border-bottom: 1px solid #e5e7eb; padding-bottom: 0.35em; }
h1 { font-size: 1.75em; }
h2 { font-size: 1.4em; }
h3 { font-size: 1.15em; }
h4 { font-size: 1em; }
p { margin: 0.7em 0; }
a { color: #0969da; text-decoration: underline; }
code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 0.9em;
  background: #f3f4f6;
  padding: 0.12em 0.35em;
  border-radius: 4px;
}
pre {
  background: #f6f8fa;
  border: 1px solid #e5e7eb;
  border-radius: 6px;
  padding: 12px 14px;
  overflow-x: auto;
  page-break-inside: avoid;
}
pre code { background: none; padding: 0; font-size: 0.875em; }
blockquote {
  margin: 0.9em 0;
  padding: 0.2em 0 0.2em 1em;
  border-left: 3px solid #d1d5db;
  color: #4b5563;
}
.callout {
  display: flex;
  gap: 10px;
  align-items: flex-start;
  background: #f8fafc;
  border: 1px solid #e2e8f0;
  border-radius: 6px;
  padding: 10px 14px;
  margin: 0.9em 0;
  page-break-inside: avoid;
}
.callout-icon { flex-shrink: 0; }
details.toggle {
  border: 1px solid #e5e7eb;
  border-radius: 6px;
  padding: 8px 12px;
  margin: 0.8em 0;
}
details.toggle summary { cursor: pointer; font-weight: 600; }
.columns { display: flex; gap: 24px; margin: 0.9em 0; }
.columns .column { flex: 1 1 0; min-width: 0; }
nav.toc { margin: 0.9em 0; }
nav.toc ul { list-style: none; padding-left: 0; margin: 0; }
nav.toc li.toc-l2 { padding-left: 1.2em; }
nav.toc li.toc-l3 { padding-left: 2.4em; }
ul, ol { margin: 0.6em 0; padding-left: 1.6em; }
ul.task-list { list-style: none; padding-left: 0.4em; }
li.task-item { display: flex; gap: 8px; align-items: baseline; margin: 0.25em 0; }
hr { border: none; border-top: 1px solid #e5e7eb; margin: 1.5em 0; }
table { border-collapse: collapse; width: 100%; margin: 1em 0; page-break-inside: avoid; }
th, td { border: 1px solid #d1d5db; padding: 6px 10px; text-align: left; vertical-align: top; }
th { background: #f3f4f6; font-weight: 600; }
figure.export-image { margin: 1em 0; text-align: center; page-break-inside: avoid; }
figure.export-image img { max-width: 100%; height: auto; border-radius: 4px; }
figure.export-image figcaption { font-size: 0.85em; color: #6b7280; margin-top: 4px; }
.page-link {
  display: inline-block;
  padding: 2px 8px;
  background: #f3f4f6;
  border-radius: 4px;
  font-weight: 500;
}
@media print {
  body { max-width: none; padding: 0; margin: 0; }
  a { color: inherit; }
}
`.trim();

function renderTextNodeHtml(node: DocNode): string {
  return chargeExportText(renderTextNodeHtmlRaw(node));
}

function renderTextNodeHtmlRaw(node: DocNode): string {
  const raw = typeof node.text === 'string' ? node.text : '';
  let out = escapeHtml(raw);
  const marks = Array.isArray(node.marks) ? node.marks : [];

  for (const mark of marks) {
    if (!mark || typeof mark.type !== 'string') continue;
    switch (mark.type) {
      case 'code':
        out = `<code>${out}</code>`;
        break;
      case 'bold':
        out = `<strong>${out}</strong>`;
        break;
      case 'italic':
        out = `<em>${out}</em>`;
        break;
      case 'strike':
        out = `<del>${out}</del>`;
        break;
      case 'underline':
        out = `<u>${out}</u>`;
        break;
      case 'link': {
        const href = mark.attrs?.href;
        if (isSafeExportUrl(href)) {
          out = `<a href="${escapeHtml(href)}" rel="noopener noreferrer nofollow">${out}</a>`;
        }
        break;
      }
      case 'highlight':
      case 'textStyle':
      default:
        break;
    }
  }
  return out;
}

function renderInlineHtml(nodes: DocNode[] | undefined, depth: number): string {
  if (!Array.isArray(nodes) || depth > MAX_DEPTH) return '';
  let out = '';
  for (const child of nodes) {
    if (!child || typeof child !== 'object') continue;
    if (child.type === 'text') {
      out += renderTextNodeHtml(child);
    } else if (child.type === 'hardBreak') {
      out += '<br>';
    } else if (Array.isArray(child.content)) {
      out += renderInlineHtml(child.content, depth + 1);
    }
  }
  return out;
}

function extractPlainTextHtml(node: DocNode, depth: number): string {
  if (!node || typeof node !== 'object' || depth > MAX_DEPTH) return '';
  if (node.type === 'text' && typeof node.text === 'string') {
    return chargeExportText(escapeHtml(node.text));
  }
  if (node.type === 'hardBreak') return '<br>';
  if (!Array.isArray(node.content)) return '';
  return node.content.map((c) => extractPlainTextHtml(c, depth + 1)).join('');
}

function extractRawCodeHtml(nodes: DocNode[] | undefined, depth: number): string {
  if (!Array.isArray(nodes) || depth > MAX_DEPTH) return '';
  let out = '';
  for (const child of nodes) {
    if (!child || typeof child !== 'object') continue;
    if (child.type === 'text' && typeof child.text === 'string') {
      out += chargeExportText(escapeHtml(child.text));
    } else if (child.type === 'hardBreak') {
      out += '\n';
    } else if (Array.isArray(child.content)) {
      out += extractRawCodeHtml(child.content, depth + 1);
    }
  }
  return out;
}

function renderBlockHtml(node: DocNode, opts: HtmlRenderOptions, depth: number): string {
  if (!node || typeof node !== 'object' || depth > MAX_DEPTH) return '';
  const type = node.type;
  if (typeof type !== 'string') return '';

  switch (type) {
    case 'paragraph':
      return `<p>${renderInlineHtml(node.content, depth + 1)}</p>`;

    case 'heading': {
      const rawLevel = node.attrs?.level;
      const level =
        typeof rawLevel === 'number' && Number.isFinite(rawLevel)
          ? Math.min(4, Math.max(1, Math.trunc(rawLevel)))
          : 1;
      return `<h${level}>${renderInlineHtml(node.content, depth + 1)}</h${level}>`;
    }

    case 'bulletList': {
      const items = (Array.isArray(node.content) ? node.content : []).filter(
        (c) => c?.type === 'listItem',
      );
      const inner = items
        .map((it) => `<li>${renderBlocksHtml(it.content, opts, depth + 1)}</li>`)
        .join('');
      return `<ul>${inner}</ul>`;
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
      const inner = items
        .map((it) => `<li>${renderBlocksHtml(it.content, opts, depth + 1)}</li>`)
        .join('');
      const startAttr = start !== 1 ? ` start="${start}"` : '';
      return `<ol${startAttr}>${inner}</ol>`;
    }

    case 'taskList': {
      const items = (Array.isArray(node.content) ? node.content : []).filter(
        (c) => c?.type === 'taskItem',
      );
      const inner = items
        .map((it) => {
          const checked = it.attrs?.checked === true;
          const attr = checked ? ' checked' : '';
          const indent = clampTodoIndent(it.attrs?.indent);
          const style = indent > 0 ? ` style="margin-left:${indent * 24}px"` : '';
          return `<li class="task-item"${style}><input type="checkbox" disabled${attr}><span>${renderInlineHtml(it.content, depth + 1)}</span></li>`;
        })
        .join('');
      return `<ul class="task-list">${inner}</ul>`;
    }

    case 'blockquote':
      return `<blockquote>${renderBlocksHtml(node.content, opts, depth + 1)}</blockquote>`;

    case 'callout': {
      const icon =
        typeof node.attrs?.icon === 'string' && node.attrs.icon.trim()
          ? escapeHtml(node.attrs.icon.trim())
          : '💡';
      return `<div class="callout"><span class="callout-icon" aria-hidden="true">${icon}</span><div>${renderInlineHtml(node.content, depth + 1)}</div></div>`;
    }

    case 'toggle': {
      const children = Array.isArray(node.content) ? node.content : [];
      const summaryNode = children.find((c) => c?.type === 'toggleSummary');
      const contentNode = children.find((c) => c?.type === 'toggleContent');
      const summaryHtml = summaryNode ? renderInlineHtml(summaryNode.content, depth + 1) : '';
      const bodyHtml = contentNode ? renderBlocksHtml(contentNode.content, opts, depth + 1) : '';
      const openAttr = node.attrs?.open === false ? '' : ' open';
      return `<details class="toggle"${openAttr}><summary>${summaryHtml}</summary>${bodyHtml}</details>`;
    }

    case 'codeBlock': {
      const language = normalizeCodeLanguage(node.attrs?.language);
      const lang = language ? ` class="language-${language}"` : '';
      return `<pre><code${lang}>${extractRawCodeHtml(node.content, depth + 1)}</code></pre>`;
    }

    case 'columnList': {
      const columns = (Array.isArray(node.content) ? node.content : []).filter((c) => c?.type === 'column');
      const inner = columns
        .map((c) => `<div class="column">${renderBlocksHtml(c.content, opts, depth + 1)}</div>`)
        .join('');
      return `<div class="columns">${inner}</div>`;
    }

    case 'tableOfContents': {
      // The contents are listed once, at the first table of contents block; later ones render nothing, so
      // N such blocks cannot multiply the output by N.
      const toc = opts.toc;
      if (opts.tocState.shown || toc.length === 0) return '';
      opts.tocState.shown = true;
      const items = toc.map((t) => `<li class="toc-l${t.level}">${escapeHtml(t.text)}</li>`).join('');
      return `<nav class="toc" aria-label="Table of contents"><ul>${items}</ul></nav>`;
    }

    case 'horizontalRule':
      return '<hr>';

    case 'table': {
      const rows = (Array.isArray(node.content) ? node.content : []).filter(
        (r) => r && r.type === 'tableRow',
      );
      let cellCount = 0;
      for (const row of rows) cellCount += Array.isArray(row.content) ? row.content.length : 0;
      if (cellCount > MAX_TABLE_CELLS) throw new ExportBudgetError();
      const rowsHtml = rows
        .map((row) => {
          const cells = (Array.isArray(row.content) ? row.content : []).filter(
            (c) => c && (c.type === 'tableCell' || c.type === 'tableHeader'),
          );
          const cellsHtml = cells
            .map((cell) => {
              const tag = cell.type === 'tableHeader' ? 'th' : 'td';
              const spans = spanAttr('colspan', cell.attrs?.colspan) + spanAttr('rowspan', cell.attrs?.rowspan);
              return `<${tag}${spans}>${renderBlocksHtml(cell.content, opts, depth + 1)}</${tag}>`;
            })
            .join('');
          return `<tr>${cellsHtml}</tr>`;
        })
        .join('');
      return `<table><tbody>${rowsHtml}</tbody></table>`;
    }

    case 'image': {
      // Every emitted figure is charged: one stored image can be referenced by any number of nodes, and its data URI
      // (or a long alt text) would otherwise be copied once per node with nothing counting it.
      const imageId = typeof node.attrs?.imageId === 'string' ? node.attrs.imageId : '';
      if (!UUID_RE.test(imageId)) return '';
      const alt = typeof node.attrs?.alt === 'string' ? escapeHtml(node.attrs.alt) : '';
      if (opts.imageDataUris) {
        const dataUri = lookupMap(opts.imageDataUris, imageId);
        if (dataUri && /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(dataUri)) {
          const caption = alt ? `<figcaption>${alt}</figcaption>` : '';
          return chargeExportText(`<figure class="export-image"><img src="${dataUri}" alt="${alt}">${caption}</figure>`);
        }
        const omittedLabel = alt ? `${alt} (image omitted)` : 'Image omitted';
        return chargeExportText(`<figure class="export-image"><figcaption>${omittedLabel}</figcaption></figure>`);
      }
      const rawExt = lookupMap(opts.imageExts, imageId);
      const ext = rawExt && SAFE_EXT_RE.test(rawExt) ? rawExt.toLowerCase() : 'png';
      const caption = alt ? `<figcaption>${alt}</figcaption>` : '';
      return chargeExportText(`<figure class="export-image"><img src="assets/${imageId}.${ext}" alt="${alt}">${caption}</figure>`);
    }

    case 'pageLink': {
      // Charged: a page title (up to 500 characters) is copied once per link node.
      const pageId = typeof node.attrs?.pageId === 'string' ? node.attrs.pageId : '';
      if (!UUID_RE.test(pageId)) return '';
      const mapped = lookupMap(opts.pageTitles, pageId);
      const label = escapeHtml((mapped ?? pageId).trim() || 'Untitled');
      return chargeExportText(`<p><span class="page-link">${label}</span></p>`);
    }

    case 'text':
      return renderTextNodeHtml(node);

    default: {
      const fallback = extractPlainTextHtml(node, depth + 1);
      return fallback ? `<p>${fallback}</p>` : '';
    }
  }
}

function renderBlocksHtml(
  nodes: DocNode[] | undefined,
  opts: HtmlRenderOptions,
  depth: number,
): string {
  if (!Array.isArray(nodes) || depth > MAX_DEPTH) return '';
  return nodes.map((c) => renderBlockHtml(c, opts, depth)).join('');
}

/**
 * Convert a stored Tiptap `doc` JSON object to a self-contained HTML5 document
 * with inline print-friendly CSS. All text is HTML-escaped and links are
 * restricted to http/https/mailto.
 */
export function docToHtml(doc: unknown, opts: DocToHtmlOptions = {}): string {
  return withExportBudget(() => docToHtmlBudgeted(doc, opts));
}

function docToHtmlBudgeted(doc: unknown, opts: DocToHtmlOptions): string {
  const safeTitle = escapeHtml((opts.title ?? 'Untitled').trim() || 'Untitled');
  const titleHeading =
    typeof opts.title === 'string' && opts.title.trim().length > 0
      ? `<h1 class="doc-title">${safeTitle}</h1>`
      : '';
  let body = '';
  if (doc && typeof doc === 'object' && !Array.isArray(doc)) {
    body = renderBlocksHtml((doc as DocNode).content, { ...opts, toc: collectToc(doc as DocNode), tocState: { shown: false } }, 0);
  }
  return [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${safeTitle}</title>`,
    `<style>${PRINT_CSS}</style>`,
    '</head>',
    '<body>',
    `${titleHeading}${body}`,
    '</body>',
    '</html>',
  ].join('\n');
}
