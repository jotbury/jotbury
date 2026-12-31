import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import {
  buildSearchQueryOptions,
  toggleKindFilter,
  type SearchEditedWithinDays,
  type SearchFilterState,
} from '@jotbury/shared';
import {
  api,
  type PageWithSpace,
  type SearchHit,
  type Teamspace,
  type WorkspaceMemberItem,
} from './api.ts';
import './SearchResults.css';

const DEBOUNCE_MS = 200;

const EDITED_WITHIN_OPTIONS: ReadonlyArray<{ days: SearchEditedWithinDays; label: string }> = [
  { days: 1, label: 'Today' },
  { days: 7, label: '7 days' },
  { days: 30, label: '30 days' },
];

type FilterMenuKey = 'createdBy' | 'editedWithinDays' | 'teamspaceId' | null;

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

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

export interface SearchResultsProps {
  workspaceId: string;
  initialQuery?: string;
  pages: PageWithSpace[];
  teamspaces: Teamspace[];
  onOpenPage: (id: string) => void;
  onClose: () => void;
}

export function SearchResults({
  workspaceId,
  initialQuery = '',
  pages,
  teamspaces: initialTeamspaces,
  onOpenPage,
  onClose,
}: SearchResultsProps) {
  const [query, setQuery] = useState(initialQuery);
  const [filters, setFilters] = useState<SearchFilterState>({});
  const [openMenu, setOpenMenu] = useState<FilterMenuKey>(null);
  const [members, setMembers] = useState<WorkspaceMemberItem[]>([]);
  const [teamspaces, setTeamspaces] = useState<Teamspace[]>(initialTeamspaces);
  const [results, setResults] = useState<SearchHit[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);

  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const filtersRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const createdByBtnRef = useRef<HTMLButtonElement>(null);
  const editedBtnRef = useRef<HTMLButtonElement>(null);
  const teamspaceBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const prevFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    inputRef.current?.focus();
    return () => {
      prevFocused?.focus();
    };
  }, []);

  useEffect(() => {
    let live = true;
    api
      .listMembers(workspaceId)
      .then((list) => {
        if (live && Array.isArray(list)) setMembers(list);
      })
      .catch(() => {
        if (live) setMembers([]);
      });
    api
      .listTeamspaces(workspaceId)
      .then((list) => {
        if (live && Array.isArray(list)) setTeamspaces(list);
      })
      .catch(() => {
        /* keep initialTeamspaces */
      });
    return () => {
      live = false;
    };
  }, [workspaceId]);

  useEffect(() => {
    if (!openMenu) return;
    const onMouseDown = (e: MouseEvent) => {
      if (filtersRef.current && !filtersRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    };
    window.addEventListener('mousedown', onMouseDown);
    return () => window.removeEventListener('mousedown', onMouseDown);
  }, [openMenu]);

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
    const filterOpts = buildSearchQueryOptions(filters);
    const timer = window.setTimeout(() => {
      api
        .search(workspaceId, trimmedQuery, {
          limit: 50,
          ...filterOpts,
          signal: controller.signal,
        })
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
  }, [workspaceId, trimmedQuery, isSearching, filters]);

  useEffect(() => {
    if (activeIndex >= results.length && results.length > 0) {
      setActiveIndex(0);
    }
  }, [activeIndex, results.length]);

  useEffect(() => {
    itemRefs.current[activeIndex]?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex]);

  const pageMap = useMemo(() => {
    const map = new Map<string, PageWithSpace>();
    for (const p of pages) map.set(p.id, p);
    return map;
  }, [pages]);

  const teamspaceMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const ts of teamspaces) map.set(ts.id, ts.name);
    return map;
  }, [teamspaces]);

  function spaceLabelFor(hit: SearchHit): string {
    if (hit.kind === 'row' || hit.databaseId) return 'Database';
    const page = pageMap.get(hit.id);
    if (!page) return 'Workspace';
    if (page.visibility === 'private') return 'Private';
    if (page.visibility === 'teamspace' && page.teamspaceId) {
      return teamspaceMap.get(page.teamspaceId) ?? 'Teamspace';
    }
    return 'Workspace';
  }

  function selectResult(id: string) {
    onOpenPage(id);
    onClose();
  }

  function closeMenuAndRestoreChip(menu: FilterMenuKey) {
    setOpenMenu(null);
    if (menu === 'createdBy') createdByBtnRef.current?.focus();
    else if (menu === 'editedWithinDays') editedBtnRef.current?.focus();
    else if (menu === 'teamspaceId') teamspaceBtnRef.current?.focus();
  }

  function handleDialogKeyDown(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (e.key === 'Escape') {
      e.preventDefault();
      if (openMenu !== null) {
        closeMenuAndRestoreChip(openMenu);
      } else {
        onClose();
      }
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

    if (openMenu !== null) return;

    if (e.key === 'ArrowDown') {
      if (results.length === 0) return;
      e.preventDefault();
      setActiveIndex((cur) => (cur + 1) % results.length);
      return;
    }

    if (e.key === 'ArrowUp') {
      if (results.length === 0) return;
      e.preventDefault();
      setActiveIndex((cur) => (cur - 1 + results.length) % results.length);
      return;
    }

    if (e.key === 'Enter') {
      const activeEl = document.activeElement;
      if (activeEl instanceof HTMLElement && filtersRef.current?.contains(activeEl)) {
        return;
      }
      const target = results[activeIndex];
      if (target) {
        e.preventDefault();
        selectResult(target.id);
      }
    }
  }

  const selectedMember = filters.createdBy
    ? members.find((m) => m.user.id === filters.createdBy)?.user.name ?? 'Member'
    : null;
  const selectedEditedLabel = filters.editedWithinDays
    ? EDITED_WITHIN_OPTIONS.find((o) => o.days === filters.editedWithinDays)?.label ?? null
    : null;
  const selectedTeamspace = filters.teamspaceId
    ? teamspaceMap.get(filters.teamspaceId) ?? 'Teamspace'
    : null;

  return (
    <div
      className="sr-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="sr-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="All search results"
        onKeyDown={handleDialogKeyDown}
      >
        <div className="sr-header">
          <span className="sr-search-icon">
            <SearchIcon />
          </span>
          <input
            ref={inputRef}
            type="text"
            className="sr-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search pages and databases…"
            aria-label="Search query"
            maxLength={100}
          />
          <button type="button" className="sr-close-btn" onClick={onClose} aria-label="Close search">
            Esc
          </button>
        </div>

        <div ref={filtersRef} className="sr-filters" role="group" aria-label="Search filters">
          <button
            type="button"
            className={`sr-chip ${filters.kind === 'page' ? 'on' : ''}`}
            aria-pressed={filters.kind === 'page'}
            onClick={() =>
              setFilters((cur) => ({ ...cur, kind: toggleKindFilter(cur.kind, 'page') }))
            }
          >
            Pages
          </button>

          <button
            type="button"
            className={`sr-chip ${filters.kind === 'row' ? 'on' : ''}`}
            aria-pressed={filters.kind === 'row'}
            onClick={() =>
              setFilters((cur) => ({ ...cur, kind: toggleKindFilter(cur.kind, 'row') }))
            }
          >
            Databases
          </button>

          <div className="sr-filter-wrap">
            <button
              ref={createdByBtnRef}
              type="button"
              className={`sr-chip ${filters.createdBy ? 'on' : ''}`}
              aria-haspopup="menu"
              aria-expanded={openMenu === 'createdBy'}
              onClick={() => setOpenMenu((m) => (m === 'createdBy' ? null : 'createdBy'))}
            >
              {selectedMember ? `Created by: ${selectedMember}` : 'Created by'}
            </button>
            {openMenu === 'createdBy' && (
              <div className="sr-menu" role="menu" aria-label="Created by">
                {filters.createdBy && (
                  <button
                    type="button"
                    role="menuitem"
                    className="sr-menu-item sr-menu-clear"
                    onClick={() => {
                      setFilters((cur) => ({ ...cur, createdBy: undefined }));
                      closeMenuAndRestoreChip('createdBy');
                    }}
                  >
                    Anyone
                  </button>
                )}
                {members.length === 0 ? (
                  <div className="sr-menu-empty">No members</div>
                ) : (
                  members.map((m) => (
                    <button
                      key={m.user.id}
                      type="button"
                      role="menuitemradio"
                      aria-checked={filters.createdBy === m.user.id}
                      className={`sr-menu-item ${filters.createdBy === m.user.id ? 'on' : ''}`}
                      onClick={() => {
                        setFilters((cur) => ({
                          ...cur,
                          createdBy: cur.createdBy === m.user.id ? undefined : m.user.id,
                        }));
                        closeMenuAndRestoreChip('createdBy');
                      }}
                    >
                      <span>{m.user.name}</span>
                    </button>
                  ))
                )}
              </div>
            )}
          </div>

          <div className="sr-filter-wrap">
            <button
              ref={editedBtnRef}
              type="button"
              className={`sr-chip ${filters.editedWithinDays ? 'on' : ''}`}
              aria-haspopup="menu"
              aria-expanded={openMenu === 'editedWithinDays'}
              onClick={() =>
                setOpenMenu((m) => (m === 'editedWithinDays' ? null : 'editedWithinDays'))
              }
            >
              {selectedEditedLabel ? `Last edited: ${selectedEditedLabel}` : 'Last edited'}
            </button>
            {openMenu === 'editedWithinDays' && (
              <div className="sr-menu" role="menu" aria-label="Last edited">
                {filters.editedWithinDays && (
                  <button
                    type="button"
                    role="menuitem"
                    className="sr-menu-item sr-menu-clear"
                    onClick={() => {
                      setFilters((cur) => ({ ...cur, editedWithinDays: undefined }));
                      closeMenuAndRestoreChip('editedWithinDays');
                    }}
                  >
                    Any time
                  </button>
                )}
                {EDITED_WITHIN_OPTIONS.map((opt) => (
                  <button
                    key={opt.days}
                    type="button"
                    role="menuitemradio"
                    aria-checked={filters.editedWithinDays === opt.days}
                    className={`sr-menu-item ${filters.editedWithinDays === opt.days ? 'on' : ''}`}
                    onClick={() => {
                      setFilters((cur) => ({
                        ...cur,
                        editedWithinDays: cur.editedWithinDays === opt.days ? undefined : opt.days,
                      }));
                      closeMenuAndRestoreChip('editedWithinDays');
                    }}
                  >
                    <span>{opt.label}</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="sr-filter-wrap">
            <button
              ref={teamspaceBtnRef}
              type="button"
              className={`sr-chip ${filters.teamspaceId ? 'on' : ''}`}
              aria-haspopup="menu"
              aria-expanded={openMenu === 'teamspaceId'}
              onClick={() => setOpenMenu((m) => (m === 'teamspaceId' ? null : 'teamspaceId'))}
            >
              {selectedTeamspace ? `In teamspace: ${selectedTeamspace}` : 'In teamspace'}
            </button>
            {openMenu === 'teamspaceId' && (
              <div className="sr-menu" role="menu" aria-label="In teamspace">
                {filters.teamspaceId && (
                  <button
                    type="button"
                    role="menuitem"
                    className="sr-menu-item sr-menu-clear"
                    onClick={() => {
                      setFilters((cur) => ({ ...cur, teamspaceId: undefined }));
                      closeMenuAndRestoreChip('teamspaceId');
                    }}
                  >
                    Any teamspace
                  </button>
                )}
                {teamspaces.length === 0 ? (
                  <div className="sr-menu-empty">No teamspaces</div>
                ) : (
                  teamspaces.map((ts) => (
                    <button
                      key={ts.id}
                      type="button"
                      role="menuitemradio"
                      aria-checked={filters.teamspaceId === ts.id}
                      className={`sr-menu-item ${filters.teamspaceId === ts.id ? 'on' : ''}`}
                      onClick={() => {
                        setFilters((cur) => ({
                          ...cur,
                          teamspaceId: cur.teamspaceId === ts.id ? undefined : ts.id,
                        }));
                        closeMenuAndRestoreChip('teamspaceId');
                      }}
                    >
                      <span>{ts.name}</span>
                    </button>
                  ))
                )}
              </div>
            )}
          </div>
        </div>

        <div className="sr-body" role="listbox" aria-label="Search results">
          {!isSearching && (
            <div className="sr-empty">Type to search pages and databases</div>
          )}

          {isSearching && loading && <div className="sr-status">Searching…</div>}

          {isSearching && !loading && error && (
            <div className="sr-error" role="alert">
              {error}
            </div>
          )}

          {isSearching && !loading && !error && results.length === 0 && (
            <div className="sr-empty">No results</div>
          )}

          {isSearching &&
            !loading &&
            !error &&
            results.map((hit, idx) => {
              const space = spaceLabelFor(hit);
              return (
                <button
                  key={hit.id}
                  ref={(el) => {
                    itemRefs.current[idx] = el;
                  }}
                  type="button"
                  role="option"
                  aria-selected={idx === activeIndex}
                  className={`sr-row ${idx === activeIndex ? 'active' : ''}`}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => selectResult(hit.id)}
                >
                  <span className="sr-row-icon" aria-hidden="true">
                    {hit.icon ? hit.icon : <PageDocIcon />}
                  </span>
                  <span className="sr-row-text">
                    <span className="sr-row-top">
                      <span className="sr-row-title">
                        {renderHighlighted(hit.title, trimmedQuery)}
                      </span>
                      {space && <span className="sr-row-space">{space}</span>}
                    </span>
                    {hit.snippet && (
                      <span className="sr-row-snippet">
                        {renderHighlighted(hit.snippet, trimmedQuery)}
                      </span>
                    )}
                  </span>
                </button>
              );
            })}
        </div>

        <div className="sr-footer">
          <span>↑↓ Navigate</span>
          <span>↵ Open</span>
          <span>Esc Close</span>
        </div>
      </div>
    </div>
  );
}
