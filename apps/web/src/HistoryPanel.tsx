import { useCallback, useEffect, useMemo, useState } from 'react';
import { useEditor, EditorContent } from '@tiptap/react';
import { documentExtensions } from './editor/registry.ts';
import { PageIndexContext, type PageIndexContextValue } from './extensions/page-link.tsx';
import { api, ApiError, type Page } from './api.ts';
import { restoringHere } from './editor/collab/same-document.ts';
import { formatApiError } from './errors.ts';
import { previewDoc } from './history-preview.ts';
import { sanitizeDoc, useImageHydration } from './images.ts';
import { CloseIcon, RestoreIcon } from './icons.tsx';

type VersionItem = Awaited<ReturnType<typeof api.listVersions>>['items'][number];
type VersionDetail = Awaited<ReturnType<typeof api.getVersion>>;

const PREVIEW_PAGE_INDEX: PageIndexContextValue = {
  readOnly: true,
  get: () => undefined,
  open: () => {},
  listPages: () => [],
};

function dayHeading(iso: string): string {
  const d = new Date(iso);
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfDay = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diffDays = Math.round((startOfToday - startOfDay) / 86_400_000);
  if (diffDays === 0) return 'Today';
  if (diffDays === 1) return 'Yesterday';
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

function formatTime(iso: string): string {
  return new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

function reasonTag(reason: string): string | null {
  switch (reason) {
    case 'restore':
      return 'Restored';
    case 'title':
      return 'Title changed';
    case 'icon':
      return 'Icon changed';
    case 'ai_insert':
      return 'AI insert';
    case 'connection_write':
      return 'Connection';
    default:
      return null;
  }
}

function avatarToneIndex(seed: string): number {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) | 0;
  }
  return Math.abs(hash) % 6;
}

function initialFor(name: string): string {
  const trimmed = name.trim();
  return trimmed ? trimmed[0].toUpperCase() : '?';
}

function describeError(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 403) return 'You do not have permission to restore versions on this page.';
    if (err.status === 404) return 'This page or version could not be found.';
    if (err.status === 409) return 'The page changed while restoring. Please try again.';
  }
  return formatApiError(err);
}

interface HistoryPanelProps {
  pageId: string;
  onClose: () => void;
  onRestored: (page: Page) => void;
  onRestoredCopy: (copy: Page) => void;
}

export function HistoryPanel({ pageId, onClose, onRestored, onRestoredCopy }: HistoryPanelProps) {
  const [items, setItems] = useState<VersionItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [canWrite, setCanWrite] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<VersionDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  const [confirmingRestore, setConfirmingRestore] = useState(false);
  const [busyAction, setBusyAction] = useState<'restore' | 'copy' | null>(null);

  // Close panel on Escape.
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

  const loadList = useCallback(
    async (cursor?: string) => {
      if (cursor) setLoadingMore(true);
      else setLoading(true);
      setError(null);
      try {
        const res = await api.listVersions(pageId, { cursor, limit: 30 });
        setCanWrite(res.canWrite);
        setNextCursor(res.nextCursor);
        setItems((prev) => (cursor ? [...prev, ...res.items] : res.items));
        if (!cursor && res.items.length > 0) {
          setSelectedId((cur) => cur ?? res.items[0].id);
        }
      } catch (err) {
        setError(describeError(err));
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [pageId],
  );

  useEffect(() => {
    setItems([]);
    setSelectedId(null);
    setDetail(null);
    setConfirmingRestore(false);
    void loadList();
  }, [loadList]);

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      return;
    }
    let live = true;
    setDetailLoading(true);
    setDetailError(null);
    setConfirmingRestore(false);
    api
      .getVersion(pageId, selectedId, { compare: 'current' })
      .then((d) => {
        if (live) setDetail(d);
      })
      .catch((err) => {
        if (live) setDetailError(describeError(err));
      })
      .finally(() => {
        if (live) setDetailLoading(false);
      });
    return () => {
      live = false;
    };
  }, [pageId, selectedId]);

  const previewEditor = useEditor({
    extensions: documentExtensions(false),
    content: null,
    editable: false,
  });

  useImageHydration(previewEditor, null);

  useEffect(() => {
    previewEditor?.commands.setContent(previewDoc(detail?.content, sanitizeDoc), false);
  }, [previewEditor, detail]);

  const grouped = useMemo(() => {
    const groups: Array<{ label: string; rows: VersionItem[] }> = [];
    for (const item of items) {
      const label = dayHeading(item.createdAt);
      const last = groups[groups.length - 1];
      if (last && last.label === label) last.rows.push(item);
      else groups.push({ label, rows: [item] });
    }
    return groups;
  }, [items]);

  async function handleConfirmRestore() {
    if (!selectedId) return;
    setBusyAction('restore');
    setDetailError(null);
    try {
      const res = await restoringHere(pageId, () => api.restoreVersion(pageId, selectedId));
      setConfirmingRestore(false);
      onRestored(res.page);
      await loadList();
    } catch (err) {
      setDetailError(describeError(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleRestoreCopy() {
    if (!selectedId) return;
    setBusyAction('copy');
    setDetailError(null);
    try {
      const copy = await api.restoreVersionAsCopy(pageId, selectedId);
      onRestoredCopy(copy);
    } catch (err) {
      setDetailError(describeError(err));
    } finally {
      setBusyAction(null);
    }
  }

  function handleListKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (items.length === 0) return;
    const idx = items.findIndex((x) => x.id === selectedId);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const next = items[Math.min(items.length - 1, idx + 1)];
      if (next) setSelectedId(next.id);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const prev = items[Math.max(0, idx - 1)];
      if (prev) setSelectedId(prev.id);
    }
  }

  return (
    <aside className="history-panel" role="complementary" aria-label="Page history">
      <div className="history-header">
        <h2>Page history</h2>
        <button type="button" className="history-close" onClick={onClose} aria-label="Close page history">
          <CloseIcon size={16} />
        </button>
      </div>

      {error && (
        <div className="history-error" role="alert">
          {error}
        </div>
      )}

      <div className="history-body">
        <div
          className="history-list"
          role="listbox"
          aria-label="Version list"
          tabIndex={0}
          onKeyDown={handleListKeyDown}
        >
          {loading ? (
            <p className="history-empty">Loading versions…</p>
          ) : items.length === 0 ? (
            <p className="history-empty">No versions yet. Changes are saved automatically.</p>
          ) : (
            <>
              {grouped.map((group) => (
                <div key={group.label} className="history-group">
                  <div className="history-day">{group.label}</div>
                  {group.rows.map((v) => {
                    const tag = reasonTag(v.reason);
                    const tone = avatarToneIndex(v.author.id ?? v.author.name);
                    const selected = v.id === selectedId;
                    return (
                      <button
                        key={v.id}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        className={`history-row ${selected ? 'active' : ''}`}
                        onClick={() => setSelectedId(v.id)}
                      >
                        <span className={`history-avatar history-avatar-${tone}`} aria-hidden="true">
                          {initialFor(v.author.name)}
                        </span>
                        <span className="history-row-meta">
                          <span className="history-row-top">
                            <span className="history-time">{formatTime(v.createdAt)}</span>
                            {tag && <span className="history-tag">{tag}</span>}
                          </span>
                          <span className="history-author">{v.author.name}</span>
                        </span>
                      </button>
                    );
                  })}
                </div>
              ))}
              {nextCursor && (
                <button
                  type="button"
                  className="history-more"
                  disabled={loadingMore}
                  onClick={() => void loadList(nextCursor)}
                >
                  {loadingMore ? 'Loading…' : 'Load earlier versions'}
                </button>
              )}
            </>
          )}
        </div>

        <div className="history-preview">
          {detailError && (
            <div className="history-error" role="alert">
              {detailError}
            </div>
          )}

          {detailLoading ? (
            <p className="history-empty">Loading preview…</p>
          ) : !detail ? (
            <p className="history-empty">Select a version to preview it.</p>
          ) : (
            <>
              <div className="history-preview-head">
                <div className="history-preview-title">
                  {detail.titleSnapshot || 'Untitled'}
                </div>
                <div className="history-preview-sub">
                  {detail.author.name} · {dayHeading(detail.createdAt)} at {formatTime(detail.createdAt)}
                </div>
              </div>

              {canWrite && (
                <div className="history-actions">
                  {confirmingRestore ? (
                    <div className="history-confirm">
                      <span>Restore this version? Your current content stays in history.</span>
                      <div className="history-confirm-btns">
                        <button
                          type="button"
                          className="history-btn-primary"
                          disabled={busyAction !== null}
                          onClick={() => void handleConfirmRestore()}
                        >
                          {busyAction === 'restore' ? 'Restoring…' : 'Confirm restore'}
                        </button>
                        <button
                          type="button"
                          className="history-btn"
                          disabled={busyAction !== null}
                          onClick={() => setConfirmingRestore(false)}
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="history-action-row">
                      <button
                        type="button"
                        className="history-btn-primary"
                        disabled={busyAction !== null}
                        onClick={() => setConfirmingRestore(true)}
                      >
                        <RestoreIcon size={14} />
                        <span>Restore this version</span>
                      </button>
                      <button
                        type="button"
                        className="history-btn"
                        disabled={busyAction !== null}
                        onClick={() => void handleRestoreCopy()}
                      >
                        {busyAction === 'copy' ? 'Creating copy…' : 'Restore as copy'}
                      </button>
                    </div>
                  )}
                </div>
              )}

              {detail.diff && detail.diff.length > 0 && (
                <div className="history-diff" aria-label="Changes compared to current page">
                  <div className="history-diff-heading">Changes since this version</div>
                  {detail.diff.map((entry, idx) => (
                    <div key={`${entry.type}-${idx}`} className={`history-diff-item history-diff-${entry.type}`}>
                      <span className="history-diff-badge">
                        {entry.type === 'added' ? 'Added' : entry.type === 'removed' ? 'Removed' : 'Changed'}
                      </span>
                      <span className="history-diff-text">{entry.text}</span>
                    </div>
                  ))}
                </div>
              )}

              <div className="history-doc-preview">
                {detail.content ? (
                  <PageIndexContext.Provider value={PREVIEW_PAGE_INDEX}>
                    <EditorContent editor={previewEditor} />
                  </PageIndexContext.Provider>
                ) : (
                  <p className="history-empty">Empty page snapshot.</p>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </aside>
  );
}
