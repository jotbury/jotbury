import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PageIndexEntry } from './extensions/page-link.tsx';
import { PageIcon } from './icons.tsx';

export function PageLinkPicker({
  pages,
  currentPageId,
  coords,
  onSelect,
  onClose,
}: {
  pages: PageIndexEntry[];
  currentPageId: string;
  coords: { top: number; bottom: number; left: number };
  onSelect: (pageId: string) => void;
  onClose: () => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [pos, setPos] = useState({ top: coords.bottom + 4, left: coords.left });

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return pages.filter((p) => {
      if (p.id === currentPageId) return false;
      if (!q) return true;
      return (p.title ?? 'Untitled').toLowerCase().includes(q);
    });
  }, [pages, currentPageId, query]);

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
  }, [coords, filtered.length]);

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
      aria-label="Link to page"
    >
      <input
        ref={inputRef}
        type="text"
        className="page-picker-search"
        value={query}
        placeholder="Search pages…"
        aria-label="Search pages to link"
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
            onSelect(filtered[active].id);
          }
        }}
      />
      <div ref={listRef} className="page-picker-list" role="listbox">
        {filtered.length === 0 ? (
          <div className="page-picker-empty">No pages found</div>
        ) : (
          filtered.map((p, i) => (
            <button
              key={p.id}
              type="button"
              role="option"
              aria-selected={i === active}
              className={`page-picker-item${i === active ? ' active' : ''}`}
              onMouseEnter={() => setActive(i)}
              onClick={() => onSelect(p.id)}
            >
              <span className="page-picker-icon" aria-hidden="true">
                {p.icon ? p.icon : <PageIcon size={18} />}
              </span>
              <span className="page-picker-title">{p.title?.trim() || 'Untitled'}</span>
            </button>
          ))
        )}
      </div>
    </div>
  );
}
