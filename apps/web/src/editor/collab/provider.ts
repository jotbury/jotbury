import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { parseRetryAfterMs } from '@jotbury/shared';
import { getStoredToken } from '../../api.ts';
import { whenSeen } from '../../when-seen.ts';
import { ARRIVING } from './keep-cursor.ts';
import { authorsOf, continuesDocument, hearsOfRestore, noteStored, sendsFirst, type Authors } from './same-document.ts';
import type { CollabConnectionStatus } from './store.ts';

const MSG_SYNC = 0;
const MSG_AWARENESS = 1;

// The server drops a client that sends more than 30 messages in a second (4008 "rate limit exceeded").
// Every keystroke produces a document update and an awareness (cursor) update, so fast typing used to trip it,
// which froze the editor for the reconnect backoff and dropped keystrokes. Outgoing updates are therefore merged
// and sent at most ~13 times a second (documents) and ~4 times a second (awareness): at most ~17 messages/s.
export const DOC_UPDATE_BATCH_MS = 75;
export const AWARENESS_BATCH_MS = 250;

const BASE_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 30_000;
/** The server's close code for "somebody else holds this browser's Yjs id": it would drop every word typed from here on. */
const ID_IN_USE = 4010;
// After a restart of the server every open tab comes back. They spread their tries over this time.
const SPREAD_MS = 1_000;
// The same when the server has named the moment to come back.
const ASKED_SPREAD_MS = 5_000;
// How long a connection may take once the server has answered, before REST goes first.
const LIVE_FIRST_MS = 2_000;
/** A server that has not let the socket in by then, or not sent the document as long after that, counts as gone. */
const SYNC_TIMEOUT_MS = 10_000;
/** Whoever has typed in this time before the page is replaced is in the middle of it, and is told, even if all is stored. */
const TYPING_MS = 2_000;
/** A restore waits this long for the server to have what was typed before it. */
const LAST_EDITS_MS = 1_000;

export type BeforeCollabConnectedResult = 'ok' | 'reload' | 'abort' | void;

export interface JotburyCollabProviderOptions {
  pageId: string;
  doc: Y.Doc;
  awareness?: awarenessProtocol.Awareness;
  user: { id: string; name: string; color: string };
  onStatusChange: (status: CollabConnectionStatus) => void;
  /** `renewing`: only until the page has its new document. */
  onReadOnlyChange: (readOnly: boolean, renewing: boolean) => void;
  /** Whether the page takes no page links and mentions. The server says it with the rights, only to somebody who may write. */
  onLinksRefused?: (refused: boolean) => void;
  onDegradedChange?: (degraded: boolean) => void;
  /** `replaced`: this provider's document cannot go on: the server has another one for this page, or its id is taken. */
  onBeforeConnected?: (replaced: boolean) => Promise<BeforeCollabConnectedResult> | BeforeCollabConnectedResult;
  /** The document holds what the server holds. False: the page keeps what is on screen, and this session ends. */
  onArrived?: (readOnly: boolean) => boolean;
  /** The page needs a new document. `refused`: only because an edit was refused, the page itself is as it was. */
  onReload: (refused: boolean) => void;
  onError?: (code: string, message: string) => void;
}

export class JotburyCollabProvider {
  readonly doc: Y.Doc;
  readonly awareness: awarenessProtocol.Awareness;
  private readonly pageId: string;
  private readonly opts: JotburyCollabProviderOptions;
  private ws: WebSocket | null = null;
  private destroyed = false;
  private readOnly = false;
  /**
   * What is typed here is sent. It still is once a writer is told "read only": the editor stops only a moment later, and
   * the server knows best what it may take.
   */
  private sends = false;
  private synced = false;
  /** Who had written in this document when it first arrived; null until then. */
  private received: Authors | null = null;
  /** How many tries in a row found that this person has as many live pages as they may have at a time. */
  private noneLeft = 0;
  /** The server wants no new try for so long, in ms. */
  private askedToWait = 0;
  /** How much of what was written here has been sent (a clock of this browser's Yjs id). */
  private sent = 0;
  private idTaken = false;
  private syncGateOpen = false;
  private pendingSyncFrames: Uint8Array[] = [];
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private syncTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingDocUpdates: Uint8Array[] = [];
  private lastEditAt = 0;
  /** The server has everything that was sent before it was asked, see `sendAll`. */
  private hasAll: (() => void) | null = null;
  private docFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingAwarenessIds = new Set<number>();
  private awarenessFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private backoffMs = BASE_BACKOFF_MS;
  /** When the server answered in the latest try, null when it has not. */
  private answeredAt: number | null = null;
  private readonly boundUnload: () => void;
  private readonly boundDocUpdate: (update: Uint8Array, origin: unknown) => void;
  private readonly boundAwarenessUpdate: (
    changed: { added: number[]; updated: number[]; removed: number[] },
    origin: unknown,
  ) => void;

  constructor(opts: JotburyCollabProviderOptions) {
    this.opts = opts;
    this.pageId = opts.pageId;
    this.doc = opts.doc;
    this.awareness = opts.awareness ?? new awarenessProtocol.Awareness(this.doc);

    this.awareness.setLocalStateField('user', {
      id: opts.user.id,
      name: opts.user.name,
      color: opts.user.color,
    });

    this.boundDocUpdate = (update: Uint8Array, origin: unknown) => {
      if (origin === this || !this.sends) return;
      this.pendingDocUpdates.push(update);
      this.lastEditAt = Date.now();
      if (!this.docFlushTimer) {
        this.docFlushTimer = setTimeout(() => this.flushDocUpdates(), DOC_UPDATE_BATCH_MS);
      }
    };

    this.boundAwarenessUpdate = ({ added, updated, removed }, origin) => {
      if (origin === 'remote') return;
      for (const id of added.concat(updated).concat(removed)) this.pendingAwarenessIds.add(id);
      if (this.pendingAwarenessIds.size === 0) return;
      if (!this.awarenessFlushTimer) {
        this.awarenessFlushTimer = setTimeout(() => this.flushAwareness(), AWARENESS_BATCH_MS);
      }
    };

    this.boundUnload = () => {
      this.closeSocketCleanly();
    };

    this.doc.on('update', this.boundDocUpdate);
    this.awareness.on('update', this.boundAwarenessUpdate);
    window.addEventListener('beforeunload', this.boundUnload);
    window.addEventListener('pagehide', this.boundUnload);
    sendsFirst.add(this.sendAll);

    void this.connect();
  }

  /** Sends every document update made since the last flush as one merged message. */
  private flushDocUpdates(): void {
    if (this.docFlushTimer) {
      clearTimeout(this.docFlushTimer);
      this.docFlushTimer = null;
    }
    const updates = this.pendingDocUpdates;
    if (updates.length === 0) return;
    this.pendingDocUpdates = [];
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MSG_SYNC);
    syncProtocol.writeUpdate(enc, updates.length === 1 ? updates[0] : Y.mergeUpdates(updates));
    this.sendDocument(encoding.toUint8Array(enc));
  }

  /** Sends a frame after which the server has everything written here so far. */
  private sendDocument(frame: Uint8Array): void {
    if (this.sendBinary(frame)) this.sent = Y.getState(this.doc.store, this.doc.clientID);
  }

  /** Sends the awareness state of every client changed since the last flush as one message. */
  private flushAwareness(): void {
    if (this.awarenessFlushTimer) {
      clearTimeout(this.awarenessFlushTimer);
      this.awarenessFlushTimer = null;
    }
    if (this.pendingAwarenessIds.size === 0) return;
    const changed = [...this.pendingAwarenessIds];
    this.pendingAwarenessIds.clear();
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MSG_AWARENESS);
    encoding.writeVarUint8Array(enc, awarenessProtocol.encodeAwarenessUpdate(this.awareness, changed));
    this.sendBinary(encoding.toUint8Array(enc));
  }

  /**
   * Sends what waits, and is done when the server has all of it: a restore goes another way, and could be there before the
   * last letters. The server takes the messages of a connection one after the other, so its answer to a question for its
   * state comes after them. One that does not answer holds the restore up for a second, no longer. Says whether it did.
   */
  readonly sendAll = async (pageId: string): Promise<boolean> => {
    if (pageId !== this.pageId || !this.synced) return false;
    this.flushDocUpdates();
    this.askForState();
    return new Promise((resolve) => {
      this.hasAll = () => resolve(true);
      setTimeout(() => resolve(false), LAST_EDITS_MS);
    });
  };

  private askForState(): void {
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MSG_SYNC);
    syncProtocol.writeSyncStep1(enc, this.doc);
    this.sendBinary(encoding.toUint8Array(enc));
  }

  private sendBinary(data: Uint8Array): boolean {
    // Whatever names the taken id ends the connection, also the next one, on which the editor is told to start over.
    if (this.idTaken || !this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(data);
      return true;
    } catch {
      return false; // a transient failure: the next connection sends it again
    }
  }

  private async fetchTicket(): Promise<{ ticket: string; readOnly: boolean } | 'disabled' | 'forbidden' | null> {
    const token = getStoredToken();
    if (!token) return 'forbidden';

    try {
      const res = await fetch('/api/collab/ticket', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ pageId: this.pageId }),
      });
      if (res.status === 404) return 'disabled';
      if (res.status === 401 || res.status === 403) return 'forbidden';
      if (!res.ok) {
        this.askedToWait = parseRetryAfterMs(res.headers.get('retry-after')) ?? 0;
        return null;
      }
      const body = (await res.json()) as { ticket: string; readOnly: boolean };
      return body;
    } catch {
      return null;
    }
  }

  private async connect(): Promise<void> {
    if (this.destroyed) return;
    this.opts.onStatusChange('connecting');
    this.answeredAt = null;
    this.askedToWait = 0;

    const ticketRes = await this.fetchTicket();
    if (this.destroyed) return;

    // 'forbidden': this account may not edit live here (suspended after refused edits, or signed out). No new attempt
    // would help, so REST takes over at once instead of after the wait for a lost connection.
    if (ticketRes === 'disabled' || ticketRes === 'forbidden') {
      this.opts.onStatusChange('disabled');
      return;
    }
    if (!ticketRes) {
      this.opts.onStatusChange('offline');
      this.scheduleReconnect();
      return;
    }

    this.answeredAt = Date.now();
    this.syncGateOpen = false;
    this.pendingSyncFrames = [];
    this.readOnly = ticketRes.readOnly;
    this.sends = !ticketRes.readOnly;
    this.opts.onReadOnlyChange(this.readOnly, false);

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${window.location.host}/api/collab/${encodeURIComponent(this.pageId)}`;
    const ws = new WebSocket(wsUrl, ['jotbury.collab.v1', `ticket.${ticketRes.ticket}`]);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    const answerWithin = () => {
      this.clearSyncTimer();
      this.syncTimer = setTimeout(() => ws.close(4000, 'sync timeout'), SYNC_TIMEOUT_MS);
    };
    answerWithin();

    const sendInitialSync = () => {
      this.askForState();

      const awEnc = encoding.createEncoder();
      encoding.writeVarUint(awEnc, MSG_AWARENESS);
      encoding.writeVarUint8Array(
        awEnc,
        awarenessProtocol.encodeAwarenessUpdate(this.awareness, [this.awareness.clientID]),
      );
      this.sendBinary(encoding.toUint8Array(awEnc));
    };

    const handleBinaryFrame = (bytes: Uint8Array) => {
      const decoder = decoding.createDecoder(bytes);
      const msgType = decoding.readVarUint(decoder);
      if (msgType === MSG_SYNC) {
        if (!this.syncGateOpen) {
          if (this.pendingSyncFrames.length < 64) {
            this.pendingSyncFrames.push(bytes);
          }
          return;
        }
        const encoder = encoding.createEncoder();
        encoding.writeVarUint(encoder, MSG_SYNC);
        this.awareness.emit(ARRIVING, []);
        const syncType = syncProtocol.readSyncMessage(decoder, encoder, this.doc, this);
        if (encoding.length(encoder) > 1) {
          this.sendDocument(encoding.toUint8Array(encoder));
        }
        if (syncType === syncProtocol.messageYjsSyncStep2) this.hasAll?.();
        // Connected means: this document holds what the server holds. That is so once the server's answer to our sync
        // request (step 2) is in, and not when the socket opens. Until then the document may still be empty.
        if (!this.synced && syncType === syncProtocol.messageYjsSyncStep2) {
          this.received ??= authorsOf(this.doc);
          if (this.opts.onArrived?.(this.readOnly) === false) {
            this.clearSyncTimer();
            this.closeSocketCleanly();
            return;
          }
          this.synced = true;
          this.clearSyncTimer();
          this.backoffMs = BASE_BACKOFF_MS;
          this.opts.onStatusChange('connected');
        }
      } else if (msgType === MSG_AWARENESS) {
        const update = decoding.readVarUint8Array(decoder);
        awarenessProtocol.applyAwarenessUpdate(this.awareness, update, 'remote');
      }
    };

    ws.addEventListener('open', () => {
      if (this.destroyed || this.ws !== ws) {
        ws.close();
        return;
      }
      if (!this.opts.onBeforeConnected) {
        this.syncGateOpen = true;
        sendInitialSync();
      }
    });

    ws.addEventListener('message', (event: MessageEvent) => {
      if (this.destroyed || this.ws !== ws) return;

      if (typeof event.data === 'string') {
        try {
          const msg = JSON.parse(event.data) as {
            type?: string;
            readOnly?: boolean;
            renewing?: boolean;
            linksRefused?: boolean;
            degraded?: boolean;
            user?: { id?: string; name?: string; color?: string; colorIndex?: number };
            code?: string;
            message?: string;
            reason?: string;
            stored?: string;
          };
          if (msg.type === 'ready' || msg.type === 'readOnly') this.opts.onLinksRefused?.(msg.linksRefused === true);
          if (msg.type === 'ready') {
            if (msg.user && typeof msg.user.name === 'string') {
              this.awareness.setLocalStateField('user', msg.user);
            }
            if (typeof msg.readOnly === 'boolean') {
              this.readOnly = msg.readOnly;
              this.sends = !msg.readOnly || msg.renewing === true;
              this.opts.onReadOnlyChange(msg.readOnly, msg.renewing === true);
            }
            if (typeof msg.degraded === 'boolean') {
              this.opts.onDegradedChange?.(msg.degraded);
            }
            const replaced =
              this.idTaken ||
              (this.received !== null &&
                !continuesDocument(this.pendingSyncFrames[0], this.received, this.doc.clientID, this.sent));
            void Promise.resolve(this.opts.onBeforeConnected?.(replaced))
              .then((res) => {
                // 'reload' counts also when this connection is gone meanwhile: the editor has stopped the text on the screen
                // for the new document, and goes on, live or over REST, only once that one has been asked for.
                if (this.destroyed || (res !== 'reload' && this.ws !== ws)) return;
                // 'ok' is what the editor says once it has told a document to start over. It can be asked again before that
                // has happened, when the connection was lost meanwhile.
                if (res === 'reload' || (res === 'ok' && replaced)) {
                  this.pendingSyncFrames = [];
                  this.closeSocketCleanly();
                  this.opts.onReload(false);
                  return;
                }
                if (res === 'abort') {
                  this.pendingSyncFrames = [];
                  this.closeSocketCleanly();
                  this.opts.onStatusChange('offline');
                  return;
                }
                if (!this.syncGateOpen) {
                  this.syncGateOpen = true;
                  sendInitialSync();
                }
                const queued = this.pendingSyncFrames.splice(0);
                for (const frame of queued) {
                  handleBinaryFrame(frame);
                }
                if (!this.synced) answerWithin();
              })
              .catch(() => {
                if (this.destroyed || this.ws !== ws) return;
                this.pendingSyncFrames = [];
                this.closeSocketCleanly();
                this.opts.onStatusChange('offline');
              });
          } else if (msg.type === 'readOnly' && typeof msg.readOnly === 'boolean') {
            this.readOnly = msg.readOnly;
            this.sends ||= !msg.readOnly;
            this.opts.onReadOnlyChange(msg.readOnly, msg.renewing === true);
          } else if (msg.type === 'status' && typeof msg.degraded === 'boolean') {
            this.opts.onDegradedChange?.(msg.degraded);
          } else if (msg.type === 'reload') {
            const isTyping = !hearsOfRestore(this.pageId) && Date.now() - this.lastEditAt < TYPING_MS;
            // An older server does not say what is stored: the texts are compared then, as after a refused edit.
            if (typeof msg.stored === 'string' && !isTyping) noteStored(this.doc, msg.stored);
            this.opts.onReload(msg.reason === 'invalid_document' || msg.reason === 'guest_clean_doc');
          } else if (msg.type === 'error') {
            this.opts.onError?.(msg.code ?? 'collab_error', msg.message ?? 'Collaboration error');
          }
        } catch {
          /* ignore malformed control frame */
        }
        return;
      }

      if (event.data instanceof ArrayBuffer) {
        handleBinaryFrame(new Uint8Array(event.data));
      }
    });

    ws.addEventListener('close', (ev: CloseEvent) => {
      if (this.ws === ws) this.ws = null;
      if (this.destroyed) return;
      this.synced = false;
      this.clearSyncTimer();
      this.noneLeft = ev.code === 4008 && ev.reason === 'too many connections' ? this.noneLeft + 1 : 0;
      // 4003 = forbidden/access lost, 4004 = disabled
      if (ev.code === 4004) {
        this.opts.onStatusChange('disabled');
        return;
      }
      if (ev.code === 4003) {
        this.opts.onStatusChange('offline');
        return;
      }
      if (ev.code === ID_IN_USE) this.idTaken = true;
      this.opts.onStatusChange('offline');
      this.scheduleReconnect();
    });

    ws.addEventListener('error', () => {
      if (this.destroyed || this.ws !== ws) return;
      this.opts.onStatusChange('offline');
    });
  }

  private scheduleReconnect(): void {
    if (this.destroyed || this.reconnectTimer) return;
    const delay = this.backoffMs * (0.5 + Math.random() / 2);
    const asked = this.askedToWait && this.askedToWait + Math.random() * ASKED_SPREAD_MS;
    this.backoffMs = Math.min(MAX_BACKOFF_MS, this.backoffMs * 2);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      // The second time in a row: other tabs of this person are live, and this one is worked on over REST. In the
      // background it does not go on asking, with every one of twenty tabs, and tries again when it is looked at.
      if (this.noneLeft < 2) void this.connect();
      else
        whenSeen(() => {
          void this.connect();
          return () => {};
        });
    }, Math.max(delay, asked));
  }

  /**
   * The server can be reached again: how long it is worth waiting for a live connection, in ms. When the latest try did
   * not reach the server, the next one is made now. When it did, and live editing did not start, live connections do not
   * get through here: not worth waiting for.
   */
  liveFirst(): number {
    if (this.askedToWait > 0) return 0;
    if (this.answeredAt !== null) return this.reconnectTimer ? 0 : Math.max(0, this.answeredAt + LIVE_FIRST_MS - Date.now());
    if (!this.reconnectTimer) return LIVE_FIRST_MS;
    this.trySoon(this.reconnectTimer);
    return SPREAD_MS + LIVE_FIRST_MS;
  }

  /**
   * What the page was turned away for is over, see `onBeforeConnected`: the next try is made now, and not at the end of a
   * pause that has grown to 30 s meanwhile. The pauses begin with the shortest again, also when a try is under way.
   */
  startAfresh(): void {
    this.backoffMs = BASE_BACKOFF_MS;
    if (this.reconnectTimer) this.trySoon(this.reconnectTimer);
  }

  private trySoon(planned: ReturnType<typeof setTimeout>): void {
    clearTimeout(planned);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, Math.random() * SPREAD_MS);
  }

  private clearSyncTimer(): void {
    if (this.syncTimer) clearTimeout(this.syncTimer);
    this.syncTimer = null;
  }

  private closeSocketCleanly(): void {
    // Edits held back for batching must reach the server before the socket goes.
    this.flushDocUpdates();
    this.flushAwareness();
    if (this.ws) {
      try {
        this.ws.close(1000, 'client unload');
      } catch {
        /* ignore */
      }
      this.ws = null;
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    sendsFirst.delete(this.sendAll);
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.clearSyncTimer();
    this.flushDocUpdates();
    this.flushAwareness();
    this.doc.off('update', this.boundDocUpdate);
    this.awareness.off('update', this.boundAwarenessUpdate);
    window.removeEventListener('beforeunload', this.boundUnload);
    window.removeEventListener('pagehide', this.boundUnload);
    awarenessProtocol.removeAwarenessStates(this.awareness, [this.doc.clientID], 'local');
    this.closeSocketCleanly();
    if (!this.opts.awareness) {
      this.awareness.destroy();
    }
  }
}
