import { useEffect, useSyncExternalStore } from 'react';
import type { EditorOverlayProps } from '../streams/types.ts';
import { initialsForName } from './colors.ts';
import {
  getCollabPageState,
  setCollabEditor,
  subscribeCollabPageState,
} from './store.ts';
import './CollabOverlay.css';

export function CollabOverlay({ editor, pageId }: EditorOverlayProps) {
  useEffect(() => {
    setCollabEditor(pageId, editor);
    return () => {
      setCollabEditor(pageId, null);
    };
  }, [editor, pageId]);

  const state = useSyncExternalStore(
    (cb) => subscribeCollabPageState(pageId, cb),
    () => getCollabPageState(pageId),
  );

  if (state.status === 'disabled') {
    return null;
  }

  return (
    <div className="collab-overlay" role="status" aria-live="polite">
      {/* Only the transient state shows; a settled connection needs no badge (saving is in the top bar). */}
      {!state.fallbackActive && state.status !== 'connected' && (
        <span className="collab-status-chip connecting">
          <span className="collab-status-dot" aria-hidden="true" />
          <span>Connecting…</span>
        </span>
      )}
      {state.readOnly && <span className="collab-readonly-chip">View only</span>}
      {state.peers.length > 0 && (
        <div className="collab-peers" aria-label="Active collaborators">
          {state.peers.map((peer) => (
            <span
              key={peer.userId}
              className="collab-peer-avatar"
              style={{ backgroundColor: peer.color }}
              title={peer.name}
              aria-label={peer.name}
            >
              {initialsForName(peer.name)}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
