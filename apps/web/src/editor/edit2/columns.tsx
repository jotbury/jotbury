import { Node, mergeAttributes } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import type { Editor } from '@tiptap/core';
import { MAX_STORED_COLUMNS, MIN_COLUMNS, columnDropPlan, type ColumnCount } from '@jotbury/shared';
import { placeBlock } from '../../extensions/replace-block.ts';

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    columnList: {
      insertColumns: (count: ColumnCount) => ReturnType;
    };
  }
}

export const Column = Node.create({
  name: 'column',
  content: 'block+',
  defining: true,
  isolating: true,

  parseHTML() {
    return [{ tag: 'div[data-type="column"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      'div',
      mergeAttributes(HTMLAttributes, { 'data-type': 'column', class: 'edit2-column' }),
      0,
    ];
  },
});

const columnDropKey = new PluginKey('edit2ColumnDrop');

type DropEdge = {
  targetPos: number;
  side: 'left' | 'right';
  rect: DOMRect;
};

let activeIndicatorEl: HTMLDivElement | null = null;
let currentEdge: DropEdge | null = null;

function clearDropIndicator() {
  currentEdge = null;
  if (activeIndicatorEl) {
    activeIndicatorEl.style.display = 'none';
  }
}

function showDropIndicator(edge: DropEdge) {
  currentEdge = edge;
  if (!activeIndicatorEl) {
    activeIndicatorEl = document.createElement('div');
    activeIndicatorEl.className = 'edit2-col-drop-indicator';
    document.body.appendChild(activeIndicatorEl);
  }
  const left = edge.side === 'left' ? edge.rect.left - 2 : edge.rect.right - 2;
  activeIndicatorEl.style.display = 'block';
  activeIndicatorEl.style.left = `${left}px`;
  activeIndicatorEl.style.top = `${edge.rect.top}px`;
  activeIndicatorEl.style.height = `${edge.rect.height}px`;
}

function findTopLevelTargetEdge(view: EditorView, clientX: number, clientY: number): DropEdge | null {
  const posInfo = view.posAtCoords({ left: clientX, top: clientY });
  if (!posInfo) return null;
  const $pos = view.state.doc.resolve(posInfo.pos);
  if ($pos.depth < 1) return null;
  const topPos = $pos.before(1);
  const dom = view.nodeDOM(topPos);
  if (!(dom instanceof HTMLElement)) return null;
  const rect = dom.getBoundingClientRect();
  const edgeThreshold = 28;
  if (clientX - rect.left <= edgeThreshold) {
    return { targetPos: topPos, side: 'left', rect };
  }
  if (rect.right - clientX <= edgeThreshold) {
    return { targetPos: topPos, side: 'right', rect };
  }
  return null;
}

export function deleteColumnAt(editor: Editor, colPos: number): boolean {
  const { state, view } = editor;
  const $pos = state.doc.resolve(colPos + 1);
  let listDepth = -1;
  let colDepth = -1;
  for (let d = $pos.depth; d >= 1; d--) {
    if ($pos.node(d).type.name === 'column' && colDepth === -1) colDepth = d;
    if ($pos.node(d).type.name === 'columnList') {
      listDepth = d;
      break;
    }
  }
  if (listDepth === -1 || colDepth === -1) return false;
  const listNode = $pos.node(listDepth);
  const listPos = $pos.before(listDepth);
  const colIndex = $pos.index(listDepth);
  const tr = state.tr;

  if (listNode.childCount <= 2) {
    // Removing a column leaves <= 1 column: unwrap the remaining column's content into top-level blocks
    const remainingCol = listNode.child(colIndex === 0 ? 1 : 0);
    const blocks = [];
    for (let i = 0; i < remainingCol.childCount; i++) {
      blocks.push(remainingCol.child(i));
    }
    tr.replaceWith(listPos, listPos + listNode.nodeSize, blocks);
  } else {
    const start = $pos.before(colDepth);
    const end = $pos.after(colDepth);
    tr.delete(start, end);
  }
  view.dispatch(tr.scrollIntoView());
  return true;
}

export const ColumnList = Node.create({
  name: 'columnList',
  group: 'block',
  // Stored pages keep up to 5 columns (older layouts); new layouts are 2 or 3 (insertColumns, columnDropPlan).
  content: `column{${MIN_COLUMNS},${MAX_STORED_COLUMNS}}`,
  defining: true,

  parseHTML() {
    return [{ tag: 'div[data-type="columnList"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      'div',
      mergeAttributes(HTMLAttributes, { 'data-type': 'columnList', class: 'edit2-column-list' }),
      0,
    ];
  },

  addCommands() {
    return {
      insertColumns:
        (count: ColumnCount) =>
        ({ tr, state, commands }) => {
          const { columnList, column, paragraph } = state.schema.nodes;
          // The cursor goes into the first column; text that was on the line stays, below the columns.
          const columns = Array.from({ length: count }, () => column.create(null, paragraph.create()));
          return placeBlock(tr, commands.clearNodes, () => columnList.create(null, columns), true);
        },
    };
  },

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: columnDropKey,
        props: {
          handleDOMEvents: {
            dragover(view, event) {
              if (!view.editable || !view.dragging) {
                clearDropIndicator();
                return false;
              }
              const edge = findTopLevelTargetEdge(view, event.clientX, event.clientY);
              if (!edge) {
                clearDropIndicator();
                return false;
              }
              const targetNode = view.state.doc.nodeAt(edge.targetPos);
              if (!targetNode || targetNode.type.name === 'column') {
                clearDropIndicator();
                return false;
              }
              event.preventDefault();
              showDropIndicator(edge);
              return true;
            },
            dragleave() {
              clearDropIndicator();
              return false;
            },
            dragend() {
              clearDropIndicator();
              return false;
            },
            drop(view, event) {
              const edge = currentEdge;
              clearDropIndicator();
              if (!edge || !view.editable || !view.dragging) return false;

              const slice = view.dragging.slice;
              if (!slice || slice.content.childCount === 0) return false;

              const draggedNode = slice.content.firstChild;
              if (!draggedNode || draggedNode.type.name === 'columnList' || draggedNode.type.name === 'column') {
                return false;
              }

              const { state } = view;
              const targetNode = state.doc.nodeAt(edge.targetPos);
              if (!targetNode) return false;

              const { columnList, column } = state.schema.nodes;
              if (!columnList || !column) return false;

              event.preventDefault();

              const tr = state.tr;
              const sel = state.selection;
              const dragFrom = sel.from;
              const dragTo = sel.to;

              // Map target position after deleting the dragged selection if move=true
              let mappedTarget = edge.targetPos;
              if (view.dragging.move && dragFrom < dragTo) {
                if (edge.targetPos >= dragFrom && edge.targetPos < dragTo) {
                  return false; // dropped onto itself
                }
                tr.delete(dragFrom, dragTo);
                mappedTarget = tr.mapping.map(edge.targetPos);
              }

              const mappedNode = tr.doc.nodeAt(mappedTarget);
              if (!mappedNode) return false;

              const plan = columnDropPlan(
                mappedNode.type.name === 'columnList' ? mappedNode.childCount : null,
                edge.side,
              );
              if (plan === 'reject') return false;
              if (plan !== 'wrap') {
                const newCol = column.create(null, [draggedNode]);
                const insertPos =
                  plan === 'insert-before' ? mappedTarget + 1 : mappedTarget + mappedNode.nodeSize - 1;
                tr.insert(insertPos, newCol);
              } else {
                const targetCol = column.create(null, [mappedNode]);
                const draggedCol = column.create(null, [draggedNode]);
                const cols = edge.side === 'left' ? [draggedCol, targetCol] : [targetCol, draggedCol];
                const newList = columnList.create(null, cols);
                tr.replaceWith(mappedTarget, mappedTarget + mappedNode.nodeSize, newList);
              }

              view.dispatch(tr.scrollIntoView());
              return true;
            },
          },
        },
      }),
    ];
  },
});
