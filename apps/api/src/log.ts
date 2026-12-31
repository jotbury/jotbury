const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/g;
const JWT_RE = /eyJ[\w-]+\.[\w-]+\.[\w-]+/g;
const BEARER_RE = /Bearer\s+\S+/gi;
const SECRET_KV_RE = /(token|password|secret|key|authorization)\s*[=:]\s*\S+/gi;
const COLLAB_TICKET_RE = /ticket\.[A-Za-z0-9_-]+/gi;
const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const LONG_TOKEN_RE = /[A-Za-z0-9_-]{24,}=*/g;

/** Scrub sensitive tokens, emails, and control chars from a log string, keeping only the first line. */
export function scrub(text: string, max = 300): string {
  // First non-empty line (Prisma error messages start with a blank line).
  const firstLine = text.split(/\r|\n/).find((l) => l.trim() !== '') ?? '';
  return firstLine
    .replace(JWT_RE, '[redacted]')
    .replace(BEARER_RE, '[redacted]')
    .replace(COLLAB_TICKET_RE, '[redacted]')
    .replace(SECRET_KV_RE, '[redacted]')
    .replace(EMAIL_RE, '[redacted]')
    .replace(LONG_TOKEN_RE, '[redacted]')
    .replace(CONTROL_CHARS_RE, ' ')
    .slice(0, max);
}

const TRACE_KEYS = new Set(['requestId', 'userId', 'workspaceId', 'pageId', 'ref']);
const TRACE_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

function sanitizeFields(fields: Record<string, unknown>): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    // Trace identifiers are generated or format-validated by us (UUIDs, short refs); scrubbing would redact them as long tokens.
    if (typeof v === 'string' && TRACE_KEYS.has(k) && TRACE_ID_RE.test(v)) sanitized[k] = v;
    else if (typeof v === 'string') sanitized[k] = scrub(v);
    else if (Array.isArray(v)) sanitized[k] = v.map((item) => (typeof item === 'string' ? scrub(item) : item));
    else sanitized[k] = v;
  }
  return sanitized;
}

const LEVELS = { error: 0, warn: 1, info: 2 } as const;
type Level = keyof typeof LEVELS;

function enabled(level: Level): boolean {
  const configured = (process.env.LOG_LEVEL ?? 'info').toLowerCase();
  const max = configured in LEVELS ? LEVELS[configured as Level] : LEVELS.info;
  return LEVELS[level] <= max;
}

function emit(level: Level, sink: (line: string) => void, fields: Record<string, unknown>): void {
  if (!enabled(level)) return;
  sink(JSON.stringify({ level, ts: new Date().toISOString(), ...sanitizeFields(fields) }));
}

/** Write one structured JSON error line to stderr with all string values scrubbed. */
export function logError(fields: Record<string, unknown>): void {
  emit('error', (l) => console.error(l), fields);
}

/** One structured JSON warn line (stderr). Suppressed only when LOG_LEVEL=error. */
export function logWarn(fields: Record<string, unknown>): void {
  emit('warn', (l) => console.warn(l), fields);
}

/** One structured JSON info line (stdout). Suppressed when LOG_LEVEL is warn or error. */
export function logInfo(fields: Record<string, unknown>): void {
  emit('info', (l) => console.log(l), fields);
}
