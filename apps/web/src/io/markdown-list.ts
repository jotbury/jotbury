import type { JSONContent } from '@tiptap/core';
import { clampTodoIndent } from '@jotbury/shared';

/** An item of a Markdown list; `blocks` is everything in it, already converted. */
export interface MarkdownListItem {
  task: boolean;
  checked: boolean;
  blocks: JSONContent[];
}

/**
 * A Markdown list as editor blocks, with everything that is in it. More than one block where the editor needs that:
 * - Items with a box are to-dos also when the items beside them have none.
 * - A to-do holds lines of text. To-dos inside it come next, indented; any other block inside it follows it.
 * - An item of a bulleted or numbered list starts with a line of text, an empty one when it starts with something else.
 * `start` is the number of the first item, null for a list with bullets.
 */
export function listBlocks(items: MarkdownListItem[], start: number | null): JSONContent[] {
  const out: JSONContent[] = [];
  let open: JSONContent[] = [];
  let openType = '';
  const add = (type: string, item: JSONContent, attrs?: JSONContent['attrs']): void => {
    if (openType !== type) {
      open = [];
      openType = type;
      out.push({ type, ...(attrs ? { attrs } : {}), content: open });
    }
    open.push(item);
  };

  items.forEach(({ task, checked, blocks }, index) => {
    const lines = blocks.findIndex(({ type }) => type !== 'paragraph');
    if (!task) {
      const content = lines === 0 || blocks.length === 0 ? [{ type: 'paragraph', content: [] }, ...blocks] : blocks;
      if (start === null) add('bulletList', { type: 'listItem', content });
      else add('orderedList', { type: 'listItem', content }, { start: start + index });
      return;
    }
    const inside = lines === -1 ? [] : blocks.slice(lines);
    const text = blocks.slice(0, blocks.length - inside.length);
    add('taskList', {
      type: 'taskItem',
      attrs: { checked },
      content: text.flatMap(({ content = [] }, line) => (line === 0 ? content : [{ type: 'hardBreak' }, ...content])),
    });
    for (const block of inside) {
      if (block.type === 'taskList') {
        for (const todo of block.content!) {
          add('taskList', { ...todo, attrs: { ...todo.attrs, indent: clampTodoIndent(Number(todo.attrs!.indent ?? 0) + 1) } });
        }
      } else {
        out.push(block);
        openType = '';
      }
    }
  });
  return out;
}
