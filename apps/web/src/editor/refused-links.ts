import type { Node as PmNode } from '@tiptap/pm/model';
import type { Transform } from '@tiptap/pm/transform';
import * as Y from 'yjs';

// A page that a guest can reach takes no page links, mentions and databases: the server refuses every edit with one, because
// a guest must not see names and titles of the workspace (the guests design, section 10). The server tells whoever may
// write such a page (collab/provider.ts), and then the editor offers none and makes plain text of what is pasted, see
// storable.ts. One can still get in at the moment when the page gets its first guest. It is taken out again here, wherever
// the text is by then, and nothing else: its name is not put on the page as text, because nobody has decided that a guest may read it.

/** The same as on the server: apps/api/test/collab-editor-schema.test.ts compares the two. */
const LINKS: ReadonlySet<string> = new Set(['pageLink', 'mention', 'databaseView']);
export const isLink = (type: string | undefined): boolean => LINKS.has(type!);

/** Takes `node` out of the text. `words` take the place of one that stands in a line, and an empty line that of any other: a
 *  column, for one, has to have something in it. */
export function takeOut(tr: Transform, node: PmNode, pos: number, words = ''): void {
  const { schema } = node.type;
  const instead = !node.isInline ? schema.nodes.paragraph.create() : words ? schema.text(words, node.marks) : [];
  tr.replaceWith(pos, pos + node.nodeSize, instead);
}

/** Takes all links out of the text of an editor. */
export function withoutLinks<T extends Transform>(tr: T): T {
  const links: Array<[PmNode, number]> = [];
  tr.doc.descendants((node, pos) => void (isLink(node.type.name) && links.push([node, pos])));
  for (const [node, pos] of links.reverse()) takeOut(tr, node, pos);
  return tr;
}

/** The same for a page as it is sent. */
export function pageWithoutLinks(page: string): string {
  return JSON.stringify(JSON.parse(page, (_key, part: { type?: string } | null) => {
    if (Array.isArray(part)) return part.filter((node) => node?.type !== 'mention');
    return part?.type !== 'mention' && isLink(part?.type) ? { type: 'paragraph' } : part;
  }));
}

/** The same in a live document. The texts before and after a mention become one: an editor would show two of them twice. */
export function takeLinksOut(part: Y.XmlFragment): void {
  const inside = part.toArray();
  for (let i = inside.length - 1; i >= 0; i--) {
    const node = inside[i];
    if (!(node instanceof Y.XmlElement)) continue;
    if (!isLink(node.nodeName)) {
      takeLinksOut(node);
      continue;
    }
    part.delete(i, 1);
    if (node.nodeName !== 'mention') {
      part.insert(i, [new Y.XmlElement('paragraph')]);
      continue;
    }
    const [before, after] = [inside[i - 1], part.get(i)];
    if (!(before instanceof Y.XmlText && after instanceof Y.XmlText)) continue;
    before.applyDelta([{ retain: before.length }, ...after.toDelta()]);
    part.delete(i, 1);
  }
}
