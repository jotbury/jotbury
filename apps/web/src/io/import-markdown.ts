import { marked, type Token, type Tokens } from 'marked';
import type { JSONContent } from '@tiptap/core';
import { isSafeExportUrl } from '@jotbury/shared';
import { sanitizeDoc } from '../images.ts';
import { listBlocks } from './markdown-list.ts';

export interface PendingImageRef {
  src: string;
  alt: string;
}

export interface ParsedMarkdown {
  doc: JSONContent;
  imageRefs: PendingImageRef[];
}

/** A Markdown file as a page: the "# Heading" it starts with, if any, is the page's title and not part of the text. */
export interface ParsedMarkdownPage extends ParsedMarkdown {
  titleFromH1: string | null;
}

export function stripNotionIdSuffix(name: string): string {
  return name.replace(/\s+[0-9a-f]{32}$/i, '').trim();
}

type MarkEntry = { type: string; attrs?: Record<string, unknown> };

function pushText(out: JSONContent[], text: string, marks: MarkEntry[]) {
  if (!text) return;
  const node: JSONContent = { type: 'text', text };
  if (marks.length > 0) {
    node.marks = marks.map((m) => (m.attrs ? { type: m.type, attrs: m.attrs } : { type: m.type }));
  }
  out.push(node);
}

function convertInlineTokens(
  tokens: Token[] | undefined,
  marks: MarkEntry[],
  imageRefs: PendingImageRef[],
): JSONContent[] {
  if (!Array.isArray(tokens)) return [];
  const out: JSONContent[] = [];

  for (const tok of tokens) {
    switch (tok.type) {
      case 'text': {
        const t = tok as Tokens.Text;
        if (Array.isArray(t.tokens) && t.tokens.length > 0) {
          out.push(...convertInlineTokens(t.tokens, marks, imageRefs));
        } else {
          pushText(out, t.text, marks);
        }
        break;
      }
      case 'escape': {
        pushText(out, (tok as Tokens.Escape).text, marks);
        break;
      }
      case 'strong': {
        const s = tok as Tokens.Strong;
        out.push(...convertInlineTokens(s.tokens, [...marks, { type: 'bold' }], imageRefs));
        break;
      }
      case 'em': {
        const e = tok as Tokens.Em;
        out.push(...convertInlineTokens(e.tokens, [...marks, { type: 'italic' }], imageRefs));
        break;
      }
      case 'del': {
        const d = tok as Tokens.Del;
        out.push(...convertInlineTokens(d.tokens, [...marks, { type: 'strike' }], imageRefs));
        break;
      }
      case 'codespan': {
        const c = tok as Tokens.Codespan;
        pushText(out, c.text, [...marks, { type: 'code' }]);
        break;
      }
      case 'link': {
        const l = tok as Tokens.Link;
        if (isSafeExportUrl(l.href)) {
          out.push(
            ...convertInlineTokens(
              l.tokens,
              [...marks, { type: 'link', attrs: { href: l.href } }],
              imageRefs,
            ),
          );
        } else {
          out.push(...convertInlineTokens(l.tokens, marks, imageRefs));
        }
        break;
      }
      case 'br': {
        out.push({ type: 'hardBreak' });
        break;
      }
      case 'image': {
        const img = tok as Tokens.Image;
        if (img.href) {
          imageRefs.push({ src: img.href, alt: img.text ?? '' });
          // Inline fallback text if image appears mid-paragraph; standalone images are lifted to blocks.
          pushText(out, img.text ? `[Image: ${img.text}]` : '', marks);
        }
        break;
      }
      case 'html': {
        // Never inject raw HTML; keep only plain text if any non-tag text exists.
        const raw = (tok as Tokens.HTML).text.replace(/<[^>]*>/g, '');
        if (raw) pushText(out, raw, marks);
        break;
      }
      default: {
        if ('text' in tok && typeof tok.text === 'string') {
          pushText(out, tok.text, marks);
        }
        break;
      }
    }
  }
  return out;
}

function convertList(token: Tokens.List, imageRefs: PendingImageRef[]): JSONContent[] {
  const items = token.items.map((item) => ({
    task: item.task,
    checked: Boolean(item.checked),
    blocks: convertBlockTokens(item.tokens, imageRefs),
  }));
  if (!token.ordered) return listBlocks(items, null);
  return listBlocks(items, typeof token.start === 'number' && token.start >= 1 ? Math.trunc(token.start) : 1);
}

function convertBlockTokens(tokens: Token[], imageRefs: PendingImageRef[]): JSONContent[] {
  const out: JSONContent[] = [];

  for (const tok of tokens) {
    switch (tok.type) {
      case 'space':
        break;

      case 'heading': {
        const h = tok as Tokens.Heading;
        const level = Math.min(4, Math.max(1, h.depth));
        out.push({
          type: 'heading',
          attrs: { level },
          content: convertInlineTokens(h.tokens, [], imageRefs),
        });
        break;
      }

      case 'paragraph': {
        const p = tok as Tokens.Paragraph;
        const sub = p.tokens ?? [];
        // If paragraph consists solely of image tokens (and optional whitespace), emit block image nodes.
        const nonEmpty = sub.filter(
          (t) => !(t.type === 'text' && (t as Tokens.Text).text.trim() === ''),
        );
        if (nonEmpty.length > 0 && nonEmpty.every((t) => t.type === 'image')) {
          for (const t of nonEmpty) {
            const img = t as Tokens.Image;
            if (img.href) {
              imageRefs.push({ src: img.href, alt: img.text ?? '' });
              out.push({
                type: 'jotburyPendingImage',
                attrs: { src: img.href, alt: img.text ?? '' },
              });
            }
          }
        } else {
          out.push({
            type: 'paragraph',
            content: convertInlineTokens(sub, [], imageRefs),
          });
        }
        break;
      }

      case 'text': {
        const t = tok as Tokens.Text;
        out.push({
          type: 'paragraph',
          content: t.tokens
            ? convertInlineTokens(t.tokens, [], imageRefs)
            : [{ type: 'text', text: t.text }],
        });
        break;
      }

      case 'list': {
        out.push(...convertList(tok as Tokens.List, imageRefs));
        break;
      }

      case 'blockquote': {
        const bq = tok as Tokens.Blockquote;
        const inner = convertBlockTokens(bq.tokens, imageRefs);
        out.push({
          type: 'blockquote',
          content: inner.length > 0 ? inner : [{ type: 'paragraph', content: [] }],
        });
        break;
      }

      case 'code': {
        const c = tok as Tokens.Code;
        const lang =
          typeof c.lang === 'string' && /^[A-Za-z0-9_+#.-]{1,32}$/.test(c.lang.trim())
            ? c.lang.trim()
            : null;
        out.push({
          type: 'codeBlock',
          attrs: { language: lang },
          content: c.text ? [{ type: 'text', text: c.text }] : [],
        });
        break;
      }

      case 'hr': {
        out.push({ type: 'horizontalRule' });
        break;
      }

      case 'table': {
        const t = tok as Tokens.Table;
        const rows: JSONContent[] = [];
        if (Array.isArray(t.header) && t.header.length > 0) {
          rows.push({
            type: 'tableRow',
            content: t.header.map((cell) => ({
              type: 'tableHeader',
              attrs: { colspan: 1, rowspan: 1, colwidth: null },
              content: [
                {
                  type: 'paragraph',
                  content: convertInlineTokens(cell.tokens, [], imageRefs),
                },
              ],
            })),
          });
        }
        for (const row of t.rows) {
          rows.push({
            type: 'tableRow',
            content: row.map((cell) => ({
              type: 'tableCell',
              attrs: { colspan: 1, rowspan: 1, colwidth: null },
              content: [
                {
                  type: 'paragraph',
                  content: convertInlineTokens(cell.tokens, [], imageRefs),
                },
              ],
            })),
          });
        }
        if (rows.length > 0) {
          out.push({ type: 'table', content: rows });
        }
        break;
      }

      case 'html': {
        const raw = (tok as Tokens.HTML).text.replace(/<[^>]*>/g, '').trim();
        if (raw) {
          out.push({ type: 'paragraph', content: [{ type: 'text', text: raw }] });
        }
        break;
      }

      default:
        break;
    }
  }

  return out;
}

function docFromTokens(tokens: Token[]): ParsedMarkdown {
  const imageRefs: PendingImageRef[] = [];
  return { doc: { type: 'doc', content: convertBlockTokens(tokens, imageRefs) }, imageRefs };
}

const lex = (markdown: string): Token[] => marked.lexer(markdown, { gfm: true, breaks: false });

/** Markdown as editor content, all of it: for text that goes into a page, such as a paste. Pictures become links to them. */
export function markdownToTiptapDoc(markdown: string): ParsedMarkdown {
  const { doc, imageRefs } = docFromTokens(lex(markdown));
  return { doc: replacePendingImages(doc, linkToImage)!, imageRefs };
}

/** A Markdown file imported as a page of its own. */
export function markdownFileToPage(markdown: string): ParsedMarkdownPage {
  const tokens = lex(markdown);
  const first = tokens[0];
  if (first?.type !== 'heading' || (first as Tokens.Heading).depth !== 1) return { ...docFromTokens(tokens), titleFromH1: null };
  return { ...docFromTokens(tokens.slice(1)), titleFromH1: stripNotionIdSuffix((first as Tokens.Heading).text.trim()) || null };
}

function linkToImage({ src, alt }: PendingImageRef): JSONContent {
  const marks: MarkEntry[] = isSafeExportUrl(src) ? [{ type: 'link', attrs: { href: src } }] : [];
  const content: JSONContent[] = [];
  pushText(content, `[Image: ${alt || src}]`, marks);
  return { type: 'paragraph', content };
}

/** The document with what `replace` makes of each picture in its place; null leaves the picture out. */
function replacePendingImages(node: JSONContent, replace: (image: PendingImageRef) => JSONContent | null): JSONContent | null {
  if (node.type === 'jotburyPendingImage') return replace(node.attrs as PendingImageRef);
  if (!Array.isArray(node.content)) return node;
  return { ...node, content: node.content.flatMap((child) => replacePendingImages(child, replace) ?? []) };
}

export function finalizeImportedDoc(
  doc: JSONContent,
  uploadedBySrc: Map<string, string>,
): JSONContent {
  const resolved = replacePendingImages(doc, ({ src, alt }) => {
    const imageId = uploadedBySrc.get(src);
    return imageId ? { type: 'image', attrs: { imageId, alt, width: 100, layout: 'center' } } : null;
  });
  return sanitizeDoc(resolved ?? { type: 'doc', content: [] }) ?? { type: 'doc', content: [] };
}
