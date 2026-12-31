import { retryDelayMs } from './read-until-loaded.ts';

// "Someone else changed this page": while that question is open nothing is saved, because a save would write over what the
// others did. Until 2026-12-23 the person's own words were then only on their own screen, and gone when they closed the tab.
// Now the server puts them into the history of the page, under the person's name: with the save that it refused, and again
// from here when more is typed. One of these is one question, and one entry in the history.

/** What is typed is sent this long after its first letter, and not more often than this. In ms. */
const PAUSE_MS = 600;
const EVERY_MS = 3_000;

/** 'kept': safe. 'no': the server will not take this text. 'never': this server keeps nothing. An error: to be tried again. */
export type Answer = 'kept' | 'no' | 'never';
export type Send = (content: string, as: string, closing: boolean) => Promise<Answer>;

export class KeptWords {
  /** Null while no question is open: then there is nothing to keep, the page itself is saved. */
  private read: (() => string) | null = null;
  /** The last text that needs nothing more. */
  private settled: string | null = null;
  /** The history may hold something under this id. Before that a save has nothing to clear up there, and says nothing of it. */
  used = false;
  private never = false;
  private gone = false;
  private failures = 0;
  private notBefore = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private sending: Promise<void> = Promise.resolve();

  readonly as: string;
  private readonly send: Send;
  private readonly outlivesTab: (content: string) => boolean;

  /** `outlivesTab`: whether a text of this size gets through although the tab goes. */
  constructor(as: string, send: Send, outlivesTab: (content: string) => boolean) {
    this.as = as;
    this.send = send;
    this.outlivesTab = outlivesTab;
  }

  /** The server has kept this text with a save that it refused. */
  has(content: string): void {
    this.used = true;
    this.settled = content;
  }

  /** The question is there. `read`: what the person has on the screen. */
  open(read: () => string): void {
    this.used = true;
    this.read = read;
    void this.now();
  }

  /** Something was typed. Who types on without a pause does not put it off. */
  changed(): void {
    if (this.read && !this.timer) this.later(Math.max(PAUSE_MS, this.notBefore - Date.now()));
  }

  /** Sends what is not kept yet; over when it was answered, or failed. */
  now(): Promise<void> {
    this.stop();
    return (this.sending = this.sending.then(() => this.sendOnce()));
  }

  /** The tab goes: it cannot wait for the text that is on its way. */
  closing(): void {
    const content = this.waiting();
    if (content !== null && this.outlivesTab(content)) this.send(content, this.as, true).catch(() => {});
  }

  /** "Keep mine": the page itself is saved from here on. */
  answered(): void {
    this.stop();
    this.read = null;
  }

  /** The screen shows something else from here on: what is on it now is still sent until it is kept, and the tab may close at once. */
  left(): void {
    if (!this.read) return;
    const content = this.read();
    this.read = () => content;
    this.gone = true;
    void this.now();
  }

  private waiting(): string | null {
    const content = this.never ? null : (this.read?.() ?? null);
    return content === this.settled ? null : content;
  }

  private stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private later(ms: number): void {
    this.stop();
    this.timer = setTimeout(() => void this.now(), ms);
  }

  private async sendOnce(): Promise<void> {
    const content = this.waiting();
    if (content === null) return;
    this.notBefore = Date.now() + EVERY_MS;
    try {
      this.never = (await this.send(content, this.as, this.gone && this.outlivesTab(content))) === 'never';
      this.settled = content;
      this.failures = 0;
    } catch (error) {
      this.failures += 1;
      this.notBefore = Date.now() + retryDelayMs(this.failures, error);
      this.later(this.notBefore - Date.now());
    }
  }
}
