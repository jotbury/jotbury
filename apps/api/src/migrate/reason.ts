// Why something failed, in words that can be printed on a server and copied into a log: the first line of the message, without
// anything that comes from the pages themselves (a title, a name, the value of a cell, an address, a key).
import { fileURLToPath } from 'node:url';
import { PROPERTY_TYPES } from '@jotbury/shared';

const GONE = '[…]';
/** With the lines in it: without them a key can look the same. */
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const TYPES = new Set<string>([...PROPERTY_TYPES, 'people', 'rich_text', 'phone_number', 'unique_id', 'verification', 'button']);
/** Under these keys Notion's own words stand, nobody's content. */
const NO_CONTENT = new Set(['object', 'type', 'id', 'color']);
const MAX = 200;

/** Every text and number of an exported page, row or table, and the names of its columns. */
export function wordsIn(item: unknown, out = new Set<string>()): Set<string> {
  if (typeof item === 'string' || typeof item === 'number') out.add(String(item).trim());
  else if (item && typeof item === 'object') {
    for (const [key, value] of Object.entries(item)) {
      if (key === 'properties') for (const name of Object.keys(value as object)) out.add(name.trim());
      if (!NO_CONTENT.has(key)) wordsIn(value, out);
    }
  }
  return out;
}

/** The message of an error from the database has the call it was made with (and the values in it) in front of what it says. */
function firstLine(err: Error & { meta?: { code?: string; message?: string } }, words: Set<string>): string {
  // Before it is cut into lines: a name can have a line break in it.
  const lines = (text: string) => withoutWords(text, words).split(/[\n\r\u2028\u2029]/).map((l) => l.trim()).filter(Boolean);
  if (err.meta?.message) return `${err.meta.code} ${lines(err.meta.message)[0]}`;
  const all = lines(err.message);
  return (err.name === 'PrismaClientKnownRequestError' ? all.at(-1) : all[0]) ?? '';
}

function withoutWords(message: string, words: Set<string>): string {
  let text = message;
  for (const word of [...words].filter((w) => w.length > 1).sort((a, b) => b.length - a.length)) {
    if (!text.includes(word)) continue;
    text = text.replace(new RegExp(`(?<![\\p{L}\\p{N}])${word.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'gu'), GONE);
  }
  return text;
}

function withoutContent(line: string): string {
  // Ids and types of columns say nothing about anybody. All else between the first and the last quotation mark goes.
  let text = line.replace(/(["'`])([\w-]+)\1/g, (all, _, s: string) => (TYPES.has(s) || s.replace(UUID, '') === '' ? s : all));
  text = text.replace(/(?:["`“‘«]|(?<![\p{L}\p{N}])').*(?:["`”’»]|'(?![\p{L}\p{N}]))/gu, GONE).replace(/(?:["`“‘«]|(?<![\p{L}\p{N}])').*$/u, GONE);
  const ids: string[] = [];
  return text
    .replace(UUID, (id) => `\uE000${ids.push(id) - 1}\uE000`)
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, GONE)
    .replace(/\S+@\S+/g, GONE)
    .replace(/\+?\d[\d\s().-]{6,}\d/g, GONE)
    .replace(/[^\s\uE000]{30,}/g, GONE)
    .replace(/\uE000(\d+)\uE000/g, (_, i) => ids[Number(i)])
    .slice(0, MAX);
}

const SRC = fileURLToPath(new URL('../../../../', import.meta.url));
const PLACE = /^(?:apps\/api|packages\/([^/]+))\/src\/(.+)$/;
/** Where in the program it happened: `databases/service.ts:1225`. */
function placeOf(stack: unknown): string {
  for (const line of String(stack ?? '').split('\n')) {
    const [, file, at] = /(?:file:\/\/)?(\/[^():]+):(\d+):\d+\)?$/.exec(line.trim()) ?? [];
    const place = file?.startsWith(SRC) && PLACE.exec(file.slice(SRC.length));
    if (place) return ` (${place[1] ? `${place[1]}/` : ''}${place[2]}:${at})`;
  }
  return '';
}

/**
 * `content`: what the message must not contain, as exported from Notion. Never throws: whoever asks is noting down a failure, and
 * goes on after it, if need be without the reason.
 */
export function reasonOf(err: unknown, ...content: unknown[]): string {
  if (!(err instanceof Error)) return '';
  try {
    const what = err.name === 'Error' ? err.constructor.name : err.name;
    const line = withoutContent(firstLine(err, wordsIn(content)).slice(0, 2000));
    return `${what}${line && `: ${line}`}${placeOf(err.stack)}`;
  } catch {
    return '';
  }
}

/** One line for each reason, the most frequent first: how many, and the first of them by their ids in Notion. */
export function formatFailures(failures: Array<{ id: string; kind?: string; code: string; reason?: string }>): string[] {
  const groups = new Map<string, typeof failures>();
  for (const f of failures) {
    const key = [f.kind, f.code, f.reason?.replace(UUID, '').replace(/\d+/g, '')].join('|'); // times and ids in a message differ
    groups.set(key, [...(groups.get(key) ?? []), f]);
  }
  const lines = [...groups.values()].sort((a, b) => b.length - a.length).map((all) => {
    const [{ kind, code, reason }] = all;
    const ids = [...new Set(all.map((f) => f.id))];
    return `failed ${all.length} x ${[kind, code].filter(Boolean).join(' ')}${reason ? `, ${reason}` : ''}: ${ids.slice(0, 5).join(' ')}${ids.length > 5 ? ` and ${ids.length - 5} more` : ''}`;
  });
  return lines.length > 20 ? [...lines.slice(0, 20), `and ${lines.length - 20} more reasons`] : lines;
}
