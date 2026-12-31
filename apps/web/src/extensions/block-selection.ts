import { Extension } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { NodeSelection, Plugin, PluginKey, TextSelection } from '@tiptap/pm/state';
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view';
import {
  clampBlockIndex,
  clampBlockSelection,
  createBlockSelection,
  duplicatedBlockRange,
  extendBlockSelection,
  moveBlockSelection,
  normalizeBlockRange,
  type BlockSelectionRange,
} from '@jotbury/shared';

interface BlockSelectionMeta {
  range: BlockSelectionRange | null;
}

export const blockSelectionPluginKey = new PluginKey<BlockSelectionRange | null>('blockSelection');

const OPEN_MENU_SELECTOR =
  '.slash-menu, .page-picker, .context-menu, .edit2-block-menu, .bubble-toolbar, .bubble-link-card';

function getTopLevelBlockOffsets(
  doc: PmNode,
  index: number,
): { from: number; to: number; node: PmNode } | null {
  if (index < 0 || index >= doc.childCount) return null;
  let offset = 0;
  for (let i = 0; i < index; i++) {
    offset += doc.child(i).nodeSize;
  }
  const node = doc.child(index);
  return { from: offset, to: offset + node.nodeSize, node };
}

function collapseToEndOfSelection(
  view: EditorView,
  range: BlockSelectionRange,
  blockCount: number,
): void {
  const norm = normalizeBlockRange(range, blockCount);
  if (!norm) return;
  const endOffsets = getTopLevelBlockOffsets(view.state.doc, norm.end);
  if (!endOffsets) return;
  const targetPos = endOffsets.node.isAtom
    ? endOffsets.to
    : Math.max(endOffsets.from, endOffsets.to - 1);
  const sel = TextSelection.near(view.state.doc.resolve(targetPos), -1);
  view.dispatch(
    view.state.tr
      .setSelection(sel)
      .setMeta(blockSelectionPluginKey, { range: null })
      .scrollIntoView(),
  );
}

function moveOrExtend(
  view: EditorView,
  next: BlockSelectionRange | null,
): boolean {
  if (!next) return false;
  const headOffsets = getTopLevelBlockOffsets(view.state.doc, next.head);
  let tr = view.state.tr.setMeta(blockSelectionPluginKey, { range: next });
  if (headOffsets) {
    const pos = headOffsets.node.isAtom
      ? headOffsets.from
      : Math.max(headOffsets.from, headOffsets.to - 1);
    tr = tr.setSelection(TextSelection.near(view.state.doc.resolve(pos), -1));
  }
  view.dispatch(tr.scrollIntoView());
  return true;
}

export const BlockSelection = Extension.create({
  name: 'blockSelection',

  addProseMirrorPlugins() {
    return [
      new Plugin<BlockSelectionRange | null>({
        key: blockSelectionPluginKey,
        state: {
          init: () => null,
          apply(tr, value, _oldState, newState) {
            const meta = tr.getMeta(blockSelectionPluginKey) as BlockSelectionMeta | undefined;
            if (meta !== undefined) {
              return meta.range ? clampBlockSelection(meta.range, newState.doc.childCount) : null;
            }
            if (value === null) return null;
            if (tr.selectionSet) return null;
            if (tr.docChanged) {
              return clampBlockSelection(value, newState.doc.childCount);
            }
            return value;
          },
        },
        props: {
          decorations(state) {
            const range = blockSelectionPluginKey.getState(state);
            if (!range) return DecorationSet.empty;
            const norm = normalizeBlockRange(range, state.doc.childCount);
            if (!norm) return DecorationSet.empty;
            const decos: Decoration[] = [];
            state.doc.forEach((node, offset, index) => {
              if (index >= norm.start && index <= norm.end) {
                decos.push(
                  Decoration.node(offset, offset + node.nodeSize, {
                    class: 'block-selected',
                  }),
                );
              }
            });
            return DecorationSet.create(state.doc, decos);
          },
          handleKeyDown(view, event) {
            if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || view.composing) {
              return false;
            }
            if (document.querySelector(OPEN_MENU_SELECTOR)) {
              return false;
            }

            const { doc, selection } = view.state;
            const blockCount = doc.childCount;
            const range = blockSelectionPluginKey.getState(view.state) ?? null;

            if (!range) {
              if (
                event.key === 'Escape' &&
                !event.shiftKey &&
                !event.metaKey &&
                !event.ctrlKey &&
                !event.altKey &&
                blockCount > 0
              ) {
                const idx = clampBlockIndex(selection.$from.index(0), blockCount);
                const next = createBlockSelection(idx, blockCount);
                if (!next) return false;
                view.dispatch(
                  view.state.tr.setMeta(blockSelectionPluginKey, { range: next }),
                );
                return true;
              }
              return false;
            }

            if (
              event.key === 'Escape' &&
              !event.shiftKey &&
              !event.metaKey &&
              !event.ctrlKey &&
              !event.altKey
            ) {
              view.dispatch(
                view.state.tr.setMeta(blockSelectionPluginKey, { range: null }),
              );
              return true;
            }

            if (
              (event.key === 'ArrowUp' || event.key === 'ArrowDown') &&
              !event.metaKey &&
              !event.ctrlKey &&
              !event.altKey
            ) {
              const delta = event.key === 'ArrowUp' ? -1 : 1;
              const next = event.shiftKey
                ? extendBlockSelection(range, delta, blockCount)
                : moveBlockSelection(range, delta, blockCount);
              return moveOrExtend(view, next);
            }

            if (
              (event.key === 'Backspace' || event.key === 'Delete') &&
              !event.shiftKey &&
              !event.metaKey &&
              !event.ctrlKey &&
              !event.altKey
            ) {
              if (!view.editable) return true;
              const norm = normalizeBlockRange(range, blockCount);
              if (!norm) return true;
              const startOffsets = getTopLevelBlockOffsets(doc, norm.start);
              const endOffsets = getTopLevelBlockOffsets(doc, norm.end);
              if (!startOffsets || !endOffsets) return true;

              const tr = view.state.tr;
              if (norm.start === 0 && norm.end === blockCount - 1) {
                const para = doc.type.schema.nodes.paragraph?.create();
                if (para) {
                  tr.replaceWith(0, doc.content.size, para);
                  if (tr.doc.content.size >= 1) {
                    tr.setSelection(TextSelection.near(tr.doc.resolve(1)));
                  }
                }
              } else {
                tr.delete(startOffsets.from, endOffsets.to);
                const pos = Math.min(startOffsets.from, tr.doc.content.size);
                tr.setSelection(TextSelection.near(tr.doc.resolve(pos)));
              }
              tr.setMeta(blockSelectionPluginKey, { range: null });
              view.dispatch(tr.scrollIntoView());
              return true;
            }

            if (
              (event.metaKey || event.ctrlKey) &&
              !event.altKey &&
              !event.shiftKey &&
              event.key.toLowerCase() === 'd'
            ) {
              event.preventDefault();
              if (!view.editable) return true;
              const norm = normalizeBlockRange(range, blockCount);
              if (!norm) return true;
              const endOffsets = getTopLevelBlockOffsets(doc, norm.end);
              if (!endOffsets) return true;
              const copies: PmNode[] = [];
              for (let i = norm.start; i <= norm.end; i++) {
                const child = doc.child(i);
                copies.push(child.type.create(child.attrs, child.content, child.marks));
              }
              const nextRange = duplicatedBlockRange(range, blockCount);
              view.dispatch(
                view.state.tr
                  .insert(endOffsets.to, copies)
                  .setMeta(blockSelectionPluginKey, { range: nextRange })
                  .scrollIntoView(),
              );
              return true;
            }

            if (
              (event.metaKey || event.ctrlKey) &&
              !event.altKey &&
              !event.shiftKey &&
              event.key.toLowerCase() === 'c'
            ) {
              const norm = normalizeBlockRange(range, blockCount);
              if (!norm) return false;
              const startOffsets = getTopLevelBlockOffsets(doc, norm.start);
              const endOffsets = getTopLevelBlockOffsets(doc, norm.end);
              if (!startOffsets || !endOffsets) return false;
              const sel =
                norm.start === norm.end && startOffsets.node.isAtom
                  ? NodeSelection.create(doc, startOffsets.from)
                  : TextSelection.between(
                      doc.resolve(startOffsets.from),
                      doc.resolve(endOffsets.to),
                    );
              view.dispatch(
                view.state.tr
                  .setSelection(sel)
                  .setMeta(blockSelectionPluginKey, { range }),
              );
              return false;
            }

            if (
              event.key === 'Enter' &&
              !event.shiftKey &&
              !event.metaKey &&
              !event.ctrlKey &&
              !event.altKey
            ) {
              collapseToEndOfSelection(view, range, blockCount);
              return true;
            }

            if (
              !event.metaKey &&
              !event.ctrlKey &&
              !event.altKey &&
              event.key.length === 1
            ) {
              if (!view.editable) return false;
              collapseToEndOfSelection(view, range, blockCount);
              return false;
            }

            return false;
          },
        },
      }),
    ];
  },
});
