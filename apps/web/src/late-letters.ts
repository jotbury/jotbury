import { Transform } from '@tiptap/pm/transform';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as Y from 'yjs';
import { api } from './api.ts';
import { carryInto, isOneOf, LiveTrail, liveJson, type StoredPage } from './editor/collab/live-trail.ts';
import { JotburyCollabProvider } from './editor/collab/provider.ts';
import { missingEdits } from './editor/collab/same-document.ts';
import { withoutLinks } from './editor/refused-links.ts';
import type { Letters } from './editor/type-ahead.ts';
import { keepSaving, type Save } from './late-saves.ts';
import { refusedForGood } from './title-saves.ts';

type Outcome = 'done' | 'changed' | 'read only' | 'not live' | 'not yet';

/** A page that takes longer to go live is tried again. */
const LONGEST_TRY_MS = 10_000;
/** Between two looks whether the words still wait. When the person has opened the page again, it saves them itself. */
const LOOK_MS = 100;
/** Like the answers to a save. After 409 the words wait until the page is opened again, and after 403 nothing can take them. */
const changed = () => Object.assign(new Error('somebody else has changed the page'), { status: 409 });
const readOnly = () => Object.assign(new Error('this person may only read the page now'), { status: 403 });

/**
 * Letters that were typed while a live page was frozen, by a person who went to another page before they could go into the
 * text (type-ahead.ts). The page gets them as soon as it can be reached, as an edit in its live document: a save over REST
 * would make everybody else on the page start over. Until then they wait like other late saves, and are
 * forgotten when that person logs out, see late-saves.ts.
 */
export function keepLetters(pageId: string, letters: Letters, read: () => Promise<StoredPage>): void {
  const trail = new LiveTrail(letters.before);
  trail.record(letters.after, true);
  const save: Save = async (_closing, isWaiting) => {
    // They may have arrived all the same: what the live document has is stored before this read is answered.
    if (trail.takeover((await read()).doc) === 'stored') return;
    const how = await putIn(pageId, letters, trail, isWaiting);
    if (how === 'changed') throw changed();
    if (how === 'read only') throw readOnly();
    const stored = await read();
    const is = trail.takeover(stored.doc);
    // The live document can be replaced at any moment, also right after it has taken them.
    if (how === 'not yet' || (how === 'done' && is === 'mine')) throw new Error('not stored yet');
    if (how === 'done' || is === 'stored') return;
    // Live editing is off, or closed to this person: nobody has to start over for a save.
    if (!isOneOf([letters.before.toJSON()], stored.doc, letters.after.type.schema)) throw changed();
    if (!isWaiting()) return;
    const content = JSON.stringify(trail.latest.toJSON());
    await (stored.id ? api.updateBlock(stored.id, content, stored.version!) : api.createBlock(pageId, 'doc', content));
  };
  const saveOrSay: Save = async (closing, isWaiting) => {
    try {
      await save(closing, isWaiting);
    } catch (error) {
      if (refusedForGood(error)) console.warn('letters typed while the page got a new document are not stored', error);
      throw error;
    }
  };
  keepSaving(pageId, saveOrSay, { trail, goOnFrom: () => [] });
}

/** Joins the live page without showing it, and puts the letters in. 'done': the server has said that it has them. */
async function putIn(pageId: string, { before, typedIn }: Letters, trail: LiveTrail, wanted: () => boolean): Promise<Outcome> {
  const { user } = await api.whoAmI();
  if (!wanted()) return 'not yet';
  const doc = new Y.Doc();
  const awareness = new awarenessProtocol.Awareness(doc);
  let end!: (how: Outcome) => void;
  const ended = new Promise<Outcome>((resolve) => (end = resolve));
  const until = (left: number): ReturnType<typeof setTimeout> =>
    setTimeout(() => (left > 0 && wanted() ? (timer = until(left - LOOK_MS)) : end('not yet')), LOOK_MS);
  let timer = until(LONGEST_TRY_MS);
  let may: Outcome | null = null;
  let linksRefused = false;
  /** Why the document is not wanted; null when it has the letters now. */
  const refusal = (): Outcome | null => {
    if (may || !wanted()) return may ?? 'not yet';
    // The page still has the document they were typed in: the same edits once more, which cannot come in twice.
    const missing = missingEdits(doc, typedIn, linksRefused);
    if (missing instanceof Uint8Array) Y.applyUpdate(doc, missing);
    if (missing !== 'unsure') return null;
    const isIn = trail.takeover(liveJson(doc)) === 'stored';
    return isIn || carryInto(doc, trail.latest, [before.toJSON()]) instanceof LiveTrail ? null : 'changed';
  };
  const provider = new JotburyCollabProvider({
    pageId,
    doc,
    awareness,
    user: { ...user, color: '' },
    // Also while the page is getting its new document: that one takes them.
    onReadOnlyChange: (isReadOnly, renewing) => (may = isReadOnly ? (renewing ? 'not yet' : 'read only') : null),
    onLinksRefused: (refused) => {
      linksRefused = refused;
      if (refused) trail.record(withoutLinks(new Transform(trail.latest)).doc, true);
    },
    onReload: () => end('not yet'),
    onArrived: () => {
      const why = refusal();
      if (why) end(why);
      return !why;
    },
    onStatusChange: (status) => {
      if (status === 'disabled') end('not live');
      if (status === 'offline') end('not yet');
      if (status === 'connected') void provider.sendAll(pageId).then((has) => end(has ? 'done' : 'not yet'));
    },
  });
  // Nobody sees this person on the page: they have left it.
  awareness.setLocalState(null);
  const how = await ended;
  clearTimeout(timer);
  provider.destroy();
  awareness.destroy();
  doc.destroy();
  return how;
}
