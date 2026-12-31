const MAX_PASTE_CHARS = 200_000;

const HEADING_RE = /^#{1,6} \S/;
const BULLET_RE = /^\s*[-*+] \S/;
const ORDERED_RE = /^\s*\d+[.)] \S/;
const TASK_RE = /^\s*[-*+] \[[ xX]\] /;
const QUOTE_RE = /^> /;
const FENCE_RE = /^\s*```/;
const TABLE_SEP_RE = /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?$/;
const URL_ONLY_RE = /^https?:\/\/\S+$/i;

const BOLD_RE = /\*\*[^*\s][^*\n]*\*\*/;
const CODE_RE = /`[^`\n]+`/;
const LINK_RE = /\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)/;
const STRIKE_RE = /~~[^~\s][^~\n]*~~/;

/**
 * Heuristic check for whether plain clipboard text looks like Markdown
 * (headings, lists, tasks, quotes, code fences, tables, or inline formatting).
 */
export function looksLikeMarkdown(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length > MAX_PASTE_CHARS) return false;
  if (trimmed.replace(/\s+/g, '').length < 2) return false;

  const lines = trimmed.split(/\r?\n/);
  if (lines.length === 1 && URL_ONLY_RE.test(trimmed)) return false;

  let fenceCount = 0;
  let blockLines = 0;

  for (const line of lines) {
    if (HEADING_RE.test(line)) return true;
    if (TASK_RE.test(line)) return true;
    if (TABLE_SEP_RE.test(line)) return true;
    if (FENCE_RE.test(line)) {
      fenceCount++;
      if (fenceCount >= 2) return true;
      blockLines++;
      continue;
    }
    if (BULLET_RE.test(line) || ORDERED_RE.test(line) || QUOTE_RE.test(line)) {
      blockLines++;
    }
  }

  if (blockLines >= 2) return true;

  let inlineKinds = 0;
  if (BOLD_RE.test(trimmed)) inlineKinds++;
  if (CODE_RE.test(trimmed)) inlineKinds++;
  if (LINK_RE.test(trimmed)) inlineKinds++;
  if (STRIKE_RE.test(trimmed)) inlineKinds++;

  if (inlineKinds >= 2) return true;
  if (blockLines === 1 && inlineKinds >= 1) return true;

  return false;
}
