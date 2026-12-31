import { createHmac, randomBytes, randomInt, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { appUserPrisma } from '../db.ts';
import { sessionIsLive } from '../auth/service.ts';
import { withIdentity } from '../middleware/auth.ts';
import { noMentionAuthors, notifyUnconfirmed, type MentionAuthors } from '../blocks/live-mentions.ts';
import { materializeDocBlock, sanitizeDocContent } from '../blocks/service.ts';
import { noteMentionAuthors } from './mention-authors.ts';
import { logError, logWarn } from '../log.ts';
import { checkCollabAccess, mayWriteWhenUnlocked, type CollabAccessResult } from './access.ts';
import { banUserFromCollab, noteCollabRefusal } from './tickets.ts';
import { ownGrowthBreaksLimit, validateYDoc, type ValidationResult } from './validate.ts';
import { recordRejection } from './rejections.ts';
import { docJsonToYDoc } from './seed.ts';
import { normaliseLegacyYDoc } from './legacy.ts';
import { assertUsableUpdate } from './frames.ts';
import { IdOwners } from './id-owners.ts';
import { firstClocks, takeIn } from './take-in.ts';
import { Attempt, PageCost, putTogether, sentBytes, within } from './page-cost.ts';
import { editsLost, keepText, LaterEdits, lateTextKept, pagesWithLateText } from './late-edits.ts';
import { EXTRA_WORK_MS, extraWorkLeft, restFromLive, restingFor } from './work-budget.ts';
import { slowness, TooMuchWork } from './work-limit.ts';
import {
  CollabFlushError,
  registerLastEditsAsker,
  registerLiveStateReader,
  registerOthersLiveReader,
  replacementEnd,
  registerPermissionInvalidators,
  registerRoomFlusher,
  registerRoomInvalidator,
  registerSessionSocketCloser,
  registerUserPageRevoker,
  registerUserSocketCloser,
  type LiveState,
} from './invalidate.ts';
import { docHasGuestUnsafeNodes, GUEST_CLEAN_DOC_MESSAGE } from '../guests/service.ts';
import { guestsEnabled } from '../guests/config.ts';

export const MSG_SYNC = 0;
export const MSG_AWARENESS = 1;

export const MAX_CLIENTS_PER_PAGE = 50;
export const MAX_CLIENTS_PER_USER = 6;
export const MAX_CLIENTS_PER_PROCESS = 500;
export const MAX_YDOC_BYTES = 8 * 1024 * 1024; // 8 MB
export const MAX_UPDATE_BYTES = 4 * 1024 * 1024; // 4 MiB
export const MAX_AWARENESS_BYTES = 2048; // 2 KiB
/** A peer whose unread queue plus the frame about to be sent would exceed this (one full page state plus framing
 *  headroom) is dropped instead of sent more, so the queue never passes it. */
export const MAX_OUTBOUND_BUFFER_BYTES = MAX_YDOC_BYTES + 1024 * 1024;
/** Work budget for naming the sender of a rejected batch: the bytes cloned and decoded across the replays. One sender's
 *  own replay always fits (a document, what the sender has waiting, a batch: 8 MB each). Several senders are judged at
 *  once only if that reads no more than MAX_YDOC_BYTES of page; else the batch is taken apart (handleSyncUpdateBatch). */
const ATTRIBUTION_MAX_BYTES = 3 * MAX_YDOC_BYTES;
/** What may wait in a room for an update that has not arrived, all senders together, as attribution keeps it: a record
 *  per sender, of the waiting content itself and never of the rest of the update that carried it (review 2026-12-21),
 *  measured as it was sent.
 *  Over it, everything that waits is forgotten and asked for again, and only whoever holds the most pays for it
 *  (holdParkedToCap). While a batch is taken in it can be more by that batch, which is no larger than a document. */
export const PARKED_MAX_BYTES_PER_ROOM = MAX_YDOC_BYTES;

export const COLLAB_PALETTE = [
  '#2563eb', // blue
  '#059669', // emerald
  '#d97706', // amber
  '#dc2626', // red
  '#7c3aed', // violet
  '#db2777', // pink
  '#0891b2', // cyan
  '#65a30d', // lime
  '#ea580c', // orange
  '#4f46e5', // indigo
] as const;

const ROOM_IDLE_CLOSE_MS = 30_000;
const MATERIALIZE_DEBOUNCE_MS = 3_000;
/** Without a pause, too, what is typed is written to the page after so long: the page history has only what was written there. */
const MATERIALIZE_MAX_WAIT_MS = 30_000;
const ACCESS_RECHECK_MS = 15_000;
const IDLE_TIMEOUT_MS = 5 * 60_000;
const PING_INTERVAL_MS = 30_000;
const RATE_WINDOW_MS = 10_000;
const MAX_MSGS_PER_WINDOW = 120;
const MAX_BYTES_PER_WINDOW = 8 * 1024 * 1024;
const MAX_MSGS_PER_SECOND = 30;
const MAX_UPDATES_PER_SECOND = 30;
const MAX_ROOM_UPDATES_PER_SECOND = 100;
const MAX_ROOM_SYNC_STEP1_PER_SECOND = 100;
const MAX_ROOM_AWARENESS_PER_SECOND = 200;
const MAX_PENDING_UPDATES = 200;
/** What may wait in one room, in bytes: people who leave during an outage leave theirs behind, and others follow. */
const MAX_PENDING_BYTES = 4 * MAX_YDOC_BYTES;
/** Held updates are put together up to this size: a minute of typing is a few kB, and merging 200 updates made to be
 *  slow takes 0.1 s at 64 kB and 1.4 s at 1 MB. */
const MAX_MERGED_BYTES = 64 * 1024;
const MAX_AWARENESS_MSGS_PER_SECOND = 20;
/** So long an answer may be under way: 4 MB, the largest there is, over a slow line (0.6 Mbit/s). */
const ANSWER_EXPECTED_MS = 60_000;
/** Long enough for what was typed before the browser knew to arrive. */
const RENEWAL_NOTICE_MS = 1_500;
/** ... and this long after that, what a browser sends for the old document is still heard (hearOut). */
const HEAR_OUT_MS = 2_000;
const FLUSH_BASE_BACKOFF_MS = 1_000;
const MAX_MATERIALIZE_BACKOFF_MS = 30_000;
const FLUSH_MAX_RETRY_WINDOW_MS = 5 * 60_000;
const PENDING_PROJECTION_RETRY_MS = 60_000;
/** What waits for another try after it was too much work (setAside): of one person, and on the whole server. */
const MAX_LATER_BYTES = MAX_YDOC_BYTES;
const MAX_ALL_LATER_BYTES = 8 * MAX_YDOC_BYTES;
/** Stopping the server: pages saved side by side. All at once, large pages waited for each other until their database
 *  transactions ran out of time (review 2026-12-22: 13 of 60 pages not written). */
const STOP_PAGES_AT_ONCE = 4;
/** Stopping the server: after this the pages not saved are named, while the step still has time for it (closeAppMs in
 *  shutdown.ts, less the 3 s that connections without an answer can take before it). */
const STOP_SAVE_MS = 10_000;
const STOP_RETRY_MS = 500;
/** Stopping the server: a save that takes longer (somebody else holds the page's lock) gives its place to the next page,
 *  and is waited for beside it. Four large pages side by side take about 1 s each, on a busy machine: with a shorter time
 *  too many would run at once again. */
const STOP_SLOW_MS = 3_000;
const MAX_PENDING_PROJECTIONS = 100;
const DEGRADED_LOG_INTERVAL_MS = 60_000;

export interface CollabSocket {
  readyState: number;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  ping(): void;
  /** ws: bytes queued for the peer but not yet written to the network. */
  readonly bufferedAmount?: number;
  terminate(): void;
  on(event: string, listener: (...args: any[]) => void): void;
  off(event: string, listener: (...args: any[]) => void): void;
}

/** "Send what the server does not have": a sync step 1. */
interface Question {
  askedAt: number;
  /** The answer has arrived, or none will come any more. */
  over: boolean;
  /** Told at that moment. */
  onOver: (() => void) | undefined;
}

interface CollabClient {
  id: string;
  userId: string;
  userName: string;
  colorIndex: number;
  workspaceId: string;
  socket: CollabSocket;
  canWrite: boolean;
  /** Guests: the socket was admitted through a guest grant; awareness it receives carries no member user ids. */
  isGuest: boolean;
  /** Its browser was told last that this page takes no page links or mentions (mayType). */
  linksRefused: boolean;
  /** The account's password fingerprint when the socket joined; see CollabAccessResult.credentialEpoch. */
  credentialEpoch: string | undefined;
  /** credentialCloseSeq when the socket joined. */
  credentialSeq: number;
  /** The session (refresh-token family) the socket's ticket was minted in (pen test 2026-11-30 L3); undefined pre-change. */
  sessionId?: string;
  /** The connection ended by itself while updates of this client were waiting (clientLeft). */
  left?: boolean;
  /** It has been told to pause (setAside). What it sent before it knew that waits with the rest. */
  pausing?: boolean;
  /** Its session has ended (endSession). */
  sessionOver?: boolean;
  removed: boolean;
  /** The last access recheck could not be made (database down): no write until one succeeds, and what this client sends
   *  waits for it. Not a revocation, so accessGeneration stays. */
  accessUnknown: boolean;
  accessGeneration: number;
  /** It was asked for what the server lacks (on joining, or by askForMissing), and some of what it sent still waits. */
  askedForMissing: boolean;
  /** Each sync step 1 sent to it, until what came back has been taken in. A browser answers them in order. */
  questions: Question[];
  /** It has answered the first of them, so it goes on with the live document. A page that comes back does so last. */
  answered: boolean;
  revalidationSeq: number;
  /** Access rechecks under way. */
  rechecks: number;
  serverAwarenessClientId: number;
  boundAwarenessClientId: number | null;
  lastActivityAt: number;
  rateWindowStart: number;
  msgCount: number;
  byteCount: number;
  secWindowStart: number;
  secMsgCount: number;
  secUpdateCount: number;
  secAwarenessCount: number;
  accessTimer: ReturnType<typeof setInterval>;
  pingTimer: ReturnType<typeof setInterval>;
}

interface PendingSyncUpdate {
  client: CollabClient;
  update: Uint8Array;
  accessGeneration: number;
  /** The questions that it answers. */
  answers: Question[];
  /** It was too much work (setAside), and is not in a batch any more. */
  aside?: boolean;
}

interface CollabRoom {
  pageId: string;
  workspaceId: string;
  /** Guests: last known page_has_guest_access; a cache only, re-read before any page link or mention is judged. */
  guestReachable: boolean;
  doc: Y.Doc;
  awareness: awarenessProtocol.Awareness;
  clients: Map<string, CollabClient>;
  /** Clients whose connection is over while updates they had sent still wait (clientLeft). Those count as long as the
   *  access lasts, so whatever ends somebody's access has to look here too (members). */
  leavers: Set<CollabClient>;
  /** People whose connection was over before they had answered, and since when they had been asked (mayStillAnswer). */
  leftAsked: Map<string, number>;
  docBlockVersion: number;
  lastGoodState: Uint8Array | null;
  /** Non-null when the stored content could not be made valid: the room is read-only for everyone. */
  lockedReason: string | null;
  lastEditorId: string | null;
  contributors: Set<string>;
  /** Who mentioned whom since the last save to the doc block, for the notifications that save sends. */
  mentionAuthors: MentionAuthors;
  /** Pen test 2026-12-21 (risk batch), reworked after the review: per sender, the content its accepted updates
   *  left parked in room.doc (structs and deletes waiting for a dependency) and still parked, as one V2 update
   *  (parkedPart). Attribution replays a sender's own parked content with its batch, so a sender cannot park forbidden
   *  content in one batch and supply its dependency in the next without being named. Taken per update from what that
   *  update itself left unintegrated (not from the room's net pending size), merged, pruned of what has integrated
   *  since (whoever's batch integrated it), emptied whenever nothing is parked any more, and held to
   *  PARKED_MAX_BYTES_PER_ROOM (re-review #1). A record outlives its owner's connection (dropping it would let an
   *  owner launder its parked content by leaving). A record never goes without the content it stands for. */
  parkedUpdates: Map<string, Uint8Array>;
  ids: IdOwners;
  cost: PageCost;
  /** The page is about to get a new document (renewSoon): nobody may type, and what arrives waits for renewDocument. */
  renewing: boolean;
  dirtyPersist: boolean;
  dirtyMaterialize: boolean;
  /** The last save that failed did so because the page is locked and nobody here may write it. */
  lockedOut?: boolean;
  degraded: boolean;
  lastDegradedLogAt: number;
  lastRecheckLogAt: number;
  poisoned: boolean;
  oversized: boolean;
  closed: boolean;
  flushAttempt: number;
  secUpdateWindowStart: number;
  secUpdateCount: number;
  secSyncStep1WindowStart: number;
  secSyncStep1Count: number;
  secAwarenessWindowStart: number;
  secAwarenessCount: number;
  pendingUpdateCount: number;
  pendingBatch: PendingSyncUpdate[];
  /** A batch operation is queued, or the timer below will queue one. */
  batchScheduled: boolean;
  /** A batch has left pendingBatch and is not in the document yet. */
  batchRunning: boolean;
  /** Edits that were too much work at that moment, and what came after them from the same senders, until tryLater. Their
   *  senders are among the leavers. */
  later: LaterEdits<PendingSyncUpdate>;
  laterTimer: ReturnType<typeof setTimeout> | null;
  /** Set while edits the server could not store wait at the head of pendingBatch for the next attempt (holdBatch). */
  batchTimer: ReturnType<typeof setTimeout> | null;
  batchAttempt: number;
  batchFailingSince: number;
  materializeTimer: ReturnType<typeof setTimeout> | null;
  /** When the save that materializeTimer waits for has to be made at the latest, however much is typed until then. */
  materializeBy: number;
  idleCloseTimer: ReturnType<typeof setTimeout> | null;
  renewTimer: ReturnType<typeof setTimeout> | null;
  opQueue: Promise<void>;
}

interface PendingProjection {
  pageId: string;
  actorUserId: string | null;
  content: string;
  /** The same document as `content`. */
  state: Uint8Array;
  expectedVersion: number;
  mentionAuthors: MentionAuthors;
  queuedAt: number;
}

const rooms = new Map<string, CollabRoom>();
const roomInitPromises = new Map<string, Promise<CollabRoom>>();
/**
 * Pen test 2026-11-29 L2 follow-up (rounds 2-3): userId -> Date.now() of the last closeUserCollabSockets call.
 * A credential change that commits while a socket is still between its access check and its join finds no
 * client to close; with the guests flag off nothing rechecks until the 15 s access recheck. joinCollabRoom
 * re-checks access BEFORE creating the client for a join within 60 s of such a close, so the window closes
 * at the join.
 */
const recentCredentialClose = new Map<string, number>();
const RECENT_CREDENTIAL_CLOSE_MS = 60_000;
/**
 * Pen test 2026-11-29 L2 follow-up (round 4): userId -> a counter, incremented on every closeUserCollabSockets
 * call. A close that commits DURING a join — including during the join's own pre-publish recheck await, where
 * the recheck's DB read cannot see it (nothing may have changed in the database) — is caught by joinCollabRoom
 * comparing the counter read before its first await with the one right before the client is published. One
 * entry per user whose credentials changed in this process.
 */
const credentialCloseSeq = new Map<string, number>();

/**
 * Pen test 2026-11-30 L3: the per-SESSION mirrors of the two maps above. A logout that commits while a socket is
 * still between its ticket check and its join finds no client to close; joinCollabRoom re-checks session liveness
 * BEFORE creating the client for a join within 60 s of such a close, and compares the session counter (which a
 * close that commits DURING the join moves) right before the client is published.
 */
const recentSessionClose = new Map<string, number>();
const sessionCloseSeq = new Map<string, number>();

function hadRecentCredentialClose(userId: string): boolean {
  const at = recentCredentialClose.get(userId);
  if (at === undefined) return false;
  if (Date.now() - at > RECENT_CREDENTIAL_CLOSE_MS) {
    recentCredentialClose.delete(userId);
    return false;
  }
  return true;
}

function hadRecentSessionClose(sessionId: string): boolean {
  const at = recentSessionClose.get(sessionId);
  if (at === undefined) return false;
  if (Date.now() - at > RECENT_CREDENTIAL_CLOSE_MS) {
    recentSessionClose.delete(sessionId);
    return false;
  }
  return true;
}

/** Test seam (NODE_ENV=test): record a recent session close at an arbitrary time, so the 60 s expiry branch is testable. */
export function setRecentSessionCloseForTest(sessionId: string, atMs: number): void {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('setRecentSessionCloseForTest is only allowed when NODE_ENV=test');
  }
  recentSessionClose.set(sessionId, atMs);
}

/** Test seam (NODE_ENV=test): set (with an arbitrary timestamp) or clear recentCredentialClose entries so the 60 s expiry branch is testable. */
export function setRecentCredentialCloseForTest(userId: string | null, atMs?: number): void {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('setRecentCredentialCloseForTest is only allowed when NODE_ENV=test');
  }
  if (userId === null) {
    recentCredentialClose.clear();
    return;
  }
  recentCredentialClose.set(userId, atMs ?? Date.now());
}
/**
 * Test seam (NODE_ENV=test): the live room for a page, so a test can reach states the protocol guards prevent
 * (persistRoomState's own size cap behind the batch cap, pen-test review round 4).
 */
export function getRoomForTest(
  pageId: string,
): { doc: Y.Doc; dirtyMaterialize: boolean; oversized: boolean; parkedUpdates: ReadonlyMap<string, Uint8Array> } | null {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('getRoomForTest is only allowed when NODE_ENV=test');
  }
  return rooms.get(pageId) ?? null;
}
/** Pages invalidated while their room was still loading: the load is discarded and repeated before publishing. */
const staleRoomInits = new Set<string>();
/** How many times a room load is repeated because it went stale while loading (guests only). */
const MAX_ROOM_LOAD_ATTEMPTS = 3;
/** So many writes from outside, or changes of rights, may get in front of one batch before it is held and tried again. */
const MAX_WAITS_BEFORE_STORE = 10;
const pendingProjections = new Map<string, PendingProjection>();
/** Doc-block writes of an invalidated room's unsaved edits (guests), or of a queued document: the page's next room load waits. */
const writesBeforeLoad = new Set<{ pageId: string; done: Promise<void> }>();
let pendingProjectionTimer: ReturnType<typeof setInterval> | null = null;
const userConnections = new Map<string, Set<CollabClient>>();
const pendingUserConnections = new Map<string, number>();
let totalConnections = 0;
let pendingTotalConnections = 0;
let collabOwnerServer: FastifyInstance['server'] | null = null;

export interface CollabWriterHooks {
  persistYdoc?: (
    pageId: string,
    state: Uint8Array,
    sv: Uint8Array,
    docBlockVersion: number,
  ) => Promise<void>;
  materializeDoc?: (
    actorUserId: string | null,
    pageId: string,
    content: string,
    expectedVersion: number,
  ) => Promise<{ blockId: string | null; version: number; conflict: boolean }>;
  checkAccess?: (userId: string, pageId: string) => Promise<CollabAccessResult>;
  flushBackoffBaseMs?: number;
  flushMaxRetryWindowMs?: number;
  pendingProjectionRetryMs?: number;
  roomIdleCloseMs?: number;
  stopSlowMs?: number;
  /** How often edits that were too much work are looked at, instead of when their sender's minute is over. */
  tryLaterMs?: number;
  /** Instead of HEAR_OUT_MS. */
  hearOutMs?: number;
  /** Overrides MAX_LATER_BYTES and MAX_ALL_LATER_BYTES (cap tests). */
  laterBytes?: { person: number; all: number };
  /** Overrides MATERIALIZE_DEBOUNCE_MS, the pause between an edit and writing it to the page. */
  materializeDebounceMs?: number;
  accessRecheckMs?: number;
  /** Runs after a room's initial state is read and before the room is published (race tests). */
  afterRoomStateLoad?: (pageId: string) => Promise<void>;
  /** Overrides the attribution work budget of a rejected batch (budget tests). */
  attributionBudget?: { maxBytes: number };
  /** Overrides PARKED_MAX_BYTES_PER_ROOM (cap tests). */
  parkedMaxBytesPerRoom?: number;
  /** Runs after a batch passed its last in-memory authorisation check, just before it is written (race tests). */
  beforeBatchPersist?: (pageId: string) => Promise<void>;
  /**
   * Runs when a client's access revalidation has settled (its result applied, or discarded as stale), including the
   * unawaited recheck every client gets right after it joins. Race tests wait on it so a revocation they stage is not
   * observed by a join recheck still in flight (staging gate 2026-11-28).
   */
  afterAccessRevalidation?: (pageId: string, userId: string) => void;
}

let testWriterHooks: CollabWriterHooks | null = null;

export function setCollabWriterForTest(hooks: CollabWriterHooks | null): void {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('setCollabWriterForTest is only allowed when NODE_ENV=test');
  }
  testWriterHooks = hooks;
}

export function acquireCollabRuntime(app: FastifyInstance): void {
  if (
    collabOwnerServer !== null &&
    collabOwnerServer !== app.server &&
    process.env.NODE_ENV !== 'test'
  ) {
    throw new Error(
      'Collab rooms cannot be started twice in the same process (single-process deployment only)',
    );
  }
  collabOwnerServer = app.server;
  slowness(); // found out now, not while somebody waits
}

export function releaseCollabRuntime(app: FastifyInstance): void {
  if (collabOwnerServer === app.server) {
    collabOwnerServer = null;
  }
}

function colorIndexForUser(userId: string): number {
  let hash = 2166136261;
  for (let i = 0; i < userId.length; i++) {
    hash ^= userId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % COLLAB_PALETTE.length;
}

function nextAwarenessClientId(room: CollabRoom): number {
  const used = new Set<number>(room.awareness.getStates().keys());
  for (const c of room.clients.values()) {
    used.add(c.serverAwarenessClientId);
  }
  for (let i = 0; i < 100; i++) {
    const candidate = randomInt(1, 0x7fffffff);
    if (!used.has(candidate) && candidate !== room.doc.clientID) {
      return candidate;
    }
  }
  return randomInt(1, 0x7fffffff);
}

function sendJson(socket: CollabSocket, payload: Record<string, unknown>): void {
  if (socket.readyState !== 1) return;
  try {
    socket.send(JSON.stringify(payload));
  } catch {
    /* ignore closed socket */
  }
}

function sendBinary(socket: CollabSocket, data: Uint8Array): void {
  if (socket.readyState !== 1) return;
  // Audit run-6 (sync-step-1 amplification): a peer that stops reading must not make this one process queue
  // replies without bound. It reconnects and resyncs from its own state if it was merely slow.
  if ((socket.bufferedAmount ?? 0) + data.byteLength > MAX_OUTBOUND_BUFFER_BYTES) {
    socket.terminate();
    return;
  }
  try {
    socket.send(data);
  } catch {
    /* ignore closed socket */
  }
}

function addUserConnection(client: CollabClient): void {
  let set = userConnections.get(client.userId);
  if (!set) {
    set = new Set();
    userConnections.set(client.userId, set);
  }
  set.add(client);
  totalConnections += 1;
}

function removeUserConnection(client: CollabClient): void {
  const set = userConnections.get(client.userId);
  if (set && set.delete(client)) {
    totalConnections = Math.max(0, totalConnections - 1);
    if (set.size === 0) userConnections.delete(client.userId);
  }
}

export function getUserConnectionCount(userId: string): number {
  return (userConnections.get(userId)?.size ?? 0) + (pendingUserConnections.get(userId) ?? 0);
}

export function getRoomClientCount(pageId: string): number {
  return rooms.get(pageId)?.clients.size ?? 0;
}

export function getTotalConnectionCount(): number {
  return totalConnections + pendingTotalConnections;
}

export function tryReservePendingConnection(
  userId: string,
): { ok: true } | { ok: false; reason: string } {
  if (getTotalConnectionCount() >= MAX_CLIENTS_PER_PROCESS) {
    return { ok: false, reason: 'server busy' };
  }
  if (getUserConnectionCount(userId) >= MAX_CLIENTS_PER_USER) {
    return { ok: false, reason: 'too many connections' };
  }
  pendingTotalConnections += 1;
  pendingUserConnections.set(userId, (pendingUserConnections.get(userId) ?? 0) + 1);
  return { ok: true };
}

export function releasePendingConnection(userId: string): void {
  pendingTotalConnections = Math.max(0, pendingTotalConnections - 1);
  const count = pendingUserConnections.get(userId) ?? 0;
  if (count <= 1) {
    pendingUserConnections.delete(userId);
  } else {
    pendingUserConnections.set(userId, count - 1);
  }
}

function clearRoomTimers(room: CollabRoom): void {
  if (room.materializeTimer) {
    clearTimeout(room.materializeTimer);
    room.materializeTimer = null;
  }
  if (room.idleCloseTimer) {
    clearTimeout(room.idleCloseTimer);
    room.idleCloseTimer = null;
  }
  if (room.batchTimer) {
    clearTimeout(room.batchTimer);
    room.batchTimer = null;
  }
  if (room.renewTimer) clearTimeout(room.renewTimer);
  if (room.laterTimer) clearTimeout(room.laterTimer);
  room.laterTimer = null;
}

/** Runs `fn` after everything queued before it. A failure is the caller's to handle; the queue goes on. */
function enqueueRoomOp(room: CollabRoom, fn: () => Promise<void>): Promise<void> {
  const op = room.opQueue.then(fn);
  room.opQueue = op.catch(() => undefined);
  return op;
}

/** Work that nobody waits for (timers, socket events). Its failure is logged: left alone, an unhandled rejection ends
 *  the process, and with it every open page (review 2026-12-22). */
function inBackground(what: string, work: Promise<unknown>, pageId?: string): void {
  work.catch((err: unknown) => logError({ msg: `collab ${what} failed`, pageId, error: String(err) }));
}

/** 1 s after the first failure, doubling up to 30 s. */
function retryDelayMs(attempt: number): number {
  const baseMs = testWriterHooks?.flushBackoffBaseMs ?? FLUSH_BASE_BACKOFF_MS;
  return Math.min(MAX_MATERIALIZE_BACKOFF_MS, baseMs * Math.pow(2, Math.min(attempt - 1, 10)));
}

async function systemPersistYdoc(
  pageId: string,
  state: Uint8Array,
  sv: Uint8Array,
  docBlockVersion: number,
  guestActorIds: string[] = [],
): Promise<void> {
  if (testWriterHooks?.persistYdoc) {
    await testWriterHooks.persistYdoc(pageId, state, sv, docBlockVersion);
    return;
  }
  if (guestActorIds.length > 0) {
    // Guests (review pass 1): a batch carrying a guest's edit is re-authorised in the writing transaction, under the page
    // lock, so an edit that passed the in-memory check just before the guest lost the grant is refused, not stored.
    // An interactive transaction, so the guest flag setting (db.ts) is visible to the grant check.
    await appUserPrisma.$transaction((tx) =>
      tx.$executeRawUnsafe(
        `SELECT public.collab_guest_upsert_ydoc($1::text, $2::bytea, $3::bytea, $4::integer, $5::integer, $6::text[])`,
        pageId,
        Buffer.from(state),
        Buffer.from(sv),
        docBlockVersion,
        state.byteLength,
        guestActorIds,
      ),
    );
    return;
  }
  await appUserPrisma.$executeRawUnsafe(
    `SELECT public.collab_system_upsert_ydoc($1::text, $2::bytea, $3::bytea, $4::integer, $5::integer)`,
    pageId,
    Buffer.from(state),
    Buffer.from(sv),
    docBlockVersion,
    state.byteLength,
  );
}

async function runCheckCollabAccess(userId: string, pageId: string): Promise<CollabAccessResult> {
  if (testWriterHooks?.checkAccess) {
    return testWriterHooks.checkAccess(userId, pageId);
  }
  return checkCollabAccess(userId, pageId);
}

let pendingProjectionFlushInFlight = false;

async function retryPendingProjections(): Promise<void> {
  if (pendingProjectionFlushInFlight) return;
  if (pendingProjections.size === 0) {
    if (pendingProjectionTimer) {
      clearInterval(pendingProjectionTimer);
      pendingProjectionTimer = null;
    }
    return;
  }
  pendingProjectionFlushInFlight = true;
  try {
    for (const [pageId, entry] of Array.from(pendingProjections.entries())) {
      const activeRoom = rooms.get(pageId);
      const takenOver = activeRoom && !activeRoom.closed && activeRoom.docBlockVersion === entry.expectedVersion;
      if (takenOver || othersAtWork(pageId)) {
        continue;
      }
      try {
        await writePendingProjection(entry);
      } catch (err) {
        logWarn({ msg: 'collab pending projection retry failed', pageId, error: String(err) });
      }
    }
  } finally {
    pendingProjectionFlushInFlight = false;
    if (pendingProjections.size === 0 && pendingProjectionTimer) {
      clearInterval(pendingProjectionTimer);
      pendingProjectionTimer = null;
    }
  }
}

/** A session of the page that is loading (it takes over what is queued for the page), or a write a load has to wait for. */
function othersAtWork(pageId: string): Promise<unknown> | undefined {
  return roomInitPromises.get(pageId) ?? writeBeforeLoad(pageId);
}

function writeBeforeLoad(pageId: string): Promise<void> | undefined {
  for (const write of writesBeforeLoad) if (write.pageId === pageId) return write.done;
  return undefined;
}

/**
 * Writes a queued document to the document block, and as the live state of the new version: the browsers that had it open
 * go on with the same document and only send what is missing. A session that opens meanwhile waits for both. Throws when
 * the block could not be written; the document then stays queued.
 */
function writePendingProjection(entry: PendingProjection, callerId?: string): Promise<void> {
  const { pageId, content, state } = entry;
  const write = (async () => {
    const res = await systemMaterializeDoc(entry.actorUserId, pageId, content, entry.expectedVersion, entry.mentionAuthors, callerId);
    if (res.conflict) {
      logWarn({ msg: 'collab pending projection superseded', pageId });
      await notifyUnconfirmed(pageId, entry.mentionAuthors, entry.actorUserId);
      if (!(await keepInHistory(pageId, content, entry.actorUserId))) throw new CollabFlushError();
    } else {
      await systemPersistYdoc(pageId, state, Y.encodeStateVectorFromUpdate(state), res.version).catch((err: unknown) =>
        logWarn({ msg: 'collab live state of a queued save not stored', pageId, error: String(err) }),
      );
    }
    pendingProjections.delete(pageId);
  })();
  loadWaitsFor(pageId, write);
  return write;
}

function loadWaitsFor(pageId: string, write: Promise<void>): void {
  const entry: { pageId: string; done: Promise<void> } = {
    pageId,
    done: write.catch(() => undefined).finally(() => writesBeforeLoad.delete(entry)),
  };
  writesBeforeLoad.add(entry);
}

function ensurePendingProjectionTimer(): void {
  if (pendingProjectionTimer) return;
  const intervalMs = testWriterHooks?.pendingProjectionRetryMs ?? PENDING_PROJECTION_RETRY_MS;
  pendingProjectionTimer = setInterval(() => {
    inBackground('pending projection retry', retryPendingProjections());
  }, intervalMs);
  pendingProjectionTimer.unref();
}

function enqueuePendingProjection(room: CollabRoom, doc: Y.Doc): void {
  const validation = validateYDoc(doc);
  if (!validation.valid || !validation.sanitizedJson) {
    return;
  }
  if (pendingProjections.has(room.pageId)) {
    pendingProjections.delete(room.pageId);
  } else if (pendingProjections.size >= MAX_PENDING_PROJECTIONS) {
    const oldestKey = pendingProjections.keys().next().value;
    if (oldestKey !== undefined) {
      pendingProjections.delete(oldestKey);
      logError({ msg: 'collab pending projection evicted (capacity)', pageId: oldestKey });
    }
  }
  pendingProjections.set(room.pageId, {
    pageId: room.pageId,
    actorUserId: room.lastEditorId,
    content: validation.sanitizedJson,
    state: encodeIntegratedState(doc),
    expectedVersion: room.docBlockVersion,
    mentionAuthors: room.mentionAuthors,
    queuedAt: Date.now(),
  });
  ensurePendingProjectionTimer();
}

async function systemMaterializeDoc(
  actorUserId: string | null,
  pageId: string,
  content: string,
  expectedVersion: number,
  mentionAuthors: MentionAuthors,
  callerId?: string,
): Promise<{ blockId: string | null; version: number; conflict: boolean }> {
  if (testWriterHooks?.materializeDoc) {
    return testWriterHooks.materializeDoc(actorUserId, pageId, content, expectedVersion);
  }
  /** Undefined when it is refused because of who may write the page now. */
  const save = async (actor: string | null, as?: string) => {
    try {
      const res = await materializeDocBlock(actor, pageId, content, expectedVersion, mentionAuthors, as);
      return res.conflict && res.version === expectedVersion ? undefined : res;
    } catch (err) {
      if (!String(err).includes('page is locked')) throw err;
      return undefined;
    }
  };
  // Live edits were accepted while their author had the right to write, so they are saved whatever has become of it: by
  // the author, who may be an owner on a locked page; else, with the author named in the history, by nobody; and as a
  // locked page takes nothing from nobody, by whoever has come to write or read it and may write it.
  const byAuthor = (await save(actorUserId)) ?? (actorUserId ? await save(actorUserId, actorUserId) : undefined);
  if (byAuthor) return byAuthor;
  await keepInHistory(pageId, content, actorUserId);
  const saved = (await save(null)) ?? (callerId ? await save(null, callerId) : undefined);
  if (!saved) throw new Error('page is locked');
  return saved;
}

/** Why a room opened read-only for everyone: its stored content cannot be made valid, so no edit may overwrite it. */
const LOCKED_INVALID_STORED_STATE = 'stored collaboration state is invalid';
const LOCKED_INVALID_DOC_BLOCK = 'stored page content is invalid';
const LOCKED_OVERSIZED = 'stored page is too large for collaboration';
const LOCKED_TOO_SLOW = 'stored collaboration state takes too long to open';
/** Processor time, so it does not matter how busy the server is. The slowest honest page (8 MB, or the most blocks a page
 *  may have, worked on by 60 people) takes less than 0.3 s. A page this slow can only be left behind by a server that was
 *  killed within seconds of an edit made for it: a page that has become slow is given a new document before. */
const MAX_OPENING_MS = 5_000;

interface LoadedRoomState {
  doc: Y.Doc;
  docBlockVersion: number;
  lastGoodState: Uint8Array | null;
  lockedReason: string | null;
  /** The stored Y state holds something that the doc block does not (differsFromBlock). */
  unsaved?: boolean;
}

/**
 * The doc block as a room seeded from it would write it: split text joined, attributes in the usual order. Undefined when
 * no room could be seeded from it.
 */
export function blockAsSeeded(content: string | null | undefined): string | undefined {
  try {
    const seeded = new Y.Doc();
    docJsonToYDoc(JSON.parse(sanitizeDocContent('doc', content ?? '') as string), seeded);
    return validateYDoc(seeded).sanitizedJson;
  } catch {
    return undefined;
  }
}

/**
 * Whether a stored Y state holds another document than the doc block of the same version. It does when the server was
 * stopped after it had stored an edit and before the block was written. As a rule the two are the same text; the longer
 * comparison takes as long as seeding a room, so other pages get their turn before it.
 */
async function differsFromBlock(stateJson: string | undefined, content: string | null | undefined): Promise<boolean> {
  if (stateJson === content) return false;
  await new Promise((resolve) => setImmediate(resolve));
  return blockAsSeeded(content) !== stateJson;
}

function lockedRoomState(pageId: string, doc: Y.Doc, docBlockVersion: number, lockedReason: string): LoadedRoomState {
  // The room serves an empty, read-only document: nothing invalid reaches a client, and no edit can be persisted or
  // materialised over the stored page (every client joins with canWrite false).
  doc.destroy();
  logError({ msg: 'collab room opened read-only', pageId, reason: lockedReason });
  return { doc: new Y.Doc(), docBlockVersion, lastGoodState: null, lockedReason, unsaved: false };
}

/** Persist a validated load-time document (seeded or normalised) and use it, or lock the room if it is too large. */
async function adoptValidDoc(pageId: string, doc: Y.Doc, docBlockVersion: number): Promise<LoadedRoomState> {
  // The RAW encoding sizes the cap (pen-test review round 4): pending content parked in the doc must still
  // count toward it; only the integrated bytes are stored.
  const rawSize = Y.encodeStateAsUpdate(doc).byteLength;
  const state = encodeIntegratedState(doc);
  if (rawSize > MAX_YDOC_BYTES) {
    return lockedRoomState(pageId, doc, docBlockVersion, LOCKED_OVERSIZED);
  }
  await systemPersistYdoc(pageId, state, Y.encodeStateVector(doc), docBlockVersion);
  return { doc, docBlockVersion, lastGoodState: state, lockedReason: null };
}

/** Guests (section 10, item 4): true when the flag is on and the page has a guest grant or pending guest invite. */
async function pageIsGuestReachable(pageId: string): Promise<boolean> {
  // With the flag off nothing is guest-reachable and the query is skipped: collab behaves exactly as on main.
  if (!guestsEnabled()) return false;
  const reach = await appUserPrisma.$queryRawUnsafe<{ ok: boolean }[]>(
    `SELECT public.page_has_guest_access($1) AS ok`,
    pageId,
  );
  return reach[0]?.ok === true;
}

async function loadRoomInitialState(
  pageId: string,
  userId: string,
): Promise<LoadedRoomState & { guestReachable: boolean }> {
  const guestReachable = await pageIsGuestReachable(pageId);
  // The stored Y document is resumed as on main (a reconnecting client's structs then match, so nothing is
  // duplicated). The one-time rebuild before the first guest access is rebuildYdocOnFirstGuestAccess; deleted
  // content does not survive in a stored state (Yjs garbage-collects it), so resuming leaks no history.
  let loaded = await loadRoomDocState(pageId, userId);
  // A persist that raced the first grant or invite (a batch or load-time write landing after the rebuild deleted the
  // stored state) can leave a page link or mention in page_ydocs that the doc block does not hold. A guest must never
  // be served it: the stored state is thrown away and the room reseeds from the doc block, which page_doc_guest_clean
  // keeps clean on every page a guest can read.
  if (guestReachable && docHasGuestUnsafeNodes(validateYDoc(loaded.doc).sanitizedJson)) {
    loaded.doc.destroy();
    await appUserPrisma.$executeRawUnsafe(`SELECT public.collab_system_delete_ydoc($1)`, pageId);
    loaded = await loadRoomDocState(pageId, userId);
  }
  if (testWriterHooks?.afterRoomStateLoad) await testWriterHooks.afterRoomStateLoad(pageId);
  return { ...loaded, guestReachable };
}

async function loadRoomDocState(pageId: string, userId: string): Promise<LoadedRoomState> {
  return withIdentity(userId, async (tx) => {
    const docBlock = await tx.block.findFirst({
      where: { pageId, type: 'doc', deletedAt: null },
      orderBy: { position: 'asc' },
      select: { content: true, version: true },
    });
    const docBlockVersion = docBlock?.version ?? 0;

    const yrows = await tx.$queryRawUnsafe<
      Array<{
        state: Buffer;
        state_vector: Buffer | null;
        doc_block_version: number;
        byte_size: number;
      }>
    >(`SELECT * FROM public.collab_get_ydoc($1)`, pageId);

    const doc = new Y.Doc();
    if (yrows.length > 0 && yrows[0].doc_block_version === docBlockVersion) {
      const stateBytes = new Uint8Array(yrows[0].state);
      // Check the size BEFORE decoding: a stored state over the limit is never applied (or walked) at all.
      if (stateBytes.byteLength > MAX_YDOC_BYTES) {
        return lockedRoomState(pageId, doc, docBlockVersion, LOCKED_OVERSIZED);
      }
      let stored: ValidationResult;
      try {
        stored = within(MAX_OPENING_MS, () => {
          Y.applyUpdate(doc, stateBytes, 'server');
          return validateYDoc(doc);
        }, 2);
      } catch (err) {
        if (!(err instanceof TooMuchWork) || err.starved > 0) throw err;
        return lockedRoomState(pageId, doc, docBlockVersion, LOCKED_TOO_SLOW);
      }
      // A state stored before 861d803 can carry the raw bytes of updates that were waiting on a dependency
      // (store.pendingStructs/pendingDs), deleted text included. They are never sent, but must not stay in
      // storage either: rewrite the row with the integrated encoding (review of the M1 fix).
      let rewrite = doc.store.pendingStructs !== null || doc.store.pendingDs !== null;
      // Stored before a sanitiser change (e.g. 12ea28a): normalise in place, on the SAME Y.Doc, so a client still
      // holding the old state merges the fix instead of duplicating content (collab/legacy.ts).
      // The normalised state is persisted now, so a reload re-uses these exact operations instead of making new ones.
      // 'over_budget' (more nodes than the validator allows) falls through to the locked room.
      if (!stored.valid && normaliseLegacyYDoc(doc) === 'changed') {
        stored = validateYDoc(doc);
        rewrite = true;
      }
      if (!stored.valid) return lockedRoomState(pageId, doc, docBlockVersion, LOCKED_INVALID_STORED_STATE);
      const unsaved = await differsFromBlock(stored.sanitizedJson, docBlock?.content);
      if (rewrite) return { unsaved, ...(await adoptValidDoc(pageId, doc, docBlockVersion)) };
      return { doc, docBlockVersion, lastGoodState: stateBytes, lockedReason: null, unsaved };
    }

    // Server-side seeding from the stored doc block JSON (no client seeder protocol). The JSON is run through the
    // sanitiser first, so a page stored under older rules opens normalised exactly as the sanitiser writes it now.
    if (docBlock?.content) {
      let parsed: { type: 'doc'; content?: unknown[] } | null = null;
      try {
        parsed = JSON.parse(sanitizeDocContent('doc', docBlock.content) as string) as { type: 'doc'; content?: unknown[] };
      } catch {
        /* the sanitiser cannot read it: locked below */
      }
      if (parsed) {
        if ((parsed.content ?? []).length === 0) {
          return { doc, docBlockVersion, lastGoodState: null, lockedReason: null };
        }
        docJsonToYDoc(parsed, doc);
      }
      // Never fall back to an empty, editable doc for stored content: the first edit would overwrite the page.
      if (parsed === null || !validateYDoc(doc).valid) {
        return lockedRoomState(pageId, doc, docBlockVersion, LOCKED_INVALID_DOC_BLOCK);
      }
      return adoptValidDoc(pageId, doc, docBlockVersion);
    }

    return { doc, docBlockVersion, lastGoodState: null, lockedReason: null };
  });
}

/** Names the senders of a rejected batch. Each sender's complete set of updates in the batch is replayed, in order, on
 *  the room's integrated state; a sender whose set is invalid by itself is an offender (several can be). Returns
 *  nobody (ambiguous) when no single sender's set fails alone (the content went invalid only through an interaction
 *  between senders, e.g. one editor's honest update supplying the dependency of structs another had parked), and null
 *  when the work budget does not suffice to tell. Audit run-6: blaming the last sender banned an innocent; replaying single updates let one sender
 *  split a forbidden change into dependent updates and never be named.
 *  Pen test 2026-12-21 F3: size limits add up across senders, so a set that fails ONLY a size limit (validateYDoc kind
 *  'limit') makes its sender an offender only when the sender's own content breaks the limit by itself
 *  (ownGrowthBreaksLimit against the integrated state): one update over the limit, or a flood of updates in the batch
 *  that is over it together. A set with forbidden content (kind 'content', which a broken limit never hides) always
 *  does.
 *  re-review 2026-12-21 #2: parked content can integrate through ANOTHER sender's update (it supplies the missing
 *  dependency), and then neither replay above fails. So every owner of parked content that integrates in the candidate
 *  (parked in an earlier batch or in this one, sender in this batch or not) is replayed once more: its parked content on
 *  top of the integrated state and every other non-offending sender's set, against the same without its parked content.
 *  It is an offender when its parked content is what makes that fail. A sender that only supplied a dependency is never
 *  named by this: its own replay is the only one that can name it. */
function findInvalidSenders(
  room: CollabRoom,
  items: PendingSyncUpdate[],
  candidate: Y.Doc,
  newlyParked: Map<string, Uint8Array[]>,
): Array<{ userId: string }> | null {
  const sets = new Map<string, PendingSyncUpdate[]>();
  for (const item of items) {
    const set = sets.get(item.client.userId);
    if (set) set.push(item);
    else sets.set(item.client.userId, [item]);
  }
  const candidateSv = Y.decodeStateVector(Y.encodeStateVector(candidate));
  const owners = new Map<string, Uint8Array>();
  for (const userId of new Set([...room.parkedUpdates.keys(), ...newlyParked.keys()])) {
    const parts = [...(room.parkedUpdates.has(userId) ? [room.parkedUpdates.get(userId)!] : []), ...(newlyParked.get(userId) ?? [])];
    const merged = parts.length === 1 ? parts[0] : Y.mergeUpdatesV2(parts);
    if (parkedIntegratesIn(merged, candidateSv)) owners.set(userId, merged);
  }
  const maxBytes = testWriterHooks?.attributionBudget?.maxBytes ?? ATTRIBUTION_MAX_BYTES;
  const integrated = encodeIntegratedState(room.doc);
  if (sets.size * integrated.byteLength > Math.min(maxBytes, MAX_YDOC_BYTES)) return null;
  const base = new Y.Doc();
  Y.applyUpdate(base, integrated, 'server');
  try {
    const budget = { spent: 0, max: maxBytes };
    const offenders = offendingSenders(room, sets, integrated, base, budget);
    if (offenders === null) return null;
    const named = new Set(offenders);
    for (const [userId, parked] of owners) {
      if (named.has(userId)) continue;
      const others = [...sets].filter(([id]) => id !== userId && !offenders.includes(id)).flatMap(([, set]) => set);
      const offends = parkedContentOffends(integrated, parked, others, budget);
      if (offends === null) return null;
      if (offends) named.add(userId);
    }
    return [...named].map((userId) => ({ userId }));
  } finally {
    base.destroy();
  }
}

/** Whether `parked` (V2) holds anything the state vector `sv` has integrated: a struct or a delete below it. */
function parkedIntegratesIn(parked: Uint8Array, sv: Map<number, number>): boolean {
  for (const [client, clock] of firstClocks(parked)) if (clock < (sv.get(client) ?? 0)) return true;
  return false;
}

/** The batch senders whose own set fails on the integrated state (with their own parked content first); null when the
 *  byte budget is spent. */
function offendingSenders(
  room: CollabRoom,
  sets: Map<string, PendingSyncUpdate[]>,
  integrated: Uint8Array,
  base: Y.Doc,
  budget: { spent: number; max: number },
): string[] | null {
  const offenders: string[] = [];
  for (const [userId, set] of sets) {
    const parked = room.parkedUpdates.get(userId);
    budget.spent +=
      integrated.byteLength + (parked?.byteLength ?? 0) + set.reduce((n, i) => n + i.update.byteLength, 0);
    if (budget.spent > budget.max) return null;
    const probe = new Y.Doc();
    try {
      Y.applyUpdate(probe, integrated, 'server');
      // The sender's own structs still parked from earlier batches come first: its batch may be what completes them.
      if (parked) takeIn(probe, parked, 'candidate', true);
      for (const item of set) takeIn(probe, item.update, 'candidate');
      const v = validateYDoc(probe);
      if (!v.valid && (v.kind === 'content' || ownGrowthBreaksLimit(probe, base))) offenders.push(userId);
    } catch {
      // An honest sender's updates do not throw here, whatever others have put into the document (takeIn).
      offenders.push(userId);
    } finally {
      probe.destroy();
    }
  }
  return offenders;
}

/** Whether a parked-content owner's `parked` content is what makes the other senders' updates fail: the integrated
 *  state plus `others` is not refused for content, and adding `parked` is refused for content or for a size limit its
 *  parked content breaks alone. null when the byte budget is spent. */
function parkedContentOffends(
  integrated: Uint8Array,
  parked: Uint8Array,
  others: PendingSyncUpdate[],
  budget: { spent: number; max: number },
  offends = breaksRule,
): boolean | null {
  budget.spent += 2 * integrated.byteLength + parked.byteLength + 2 * others.reduce((n, i) => n + i.update.byteLength, 0);
  if (budget.spent > budget.max) return null;
  const without = new Y.Doc();
  const probe = new Y.Doc();
  try {
    for (const doc of [without, probe]) {
      Y.applyUpdate(doc, integrated, 'server');
      if (doc === probe) takeIn(doc, parked, 'candidate', true);
      for (const item of others) takeIn(doc, item.update, 'candidate');
    }
    return offends(probe, without);
  } catch {
    return null; // cannot be replayed in this combination: nobody is named for it
  }
}

/** Whether `probe` breaks a rule that `without`, the same without one sender's parked content, does not. */
function breaksRule(probe: Y.Doc, without: Y.Doc): boolean {
  if (validateYDoc(without).kind === 'content') return false;
  const v = validateYDoc(probe);
  return !v.valid && (v.kind === 'content' || ownGrowthBreaksLimit(probe, without));
}

/** Who had the page links or mentions waiting that `items`, all of one sender, let into a page shared with a guest. By the
 *  room's own record of who sent what: whoever sent it can choose the Yjs id in it. Only counts if `items` are accepted
 *  without them. The sender of `items` is not named: what waited of theirs, they send again, and are told. */
function whoseWaitingLinks(room: CollabRoom, items: PendingSyncUpdate[]): Proven {
  const integrated = encodeIntegratedState(room.doc);
  const budget = { spent: 0, max: testWriterHooks?.attributionBudget?.maxBytes ?? ATTRIBUTION_MAX_BYTES };
  const offenders = [...room.parkedUpdates].filter(
    ([userId, parked]) =>
      userId !== items[0].client.userId &&
      parkedContentOffends(integrated, parked, items, budget, (probe) => docHasGuestUnsafeNodes(validateYDoc(probe).sanitizedJson)),
  );
  return { offenders: offenders.map(([userId]) => ({ userId })), reason: 'page link or mention on a page shared with a guest' };
}

/** Who had left something waiting that came in with `items`, all of one sender, and made the page too large. An honest
 *  browser never has something waiting for the next word of somebody else: it got everybody's words from the server. */
function whoseWaitingCameIn(room: CollabRoom, items: PendingSyncUpdate[], integrated: Map<number, number>): Proven {
  const offenders = [...room.parkedUpdates].filter(
    ([userId, parked]) => userId !== items[0].client.userId && parkedIntegratesIn(parked, integrated),
  );
  return { offenders: offenders.map(([userId]) => ({ userId })), reason: 'waiting content over a size limit', counted: true };
}

/** Somebody whose edits, on their own, go over a limit: they are told, load the page again, and it counts against them
 *  (repeated refusals of one account suspend it for a while, re-review #4). Never for several people at once. */
function refuseSender(room: CollabRoom, client: CollabClient, reason: string): void {
  sendJson(client.socket, { type: 'reload', reason: 'invalid_document' });
  cleanupClient(room, client, 4008, reason);
  noteCollabRefusal(room.pageId, client.userId);
}

/** Holds what waits in the room to its cap. Over it, or when somebody has made too much work and has something waiting that
 *  would go on making it, all of it is forgotten, the records together with the content, so
 *  that nothing stays in the document that nobody could be named for (Sol 2026-12-21 #1). Those who are connected still
 *  have it: they are asked, and the answer brings what was missing with it. Of those who have left it there on purpose
 *  (mayStillAnswer) whoever holds the most is disconnected, and it counts against them, whether they are still there or
 *  not; their browser sends everything again when it is back. Whoever holds no more than an equal share of the cap never
 *  pays. Before, two accounts could have everybody else suspended for a word typed while the page was opening, and nine
 *  could have it for a large paste in that moment (reviews 2026-12-22). */
function holdParkedToCap(room: CollabRoom): void {
  const cap = testWriterHooks?.parkedMaxBytesPerRoom ?? PARKED_MAX_BYTES_PER_ROOM;
  let bytes = 0;
  let most = { userId: '', bytes: cap / MAX_CLIENTS_PER_PAGE };
  for (const [userId, record] of room.parkedUpdates) {
    const own = sentBytes(record);
    bytes += own;
    if (own > most.bytes && !mayStillAnswer(room, userId)) most = { userId, bytes: own };
  }
  const resting = [...room.parkedUpdates.keys()].filter((userId) => restingFor(userId) > 0);
  if (bytes <= cap && resting.length === 0) return;
  if (bytes <= cap) most.userId = '';
  const owners = dropParkedContent(room);
  room.parkedUpdates = new Map();
  if (most.userId) noteCollabRefusal(room.pageId, most.userId);
  for (const owner of owners) {
    if (resting.includes(owner.userId)) cleanupClient(room, owner, 1013, 'too much work at once');
    else if (owner.userId === most.userId) cleanupClient(room, owner, 1013, 'edits needed again');
    else sendSyncStep1(room, owner);
  }
}

async function poisonRoom(
  room: CollabRoom,
  /** The senders proven to have sent invalid content; empty means the last editor (persist/materialise failures). */
  offenders: Array<{ userId: string }>,
  reason: string,
  /** True when the invalid content cannot be pinned on a sender: nobody is banned, the audit row carries no actor.
   *  The batch is still rejected and every connection in the room is closed, so no invalid state is kept or sent. */
  ambiguous = false,
): Promise<void> {
  room.poisoned = true;
  clearRoomTimers(room);
  queueStoredEdits(room);

  const offenderIds = ambiguous
    ? []
    : offenders.length > 0
      ? Array.from(new Set(offenders.map((o) => o.userId)))
      : room.lastEditorId
        ? [room.lastEditorId]
        : [];
  keepWhatWaits(room, offenderIds);
  await rejectSenders(room, offenderIds, members(room), reason, ambiguous);
  destroyRoomImmediate(room);
}

/** Suspends `offenderIds` from the page's live editing, disconnects `closing`, and puts the rejection on record.
 *  `ambiguous`: nobody can be named. */
async function rejectSenders(room: CollabRoom, offenderIds: string[], closing: CollabClient[], reason: string, ambiguous: boolean): Promise<void> {
  for (const id of offenderIds) banUserFromCollab(room.pageId, id);

  for (const c of closing) {
    sendJson(c.socket, { type: 'reload', reason: 'invalid_document' });
    cleanupClient(room, c, 4008, 'invalid document');
  }

  await recordRejection(room, offenderIds, reason, ambiguous);
}

/** A batch that breaks a rule. Nothing has happened yet, because what breaks it may not be the senders' (refusalIsTheirs). */
interface Refusal {
  /** Whose content breaks which rule, for the record; nobody is named when that cannot be told. */
  proven?: () => Proven;
  /** Those who are to answer for it are known: the batch is not taken apart. */
  whole?: boolean;
  /** Tells the senders and disconnects them. */
  carryOut: () => void | Promise<void>;
}
interface Proven {
  offenders: Array<{ userId: string }>;
  reason: string;
  /** It is only counted: too much text, nothing forbidden. */
  counted?: boolean;
}

/**
 * Whether the one sender of a refused batch has to answer for it. Not while the room holds content of somebody else that
 * waited for something: it comes in with whatever brings that, for example the next character of a person whose Yjs id is
 * known, so anybody could have a chosen person refused, again each time they come back (review 2026-12-22).
 */
function refusalIsTheirs(room: CollabRoom, sender: CollabClient): boolean {
  if (!holdsParked(room)) return true;
  return room.parkedUpdates.size > 0 && [...room.parkedUpdates.keys()].every((userId) => userId === sender.userId);
}

/** The database refuses to store a live state for another version of the document than the current one (rls.sql). */
function isOutOfDate(err: unknown): boolean {
  return String(err).includes('doc block version mismatch');
}

/** Adds a document that is not the page's any more to its history, once however often it is asked. False when it could not. */
async function keepInHistory(pageId: string, doc: string | undefined, authorId: string | null): Promise<boolean> {
  try {
    await appUserPrisma.$executeRawUnsafe(`SELECT public.collab_keep_in_history($1::text, $2::text, $3::text)`, pageId, doc, authorId);
    return true;
  } catch (err) {
    logWarn({ msg: 'collab edits not kept in the history', pageId, error: String(err) });
    return false;
  }
}

/**
 * The document was replaced without this session noticing: while it was loading, or by a write whose commit was never
 * confirmed because the connection broke. Nothing it takes in can be stored any more, so it ends here and everybody on the
 * page reloads. Edits it had taken in that never reached the document go into the page history first; what had only
 * arrived stays with its senders. False when the history could not be written: then all of it is tried again later.
 */
async function replaceOutdatedRoom(room: CollabRoom): Promise<boolean> {
  await notifyUnconfirmed(room.pageId, room.mentionAuthors, room.lastEditorId);
  // Words typed when the page had been replaced already were never on it. Their writer has to know, so nothing is claimed.
  const allStored = !room.dirtyMaterialize;
  if (room.dirtyMaterialize) {
    if (!(await keepInHistory(room.pageId, validateYDoc(room.doc).sanitizedJson, room.lastEditorId))) return false;
    room.dirtyMaterialize = false;
  }
  logWarn({ msg: 'collab session out of date, replaced', pageId: room.pageId });
  if (!room.closed) invalidateActiveRoom(room.pageId, 'external_update', allStored);
  return true;
}

async function persistRoomState(room: CollabRoom): Promise<boolean> {
  if (room.poisoned || room.closed || !room.dirtyPersist) return true;
  try {
    const validation = validateYDoc(room.doc);
    if (!validation.valid) {
      await poisonRoom(room, [], validation.reason ?? 'validation failed');
      return true;
    }

    // Only the integrated content is persisted, and only that counts: what waits has a bound of its own (holdParkedToCap).
    const state = encodeIntegratedState(room.doc);
    if (state.byteLength > MAX_YDOC_BYTES) {
      room.oversized = true;
      for (const c of room.clients.values()) {
        sendJson(c.socket, {
          type: 'error',
          code: 'doc_too_large',
          message: 'Document exceeds the 8 MB collaboration size limit.',
        });
      }
      return false;
    }

    const sv = Y.encodeStateVector(room.doc);
    await systemPersistYdoc(room.pageId, state, sv, room.docBlockVersion);
    room.lastGoodState = state;
    room.dirtyPersist = false;
    return true;
  } catch (err) {
    logWarn({ msg: 'collab persist failed', pageId: room.pageId, error: String(err) });
    return false;
  }
}

function setRoomDegraded(room: CollabRoom, degraded: boolean): void {
  if (room.degraded === degraded) return;
  room.degraded = degraded;
  for (const c of room.clients.values()) {
    sendJson(c.socket, { type: 'status', degraded });
  }
}

async function materializeRoomState(room: CollabRoom, callerId?: string): Promise<boolean> {
  if (room.poisoned || room.closed || !room.dirtyMaterialize) return true;
  try {
    const validation = validateYDoc(room.doc);
    if (!validation.valid || !validation.sanitizedJson) {
      await poisonRoom(room, [], validation.reason ?? 'validation failed');
      return true;
    }

    const res = await systemMaterializeDoc(
      room.lastEditorId,
      room.pageId,
      validation.sanitizedJson,
      room.docBlockVersion,
      room.mentionAuthors,
      callerId,
    );
    // What the room took over when it opened. Words of an older version go on waiting for the page history.
    if (pendingProjections.get(room.pageId)?.expectedVersion === room.docBlockVersion) pendingProjections.delete(room.pageId);
    if (res.conflict) {
      logWarn({
        msg: 'collab materialize version conflict, invalidating room',
        pageId: room.pageId,
      });
      return await replaceOutdatedRoom(room);
    }
    room.docBlockVersion = res.version;
    room.dirtyMaterialize = false;
    room.contributors.clear();
    room.mentionAuthors = noMentionAuthors();
    room.dirtyPersist = true;
    const persisted = await persistRoomState(room);
    if (persisted) {
      setRoomDegraded(room, false);
    }
    return persisted;
  } catch (err) {
    setRoomDegraded(room, true);
    const now = Date.now();
    if (now - room.lastDegradedLogAt >= DEGRADED_LOG_INTERVAL_MS) {
      room.lastDegradedLogAt = now;
      logError({ msg: 'collab materialisation failing, retrying', pageId: room.pageId });
    }
    logWarn({ msg: 'collab materialize failed', pageId: room.pageId, error: String(err) });
    room.lockedOut = isLockedOut(err);
    return false;
  }
}

function scheduleMaterialize(room: CollabRoom, attempt = 0): void {
  room.dirtyMaterialize = true;
  if (room.materializeTimer) clearTimeout(room.materializeTimer);
  else room.materializeBy = Date.now() + MATERIALIZE_MAX_WAIT_MS;
  const pause = testWriterHooks?.materializeDebounceMs ?? MATERIALIZE_DEBOUNCE_MS;
  const delay = attempt === 0 ? Math.min(pause, Math.max(0, room.materializeBy - Date.now())) : retryDelayMs(attempt);
  room.materializeTimer = setTimeout(() => {
    room.materializeTimer = null;
    const save = enqueueRoomOp(room, async () => {
      const ok = await materializeRoomState(room);
      // Keep retrying every 30s (capped) while the room is open so dirty edits are never abandoned.
      if (!ok && !room.closed && !room.poisoned) {
        scheduleMaterialize(room, attempt + 1);
      }
    });
    inBackground('scheduled save', save, room.pageId);
  }, delay);
}

function destroyRoomImmediate(room: CollabRoom): void {
  if (room.closed) return;
  keepWhatWaits(room);
  room.closed = true;
  clearRoomTimers(room);
  rooms.delete(room.pageId);
  room.awareness.destroy();
  room.doc.destroy();
}

/**
 * For a room that ends without a save: edits that are stored but not in the document block yet are queued for it, so that
 * a read or a write from outside right afterwards has them. They come from the stored state, never from room.doc, which
 * cannot be trusted any more or holds what has just been refused.
 */
function queueStoredEdits(room: CollabRoom): void {
  if (!room.dirtyMaterialize || !room.lastGoodState) return;
  const stored = new Y.Doc();
  try {
    Y.applyUpdate(stored, room.lastGoodState, 'server');
    enqueuePendingProjection(room, stored);
  } catch (e) {
    logError({ msg: 'collab edits not saved, stored state cannot be read', pageId: room.pageId, error: String(e) });
  } finally {
    stored.destroy();
  }
}

/**
 * room.doc threw where it never should (while it was copied, or while updates went in that its copy had just accepted),
 * so it can no longer be trusted to hold what is stored. The room is closed and the next connection loads the stored
 * state: everything accepted is in it, and what the document block does not have yet is queued for it as when a room
 * closes. The clients keep their own copy, reconnect, and send whatever the stored state lacks.
 */
function restartRoom(room: CollabRoom, err: unknown): void {
  logError({ msg: 'collab room restarted from its stored state', pageId: room.pageId, error: String(err) });
  keepWhatWaits(room);
  queueStoredEdits(room);
  for (const c of members(room)) cleanupClient(room, c, 1013, 'room restarted');
  destroyRoomImmediate(room);
}

/** Saves and closes the room after `ms`, unless somebody opens the page before. */
function closeWhenIdle(room: CollabRoom, ms: number, opts: { attempt?: number; startedAt?: number } = {}): void {
  if (room.idleCloseTimer) clearTimeout(room.idleCloseTimer);
  room.idleCloseTimer = setTimeout(() => {
    room.idleCloseTimer = null;
    inBackground('flush', flushAndCloseRoom(room, opts), room.pageId);
  }, ms);
}

async function flushAndCloseRoom(
  room: CollabRoom,
  opts: { attempt?: number; startedAt?: number } = {},
): Promise<void> {
  if (room.closed) return;
  const startedAt = opts.startedAt ?? Date.now();

  await enqueueRoomOp(room, async () => {
    if (room.closed) return;
    if (room.clients.size > 0) return;

    if (!room.poisoned) {
      if (!(await takeReceivedEdits(room))) {
        // Nobody else has what people sent just before they left, so the room waits for the database, however long.
        closeWhenIdle(room, retryDelayMs(room.batchAttempt));
        return;
      }
      const matOk = await materializeRoomState(room);
      const perOk = await persistRoomState(room);
      if (room.clients.size > 0) {
        // Somebody opened the page during the save: the room stays, and goes on trying if the save failed.
        if (!matOk || !perOk) scheduleMaterialize(room, 1);
        return;
      }
      const maxRetryWindowMs = testWriterHooks?.flushMaxRetryWindowMs ?? FLUSH_MAX_RETRY_WINDOW_MS;
      if (!matOk || !perOk) {
        const nextAttempt = (opts.attempt ?? 0) + 1;
        room.flushAttempt = nextAttempt;
        if (Date.now() - startedAt < maxRetryWindowMs) {
          logWarn({
            msg: 'collab flush failed, scheduling retry',
            pageId: room.pageId,
            attempt: nextAttempt,
          });
          closeWhenIdle(room, retryDelayMs(nextAttempt), { attempt: nextAttempt, startedAt });
          return;
        }
        logError({
          msg: 'collab flush failed after retry window, queueing pending projection',
          pageId: room.pageId,
          attempts: nextAttempt,
        });
      }
      if (!matOk && room.dirtyMaterialize) {
        try {
          enqueuePendingProjection(room, room.doc);
        } catch (err) {
          logError({ msg: 'collab edits not saved, room cannot be read', pageId: room.pageId, error: String(err) });
        }
      }
      if (matOk && perOk) {
        if (room.later.size > 0) return closeWhenIdle(room, testWriterHooks?.roomIdleCloseMs ?? ROOM_IDLE_CLOSE_MS);
        await forgetIfSlowToOpen(room);
        // Somebody opened the page while its old document was deleted: they need the new one, and to hear of it.
        if (room.clients.size > 0) return startOver(room);
      }
    }
    destroyRoomImmediate(room);
  });
}

/** Everyone whose updates may still be taken in: the connected clients, and those who have left (room.leavers). */
function members(room: CollabRoom): CollabClient[] {
  return [...room.clients.values(), ...room.leavers];
}

function isMember(room: CollabRoom, client: CollabClient): boolean {
  return room.clients.has(client.id) || room.leavers.has(client);
}

/** Removes a client: it may not write any more, and what it has sent that is not stored yet is dropped. For access that
 *  was taken away, for what a client may not do, and for one that has to send its document again. */
function cleanupClient(room: CollabRoom, client: CollabClient, code?: number, reason?: string): void {
  client.removed = true;
  client.canWrite = false;
  client.accessUnknown = false;
  client.accessGeneration += 1;
  client.revalidationSeq += 1;
  room.leavers.delete(client);
  for (const [userId, askedAt] of room.leftAsked) if (!answerExpected(askedAt)) room.leftAsked.delete(userId);
  if (client.questions.length > 0) {
    room.leftAsked.set(client.userId, Math.max(client.questions[0].askedAt, room.leftAsked.get(client.userId) ?? 0));
  }
  detachClient(room, client, code, reason);
}

/**
 * The connection is over (the page or the tab was closed, the network went, the server stops), but nobody took the
 * access away: the updates that arrived before still count. While any wait, the client is one of the room's leavers;
 * its access is asked for again right before they are written (applyBatch).
 */
function clientLeft(room: CollabRoom, client: CollabClient, code?: number, reason?: string): void {
  if (!room.clients.has(client.id)) return;
  if (room.batchRunning || room.pendingBatch.length > 0) {
    room.leavers.add(client);
    client.left = true;
    detachClient(room, client, code, reason);
  } else {
    cleanupClient(room, client, code, reason);
  }
}

function detachClient(room: CollabRoom, client: CollabClient, code?: number, reason?: string): void {
  if (!room.clients.has(client.id)) return;
  room.clients.delete(client.id);
  removeUserConnection(client);
  clearInterval(client.accessTimer);
  clearInterval(client.pingTimer);
  for (const question of client.questions) questionOver(question); // no answer will come any more

  if (room.awareness.getStates().has(client.serverAwarenessClientId)) {
    awarenessProtocol.removeAwarenessStates(
      room.awareness,
      [client.serverAwarenessClientId],
      'disconnect',
    );
  }

  if (code !== undefined) {
    try {
      client.socket.close(code, reason);
    } catch {
      /* ignore */
    }
  }

  if (room.clients.size === 0 && !room.closed) closeWhenIdle(room, testWriterHooks?.roomIdleCloseMs ?? ROOM_IDLE_CLOSE_MS);
}

function isSafeRelativePos(val: unknown): boolean {
  if (typeof val === 'number') {
    return Number.isInteger(val) && val >= 0 && val <= 10_000_000;
  }
  if (val === null || typeof val !== 'object' || Array.isArray(val)) return false;
  const rec = val as Record<string, unknown>;
  const keys = Object.keys(rec);
  if (keys.length > 6) return false;
  const allowed = new Set(['type', 'tname', 'item', 'assoc']);
  for (const k of keys) {
    if (!allowed.has(k)) return false;
    const v = rec[k];
    if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') continue;
    if (typeof v === 'object' && !Array.isArray(v)) {
      const sub = v as Record<string, unknown>;
      const subKeys = Object.keys(sub);
      if (subKeys.length > 4) return false;
      for (const sk of subKeys) {
        if (sk !== 'client' && sk !== 'clock') return false;
        if (typeof sub[sk] !== 'number' || !Number.isInteger(sub[sk]) || (sub[sk] as number) < 0) {
          return false;
        }
      }
      continue;
    }
    return false;
  }
  return true;
}

// Guests (section 10, items 3 and 14): a guest never receives member user ids. Awareness sent to a guest socket
// carries an opaque id instead: stable per page and process (the web client only uses it to de-duplicate peers and
// pick a colour), and not derivable from the user id without this process's key.
const GUEST_AWARENESS_KEY = randomBytes(32);

function opaqueAwarenessUserId(pageId: string, userId: string): string {
  return createHmac('sha256', GUEST_AWARENESS_KEY).update(`${pageId}:${userId}`).digest('hex').slice(0, 16);
}

function awarenessUpdateForGuest(room: CollabRoom, clientIds: number[]): Uint8Array {
  const states = new Map<number, Record<string, unknown>>();
  for (const id of clientIds) {
    const state = room.awareness.getStates().get(id) as Record<string, unknown> | undefined;
    if (!state) continue;
    const user = state.user as { id: string } | undefined;
    states.set(id, user ? { ...state, user: { ...user, id: opaqueAwarenessUserId(room.pageId, user.id) } } : state);
  }
  return awarenessProtocol.encodeAwarenessUpdate(room.awareness, clientIds, states);
}

function awarenessMessageForGuest(room: CollabRoom, clientIds: number[]): Uint8Array {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, MSG_AWARENESS);
  encoding.writeVarUint8Array(enc, awarenessUpdateForGuest(room, clientIds));
  return encoding.toUint8Array(enc);
}

function sanitizeAwarenessState(
  rawState: unknown,
  client: CollabClient,
): Record<string, unknown> | null {
  if (rawState === null) return null;
  if (typeof rawState !== 'object' || Array.isArray(rawState)) return null;
  const rec = rawState as Record<string, unknown>;

  // Server ALWAYS replaces `user` identity; never trust client-supplied name or color.
  const out: Record<string, unknown> = {
    user: {
      id: client.userId,
      name: client.userName.slice(0, 64),
      colorIndex: client.colorIndex,
      color: COLLAB_PALETTE[client.colorIndex],
    },
  };

  // Not from somebody who may only read: a reader's editor sends none, and an editor writes a change so that the others'
  // cursors stay where they are, so whoever has a cursor has a say in which part of a list is written anew.
  if (rec.cursor !== undefined && rec.cursor !== null && client.canWrite) {
    if (typeof rec.cursor !== 'object' || Array.isArray(rec.cursor)) return null;
    const cur = rec.cursor as Record<string, unknown>;
    if (!isSafeRelativePos(cur.anchor) || !isSafeRelativePos(cur.head)) {
      return null;
    }
    out.cursor = { anchor: cur.anchor, head: cur.head };
  }

  return out;
}

/** Close code 4010: the browser cannot go on under its Yjs id (IdOwners). It keeps its words and starts a new document.
 *  Not held against the person: it is mostly somebody else's doing. Whoever does it on purpose loses the connection each
 *  time, before any work on the document, and gets 60 new ones a minute per address (the limit of POST /collab/ticket). */
function refuseId(room: CollabRoom, client: CollabClient): void {
  cleanupClient(room, client, 4010, 'editing id in use');
}

function handleAwarenessMessage(
  room: CollabRoom,
  client: CollabClient,
  updateBytes: Uint8Array,
): void {
  if (updateBytes.byteLength > MAX_AWARENESS_BYTES) return;
  const decoder = decoding.createDecoder(updateBytes);
  const count = decoding.readVarUint(decoder);
  if (count !== 1) return;

  const clientID = decoding.readVarUint(decoder);
  const clock = decoding.readVarUint(decoder);
  const stateStr = decoding.readVarString(decoder);
  if (stateStr.length > MAX_AWARENESS_BYTES) return;

  if (client.boundAwarenessClientId === null) {
    if (!room.ids.claim(clientID, client.userId)) {
      refuseId(room, client);
      return;
    }
    // Reject if another connected client already claimed this raw clientID
    for (const other of room.clients.values()) {
      if (other !== client && other.boundAwarenessClientId === clientID) {
        return;
      }
    }
    client.boundAwarenessClientId = clientID;
  } else if (client.boundAwarenessClientId !== clientID) {
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(stateStr);
  } catch {
    return;
  }

  const sanitized = sanitizeAwarenessState(parsed, client);
  if (parsed !== null && sanitized === null) {
    return;
  }

  const reEnc = encoding.createEncoder();
  encoding.writeVarUint(reEnc, 1);
  encoding.writeVarUint(reEnc, client.serverAwarenessClientId);
  encoding.writeVarUint(reEnc, clock);
  encoding.writeVarString(reEnc, JSON.stringify(sanitized));
  awarenessProtocol.applyAwarenessUpdate(room.awareness, encoding.toUint8Array(reEnc), client);
}

/** The part of `update` that `doc` holds parked rather than integrated, as a V2 update, or null when there is none:
 *  its structs past the doc's state vector (Yjs integrates each client's structs in clock order, so those are exactly
 *  the ones waiting for a dependency) and the parts of its deletes past it (deletes of items the doc does not have).
 *  Everything else in the update (integrated content, padding, deletes already applied) is left out. */
export function parkedPart(update: Uint8Array, doc: Y.Doc, v2 = false): Uint8Array | null {
  const svBytes = Y.encodeStateVector(doc);
  const rest = v2 ? Y.diffUpdateV2(update, svBytes) : Y.diffUpdate(update, svBytes);
  const { structs, ds } = v2 ? Y.decodeUpdateV2(rest) : Y.decodeUpdate(rest);
  const parts: Uint8Array[] = [];
  if (structs.length > 0) {
    // Every struct left in `rest` waits for something `doc` lacks, so an empty doc parks all of them: its pending
    // structs are those structs alone, without the update's delete set.
    const only = new Y.Doc();
    try {
      if (v2) Y.applyUpdateV2(only, rest);
      else Y.applyUpdate(only, rest);
      parts.push(only.store.pendingStructs!.update);
    } finally {
      only.destroy();
    }
  }
  const sv = Y.decodeStateVector(svBytes);
  const parkedDs: Array<[number, Array<[number, number]>]> = [];
  for (const [client, items] of ds.clients) {
    const state = sv.get(client) ?? 0;
    const out: Array<[number, number]> = [];
    for (const it of items) {
      const from = Math.max(state, it.clock);
      if (it.clock + it.len > from) out.push([from, it.clock + it.len - from]);
    }
    if (out.length > 0) parkedDs.push([client, out]);
  }
  if (parkedDs.length > 0) {
    // A V2 update with no structs and this delete set (the layout of Yjs's writeDeleteSet, which it does not export).
    const enc = new Y.UpdateEncoderV2();
    encoding.writeVarUint(enc.restEncoder, 0);
    encoding.writeVarUint(enc.restEncoder, parkedDs.length);
    for (const [client, items] of parkedDs.sort((a, b) => b[0] - a[0])) {
      enc.resetDsCurVal();
      encoding.writeVarUint(enc.restEncoder, client);
      encoding.writeVarUint(enc.restEncoder, items.length);
      for (const [clock, len] of items) {
        enc.writeDsClock(clock);
        enc.writeDsLen(len);
      }
    }
    parts.push(enc.toUint8Array());
  }
  if (parts.length === 0) return null;
  return parts.length === 1 ? parts[0] : Y.mergeUpdatesV2(parts);
}

/** encodeStateAsUpdate of the INTEGRATED content only: Yjs would otherwise append the raw bytes of updates still
 *  waiting for a dependency (store.pendingStructs/pendingDs), deleted text included (pen test 2026-11-29 M1). */
export function encodeIntegratedState(doc: Y.Doc, stateVector?: Uint8Array): Uint8Array {
  const store = doc.store;
  const ps = store.pendingStructs,
    pd = store.pendingDs;
  store.pendingStructs = null;
  store.pendingDs = null;
  try {
    return stateVector ? Y.encodeStateAsUpdate(doc, stateVector) : Y.encodeStateAsUpdate(doc);
  } finally {
    store.pendingStructs = ps;
    store.pendingDs = pd;
  }
}

/** Queues the frames waiting in the room as one batch, unless that is already on its way. */
function scheduleBatch(room: CollabRoom): void {
  if (room.batchScheduled || room.renewing) return; // renewDocument takes what arrives now
  room.batchScheduled = true;
  inBackground('edit batch', enqueueRoomOp(room, () => runScheduledBatch(room)), room.pageId);
}

async function runScheduledBatch(room: CollabRoom): Promise<void> {
  if (room.batchTimer || room.renewing) return; // the timer takes it, with what has arrived since
  await runPendingBatch(room);
}

/** False when the batch could not be stored: it is held, or its senders were told to send it again. */
async function runPendingBatch(room: CollabRoom): Promise<boolean> {
  room.batchScheduled = false;
  // What waits is taken up to one document's worth of bytes: decoded, an update can take a hundred times its size.
  let count = 0;
  for (let bytes = 0; count < room.pendingBatch.length; count++) {
    bytes += room.pendingBatch[count].update.byteLength;
    if (count > 0 && bytes > MAX_YDOC_BYTES) break;
  }
  const batch = room.pendingBatch.splice(0, count);
  room.pendingUpdateCount -= count;
  let settled = false;
  room.batchRunning = true;
  try {
    settled = await handleSyncUpdateBatch(room, batch);
  } catch (err) {
    logError({ msg: 'collab edit batch failed', pageId: room.pageId, error: String(err) });
  }
  room.batchRunning = false;
  if (room.closed || room.poisoned) return true;
  if (settled) room.batchAttempt = 0;
  else holdBatch(room, batch.filter((i) => !i.aside));
  letGo(room);
  if (room.pendingBatch.length > 0) scheduleBatch(room);
  return settled;
}

/** Those who have left, and of whom nothing waits any more. */
function letGo(room: CollabRoom): void {
  const waiting = new Set([...room.pendingBatch, ...room.later.keys()].map((i) => i.client));
  for (const client of room.leavers) if (!waiting.has(client)) cleanupClient(room, client);
}

/**
 * Edits that are too much work now, or whose sender has had too much of it, wait here until the minute is over, and so does
 * all else that has come from the same connection. That ends: after some seconds the browser goes on over REST, and comes
 * back later. But there it asks first when somebody else has changed the page, and the tab may be closed already, or in the
 * next moment, and then nobody else has these edits (review 2026-12-23). So to the room their sender is somebody who has left.
 */
function setAside(room: CollabRoom, client: CollabClient, items: PendingSyncUpdate[]): void {
  const all = [...items, ...room.pendingBatch.filter((i) => i.client === client)];
  room.pendingBatch = room.pendingBatch.filter((i) => i.client !== client);
  room.pendingUpdateCount = room.pendingBatch.length;
  let bytes = 0;
  for (const item of all) {
    const late = room.later.get(item);
    if (late) late.refused = true;
    else room.later.set(item, { since: Date.now(), refused: true });
    if (!late) bytes += item.update.byteLength;
    item.aside = true;
  }
  room.leavers.add(client);
  client.left = true;
  client.pausing = true;
  detachClient(room, client, 1013, 'too much work at once');
  const max = testWriterHooks?.laterBytes ?? { person: MAX_LATER_BYTES, all: MAX_ALL_LATER_BYTES };
  if (LaterEdits.bytes() > max.all || LaterEdits.bytes(client.userId) > max.person) {
    keepAsText(room, laterOf(room, client));
    if (!room.batchRunning) letGo(room); // otherwise when the batch is done
  } else if (bytes > 0) {
    logWarn({ msg: 'collab edits are too much work now, they are tried again', pageId: room.pageId, bytes });
  }
  tryLaterSoon(room);
}

const laterOf = (room: CollabRoom, client: CollabClient): PendingSyncUpdate[] => [...room.later.keys()].filter((i) => i.client === client);

function tryLaterSoon(room: CollabRoom): void {
  if (room.laterTimer || room.later.size === 0) return;
  const seconds = Math.min(...[...new Set([...room.later.keys()].map((i) => i.client.userId))].map(restingFor));
  room.laterTimer = setTimeout(() => {
    room.laterTimer = null;
    inBackground('late edits', enqueueRoomOp(room, () => tryLater(room)), room.pageId);
  }, testWriterHooks?.tryLaterMs ?? Math.max(1, seconds) * 1_000);
}

/** Takes in what waits in `later` of the first person whose minute is over. If it is too much work again although nothing of
 *  that minute had been used, there is no point in a third try, and its text goes into the page history. */
async function tryLater(room: CollabRoom): Promise<void> {
  const client = [...room.later.keys()].find((i) => restingFor(i.client.userId) === 0)?.client;
  if (client && !room.closed && !room.renewing) {
    if (!client.canWrite) await revalidateClientAccess(room, client);
    const items = [...room.later].filter(([i]) => i.client === client);
    if (items.length === 0) return tryLaterSoon(room); // their session is over
    const lastTry = extraWorkLeft(client.userId) === EXTRA_WORK_MS;
    for (const [, late] of items) late.refused = false;
    room.batchRunning = true;
    const settled = await handleSyncUpdateBatch(room, items.map(([i]) => i)).catch((err: unknown) => {
      logError({ msg: 'collab edit batch failed', pageId: room.pageId, error: String(err) });
      return false;
    });
    room.batchRunning = false;
    if (room.closed || room.poisoned) return;
    const again = !settled || items.some(([, late]) => late.refused);
    const old = Date.now() - items[0][1].since >= (testWriterHooks?.flushMaxRetryWindowMs ?? FLUSH_MAX_RETRY_WINDOW_MS);
    const mayNotWrite = !client.canWrite && !client.accessUnknown;
    const waiting = laterOf(room, client);
    if (!room.leavers.has(client)) {
      if (waiting.length > 0) editsLost(room.pageId, bytesOf(waiting), 'refused, or their sender may not write any more');
    } else if (mayNotWrite || (again && (old || (settled && lastTry)))) keepAsText(room, waiting);
    if (!again || !room.leavers.has(client)) for (const [item] of items) room.later.delete(item);
    letGo(room);
  }
  tryLaterSoon(room);
}

/** These edits do not go into the page any more: their text is kept in the page history (late-edits.ts). At once, or in a
 *  while if the browser still has them and may bring them again. */
function keepAsText(room: CollabRoom, items: PendingSyncUpdate[]): void {
  for (const item of items) {
    item.aside = true;
    room.later.delete(item);
  }
  for (const client of new Set(items.map((i) => i.client))) {
    const { userId, credentialEpoch, sessionId } = client;
    const newPassword = () => (credentialCloseSeq.get(userId) ?? 0) !== client.credentialSeq;
    const mayKeep = async (): Promise<boolean> => {
      const access = await runCheckCollabAccess(userId, room.pageId);
      if (!access.allowed) return false;
      if (access.credentialEpoch !== credentialEpoch && !(await knownHere(newPassword))) return false;
      if (sessionId && !(await sessionIsLive(sessionId)) && !(await knownHere(() => newPassword() || sessionCloseSeq.has(sessionId)))) return false;
      return access.canWrite || mayWriteWhenUnlocked(userId, room.pageId);
    };
    const updates = items.filter((i) => i.client === client).map((i) => i.update);
    keepText(room.pageId, userId, updates, room.doc, mayKeep, client.left === true || client.sessionOver === true);
  }
}

/** Whether a session has ended by logging out or with a new password, and not because somebody else had the token. Then the
 *  connection was closed at that moment, so all that it had sent came while the session was good. That is known here a moment
 *  after the database has it (closeSessionCollabSockets, closeUserCollabSockets). */
async function knownHere(ended: () => boolean): Promise<boolean> {
  if (!ended()) await new Promise((resolve) => setTimeout(resolve, ENDED_KNOWN_MS));
  return ended();
}
const ENDED_KNOWN_MS = 1_000;

/** The session of `client` has ended, so nothing of theirs is written any more, and nothing more is taken from them. What the
 *  room had received before that goes into the page history if they have logged out or have a new password, and may still
 *  write the page (keepAsText asks). */
function endSession(room: CollabRoom, client: CollabClient, reason: string): void {
  client.sessionOver = true; // for what is in a batch at this moment (handleSyncUpdateBatch)
  client.canWrite = false;
  client.accessGeneration += 1;
  const waiting = room.pendingBatch.filter((i) => i.client === client);
  room.pendingBatch = room.pendingBatch.filter((i) => i.client !== client);
  room.pendingUpdateCount = room.pendingBatch.length;
  keepAsText(room, [...laterOf(room, client), ...waiting]);
  cleanupClient(room, client, 4003, reason);
}

/** The room ends, or its document is replaced: whatever waits of people who have left cannot go into it any more. `forbidden`:
 *  it ends because of forbidden content of these people, and nothing of theirs is kept. When nobody can be named for it,
 *  the text of all is kept: only text gets into the history, and somebody honest may be among them. */
function keepWhatWaits(room: CollabRoom, forbidden?: string[]): void {
  for (const item of room.pendingBatch) if (room.leavers.has(item.client)) room.later.set(item, { since: 0, refused: true });
  room.pendingBatch = room.pendingBatch.filter((i) => !room.later.has(i));
  room.pendingUpdateCount = room.pendingBatch.length;
  for (const item of room.later.keys()) {
    if (!forbidden?.includes(item.client.userId)) continue;
    editsLost(room.pageId, item.update.byteLength, 'the page was closed because of forbidden content');
    room.later.delete(item);
  }
  keepAsText(room, [...room.later.keys()]);
}

/** Takes in every edit received so far, those held after a failure included. False when some could not be stored. */
async function takeReceivedEdits(room: CollabRoom): Promise<boolean> {
  const last = room.pendingBatch.at(-1);
  while (last && room.pendingBatch.includes(last)) {
    if (room.batchTimer) clearTimeout(room.batchTimer);
    room.batchTimer = null;
    if (!(await runPendingBatch(room))) return false;
  }
  return true;
}

/**
 * Edits the server could not store, through no fault of their senders (database down, a transaction timing out, a bug),
 * go back to the head of the queue and are tried again with the backoff of a failed save: Yjs updates may be applied
 * twice, but one that is dropped leaves its sender believing it is saved. After the retry window the senders are
 * disconnected instead: they still have the edits, reconnect, and send them again. Those of somebody who has left are
 * kept, as nobody else has them.
 */
function holdBatch(room: CollabRoom, batch: PendingSyncUpdate[]): void {
  if (room.batchAttempt === 0) room.batchFailingSince = Date.now();
  room.batchAttempt += 1;
  if (Date.now() - room.batchFailingSince >= (testWriterHooks?.flushMaxRetryWindowMs ?? FLUSH_MAX_RETRY_WINDOW_MS)) {
    const kept = batch.filter((i) => room.leavers.has(i.client));
    logError({
      msg: 'collab edits not stored, senders disconnected to send them again',
      pageId: room.pageId,
      updates: batch.length,
      keptOfPeopleWhoLeft: kept.length,
    });
    for (const { client } of batch) if (!room.leavers.has(client)) cleanupClient(room, client, 1013, 'edits could not be stored');
    room.batchAttempt = 0;
    if (kept.length === 0) return;
    room.batchFailingSince = Date.now();
    room.batchAttempt = 1;
    batch = kept;
  }
  room.pendingBatch.unshift(...batch);
  room.pendingUpdateCount += batch.length;
  room.batchScheduled = true;
  room.batchTimer = setTimeout(() => {
    room.batchTimer = null;
    inBackground('edit batch', enqueueRoomOp(room, () => runScheduledBatch(room)), room.pageId);
  }, retryDelayMs(room.batchAttempt));
}

/** Puts each sender's small held updates together. Somebody who types without a pause sends about ten a second, so
 *  MAX_PENDING_UPDATES would be reached 20 seconds into an outage. Runs when a message arrives, whoever sent it, so
 *  what cannot be put together stays as it is and is nobody's fault here. */
function mergeHeldUpdates(room: CollabRoom): void {
  if (extraWorkLeft(room.pageId) === 0) return; // made to be slow: they stay as they are
  const bySender = new Map<CollabClient, PendingSyncUpdate[][]>();
  for (const item of room.pendingBatch) {
    const groups = bySender.get(item.client);
    const last = groups?.at(-1);
    if (last && bytesOf(last) + item.update.byteLength <= MAX_MERGED_BYTES) last.push(item);
    else if (groups) groups.push([item]);
    else bySender.set(item.client, [[item]]);
  }
  room.pendingBatch = [...bySender.values()].flat().flatMap((items) => {
    if (items.length === 1) return items;
    try {
      return [{ ...items[0], update: putTogether(room.pageId, items.map((i) => i.update)), answers: items.flatMap((i) => i.answers) }];
    } catch (err) {
      logWarn({ msg: 'collab held edits not merged', pageId: room.pageId, updates: items.length, error: String(err) });
      return items;
    }
  });
  room.pendingUpdateCount = room.pendingBatch.length;
}

const bytesOf = (items: PendingSyncUpdate[]): number => items.reduce((n, i) => n + i.update.byteLength, 0);

/** A frame or update that no client of ours produces: its sender is closed as for any malformed frame, and the refusal
 *  counts towards the suspension of an account that keeps sending them (noteCollabRefusal). */
function refuseMalformed(room: CollabRoom, client: CollabClient): void {
  cleanupClient(room, client, 4002, 'malformed protocol frame');
  noteCollabRefusal(room.pageId, client.userId);
}

/**
 * A copy of the room's document, to try updates on. What the room holds parked (updates waiting for something it does
 * not have) is carried over as it is, because the next update may bring what it waits for. Encoded with the rest of the
 * document it would be merged into it, and contradictory updates then behave differently on the copy than on the room.
 */
function copyOfRoomDoc(room: CollabRoom, withoutParked: boolean): Y.Doc {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, encodeIntegratedState(room.doc), 'server');
  if (withoutParked) return copy;
  // Not copied: takeIn never changes them, it puts others in their place.
  copy.store.pendingStructs = room.doc.store.pendingStructs;
  copy.store.pendingDs = room.doc.store.pendingDs;
  return copy;
}

function holdsParked(room: CollabRoom): boolean {
  return room.doc.store.pendingStructs !== null || room.doc.store.pendingDs !== null;
}

/** Forgets what the room holds parked. Returns those who sent it: they still have it and must send it again, which a
 *  reconnect does. It is not held against them: parked content is often honest (keystrokes sent before the first sync),
 *  and what makes it throw can come from somebody else. */
function dropParkedContent(room: CollabRoom): CollabClient[] {
  const owners = [...room.clients.values()].filter((c) => room.parkedUpdates.has(c.userId));
  logWarn({ msg: 'collab parked edits dropped, asking for them again', pageId: room.pageId, connections: owners.length });
  room.doc.store.pendingStructs = null;
  room.doc.store.pendingDs = null;
  return owners;
}

/** Whether these updates can be applied to `state`, encoded and checked. True as well when that takes too long. */
function usableOn(state: Uint8Array, items: PendingSyncUpdate[]): boolean {
  const probe = new Y.Doc();
  let usable = true;
  try {
    within(1_000, () => {
      Y.applyUpdate(probe, state, 'server');
      for (const item of items) takeIn(probe, item.update, 'candidate');
      Y.encodeStateAsUpdate(probe);
      validateYDoc(probe);
    });
  } catch (err) {
    usable = err instanceof TooMuchWork;
  }
  probe.destroy();
  return usable;
}

/** Takes a batch of received updates into the room. False when the server could not, and the batch is to be kept. */
async function handleSyncUpdateBatch(room: CollabRoom, batch: PendingSyncUpdate[]): Promise<boolean> {
  if (room.closed || room.poisoned) return true;

  // A batch that throws is applied again one sender at a time, so that the others' updates go in. A sender is refused
  // only for updates that throw on the room's document by themselves (review 2026-12-22: two messages of one editor got
  // another one refused and suspended for typing). When what the room holds parked is the cause, that goes instead; when
  // it is what another sender of the batch has just added, the sender is asked to send its document again.
  // A batch that breaks a rule is dealt with in the same way, if nobody can be named for it or it was too much work to
  // judge (findInvalidSenders): with many people or a large page everybody was sent away then, again and again, or even
  // suspended for what one of them did. It goes in halves: what is fine goes in at once, and among 50 who is not is alone
  // after six rounds. One sender's updates can always be judged. Forbidden content whose sender is named closes the room
  // if it did not wait there.
  // Every attempt reads the whole page, so between two of them other pages get their turn.
  const attempts: Array<{ sent: PendingSyncUpdate[]; withoutParked: boolean; patience: number; proven?: Proven }> = [
    { sent: batch, withoutParked: false, patience: 1 },
  ];
  let stateBefore: Uint8Array | null = null;
  let refused = false;
  let stored = true;
  while (attempts.length > 0 && stored) {
    const { sent, withoutParked, patience, proven } = attempts.shift()!;
    // Sent while the database could not say whether the sender may still write: ask again before anything is used.
    for (const { client } of sent) {
      if (client.accessUnknown) await revalidateClientAccess(room, client);
      if (client.accessUnknown) return false;
    }
    const items = sent.filter((item) => stillCounts(room, item));
    // Whoever may write after all (the rights changed, not this one) is asked to send again; the join asks once more.
    // Whoever is still here and may only read by now stays: like any edit of a reader it is not taken in, and it is asked
    // for when the person may write again. Closing with 4003 is for good: the browser does not come back after it.
    const again = sent.filter((item) => !stillCounts(room, item) && item.client.canWrite);
    keepAsText(room, [...again, ...sent.filter((item) => item.client.sessionOver && !item.aside)]);
    for (const { client } of again) if (client.canWrite) cleanupClient(room, client, 1013, 'edits needed again');
    if (items.length < sent.length) refused = true;
    if (items.length === 0) continue;
    const outcome = await applyBatch(room, items, withoutParked, patience, proven);
    if (typeof outcome !== 'boolean' || attempts.length > 0) await new Promise((resolve) => setImmediate(resolve));
    if (room.closed && !room.poisoned) {
      const untried = [...(typeof outcome === 'boolean' ? [] : items), ...attempts.flatMap((a) => a.sent)];
      keepAsText(room, untried.filter((i) => i.client.left && !i.aside)); // the others go on with it in the new document
    }
    if (room.closed || room.poisoned) return true;
    if (typeof outcome === 'boolean') {
      stored = outcome;
      continue;
    }
    if (outcome === 'access changed') {
      attempts.unshift({ sent: items, withoutParked, patience, proven }); // built again without the sender who may not write any more
      continue;
    }
    if (outcome === 'server busy') {
      if (patience > 1) return false; // the batch is held and tried again later
      attempts.unshift({ sent: items, withoutParked, patience: room.cost.busy, proven });
      continue;
    }
    const senders = [...new Set(items.map((i) => i.client))];
    const refusal = typeof outcome === 'object' ? outcome : null;
    const tooMuch = outcome === 'too much work';
    if (senders.length > 1 && !refusal?.whole) {
      stateBefore ??= encodeIntegratedState(room.doc);
      const half = senders.slice(0, senders.length / 2);
      for (const first of [true, false]) {
        attempts.push({ sent: items.filter((i) => half.includes(i.client) === first), withoutParked: false, patience: 1 });
      }
    } else if (!withoutParked && (refusal ? !refusalIsTheirs(room, senders[0]) : holdsParked(room))) {
      attempts.unshift({ sent: items, withoutParked: true, patience: 1, proven: refusal?.proven?.() });
    } else {
      if (tooMuch) {
        restFromLive(senders[0].userId);
        setAside(room, senders[0], items);
      } else if (refusal) {
        const named = refusal.proven?.().offenders.map((o) => o.userId);
        await refusal.carryOut();
        if (room.poisoned) {
          const others = [...items, ...attempts.flatMap((a) => a.sent)].filter((i) => i.client.left && !i.aside);
          keepAsText(room, others.filter((i) => !named?.includes(i.client.userId)));
          return true;
        }
      } else if (!stateBefore || !usableOn(stateBefore, items)) {
        refuseMalformed(room, senders[0]);
      } else {
        keepAsText(room, items);
        cleanupClient(room, senders[0], 1013, 'edits needed again');
      }
      refused = true;
    }
  }
  // What a sender still has parked now may be waiting for the updates that were refused: it sends its document again.
  if (refused) {
    for (const { client } of batch) {
      if (room.clients.has(client.id) && room.parkedUpdates.has(client.userId)) cleanupClient(room, client, 1013, 'edits needed again');
    }
  }
  if (!stored) return false;
  answersTakenIn(batch);
  for (const { client } of batch) askForMissing(room, client);
  return stored;
}

/** Whether an update may still be written: its sender may write, and has been allowed to all the time since it arrived.
 *  Somebody who has left cannot send it again after a change of rights, so there the answer of the recheck directly
 *  before the write decides (applyBatch). */
function stillCounts(room: CollabRoom, { client, accessGeneration }: PendingSyncUpdate): boolean {
  if (room.leavers.has(client)) return client.canWrite;
  return room.clients.has(client.id) && client.canWrite && accessGeneration === client.accessGeneration;
}

/** The server never took in an update that this sender's later ones build on, so those wait, and so would everything
 *  the sender types from now on. The answer to sync step 1 brings what is missing. Asked once until nothing of the
 *  sender waits any more: whoever cannot or will not answer is not asked again and again. */
function askForMissing(room: CollabRoom, client: CollabClient): void {
  if (!room.parkedUpdates.has(client.userId)) client.askedForMissing = false;
  else if (room.clients.has(client.id) && !client.askedForMissing) {
    client.askedForMissing = true;
    sendSyncStep1(room, client);
  }
}

function questionOver(question: Question): void {
  if (question.over) return;
  question.over = true;
  question.onOver?.();
}

/** What came with these answers is in the document, or nothing of it will ever be. */
function answersTakenIn(items: Array<Pick<PendingSyncUpdate, 'client' | 'answers'>>): void {
  for (const { client, answers } of items) client.questions = client.questions.filter((q) => !answers.includes(q));
}

const answerExpected = (askedAt: number): boolean => Date.now() - askedAt < ANSWER_EXPECTED_MS;

/** Whether what this person has waiting may still turn out to be honest. What an honest browser sends before it has the
 *  server's question can build on something the server lacks; the answer brings that, and after it nothing of theirs waits
 *  any more. Whoever has answered and still has something waiting has left it there. The oldest question of a connection
 *  counts: whoever never answers is not waited for again because of the next one. */
function mayStillAnswer(room: CollabRoom, userId: string): boolean {
  if (answerExpected(room.leftAsked.get(userId) ?? 0)) return true;
  return members(room).some((c) => c.userId === userId && c.questions.length > 0 && answerExpected(c.questions[0].askedAt));
}

/** Asks for everything the client's document has and the server lacks. */
function sendSyncStep1(room: CollabRoom, client: CollabClient, onOver?: () => void): void {
  client.questions.push({ askedAt: Date.now(), over: false, onOver });
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, MSG_SYNC);
  syncProtocol.writeSyncStep1(enc, room.doc);
  sendBinary(client.socket, encoding.toUint8Array(enc));
}

/** True: the updates are settled (applied, or refused with their senders told). False: they could not be stored.
 *  'access changed': a sender may not write any more (stillCounts), and nothing has happened yet.
 *  'throws': they cannot be used together with what the room holds, and nothing has happened yet: everything is tried on
 *  a copy, and room.doc is touched only once the copy has taken all of it and the result is stored. A Refusal: they break
 *  a rule, and nothing has happened yet either. `withoutParked` applies them without what the room holds parked, which is
 *  dropped if that works; `proven` says who is then rejected for it.
 *  'too much work': like 'throws', but trying them was stopped (Attempt). 'server busy': the same, through no fault of
 *  the senders, and `patience` helps. */
async function applyBatch(
  room: CollabRoom,
  validItems: PendingSyncUpdate[],
  withoutParked: boolean,
  patience: number,
  proven?: Proven,
): Promise<boolean | 'throws' | 'access changed' | 'too much work' | 'server busy' | Refusal> {
  if (room.oversized) {
    const notified = new Set<CollabClient>();
    for (const item of validItems) {
      if (notified.has(item.client)) continue;
      notified.add(item.client);
      sendJson(item.client.socket, {
        type: 'error',
        code: 'doc_too_large',
        message: 'Document exceeds the 8 MB collaboration size limit.',
      });
    }
    return true;
  }

  const parkedBefore: ReadonlyMap<string, Uint8Array> = withoutParked ? new Map() : room.parkedUpdates;
  const several = validItems.some((i) => i.client !== validItems[0].client);
  // Coalesce validation on a single throwaway Y.Doc clone for the whole batch.
  let candidate: Y.Doc;
  let nextParked: Map<string, Uint8Array>;
  let state: Uint8Array;
  let sv: Uint8Array;
  let text: string | undefined;
  // What each sender's updates leave parked, read after each update from that update alone (review 2026-12-21:
  // the room's net pending size cannot tell, since one update can integrate an old park and park something new).
  const newlyParked = new Map<string, Uint8Array[]>();
  const attempt = new Attempt(room, validItems, parkedBefore, newlyParked, patience);
  let accepted = false;
  try {
    // With the parked content, on purpose (round 3): the candidate must integrate the gap the batch fills — a
    // pending update's dependencies include room.doc's pending content, which the integrated-only encoding would
    // not carry.
    candidate = attempt.copy(() => copyOfRoomDoc(room, withoutParked));
  } catch (err) {
    if (!(err instanceof TooMuchWork)) {
      restartRoom(room, err);
      return 'throws'; // the room is closed, and none of these are stored
    }
    if (err.starved > 0) return 'server busy';
    renewSoon(room, 0);
    return false;
  }
  try {
    attempt.takeIn(() => {
      for (const item of validItems) {
        attempt.turnTo(item.client.userId);
        takeIn(candidate, item.update, 'candidate', false, () => attempt.turnTo(null));
        attempt.turnTo(item.client.userId);
        if (candidate.store.pendingStructs === null && candidate.store.pendingDs === null) continue;
        const part = parkedPart(item.update, candidate);
        if (part === null) continue;
        const own = newlyParked.get(item.client.userId);
        if (own) own.push(part);
        else newlyParked.set(item.client.userId, [part]);
      }
    });
    // Pen test 2026-11-29 M1 follow-up (round 3): an update whose dependencies this room does not have
    // (honest clients send those on every reconnect: edits typed offline reach the server only in the
    // client's sync step 2, and keystrokes flushed before that reply dangle) stays ALLOWED — Yjs parks it
    // in store.pendingStructs/pendingDs. The raw pending bytes must simply never leave the process, so the
    // state that is persisted and kept as lastGoodState below is the INTEGRATED content only. Round 4
    // (pen-test review) counted pending content toward the size of the page as well, so that nobody can park
    // unbounded bytes. That is what holdParkedToCap is for: here it let two accounts lock the page for everybody.
    // Refused like the other size limits: the room stays open for everybody else, and nobody goes on typing into a page
    // that no longer takes anything in.
    const result = attempt.read(candidate, () => {
      const integrated = encodeIntegratedState(candidate);
      return { state: integrated, validation: integrated.byteLength > MAX_YDOC_BYTES ? null : validateYDoc(candidate) };
    });
    const { validation } = result;
    state = result.state;
    const cameIn = () => whoseWaitingCameIn(room, validItems, Y.decodeStateVector(Y.encodeStateVector(candidate)));
    if (validation === null) {
      return {
        proven: cameIn,
        carryOut() {
          const { client } = validItems[0];
          sendJson(client.socket, { type: 'error', code: 'doc_too_large', message: 'Document exceeds the 8 MB collaboration size limit.' });
          refuseSender(room, client, 'document over a size limit');
        },
      };
    }
    if (!validation.valid) {
      // Of several people, who goes over a limit shows when their edits are taken in one after the other.
      const people = new Set([...validItems.map((i) => i.client.userId), ...room.parkedUpdates.keys()]).size;
      const senders = several && validation.kind === 'limit' ? null : attempt.findCulprit(people, () => findInvalidSenders(room, validItems, candidate, newlyParked));
      const nobody = !senders?.length;
      if (validation.kind === 'limit' && nobody) {
        // Only a size limit broke, and the sender's own content does not break it by itself (pen test 2026-12-21 F3): it
        // is refused, and nobody is banned or audited. The room keeps its state and its other editors.
        return { proven: cameIn, carryOut: () => refuseSender(room, validItems[0].client, 'document over a size limit') };
      }
      const reason = validation.reason ?? 'validation failed';
      return { whole: !nobody, proven: () => ({ offenders: senders ?? [], reason }), carryOut: () => poisonRoom(room, senders ?? [], reason, nobody) };
    }
    // The senders' parked content once this batch is applied (the candidate is room.doc after the batch): each batch
    // sender's earlier content plus what this batch parked, and every other record, less whatever has integrated
    // (whoever's batch integrated it, re-review #1), so an owner whose content has all integrated drops out, and all
    // go when nothing is parked.
    const batchUsers = new Set(validItems.map((i) => i.client.userId));
    if (candidate.store.pendingStructs === null && candidate.store.pendingDs === null) {
      nextParked = new Map();
    } else {
      nextParked = new Map(parkedBefore);
      attempt.takeIn(() => {
        const candidateSv = Y.decodeStateVector(Y.encodeStateVector(candidate));
        for (const [userId, record] of parkedBefore) {
          if (batchUsers.has(userId)) continue;
          attempt.turnTo(userId);
          if (!parkedIntegratesIn(record, candidateSv)) continue;
          const kept = parkedPart(record, candidate, true);
          if (kept === null) nextParked.delete(userId);
          else nextParked.set(userId, kept);
        }
        for (const userId of batchUsers) {
          const own = [...(parkedBefore.has(userId) ? [parkedBefore.get(userId)!] : []), ...(newlyParked.get(userId) ?? [])];
          if (own.length === 0) continue;
          attempt.turnTo(userId);
          const kept = parkedPart(Y.mergeUpdatesV2(own), candidate, true);
          if (kept === null) nextParked.delete(userId);
          else nextParked.set(userId, kept);
        }
        for (const [userId, record] of nextParked) { // found out here, where it is limited, and known from then on
          attempt.turnTo(userId);
          sentBytes(record);
          firstClocks(record);
        }
      });
    }
    // Guests (section 10, item 4): while the page is guest-reachable, page links and mentions are refused. The
    // senders' local copies now differ from the room, so they are told why and reloaded; the room is unchanged.
    // room.guestReachable is only a cache: it is re-read whenever the candidate holds unsafe nodes, so a cached
    // false (a first grant or invite that committed while the room was loading, or in another process) never lets
    // a page link through, and a cached true does not block members after the last guest is gone.
    const guestUnsafe = guestsEnabled() && docHasGuestUnsafeNodes(validation.sanitizedJson);
    if (guestUnsafe) {
      // A failed re-read keeps the room guest-reachable (fail closed).
      room.guestReachable = await pageIsGuestReachable(room.pageId).catch(() => true);
    }
    if (guestUnsafe && room.guestReachable) {
      return {
        proven: () => whoseWaitingLinks(room, validItems),
        carryOut() {
          const { client } = validItems[0];
          sendJson(client.socket, { type: 'error', code: 'guest_clean_doc', message: GUEST_CLEAN_DOC_MESSAGE });
          sendJson(client.socket, { type: 'reload', reason: 'guest_clean_doc' });
          // The tab may be closed by now, or run an app that cannot take out the link: the words around it are no less honest.
          keepAsText(room, validItems);
          cleanupClient(room, client, 4009, 'guest_clean_doc');
        },
      };
    }
    sv = Y.encodeStateVector(candidate);
    text = validation.sanitizedJson;
    accepted = true;
  } catch (err) {
    if (!(err instanceof TooMuchWork)) return 'throws';
    return err.starved > 0 ? 'server busy' : 'too much work';
  } finally {
    attempt.settle(accepted);
    candidate.destroy();
  }

  // Re-verify immediately before persisting that every sender may still write. A connected one is rechecked every few
  // seconds and closed when its access ends; for one who has left, or whose rights have just changed so that a recheck is
  // under way, the database is asked now. Asked again when a right has changed meanwhile, and when the answer was not a yes
  // and did not count, because a newer recheck is under way. Edits that arrive while the page is being replaced or locked wait
  // for the end of that, and then everybody is asked. Not for ever: a held batch counts as unsaved, and no further write
  // from outside gets past it.
  const allCount = () => validItems.every((item) => stillCounts(room, item));
  if (!allCount()) return 'access changed';
  const senders = [...new Set(validItems.map((i) => i.client))];
  let asked = senders.filter((c) => room.leavers.has(c) || c.rechecks > 0);
  const changes = () => asked.reduce((n, c) => n + c.accessGeneration, 0);
  for (let seen = -1, again = false, rounds = 0, end; (end = replacementEnd(room.pageId)) || again || seen !== changes(); rounds++) {
    if (rounds === MAX_WAITS_BEFORE_STORE) return false;
    if (end) {
      await end;
      asked = senders;
    }
    seen = changes();
    again = (await Promise.all(asked.map((c) => revalidateClientAccess(room, c)))).includes(false);
  }

  // The page's document may be replaced under this batch. Those who are connected still have their edits; for somebody who
  // has left, the batch goes into the page history.
  const keepForWhoLeft = async (): Promise<boolean> => {
    const author = senders.find((c) => c.left);
    return !author || keepInHistory(room.pageId, text, author.userId);
  };
  if (room.closed || room.poisoned) {
    await keepForWhoLeft();
    return true;
  }
  if (senders.some((c) => c.accessUnknown)) return false;
  if (!allCount()) return 'access changed';

  // Persist durable state BEFORE mutating live room or broadcasting. Guest edits are re-authorised in the database.
  const guests = new Set(validItems.map((i) => i.client).filter((c) => c.isGuest));
  const guestActorIds = Array.from(new Set([...guests].map((c) => c.userId)));
  try {
    if (testWriterHooks?.beforeBatchPersist) await testWriterHooks.beforeBatchPersist(room.pageId);
    await systemPersistYdoc(room.pageId, state, sv, room.docBlockVersion, guestActorIds);
  } catch (err) {
    if (isOutOfDate(err)) return (await keepForWhoLeft()) && replaceOutdatedRoom(room);
    logWarn({ msg: 'collab persist before broadcast failed', pageId: room.pageId, error: String(err) });
    if (room.batchAttempt === 0) {
      for (const client of new Set(validItems.map((i) => i.client))) {
        sendJson(client.socket, {
          type: 'error',
          code: 'persist_failed',
          message: 'Failed to persist document update.',
        });
      }
    }
    // The write is also refused when a guest in the batch has just lost the grant: that guest is closed now, so that
    // only updates that may be written are tried again.
    for (const client of guests) await revalidateClientAccess(room, client, { reason: 'access_changed' });
    return false;
  }

  // The document these edits belong to is being replaced: they wait until that is done (the room is closed) or undone.
  for (let end = replacementEnd(room.pageId); end; end = replacementEnd(room.pageId)) await end;
  if (room.closed || room.poisoned) {
    await keepForWhoLeft();
    return true;
  }
  const sendAgain = withoutParked ? dropParkedContent(room) : [];

  // Pen test 2026-11-29 M1 (design section 10.4): broadcast the doc's OWN post-GC update bytes, never the
  // client's raw update. A single transaction can insert and then delete text; the client's raw bytes carry the
  // deleted string, but Yjs emits 'update' only AFTER it garbage-collects the transaction's deleted items
  // (room.doc has the default gc: true), so the captured bytes never contain deleted content.
  room.lastGoodState = state;
  const serverUpdatesByItem = new Map<PendingSyncUpdate, Uint8Array[]>();
  // Updates that may have let in what somebody else's was waiting with: their own sender needs that as well.
  const releasing = new Set<PendingSyncUpdate>();
  for (const item of validItems) {
    // Only updates that actually change the doc count as an edit: an empty sync-step-2 reply from a
    // joining peer must not make that peer the attributed editor.
    let changed = false;
    if (holdsParked(room)) releasing.add(item);
    const captured: Uint8Array[] = [];
    const onChange = (update: Uint8Array): void => {
      changed = true;
      captured.push(update);
    };
    const onApplied = (tr: Y.Transaction): void => noteMentionAuthors(tr, item.client.userId, (id) => room.ids.ownerOf(id), room.mentionAuthors);
    room.doc.on('update', onChange);
    room.doc.on('afterTransaction', onApplied);
    try {
      takeIn(room.doc, item.update, item.client);
    } catch (err) {
      // Its copy took the same updates a moment ago and that state is stored, so nothing in the batch is lost.
      room.lastEditorId = item.client.userId;
      room.dirtyMaterialize = true;
      restartRoom(room, err);
      return true;
    } finally {
      room.doc.off('update', onChange);
      room.doc.off('afterTransaction', onApplied);
    }
    if (!changed) continue;
    serverUpdatesByItem.set(item, captured);
    room.lastEditorId = item.client.userId;
    if (room.contributors.size < 20) {
      room.contributors.add(item.client.userId);
    }
  }
  room.parkedUpdates = nextParked;
  room.dirtyPersist = false;

  for (const item of validItems) {
    const captured = serverUpdatesByItem.get(item);
    if (!captured) continue; // an item that produced no update sends nothing
    for (const update of captured) {
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MSG_SYNC);
      syncProtocol.writeUpdate(enc, update);
      const encoded = encoding.toUint8Array(enc);
      for (const c of room.clients.values()) {
        if (c !== item.client || releasing.has(item)) {
          sendBinary(c.socket, encoded);
        }
      }
    }
  }

  if (proven?.counted) {
    for (const { userId } of proven.offenders) noteCollabRefusal(room.pageId, userId);
  } else if (proven) {
    const ids = proven.offenders.map((o) => o.userId);
    await rejectSenders(room, ids, members(room).filter((c) => ids.includes(c.userId)), proven.reason, ids.length === 0);
  }
  for (const owner of sendAgain) cleanupClient(room, owner, 1013, 'edits needed again');
  answersTakenIn(validItems);
  holdParkedToCap(room);
  // Every browser that joins answers with an update that changes nothing: that is no edit to be saved.
  if (serverUpdatesByItem.size > 0) scheduleMaterialize(room);
  if (room.cost.tooSlow) renewSoon(room, RENEWAL_NOTICE_MS);
  return true;
}

/**
 * A page can be made slow with edits that are cheap one by one, and stays slow for everybody who types there or opens it,
 * because a live document keeps how it came about. It then gets a new one, made from its text as when it is opened for
 * the first time. Nobody may type while that is done, about two seconds: their browsers are told first, so that what is on
 * its way still arrives and goes into the old document. What is typed all the same stays on the screen and is asked about.
 */
function renewSoon(room: CollabRoom, noticeMs: number): void {
  if (room.renewing || room.closed || !room.cost.renewalHelps(room.doc)) return;
  logWarn({ msg: 'collab page has become slow, it gets a new document', pageId: room.pageId, extraMs: Math.round(room.cost.over) });
  room.renewing = true;
  for (const c of room.clients.values()) sendJson(c.socket, { type: 'readOnly', ...mayType(room, c) });
  renewIn(room, noticeMs, 1);
}

/**
 * What a browser is told about its rights.
 * `renewing`: this person may write, only not until the page has its new document. A browser that knows it keeps what is typed until then.
 * `linksRefused`: page links and mentions are refused here (applyBatch), so its editor offers none. Only somebody who may write is
 * told, and they would be told by the refusal as well: to everybody else it would say that the page has guests.
 */
function mayType(room: CollabRoom, client: CollabClient): { readOnly: boolean; renewing?: true; linksRefused?: true } {
  client.linksRefused = client.canWrite && room.guestReachable;
  return {
    readOnly: !client.canWrite || room.renewing,
    ...(client.canWrite && room.renewing && { renewing: true }),
    ...(client.linksRefused && { linksRefused: true }),
  };
}

function renewIn(room: CollabRoom, ms: number, attempt: number): void {
  room.renewTimer = setTimeout(() => {
    inBackground('new document', enqueueRoomOp(room, () => renewDocument(room, attempt)), room.pageId);
  }, ms);
}

async function renewDocument(room: CollabRoom, attempt: number): Promise<void> {
  // Copying the document may take three times as long as when it was stopped (Attempt.copy). If that is not enough
  // either, it takes in nothing more: whoever sent it still has it.
  room.cost.stuck = false;
  const taken = await takeReceivedEdits(room);
  if (room.closed) return;
  if (!(taken || room.cost.stuck) || !(await materializeRoomState(room))) return renewIn(room, retryDelayMs(attempt), attempt + 1);
  if (room.closed) return;
  const forgotten = await forgetStoredState(room.pageId);
  if (room.closed) return;
  // Nobody can type until it has worked, so it is tried until the database is back.
  if (!forgotten) return renewIn(room, retryDelayMs(attempt), attempt + 1);
  startOver(room);
}

/** The old document of the page is deleted: everybody here gets the new one. */
function startOver(room: CollabRoom): void {
  // Too much work, or received since: these edits do not fit the new document.
  keepAsText(room, room.pendingBatch.splice(0));
  const writers = [...room.clients.values()].filter((c) => c.canWrite || c.accessUnknown);
  invalidateActiveRoom(room.pageId);
  for (const client of writers) hearOut(room, client);
}

/** Those that are heard out: ends it for each of them. */
const heardOut = new Set<() => void>();

/**
 * The page has its new document, and this browser hears of it only now: what it sends until then, such as the last letters
 * of a tab that is being closed, belongs to the old one. Until 2026-12-23 it was dropped without a word. Its text goes into
 * the page history, unless the browser brings it into the new document. Whether the person may write is asked right before
 * that (keepAsText), and once they have logged out or have a new password, nothing more is taken from them.
 */
function hearOut(room: CollabRoom, client: CollabClient): void {
  const { socket, userId, sessionId } = client;
  const late: PendingSyncUpdate[] = [];
  const signedOut = () => (credentialCloseSeq.get(userId) ?? 0) !== client.credentialSeq || (sessionId !== undefined && sessionCloseSeq.has(sessionId));
  const onMessage = (raw: Buffer, isBinary?: boolean): void => {
    if (isBinary === false) return;
    const lost = (why: string) => editsLost(room.pageId, raw.byteLength, why);
    try {
      const update = lateUpdate(room, userId, raw);
      if (!update) return;
      if (signedOut()) lost('their sender has signed out');
      else if (late.length >= MAX_PENDING_UPDATES || bytesOf(late) + update.byteLength > MAX_UPDATE_BYTES) lost('too much for a document that has been replaced');
      else return void late.push({ client, update, accessGeneration: client.accessGeneration, answers: [] });
    } catch (err) {
      lost(`not readable: ${String(err)}`);
    }
    end();
  };
  const end = (): void => {
    if (!heardOut.delete(end)) return;
    clearTimeout(timer);
    socket.off('message', onMessage);
    socket.off('close', end);
    if (late.length > 0) keepAsText(room, late);
  };
  const timer = setTimeout(end, testWriterHooks?.hearOutMs ?? HEAR_OUT_MS);
  heardOut.add(end);
  socket.on('message', onMessage);
  socket.on('close', end);
}

/** The edit in a message for a document that has been replaced; null when it is another message. Throws when it is no good. */
function lateUpdate(room: CollabRoom, userId: string, raw: Buffer): Uint8Array | null {
  if (raw.byteLength > MAX_UPDATE_BYTES) throw new Error('too large');
  const decoder = decoding.createDecoder(new Uint8Array(raw));
  if (decoding.readVarUint(decoder) !== MSG_SYNC) return null;
  const syncType = decoding.readVarUint(decoder);
  if (syncType === syncProtocol.messageYjsSyncStep1) return null;
  const received = decoding.readVarUint8Array(decoder);
  const update = room.ids.admit(received, assertUsableUpdate(received), room.doc, { userId, own: syncType === syncProtocol.messageYjsUpdate }, () => true);
  if (!update) throw new Error('under the id of somebody else');
  return update;
}

/** The page is opened from its document block next time. Only when everything is in there. False when the database did not do it. */
async function forgetStoredState(pageId: string): Promise<boolean> {
  try {
    await appUserPrisma.$executeRawUnsafe(`SELECT public.collab_system_delete_ydoc($1)`, pageId);
    return true;
  } catch (err) {
    logWarn({ msg: 'collab slow document not removed', pageId, error: String(err) });
    return false;
  }
}

/** Before a page closes that has everything in its document block: what the last edits did to it has not shown yet. */
async function forgetIfSlowToOpen(room: CollabRoom): Promise<void> {
  if (!room.renewing) { // otherwise it has been found out already
    try {
      if (room.cost.uncopied) new Attempt(room, [], new Map(), new Map(), 1).copy(() => copyOfRoomDoc(room, true)).destroy();
    } catch (err) {
      logWarn({ msg: 'collab page not copied before it closed', pageId: room.pageId, error: String(err) });
    }
    if (!room.cost.slowToOpen || !room.cost.renewalHelps(room.doc)) return;
  }
  await forgetStoredState(room.pageId);
}

async function getOrCreateRoom(pageId: string, userId: string, workspaceId: string): Promise<CollabRoom> {
  const existing = rooms.get(pageId);
  if (existing && !existing.closed) return existing;

  const inflight = roomInitPromises.get(pageId);
  if (inflight) return inflight;

  const promise = (async () => {
    // An invalidated room's unsaved edits, or a queued document, are being written: load after that write, not before it.
    for (let write; (write = writeBeforeLoad(pageId)); ) await write;
    // An invalidation that arrives while the room is loading (a first guest grant, a REST write) would otherwise
    // be lost: the room is not in `rooms` yet. Such a load is thrown away and repeated.
    // Only marked stale with JOTBURY_GUESTS on (invalidateActiveRoom), and capped so a stream of external writes can
    // never keep a room from opening; a thrown-away load's document is destroyed.
    let loaded: Awaited<ReturnType<typeof loadRoomInitialState>>;
    let attempts = 0;
    for (;;) {
      staleRoomInits.delete(pageId);
      loaded = await loadRoomInitialState(pageId, userId);
      // Words that wait to be saved for an older version of the document cannot go into this one any more: they go into the
      // page history. If that is not possible now, the page opens all the same and they go on waiting (the retry timer).
      const waiting = pendingProjections.get(pageId);
      if (waiting && waiting.expectedVersion !== loaded.docBlockVersion && loaded.lockedReason === null) {
        logWarn({ msg: 'collab pending projection superseded', pageId });
        if (await keepInHistory(pageId, waiting.content, waiting.actorUserId)) pendingProjections.delete(pageId);
      }
      attempts += 1;
      if (!staleRoomInits.has(pageId) || attempts >= MAX_ROOM_LOAD_ATTEMPTS) break;
      loaded.doc.destroy();
    }
    const pendingProj = pendingProjections.get(pageId);
    let initialDirtyMaterialize = loaded.unsaved === true;
    let initialLastEditorId: string | null = null;
    let initialMentionAuthors = noMentionAuthors();
    // A locked room holds an empty stand-in doc, so it must never materialise; the queued projection keeps its own
    // retry timer (retryPendingProjections), which writes the projection's content, not the room's.
    if (pendingProj && loaded.lockedReason === null && loaded.docBlockVersion === pendingProj.expectedVersion) {
      initialDirtyMaterialize = true;
      initialLastEditorId = pendingProj.actorUserId;
      initialMentionAuthors = pendingProj.mentionAuthors;
    }
    const now = Date.now();
    const room: CollabRoom = {
      pageId,
      workspaceId,
      guestReachable: loaded.guestReachable,
      doc: loaded.doc,
      awareness: new awarenessProtocol.Awareness(loaded.doc),
      clients: new Map(),
      leavers: new Set(),
      leftAsked: new Map(),
      docBlockVersion: loaded.docBlockVersion,
      lastGoodState: loaded.lastGoodState,
      lockedReason: loaded.lockedReason,
      lastEditorId: initialLastEditorId,
      contributors: new Set(),
      mentionAuthors: initialMentionAuthors,
      parkedUpdates: new Map(),
      ids: new IdOwners(),
      cost: new PageCost(),
      renewing: false,
      renewTimer: null,
      dirtyPersist: false,
      dirtyMaterialize: initialDirtyMaterialize,
      degraded: false,
      lastDegradedLogAt: 0,
      lastRecheckLogAt: 0,
      poisoned: false,
      oversized: false,
      closed: false,
      flushAttempt: 0,
      secUpdateWindowStart: now,
      secUpdateCount: 0,
      secSyncStep1WindowStart: now,
      secSyncStep1Count: 0,
      secAwarenessWindowStart: now,
      secAwarenessCount: 0,
      pendingUpdateCount: 0,
      pendingBatch: [],
      batchScheduled: false,
      batchRunning: false,
      batchTimer: null,
      later: new LaterEdits(),
      laterTimer: null,
      batchAttempt: 0,
      batchFailingSince: 0,
      materializeTimer: null,
      materializeBy: 0,
      idleCloseTimer: null,
      opQueue: Promise.resolve(),
    };
    if (initialDirtyMaterialize) {
      scheduleMaterialize(room);
    }

    room.awareness.on(
      'update',
      (
        { added, updated, removed }: { added: number[]; updated: number[]; removed: number[] },
        origin: unknown,
      ) => {
        if (room.closed) return;
        const changed = added.concat(updated).concat(removed);
        if (changed.length === 0) return;

        const sourceClient = origin && typeof origin === 'object' ? (origin as CollabClient) : null;
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, MSG_AWARENESS);
        encoding.writeVarUint8Array(
          enc,
          awarenessProtocol.encodeAwarenessUpdate(room.awareness, changed),
        );
        const msg = encoding.toUint8Array(enc);
        let guestMsg: Uint8Array | null = null;
        for (const c of room.clients.values()) {
          if (c !== sourceClient) {
            if (c.isGuest) {
              guestMsg ??= awarenessMessageForGuest(room, changed);
              sendBinary(c.socket, guestMsg);
            } else {
              sendBinary(c.socket, msg);
            }
          }
        }
      },
    );

    rooms.set(pageId, room);
    return room;
  })().finally(() => {
    roomInitPromises.delete(pageId);
    staleRoomInits.delete(pageId);
  });

  roomInitPromises.set(pageId, promise);
  return promise;
}

/**
 * The database was asked about somebody's rights and did not answer. That is not a no. The connection ends all the same, so
 * that nobody is let in or stays on a guess, but with a code after which the browser comes back and asks again. A no is
 * 4003, and that is for good.
 */
const NO_ANSWER = [1013, 'access check failed'] as const;

function logNoAnswer(room: CollabRoom, err: unknown): void {
  const now = Date.now();
  if (now - room.lastRecheckLogAt < DEGRADED_LOG_INTERVAL_MS) return;
  room.lastRecheckLogAt = now;
  logWarn({ msg: 'collab access recheck failed', pageId: room.pageId, error: String(err) });
}

/** Asks the database about somebody before they are let in. `refusal` returns why not, or null for a yes; when it throws,
 *  there was no answer. Anything but a yes closes the connection. */
async function mayComeIn(room: CollabRoom, socket: CollabSocket, refusal: () => Promise<string | null>): Promise<boolean> {
  let no: string | null;
  try {
    no = await refusal();
  } catch (err) {
    logNoAnswer(room, err);
    socket.close(...NO_ANSWER);
    return false;
  }
  if (no !== null) socket.close(4003, no);
  return no === null;
}

/** Asks whether the client may still write, and acts on the answer. False when the answer was not a yes and was not
 *  acted on, because a newer recheck is under way. */
async function revalidateClientAccess(
  room: CollabRoom,
  client: CollabClient,
  opts: { reason?: string; disconnectOnError?: boolean } = {},
): Promise<boolean> {
  const gone = () => room.closed || room.poisoned || !isMember(room, client);
  if (gone()) return true;
  client.revalidationSeq += 1;
  const seq = client.revalidationSeq;
  const reason = opts.reason ?? 'access lost';
  client.rechecks += 1;
  try {
    // Pen test 2026-11-30 L3: the session liveness is read together with the access check, BEFORE the stale-result
    // guard below, so no await sits between that guard and the canWrite update (review: an await after the guard
    // let a stale revalidation restore write access a newer one had just removed).
    const [access, sessionLive, guestsGone] = await Promise.all([
      runCheckCollabAccess(client.userId, room.pageId),
      client.sessionId ? sessionIsLive(client.sessionId) : Promise.resolve(true),
      // Only that way round: with its first guest a page gets a new document, and everybody a new connection.
      room.guestReachable && pageIsGuestReachable(room.pageId).then((reachable) => !reachable, () => false),
    ]);
    // Discard stale results if the client was removed or a newer revalidation started while awaiting.
    if (gone()) return true;
    if (guestsGone) room.guestReachable = false;
    const canWriteNow = access.canWrite && room.lockedReason === null;
    if (client.revalidationSeq !== seq) {
      return access.allowed && access.credentialEpoch === client.credentialEpoch && sessionLive && canWriteNow;
    }
    if (!access.allowed) {
      client.canWrite = false;
      client.accessGeneration += 1;
      cleanupClient(room, client, 4003, reason);
      return true;
    }
    // The password was changed or reset since this socket joined: the session it came from is over.
    if (access.credentialEpoch !== client.credentialEpoch) {
      endSession(room, client, 'credentials changed');
      return true;
    }
    // Pen test 2026-11-30 L3 backstop: the session this socket joined with was ended (a logout revoked every live
    // row of it). The synchronous closer handles the normal path; this recheck catches a session that died by any
    // other means (a direct row revocation, a future code path) within one recheck interval.
    if (!sessionLive) {
      endSession(room, client, 'signed out');
      return true;
    }
    client.isGuest = access.guest === true; // a guest may have become a member, and is refused as a guest from then on
    if (client.accessUnknown) {
      client.accessUnknown = false;
      if (!canWriteNow) client.accessGeneration += 1; // what was held meanwhile is not written
    }
    if (canWriteNow !== client.canWrite) {
      client.canWrite = canWriteNow;
      if (!canWriteNow) {
        client.accessGeneration += 1;
      }
      sendJson(client.socket, { type: 'readOnly', ...mayType(room, client) });
      // What was typed and sent too late, just after the page was locked, is still in that browser: now it may be written.
      if (canWriteNow) sendSyncStep1(room, client);
    } else if (canWriteNow && client.linksRefused !== room.guestReachable) {
      sendJson(client.socket, { type: 'readOnly', ...mayType(room, client) });
    }
  } catch (err) {
    logNoAnswer(room, err);
    if (gone()) return true;
    if (client.revalidationSeq !== seq) return false;
    if (opts.disconnectOnError) {
      client.canWrite = false;
      client.accessGeneration += 1;
      cleanupClient(room, client, ...NO_ANSWER);
    } else if (client.canWrite) {
      // Fail closed for writes on revalidation error: nothing is written until a recheck succeeds. What this client has
      // sent is held for that recheck, not dropped, so a database that is away for a moment costs nobody their text.
      client.canWrite = false;
      client.accessUnknown = true;
      sendJson(client.socket, { type: 'readOnly', readOnly: true });
    }
  } finally {
    client.rechecks -= 1;
    testWriterHooks?.afterAccessRevalidation?.(room.pageId, client.userId);
  }
  return true;
}

export async function joinCollabRoom(opts: {
  pageId: string;
  workspaceId: string;
  userId: string;
  userName: string;
  canWrite: boolean;
  /** From the access check made just before joining; the socket is closed when it later changes. */
  credentialEpoch: string | undefined;
  /** The session (refresh-token family) the ticket was minted in (pen test 2026-11-30 L3); undefined pre-change. */
  sessionId?: string;
  socket: CollabSocket;
  /** Frames received while access/room setup was still awaiting; replayed once the handler is bound. */
  earlyMessages?: Array<{ raw: Buffer | ArrayBuffer | Buffer[] | string; isBinary?: boolean }>;
  /** Detaches the route's temporary buffering listener right before the real handler is bound. */
  stopEarlyBuffer?: () => void;
  /** True when the caller already reserved a pending connection slot via tryReservePendingConnection. */
  pendingReserved?: boolean;
  /** Guests: admitted through a guest grant (CollabAccessResult.guest). */
  guest?: boolean;
}): Promise<void> {
  const { pageId, workspaceId, userId, userName, credentialEpoch, socket } = opts;
  let canWrite = opts.canWrite;
  // Pen test 2026-11-29 L2 follow-up (round 4): read BEFORE any await (the room load, the pre-publish
  // recheck's own DB read) so a closeUserCollabSockets that commits during this join is caught right
  // before the client is published, below.
  const closeSeqAtStart = credentialCloseSeq.get(userId) ?? 0;
  // Pen test 2026-11-30 L3: the session counter, read the same way, so a logout that commits during this join is
  // caught right before the client is published.
  const sessionCloseSeqAtStart = opts.sessionId ? (sessionCloseSeq.get(opts.sessionId) ?? 0) : 0;
  const room = await getOrCreateRoom(pageId, userId, workspaceId);
  // In case nobody gets in below: the room must not stay open for good.
  if (room.clients.size === 0 && !room.idleCloseTimer) closeWhenIdle(room, testWriterHooks?.roomIdleCloseMs ?? ROOM_IDLE_CLOSE_MS);

  // For mayComeIn: `reason` when the database says no by now, or the password is another one.
  const refusedNow = async (reason: string): Promise<string | null> => {
    const access = await runCheckCollabAccess(userId, pageId);
    if (!access.allowed || access.credentialEpoch !== credentialEpoch) return reason;
    if (opts.guest === true) canWrite = access.canWrite;
    return null;
  };
  // Guests (section 10, item 10): a removal that committed while this socket was between its access check and here
  // found no client to close. Re-check BEFORE the client is published or sent anything: the replayed sync step 1
  // would otherwise be answered with the whole document first (review 2026-11-28). An error refuses the join.
  if (opts.guest === true && guestsEnabled()) {
    if (!(await mayComeIn(room, socket, () => refusedNow('access_changed')))) return;
  }
  // Pen test 2026-11-29 L2 follow-up (rounds 3-4): a credential change that committed while this socket was in
  // flight closed nothing (no client existed yet), and nothing else rechecks until the 15 s access recheck.
  // Round 2 ran that recheck AFTER the client was published, so the socket's replayed early frames were
  // answered and its buffered writes persisted before the DB check returned. Mirror the guest pre-publish
  // check: revalidate BEFORE the client is created; a changed epoch ends the join here. Round 4 (pen-test
  // review): the recheck must not depend on the guests flag — a MEMBER join with the flag on has no other
  // pre-publish recheck (the guest branch above only runs for opts.guest === true, and it already awaits the
  // same recheck with the same epoch comparison, so it is excluded).
  if (hadRecentCredentialClose(userId) && !(opts.guest === true && guestsEnabled())) {
    if (!(await mayComeIn(room, socket, () => refusedNow('credentials changed')))) return;
  }
  // Pen test 2026-11-30 L3: a logout that committed while this socket was in flight closed nothing (no client
  // existed yet), and nothing else rechecks until the 15 s access recheck. When the session had a recent close,
  // the pre-publish recheck also requires the session to still be live: it is the session, not the account, that
  // a sign-out ends, so the account-level checks above cannot see it.
  const { sessionId } = opts;
  if (sessionId && hadRecentSessionClose(sessionId)) {
    if (!(await mayComeIn(room, socket, async () => ((await sessionIsLive(sessionId)) ? null : 'signed out')))) return;
  }

  if (room.closed || room.poisoned) {
    socket.close(1013, 'room unavailable');
    return;
  }
  // The connection ended while the page was loading: its 'close' is over, so nothing would ever remove this client.
  if (socket.readyState !== 1) return;
  const totalLimit = opts.pendingReserved ? MAX_CLIENTS_PER_PROCESS + 1 : MAX_CLIENTS_PER_PROCESS;
  const userLimit = opts.pendingReserved ? MAX_CLIENTS_PER_USER + 1 : MAX_CLIENTS_PER_USER;
  if (getTotalConnectionCount() >= totalLimit) {
    socket.close(4008, 'server busy');
    return;
  }
  if (room.clients.size >= MAX_CLIENTS_PER_PAGE) {
    socket.close(4008, 'room full');
    return;
  }
  if (getUserConnectionCount(userId) >= userLimit) {
    socket.close(4008, 'too many connections');
    return;
  }

  // Pen test 2026-11-29 L2 follow-up (round 4): a closeUserCollabSockets that committed during this join —
  // including during the pre-publish recheck's own await, where the recheck's DB read saw no change (nothing
  // may have changed the password) — moves the counter and is caught only here. It sits BEFORE the idle-close
  // timer is cleared (an empty room must keep its timer, or it would never be flushed and closed; review round
  // 4) and no await sits between this check and the publish below.
  if ((credentialCloseSeq.get(userId) ?? 0) !== closeSeqAtStart) {
    socket.close(4003, 'credentials changed');
    return;
  }
  // Pen test 2026-11-30 L3: the session counterpart — a logout that committed during this join (including during
  // the rechecks' own awaits) moves the session counter and is refused here, before the client is published.
  if (opts.sessionId && (sessionCloseSeq.get(opts.sessionId) ?? 0) !== sessionCloseSeqAtStart) {
    socket.close(4003, 'signed out');
    return;
  }

  if (room.idleCloseTimer) {
    clearTimeout(room.idleCloseTimer);
    room.idleCloseTimer = null;
  }

  const now = Date.now();
  const colorIndex = colorIndexForUser(userId);
  const serverAwarenessClientId = nextAwarenessClientId(room);

  const recheckMs = testWriterHooks?.accessRecheckMs ?? ACCESS_RECHECK_MS;
  const client: CollabClient = {
    id: randomUUID(),
    userId,
    userName: userName.slice(0, 64),
    colorIndex,
    workspaceId,
    socket,
    // A locked room (stored content that cannot be made valid) is read-only for everyone, whatever their role.
    canWrite: canWrite && room.lockedReason === null,
    isGuest: opts.guest === true,
    linksRefused: false,
    credentialEpoch,
    credentialSeq: closeSeqAtStart,
    sessionId: opts.sessionId,
    removed: false,
    accessUnknown: false,
    accessGeneration: 0,
    askedForMissing: true,
    questions: [],
    answered: false,
    revalidationSeq: 0,
    rechecks: 0,
    serverAwarenessClientId,
    boundAwarenessClientId: null,
    lastActivityAt: now,
    rateWindowStart: now,
    msgCount: 0,
    byteCount: 0,
    secWindowStart: now,
    secMsgCount: 0,
    secUpdateCount: 0,
    secAwarenessCount: 0,
    accessTimer: setInterval(() => {
      inBackground('access recheck', revalidateClientAccess(room, client), room.pageId);
    }, recheckMs),
    pingTimer: setInterval(() => {
      if (Date.now() - client.lastActivityAt > IDLE_TIMEOUT_MS) {
        clientLeft(room, client, 4000, 'idle timeout');
        return;
      }
      try {
        client.socket.ping();
      } catch {
        clientLeft(room, client);
      }
    }, PING_INTERVAL_MS),
  };

  room.clients.set(client.id, client);
  addUserConnection(client);
  // Guests (section 10, item 10): a revocation that committed while this socket was between its access check and
  // this point found no client to close. Recheck once now; an error disconnects. (A credential close ran its
  // pre-publish recheck above, with the flag on or off.)
  if (guestsEnabled()) {
    const recheck = revalidateClientAccess(room, client, { reason: 'access_changed', disconnectOnError: true });
    inBackground('access recheck', recheck, room.pageId);
  }

  socket.on('pong', () => {
    client.lastActivityAt = Date.now();
  });

  const onMessage = (raw: Buffer | ArrayBuffer | Buffer[] | string, isBinary?: boolean): void => {
    // Sent before the browser knew that it has to pause: what was typed waits like the rest.
    const pausing = client.pausing === true && room.leavers.has(client);
    if (!(room.clients.has(client.id) || pausing) || room.poisoned || room.closed) return;
    client.lastActivityAt = Date.now();

    const overLimit = (bytes: number): void => {
      if (!pausing) return cleanupClient(room, client, 4008, 'rate limit exceeded');
      socket.off('message', onMessage); // what waits already stays
      editsLost(room.pageId, bytes, 'too many messages while their sender had to pause');
    };

    const buf =
      typeof raw === 'string'
        ? Buffer.from(raw, 'utf8')
        : Array.isArray(raw)
          ? Buffer.concat(raw)
          : Buffer.from(raw as ArrayBuffer);

    const t = Date.now();
    if (t - client.rateWindowStart >= RATE_WINDOW_MS) {
      client.rateWindowStart = t;
      client.msgCount = 0;
      client.byteCount = 0;
    }
    if (t - client.secWindowStart >= 1_000) {
      client.secWindowStart = t;
      client.secMsgCount = 0;
      client.secUpdateCount = 0;
      client.secAwarenessCount = 0;
    }
    client.msgCount += 1;
    client.byteCount += buf.byteLength;
    client.secMsgCount += 1;
    if (
      client.msgCount > MAX_MSGS_PER_WINDOW ||
      client.byteCount > MAX_BYTES_PER_WINDOW ||
      client.secMsgCount > MAX_MSGS_PER_SECOND
    ) {
      return overLimit(buf.byteLength);
    }

    if (isBinary === false || typeof raw === 'string') {
      return;
    }

    if (buf.byteLength > MAX_UPDATE_BYTES) {
      cleanupClient(room, client, 4008, 'message too large');
      return;
    }

    if (room.poisoned || room.closed) return;

    try {
      const decoder = decoding.createDecoder(new Uint8Array(buf));
      const msgType = decoding.readVarUint(decoder);

      if (msgType === MSG_SYNC) {
        const syncType = decoding.readVarUint(decoder);
        if (syncType === syncProtocol.messageYjsSyncStep1) {
          if (pausing) return;
          if (t - room.secSyncStep1WindowStart >= 1_000) {
            room.secSyncStep1WindowStart = t;
            room.secSyncStep1Count = 0;
          }
          room.secSyncStep1Count += 1;
          if (room.secSyncStep1Count > MAX_ROOM_SYNC_STEP1_PER_SECOND) {
            cleanupClient(room, client, 4008, 'rate limit exceeded');
            return;
          }
          const encoder = encoding.createEncoder();
          encoding.writeVarUint(encoder, MSG_SYNC);
          // Round 3 (pen test 2026-11-29 M1): reply with the INTEGRATED content only. readSyncStep1 would
          // encodeStateAsUpdate room.doc, which appends the raw bytes of updates still waiting for a
          // dependency (store.pendingStructs/pendingDs), deleted text included.
          const peerSv = decoding.readVarUint8Array(decoder);
          // Same framing as syncProtocol.writeSyncStep2 (always sent, as readSyncStep1 did).
          encoding.writeVarUint(encoder, syncProtocol.messageYjsSyncStep2);
          encoding.writeVarUint8Array(encoder, encodeIntegratedState(room.doc, peerSv));
          if (encoding.length(encoder) > 1) {
            sendBinary(client.socket, encoding.toUint8Array(encoder));
          }
          return;
        }
        if (
          syncType === syncProtocol.messageYjsSyncStep2 ||
          syncType === syncProtocol.messageYjsUpdate
        ) {
          const isAnswer = syncType === syncProtocol.messageYjsSyncStep2;
          const answers = isAnswer ? client.questions.filter((q) => !q.over).slice(0, 1) : [];
          answers.forEach(questionOver);
          if (isAnswer) client.answered = true;
          if (!client.canWrite && !client.accessUnknown) return answersTakenIn([{ client, answers }]);
          client.secUpdateCount += 1;
          if (t - room.secUpdateWindowStart >= 1_000) {
            room.secUpdateWindowStart = t;
            room.secUpdateCount = 0;
          }
          if (!answers[0]?.onOver) room.secUpdateCount += 1; // up to 50 answers come at once when a page is locked
          if (room.batchTimer && room.pendingUpdateCount >= MAX_PENDING_UPDATES) mergeHeldUpdates(room);
          if (
            client.secUpdateCount > MAX_UPDATES_PER_SECOND ||
            (!pausing &&
              (room.secUpdateCount > MAX_ROOM_UPDATES_PER_SECOND ||
                room.pendingUpdateCount >= MAX_PENDING_UPDATES ||
                bytesOf(room.pendingBatch) > MAX_PENDING_BYTES))
          ) {
            return overLimit(buf.byteLength);
          }
          const received = decoding.readVarUint8Array(decoder);
          const sender = { userId, own: syncType === syncProtocol.messageYjsUpdate };
          const isHere = (id: string) => members(room).some((c) => c.userId === id);
          const update = room.ids.admit(received, assertUsableUpdate(received), room.doc, sender, isHere);
          if (update === null) {
            refuseId(room, client);
            return;
          }
          const item = { client, update, accessGeneration: client.accessGeneration, answers };
          if (pausing || restingFor(userId) > 0) return setAside(room, client, [item]);
          room.pendingUpdateCount += 1;
          room.pendingBatch.push(item);
          // The batch is taken when its turn comes, not when the frame arrives: frames that land while an earlier
          // batch is still validating or persisting join the next one, so the whole-document work (re-encode,
          // validate, persist) runs once per batch, not once per frame (audit run-6, large-document cost).
          scheduleBatch(room);
          return;
        }
        refuseMalformed(room, client);
      } else if (msgType === MSG_AWARENESS && !pausing) {
        client.secAwarenessCount += 1;
        if (t - room.secAwarenessWindowStart >= 1_000) {
          room.secAwarenessWindowStart = t;
          room.secAwarenessCount = 0;
        }
        room.secAwarenessCount += 1;
        if (
          client.secAwarenessCount > MAX_AWARENESS_MSGS_PER_SECOND ||
          room.secAwarenessCount > MAX_ROOM_AWARENESS_PER_SECOND
        ) {
          return;
        }
        const update = decoding.readVarUint8Array(decoder);
        handleAwarenessMessage(room, client, update);
      }
    } catch {
      refuseMalformed(room, client);
    }
  };
  opts.stopEarlyBuffer?.();
  socket.on('message', onMessage);

  socket.on('close', () => clientLeft(room, client));
  socket.on('error', () => clientLeft(room, client));

  // Initial sync step 1 + awareness + ready handshake.
  sendSyncStep1(room, client);

  const states = room.awareness.getStates();
  if (states.size > 0) {
    const awEnc = encoding.createEncoder();
    encoding.writeVarUint(awEnc, MSG_AWARENESS);
    encoding.writeVarUint8Array(
      awEnc,
      client.isGuest
        ? awarenessUpdateForGuest(room, Array.from(states.keys()))
        : awarenessProtocol.encodeAwarenessUpdate(room.awareness, Array.from(states.keys())),
    );
    sendBinary(socket, encoding.toUint8Array(awEnc));
  }

  sendJson(socket, {
    type: 'ready',
    ...mayType(room, client),
    degraded: room.degraded,
    userId,
    pageId,
    awarenessClientId: serverAwarenessClientId,
    user: {
      id: userId,
      name: client.userName,
      colorIndex,
      color: COLLAB_PALETTE[colorIndex],
    },
  });
  if (room.lockedReason !== null) {
    sendJson(socket, {
      type: 'error',
      code: 'document_invalid',
      message: 'This page could not be opened for live editing; it is read-only so nothing on it is lost.',
    });
  }

  for (const m of opts.earlyMessages ?? []) {
    onMessage(m.raw, m.isBinary);
  }
}

/**
 * How far the document of a room is stored: every edit up to this state vector is in the document block, and with that in
 * the page history (collab_materialise_doc), where it is found again when a write from outside replaces the page. Edits
 * that have arrived and are not taken in yet are not in it. Null when that cannot be said of everything in the room.
 */
function storedUpTo(room: CollabRoom): string | null {
  if (room.poisoned || room.lockedReason !== null || room.dirtyMaterialize) return null;
  return Buffer.from(Y.encodeStateVector(room.doc)).toString('base64');
}

/**
 * Everybody on the page starts over with the new document. They are told how far theirs is stored: only somebody who holds
 * more than that has anything to decide. It says no more than they have, the room sent them all of these edits.
 */
export function invalidateActiveRoom(pageId: string, reason = 'external_update', sayStored = true): void {
  pendingProjections.delete(pageId);
  // With the flag off an invalidation during a load does nothing, exactly as on main.
  if (guestsEnabled() && roomInitPromises.has(pageId)) staleRoomInits.add(pageId);
  const room = rooms.get(pageId);
  if (!room || room.closed) return;
  clearRoomTimers(room);
  keepWhatWaits(room);
  const stored = sayStored ? storedUpTo(room) : null;
  if (guestsEnabled()) writeBackOnInvalidate(room);
  for (const c of members(room)) {
    sendJson(c.socket, { type: 'reload', reason, ...(stored !== null && { stored }) });
    cleanupClient(room, c, 4009, reason);
  }
  destroyRoomImmediate(room);
}

/**
 * Guests: edits the room accepted but has not yet written to the doc block (a batch that landed between a share's
 * pre-share flush and its commit, review 2026-11-28) are written now instead of being destroyed with the room. The
 * write expects the room's doc-block version, so after an external write (REST, restore) it is a no-op conflict; the
 * doc-block guards still refuse anything a guest-reachable page may not hold. The next room load waits for it.
 */
function writeBackOnInvalidate(room: CollabRoom): void {
  // Only a room with accepted, unwritten edits. A poisoned room is already closed (never reaches here) and a locked
  // room never holds edits. Every applied batch was validated, so the room document validates; if it somehow did
  // not, the projector refuses the missing content and the failure is logged like any other.
  if (!room.dirtyMaterialize) return;
  const { pageId } = room;
  const write = (async () =>
    systemMaterializeDoc(room.lastEditorId, pageId, validateYDoc(room.doc).sanitizedJson!, room.docBlockVersion, room.mentionAuthors))()
    .then(
      () => undefined,
      (err: unknown) => logWarn({ msg: 'collab write-back on invalidation failed', pageId, error: String(err) }),
    );
  loadWaitsFor(pageId, write);
}

export function invalidateWorkspaceUserCollab(
  workspaceId: string,
  userId: string,
  reason = 'access_changed',
): void {
  for (const room of Array.from(rooms.values())) {
    if (room.closed || room.workspaceId !== workspaceId) continue;
    for (const c of members(room)) {
      if (c.userId !== userId) continue;
      c.accessGeneration += 1;
      inBackground('access recheck', revalidateClientAccess(room, c, { reason, disconnectOnError: true }), room.pageId);
    }
  }
}

/** Each recheck takes a database connection, so of those below only a few run at once, on all pages together. */
const RECHECKS_AT_ONCE = 5;
let rechecksAtWork = 0;
const waitingRechecks: Array<() => void> = [];

async function recheckInTurn(recheck: () => Promise<unknown>): Promise<void> {
  if (rechecksAtWork < RECHECKS_AT_ONCE) rechecksAtWork += 1;
  else await new Promise<void>((go) => waitingRechecks.push(go));
  try {
    await recheck();
  } finally {
    const next = waitingRechecks.shift();
    if (next) next();
    else rechecksAtWork -= 1;
  }
}

/** Whoever changed the rights waits this long for the answers. The rest comes after that. */
const RECHECK_WAIT_MS = 2_000;

/**
 * Asks again whether everybody on the page may still write it. All of them are marked in one step, before this waits for
 * anything: from then on applyBatch asks about a sender itself, until the answer for that sender is here. So what is sent
 * after the change is checked against it, however many people are on the page.
 */
export async function recheckPageCollabClients(pageId: string): Promise<void> {
  const room = rooms.get(pageId);
  if (!room || room.closed) return;
  const answers = members(room).map(async (c) => {
    c.accessGeneration += 1;
    c.rechecks += 1;
    try {
      await recheckInTurn(() => revalidateClientAccess(room, c, { reason: 'access lost', disconnectOnError: false }));
    } finally {
      c.rechecks -= 1;
    }
  });
  await atMost(RECHECK_WAIT_MS, answers);
}

async function atMost(ms: number, work: Array<Promise<void>>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const longEnough = new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)));
  await Promise.race([Promise.all(work), longEnough]).finally(() => clearTimeout(timer));
}

/** The lock of a page waits this long for what is being typed on it. */
const LAST_EDITS_WAIT_MS = 1_000;

/**
 * Asks everybody who may write the page for what they have typed that is not here yet: a browser collects it for 75 ms
 * before it sends it, and then it is on its way. The answer holds all of it. Done when it is here from everybody, or
 * after a second: whoever is slower, or does not answer on purpose, holds nothing up for longer. Null: nobody to ask.
 */
export function askForLastEdits(pageId: string): Promise<void> | null {
  const room = rooms.get(pageId);
  const writers = room ? [...room.clients.values()].filter((c) => c.canWrite) : [];
  if (writers.length === 0) return null;
  return atMost(LAST_EDITS_WAIT_MS, writers.map((c) => new Promise<void>((answered) => sendSyncStep1(room!, c, answered))));
}

/** Guests (section 10, item 10): hard-close every socket `userId` holds on `pageId`, synchronously. */
export function revokeUserOnPage(pageId: string, userId: string, reason = 'access_changed'): void {
  const room = rooms.get(pageId);
  if (!room || room.closed) return;
  for (const c of members(room)) {
    if (c.userId !== userId) continue;
    c.canWrite = false;
    c.accessGeneration += 1;
    sendJson(c.socket, { type: 'reload', reason });
    cleanupClient(room, c, 4003, reason);
  }
}

/**
 * Pen test 2026-11-29 L2: after a credential change (password change/reset, admin disable/delete) has COMMITTED,
 * synchronously hard-close EVERY collab socket `userId` holds in EVERY open room, so a stale socket cannot keep
 * writing for up to the next 15 s access recheck. Runs before the response returns, and only closes sockets that
 * exist at that moment, so the brand-new session the change returns can still mint a ticket and connect.
 */
export function closeUserCollabSockets(userId: string, reason: string): void {
  // Recorded even when no socket existed at this moment: a join in flight during the credential change must
  // revalidate itself when it lands (pen test 2026-11-29 L2 follow-up, round 2).
  recentCredentialClose.set(userId, Date.now());
  // Round 4: the counter catches a close that commits DURING a join, where the join's DB recheck cannot see it.
  credentialCloseSeq.set(userId, (credentialCloseSeq.get(userId) ?? 0) + 1);
  for (const room of Array.from(rooms.values())) {
    if (room.closed) continue;
    for (const c of members(room)) {
      if (c.userId === userId) endSession(room, c, reason);
    }
  }
}

/**
 * Pen test 2026-11-30 L3: after a logout has COMMITTED, synchronously hard-close EVERY collab socket that belongs
 * to the ended session (in every open room), so a signed-out session cannot keep writing until its next 15 s
 * access recheck. Mirrors closeUserCollabSockets: the recent-close marker and the counter are recorded even when
 * no socket existed at this moment, so a join in flight during the logout revalidates itself when it lands.
 *
 * A call means: the owner of the session has signed out. What had been received by then is kept in the page history for that
 * reason (knownHere). Never call it for a session that ends in another way, such as a stolen token or a changed password.
 */
export function closeSessionCollabSockets(sessionId: string, reason: string): void {
  recentSessionClose.set(sessionId, Date.now());
  sessionCloseSeq.set(sessionId, (sessionCloseSeq.get(sessionId) ?? 0) + 1);
  for (const room of Array.from(rooms.values())) {
    if (room.closed) continue;
    for (const c of members(room)) {
      if (c.sessionId === sessionId) endSession(room, c, reason);
    }
  }
}

/**
 * Write every live edit the server has received for the page to the doc block now (the active room, or a parked
 * projection when no room is open). Whatever replaces the doc block or rebuilds the stored Y state from it runs this
 * first, so nothing a collaborator typed is discarded: a first guest share, and every write from outside the room
 * (invalidate.ts). Throws CollabFlushError when some of them cannot be written.
 * `onSaved` runs as the last step in the room's queue: the edits that came in during the save are next there, and would be
 * past the place where they wait for a write from outside before the caller hears that the save is done.
 */
export async function flushRoomState(pageId: string, callerId?: string, onSaved?: () => void): Promise<void> {
  for (let others; pendingProjections.has(pageId) && (others = othersAtWork(pageId)); ) await others.catch(() => undefined);
  const room = rooms.get(pageId);
  if (room && !room.closed) {
    let ok = false;
    await enqueueRoomOp(room, async () => {
      // What counts is the doc block. When only the stored Y copy cannot be written (another write from outside has got in
      // between, say), the edits are safe: the caller throws that copy away, or builds it anew from the doc block.
      ok = (await takeReceivedEdits(room)) && ((await materializeRoomState(room, callerId)) || !room.dirtyMaterialize);
      if (ok) onSaved?.();
    });
    if (!ok) throw new CollabFlushError();
  }
  // Also after an open room: a locked one never writes, and one that had to restart just now has left its edits here.
  const pending = pendingProjections.get(pageId);
  if (pending) {
    await writePendingProjection(pending, callerId).catch((err: unknown) => {
      throw new CollabFlushError(err);
    });
  }
  onSaved?.(); // where no room was open; otherwise it has run already, and once more changes nothing
}

/** What a write from outside has to know about the page's live session (invalidate.ts). Reads only. */
export function readLiveState(pageId: string): LiveState {
  const room = rooms.get(pageId);
  if (pendingProjections.has(pageId)) return 'unsaved';
  if (!room) return 'none';
  if (room.poisoned) return 'saved'; // takes no more edits and is about to go; a flush does nothing for it
  if (room.dirtyMaterialize || room.batchTimer) return 'unsaved';
  return room.batchRunning || room.pendingBatch.length > 0 ? 'arriving' : 'saved';
}

/**
 * Whether anybody but the page that `userId` is just coming back to is live here, also in another tab of the same person.
 * That page has its connection already, and has not answered on it.
 */
export function othersLive(pageId: string, userId: string): boolean {
  const clients = [...(rooms.get(pageId)?.clients.values() ?? [])];
  const comingBack = clients.filter((c) => c.userId === userId && !c.answered);
  return clients.length > Math.min(comingBack.length, 1);
}

/**
 * Stops live editing: everybody is disconnected, and what they had typed is saved, a few pages at a time, also of pages
 * nobody has open any more (pendingProjections). Those with the least still waiting come first, so that a flood of updates
 * in one page does not cost the others their time, and pages that are just being opened last: they can hold text that a
 * crash left unsaved. What cannot be saved is tried again, after the others, until `limitMs` is over: the database may be
 * back in a moment. Rejects when a page is still not saved then. Each is logged, and kept for a second call (saveRooms in
 * shutdown.ts), which waits for a save that is still running and does not make it twice.
 */
export async function closeAllCollabRooms(limitMs = STOP_SAVE_MS): Promise<void> {
  if (pendingProjectionTimer) {
    clearInterval(pendingProjectionTimer);
    pendingProjectionTimer = null;
  }
  const opening = [...roomInitPromises.values()];
  for (const room of rooms.values()) {
    for (const c of Array.from(room.clients.values())) clientLeft(room, c, 1001, 'server closing');
    clearRoomTimers(room);
  }
  for (const end of heardOut) end();

  let over = false;
  const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref()); // limitMs has a timer too
  const bytesWaiting = (pageId: string) => bytesOf(rooms.get(pageId)?.pendingBatch ?? []);
  const unsaved = new Set([...rooms.keys(), ...pendingProjections.keys(), ...pagesWithLateText()]);
  const waiting = [...unsaved].sort((a, b) => bytesWaiting(a) - bytesWaiting(b));
  const running = new Set<Promise<void>>();
  const save = async (pageId: string): Promise<void> => {
    if ((await savePageForStop(pageId)) && (await lateTextKept(pageId, true))) {
      unsaved.delete(pageId);
    } else {
      await pause(testWriterHooks?.flushBackoffBaseMs ?? STOP_RETRY_MS);
      waiting.push(pageId);
    }
  };
  const run = (work: Promise<void>): Promise<void> => {
    const done = work.finally(() => running.delete(done));
    running.add(done);
    return done;
  };
  const opened = (room: CollabRoom): void => {
    unsaved.add(room.pageId);
    waiting.push(room.pageId);
  };
  for (const page of opening) void run(page.then(opened, () => undefined)); // one that cannot be opened: nothing to save
  const saveInTurn = async (): Promise<void> => {
    while (!over && waiting.length + running.size > 0) {
      const pageId = waiting.shift();
      if (pageId === undefined) {
        await Promise.race(running);
        continue;
      }
      await Promise.race([run(save(pageId)), pause(testWriterHooks?.stopSlowMs ?? STOP_SLOW_MS)]);
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all(Array.from({ length: STOP_PAGES_AT_ONCE }, saveInTurn)),
    new Promise((resolve) => (timer = setTimeout(resolve, limitMs))),
  ]);
  clearTimeout(timer);
  over = true;

  for (const pageId of unsaved) logError({ msg: 'collab page not saved before the stop', pageId });
  if (unsaved.size > 0) throw new Error(`live editing: ${unsaved.size} page(s) not saved`);
}

/** Saves one page and ends its room. False when not all of it is saved: the room, or the save that waits, is then kept. */
async function savePageForStop(pageId: string): Promise<boolean> {
  const room = rooms.get(pageId);
  if (room) {
    const save = enqueueRoomOp(room, async () => {
      // First what the room has already taken in: what still waits can take long, or fail.
      await materializeRoomState(room);
      const taken = (await takeReceivedEdits(room)) || (await tooSlowToTakeMore(room));
      await materializeRoomState(room);
      await persistRoomState(room);
      clearRoomTimers(room);
      if (!room.poisoned && !(taken && !room.dirtyMaterialize)) return;
      if (!room.poisoned) await forgetIfSlowToOpen(room);
      destroyRoomImmediate(room);
    });
    inBackground('save before the stop', save, pageId);
    await room.opQueue;
  }
  // What a room left when it ended without a save: before the stop, or just now because it was out of date.
  let lockedOut = room?.lockedOut;
  if (!rooms.has(pageId) && pendingProjections.has(pageId)) {
    await flushRoomState(pageId).catch((err: Error) => (lockedOut = isLockedOut(err.cause)));
  }
  if (!rooms.has(pageId) && !pendingProjections.has(pageId)) return true;
  return endWithoutSave(pageId, lockedOut).catch(() => false); // a session that cannot be read: named, like any other
}

/** The page could not be copied in time. It gets more time once, as in renewDocument. True when that is not enough either:
 *  no later attempt could take in more, and the browsers that are open still have what they sent. */
async function tooSlowToTakeMore(room: CollabRoom): Promise<boolean> {
  if (!room.cost.stuck) return false;
  room.cost.stuck = false;
  if (await takeReceivedEdits(room)) return true;
  if (room.cost.stuck) logError({ msg: 'collab edits not stored before the room closed', pageId: room.pageId, updates: room.pendingBatch.length });
  return room.cost.stuck;
}

/**
 * A page that takes no save however often it is tried must not hold up the stop: one that is in the trash or deleted, or
 * a locked one that nobody here may write (`lockedOut`). What it had taken in goes into the page history, and stays in the
 * stored live state, from which the page has it again when it is opened after it was restored or unlocked. False when a
 * later attempt may succeed.
 */
async function endWithoutSave(pageId: string, lockedOut = false): Promise<boolean> {
  const room = rooms.get(pageId);
  const pending = pendingProjections.get(pageId);
  const notTakenIn = room?.pendingBatch.length ?? 0;
  if (!(lockedOut && notTakenIn === 0) && !(await isGone(pageId))) return false;
  if (room?.dirtyMaterialize && !(await keepInHistory(pageId, validateYDoc(room.doc).sanitizedJson, room.lastEditorId))) return false;
  if (pending && !(await keepInHistory(pageId, pending.content, pending.actorUserId))) return false;
  logWarn({ msg: 'collab page takes no save any more, edits kept in its history', pageId, notTakenIn });
  pendingProjections.delete(pageId);
  if (room) destroyRoomImmediate(room);
  return true;
}

const isLockedOut = (err: unknown): boolean => String(err).includes('page is locked');

/** In the trash, or deleted. Asked with a version that no document has, so nothing is ever written. */
const isGone = (pageId: string): Promise<boolean> =>
  materializeDocBlock(null, pageId, '', -1).then(() => false, (err: unknown) => String(err).includes('page not found'));

registerRoomInvalidator(invalidateActiveRoom);
registerRoomFlusher(flushRoomState);
registerLiveStateReader(readLiveState);
registerOthersLiveReader(othersLive);
registerLastEditsAsker(askForLastEdits);
registerUserPageRevoker(revokeUserOnPage);
registerUserSocketCloser(closeUserCollabSockets);
registerSessionSocketCloser(closeSessionCollabSockets);
registerPermissionInvalidators({
  onWorkspaceUserChange: invalidateWorkspaceUserCollab,
  onPageAccessChange: recheckPageCollabClients,
});
