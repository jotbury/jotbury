// Server-side block-level diff summary for page version history.
// Compares top-level nodes of two Tiptap/ProseMirror documents and returns
// plain-text entries truncated to MAX_DIFF_TEXT characters.

export const MAX_DIFF_TEXT = 200;
const MAX_EXTRACT_DEPTH = 64;
const MAX_LCS_BLOCKS = 400;

export interface DiffEntry {
  type: 'added' | 'removed' | 'changed';
  text: string;
}

interface TopBlock {
  sig: string;
  text: string;
}

function truncate(text: string, max = MAX_DIFF_TEXT): string {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= max) return cleaned;
  return `${cleaned.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

function extractNodeText(node: unknown, depth = 0): string {
  if (depth > MAX_EXTRACT_DEPTH || node === null || node === undefined) return '';
  if (typeof node !== 'object') return '';
  const n = node as Record<string, unknown>;

  if (typeof n.text === 'string') return n.text;
  if (n.type === 'hardBreak') return ' ';
  if (n.type === 'horizontalRule') return '---';
  if (n.type === 'image') {
    const attrs = (n.attrs && typeof n.attrs === 'object' ? n.attrs : {}) as Record<string, unknown>;
    const alt = typeof attrs.alt === 'string' ? attrs.alt.trim() : '';
    return alt ? `[image: ${alt}]` : '[image]';
  }
  if (n.type === 'pageLink') {
    return '[page link]';
  }

  if (Array.isArray(n.content)) {
    const parts: string[] = [];
    for (const child of n.content) {
      const piece = extractNodeText(child, depth + 1);
      if (piece.length > 0) parts.push(piece);
    }
    return parts.join(' ');
  }
  return '';
}

function topLevelBlocks(doc: unknown): TopBlock[] {
  if (!doc || typeof doc !== 'object') return [];
  const root = doc as Record<string, unknown>;
  if (!Array.isArray(root.content)) return [];

  const blocks: TopBlock[] = [];
  for (const child of root.content) {
    if (!child || typeof child !== 'object') continue;
    const node = child as Record<string, unknown>;
    const nodeType = typeof node.type === 'string' ? node.type : 'unknown';
    const rawText = extractNodeText(node, 0).replace(/\s+/g, ' ').trim();
    const displayText = truncate(rawText || `[${nodeType}]`, MAX_DIFF_TEXT);
    blocks.push({
      sig: `${nodeType}\0${rawText}`,
      text: displayText,
    });
  }
  return blocks;
}

type RawOp = { kind: 'equal' | 'removed' | 'added'; text: string };

function computeRawOps(fromBlocks: TopBlock[], toBlocks: TopBlock[]): RawOp[] {
  const n = fromBlocks.length;
  const m = toBlocks.length;

  // Bounded fallback for very large documents to keep CPU and memory predictable.
  if (n > MAX_LCS_BLOCKS || m > MAX_LCS_BLOCKS) {
    const ops: RawOp[] = [];
    const maxLen = Math.max(n, m);
    for (let i = 0; i < maxLen; i++) {
      const a = fromBlocks[i];
      const b = toBlocks[i];
      if (a && b && a.sig === b.sig) {
        ops.push({ kind: 'equal', text: a.text });
      } else {
        if (a) ops.push({ kind: 'removed', text: a.text });
        if (b) ops.push({ kind: 'added', text: b.text });
      }
    }
    return ops;
  }

  // Standard LCS dynamic programming table over top-level block signatures.
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    const row = dp[i];
    const nextRow = dp[i + 1];
    const aSig = fromBlocks[i].sig;
    for (let j = m - 1; j >= 0; j--) {
      if (aSig === toBlocks[j].sig) {
        row[j] = nextRow[j + 1] + 1;
      } else {
        row[j] = nextRow[j] >= row[j + 1] ? nextRow[j] : row[j + 1];
      }
    }
  }

  const ops: RawOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (fromBlocks[i].sig === toBlocks[j].sig) {
      ops.push({ kind: 'equal', text: fromBlocks[i].text });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ kind: 'removed', text: fromBlocks[i].text });
      i++;
    } else {
      ops.push({ kind: 'added', text: toBlocks[j].text });
      j++;
    }
  }
  while (i < n) {
    ops.push({ kind: 'removed', text: fromBlocks[i].text });
    i++;
  }
  while (j < m) {
    ops.push({ kind: 'added', text: toBlocks[j].text });
    j++;
  }
  return ops;
}

/**
 * Compute a top-level block diff summary from `fromDoc` to `toDoc`.
 * Adjacent removed+added blocks within the same hunk are paired as `changed`
 * (carrying the updated block text); unpaired blocks are emitted as `removed` or `added`.
 */
export function diffDocuments(fromDoc: unknown, toDoc: unknown): DiffEntry[] {
  const fromBlocks = topLevelBlocks(fromDoc);
  const toBlocks = topLevelBlocks(toDoc);
  if (fromBlocks.length === 0 && toBlocks.length === 0) return [];

  const ops = computeRawOps(fromBlocks, toBlocks);
  const entries: DiffEntry[] = [];

  let idx = 0;
  while (idx < ops.length) {
    if (ops[idx].kind === 'equal') {
      idx++;
      continue;
    }
    const removed: string[] = [];
    const added: string[] = [];
    while (idx < ops.length && ops[idx].kind !== 'equal') {
      if (ops[idx].kind === 'removed') removed.push(ops[idx].text);
      else if (ops[idx].kind === 'added') added.push(ops[idx].text);
      idx++;
    }
    const paired = Math.min(removed.length, added.length);
    for (let k = 0; k < paired; k++) {
      entries.push({ type: 'changed', text: added[k] });
    }
    for (let k = paired; k < removed.length; k++) {
      entries.push({ type: 'removed', text: removed[k] });
    }
    for (let k = paired; k < added.length; k++) {
      entries.push({ type: 'added', text: added[k] });
    }
  }

  return entries;
}
