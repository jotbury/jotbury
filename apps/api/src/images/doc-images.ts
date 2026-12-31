import { imageCopyKey } from './service.ts';

type DocNode = { type?: unknown; attrs?: { imageId?: unknown }; content?: unknown };

/** Every imageId an image node of a document refers to. */
export function docImageIds(doc: unknown): string[] {
  const out: string[] = [];
  const walk = (node: unknown): void => {
    if (node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    const n = node as DocNode;
    if (n.type === 'image' && typeof n.attrs?.imageId === 'string') out.push(n.attrs.imageId);
    if (Array.isArray(n.content)) n.content.forEach(walk);
  };
  walk(doc);
  return out;
}

/**
 * The document for a copy owned by `pageId`: each image node points at its copy (`copies` is the map returned by
 * copyImagesToPages); an image node with no copy (foreign, unreadable or missing image) is dropped.
 */
export function swapDocImages(node: unknown, copies: ReadonlyMap<string, string>, pageId: string): unknown {
  if (node === null || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map((c) => swapDocImages(c, copies, pageId)).filter((c) => c !== null);
  const n = node as DocNode;
  if (n.type === 'image') {
    const copy = typeof n.attrs?.imageId === 'string' ? copies.get(imageCopyKey(pageId, n.attrs.imageId)) : undefined;
    return copy === undefined ? null : { ...n, attrs: { ...n.attrs, imageId: copy } };
  }
  return Array.isArray(n.content) ? { ...n, content: swapDocImages(n.content, copies, pageId) } : n;
}
