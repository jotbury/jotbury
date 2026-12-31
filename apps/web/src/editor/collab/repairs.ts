import { Extension } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { Plugin } from '@tiptap/pm/state';
import { updateYFragment, ySyncPluginKey, type ProsemirrorBinding } from 'y-prosemirror';

// The editor repairs what cannot stay as it is: the rows of a table, for example, are made equally long. When it does so in
// something that has just come out of the live document, somebody else's change or an undo, y-prosemirror cannot write the
// repair into the document at that moment. It wrote it together with the next change, and usually that is the empty one that
// a moved cursor makes. So the repair was a step of the undo that this person never took: it wiped out what they could redo,
// and with nobody else on the page every further Cmd+Z took back only the repair, which came back at once.
// So the repair is written by itself, before anything else at the next occasion, and is no step of the undo.
// What is written that way is the page exactly as it was right after something had arrived. This person's own changes are
// never in it, however soon they follow: y-prosemirror writes them afterwards, as steps of the undo.

/** Has to run before everything else that writes into the live document. */
export const Repairs = Extension.create({
  name: 'repairs',
  priority: 1002,
  addProseMirrorPlugins() {
    /** Its state is the page as it last came out of the live document. */
    const plugin: Plugin<PmNode | null> = new Plugin<PmNode | null>({
      state: {
        init: () => null,
        apply: (tr, arrived) => ((tr.getMeta(ySyncPluginKey) as { isChangeOrigin?: boolean } | undefined)?.isChangeOrigin ? tr.doc : arrived),
      },
      view: () => {
        let repaired: PmNode | null = null;
        return {
          update: ({ state }, before) => {
            const arrived = plugin.getState(state);
            if (arrived !== plugin.getState(before)) {
              repaired = state.doc === arrived ? null : state.doc;
              return;
            }
            if (!repaired) return;
            const { binding } = ySyncPluginKey.getState(state) as { binding: ProsemirrorBinding };
            binding.mux(() => {
              binding.doc.transact((transaction) => {
                transaction.meta.set('addToHistory', false);
                updateYFragment(binding.doc, binding.type, repaired!, binding);
              }, ySyncPluginKey);
              repaired = null;
            });
          },
        };
      },
    });
    return [plugin];
  },
});
