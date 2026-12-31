import { Slice } from '@tiptap/pm/model';
import type { EditorView } from '@tiptap/pm/view';

/** What the page needs to select, drag or drop the block, or to open its menu. */
const POINTER = /^(mouse|touch|drag|drop|contextmenu)/;

/**
 * Answers for the block of a table whether an event in it is the table's own business, and not the page's. Everything that
 * starts in the table is: in its cells, buttons and fields, and in the row that is open in the panel, with an editor of its
 * own. The page's editor takes a click on any of that for a click on the block: it selects the block and takes the keyboard,
 * and the next key replaces the whole table. The frame around the table is the page's, to select the block and to drag it.
 */
export function tablesOwn(view: EditorView, block: () => HTMLElement): (event: Event) => boolean {
  let pressedInTable = false;
  return (event) => {
    const table = block().querySelector('.db-inline-view');
    const inTable = event.target !== table && Boolean(table?.contains(event.target as Node));
    if (event.type === 'mousedown' || event.type === 'touchstart') pressedInTable = inTable;
    if (event.type === 'dragstart' && pressedInTable) {
      // A row, a card or a tab goes nowhere in the page: without this the page would move the whole block to where it is let go,
      // or put the id of the row there. Anything else in the table cannot be dragged, and the browser would drag the block.
      if (inTable) dragNothing(view);
      else event.preventDefault();
      return true;
    }
    // Blocks of the page and files can be let go over a table.
    return inTable ? !/^(drag|drop)/.test(event.type) : !POINTER.test(event.type);
  };
}

/**
 * Tells the page that nothing is dragged, for this drag only. The page's editor forgets a drag at its end, but React may have
 * taken the dragged card out of the page by then, and then the end is not told to anybody. What is dropped from outside
 * later would vanish. So it is forgotten with the drop, after the page has dealt with that, or as soon as the mouse moves
 * again, which it does not during a drag.
 */
function dragNothing(view: EditorView): void {
  const nothing = { slice: Slice.empty, move: false };
  view.dragging = nothing;
  const page = view.dom.ownerDocument;
  const first = { capture: true };
  const over = () => {
    page.removeEventListener('drop', dropped, first);
    page.removeEventListener('pointermove', over, first);
    if (view.dragging === nothing) view.dragging = null;
  };
  const dropped = () => setTimeout(over);
  page.addEventListener('drop', dropped, first);
  page.addEventListener('pointermove', over, first);
}
