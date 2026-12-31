import { Extension } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { Plugin } from '@tiptap/pm/state';
import { updateYFragment, ySyncPluginKey, type ProsemirrorBinding } from 'y-prosemirror';
import type { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';

// Taking an item out of the middle of a list makes two lists of one. The live document cannot move a block, so y-prosemirror
// keeps one half as it is and writes the other one again as new blocks: the shorter one, or the lower one when both are as
// long. Whoever is writing in that half loses the cursor and the letters that are still on their way, because both belong to
// the old blocks. This keeps the half that somebody else's cursor is in; with others in both, the one with more of them.
// With nobody else in the list, the change is left to y-prosemirror.

/** What y-prosemirror knows about the page: the live document, and what the editor showed for each part of it. */
type Page = Pick<ProsemirrorBinding, 'doc' | 'type' | 'mapping' | 'isOMark'>;
/** A block of the page that is several blocks in the editor now, the first and the last of them with its own first and last rows. */
type Split = { block: Y.XmlElement; parts: readonly PmNode[] };

/** What writes the split that the editor made into the page, or null when there is none or nobody else's place to keep. */
export function keepPlaces(page: Page, next: PmNode, awareness: Awareness): (() => void) | null {
  if (awareness.getStates().size < 2) return null;
  const split = findSplit(page, next);
  if (!split) return null;
  const { block, parts } = split;
  const last = parts.length - 1;
  const rows = othersIn(block, page.doc, awareness);
  const above = rows.filter((row) => row < parts[0].childCount).length;
  const below = rows.filter((row) => row >= block.length - parts[last].childCount).length;
  if (above === below) return null;

  const kept = below > above ? last : 0;
  return () => {
    const parent = block.parent as Y.XmlFragment;
    const at = parent.toArray().indexOf(block);
    block.delete(kept === 0 ? parts[0].childCount : 0, block.length - parts[kept].childCount);
    const written = parts.map((part, i) => (i === kept ? block : new Y.XmlElement(part.type.name)));
    parent.insert(at + 1, written.slice(kept + 1));
    parent.insert(at, written.slice(0, kept));
    written.forEach((part, i) => updateYFragment(page.doc, part, parts[i], page));
  };
}

function findSplit({ type, mapping }: Page, next: PmNode): Split | null {
  let inside: Y.XmlFragment = type;
  let now = next;
  for (;;) {
    const before = inside.toArray();
    const same = (old: number, i: number) => (mapping.get(before[old]) as PmNode | undefined)?.eq(now.child(i)) === true;
    const least = Math.min(before.length, now.childCount);
    let start = 0;
    while (start < least && same(start, start)) start++;
    let end = 0;
    while (start + end < least && same(before.length - 1 - end, now.childCount - 1 - end)) end++;
    if (before.length - start - end !== 1) return null;

    const block = before[start] as Y.XmlElement;
    const parts = now.children.slice(start, now.childCount - end);
    const [first, last] = [parts[0], parts[parts.length - 1]];
    if (first?.type.name !== block.nodeName || last.type.name !== block.nodeName || first.isTextblock) return null;
    if (parts.length > 1) {
      const rows = (mapping.get(block) as PmNode | undefined)?.children ?? [];
      const isKept = first.children.every((row, i) => rows[i]?.eq(row)) && last.children.every((row, i) => rows[rows.length - last.childCount + i]?.eq(row));
      return isKept ? { block, parts } : null;
    }
    inside = block;
    now = first;
  }
}

/** The rows of `block` that other people's cursors are in. */
function othersIn(block: Y.XmlElement, doc: Y.Doc, awareness: Awareness): number[] {
  const rows = block.toArray();
  const found: number[] = [];
  for (const [client, state] of awareness.getStates()) {
    if (client === awareness.clientID) continue;
    let part = cursorIn(state.cursor, doc);
    while (part && part.parent !== block) part = part.parent;
    if (part) found.push(rows.indexOf(part as Y.XmlElement));
  }
  return found;
}

/** The text that a cursor is in. Others send the cursor, so it may be anything: one that cannot be read is in no text. */
function cursorIn(cursor: { head: unknown } | null | undefined, doc: Y.Doc): Y.AbstractType<unknown> | null {
  try {
    return Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(cursor!.head), doc)!.type;
  } catch {
    return null;
  }
}

/** Has to run before the collaboration extension writes a change into the live document, so it comes first. */
export const KeepPlaces = Extension.create<{ awareness: Awareness | null }>({
  name: 'keepPlaces',
  priority: 1001,
  addOptions: () => ({ awareness: null }),
  addProseMirrorPlugins() {
    const { awareness } = this.options;
    return [
      new Plugin({
        view: () => ({
          update: (view, before) => {
            if (view.state.doc === before.doc) return;
            const { binding, addToHistory } = ySyncPluginKey.getState(view.state) as { binding: ProsemirrorBinding; addToHistory: boolean };
            // A change that has just come from the live document is not written back into it: the lock is taken then.
            binding.mux(() => {
              const write = keepPlaces(binding, view.state.doc, awareness!);
              if (!write) return;
              // All of the change in one go, as y-prosemirror does it, so that it is one step for the others and for the undo.
              binding.doc.transact((transaction) => {
                transaction.meta.set('addToHistory', addToHistory);
                write();
              }, ySyncPluginKey);
            });
          },
        }),
      }),
    ];
  },
});
