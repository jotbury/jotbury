import { useId } from 'react';
import { Node, mergeAttributes } from '@tiptap/core';
import {
  NodeViewContent,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  type NodeViewProps,
} from '@tiptap/react';
import { MAX_TODO_INDENT, clampTodoIndent } from '@jotbury/shared';
import { leaveTaskList, placeBlock } from './replace-block.ts';

// Vendored replacement for @tiptap/extension-task-list + -task-item (the packages
// cannot be installed in the offline build environment). A task list is a ul of
// task items; each item is inline text with a `checked` checkbox. The checkbox is
// a real, interactive input rendered by a React node view (clicking it toggles the
// node's `checked` attribute in place — no selection traversal needed).

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    taskList: {
      setTaskList: () => ReturnType;
    };
  }
}

export const TaskList = Node.create({
  name: 'taskList',
  group: 'block', // without a group a task list is not a legal doc child, so JSON inserts (e.g. AI output) flattened it to text
  content: 'taskItem+',
  addOptions() {
    return { HTMLAttributes: {} };
  },
  parseHTML() {
    // Before the plain <ul> and <li> of the bulleted list (priority 50), which would take these too.
    return [{ tag: 'ul[data-type="taskList"]', priority: 51 }];
  },
  renderHTML({ HTMLAttributes }) {
    return ['ul', mergeAttributes(HTMLAttributes, { 'data-type': 'taskList', class: 'task-list' }), 0];
  },
  addCommands() {
    return {
      // The line holding the cursor becomes a to-do, its text and the cursor included.
      setTaskList:
        () =>
        ({ tr, state, commands }) => {
          const { taskList, taskItem } = state.schema.nodes;
          return placeBlock(tr, commands.clearNodes, (text) => taskList.create(null, taskItem.create(null, text)));
        },
    };
  },
});

export const TaskItem = Node.create({
  name: 'taskItem',
  content: 'inline*',
  defining: true,
  addOptions() {
    return { HTMLAttributes: {} };
  },
  addAttributes() {
    return {
      checked: {
        default: false,
        parseHTML: (element) => element.getAttribute('data-checked') === 'true',
        renderHTML: (attributes) =>
          attributes.checked ? { 'data-checked': 'true' } : {},
      },
      indent: {
        // Not indented is null, never 0: what is not null is written into the live document, and the version before
        // 2026-12-22 opens a page with a 0 in there empty and for reading only.
        default: null,
        parseHTML: (element) => clampTodoIndent(Number.parseInt(element.getAttribute('data-indent') ?? '', 10)) || null,
        renderHTML: (attributes) => {
          const indent = clampTodoIndent(attributes.indent);
          return indent > 0 ? { 'data-indent': String(indent) } : {};
        },
      },
    };
  },
  parseHTML() {
    return [{ tag: 'li[data-type="taskItem"]', priority: 51 }];
  },
  renderHTML({ node, HTMLAttributes }) {
    return [
      'li',
      mergeAttributes(HTMLAttributes, {
        'data-type': 'taskItem',
        class: 'task-item',
        'data-checked': node.attrs.checked ? 'true' : 'false',
      }),
      [
        'div',
        { class: 'task-item-row' },
        ['input', { type: 'checkbox', disabled: true, checked: node.attrs.checked ? true : null }],
        ['span', { class: 'task-item-content' }, 0],
      ],
    ];
  },
  addNodeView() {
    return ReactNodeViewRenderer(TaskItemView);
  },
  addKeyboardShortcuts() {
    const adjustIndent = (delta: 1 | -1) => {
      const { $from } = this.editor.state.selection;
      for (let d = $from.depth; d >= 0; d--) {
        const node = $from.node(d);
        if (node.type.name === 'taskItem') {
          const current = clampTodoIndent(node.attrs.indent);
          const next = Math.max(0, Math.min(MAX_TODO_INDENT, current + delta));
          if (next !== current) {
            this.editor.commands.updateAttributes('taskItem', { indent: next || null });
          }
          return true;
        }
      }
      return false;
    };
    return {
      Tab: () => adjustIndent(1),
      'Shift-Tab': () => adjustIndent(-1),
      Enter: () => this.editor.commands.command(({ tr }) => leaveTaskList(tr)),
    };
  },
});

function TaskItemView({ node, editor, getPos }: NodeViewProps) {
  const textId = useId();
  const boxName = node.content.size > 0 ? { 'aria-labelledby': textId } : { 'aria-label': 'To-do' };
  const checked = node.attrs.checked as boolean;
  const indent = clampTodoIndent(node.attrs.indent);
  function onToggle() {
    const pos = getPos();
    // For whoever may only read, the box does nothing: a tick would be on their own screen only.
    if (!editor.isEditable || typeof pos !== 'number') return;
    const tr = editor.view.state.tr.setNodeMarkup(pos, undefined, {
      ...node.attrs,
      checked: !checked,
    });
    editor.view.dispatch(tr);
  }
  return (
    <NodeViewWrapper
      as="li"
      className="task-item"
      data-checked={checked ? 'true' : 'false'}
      {...(indent > 0 ? { 'data-indent': String(indent) } : {})}
    >
      {/* Not a <label>: a label would hand every click on the text to the box, which ticks it and takes the keyboard
          away from the text. The text still names the box. */}
      <div className="task-item-row">
        <input type="checkbox" checked={checked} onChange={onToggle} {...boxName} />
        <NodeViewContent as="span" id={textId} className="task-item-content" />
      </div>
    </NodeViewWrapper>
  );
}
