import type { JSONContent } from '@tiptap/core';

/** A version is looked through, not worked on: nothing in it is hidden at first. The arrows still fold on one's own screen. */
function unfolded(node: JSONContent): JSONContent {
  return {
    ...node,
    ...(node.type === 'heading' ? { attrs: { ...node.attrs, open: true } } : {}),
    ...(node.content ? { content: node.content.map(unfolded) } : {}),
  };
}

/**
 * What the version history shows of a stored version: cleaned (`clean` is sanitizeDoc) like every stored document, and
 * with no heading folded. Null, an empty page, for a version that has no document.
 */
export function previewDoc(content: unknown, clean: (doc: JSONContent) => JSONContent | null): JSONContent | null {
  const doc = content && typeof content === 'object' ? clean(content as JSONContent) : null;
  return doc && unfolded(doc);
}
