import { ApiError } from './api.ts';

const MAX_REPORTS_PER_LOAD = 5;
let reportsSent = 0;

const JWT_RE = /eyJ[\w-]+\.[\w-]+\.[\w-]+/g;
const BEARER_RE = /Bearer\s+\S+/gi;
const SECRET_KV_RE = /(token|password|secret|key|authorization)\s*[=:]\s*\S+/gi;
const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const NETWORK_ERR_RE = /failed to fetch|load failed|networkerror|network request failed/i;

function redact(text: string, max: number): string {
  return text
    .replace(JWT_RE, '[redacted]')
    .replace(BEARER_RE, '[redacted]')
    .replace(SECRET_KV_RE, '[redacted]')
    .replace(EMAIL_RE, '[redacted]')
    .slice(0, max);
}

function extractRef(e: unknown): string | undefined {
  if (e instanceof ApiError && e.ref) return e.ref;
  if (e && typeof e === 'object' && 'ref' in e && typeof (e as { ref?: unknown }).ref === 'string') {
    const ref = (e as { ref: string }).ref.trim();
    return ref.length > 0 ? ref : undefined;
  }
  return undefined;
}

/** Format an API or runtime error for user display, appending `(ref XXXXXXXX)` when present. */
export function formatApiError(e: unknown): string {
  let message = 'Something went wrong';
  if (e instanceof Error && e.message) {
    message = e.message;
  } else if (typeof e === 'string' && e.trim().length > 0) {
    message = e.trim();
  }
  const ref = extractRef(e);
  return ref ? `${message} (ref ${ref})` : message;
}

/**
 * Send a redacted client error report to `/api/client-errors`.
 * Fire-and-forget, never throws, capped at 5 reports per page load, and
 * skips expected client statuses (401/403/404) and offline/network errors.
 */
export function reportClientError(e: unknown): void {
  try {
    if (reportsSent >= MAX_REPORTS_PER_LOAD) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    if (e instanceof ApiError && (e.status === 401 || e.status === 403 || e.status === 404)) {
      return;
    }

    let rawMessage = 'Unknown client error';
    let rawStack: string | undefined;
    if (e instanceof Error) {
      rawMessage = e.message || e.name || rawMessage;
      rawStack = e.stack;
      if (e.name === 'TypeError' && NETWORK_ERR_RE.test(rawMessage)) return;
    } else if (typeof e === 'string' && e.trim().length > 0) {
      rawMessage = e;
    }

    const message = redact(rawMessage, 300).trim();
    if (!message) return;

    const payload: { message: string; stack?: string; url?: string; ref?: string } = {
      message,
    };
    if (rawStack) {
      payload.stack = redact(rawStack, 2000);
    }
    if (typeof window !== 'undefined' && window.location?.pathname) {
      payload.url = window.location.pathname.slice(0, 300);
    }
    const ref = extractRef(e);
    if (ref) {
      payload.ref = ref.slice(0, 16);
    }

    reportsSent += 1;
    void fetch('/api/client-errors', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      keepalive: true,
    }).catch(() => {
      // Never throw from client error reporting.
    });
  } catch {
    // Never throw from client error reporting.
  }
}
