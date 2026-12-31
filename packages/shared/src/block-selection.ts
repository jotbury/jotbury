/**
 * Inclusive 0-based top-level block selection range.
 * `anchor` is where the selection started; `head` is the moving end.
 */
export interface BlockSelectionRange {
  anchor: number;
  head: number;
}

/**
 * Normalized inclusive 0-based range where `start <= end`.
 */
export interface NormalizedBlockRange {
  start: number;
  end: number;
}

/**
 * Clamps a block index into `[0, blockCount - 1]`. Returns `-1` when `blockCount <= 0`.
 */
export function clampBlockIndex(index: number, blockCount: number): number {
  if (blockCount <= 0) return -1;
  const n = Math.trunc(index);
  if (n < 0) return 0;
  if (n >= blockCount) return blockCount - 1;
  return n;
}

/**
 * Creates a single-block selection at `index`, clamped to `[0, blockCount - 1]`.
 * Returns `null` when the document has no blocks.
 */
export function createBlockSelection(index: number, blockCount: number): BlockSelectionRange | null {
  if (blockCount <= 0) return null;
  const clamped = clampBlockIndex(index, blockCount);
  return { anchor: clamped, head: clamped };
}

/**
 * Clamps both `anchor` and `head` of an existing selection to `[0, blockCount - 1]`.
 * Returns `null` when `blockCount <= 0`.
 */
export function clampBlockSelection(
  range: BlockSelectionRange,
  blockCount: number,
): BlockSelectionRange | null {
  if (blockCount <= 0) return null;
  return {
    anchor: clampBlockIndex(range.anchor, blockCount),
    head: clampBlockIndex(range.head, blockCount),
  };
}

/**
 * Normalizes a block selection into `{ start, end }` with `start <= end`, clamped to `blockCount`.
 * Returns `null` when `blockCount <= 0`.
 */
export function normalizeBlockRange(
  range: BlockSelectionRange,
  blockCount: number,
): NormalizedBlockRange | null {
  if (blockCount <= 0) return null;
  const a = clampBlockIndex(range.anchor, blockCount);
  const h = clampBlockIndex(range.head, blockCount);
  return a <= h ? { start: a, end: h } : { start: h, end: a };
}

/**
 * Extends the selection's `head` by `delta` (-1 for up, +1 for down), keeping `anchor` fixed.
 * Returns `null` when `blockCount <= 0`.
 */
export function extendBlockSelection(
  range: BlockSelectionRange,
  delta: -1 | 1,
  blockCount: number,
): BlockSelectionRange | null {
  if (blockCount <= 0) return null;
  return {
    anchor: clampBlockIndex(range.anchor, blockCount),
    head: clampBlockIndex(range.head + delta, blockCount),
  };
}

/**
 * Moves a block selection to a single neighbouring block relative to `head`.
 * Returns `null` when `blockCount <= 0`.
 */
export function moveBlockSelection(
  range: BlockSelectionRange,
  delta: -1 | 1,
  blockCount: number,
): BlockSelectionRange | null {
  if (blockCount <= 0) return null;
  const next = clampBlockIndex(range.head + delta, blockCount);
  return { anchor: next, head: next };
}

/**
 * Computes the selection range for newly duplicated blocks inserted directly below `[start, end]`.
 * Returns `null` when `blockCount <= 0`.
 */
export function duplicatedBlockRange(
  range: BlockSelectionRange,
  blockCount: number,
): BlockSelectionRange | null {
  const norm = normalizeBlockRange(range, blockCount);
  if (!norm) return null;
  const count = norm.end - norm.start + 1;
  const start = norm.end + 1;
  return { anchor: start, head: norm.end + count };
}
