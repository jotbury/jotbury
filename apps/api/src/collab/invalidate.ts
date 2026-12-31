import type { Prisma } from '@prisma/client';
import { appUserPrisma } from '../db.ts';
import { logError, logWarn } from '../log.ts';

type RoomInvalidator = (pageId: string, reason?: string) => void;
type WorkspaceUserInvalidator = (workspaceId: string, userId: string, reason?: string) => void;
type PageAccessRechecker = (pageId: string) => Promise<void>;
type UserPageRevoker = (pageId: string, userId: string, reason: string) => void;
type UserSocketCloser = (userId: string, reason: string) => void;
type SessionSocketCloser = (sessionId: string, reason: string) => void;

type RoomFlusher = (pageId: string, callerId?: string, onSaved?: () => void) => Promise<void>;
/**
 * none: no live session. saved: one whose edits are all in the doc block. unsaved: edits are missing there. arriving:
 * edits have just been received and are on their way into the session, a matter of milliseconds.
 */
export type LiveState = 'none' | 'saved' | 'arriving' | 'unsaved';
type LiveStateReader = (pageId: string) => LiveState;
type OthersLiveReader = (pageId: string, userId: string) => boolean;
type LastEditsAsker = (pageId: string) => Promise<void> | null;

let roomInvalidator: RoomInvalidator | null = null;
let roomFlusher: RoomFlusher | null = null;
let liveStateReader: LiveStateReader | null = null;
let othersLiveReader: OthersLiveReader | null = null;
let lastEditsAsker: LastEditsAsker | null = null;
let workspaceUserInvalidator: WorkspaceUserInvalidator | null = null;
let pageAccessRechecker: PageAccessRechecker | null = null;
let userPageRevoker: UserPageRevoker | null = null;
let userSocketCloser: UserSocketCloser | null = null;
let sessionSocketCloser: SessionSocketCloser | null = null;
const pendingInvalidations = new WeakMap<object, Set<string>>();

function queuePendingInvalidation(tx: object, pageId: string): void {
  let set = pendingInvalidations.get(tx);
  if (!set) {
    set = new Set();
    pendingInvalidations.set(tx, set);
  }
  set.add(pageId);
}

/**
 * Flush queued in-memory room invalidations AFTER the surrounding transaction commits.
 * Called by `appUserPrisma.$transaction` wrapper in `db.ts`.
 */
export function flushPendingInvalidations(tx: object): void {
  const set = pendingInvalidations.get(tx);
  if (!set) return endReplacing(tx);
  for (const pageId of Array.from(set)) {
    try {
      roomInvalidator?.(pageId, 'external_update');
    } catch {
      logError({ msg: 'collab post-commit invalidation failed', pageId });
      const timer = setTimeout(() => {
        try {
          roomInvalidator?.(pageId, 'external_update');
        } catch {
          logError({ msg: 'collab post-commit invalidation retry failed', pageId });
        }
      }, 1_000);
      timer.unref();
    } finally {
      set.delete(pageId);
    }
  }
  if (set.size === 0) {
    pendingInvalidations.delete(tx);
  }
  endReplacing(tx);
}

/**
 * Drop queued in-memory room invalidations when the surrounding transaction rolls back.
 */
export function dropPendingInvalidations(tx: object): void {
  pendingInvalidations.delete(tx);
  endReplacing(tx);
}

export function registerRoomInvalidator(fn: RoomInvalidator): void {
  roomInvalidator = fn;
}

export function registerRoomFlusher(fn: RoomFlusher): void {
  roomFlusher = fn;
}

export function registerLiveStateReader(fn: LiveStateReader): void {
  liveStateReader = fn;
}

export function registerOthersLiveReader(fn: OthersLiveReader): void {
  othersLiveReader = fn;
}

export function registerLastEditsAsker(fn: LastEditsAsker): void {
  lastEditsAsker = fn;
}

export function liveState(pageId: string): LiveState {
  return liveStateReader?.(pageId) ?? 'none';
}

/** A page's live edits could not be written to the doc block, so a share action that would discard them is refused. */
export class CollabFlushError extends Error {
  readonly statusCode = 409;
  constructor(cause?: unknown) {
    super('live edits on this page are not saved yet; try again in a moment', { cause });
    this.name = 'CollabFlushError';
  }
}

/** The caller wanted this save only if nobody would have to start over for it, and somebody else is live on the page. */
export class OthersLiveError extends Error {
  readonly statusCode = 412 as const;
  constructor() {
    super('somebody else is editing this page live, so nothing was changed');
    this.name = 'OthersLiveError';
  }
}

/** The request header by which a save says that. A header, because an older server refuses a guest's save with a field it does not know. */
export const wantsOnlyIfAlone = (headers: Record<string, unknown>): boolean => headers['x-only-if-alone'] === '1';

/**
 * For a save with that header, after the caller's permission checks. Before the version is compared, because what the others
 * type raises it all the time; replaceLiveDoc asks again.
 */
export function refuseIfOthersLive(pageId: string, userId: string): void {
  if (othersLiveReader?.(pageId, userId)) throw new OthersLiveError();
}

/** Ends a write from outside the room before it deletes live edits that the doc block does not have yet. */
class UnsavedLiveEditsError extends Error {
  readonly pageIds: readonly string[];
  readonly callerId: string | undefined;
  /** Edits were asked for: until then they are on their way. */
  readonly asked: Promise<void> | undefined;
  constructor(pageIds: readonly string[], callerId?: string, asked?: Promise<void>) {
    super('the page has live edits that are not saved yet');
    this.pageIds = pageIds;
    this.callerId = callerId;
    this.asked = asked;
  }
}

/** The live edits a write would have deleted could not be saved first, so the write was not made. */
export class LiveEditsNotSavedError extends Error {
  readonly statusCode = 503;
  constructor() {
    super('live edits on this page could not be saved yet, so nothing was changed; try again in a moment');
    this.name = 'LiveEditsNotSavedError';
  }
}

/** A write from outside that is under way and replaces the document of these pages. */
interface Replacement {
  pages: Set<string>;
  /** Their live edits were saved right before, and the session has taken in nothing since. */
  saved: boolean;
  ended: Promise<void>;
  end: () => void;
}
/** By transaction, from replaceLiveDoc until the rooms are closed or the write is undone; and by retry, see below. */
const replacing = new Map<object, Replacement>();

function startReplacing(key: object, pageId: string, saved: boolean): void {
  let r = replacing.get(key);
  if (!r) {
    let end = (): void => undefined;
    const ended = new Promise<void>((resolve) => (end = resolve));
    r = { pages: new Set(), saved, ended, end };
    replacing.set(key, r);
  }
  r.pages.add(pageId);
}

function endReplacing(key: object): void {
  replacing.get(key)?.end();
  replacing.delete(key);
}

/**
 * The end of a write from outside that is just replacing the page's document, if there is one. The room takes in no edit
 * before it (rooms.ts applyBatch), so nobody is shown words that go with the old document: their senders still have them
 * and are told to reload, or, if the write is undone, they are taken in then.
 */
export function replacementEnd(pageId: string): Promise<void> | undefined {
  for (const r of replacing.values()) if (r.pages.has(pageId)) return r.ended;
  return undefined;
}

const MAX_WRITE_TRIES = 6;
/** With several people typing, the next edit is there before the write is. After this many tries the session waits, too. */
const TRIES_BEFORE_HOLDING = 2;

/**
 * Runs a transaction (db.ts wraps every one). When it ends because the page it replaces has unsaved live edits, nothing
 * is written yet: the edits are saved to the doc block, and the transaction runs again and meets the newer version (409,
 * or for a write without a version check the live text stays in the page history). So the edits are saved only for a
 * caller whose write passed its own permission checks, and never while that write holds locks.
 */
export async function savingLiveEditsFirst<T>(run: () => Promise<T>): Promise<T> {
  const hold = {};
  try {
    for (let tries = 1; ; tries += 1) {
      try {
        return await run();
      } catch (err) {
        if (!(err instanceof UnsavedLiveEditsError)) throw err;
        const { pageIds, callerId } = err;
        endReplacing(hold); // saving waits for every write that is under way, so it must not wait for this one
        await err.asked;
        for (const pageId of pageIds) {
          const holding = tries >= TRIES_BEFORE_HOLDING ? () => startReplacing(hold, pageId, true) : undefined;
          const saved = tries < MAX_WRITE_TRIES && (await flushCollabRoom(pageId, callerId, holding).then(() => true, () => false));
          if (!saved) {
            logWarn({ msg: 'write refused, live edits not saved', pageId, tries });
            throw new LiveEditsNotSavedError();
          }
        }
      }
    }
  } finally {
    endReplacing(hold);
  }
}

/** Whether the live session holds anything the doc block does not have, down to the last edit received. */
export function hasLiveEdits(pageId: string): boolean {
  const state = liveState(pageId);
  return state === 'unsaved' || state === 'arriving';
}

/**
 * Looks at the live session and marks the page as being replaced in one synchronous step: with an await in between, an edit
 * could be accepted that neither notices. A write that has to start again marks nothing, so while an edit waits no further
 * write gets in front of it, however many there are.
 *
 * On its own it is for a change that ends the right to write the page (a lock, a move to private): what was typed before is
 * saved first, and what arrives until the commit waits and is then checked against the new rights. The live session goes on.
 * Of several pages, all that are open are saved when one has something to save: one after the other they would use up the
 * tries, and each time the others would no longer wait. `mustBeSaved: false` only makes the later ones wait: for a change
 * that leaves the page's content alone and must not depend on whether the earlier ones can be saved.
 */
export function guardLiveEdits(tx: object, pages: string | readonly string[], callerId?: string, mustBeSaved = true): void {
  const pageIds = [pages].flat();
  const unsaved = (pageId: string): boolean => {
    const savedJustNow = [...replacing.values()].some((r) => r.saved && r.pages.has(pageId));
    return savedJustNow ? liveState(pageId) === 'unsaved' : hasLiveEdits(pageId);
  };
  if (mustBeSaved && pageIds.some(unsaved)) throw new UnsavedLiveEditsError(pageIds.filter((id) => liveState(id) !== 'none'), callerId);
  for (const pageId of pageIds) startReplacing(tx, pageId, false);
}

/**
 * For a change that ends the right to write the page, once, before its guardLiveEdits: ends the transaction when somebody
 * who may write is on the page. Then nothing is held in the database while everybody is asked for the last letters they
 * have typed (rooms.ts askForLastEdits), those are saved, and the transaction runs again.
 */
export function lastEditsFirst(pages: string | readonly string[], callerId?: string): void {
  const asked = [pages].flat().flatMap((pageId) => {
    const answers = lastEditsAsker?.(pageId);
    return answers ? [{ pageId, answers }] : [];
  });
  if (asked.length === 0) return;
  const all = Promise.all(asked.map((a) => a.answers)).then(() => undefined);
  throw new UnsavedLiveEditsError(asked.map((a) => a.pageId), callerId, all);
}

/**
 * For every write of a page's `doc` block from outside its live session (block API, REST v1, MCP, history restore,
 * connections, delete, type change): deletes the stored Y state and has the room reload after the commit, but never
 * loses live edits the block does not have yet. Those end the transaction, and savingLiveEditsFirst saves them.
 *
 * Call it after the caller's permission checks, as early as the locks allow (doc lock, page locks, then this) and before
 * the write: from here until the commit the page's live session takes in nothing (replacementEnd).
 * `guest`: the caller writes through a guest grant, which the write itself has checked; collab_delete_ydoc, which checks
 * the caller's right to write the page, knows members only.
 * `onlyIfAlone`: refused when somebody else is live, in the same step after which the session takes in nothing.
 */
export async function replaceLiveDoc(pageId: string, tx: Prisma.TransactionClient, opts: { guest?: boolean; onlyIfAlone?: boolean } = {}): Promise<void> {
  const remove = opts.guest ? 'collab_system_delete_ydoc' : 'collab_delete_ydoc';
  const [{ caller }] = await tx.$queryRawUnsafe<[{ caller: string }]>(
    `SELECT public.${remove}($1)::text, current_setting('app.user_id', true) AS caller`,
    pageId,
  );
  queuePendingInvalidation(tx, pageId);
  if (opts.onlyIfAlone) refuseIfOthersLive(pageId, caller);
  guardLiveEdits(tx, pageId, caller);
}

/**
 * Guests: write the page's accepted live edits to the doc block before a first grant or invite rebuilds the stored Y
 * state from it (rooms.ts flushRoomState). Throws CollabFlushError when they cannot be written. `callerId`: who needs it,
 * and has been found to have the right to write the page. `onSaved` runs when they are written, before the session takes in
 * the next edit.
 */
export async function flushCollabRoom(pageId: string, callerId?: string, onSaved?: () => void): Promise<void> {
  await roomFlusher?.(pageId, callerId, onSaved);
}

export function registerPermissionInvalidators(fns: {
  onWorkspaceUserChange: WorkspaceUserInvalidator;
  onPageAccessChange: PageAccessRechecker;
}): void {
  workspaceUserInvalidator = fns.onWorkspaceUserChange;
  pageAccessRechecker = fns.onPageAccessChange;
}

/**
 * Invalidate any persisted Yjs state and active collab room for `pageId`. Live edits the doc block does not have are
 * dropped on purpose: a first guest share uses this after its own flush, so that a page link accepted in between does
 * not reach a page a guest can now read. A write of the document uses replaceLiveDoc.
 */
export async function invalidateCollab(
  pageId: string,
  tx?: Prisma.TransactionClient,
): Promise<void> {
  if (tx) {
    await tx.$executeRawUnsafe(`SELECT public.collab_delete_ydoc($1)`, pageId);
    queuePendingInvalidation(tx, pageId);
    return;
  }
  roomInvalidator?.(pageId, 'external_update');
}

/**
 * Invalidate persisted Yjs state and active collab room for a public share token.
 * Safe to call without an authenticated user identity. In a transaction it guards live edits like replaceLiveDoc.
 */
export async function invalidateCollabForShare(
  token: string,
  tx?: Prisma.TransactionClient,
): Promise<void> {
  const client = tx ?? appUserPrisma;
  const rows = await client.$queryRawUnsafe<{ page_id: string | null }[]>(
    `SELECT public.collab_invalidate_ydoc_for_share($1) AS page_id`,
    token,
  );
  const pageId = rows[0]?.page_id;
  if (pageId) {
    if (tx) {
      queuePendingInvalidation(tx, pageId);
      guardLiveEdits(tx, pageId);
    } else {
      roomInvalidator?.(pageId, 'external_update');
    }
  }
}

export function invalidateCollabForUserInWorkspace(
  workspaceId: string,
  userId: string,
  reason = 'access_changed',
): void {
  workspaceUserInvalidator?.(workspaceId, userId, reason);
}

export async function recheckCollabPageAccess(pageId: string): Promise<void> {
  if (pageAccessRechecker) {
    await pageAccessRechecker(pageId);
  }
}

export function registerUserPageRevoker(fn: UserPageRevoker): void {
  userPageRevoker = fn;
}

export function registerUserSocketCloser(fn: UserSocketCloser): void {
  userSocketCloser = fn;
}

export function registerSessionSocketCloser(fn: SessionSocketCloser): void {
  sessionSocketCloser = fn;
}

/**
 * Pen test 2026-11-29 L2: after a credential change (password change/reset, admin disable/delete) has COMMITTED,
 * synchronously close every collab socket the user holds in every open room. Wired from rooms.ts (which owns the
 * room map) to avoid an import cycle; a no-op when nothing is registered.
 */
export function closeUserSockets(userId: string, reason: string): void {
  userSocketCloser?.(userId, reason);
}

/**
 * Pen test 2026-11-30 L3: after a logout has COMMITTED, synchronously close every collab socket that belongs to the
 * ended session (in every open room), so a signed-out session cannot keep writing until its next access recheck.
 * Wired from rooms.ts (which owns the room map) to avoid an import cycle; a no-op when nothing is registered.
 */
export function closeSessionSockets(sessionId: string, reason: string): void {
  sessionSocketCloser?.(sessionId, reason);
}

/**
 * Guests (section 10, item 10): after a downgrade or removal has COMMITTED, synchronously hard-close every collab
 * socket the user holds on the affected pages. No revalidation round trip (which could fail open on an error): the
 * socket is closed, and a reconnect goes through the ticket check again.
 */
export function revokeCollabForUserOnPages(userId: string, pageIds: readonly string[], reason = 'access_changed'): void {
  for (const pageId of pageIds) {
    userPageRevoker?.(pageId, userId, reason);
  }
}
