import { createHash } from 'node:crypto';
import { withIdentity } from '../middleware/auth.ts';
import { logWarn } from '../log.ts';
import { extractUserMentionIds, notifyMentionedUsers, sendDocMentionEmails } from './mentions.ts';

// Mention notifications for a page that is edited live. A REST save makes them inside its own transaction, as the person
// saving. The live save is written by the projector (materializeDocBlock), which acts for nobody, so the notifications
// are two steps around it: what the page mentioned before, and, once the save is committed, who is new. Neither step
// ever throws: a live save must not fail, or be tried again, because of a notification.

/** Who the stored page mentions, before a live save. */
export interface MentionBaseline {
  workspaceId: string;
  mentioned: ReadonlySet<string>;
}

/**
 * Per person mentioned (their id, lower case), who put the mention into the page (null: nobody knows, and nobody is named
 * for it) and who took one out since the last save. Filled by the live room from what each connection really changed (collab/mention-authors.ts).
 */
export interface MentionAuthors {
  put: Map<string, string | null>;
  took: Map<string, string>;
  /**
   * Saves that ended in an error. One of them may be in the page all the same, when only the answer of the database got
   * lost: what the page mentioned before them, and the hashes of their texts, to recognise it by (notifyUnconfirmed).
   */
  unconfirmed?: { before: MentionBaseline; texts: Set<string> };
}

export const noMentionAuthors = (): MentionAuthors => ({ put: new Map(), took: new Map() });

/**
 * The live room saves every few seconds, so a mention that is cut in one save and pasted in a later one looks like a
 * new one. Kept here for that: who took which mention out of which page, and when. A mention the same person puts back
 * within ten minutes (the window the notification rule has too) is the old one, moved. In memory only: after a restart
 * of the server the worst case is one notification too many.
 */
const MOVE_WINDOW_MS = 10 * 60_000;
export const MAX_TAKEN_OUT = 5_000;
const takenOut = new Map<string, number>();

/**
 * The people `after` mentions and `before` did not, without those a person only moved, each with the author: the one
 * `authors` names, else `lastEditor` (who the whole save is attributed to). Without an author nobody is told.
 */
export function newlyMentioned(
  pageId: string,
  before: ReadonlySet<string>,
  after: ReadonlySet<string>,
  authors: MentionAuthors,
  lastEditor: string | null,
): Map<string, string[]> {
  const now = Date.now();
  const key = (author: string | null, id: string) => `${pageId} ${author} ${id}`;
  const added = new Map<string, string[]>();
  for (const id of after) {
    if (before.has(id)) continue;
    const named = authors.put.get(id);
    const author = named === undefined ? lastEditor : named;
    if (author === null) continue;
    const at = takenOut.get(key(author, id));
    takenOut.delete(key(author, id));
    if (at === undefined || now - at >= MOVE_WINDOW_MS) added.set(author, [...(added.get(author) ?? []), id]);
  }
  for (const id of before) {
    if (after.has(id)) continue;
    const taken = key(authors.took.get(id) ?? lastEditor, id);
    takenOut.delete(taken);
    takenOut.set(taken, now);
  }
  // The oldest come first: drop those past the window, and the oldest of too many.
  for (const [oldest, at] of takenOut) {
    if (takenOut.size <= MAX_TAKEN_OUT && now - at < MOVE_WINDOW_MS) break;
    takenOut.delete(oldest);
  }
  return added;
}

/**
 * What the page mentions now, read as the first of `readers` who can read it, just before the save. The save itself is
 * refused when the document is no longer the one it builds on, so a save that succeeds replaced exactly what was read
 * here. Null when the page cannot be read, and then nobody is notified: an unknown past must not make every mention in
 * the page a new one.
 */
export async function mentionsBefore(readers: Iterable<string | null>, pageId: string): Promise<(MentionBaseline & { content?: string | null }) | null> {
  try {
    for (const reader of readers) {
      if (!reader) continue;
      const before = await withIdentity(reader, async (tx) => {
        const page = await tx.page.findFirst({ where: { id: pageId, deletedAt: null }, select: { workspaceId: true } });
        if (!page) return null;
        const stored = await tx.block.findFirst({
          where: { pageId, type: 'doc', deletedAt: null },
          orderBy: { position: 'asc' },
          select: { content: true },
        });
        return { workspaceId: page.workspaceId, mentioned: extractUserMentionIds(stored?.content), content: stored?.content };
      });
      if (before) return before;
    }
  } catch (err) {
    logWarn({ msg: 'live mentions: reading the page failed', pageId, error: String(err) });
  }
  return null;
}

/**
 * Notifies the people a committed live save newly mentions, each as the person who mentioned them, and sends the emails
 * (never waited for). `lastEditor` is null when the save has no known, still allowed author.
 */
export async function notifyLiveMentions(
  pageId: string,
  before: MentionBaseline,
  content: string,
  authors: MentionAuthors,
  lastEditor: string | null,
): Promise<void> {
  const added = newlyMentioned(pageId, before.mentioned, extractUserMentionIds(content), authors, lastEditor);
  for (const [author, mentioned] of added) {
    try {
      const plan = await withIdentity(author, (tx) =>
        notifyMentionedUsers(tx, { workspaceId: before.workspaceId, pageId, actorUserId: author, mentioned }),
      );
      await sendDocMentionEmails(plan);
    } catch (err) {
      logWarn({ msg: 'live mentions: notifying failed', pageId, error: String(err) });
    }
  }
}

const hashOf = (content: string) => createHash('sha256').update(content).digest('hex');

/** Notes a save of `content` that ended in an error, with what the page mentioned before it. */
export function noteUnconfirmed(authors: MentionAuthors, { workspaceId, mentioned }: MentionBaseline, content: string): void {
  authors.unconfirmed ??= { before: { workspaceId, mentioned }, texts: new Set() };
  authors.unconfirmed.texts.add(hashOf(content));
}

/**
 * For edits that cannot be saved because the page is no longer the one they build on: when the page holds the text of an
 * earlier save that ended in an error, that one did reach it, and nobody has been told yet. Anything else in the page was
 * written by somebody else, and that save has seen to the notifications.
 */
export async function notifyUnconfirmed(pageId: string, authors: MentionAuthors, lastEditor: string | null): Promise<void> {
  const { unconfirmed } = authors;
  if (!unconfirmed) return;
  const now = await mentionsBefore(new Set([lastEditor, ...authors.put.values()]), pageId);
  if (!now?.content || !unconfirmed.texts.has(hashOf(now.content))) return;
  delete authors.unconfirmed; // once, however often the edits are tried again
  await notifyLiveMentions(pageId, unconfirmed.before, now.content, authors, lastEditor);
}
