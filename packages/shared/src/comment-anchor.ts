export const MAX_ANCHOR_QUOTE_LENGTH = 300;

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;

export interface TextRun {
  text: string;
  /** ProseMirror document position where this run begins. */
  from: number;
}

export interface PlainTextMatch {
  start: number;
  end: number;
}

export interface DocQuoteRange {
  from: number;
  to: number;
}

/**
 * Normalizes a candidate anchor quote: trims whitespace and enforces 1..300 chars
 * with no control characters. Returns `null` when invalid.
 */
export function normalizeAnchorQuote(rawText: string): string | null {
  const trimmed = rawText.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_ANCHOR_QUOTE_LENGTH) {
    return null;
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    return null;
  }
  return trimmed;
}

/**
 * Returns true when an editor selection is eligible for an anchored comment:
 * non-empty, inside a single top-level block, and 1..300 trimmed characters.
 */
export function isValidAnchorSelection(params: {
  empty: boolean;
  topLevelStartIndex: number;
  topLevelEndIndex: number;
  text: string;
}): boolean {
  if (params.empty) return false;
  if (params.topLevelStartIndex < 0 || params.topLevelStartIndex !== params.topLevelEndIndex) {
    return false;
  }
  return normalizeAnchorQuote(params.text) !== null;
}

/**
 * Finds all non-overlapping occurrences of `quote` in `plainText`.
 */
export function findAllPlainTextOccurrences(
  plainText: string,
  quote: string,
): PlainTextMatch[] {
  if (!plainText || !quote) return [];
  const matches: PlainTextMatch[] = [];
  let cursor = 0;
  while (cursor <= plainText.length - quote.length) {
    const idx = plainText.indexOf(quote, cursor);
    if (idx === -1) break;
    matches.push({ start: idx, end: idx + quote.length });
    cursor = idx + quote.length;
  }
  return matches;
}

/**
 * Maps a plain-text character offset (0..totalLength) across contiguous `TextRun`s
 * to a ProseMirror document position.
 */
export function mapPlainOffsetToDocPos(
  runs: readonly TextRun[],
  offset: number,
  isEnd = false,
): number | null {
  if (runs.length === 0 || offset < 0) return null;
  let plainCursor = 0;
  for (const run of runs) {
    const runEnd = plainCursor + run.text.length;
    if (isEnd ? offset <= runEnd : offset < runEnd) {
      return run.from + (offset - plainCursor);
    }
    plainCursor = runEnd;
  }
  return null;
}

/**
 * Finds the first occurrence of `quote` in a block's plain text (handling overlapping marks
 * split across multiple `TextRun`s) and returns its ProseMirror `[from, to]` range.
 */
export function findQuoteInRuns(
  runs: readonly TextRun[],
  quote: string,
): DocQuoteRange | null {
  if (!quote || runs.length === 0) return null;
  const plainText = runs.map((r) => r.text).join('');
  const matches = findAllPlainTextOccurrences(plainText, quote);
  if (matches.length === 0) return null;
  const first = matches[0];
  const from = mapPlainOffsetToDocPos(runs, first.start, false);
  const to = mapPlainOffsetToDocPos(runs, first.end, true);
  if (from === null || to === null) return null;
  return { from, to };
}

/**
 * Searches top-level blocks in order and returns the ProseMirror range for the first
 * block containing `quote`, or `null` if not found.
 */
export function findQuoteInBlocks(
  blocks: ReadonlyArray<readonly TextRun[]>,
  quote: string,
): DocQuoteRange | null {
  for (const runs of blocks) {
    const hit = findQuoteInRuns(runs, quote);
    if (hit) return hit;
  }
  return null;
}
