// A callout holds text only, as in the editor (apps/web/src/extensions/callout.ts: `inline*`). A callout that came with
// blocks inside (the Notion import wrote every one with a paragraph, and the API takes any JSON) is no callout to the live
// editor, which leaves it out of the page, words and all. So its paragraphs become the lines of its text, and from the
// first block that is no paragraph on everything stands below it, in the same order: what the editor makes of a pasted
// callout too (apps/web/src/pasted-html.ts, textAndRest). A callout that holds text only is given back as it is.

interface Node {
  type?: unknown;
  content?: unknown[];
}

/** What stands in a line of text; everything else is a block. The editor's own list: apps/api/test/callout-lines.test.ts. */
export const INLINE_NODES: ReadonlySet<unknown> = new Set(['text', 'hardBreak', 'mention', 'mathInline']);

const isInline = (node: unknown): boolean => INLINE_NODES.has((node as Node).type);

/** The children as blocks: text beside blocks gets a paragraph of its own, a paragraph with blocks in it is those blocks. */
function asBlocks(children: unknown[]): Node[] {
  const blocks: Node[] = [];
  let line: unknown[] | null = null;
  for (const child of children) {
    if (isInline(child)) {
      if (line) line.push(child);
      else blocks.push({ type: 'paragraph', content: (line = [child]) });
      continue;
    }
    line = null;
    const { type, content } = child as Node;
    if (type === 'paragraph' && content && !content.every(isInline)) blocks.push(...asBlocks(content));
    else blocks.push(child as Node);
  }
  return blocks;
}

/** The blocks of a column layout, one column after the other. A column cannot hold columns: they would be dropped there. */
function withoutColumns(block: Node): Node[] {
  return block.type === 'columnList' || block.type === 'column' ? ((block.content ?? []) as Node[]).flatMap(withoutColumns) : [block];
}

/**
 * A callout with blocks inside as a callout with lines, and the blocks that then stand below it in `parent`, the type of
 * the node that holds them. Any other node: itself.
 */
export function splitCallout(node: unknown, parent: unknown): unknown[] {
  const { type, content, ...callout } = node as Node;
  if (type !== 'callout' || !Array.isArray(content) || content.every(isInline)) return [node];
  const blocks = asBlocks(content);
  const end = blocks.findIndex((block) => block.type !== 'paragraph');
  const lines = (end < 0 ? blocks : blocks.slice(0, end)).map((block) => block.content ?? []);
  const below = end < 0 ? [] : blocks.slice(end);
  // An empty line at the start or the end would be a stray line break; between two lines it is an empty line.
  while (lines[0]?.length === 0) lines.shift();
  while (lines[lines.length - 1]?.length === 0) lines.pop();
  const text = lines.flatMap((line, i) => (i === 0 ? line : [{ type: 'hardBreak' }, ...line]));
  return [
    { type, ...callout, ...(text.length > 0 ? { content: text } : {}) },
    ...(parent === 'column' ? below.flatMap(withoutColumns) : below),
  ];
}

/** A whole document, or a part of it, with every callout in it split. The caller has checked how deep it is. */
export function splitCallouts<T>(node: T): T {
  const { type, content } = node as Node;
  if (!Array.isArray(content)) return node;
  return { ...node, content: content.flatMap((child) => splitCallout(splitCallouts(child), type)) };
}
