import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ViewType } from '@jotbury/shared';
import { api, type DatabaseSummary, type DatabaseView } from '../api.ts';
import { DatabaseIcon, ViewTypeIcon } from './icons.tsx';

interface PickerEntry {
  key: string;
  databaseId: string;
  databaseName: string;
  viewId: string | null;
  viewName: string | null;
  viewType: ViewType;
}

export function LinkedDatabasePicker({
  pageId,
  workspaceId,
  coords,
  onSelect,
  onClose,
}: {
  pageId?: string;
  workspaceId?: string;
  coords: { top: number; bottom: number; left: number };
  onSelect: (databaseId: string, viewId: string | null) => void;
  onClose: () => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const [entries, setEntries] = useState<PickerEntry[]>([]);
  const [hasDatabases, setHasDatabases] = useState(true);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [pos, setPos] = useState({ top: coords.bottom + 4, left: coords.left });

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    const resolveWorkspaceId = workspaceId
      ? Promise.resolve(workspaceId)
      : pageId
        ? api.getPage(pageId).then((page) => page.workspaceId)
        : Promise.reject(new Error('Missing workspace'));

    resolveWorkspaceId
      .then((wsId) => api.listDatabases(wsId))
      .then(async (dbs: DatabaseSummary[]) => {
        if (cancelled) return;
        setHasDatabases(dbs.length > 0);
        const viewLists = await Promise.all(
          dbs.map((d) => api.listViews(d.id).catch(() => [] as DatabaseView[])),
        );
        if (cancelled) return;
        const flat: PickerEntry[] = [];
        dbs.forEach((d, idx) => {
          const views = viewLists[idx] ?? [];
          if (views.length === 0) {
            flat.push({
              key: d.id,
              databaseId: d.id,
              databaseName: d.name,
              viewId: null,
              viewName: null,
              viewType: 'table',
            });
          } else {
            for (const v of views) {
              flat.push({
                key: `${d.id}:${v.id}`,
                databaseId: d.id,
                databaseName: d.name,
                viewId: v.id,
                viewName: v.name,
                viewType: v.type,
              });
            }
          }
        });
        setEntries(flat);
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Could not load databases.');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [pageId, workspaceId]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter(
      (e) =>
        e.databaseName.toLowerCase().includes(q) ||
        (e.viewName ?? '').toLowerCase().includes(q),
    );
  }, [entries, query]);

  useEffect(() => {
    setActive(0);
  }, [query]);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const pad = 8;
    let left = coords.left;
    if (left + rect.width > window.innerWidth - pad) {
      left = Math.max(pad, window.innerWidth - rect.width - pad);
    }
    if (left < pad) left = pad;

    let top = coords.bottom + 4;
    if (top + rect.height > window.innerHeight - pad) {
      const above = coords.top - 4 - rect.height;
      top = above >= pad ? above : Math.max(pad, window.innerHeight - rect.height - pad);
    }
    setPos({ top, left });
  }, [coords, filtered.length, loading]);

  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>('.page-picker-item.active');
    el?.scrollIntoView({ block: 'nearest' });
  }, [active, query]);

  useEffect(() => {
    const onMouseDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    document.addEventListener('mousedown', onMouseDown, true);
    return () => document.removeEventListener('mousedown', onMouseDown, true);
  }, [onClose]);

  return (
    <div
      ref={rootRef}
      className="page-picker"
      style={{ position: 'fixed', top: pos.top, left: pos.left }}
      role="dialog"
      aria-label="Link to database"
    >
      <input
        ref={inputRef}
        type="text"
        className="page-picker-search"
        value={query}
        placeholder="Search databases or views…"
        aria-label="Search databases and views"
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            onClose();
          } else if (e.key === 'ArrowDown' && filtered.length > 0) {
            e.preventDefault();
            setActive((a) => (a + 1) % filtered.length);
          } else if (e.key === 'ArrowUp' && filtered.length > 0) {
            e.preventDefault();
            setActive((a) => (a - 1 + filtered.length) % filtered.length);
          } else if (e.key === 'Enter' && filtered[active]) {
            e.preventDefault();
            onSelect(filtered[active].databaseId, filtered[active].viewId);
          }
        }}
      />
      <div ref={listRef} className="page-picker-list" role="listbox">
        {loading ? (
          <div className="page-picker-empty">Loading databases…</div>
        ) : error ? (
          <div className="page-picker-empty" role="alert">{error}</div>
        ) : !hasDatabases ? (
          <div className="page-picker-empty">No databases in this workspace yet.</div>
        ) : filtered.length === 0 ? (
          <div className="page-picker-empty">No matching databases or views</div>
        ) : (
          filtered.map((entry, i) => (
            <button
              key={entry.key}
              type="button"
              role="option"
              aria-selected={i === active}
              className={`page-picker-item${i === active ? ' active' : ''}`}
              onMouseEnter={() => setActive(i)}
              onClick={() => onSelect(entry.databaseId, entry.viewId)}
            >
              <span className="page-picker-icon" aria-hidden="true">
                {entry.viewId ? <ViewTypeIcon type={entry.viewType} size={16} /> : <DatabaseIcon size={16} />}
              </span>
              <span className="page-picker-title">
                {entry.viewName ? `${entry.databaseName} · ${entry.viewName}` : entry.databaseName}
              </span>
            </button>
          ))
        )}
      </div>
    </div>
  );
}
