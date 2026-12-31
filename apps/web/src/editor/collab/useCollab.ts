import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AnyExtension, Editor } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import CollaborationCursor from '@tiptap/extension-collaboration-cursor';
import * as Y from 'yjs';
import * as awarenessProtocol from 'y-protocols/awareness';
import { api, getStoredToken } from '../../api.ts';
import { lateSaveFirst } from '../../late-saves.ts';
import { retryDelayMs } from '../../read-until-loaded.ts';
import { COLLAB_PALETTE, colorForUser } from './colors.ts';
import { KeepCursor } from './keep-cursor.ts';
import { KeepPlaces } from './keep-place.ts';
import { Repairs } from './repairs.ts';
import { LiveEditing } from './undo-others.ts';
import { JotburyCollabProvider, type BeforeCollabConnectedResult } from './provider.ts';
import {
  clearCollabPageState,
  updateCollabPageState,
  type CollabConnectionStatus,
  type CollabPeer,
} from './store.ts';
import './collab.css';

const FALLBACK_DELAY_MS = 5_000;

export interface UseCollabResult {
  /** Binds an editor to the live document. Empty until there is one. */
  extensions: AnyExtension[];
  active: boolean;
  /** Of the connection being made now. A document that is being replaced says nothing about the new one. */
  status: CollabConnectionStatus;
  fallbackActive: boolean;
  readOnly: boolean;
  /** Nobody may type for about two seconds, because the page gets a new document. */
  renewing: boolean;
  degraded: boolean;
  /**
   * The document to show: the last one that arrived from the server in full, null when there is none. When a session is
   * replaced (the server asked for a reload) it stays the old one until the new one has arrived, so no editor is ever
   * bound to a document whose text is not there yet.
   */
  liveDoc: Y.Doc | null;
  /** Set from the moment the server let us in, until the live session ends or did not come about. REST waits for that end. */
  goingLive: { readonly current: Promise<void> | null };
  /** True from a lost connection, or a page changed from outside, until the next one: what others did may not be on the screen. */
  away: { readonly current: boolean };
  /** This person's id once the page has been live here. Null again when it is changed from outside its live session. */
  self: { readonly current: string | null };
  /** REST can reach the server again: goes live if that is possible soon, and says whether it did. Null: not worth waiting for. */
  reconnect: () => Promise<boolean> | null;
  /** The person has chosen between two versions, and the page can go live again: it does so now. */
  startAfresh: () => void;
  /** Asks the server whether it has all that was typed here. False when it does not say so within a second. */
  serverHasAll: () => Promise<boolean>;
  /** The page was changed from outside this live session: a new one begins, and `mayShow` compares. */
  startOver: (refused?: boolean) => void;
}

interface Connection {
  doc: Y.Doc;
  status: CollabConnectionStatus;
  fallbackActive: boolean;
  readOnly: boolean;
  renewing: boolean;
  degraded: boolean;
}

interface LiveDoc {
  pageId: string;
  doc: Y.Doc;
  awareness: awarenessProtocol.Awareness;
}

/** The live document an editor is bound to; null for an editor that REST saves. */
export function liveDocOf(editor: Editor): Y.Doc | null {
  const binding = editor.extensionManager.extensions.find((extension) => extension.name === Collaboration.name);
  return (binding?.options as { document: Y.Doc } | undefined)?.document ?? null;
}

export function useCollab(
  pageId: string,
  enabled: boolean,
  onBeforeConnected?: (replaced: boolean) => Promise<BeforeCollabConnectedResult> | BeforeCollabConnectedResult,
  /** Whether a live document that has just arrived may be shown. False: the text on screen stays, and REST takes over. */
  mayShow?: (arrived: Y.Doc, readOnly: boolean) => boolean,
  /** The connection has just been lost. Not called again until there has been another one. */
  onAway?: () => void,
  /** The server says whether the page takes no page links and mentions, before `mayShow` is asked. */
  onLinksRefused?: (refused: boolean) => void,
): UseCollabResult {
  const [connection, setConnection] = useState<Connection | null>(null);
  const [liveDoc, setLiveDoc] = useState<LiveDoc | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const goingLive = useRef<Promise<void> | null>(null);
  const away = useRef(false);
  const self = useRef<string | null>(null);
  const reconnectRef = useRef<UseCollabResult['reconnect']>(() => null);
  const reconnect = useCallback(() => reconnectRef.current(), []);
  const providerRef = useRef<JotburyCollabProvider | null>(null);
  const startAfresh = useCallback(() => providerRef.current?.startAfresh(), []);
  const serverHasAll = useCallback(async () => (await providerRef.current?.sendAll(pageId)) ?? false, [pageId]);
  const startOver = useCallback((refused = false) => {
    // This person may have changed it elsewhere.
    self.current = null;
    // It may be back at an earlier state on purpose, also when live editing does not start again.
    if (!refused) away.current = true;
    setReloadNonce((n) => n + 1);
  }, []);
  const fallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onBeforeConnectedRef = useRef(onBeforeConnected);
  onBeforeConnectedRef.current = onBeforeConnected;
  const mayShowRef = useRef(mayShow);
  mayShowRef.current = mayShow;
  const onAwayRef = useRef(onAway);
  onAwayRef.current = onAway;
  const onLinksRefusedRef = useRef(onLinksRefused);
  onLinksRefusedRef.current = onLinksRefused;

  const ydoc = useMemo(() => new Y.Doc(), [pageId, reloadNonce]);
  const awareness = useMemo(() => new awarenessProtocol.Awareness(ydoc), [ydoc]);

  // Everything known about a connection belongs to its document. A new document starts from nothing: on 2026-12-22 pages
  // were wiped because the new, still empty document was shown with the old one's "connected".
  const fresh: Connection = {
    doc: ydoc,
    status: enabled ? 'connecting' : 'disabled',
    fallbackActive: !enabled,
    readOnly: false,
    renewing: false,
    degraded: false,
  };
  const current = connection?.doc === ydoc ? connection : fresh;

  useEffect(() => {
    if (!enabled) return;

    let cancelled = false;
    let provider: JotburyCollabProvider | null = null;
    let userTimer: ReturnType<typeof setTimeout> | undefined;
    let startingOver = false;
    let possible = true;
    let tried: (live: boolean) => void = () => {};
    reconnectRef.current = () => {
      const wait = possible && provider ? provider.liveFirst() : 0;
      if (wait === 0) return null;
      return new Promise((resolve) => {
        tried = resolve;
        setTimeout(() => resolve(false), wait);
      });
    };
    let ended = () => {};
    const notGoingLive = () => {
      goingLive.current = null;
      ended();
    };

    const update = (patch: Partial<Connection>) => {
      setConnection((prev) => ({ ...(prev?.doc === ydoc ? prev : fresh), ...patch }));
      const { doc: _doc, renewing: _renewing, ...shared } = patch;
      updateCollabPageState(pageId, shared);
    };
    updateCollabPageState(pageId, { status: 'connecting', fallbackActive: false, readOnly: false, degraded: false });

    const clearFallbackTimer = () => {
      if (fallbackTimerRef.current) {
        clearTimeout(fallbackTimerRef.current);
        fallbackTimerRef.current = null;
      }
    };

    const scheduleFallback = () => {
      if (fallbackTimerRef.current) return;
      fallbackTimerRef.current = setTimeout(() => {
        fallbackTimerRef.current = null;
        if (!cancelled) update({ fallbackActive: true });
      }, FALLBACK_DELAY_MS);
    };

    scheduleFallback();

    const start = async (failures: number): Promise<void> => {
      if (!getStoredToken()) {
        clearFallbackTimer();
        update({ status: 'disabled', fallbackActive: true });
        return;
      }
      // What the person typed here before leaving goes first: while that save is under way, the server would let this
      // connection in only to end it again, and the page would stay empty until the next try.
      await lateSaveFirst(pageId);
      if (cancelled) return;
      let user: { id: string; name: string };
      try {
        user = (await api.whoAmI()).user;
      } catch (error) {
        // Not reachable right now is not "live editing is off": keep trying, and let REST take over meanwhile.
        if (cancelled) return;
        update({ status: 'offline' });
        userTimer = setTimeout(() => void start(failures + 1), retryDelayMs(failures + 1, error));
        return;
      }
      if (cancelled) return;

      const color = colorForUser(user.id);
      provider = providerRef.current = new JotburyCollabProvider({
        pageId,
        doc: ydoc,
        awareness,
        user: { id: user.id, name: user.name, color },
        onStatusChange: (nextStatus) => {
          if (cancelled) return;
          if (nextStatus !== 'connected') notGoingLive();
          if (nextStatus === 'offline' && !startingOver) {
            if (!away.current) onAwayRef.current?.();
            away.current = true;
          }
          possible = nextStatus !== 'disabled';
          if (nextStatus !== 'connecting') tried(nextStatus === 'connected');
          if (nextStatus === 'connected') {
            away.current = false;
            self.current = user.id;
            clearFallbackTimer();
            update({ status: nextStatus, fallbackActive: false });
            setLiveDoc((prev) => (prev?.doc === ydoc ? prev : { pageId, doc: ydoc, awareness }));
          } else if (nextStatus === 'disabled') {
            clearFallbackTimer();
            update({ status: nextStatus, fallbackActive: true });
          } else {
            scheduleFallback();
            update({ status: nextStatus });
          }
        },
        onReadOnlyChange: (ro, renewing) => {
          if (!cancelled) update({ readOnly: ro, renewing });
        },
        onLinksRefused: (refused) => {
          if (!cancelled) onLinksRefusedRef.current?.(refused);
        },
        onDegradedChange: (deg) => {
          if (!cancelled) update({ degraded: deg });
        },
        onBeforeConnected: async (replaced) => {
          goingLive.current = new Promise((resolve) => (ended = resolve));
          const result = await onBeforeConnectedRef.current?.(replaced);
          if (result === 'reload' || result === 'abort') notGoingLive();
          return result;
        },
        onArrived: (readOnly) => {
          if (mayShowRef.current?.(ydoc, readOnly) ?? true) return true;
          notGoingLive();
          clearFallbackTimer();
          update({ status: 'offline', fallbackActive: true });
          return false;
        },
        onReload: (refused) => {
          if (cancelled) return;
          startingOver = true;
          // Someone changed the page from outside, or an edit was refused.
          startOver(refused);
        },
      });

      const syncPeers = () => {
        if (!provider || cancelled) return;
        const peers: CollabPeer[] = [];
        const seen = new Set<string>();
        // Only other people are listed, like Notion: your own badge (from this or another tab) is just noise.
        const own = (provider.awareness.getLocalState()?.user as { id?: string } | undefined)?.id;
        if (own) seen.add(own);
        provider.awareness.getStates().forEach((state, clientId) => {
          if (clientId === provider?.awareness.clientID) return;
          const u = state?.user as { id?: string; name?: string; color?: string } | undefined;
          if (!u || typeof u.name !== 'string') return;
          const uid = typeof u.id === 'string' ? u.id : String(clientId);
          if (seen.has(uid)) return;
          seen.add(uid);
          peers.push({
            clientId,
            userId: uid,
            name: u.name,
            color: typeof u.color === 'string' ? u.color : colorForUser(uid),
          });
        });
        updateCollabPageState(pageId, { peers });
      };

      provider.awareness.on('change', syncPeers);
      syncPeers();
    };
    void start(0);

    return () => {
      cancelled = true;
      notGoingLive();
      clearFallbackTimer();
      clearTimeout(userTimer);
      provider?.destroy();
      providerRef.current = null;
      awareness.destroy();
      ydoc.destroy();
      clearCollabPageState(pageId);
    };
  }, [pageId, enabled, ydoc, awareness, startOver]);

  const shown = liveDoc?.pageId === pageId ? liveDoc : null;
  const extensions = useMemo<AnyExtension[]>(() => {
    if (!shown) return [];
    return [
      LiveEditing.configure({
        document: shown.doc,
        field: 'default',
      }),
      Repairs,
      KeepPlaces.configure({ awareness: shown.awareness }),
      KeepCursor.configure({ awareness: shown.awareness }),
      CollaborationCursor.configure({
        provider: { awareness: shown.awareness },
        render: (user) => {
          const cursor = document.createElement('span');
          const rawIdx = (user as { colorIndex?: unknown } | undefined)?.colorIndex;
          const idx =
            typeof rawIdx === 'number' &&
            Number.isInteger(rawIdx) &&
            rawIdx >= 0 &&
            rawIdx < COLLAB_PALETTE.length
              ? rawIdx
              : 0;
          cursor.classList.add('collaboration-cursor__caret', `collab-color-${idx}`);
          const label = document.createElement('div');
          label.classList.add('collaboration-cursor__label', `collab-color-${idx}`);
          const rawName = (user as { name?: unknown } | undefined)?.name;
          label.textContent = typeof rawName === 'string' && rawName.length > 0 ? rawName.slice(0, 64) : 'Collaborator';
          cursor.appendChild(label);
          return cursor;
        },
      }),
    ];
  }, [shown]);

  return {
    extensions,
    active: current.status !== 'disabled',
    status: current.status,
    fallbackActive: current.fallbackActive,
    readOnly: current.readOnly,
    renewing: current.renewing,
    degraded: current.degraded,
    liveDoc: shown?.doc ?? null,
    goingLive,
    away,
    self,
    reconnect,
    startAfresh,
    serverHasAll,
    startOver,
  };
}
