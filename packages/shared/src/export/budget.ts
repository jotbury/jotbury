/** One exported page may render at most this many UTF-8 bytes of text (counted as the renderers append). */
export const EXPORT_OUTPUT_BUDGET_BYTES = 20 * 1024 * 1024;
/** A table with more cells than this (rows x widest row) is refused before any row is padded. */
export const MAX_TABLE_CELLS = 200_000;

/** The renderers ran past the output budget or met a table too big to render; nothing larger is ever built. */
export class ExportBudgetError extends Error {
  constructor(message = 'page export exceeds maximum size limit') {
    super(message);
    this.name = 'ExportBudgetError';
  }
}

// Rendering is synchronous, so one module-level counter per call is safe (set in withExportBudget, always cleared).
let remaining = Infinity;

/** Count `n` bytes about to be appended; throws the moment the budget is exceeded. */
export function chargeExportBudget(n: number): void {
  remaining -= n;
  if (remaining < 0) throw new ExportBudgetError();
}

const encoder = new TextEncoder();

/** Count the UTF-8 size of `text` about to be appended (a character can be up to 4 bytes); returns `text`. */
export function chargeExportText(text: string): string {
  chargeExportBudget(encoder.encode(text).length);
  return text;
}

export function withExportBudget<T>(fn: () => T, limit = EXPORT_OUTPUT_BUDGET_BYTES): T {
  const outer = remaining;
  remaining = limit;
  try {
    return fn();
  } finally {
    remaining = outer;
  }
}
