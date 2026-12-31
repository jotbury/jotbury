/**
 * Strips line breaks from a page title while typing/pasting so newlines are never stored.
 */
export function sanitizePageTitle(raw: string): string {
  return raw.replace(/[\r\n]+/g, ' ');
}

/**
 * Normalizes a page title before persisting (no newlines, trimmed).
 */
export function commitPageTitle(raw: string): string {
  return sanitizePageTitle(raw).trim();
}
