// The UI path is /page/, not /pages/: /pages is the REST API, so a reload there would return JSON.
// Pure helpers for per-page URLs (/page/<pageId>) and post-login redirect validation.

const PAGE_PATH_RE = /^\/page\/([^/]+)$/;

/** Build the canonical app-relative path for a page. */
export function buildPagePath(pageId: string): string {
  return `/page/${encodeURIComponent(pageId)}`;
}

/** Extract the page id from a `/page/<pageId>` pathname, or null if the path is not a page route. */
export function parsePagePath(pathname: string): string | null {
  const match = PAGE_PATH_RE.exec(pathname);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

/**
 * Validate a stored post-login redirect target. Only same-origin paths starting with
 * `/page/` or `/settings/` are honoured; everything else (external URLs, `//host`,
 * backslashes, control characters, path traversal outside those prefixes) returns null.
 */
export function sanitizePostLoginRedirect(target: string | null | undefined): string | null {
  if (typeof target !== 'string') return null;
  if (!target.startsWith('/page/') && !target.startsWith('/settings/')) return null;
  if (target.includes('\\') || /[\x00-\x1f\x7f]/.test(target)) return null;
  const url = new URL(target, 'https://jotbury.invalid');
  if (!url.pathname.startsWith('/page/') && !url.pathname.startsWith('/settings/')) return null;
  return `${url.pathname}${url.search}${url.hash}`;
}
