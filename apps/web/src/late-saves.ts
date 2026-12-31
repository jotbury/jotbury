import type { JSONContent } from '@tiptap/core';
import type { LiveTrail, StoredPage } from './editor/collab/live-trail.ts';
import { retryDelayMs } from './read-until-loaded.ts';
import { refusedForGood } from './title-saves.ts';

/** Sends the words once. `closing`: the tab goes, so the request has to outlive it. `wanted`: no longer once the page has
 *  been opened again and saves them itself. */
export type Save = (closing: boolean, wanted: () => boolean) => Promise<unknown>;

/** Texts that were sent on top of the page as it is stored, and that the server has not answered for. */
export type Unanswered = ReadonlyArray<JSONContent | null>;

/** Words that have left the screen. */
export interface LateWords {
  trail: LiveTrail;
  /** What may still get through on top of `stored`. Null when somebody else has changed the page since the words were typed. */
  goOnFrom: (stored: StoredPage) => Unanswered | null;
  /** They were typed while a version of the page was being restored in this window. */
  isRestored?: boolean;
}

/**
 * Whether a save of this `content` gets through although the tab goes. Browsers let requests of up to 64 KB outlive a tab, all
 * of them together: 4 KB are left for the title and the rest of the request.
 */
export function outlivesTab(content: string): boolean {
  return new TextEncoder().encode(JSON.stringify(content)).length <= 60 * 1024;
}

/** How long a page that is opened again waits for its own late save, in ms. */
export const LATE_ANSWER_MS = 3_000;

/**
 * Words of pages that are no longer on the screen, and that the server has not taken yet. They are sent again until it takes
 * them or refuses them, as long as the tab is open and the same person signed in. Until 2026-12-22 they were sent once.
 * When it refuses them because the page has changed, they stay here until the page is opened again: the person is asked then.
 */
const waiting = new Map<string, LateSave>();

class LateSave {
  readonly words: LateWords;
  private readonly pageId: string;
  private readonly save: Save;
  private failures = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private underWay: Promise<void> | null = null;
  private inTime: Promise<void> | null = null;
  private pageHasChanged = false;
  private over!: () => void;
  private readonly settled = new Promise<void>((resolve) => (this.over = resolve));

  constructor(pageId: string, save: Save, words: LateWords) {
    this.pageId = pageId;
    this.save = save;
    this.words = words;
  }

  /** One more try, or the one that is under way. */
  async send(): Promise<void> {
    if (this.pageHasChanged) return;
    this.underWay ??= this.attempt(false).finally(() => (this.underWay = null));
    return this.underWay;
  }

  /** The tab goes and cannot wait for the try under way, which goes with it. */
  sendClosing(): void {
    if (!this.pageHasChanged) void this.attempt(true);
  }

  /** The server has taken or refused the words, or LATE_ANSWER_MS have passed since somebody first waited for that. */
  answered(): Promise<void> {
    this.inTime ??= Promise.race([this.settled, new Promise<void>((resolve) => setTimeout(resolve, LATE_ANSWER_MS))]);
    return this.inTime;
  }

  stop(): void {
    clearTimeout(this.timer);
    if (this.waits) waiting.delete(this.pageId);
    this.over();
  }

  private async attempt(closing: boolean): Promise<void> {
    clearTimeout(this.timer);
    try {
      await this.save(closing, () => this.waits);
    } catch (error) {
      const { status } = error as { status?: number };
      // 401: the session could not be renewed just now. Had it ended, nothing would be waiting here any more.
      if (!refusedForGood(error) || status === 401) return this.again(error);
      if (status === 409) {
        this.pageHasChanged = true;
        return this.over();
      }
    }
    this.stop();
  }

  private again(error: unknown): void {
    if (!this.waits) return;
    this.failures += 1;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.send(), retryDelayMs(this.failures, error));
  }

  private get waits(): boolean {
    return waiting.get(this.pageId) === this;
  }
}

/** The page has left the screen with `words` that are not stored: `save` is called until they are. */
export function keepSaving(pageId: string, save: Save, words: LateWords): void {
  forgetLateSave(pageId);
  const late = new LateSave(pageId, save, words);
  waiting.set(pageId, late);
  void late.send();
}

/**
 * The page is opened again: what still waits for it goes first, so that it is read with these words. Answers false when the
 * server has not answered in time, or has refused them because the page has changed. The page that opens then goes on with
 * them itself, or asks, see `lateWords`.
 */
export async function lateSaveFirst(pageId: string): Promise<boolean> {
  const late = waiting.get(pageId);
  if (!late) return true;
  void late.send();
  await late.answered();
  return !waiting.has(pageId);
}

/** What still waits for the page. */
export function lateWords(pageId: string): LateWords | null {
  return waiting.get(pageId)?.words ?? null;
}

/** The page has these words on the screen again and saves them itself. */
export function forgetLateSave(pageId: string): void {
  waiting.get(pageId)?.stop();
}

/** The person signs out: one more try for everything that waits. */
export async function sendLateSaves(): Promise<void> {
  await Promise.all([...waiting.values()].map((late) => late.send()));
}

/** The tab goes: one more try, with requests that outlive it. */
export function sendLateSavesClosing(): void {
  for (const late of waiting.values()) late.sendClosing();
}

/** Nobody is signed in any more. Whoever signs in next must not send these. */
export function forgetLateSaves(): void {
  for (const late of waiting.values()) late.stop();
}
