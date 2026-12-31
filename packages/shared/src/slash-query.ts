/**
 * Returns true if a slash-menu item matches the user's query (supports spaces).
 */
export function slashItemMatches(
  label: string,
  keywords: readonly string[],
  query: string,
): boolean {
  if (!query) return true;
  const q = query.toLowerCase();
  return label.toLowerCase().includes(q) || keywords.some((k) => k.startsWith(q));
}

/**
 * Returns true when the slash menu should close because the user typed a space
 * with no matching items (or started the query with a space).
 */
export function shouldCloseSlashOnSpace(query: string, hasMatch: boolean): boolean {
  if (query.startsWith(' ')) return true;
  return !hasMatch && query.endsWith(' ');
}

/** Stands for one inline element that is not text (a mention, a line break, a formula) in the text given to slashQuery. */
export const INLINE_ATOM = '\ufffc';

/**
 * The slash query being typed, from the text between the start of the line and the cursor, or null when there is none.
 * A "/" counts only as the first character of the line (elements that are not text may stand before it).
 * `length` is how much the menu may take away, counted back from the cursor: the "/" and the query. Whatever stands
 * before it or after the cursor belongs to the person writing and stays.
 */
export function slashQuery(beforeCursor: string): { query: string; length: number } | null {
  const slashAt = beforeCursor.search(/[^\ufffc]/);
  if (slashAt === -1 || beforeCursor[slashAt] !== '/') return null;
  const query = beforeCursor.slice(slashAt + 1);
  if (query.length > 30 || query.includes(INLINE_ATOM)) return null;
  return { query, length: query.length + 1 };
}
