import type { JSONContent } from '@tiptap/core';

const MAX_INPUT_CHARS = 20_000;
const MAX_BLOCKS = 300;

function parseInline(raw: string): JSONContent[] {
  const nodes: JSONContent[] = [];
  let i = 0;
  let buf = '';

  const flush = () => {
    if (buf) {
      nodes.push({ type: 'text', text: buf });
      buf = '';
    }
  };

  while (i < raw.length) {
    if (raw[i] === '`') {
      const end = raw.indexOf('`', i + 1);
      if (end > i + 1) {
        flush();
        nodes.push({ type: 'text', text: raw.slice(i + 1, end), marks: [{ type: 'code' }] });
        i = end + 1;
        continue;
      }
    }
    if (raw.startsWith('**', i)) {
      const end = raw.indexOf('**', i + 2);
      if (end > i + 2) {
        flush();
        nodes.push({ type: 'text', text: raw.slice(i + 2, end), marks: [{ type: 'bold' }] });
        i = end + 2;
        continue;
      }
    }
    if (raw[i] === '*' || raw[i] === '_') {
      const delim = raw[i];
      const end = raw.indexOf(delim, i + 1);
      if (end > i + 1) {
        flush();
        nodes.push({ type: 'text', text: raw.slice(i + 1, end), marks: [{ type: 'italic' }] });
        i = end + 1;
        continue;
      }
    }
    buf += raw[i];
    i += 1;
  }

  flush();
  return nodes;
}

/**
 * Convert a constrained markdown subset into flat Tiptap JSONContent blocks.
 * Never emits HTML, links, images, or nested lists.
 */
export function markdownToDoc(md: string): JSONContent[] {
  const input = md.slice(0, MAX_INPUT_CHARS);
  const lines = input.split(/\r?\n/);
  const blocks: JSONContent[] = [];
  let paraLines: string[] = [];

  const flushPara = () => {
    if (paraLines.length === 0 || blocks.length >= MAX_BLOCKS) {
      paraLines = [];
      return;
    }
    const content = parseInline(paraLines.join(' '));
    blocks.push(content.length > 0 ? { type: 'paragraph', content } : { type: 'paragraph' });
    paraLines = [];
  };

  for (let i = 0; i < lines.length && blocks.length < MAX_BLOCKS; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (trimmed === '') {
      flushPara();
      continue;
    }

    const headingMatch = /^(#{1,4})\s+(.*)$/.exec(trimmed);
    if (headingMatch) {
      flushPara();
      const level = headingMatch[1].length;
      const content = parseInline(headingMatch[2]);
      blocks.push({
        type: 'heading',
        attrs: { level },
        ...(content.length > 0 ? { content } : {}),
      });
      continue;
    }

    const taskMatch = /^[-*]\s+\[([ xX])\]\s+(.*)$/.exec(trimmed);
    if (taskMatch) {
      flushPara();
      const items: JSONContent[] = [];
      while (i < lines.length && items.length < MAX_BLOCKS) {
        const m = /^[-*]\s+\[([ xX])\]\s+(.*)$/.exec(lines[i].trim());
        if (!m) break;
        const content = parseInline(m[2]);
        items.push({
          type: 'taskItem',
          attrs: { checked: m[1].toLowerCase() === 'x' },
          ...(content.length > 0 ? { content } : {}),
        });
        i += 1;
      }
      i -= 1;
      blocks.push({ type: 'taskList', content: items });
      continue;
    }

    const bulletMatch = /^[-*]\s+(.*)$/.exec(trimmed);
    if (bulletMatch) {
      flushPara();
      const items: JSONContent[] = [];
      while (i < lines.length && items.length < MAX_BLOCKS) {
        const t = lines[i].trim();
        if (/^[-*]\s+\[[ xX]\]\s+/.test(t)) break;
        const m = /^[-*]\s+(.*)$/.exec(t);
        if (!m) break;
        const content = parseInline(m[1]);
        items.push({
          type: 'listItem',
          content: [content.length > 0 ? { type: 'paragraph', content } : { type: 'paragraph' }],
        });
        i += 1;
      }
      i -= 1;
      blocks.push({ type: 'bulletList', content: items });
      continue;
    }

    const orderedMatch = /^\d+\.\s+(.*)$/.exec(trimmed);
    if (orderedMatch) {
      flushPara();
      const items: JSONContent[] = [];
      while (i < lines.length && items.length < MAX_BLOCKS) {
        const m = /^\d+\.\s+(.*)$/.exec(lines[i].trim());
        if (!m) break;
        const content = parseInline(m[1]);
        items.push({
          type: 'listItem',
          content: [content.length > 0 ? { type: 'paragraph', content } : { type: 'paragraph' }],
        });
        i += 1;
      }
      i -= 1;
      blocks.push({ type: 'orderedList', content: items });
      continue;
    }

    const quoteMatch = /^>\s+(.*)$/.exec(trimmed);
    if (quoteMatch) {
      flushPara();
      const content = parseInline(quoteMatch[1]);
      blocks.push({
        type: 'blockquote',
        content: [content.length > 0 ? { type: 'paragraph', content } : { type: 'paragraph' }],
      });
      continue;
    }

    paraLines.push(trimmed);
  }

  flushPara();
  return blocks;
}
