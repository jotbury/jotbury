import { Extension } from '@tiptap/core';
import { Plugin, type Transaction } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { yCursorPluginKey } from 'y-prosemirror';
import type { Awareness } from 'y-protocols/awareness';

// After a click or an arrow key the browser has the new cursor at once, but it tells the editor some milliseconds later. What
// comes from the others in between was drawn with the cursor where the editor knew it, and the browser's was put back there:
// the click was lost without a sign, and what this person typed next went into the line they had left. With one other person
// typing without a pause that happened to about one click in sixty.
// So the editor first takes over what the browser has, and then draws.

/** The awareness says so when a message is about to change the document. */
export const ARRIVING = 'arriving';

/** The editor's own reader of the page: what the browser calls it for a little later. It is not in the library's public types. */
type Reading = EditorView & { domObserver: { flush(): void } };

/**
 * Takes over the browser's cursor, and letters the editor has not read yet. An input method that is writing is left alone.
 * A mouse button that is down is no reason to wait: the library leaves the browser's cursor alone then, but only one it knows.
 */
export function takeOver(view: EditorView): void {
  if (!view.composing) (view as Reading).domObserver.flush();
}

export const KeepCursor = Extension.create<{ awareness: Awareness | null }>({
  name: 'keepCursor',
  addOptions: () => ({ awareness: null }),
  addProseMirrorPlugins() {
    const awareness = this.options.awareness!;
    return [
      new Plugin({
        view: (view) => {
          // The text of the others: it is drawn while its message is read, and by then it is too late to take anything over.
          const arriving = () => takeOver(view);
          awareness.on(ARRIVING, arriving);
          // Their cursors: y-prosemirror draws them in a task of its own.
          const { dispatch } = view;
          view.dispatch = (tr: Transaction) => {
            const cursors: unknown = tr.getMeta(yCursorPluginKey);
            if (cursors) takeOver(view);
            dispatch(cursors ? view.state.tr.setMeta(yCursorPluginKey, cursors) : tr);
          };
          return {
            destroy: () => {
              awareness.off(ARRIVING, arriving);
              view.dispatch = dispatch;
            },
          };
        },
      }),
    ];
  },
});
