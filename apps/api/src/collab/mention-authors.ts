import * as Y from 'yjs';
import type { MentionAuthors } from '../blocks/live-mentions.ts';
import { isUserMentionId } from '../blocks/mentions.ts';

/** The person a struct mentions, when it is the `id` attribute of a mention: setting it is how a mention is made. */
function mentionedBy(struct: Y.AbstractStruct): string | null {
  if (!(struct instanceof Y.Item) || struct.parentSub !== 'id') return null;
  if (!(struct.parent instanceof Y.XmlElement) || struct.parent.nodeName !== 'mention') return null;
  const id: unknown = struct.content.getContent()[0];
  return isUserMentionId(id) ? id.toLowerCase() : null;
}

/**
 * Notes what one sender's update did to the mentions of the page. Called with the transaction that applied the update
 * ('afterTransaction': deleted content is still there), so it goes by what the update really changed, not by what it
 * says. The first to mention somebody counts, unless that was the person themselves: they are not told, so the next is.
 *
 * What others had sent before can come in with this update, when it waited for something in it. So the author of a mention
 * is `authorOf` the Yjs id it is written under, and nobody (null) when that is not known. A deletion names nobody, but it
 * can only have waited for something that was not in the page yet, and to delete that takes nothing out of the page.
 */
export function noteMentionAuthors(tr: Y.Transaction, sender: string, authorOf: (id: number) => string | null, authors: MentionAuthors): void {
  for (const [client, end] of tr.afterState) {
    const start = tr.beforeState.get(client) ?? 0;
    if (start === end) continue;
    const structs = tr.doc.store.clients.get(client)!;
    for (let i = Y.findIndexSS(structs, start); i < structs.length; i++) {
      const id = structs[i].deleted ? null : mentionedBy(structs[i]);
      if (id === null) continue;
      const first = authors.put.get(id);
      if (!first || first === id) authors.put.set(id, authorOf(client));
    }
  }
  Y.iterateDeletedStructs(tr, tr.deleteSet, (struct) => {
    const id = struct.id.clock < (tr.beforeState.get(struct.id.client) ?? 0) ? mentionedBy(struct) : null;
    if (id !== null) authors.took.set(id, sender);
  });
}
