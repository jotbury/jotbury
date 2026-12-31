import { useCallback, useEffect, useState } from 'react';
import {
  api,
  type BreadcrumbAncestorItem,
  type FavoritePageItem,
  JUST_NOW_MS,
} from './api.ts';
import { formatRelativeTime } from './CommentsPanel.tsx';
import { readWhilePossible } from './read-until-loaded.ts';
import { whenSeen } from './when-seen.ts';
import {
  ChevronRightIcon,
  LockRestrictedIcon,
  StarIcon,
} from './sidebar-icons.tsx';
import './page-tools.css';

const RECENT_STORAGE_PREFIX = 'jotbury.recent.';
const RECENT_SYNC_CAP = 20;

/**
 * Hydrates the QuickSwitcher localStorage recent list from the server-side
 * page_visits endpoint. If the request fails (e.g. offline), the existing
 * localStorage recents remain untouched as an offline fallback.
 */
export async function syncServerRecentsToStorage(workspaceId: string): Promise<void> {
  try {
    const res = await api.listRecentPages(workspaceId, RECENT_SYNC_CAP);
    const ids = res.items.map((item) => item.pageId);
    if (ids.length > 0) {
      localStorage.setItem(`${RECENT_STORAGE_PREFIX}${workspaceId}`, JSON.stringify(ids));
    }
  } catch {
    /* keep localStorage offline fallback */
  }
}

export function FavoritesSection({
  favorites,
  activePageId,
  onSelectPage,
  onUnfavorite,
  onReorder,
}: {
  favorites: FavoritePageItem[];
  activePageId: string | null;
  onSelectPage: (pageId: string) => void;
  onUnfavorite: (pageId: string) => void;
  onReorder: (pageId: string, beforeId: string | null, afterId: string | null) => Promise<void>;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ id: string; edge: 'before' | 'after' } | null>(
    null,
  );

  if (favorites.length === 0) return null;

  function handleKeyReorder(index: number, dir: -1 | 1) {
    const targetIdx = index + dir;
    if (targetIdx < 0 || targetIdx >= favorites.length) return;
    const moving = favorites[index];
    const without = favorites.filter((f) => f.pageId !== moving.pageId);
    const beforeId = targetIdx > 0 ? without[targetIdx - 1]?.pageId ?? null : null;
    const afterId = without[targetIdx]?.pageId ?? null;
    void onReorder(moving.pageId, beforeId, afterId);
  }

  return (
    <section className="fav-section" aria-label="Favourites">
      <div className="fav-header">
        <button
          type="button"
          className="fav-toggle"
          onClick={() => setCollapsed((c) => !c)}
          aria-expanded={!collapsed}
        >
          <StarIcon size={12} filled />
          <span>Favourites</span>
        </button>
      </div>
      {!collapsed && (
        <div className="fav-list" role="list">
          {favorites.map((fav, idx) => {
            const isDragging = draggingId === fav.pageId;
            const dropClass =
              dropTarget && dropTarget.id === fav.pageId
                ? dropTarget.edge === 'before'
                  ? 'drag-over-before'
                  : 'drag-over-after'
                : '';

            return (
              <div
                key={fav.pageId}
                role="listitem"
                draggable
                className={`fav-row ${activePageId === fav.pageId ? 'active' : ''} ${isDragging ? 'dragging' : ''} ${dropClass}`}
                onDragStart={(e) => {
                  setDraggingId(fav.pageId);
                  e.dataTransfer.effectAllowed = 'move';
                  e.dataTransfer.setData('application/x-jotbury-favorite', fav.pageId);
                }}
                onDragOver={(e) => {
                  if (!draggingId || draggingId === fav.pageId) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  const rect = e.currentTarget.getBoundingClientRect();
                  const edge = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
                  setDropTarget({ id: fav.pageId, edge });
                }}
                onDragLeave={() => {
                  setDropTarget((cur) => (cur?.id === fav.pageId ? null : cur));
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  const sourceId =
                    e.dataTransfer.getData('application/x-jotbury-favorite') || draggingId;
                  const target = dropTarget;
                  setDraggingId(null);
                  setDropTarget(null);
                  if (!sourceId || sourceId === fav.pageId || !target) return;
                  if (target.edge === 'before') {
                    void onReorder(sourceId, null, fav.pageId);
                  } else {
                    void onReorder(sourceId, fav.pageId, null);
                  }
                }}
                onDragEnd={() => {
                  setDraggingId(null);
                  setDropTarget(null);
                }}
                onKeyDown={(e) => {
                  if (e.altKey && e.key === 'ArrowUp') {
                    e.preventDefault();
                    handleKeyReorder(idx, -1);
                  } else if (e.altKey && e.key === 'ArrowDown') {
                    e.preventDefault();
                    handleKeyReorder(idx, 1);
                  }
                }}
              >
                <button
                  type="button"
                  className="fav-name"
                  onClick={() => onSelectPage(fav.pageId)}
                  title={fav.title || 'Untitled'}
                >
                  {fav.icon && (
                    <span className="page-icon" aria-hidden="true">
                      {fav.icon}
                    </span>
                  )}
                  <span className="fav-title">{fav.title || 'Untitled'}</span>
                </button>
                <button
                  type="button"
                  className="fav-star-btn"
                  onClick={() => onUnfavorite(fav.pageId)}
                  aria-label={`Remove ${fav.title || 'Untitled'} from favourites`}
                  title="Remove from favourites"
                >
                  <StarIcon size={13} filled />
                </button>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

export { pageExportItems } from './io/ExportMenu.tsx';

export function PageBreadcrumbs({
  pageId,
  pageTitle,
  pageIcon,
  refreshKey = 0,
  onSelectPage,
}: {
  pageId: string;
  pageTitle: string | null;
  pageIcon: string | null;
  refreshKey?: number;
  onSelectPage: (pageId: string) => void;
}) {
  const [ancestors, setAncestors] = useState<BreadcrumbAncestorItem[]>([]);
  const [expandedAll, setExpandedAll] = useState(false);

  useEffect(() => {
    setExpandedAll(false);
    return whenSeen(() =>
      readWhilePossible(
        () => api.getPageAncestors(pageId),
        (res) => setAncestors(res.ancestors),
        () => setAncestors([]),
      ),
    );
  }, [pageId, refreshKey]);

  const shouldCollapse = !expandedAll && ancestors.length > 3;
  const displayed: Array<BreadcrumbAncestorItem | { ellipsis: true }> = shouldCollapse
    ? [ancestors[0], { ellipsis: true }, ancestors[ancestors.length - 2], ancestors[ancestors.length - 1]]
    : ancestors;

  return (
    <nav className="breadcrumb-bar" aria-label="Breadcrumb">
      <ol className="breadcrumb-list">
        {displayed.map((item, idx) => {
          if ('ellipsis' in item) {
            return (
              <li key="ellipsis" className="breadcrumb-item">
                <button
                  type="button"
                  className="breadcrumb-ellipsis"
                  onClick={() => setExpandedAll(true)}
                  aria-label="Show full page path"
                  title="Show full page path"
                >
                  …
                </button>
                <span className="breadcrumb-sep" aria-hidden="true">
                  <ChevronRightIcon size={12} />
                </span>
              </li>
            );
          }

          return (
            <li key={item.id ?? `restricted-${idx}`} className="breadcrumb-item">
              {item.restricted || !item.id ? (
                <span className="breadcrumb-restricted" title="Restricted page">
                  <LockRestrictedIcon size={12} />
                  <span className="breadcrumb-label">Restricted</span>
                </span>
              ) : (
                <button
                  type="button"
                  className="breadcrumb-btn"
                  onClick={() => onSelectPage(item.id!)}
                  title={item.title || 'Untitled'}
                >
                  {item.icon && <span aria-hidden="true">{item.icon}</span>}
                  <span className="breadcrumb-label">{item.title || 'Untitled'}</span>
                </button>
              )}
              <span className="breadcrumb-sep" aria-hidden="true">
                <ChevronRightIcon size={12} />
              </span>
            </li>
          );
        })}
        <li className="breadcrumb-item" aria-current="page">
          <span className="breadcrumb-current" title={pageTitle || 'Untitled'}>
            {pageIcon && <span aria-hidden="true">{pageIcon}</span>}
            <span className="breadcrumb-label">{pageTitle || 'Untitled'}</span>
          </span>
        </li>
      </ol>
    </nav>
  );
}

export interface PageEdited {
  pageId: string;
  at: string;
  by: string | null;
}

const EDITED_POLL_MS = 10_000;

/**
 * When the open page last changed and who changed it. Body text is saved over the collaboration socket, so this asks
 * the server: every few seconds while the tab can be seen, when it comes back, and at once when the caller's `refresh` is used.
 */
export function usePageEdited(pageId: string | null, workspaceId: string | null) {
  const [edited, setEdited] = useState<PageEdited | null>(null);
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    if (!pageId || !workspaceId) return;
    let alive = true;
    const load = async (maxAgeMs?: number) => {
      try {
        const [page, members] = await Promise.all([
          api.getPage(pageId, maxAgeMs),
          api.membersLately(workspaceId).catch(() => []),
        ]);
        if (!alive || !page.updatedAt) return;
        const by = members.find((m) => m.userId === page.updatedBy)?.user.name ?? null;
        setEdited({ pageId, at: page.updatedAt, by });
      } catch {
        /* the label keeps what it last knew; the page itself reports load errors */
      }
    };
    const notYet = whenSeen(() => {
      void load(tick === 0 ? JUST_NOW_MS : 0);
      return () => {};
    });
    const back = () => void load();
    const timer = window.setInterval(() => {
      if (!document.hidden) void load(); // twenty tabs in the background would use up most of what a person may ask for
    }, EDITED_POLL_MS);
    window.addEventListener('focus', back);
    return () => {
      alive = false;
      notYet();
      window.clearInterval(timer);
      window.removeEventListener('focus', back);
    };
  }, [pageId, workspaceId, tick]);

  return { edited: edited?.pageId === pageId ? edited : null, refresh };
}

/** "Edited 5m ago" in the page bar; hovering gives the name and the full date. */
export function EditedLabel({ edited }: { edited: PageEdited | null }) {
  if (!edited) return null;
  const rel = formatRelativeTime(edited.at);
  const full = new Date(edited.at).toLocaleString();
  return (
    <span className="page-edited" title={edited.by ? `Edited by ${edited.by}, ${full}` : `Edited ${full}`}>
      Edited {rel === 'Just now' ? 'just now' : rel}
    </span>
  );
}
