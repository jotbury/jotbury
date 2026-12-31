import { commitPageTitle, sanitizePageTitle } from '@jotbury/shared';
import { Failures } from './title-saves.ts';

/** What the header of a page changes: one of the two at a time. `expectedTitles`: see TypedTitle.expected. */
export type PageHeaderPatch = { title: string; expectedTitles?: string[] } | { icon: string | null };

/** What a field that reads `field` shows once `title` is the stored one: itself, if only spaces at its ends differ. */
export function fieldAfter(field: string, title: string): string {
  return commitPageTitle(field) === commitPageTitle(title) ? field : sanitizePageTitle(title);
}

/**
 * What a person has typed into a title field and is not stored yet. As long as there is such text the field keeps showing
 * it, whatever title arrives meanwhile: the answer to an earlier save, or somebody else's new title.
 */
export class TypedTitle {
  /** `sent`: what may be stored by now, although no answer says so. `failed`: the last title sent could not be saved. */
  private typed: { text: string; over: string; sent: Set<string>; failed: boolean; failures: Failures } | null = null;

  get waiting(): boolean {
    return this.typed !== null;
  }

  /** The field now reads `text`; `shown` is the title that was typed over. */
  type(text: string, shown: string): void {
    if (this.typed) this.typed.text = text;
    else this.typed = { text, over: commitPageTitle(shown), sent: new Set(), failed: false, failures: new Failures() };
  }

  /** Escape: the text is given up. */
  drop(): void {
    this.typed = null;
  }

  /**
   * The title to send now, or null when there is nothing to send: nothing was typed, or the text was typed back to what it
   * was, which must not undo somebody else's new title. A text that was sent before and is still here has not been stored,
   * so it is sent again, unless the server has refused it: that one waits until it is changed, or for `retry`. `closing`:
   * the page goes away in the middle of typing; a title that is empty at that moment is not what the person meant.
   */
  toSend(stored: string, { closing = false } = {}): string | null {
    if (!this.typed) return null;
    const title = commitPageTitle(this.typed.text);
    if ((closing && !title) || this.typed.failures.refused(title)) return null;
    if (this.typed.sent.size === 0 && (title === this.typed.over || title === commitPageTitle(stored))) {
      this.typed = null;
      return null;
    }
    this.typed.sent.delete(title); // the newest stands last
    this.typed.sent.add(title);
    return title;
  }

  /**
   * Goes with the title from `toSend`. A title that could not be saved may be sent again much later, so the server takes it
   * only if one of these is still the stored one: the title that was typed over, or one that was sent since. (It takes 100
   * at most: the newest stay.) Undefined for the first try: whoever types a title now means this one, whatever is stored.
   */
  get expected(): string[] | undefined {
    return this.typed?.failed ? [this.typed.over, ...[...this.typed.sent].slice(-99)] : undefined;
  }

  /** `title` could not be saved. Answers whether to tell the person. */
  failed(title: string, error: unknown): boolean {
    if (!this.typed) return true;
    const tell = this.typed.failures.add(title, error);
    if (this.typed.failures.refused(title)) this.typed.sent.delete(title); // it cannot arrive any more
    // 409: somebody else has given a new title, which stays. The person has been told; what they send now is meant.
    this.typed.failed = (error as { status?: number }).status !== 409;
    return tell;
  }

  /** Enter: the person sends the text themselves, whatever became of it before. */
  retry(): void {
    if (this.typed) this.typed.failures = new Failures();
  }

  /** `title` is stored. What has been typed since then still waits. */
  stored(title: string): void {
    if (this.typed && commitPageTitle(this.typed.text) === title) this.typed = null;
  }
}
