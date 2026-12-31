import * as Y from 'yjs';
import { sanitizeDocContent } from '../blocks/service.ts';
import { appUserPrisma } from '../db.ts';
import { logError, logWarn } from '../log.ts';
import { withIdentity } from '../middleware/auth.ts';
import { cutText } from '../storable-text.ts';
import { within } from './page-cost.ts';
import { type DocNode, linesOf, linesOfBlock, typedText } from './typed-text.ts';
import { EXTRA_WORK_MS, extraWorkLeft, useExtraWork } from './work-budget.ts';
import { cpuMs, slowness, TooMuchWork } from './work-limit.ts';

// Edits that the server has received and that cannot go into the page any more, when nobody may be there to send them again
// (review 2026-12-23). Their text goes into the page history: the page as it is, with that text at the end. Text only: what
// else is in the edits nobody has checked.

/** For one person in a day, over all pages, as this process counts: what edit links may add to the history of a page. */
const MAX_BYTES_PER_DAY = 50_000_000;
const DAY_MS = 24 * 60 * 60_000;
const MAX_VERSION_BYTES = 8 * 1024 * 1024;
/** What waits for a database that is away, and as much again of edits that are not read yet. */
const MAX_WAITING_BYTES = 64 * 1024 * 1024;
/** Of one person, edits that are not read yet. */
const MAX_UNREAD_BYTES = 8 * 1024 * 1024;
const RETRY_MS = 30_000;
/** With more lines than that, several become one: a document may have 50,000 blocks and texts. */
const MAX_LINES = 20_000;
/** Characters in one text of a document; what is longer would be cut off. */
const MAX_TEXT = 200_000;
/** What reading the text may take: 6,000 lines (0.3 MB) need 50 ms when it is done for the first time, 20,000 long ones (4 MB)
 *  130 ms. More than twice as much, and 100 ms in case the garbage collector steps in. For all of one person in a minute it
 *  may be no more than their live edits may cost on top (work-budget.ts): 16 pages with 10,000 lines each. What is over that is
 *  read later. */
const readingMs = (bytes: number, updates: number): number => 100 + 0.000_2 * bytes + 0.1 * updates;

interface LateText {
  pageId: string;
  userId: string;
  bytes: number;
  /** Undefined: not read yet, because the machine was busy or their sender has had the server read for long enough. */
  lines?: string[];
  /** How often the page had each of these lines when they could not go in any more. Undefined when they were read later. */
  had?: Map<string, number>;
  updates: Uint8Array[];
  /** What the page had of them. The page itself is not kept for this. */
  known: Uint8Array;
  /** Asks the database. Throws when it cannot say. */
  mayKeep: () => Promise<boolean>;
  running?: Promise<boolean>;
}

const waiting = new Set<LateText>();
const kept = new Map<string, { bytes: number; until: number }>();
let retry: ReturnType<typeof setTimeout> | null = null;

export function editsLost(pageId: string, bytes: number, why: string): void {
  logError({ msg: 'collab edits lost', pageId, bytes, why });
}

/** Edits that wait for another try because they were too much work, and how much waits on the whole server, in bytes. */
export class LaterEdits<T extends { update: Uint8Array; client: { userId: string } }> extends Map<T, { since: number; refused: boolean }> {
  static readonly #bytes = new Map<string, number>();

  /** Of one person, or of all. */
  static bytes(userId = ''): number {
    return LaterEdits.#bytes.get(userId) ?? 0;
  }

  static #count({ update, client }: { update: Uint8Array; client: { userId: string } }, times: 1 | -1): void {
    for (const who of [client.userId, '']) {
      const bytes = LaterEdits.bytes(who) + times * update.byteLength;
      if (bytes > 0) LaterEdits.#bytes.set(who, bytes);
      else LaterEdits.#bytes.delete(who);
    }
  }

  override set(item: T, late: { since: number; refused: boolean }): this {
    if (!this.has(item)) LaterEdits.#count(item, 1);
    return super.set(item, late);
  }

  override delete(item: T): boolean {
    if (this.has(item)) LaterEdits.#count(item, -1);
    return super.delete(item);
  }
}

class ReadLater extends Error {}

/** Finds out the lines. Throws ReadLater when that is only not possible now. */
function read(late: LateText, { page, stopping = false, patience = 1 }: { page?: Y.Doc; stopping?: boolean; patience?: number }): void {
  const budget = `reading ${late.userId}`;
  const most = readingMs(late.bytes, late.updates.length);
  const left = stopping ? most : extraWorkLeft(budget);
  const start = cpuMs();
  try {
    Object.assign(late, within(Math.min(most, left), () => {
      const lines = typedText(late.updates, late.known);
      return { lines, had: page && countIn(linesOf(page.getXmlFragment('default')), lines) };
    }, patience));
  } catch (err) {
    const busy = err instanceof TooMuchWork && err.starved > 0;
    if (busy && patience === 1) return read(late, { page, stopping, patience: err.starved });
    throw busy || (err instanceof TooMuchWork && left < Math.min(most, EXTRA_WORK_MS)) ? new ReadLater(String(err)) : err;
  } finally {
    useExtraWork(budget, (cpuMs() - start) / slowness());
  }
}

/** Keeps the text of `updates`, which cannot go into `page` any more. It is written in the background (lateTextKept), `atOnce`
 *  or within RETRY_MS: by then the page may have it from the browser. */
export function keepText(pageId: string, userId: string, updates: Uint8Array[], page: Y.Doc, mayKeep: () => Promise<boolean>, atOnce = true): void {
  const bytes = updates.reduce((sum, update) => sum + update.byteLength, 0);
  const late: LateText = { pageId, userId, bytes, updates, known: Y.encodeStateVector(page), mayKeep };
  try {
    read(late, { page });
  } catch (err) {
    if (!(err instanceof ReadLater)) return editsLost(pageId, bytes, `not readable: ${String(err)}`);
    logWarn({ msg: 'collab edits not kept in the history yet', pageId, bytes, error: String(err) });
  }
  if (late.lines?.length === 0) return;
  const unread = [...waiting].filter((other) => !other.lines);
  const sum = (list: LateText[]) => list.reduce((all, other) => all + other.bytes, bytes);
  if (late.lines) {
    if (sum([...waiting].filter((other) => other.lines)) > MAX_WAITING_BYTES) return editsLost(pageId, bytes, 'too much waits for the database');
  } else if (sum(unread) > MAX_WAITING_BYTES || sum(unread.filter((other) => other.userId === userId)) > MAX_UNREAD_BYTES) {
    return editsLost(pageId, bytes, 'too much waits to be read');
  }
  waiting.add(late);
  if (atOnce && late.lines) void written(late);
  else retrySoon();
}

function retrySoon(): void {
  retry ??= setTimeout(() => {
    retry = null;
    void lateTextKept();
  }, RETRY_MS).unref();
}

/** The pages with text that is not in the history yet. */
export const pagesWithLateText = (): string[] => [...waiting].map((late) => late.pageId);

/** Writes to the history what is not there yet, for one page or for all. False when some of it could not be written: that is
 *  tried again later. `stopping`: there is no later, so nobody's minute counts. */
export async function lateTextKept(pageId?: string, stopping = false): Promise<boolean> {
  const all = [...waiting].filter((late) => pageId === undefined || late.pageId === pageId);
  return !(await Promise.all(all.map((late) => written(late, stopping)))).includes(false);
}

/** So that others have their turn between two that are read. */
let turn: Promise<void> = Promise.resolve();
const nextTurn = () => (turn = turn.then(() => new Promise((resolve) => setImmediate(resolve))));

async function written(late: LateText, stopping = false): Promise<boolean> {
  const done = await (late.running ??= write(late, stopping));
  if (!done) retrySoon();
  return done;
}

async function write(late: LateText, stopping: boolean): Promise<boolean> {
  try {
    if (!late.lines) {
      await nextTurn();
      try {
        read(late, { stopping });
      } catch (err) {
        if (err instanceof ReadLater) throw err;
        editsLost(late.pageId, late.bytes, `not readable: ${String(err)}`);
        late.lines = [];
      }
    }
    if (late.lines!.length > 0) await toHistory(late, late.lines!);
    waiting.delete(late);
    return true;
  } catch (err) {
    late.running = undefined;
    logWarn({ msg: 'collab edits not kept in the history yet', pageId: late.pageId, bytes: late.bytes, error: String(err) });
    return false;
  }
}

async function toHistory({ pageId, userId, bytes, had, mayKeep }: LateText, lines: string[]): Promise<void> {
  if (!(await mayKeep())) return editsLost(pageId, bytes, 'their sender may not write any more');
  const block = await withIdentity(userId, (tx) => tx.block.findFirst({ where: { pageId, type: 'doc', deletedAt: null }, orderBy: { position: 'asc' }, select: { content: true } }));
  const now = JSON.parse(block?.content || '{"type":"doc"}') as DocNode;
  if (had && cameIn(lines, had, linesOfBlock(now))) return;
  const added = asParagraphs(lines);
  let today = kept.get(userId);
  if (!today || today.until <= Date.now()) kept.set(userId, (today = { bytes: 0, until: Date.now() + DAY_MS }));
  const left = MAX_BYTES_PER_DAY - today.bytes;
  let version = asVersion([...(now.content ?? []), ...added]);
  if (version === undefined || Buffer.byteLength(version) > left) version = asVersion(added); // the lines alone
  if (version === undefined) return editsLost(pageId, bytes, 'too large for the history');
  const size = Buffer.byteLength(version);
  if (size > left) return editsLost(pageId, bytes, 'too much from one person in a day');
  today.bytes += size;
  try {
    await appUserPrisma.$executeRawUnsafe(`SELECT public.collab_keep_in_history($1::text, $2::text, $3::text)`, pageId, version, userId);
  } catch (err) {
    today.bytes -= size;
    throw err;
  }
  logWarn({ msg: 'collab edits did not go into the page, their text is in its history', pageId, bytes });
}

/**
 * Whether the page has got `lines` in another way: a browser that was sent away saves all it has over REST, as text, so the
 * parts have other ids then and only the text can tell. Each of them has to be a line that the page did not have before.
 * When in doubt they are kept: a version too many is better than words that are gone.
 */
function cameIn(lines: string[], had: Map<string, number>, now: string[]): boolean {
  const added = countIn(now, lines);
  for (const [line, times] of countIn(lines, lines)) if (added.get(line)! < had.get(line)! + times) return false;
  return true;
}

/** How often each of `lines` is in `text`. */
function countIn(text: string[], lines: string[]): Map<string, number> {
  const count = new Map(lines.map((line) => [line, 0]));
  for (const line of text) if (count.has(line)) count.set(line, count.get(line)! + 1);
  return count;
}

function asParagraphs(lines: string[]): DocNode[] {
  const each = Math.ceil(lines.length / MAX_LINES);
  const paragraphs: DocNode[] = [];
  const add = (text: string) => paragraphs.push({ type: 'paragraph', content: [{ type: 'text', text }] });
  for (let i = 0; i < lines.length; i += each) {
    let text = lines.slice(i, i + each).join(' ');
    while (text.length > MAX_TEXT) {
      const part = cutText(text, MAX_TEXT);
      add(part);
      text = text.slice(part.length);
    }
    add(text);
  }
  return paragraphs;
}

/** The document as versions are stored. Undefined when it is over a limit. */
function asVersion(content: DocNode[]): string | undefined {
  try {
    const json = sanitizeDocContent('doc', JSON.stringify({ type: 'doc', content }))!;
    return Buffer.byteLength(json) > MAX_VERSION_BYTES ? undefined : json;
  } catch {
    return undefined;
  }
}
