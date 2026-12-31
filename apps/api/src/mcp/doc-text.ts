export const MAX_MCP_TEXT_BYTES = 100 * 1024;
const MAX_WALK_DEPTH = 64;

interface PmNode {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: Array<{ type?: string }>;
  content?: PmNode[];
}

function inlineText(nodes: PmNode[] | undefined, depth: number): string {
  if (!Array.isArray(nodes) || depth > MAX_WALK_DEPTH) return '';
  const parts: string[] = [];
  for (const n of nodes) {
    if (!n || typeof n !== 'object') continue;
    if (n.type === 'text' && typeof n.text === 'string') {
      let t = n.text;
      if (Array.isArray(n.marks)) {
        for (const m of n.marks) {
          if (m?.type === 'code') t = `\`${t}\``;
          else if (m?.type === 'bold') t = `**${t}**`;
          else if (m?.type === 'italic') t = `*${t}*`;
          else if (m?.type === 'strike') t = `~~${t}~~`;
        }
      }
      parts.push(t);
    } else if (n.type === 'hardBreak') {
      parts.push('\n');
    } else if (n.type === 'pageLink') {
      const pid = typeof n.attrs?.pageId === 'string' ? n.attrs.pageId : '';
      parts.push(pid ? `[[page:${pid}]]` : '[[page]]');
    } else if (Array.isArray(n.content)) {
      parts.push(inlineText(n.content, depth + 1));
    }
  }
  return parts.join('');
}

function renderBlock(node: PmNode, depth: number, out: string[]): void {
  if (!node || typeof node !== 'object' || depth > MAX_WALK_DEPTH) return;
  const type = node.type;

  switch (type) {
    case 'doc':
      if (Array.isArray(node.content)) {
        for (const child of node.content) renderBlock(child, depth + 1, out);
      }
      return;
    case 'paragraph': {
      const t = inlineText(node.content, depth + 1);
      out.push(t);
      return;
    }
    case 'heading': {
      const lvl = typeof node.attrs?.level === 'number' ? Math.min(4, Math.max(1, Math.round(node.attrs.level))) : 1;
      const t = inlineText(node.content, depth + 1);
      out.push(`${'#'.repeat(lvl)} ${t}`);
      return;
    }
    case 'bulletList':
      if (Array.isArray(node.content)) {
        for (const item of node.content) {
          const t = inlineText(item.content, depth + 2).replace(/\n+/g, ' ').trim();
          out.push(`- ${t}`);
        }
      }
      return;
    case 'orderedList':
      if (Array.isArray(node.content)) {
        let idx = typeof node.attrs?.start === 'number' ? Math.max(1, Math.round(node.attrs.start)) : 1;
        for (const item of node.content) {
          const t = inlineText(item.content, depth + 2).replace(/\n+/g, ' ').trim();
          out.push(`${idx}. ${t}`);
          idx += 1;
        }
      }
      return;
    case 'taskList':
      if (Array.isArray(node.content)) {
        for (const item of node.content) {
          const checked = item.attrs?.checked === true;
          const t = inlineText(item.content, depth + 2).replace(/\n+/g, ' ').trim();
          out.push(`- [${checked ? 'x' : ' '}] ${t}`);
        }
      }
      return;
    case 'blockquote':
    case 'callout': {
      const inner: string[] = [];
      if (Array.isArray(node.content)) {
        for (const c of node.content) renderBlock(c, depth + 1, inner);
      }
      for (const line of inner.join('\n').split('\n')) {
        out.push(`> ${line}`);
      }
      return;
    }
    case 'codeBlock': {
      const lang = typeof node.attrs?.language === 'string' ? node.attrs.language : '';
      const code = inlineText(node.content, depth + 1);
      out.push(`\`\`\`${lang}\n${code}\n\`\`\``);
      return;
    }
    case 'horizontalRule':
      out.push('---');
      return;
    case 'image': {
      const id = typeof node.attrs?.imageId === 'string' ? node.attrs.imageId : '';
      const alt = typeof node.attrs?.alt === 'string' && node.attrs.alt ? ` "${node.attrs.alt}"` : '';
      out.push(`[image:${id}${alt}]`);
      return;
    }
    case 'pageLink': {
      const pid = typeof node.attrs?.pageId === 'string' ? node.attrs.pageId : '';
      out.push(`[[page:${pid}]]`);
      return;
    }
    case 'table':
      if (Array.isArray(node.content)) {
        for (const row of node.content) {
          if (row.type === 'tableRow' && Array.isArray(row.content)) {
            const cells = row.content.map((cell) =>
              inlineText(cell.content, depth + 3).replace(/\s+/g, ' ').trim(),
            );
            out.push(`| ${cells.join(' | ')} |`);
          }
        }
      }
      return;
    case 'toggle':
      if (Array.isArray(node.content)) {
        for (const c of node.content) renderBlock(c, depth + 1, out);
      }
      return;
    case 'toggleSummary':
      out.push(`▸ ${inlineText(node.content, depth + 1)}`);
      return;
    case 'toggleContent':
      if (Array.isArray(node.content)) {
        for (const c of node.content) renderBlock(c, depth + 1, out);
      }
      return;
    default:
      if (Array.isArray(node.content)) {
        for (const c of node.content) renderBlock(c, depth + 1, out);
      }
  }
}

export function truncateUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  const suffix = '\n...[truncated]';
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  let sliced = buf.subarray(0, budget).toString('utf8');
  // Avoid trailing replacement character if a multi-byte char was split.
  if (sliced.endsWith('\uFFFD')) {
    sliced = sliced.slice(0, -1);
  }
  return sliced + suffix;
}

export function docToMarkdownText(rawDoc: string | Record<string, unknown> | null | undefined, maxBytes = MAX_MCP_TEXT_BYTES): string {
  if (!rawDoc) return '';
  let parsed: PmNode | null = null;
  if (typeof rawDoc === 'string') {
    try {
      parsed = JSON.parse(rawDoc) as PmNode;
    } catch {
      return truncateUtf8(rawDoc, maxBytes);
    }
  } else if (typeof rawDoc === 'object') {
    parsed = rawDoc as PmNode;
  }
  if (!parsed || typeof parsed !== 'object') return '';

  const lines: string[] = [];
  renderBlock(parsed, 0, lines);
  const text = lines.join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
  return truncateUtf8(text, maxBytes);
}

export function textToParagraphNodes(text: string): Array<{ type: 'paragraph'; content?: Array<{ type: 'text'; text: string }> }> {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  return lines.map((line) =>
    line.length > 0
      ? { type: 'paragraph', content: [{ type: 'text', text: line }] }
      : { type: 'paragraph' },
  );
}

function foldFullwidthAscii(s: string): string {
  return s
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, ' ');
}

/**
 * Neutralise untrusted-content envelope markers in any interpolated field (title, body, metadata).
 * Strips zero-width & control characters first, replaces fullwidth brackets, and replaces ASCII
 * brackets around UNTRUSTED frame markers (including spaced/case-insensitive/fullwidth variants)
 * with parentheses so the outer envelope remains unambiguously parseable.
 */
export function neutralizeUntrustedEnvelope(raw: string, singleLine = false): string {
  let s = raw
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u00AD\u034F\u061C\u180E]/g, '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, '');

  if (singleLine) {
    s = s.replace(/[\r\n\t]+/g, ' ').trim();
  }

  s = s.replace(/\uFF3B/g, '(').replace(/\uFF3D/g, ')');

  s = s.replace(/\[[^\]]*\]?/g, (match) => {
    const folded = foldFullwidthAscii(match);
    if (
      /^\[[\s/]*u\s*n\s*t\s*r\s*u\s*s\s*t\s*e\s*d/i.test(folded) ||
      /u\s*n\s*t\s*r\s*u\s*s\s*t\s*e\s*d\s*p\s*a\s*g\s*e\s*c\s*o\s*n\s*t\s*e\s*n\s*t/i.test(folded)
    ) {
      return match.replace(/\[/g, '(').replace(/\]/g, ')');
    }
    return match;
  });

  return s;
}
