/** Half an emoji (a lone surrogate, left when text is cut in the middle of one) as U+FFFD, as every UTF-8 encoder writes it. */
export function wellFormed(text: string): string {
  return text.replace(/\p{Surrogate}/gu, '\uFFFD');
}

/** The text as Postgres can store it: well-formed, and without the NUL character (U+0000), which it refuses in any text. */
export function storableText(text: string): string {
  return wellFormed(text.replaceAll('\0', ''));
}

/** JSON.stringify, with every text value as storableText makes it. */
export function storableJson(value: unknown): string {
  const json = JSON.stringify(value);
  // JSON.stringify writes both kinds of character as an escape: without one, there is nothing to change.
  if (!/\\u(0000|d[89a-f])/.test(json)) return json;
  return JSON.stringify(value, (_key, v: unknown) => (typeof v === 'string' ? storableText(v) : v));
}

/** The first `max` characters of a text; an emoji that would be cut in half is left off. */
export function cutText(text: string, max: number): string {
  return text.slice(0, max).replace(/[\ud800-\udbff]$/, '');
}
