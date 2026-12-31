import { Node, mergeAttributes } from '@tiptap/core';
import {
  NodeViewContent,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  type NodeViewProps,
} from '@tiptap/react';
import { enterToggle, placeBlock, setToggleOpen } from './replace-block.ts';

// Vendored replacement for @tiptap/extension-details (offline build). A toggle is a
// collapsible section: a title (inline text) and nested blocks that an arrow beside the
// title shows or hides. It is div-based (not the native <details>) so the open state
// lives in the node's `open` attribute and persists with the document. The arrow is a
// button in a React node view; clicking it flips `open` in place, and the title is
// ordinary text to click and type in.

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    toggle: {
      setToggle: () => ReturnType;
    };
  }
}

export const Toggle = Node.create({
  name: 'toggle',
  // Legal block node so JSON inserts (AI output, paste, stored docs) keep it instead of flattening.
  group: 'block',
  content: 'toggleSummary toggleContent',
  defining: true,
  addOptions() {
    return { HTMLAttributes: {} };
  },
  addAttributes() {
    return {
      open: {
        default: true,
        parseHTML: (element) => element.getAttribute('data-open') !== 'false',
        renderHTML: (attributes) => ({
          'data-open': attributes.open ? 'true' : 'false',
        }),
      },
    };
  },
  parseHTML() {
    return [{ tag: 'div[data-type="toggle"]' }];
  },
  renderHTML({ node, HTMLAttributes }) {
    return [
      'div',
      mergeAttributes(HTMLAttributes, {
        'data-type': 'toggle',
        class: 'toggle',
        'data-open': node.attrs.open ? 'true' : 'false',
      }),
      0,
    ];
  },
  addNodeView() {
    return ReactNodeViewRenderer(ToggleView);
  },
  addKeyboardShortcuts() {
    return { Enter: () => this.editor.commands.command(({ tr }) => enterToggle(tr)) };
  },
  addCommands() {
    return {
      // The line holding the cursor becomes the title of a toggle, its text and the cursor included, with one empty line
      // inside the toggle.
      setToggle:
        () =>
        ({ tr, state, commands }) => {
          const { toggle, toggleSummary, toggleContent, paragraph } = state.schema.nodes;
          return placeBlock(tr, commands.clearNodes, (text) =>
            toggle.create(null, [toggleSummary.create(null, text), toggleContent.create(null, paragraph.create())]),
          );
        },
    };
  },
});

export const ToggleSummary = Node.create({
  name: 'toggleSummary',
  content: 'inline*',
  defining: true,
  addOptions() {
    return { HTMLAttributes: {} };
  },
  parseHTML() {
    return [{ tag: 'div.toggle-summary' }];
  },
  renderHTML({ HTMLAttributes }) {
    // Content hole `0` is required so ProseMirror renders inline* children instead of an empty div.
    return ['div', mergeAttributes(HTMLAttributes, { class: 'toggle-summary' }), 0];
  },
});

export const ToggleContent = Node.create({
  name: 'toggleContent',
  content: 'block+',
  addOptions() {
    return { HTMLAttributes: {} };
  },
  parseHTML() {
    return [{ tag: 'div.toggle-content' }];
  },
  renderHTML({ HTMLAttributes }) {
    // Content hole `0` is required so ProseMirror renders block+ children instead of an empty div.
    return ['div', mergeAttributes(HTMLAttributes, { class: 'toggle-content' }), 0];
  },
});

function ToggleView({ node, editor, getPos }: NodeViewProps) {
  const open = node.attrs.open as boolean;
  function onToggle() {
    const pos = getPos();
    if (typeof pos !== 'number') return;
    const { tr } = editor.view.state;
    setToggleOpen(tr, pos, !open);
    editor.view.dispatch(tr);
  }
  // A node view has one place for its content, so the title and the part that folds are both drawn there, by
  // ToggleSummary and ToggleContent above, and the arrow stands beside the title.
  return (
    <NodeViewWrapper className="toggle" data-open={open ? 'true' : 'false'}>
      <button
        type="button"
        className="toggle-chevron"
        contentEditable={false}
        aria-expanded={open}
        aria-label={open ? 'Collapse toggle' : 'Expand toggle'}
        // A mouse click leaves the cursor in the text, as the arrow of a toggle heading does.
        onMouseDown={(e) => e.preventDefault()}
        onClick={onToggle}
      >
        {open ? '▾' : '▸'}
      </button>
      <NodeViewContent />
    </NodeViewWrapper>
  );
}
