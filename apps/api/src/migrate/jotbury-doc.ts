// What stands on a page of Jotbury at this moment, for the importer: it runs beside the server, as a program of its own, and
// cannot ask it what somebody is typing.
import crypto from 'node:crypto';
import * as Y from 'yjs';
import { withIdentity } from '../middleware/auth.ts';
import { blockAsSeeded } from '../collab/rooms.ts';
import { validateYDoc } from '../collab/validate.ts';

/**
 * The id a page, row or database of Notion gets in Jotbury. It follows from the two ids, so that a run which was stopped after
 * it had made a page and before it had written that down, and even one that has lost its id map, finds the page again and
 * does not make a second one.
 */
export function jotburyIdFor(workspaceId: string, notionId: string): string {
  const h = crypto.createHash('sha256').update(`notion:${workspaceId}:${notionId}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Nothing on it but empty lines: what the editor makes of a page as soon as somebody looks at it. */
export function isBlank(content: string | null | undefined): boolean {
  if (!content) return true;
  const { content: nodes = [] } = JSON.parse(content) as { content?: Array<{ type: string; content?: unknown[] }> };
  return nodes.every((n) => n.type === 'paragraph' && !n.content?.length);
}

export interface JotburyDoc {
  /** The page's document block; null while it has none. */
  id: string | null;
  version: number;
  content: string | null;
  /** Somebody is typing: the live session holds something that the page does not have yet (up to three seconds). */
  unsaved: boolean;
  /** The wide picture at the top of the page. */
  cover: string | null;
}

/** Throws `live_state_unreadable` for a live state that the server does not open either: it shows such a page locked. */
export async function readJotburyDoc(userId: string, pageId: string): Promise<JotburyDoc> {
  const [block, live, page] = await withIdentity(userId, async (tx) => [
    await tx.block.findFirst({
      where: { pageId, type: 'doc', deletedAt: null },
      orderBy: { position: 'asc' },
      select: { id: true, version: true, content: true },
    }),
    (await tx.$queryRaw<Array<{ state: Buffer; doc_block_version: number }>>`SELECT state, doc_block_version FROM public.collab_get_ydoc(${pageId})`).at(0),
    await tx.page.findFirst({ where: { id: pageId }, select: { cover: true } }),
  ] as const);
  const doc = { id: block?.id ?? null, version: block?.version ?? 0, content: block?.content ?? null, cover: page?.cover ?? null };
  // A live state of another version of the page is out of date: the server does not use it either (rooms.ts).
  if (!live || live.doc_block_version !== doc.version) return { ...doc, unsaved: false };
  const typed = readLiveState(live.state);
  const same = typed === doc.content || typed === blockAsSeeded(doc.content) || (isBlank(doc.content) && isBlank(typed));
  return { ...doc, unsaved: !same };
}

function readLiveState(state: Buffer): string {
  const ydoc = new Y.Doc();
  try {
    Y.applyUpdate(ydoc, new Uint8Array(state));
    const { valid, sanitizedJson } = validateYDoc(ydoc);
    if (valid) return sanitizedJson!;
  } catch {
    /* no Yjs state at all: the same answer as for one that is refused */
  } finally {
    ydoc.destroy();
  }
  throw Object.assign(new Error('the live state of the page cannot be read'), { code: 'live_state_unreadable' });
}
