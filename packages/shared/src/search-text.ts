// Extract plain text from a Tiptap/ProseMirror JSON document for search and snippets.
// Depth-limited and character-bounded so malformed or deeply nested inputs never throw.

const MAX_DEPTH = 64;
const DEFAULT_MAX_CHARS = 20_000;

export function extractDocText(doc: unknown, maxChars: number = DEFAULT_MAX_CHARS): string {
  try {
    if (!Number.isFinite(maxChars) || maxChars <= 0) return '';
    const limit = Math.floor(maxChars);

    let root: unknown = doc;
    if (typeof root === 'string') {
      const trimmed = root.trim();
      if (!trimmed) return '';
      try {
        root = JSON.parse(trimmed);
      } catch {
        return '';
      }
    }

    if (root === null || typeof root !== 'object') return '';

    const chunks: string[] = [];
    let totalLen = 0;
    let needSpace = false;

    const appendText = (raw: string) => {
      if (!raw || totalLen >= limit) return;
      if (needSpace && totalLen > 0) {
        const lastChunk = chunks[chunks.length - 1];
        const prevEndsSpace = lastChunk !== undefined && /\s$/.test(lastChunk);
        const nextStartsSpace = /^\s/.test(raw);
        if (!prevEndsSpace && !nextStartsSpace) {
          chunks.push(' ');
          totalLen += 1;
          if (totalLen >= limit) {
            needSpace = false;
            return;
          }
        }
      }
      needSpace = false;
      const remaining = limit - totalLen;
      if (raw.length <= remaining) {
        chunks.push(raw);
        totalLen += raw.length;
      } else {
        chunks.push(raw.slice(0, remaining));
        totalLen = limit;
      }
    };

    const walk = (node: unknown, depth: number) => {
      if (depth > MAX_DEPTH || totalLen >= limit) return;
      if (node === null || typeof node !== 'object') return;

      if (Array.isArray(node)) {
        for (let i = 0; i < node.length && totalLen < limit; i++) {
          walk(node[i], depth + 1);
        }
        return;
      }

      const n = node as Record<string, unknown>;
      const type = n.type;

      if (type === 'text' && typeof n.text === 'string') {
        appendText(n.text);
        return;
      }

      if (type === 'hardBreak') {
        if (totalLen > 0) needSpace = true;
        return;
      }

      const children = n.content;
      if (Array.isArray(children)) {
        const before = totalLen;
        for (let i = 0; i < children.length && totalLen < limit; i++) {
          walk(children[i], depth + 1);
        }
        if (totalLen > before) {
          needSpace = true;
        }
      }
    };

    walk(root, 0);
    return chunks.join('').trim();
  } catch {
    return '';
  }
}
