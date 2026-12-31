import type { Editor, JSONContent } from '@tiptap/core';

export type CollabConnectionStatus = 'connecting' | 'connected' | 'offline' | 'disabled';

export interface CollabPeer {
  clientId: number;
  userId: string;
  name: string;
  color: string;
}

export interface CollabPageState {
  status: CollabConnectionStatus;
  fallbackActive: boolean;
  readOnly: boolean;
  degraded: boolean;
  peers: CollabPeer[];
}

interface InternalEntry {
  state: CollabPageState;
  editor: Editor | null;
  pendingSeed: JSONContent | null;
  listeners: Set<() => void>;
}

const DEFAULT_STATE: CollabPageState = {
  status: 'connecting',
  fallbackActive: false,
  readOnly: false,
  degraded: false,
  peers: [],
};

const entries = new Map<string, InternalEntry>();

function getOrCreateEntry(pageId: string): InternalEntry {
  let entry = entries.get(pageId);
  if (!entry) {
    entry = {
      state: { ...DEFAULT_STATE },
      editor: null,
      pendingSeed: null,
      listeners: new Set(),
    };
    entries.set(pageId, entry);
  }
  return entry;
}

function notify(entry: InternalEntry): void {
  for (const l of entry.listeners) l();
}

export function updateCollabPageState(
  pageId: string,
  patch: Partial<CollabPageState>,
): void {
  const entry = getOrCreateEntry(pageId);
  entry.state = { ...entry.state, ...patch };
  notify(entry);
}

export function getCollabPageState(pageId: string): CollabPageState {
  return entries.get(pageId)?.state ?? DEFAULT_STATE;
}

export function subscribeCollabPageState(
  pageId: string,
  listener: () => void,
): () => void {
  const entry = getOrCreateEntry(pageId);
  entry.listeners.add(listener);
  return () => {
    entry.listeners.delete(listener);
  };
}

export function setCollabEditor(pageId: string, editor: Editor | null): void {
  const entry = getOrCreateEntry(pageId);
  entry.editor = editor;
  if (editor && entry.pendingSeed) {
    const seed = entry.pendingSeed;
    entry.pendingSeed = null;
    editor.commands.setContent(seed, false);
  }
}

export function applyCollabSeed(pageId: string, json: JSONContent): void {
  const entry = getOrCreateEntry(pageId);
  if (entry.editor) {
    entry.editor.commands.setContent(json, false);
  } else {
    entry.pendingSeed = json;
  }
}

export function clearCollabPageState(pageId: string): void {
  const entry = entries.get(pageId);
  if (!entry) return;
  entry.editor = null;
  entry.pendingSeed = null;
  if (entry.listeners.size === 0) {
    entries.delete(pageId);
  } else {
    entry.state = { ...DEFAULT_STATE };
    notify(entry);
  }
}
