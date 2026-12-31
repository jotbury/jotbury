import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { api, type Page, type SearchHit } from './api.ts';

const RECENT_MAX_STORED = 20;
const RECENT_MAX_SHOWN = 8;
const DEBOUNCE_MS = 200;

const recentKey = (workspaceId: string) => `jotbury.recent.${workspaceId}`;

export function loadRecentPageIds(workspaceId: string): string[] {
  try {
    const raw = localStorage.getItem(recentKey(workspaceId));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((id): id is string => typeof id === 'string').slice(0, RECENT_MAX_STORED);
  } catch {
    return [];
  }
}

export function recordRecentPage(workspaceId: string, pageId: string): void {
  try {
    const prev = loadRecentPageIds(workspaceId);
    const next = [pageId, ...prev.filter((id) => id !== pageId)].slice(0, RECENT_MAX_STORED);
    localStorage.setItem(recentKey(workspaceId), JSON.stringify(next));
  } catch {
    /* ignore storage errors */
  }
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Highlight matching substrings using plain React <mark> nodes (never innerHTML).
function renderHighlighted(text: string, query: string): ReactNode {
  const trimmed = query.trim();
  if (!trimmed || !text) return text;

  const lowerText = text.toLowerCase();
  const lowerQuery = trimmed.toLowerCase();
  let pattern: string | null = null;

  if (lowerText.includes(lowerQuery)) {
    pattern = escapeRegExp(trimmed);
  } else {
    const terms = trimmed
      .split(/\s+/)
      .map((t) => t.trim())
      .filter((t) => t.length > 0);
    if (terms.length > 0) {
      // Match longer terms first so shorter prefixes do not shadow them.
      const unique = [...new Set(terms)].sort((a, b) => b.length - a.length);
      pattern = unique.map(escapeRegExp).join('|');
    }
  }

  if (!pattern) return text;
  const re = new RegExp(`(${pattern})`, 'gi');
  const parts = text.split(re);
  if (parts.length <= 1) return text;

  return parts.map((part, idx) =>
    idx % 2 === 1 ? (
      <mark key={idx} className="qs-mark">
        {part}
      </mark>
    ) : (
      part
    ),
  );
}

function SearchIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="7" cy="7" r="4.75" stroke="currentColor" strokeWidth="1.5" />
      <path d="M10.75 10.75L14 14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function PageDocIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M4 2.5h5.2L12.5 5.8V13.5H4V2.5Z"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
      <path d="M9 2.5V6h3.5" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
    </svg>
  );
}

interface DisplayItem {
  id: string;
  title: string;
  icon: string | null;
  snippet: string;
}

export interface QuickSwitcherProps {
  workspaceId: string;
  pages: Page[];
  /** Bumped when server recents land in storage; re-reads them without remounting (a remount would wipe a typed query). */
  recentsVersion?: number;
  onOpenPage: (id: string) => void;
  onOpenAllResults?: (initialQuery: string) => void;
  onClose: () => void;
}

export function QuickSwitcher({
  workspaceId,
  pages,
  recentsVersion = 0,
  onOpenPage,
  onOpenAllResults,
  onClose,
}: QuickSwitcherProps) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<SearchHit[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);

  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  // Focus input on open and restore prior focus on close.
  useEffect(() => {
    const prevFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    inputRef.current?.focus();
    return () => {
      prevFocused?.focus();
    };
  }, []);

  const recentItems = useMemo<DisplayItem[]>(() => {
    const byId = new Map<string, Page>();
    for (const p of pages) byId.set(p.id, p);
    const ids = loadRecentPageIds(workspaceId);
    const list: DisplayItem[] = [];
    for (const id of ids) {
      const p = byId.get(id);
      if (!p) continue;
      list.push({
        id: p.id,
        title: p.title && p.title.trim().length > 0 ? p.title : 'Untitled',
        icon: p.icon,
        snippet: '',
      });
      if (list.length >= RECENT_MAX_SHOWN) break;
    }
    return list;
  }, [workspaceId, pages, recentsVersion]);

  const trimmedQuery = query.trim();
  const isSearching = trimmedQuery.length > 0;

  useEffect(() => {
    if (!isSearching) {
      setResults([]);
      setLoading(false);
      setError(null);
      setActiveIndex(0);
      return;
    }

    setLoading(true);
    setError(null);
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      api
        .search(workspaceId, trimmedQuery, { limit: 20, signal: controller.signal })
        .then((res) => {
          setResults(res.items);
          setActiveIndex(0);
          setLoading(false);
        })
        .catch((err: unknown) => {
          if (err instanceof DOMException && err.name === 'AbortError') return;
          setError(err instanceof Error ? err.message : 'Search failed');
          setResults([]);
          setLoading(false);
        });
    }, DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [workspaceId, trimmedQuery, isSearching]);

  const visibleItems: DisplayItem[] = isSearching
    ? results.map((hit) => ({
        id: hit.id,
        title: hit.title,
        icon: hit.icon,
        snippet: hit.snippet,
      }))
    : recentItems;

  useEffect(() => {
    if (activeIndex >= visibleItems.length && visibleItems.length > 0) {
      setActiveIndex(0);
    }
  }, [activeIndex, visibleItems.length]);

  useEffect(() => {
    itemRefs.current[activeIndex]?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex]);

  function selectItem(id: string) {
    onOpenPage(id);
    onClose();
  }

  function handleDialogKeyDown(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
      return;
    }

    if (e.key === 'Tab') {
      const container = dialogRef.current;
      if (!container) return;
      const focusables = Array.from(
        container.querySelectorAll<HTMLElement>(
          'input:not([disabled]), button:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      );
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey) {
        if (document.activeElement === first || !container.contains(document.activeElement)) {
          e.preventDefault();
          last.focus();
        }
      } else if (document.activeElement === last || !container.contains(document.activeElement)) {
        e.preventDefault();
        first.focus();
      }
      return;
    }

    if (e.key === 'ArrowDown') {
      if (visibleItems.length === 0) return;
      e.preventDefault();
      setActiveIndex((cur) => (cur + 1) % visibleItems.length);
      return;
    }

    if (e.key === 'ArrowUp') {
      if (visibleItems.length === 0) return;
      e.preventDefault();
      setActiveIndex((cur) => (cur - 1 + visibleItems.length) % visibleItems.length);
      return;
    }

    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && onOpenAllResults) {
      e.preventDefault();
      onOpenAllResults(query);
      return;
    }

    if (e.key === 'Enter') {
      const target = visibleItems[activeIndex];
      if (target) {
        e.preventDefault();
        selectItem(target.id);
      }
    }
  }

  return (
    <div
      className="qs-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="qs-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Search pages"
        onKeyDown={handleDialogKeyDown}
      >
        <div className="qs-header">
          <span className="qs-search-icon">
            <SearchIcon />
          </span>
          <input
            ref={inputRef}
            type="text"
            className="qs-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search pages…"
            aria-label="Search pages"
            maxLength={100}
          />
          <button type="button" className="qs-close-btn" onClick={onClose} aria-label="Close search">
            Esc
          </button>
        </div>

        <div className="qs-body" role="listbox" aria-label={isSearching ? 'Search results' : 'Recent pages'}>
          {!isSearching && visibleItems.length > 0 && <div className="qs-section-label">Recent</div>}

          {loading && <div className="qs-status">Searching…</div>}

          {!loading && error && (
            <div className="qs-error" role="alert">
              {error}
            </div>
          )}

          {!loading && !error && isSearching && visibleItems.length === 0 && (
            <div className="qs-empty">No pages found</div>
          )}

          {!loading && !error && !isSearching && visibleItems.length === 0 && (
            <div className="qs-empty">No recent pages</div>
          )}

          {!loading &&
            !error &&
            visibleItems.map((item, idx) => (
              <button
                key={item.id}
                ref={(el) => {
                  itemRefs.current[idx] = el;
                }}
                type="button"
                role="option"
                aria-selected={idx === activeIndex}
                className={`qs-row ${idx === activeIndex ? 'active' : ''}`}
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={() => selectItem(item.id)}
              >
                <span className="qs-row-icon" aria-hidden="true">
                  {item.icon ? item.icon : <PageDocIcon />}
                </span>
                <span className="qs-row-text">
                  <span className="qs-row-title">
                    {isSearching ? renderHighlighted(item.title, trimmedQuery) : item.title}
                  </span>
                  {item.snippet && (
                    <span className="qs-row-snippet">
                      {isSearching ? renderHighlighted(item.snippet, trimmedQuery) : item.snippet}
                    </span>
                  )}
                </span>
              </button>
            ))}
        </div>

        <div className="qs-footer">
          <span>↑↓ Navigate</span>
          <span>↵ Open</span>
          <span>Esc Close</span>
          {onOpenAllResults && (
            <button
              type="button"
              className="qs-all-results-btn"
              onClick={() => onOpenAllResults(query)}
              aria-label="All results (Cmd+Enter)"
            >
              All results <span className="qs-all-results-key">⌘↵</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
