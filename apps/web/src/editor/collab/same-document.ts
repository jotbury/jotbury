import * as Y from 'yjs';
import { messageYjsSyncStep1 } from 'y-protocols/sync';
import * as decoding from 'lib0/decoding';
import { MAX_UPDATE_BYTES, MAX_YDOC_BYTES } from '@jotbury/shared';
import { takeLinksOut } from '../refused-links.ts';

// A page that is saved over REST or restored from its history gets a new live document. A browser that was away while
// that happened still holds the old one, and merging the two puts the text on the page twice. So before a document that
// was live before joins a session again, it is compared with what the server offers there.

/** For what is typed at the same time, here and by others. */
export const ROOM_BYTES = 64 * 1024;

/** Whether the server takes these `edits`. `doc`: the document with them. */
export function serverTakes(edits: Uint8Array, doc: Y.Doc): boolean {
  return edits.byteLength <= MAX_UPDATE_BYTES - ROOM_BYTES && Y.encodeStateAsUpdate(doc).byteLength <= MAX_YDOC_BYTES - ROOM_BYTES;
}

/** For documents that a write from outside has replaced: the state vector of what the server had stored of them by then. */
const storedOf = new WeakMap<Y.Doc, Uint8Array>();

export function noteStored(doc: Y.Doc, stateVector: string): void {
  storedOf.set(doc, Uint8Array.from(atob(stateVector), (c) => c.charCodeAt(0)));
}

/**
 * Whether the server had stored everything in `doc` when it replaced the page: then all of it is in the page history, and
 * nobody has to be asked. A typed word that was not stored is never missed here. A deletion is, because a state vector does
 * not hold deletions: one that was still on its way goes with the page that somebody replaced on purpose.
 */
export function wasStored(doc: Y.Doc): boolean {
  const stored = storedOf.get(doc);
  if (!stored) return false;
  const upTo = Y.decodeStateVector(stored);
  return [...Y.decodeStateVector(Y.encodeStateVector(doc))].every(([author, edits]) => (upTo.get(author) ?? 0) >= edits);
}

/** Pages that are being restored from this window, until the server's word to start over, or a moment after its answer. */
const restoring = new Set<string>();
/** The server's word to start over can be here a little later than its answer to the restore. */
export const RESTORED_MS = 2_000;

/**
 * One for every live page in this window, where one page can be open twice: sends what has been typed on it if it is
 * `pageId`, and is done when the server has that.
 */
export const sendsFirst = new Set<(pageId: string) => Promise<unknown>>();

/** Who clicks on "Restore" has chosen what the page shows then, also in this window, and also right after typing. */
export async function restoringHere<T>(pageId: string, restore: () => Promise<T>): Promise<T> {
  restoring.add(pageId);
  try {
    await Promise.all([...sendsFirst].map((send) => send(pageId)));
    return await restore();
  } finally {
    setTimeout(() => restoring.delete(pageId), RESTORED_MS);
  }
}

export const isRestoredHere = (pageId: string): boolean => restoring.has(pageId);
/** The server's word is here. Says whether it was awaited. */
export const hearsOfRestore = (pageId: string): boolean => restoring.delete(pageId);

/** Everyone who ever wrote in a document. The ids are random, so a new document shares none, whatever its text. */
export type Authors = ReadonlySet<number>;

export function authorsOf(doc: Y.Doc): Authors {
  return new Set(Y.decodeStateVector(Y.encodeStateVector(doc)).keys());
}

/**
 * Whether the server still has the document that this browser was live with. `offered`: the server's first message, which
 * names its authors and how much each has written. `received`: the authors when this browser first joined. `self`: this
 * browser as an author, `sent`: how much of what it wrote it has sent.
 */
export function continuesDocument(offered: Uint8Array | undefined, received: Authors, self: number, sent: number): boolean {
  if (!offered) return false;
  const decoder = decoding.createDecoder(offered);
  decoding.readVarUint(decoder); // the channel: document messages
  if (decoding.readVarUint(decoder) !== messageYjsSyncStep1) return false;
  const server = Y.decodeStateVector(decoding.readVarUint8Array(decoder));
  const own = server.get(self) ?? 0;
  // Somebody else wrote under this browser's id: the server would take its next words for something it has, and drop them.
  if (own > sent) return false;
  if (own > 0) return true;
  // A page that was empty then has nothing to recognise it by: only an empty one is the same for certain.
  if (received.size === 0) return server.size === 0;
  return [...received].some((author) => server.has(author));
}

/**
 * What this browser's `old` document has that the one that `arrived` in its place lacks. 'nothing', or this person's own
 * edits as an update that can be added to `arrived`, or 'unsure': another document, deletions only, edits of others, or more
 * than the server takes.
 * Adding the edits cannot put text on the page twice, because both are the same document. It cannot go on for ever with
 * edits that the server refuses either: once added they belong to an earlier author, so the next time it is 'unsure'.
 * `linksRefused`: the page takes no links (refused-links.ts), so those in the edits are left out. Nobody else can have written one.
 */
export function missingEdits(arrived: Y.Doc, old: Y.Doc, linksRefused = false): 'nothing' | 'unsure' | Uint8Array {
  const known = Y.encodeStateVector(arrived);
  let edits = Y.encodeStateAsUpdate(old, known);
  const both = new Y.Doc();
  Y.applyUpdate(both, Y.encodeStateAsUpdate(arrived));
  let changed = false;
  both.on('update', () => {
    changed = true;
  });
  Y.applyUpdate(both, edits);
  if (linksRefused) {
    both.clientID = old.clientID; // so that these are the same edits when this is asked again, and get on the page once
    both.transact(() => takeLinksOut(both.getXmlFragment('default')));
    edits = Y.encodeStateAsUpdate(both, known);
  }
  const taken = serverTakes(edits, both);
  both.destroy();
  if (!changed) return 'nothing';
  const has = Y.decodeStateVector(known);
  const authors = [...Y.decodeStateVector(Y.encodeStateVector(old))];
  const behind = authors.filter(([author, edit]) => (has.get(author) ?? 0) < edit);
  const sameDocument = authors.some(([author]) => has.has(author));
  return taken && sameDocument && behind.length === 1 && behind[0][0] === old.clientID ? edits : 'unsure';
}
