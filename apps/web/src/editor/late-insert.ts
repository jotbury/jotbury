import type { Command, Editor } from '@tiptap/core';
import { samePlace } from './same-place.ts';

/** The body is frozen for some seconds when the connection drops. Whoever waits longer is told that it did not work. */
const LONGEST_WAIT_MS = 30_000;
const LOOK_MS = 100;

/**
 * To be called when the work begins; what it returns puts the result into the text. `notAdded`: what the person reads when
 * that is not possible, because they have left the page, may not write it any more, or it stays frozen. `panel`: where they
 * asked for it, if that closes afterwards, as a selector: they go on in the text from there.
 */
export type InsertLater = (notAdded: string, panel?: string) => (what: Command) => Promise<boolean>;

/**
 * For what goes into the text only after a while, such as a picture that has to be uploaded first. The page can have another
 * editor by then: every time it goes live or away from it, it gets a new one, and what is put into the old one is lost. So
 * the editor is asked for at the end, not at the start.
 */
export class LateInsert {
  private editor: Editor | null = null;
  private mayWrite = true;

  /** `editor`: the one that shows the page as it is now, or null while it cannot be typed in. */
  shown(editor: Editor | null, mayWrite: boolean): void {
    this.editor = editor;
    this.mayWrite = mayWrite;
  }

  /**
   * To be called when the upload begins, with the editor on the screen. What it returns puts `what` in at the caret, and says
   * whether that worked: not when the page was left, may not be written any more, or stays frozen.
   */
  begin(before: Editor | null, panel?: string): (what: Command) => Promise<boolean> {
    // The caret of an editor that is about to go can jump to the end of the page: only now is it where the person put it.
    const then = before?.state;
    return async (what) => {
      const editor = await this.writable();
      if (!editor) return false;
      const chain = editor.chain();
      // A new editor has its caret at the start of the page, unless the person was writing.
      if (then && before !== editor && !editor.view.hasFocus()) {
        chain.setTextSelection(samePlace(then.doc, editor.state.doc, then.selection.to).at);
      }
      if (!isWritingElsewhere(editor, panel)) chain.focus();
      return chain.command(what).run();
    };
  }

  private async writable(): Promise<Editor | null> {
    for (let waited = 0; this.mayWrite && waited < LONGEST_WAIT_MS; waited += LOOK_MS) {
      // The page goes over to its next editor a moment before `shown` says so.
      if (this.editor && !this.editor.isDestroyed) return this.editor;
      await new Promise((resolve) => setTimeout(resolve, LOOK_MS));
    }
    return null;
  }
}

/** In the title by now, in a comment or in a cell of a database: the keyboard stays there. */
function isWritingElsewhere(editor: Editor, panel?: string): boolean {
  const field = document.activeElement;
  if (!field || field === editor.view.dom || (panel && field.closest(panel))) return false;
  return field.matches('input, textarea, select, [contenteditable="true"]');
}
