import { useLayoutEffect, type RefObject } from 'react';
import type { Editor } from '@tiptap/core';

// On a public page the question about somebody else's change stays at the top of the window while the text scrolls under
// it (`.public-question` in styles.css). The line that is being typed must not end up there.

/** The editor's own distance between the caret and the edge of the window. */
const GAP = 5;

/**
 * For the editor (editorProps): the window begins only at `covered()` pixels from its top, wherever the editor scrolls the
 * caret into view. Read at that moment: the question comes, grows and goes.
 */
export function clearOf(covered: () => number) {
  const sides = (gap: number) => ({
    get top() {
      return covered() + gap;
    },
    right: gap,
    bottom: gap,
    left: gap,
  });
  return { scrollThreshold: sides(0), scrollMargin: sides(GAP) };
}

/** Whether a line lies under what covers the top of the window. Not when it is scrolled away: the visitor reads elsewhere. */
export function isUnder(line: { top: number; bottom: number }, covered: number): boolean {
  return line.bottom > 0 && line.top < covered;
}

/**
 * While the question is shown it stands right below the bar, which has a second line where the screen is narrow and the
 * letters are large. When it appears or grows over the line with the caret, the page scrolls until that line is free.
 */
export function useQuestionBelowBar(editor: Editor | null, bar: RefObject<HTMLElement>, question: RefObject<HTMLElement>, shown: boolean): void {
  useLayoutEffect(() => {
    if (!editor || !shown) return;
    const sizes = new ResizeObserver(() => {
      question.current!.style.top = `${bar.current!.getBoundingClientRect().height}px`;
      const caret = editor.view.coordsAtPos(editor.state.selection.head);
      if (isUnder(caret, question.current!.getBoundingClientRect().bottom)) editor.commands.scrollIntoView();
    });
    sizes.observe(bar.current!);
    sizes.observe(question.current!);
    return () => sizes.disconnect();
  }, [editor, bar, question, shown]);
}
