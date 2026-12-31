import { useCallback, useEffect, useState } from 'react';
import { api, ApiError } from './api.ts';
import { formatApiError } from './errors.ts';
import { CloseIcon, RestoreIcon, TrashIcon } from './icons.tsx';

type TrashItem = Awaited<ReturnType<typeof api.listTrash>>['items'][number];

function formatDeletedAt(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function describeTrashError(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 403) return 'You do not have permission for that action.';
    if (err.status === 404) return 'That page is no longer in trash.';
    if (err.status === 409) return 'That page must be in trash before permanent deletion.';
  }
  return formatApiError(err);
}

interface TrashViewProps {
  workspaceId: string;
  onClose: () => void;
  onRestored: () => Promise<void> | void;
}

export function TrashView({ workspaceId, onClose, onRestored }: TrashViewProps) {
  const [items, setItems] = useState<TrashItem[]>([]);
  const [canRestore, setCanRestore] = useState(false);
  const [canDeletePermanent, setCanDeletePermanent] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const loadTrash = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.listTrash(workspaceId);
      setItems(res.items);
      setCanRestore(res.canRestore);
      setCanDeletePermanent(res.canDeletePermanent);
    } catch (err) {
      setError(describeTrashError(err));
    } finally {
      setLoading(false);
    }
  }, [workspaceId]);

  useEffect(() => {
    void loadTrash();
  }, [loadTrash]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  async function handleRestore(id: string) {
    setBusyId(id);
    setError(null);
    try {
      await api.restoreFromTrash(id);
      setItems((cur) => cur.filter((x) => x.id !== id));
      await onRestored();
    } catch (err) {
      setError(describeTrashError(err));
    } finally {
      setBusyId(null);
    }
  }

  async function handlePermanentDelete(id: string) {
    setBusyId(id);
    setError(null);
    try {
      await api.permanentDeletePage(id);
      setItems((cur) => cur.filter((x) => x.id !== id));
      setConfirmDeleteId(null);
    } catch (err) {
      setError(describeTrashError(err));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section className="trash-view" aria-label="Trash">
      <div className="trash-header">
        <div className="trash-title-group">
          <TrashIcon size={18} />
          <h1>Trash</h1>
        </div>
        <button type="button" className="trash-close" onClick={onClose} aria-label="Close trash">
          <CloseIcon size={16} />
        </button>
      </div>
      <p className="trash-subtitle">
        Deleted pages stay in trash for 30 days before they can be purged.
      </p>

      {error && (
        <div className="trash-error" role="alert">
          {error}
        </div>
      )}

      {loading ? (
        <p className="trash-empty">Loading trash…</p>
      ) : items.length === 0 ? (
        <p className="trash-empty">Trash is empty.</p>
      ) : (
        <ul className="trash-list">
          {items.map((item) => {
            const label = item.title.trim() || 'Untitled';
            const busy = busyId === item.id;
            const confirming = confirmDeleteId === item.id;
            return (
              <li key={item.id} className="trash-row">
                <div className="trash-row-main">
                  <div className="trash-row-info">
                    <div className="trash-row-name">
                      <span>{label}</span>
                      {item.descendantCount > 0 && (
                        <span className="trash-count">
                          +{item.descendantCount} {item.descendantCount === 1 ? 'sub-page' : 'sub-pages'}
                        </span>
                      )}
                    </div>
                    <div className="trash-row-meta">
                      Deleted {formatDeletedAt(item.deletedAt)} by {item.deletedByName}
                    </div>
                  </div>
                  <div className="trash-row-actions">
                    {canRestore && (
                      <button
                        type="button"
                        className="trash-btn"
                        disabled={busy}
                        onClick={() => void handleRestore(item.id)}
                      >
                        <RestoreIcon size={14} />
                        <span>{busy && !confirming ? 'Restoring…' : 'Restore'}</span>
                      </button>
                    )}
                    {canDeletePermanent && !confirming && (
                      <button
                        type="button"
                        className="trash-btn-danger"
                        disabled={busy}
                        onClick={() => setConfirmDeleteId(item.id)}
                      >
                        Delete forever
                      </button>
                    )}
                  </div>
                </div>
                {canDeletePermanent && confirming && (
                  <div className="trash-confirm" role="region" aria-label={`Confirm permanent delete of ${label}`}>
                    <span>
                      Delete “{label}” forever? This removes the page and its images permanently.
                    </span>
                    <div className="trash-confirm-btns">
                      <button
                        type="button"
                        className="trash-btn-danger-solid"
                        disabled={busy}
                        onClick={() => void handlePermanentDelete(item.id)}
                      >
                        {busy ? 'Deleting…' : 'Delete forever'}
                      </button>
                      <button
                        type="button"
                        className="trash-btn"
                        disabled={busy}
                        onClick={() => setConfirmDeleteId(null)}
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
