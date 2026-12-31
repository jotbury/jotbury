import { useEffect, useRef, useState } from 'react';
import { buildPagePath } from '@jotbury/shared';
import {
  api,
  type Block,
  type DatabaseProperty,
  type DatabaseRow,
  type DatabaseSummary,
  type Page,
  type WorkspaceMemberItem,
} from '../api.ts';
import { PageEditor } from '../Editor.tsx';
import type { PageHeaderPatch } from '../typed-title.ts';
import { CellEditor } from './CellEditor.tsx';
import { InlineLinkedView } from './InlineLinkedView.tsx';
import { AddPropertyPopover } from './TableView.tsx';
import {
  CloseIcon,
  CopyIcon,
  ExpandIcon,
  MoreIcon,
  PlusIcon,
  PropertyTypeIcon,
  TrashIcon,
} from './icons.tsx';
import './step4-table.css';

type LinkedBlockConfig = {
  id: string;
  // Blocks written by the template instantiator carry a viewId and no databaseId; blocks written by hand carry the
  // databaseId directly. Exactly one of the two is needed, the database is resolved from the view when missing.
  databaseId: string | null;
  viewId: string | null;
  relationProperty: string;
};

function parseLinkedViewBlocks(blocks: Block[]): LinkedBlockConfig[] {
  const out: LinkedBlockConfig[] = [];
  for (const b of blocks) {
    if (b.type !== 'database_view') continue;
    const rawProps = (b as Block & { props?: unknown }).props;
    if (!rawProps || typeof rawProps !== 'object') continue;
    const p = rawProps as Record<string, unknown>;
    const dbId = typeof p.databaseId === 'string' ? p.databaseId : null;
    const viewId = typeof p.viewId === 'string' ? p.viewId : null;
    const rf =
      p.rowFilter && typeof p.rowFilter === 'object'
        ? (p.rowFilter as Record<string, unknown>)
        : null;
    const relProp = rf && typeof rf.relationProperty === 'string' ? rf.relationProperty : null;
    if ((dbId || viewId) && relProp) {
      out.push({ id: b.id, databaseId: dbId, viewId, relationProperty: relProp });
    }
  }
  return out;
}

export function RowPeek({
  workspaceId,
  row,
  properties,
  allPages,
  canEdit,
  locked = false,
  members,
  relationRowTitles,
  peekMode = 'side',
  databaseId,
  workspaceDatabases,
  onCreateProperty,
  onLinkTitles,
  onUpdateCell,
  onUpdateTitle,
  onUpdateProperty,
  onDeleteRow,
  onRefreshParent,
  onOpenPage,
  onNavigateRow,
  onClose,
}: {
  workspaceId: string;
  row: DatabaseRow;
  properties: DatabaseProperty[];
  allPages: Page[];
  canEdit: boolean;
  /** The database's structure is frozen: the row stays editable, properties and their options do not. */
  locked?: boolean;
  members: WorkspaceMemberItem[];
  relationRowTitles: ReadonlyMap<string, string>;
  peekMode?: 'side' | 'centre';
  databaseId: string;
  workspaceDatabases: DatabaseSummary[];
  onCreateProperty: React.ComponentProps<typeof AddPropertyPopover>['onCreate'];
  onLinkTitles: (titles: Record<string, string>) => void;
  onUpdateCell: (rowId: string, propId: string, value: unknown, opts?: { keepalive: boolean }) => Promise<void>;
  onUpdateTitle: (rowId: string, patch: PageHeaderPatch, tell?: (error: unknown) => boolean) => Promise<boolean>;
  onUpdateProperty: (
    propId: string,
    patch: { name?: string; config?: Record<string, unknown> },
  ) => Promise<void>;
  onDeleteRow: (rowId: string) => Promise<void>;
  onRefreshParent: () => void;
  onOpenPage?: (id: string) => void;
  onNavigateRow?: (direction: 'prev' | 'next') => void;
  onClose: () => void;
}) {
  const [fullPage, setFullPage] = useState(false);
  const [editingPropId, setEditingPropId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [addPropOpen, setAddPropOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const [copiedLink, setCopiedLink] = useState(false);
  const [linkedViews, setLinkedViews] = useState<LinkedBlockConfig[]>([]);
  const prevPathRef = useRef<string | null>(null);
  const fullPageRef = useRef(false);
  fullPageRef.current = fullPage;
  const panelRef = useRef<HTMLElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (peekMode === 'centre') {
      panelRef.current?.focus();
    }
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      const opener = openerRef.current;
      if (opener && opener.isConnected) {
        opener.focus();
      }
    };
  }, [peekMode]);

  useEffect(() => {
    const rowPath = buildPagePath(row.id);
    if (fullPage) {
      if (window.location.pathname !== rowPath) {
        prevPathRef.current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
        window.history.pushState({ pageId: row.id }, '', rowPath);
      }
    } else if (prevPathRef.current !== null) {
      if (window.location.pathname === rowPath) {
        window.history.pushState(null, '', prevPathRef.current);
      }
      prevPathRef.current = null;
    }
  }, [fullPage, row.id]);

  useEffect(() => {
    const rowPath = buildPagePath(row.id);
    const onPopState = () => {
      if (fullPageRef.current && window.location.pathname !== rowPath) {
        prevPathRef.current = null;
        setFullPage(false);
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => {
      window.removeEventListener('popstate', onPopState);
      if (prevPathRef.current !== null && window.location.pathname === rowPath) {
        window.history.pushState(null, '', prevPathRef.current);
      }
      prevPathRef.current = null;
    };
  }, [row.id]);

  useEffect(() => {
    if (!menuOpen) return;
    menuRef.current?.querySelector('button')?.focus();
    const onDown = (e: MouseEvent) => {
      if (!menuRef.current?.parentElement?.contains(e.target as Node)) setMenuOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [menuOpen]);

  useEffect(() => {
    setMenuOpen(false);
    setAddPropOpen(false);
    setConfirmDelete(false);
    setEditingPropId(null);
    setCopiedLink(false);
  }, [row.id]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // The add-property popover handles its own keys.
      if (addPropOpen && e.key !== 'Tab') return;
      if (e.key === 'Escape' && menuOpen) {
        e.preventDefault();
        setMenuOpen(false);
        return;
      }
      if (e.key === 'Escape' && !editingPropId) {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key === 'Tab' && peekMode === 'centre' && panelRef.current) {
        const focusable = Array.from(
          panelRef.current.querySelectorAll<HTMLElement>(
            'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
          ),
        ).filter((el) => el.offsetParent !== null);
        if (focusable.length === 0) {
          e.preventDefault();
          panelRef.current.focus();
          return;
        }
        const first = focusable[0]!;
        const last = focusable[focusable.length - 1]!;
        if (e.shiftKey) {
          if (document.activeElement === first || document.activeElement === panelRef.current) {
            e.preventDefault();
            last.focus();
          }
        } else if (document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
        return;
      }
      if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !editingPropId && onNavigateRow) {
        const target = e.target as HTMLElement | null;
        const inEditable =
          target &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT' ||
            target.isContentEditable);
        if (!inEditable) {
          e.preventDefault();
          onNavigateRow(e.key === 'ArrowUp' ? 'prev' : 'next');
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [addPropOpen, editingPropId, menuOpen, onClose, onNavigateRow, peekMode]);

  useEffect(() => {
    let cancelled = false;
    api
      .blocks(row.id)
      .then(async (blocks) => {
        const parsed = parseLinkedViewBlocks(blocks);
        // Resolve the database of view-only blocks (what the template instantiator writes).
        const resolved: LinkedBlockConfig[] = [];
        for (const lv of parsed) {
          if (lv.databaseId) {
            resolved.push(lv);
            continue;
          }
          try {
            const res = await api.listViewRows(lv.viewId as string, { limit: 1 });
            if (res.view?.databaseId) resolved.push({ ...lv, databaseId: res.view.databaseId });
          } catch {
            // A view the user cannot read (or that was deleted) simply shows nothing.
          }
        }
        if (!cancelled) setLinkedViews(resolved);
      })
      .catch(() => {
        if (!cancelled) setLinkedViews([]);
      });
    return () => {
      cancelled = true;
    };
  }, [row.id]);

  const nonTitleProps = properties.filter((p) => p.type !== 'title');
  const containerModeClass = fullPage ? 'is-full' : peekMode === 'centre' ? 'is-centre' : '';

  function handleCopyLink() {
    const url = `${window.location.origin}${buildPagePath(row.id)}`;
    if (!navigator.clipboard?.writeText) return;
    void navigator.clipboard
      .writeText(url)
      .then(() => {
        setCopiedLink(true);
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => {
          setCopiedLink(false);
        }, 1500);
      })
      .catch(() => {
        // Silent fallback if clipboard access is denied.
      });
  }

  return (
    // A right click in here is not for the page that the table is on: that would open a menu of its own, for the whole table.
    <div className={`db-peek-backdrop ${containerModeClass}`} onClick={onClose} onContextMenu={(e) => e.stopPropagation()}>
      <aside
        ref={panelRef}
        tabIndex={-1}
        className={`db-peek-panel ${containerModeClass}`}
        role="dialog"
        aria-modal="true"
        aria-label={row.title || 'Untitled row'}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="db-peek-topbar">
          <div className="db-peek-topbar-left">
            <button
              type="button"
              className="db-icon-btn"
              title={fullPage ? 'Switch to peek' : 'Open as full page'}
              aria-label={fullPage ? 'Switch to peek' : 'Open as full page'}
              onClick={() => setFullPage((f) => !f)}
            >
              <ExpandIcon size={14} />
            </button>
            <button
              type="button"
              className="db-btn-sm db-peek-copy-btn"
              title="Copy link to row"
              aria-label="Copy link to row"
              onClick={handleCopyLink}
            >
              <CopyIcon size={13} />
              <span>{copiedLink ? 'Copied' : 'Copy link'}</span>
            </button>
          </div>
          <div className="db-peek-topbar-right">
            {canEdit && !confirmDelete && (
              <div className="db-peek-menu-anchor">
                <button
                  type="button"
                  className="db-icon-btn"
                  title="Row options"
                  aria-label="Row options"
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  onClick={() => setMenuOpen((o) => !o)}
                >
                  <MoreIcon size={14} />
                </button>
                {menuOpen && (
                  <div ref={menuRef} className="db-peek-menu" role="menu" aria-label="Row options">
                    <button
                      type="button"
                      role="menuitem"
                      className="db-menu-item db-menu-danger"
                      onClick={() => {
                        setMenuOpen(false);
                        setConfirmDelete(true);
                      }}
                    >
                      <TrashIcon size={13} />
                      <span>Delete row</span>
                    </button>
                  </div>
                )}
              </div>
            )}
            {canEdit && confirmDelete && (
              <div className="db-peek-confirm">
                <span>Delete row?</span>
                <button type="button" className="db-btn-sm" onClick={() => setConfirmDelete(false)}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="db-btn-sm db-btn-danger"
                  onClick={() => void onDeleteRow(row.id)}
                >
                  Delete
                </button>
              </div>
            )}
            <button
              type="button"
              className="db-icon-btn"
              title="Close"
              aria-label="Close"
              onClick={onClose}
            >
              <CloseIcon size={15} />
            </button>
          </div>
        </div>

        <div className="db-peek-scroll">
          {/* Row page body using existing PageEditor */}
          <div className="db-peek-editor">
            <PageEditor
              key={row.id}
              workspaceId={workspaceId}
              pageId={row.id}
              title={row.title}
              icon={row.icon}
              allPages={allPages}
              onUpdatePage={onUpdateTitle}
              onOpenPage={onOpenPage}
              afterTitle={
                <>
              <div className="db-peek-props" role="region" aria-label="Row properties">
                {nonTitleProps.map((prop) => (
                  <div key={prop.id} className="db-peek-prop-row">
                    <div className="db-peek-prop-label">
                      <PropertyTypeIcon type={prop.type} size={13} className="db-prop-icon" />
                      <span>{prop.name}</span>
                    </div>
                    <div className="db-peek-prop-val">
                      <CellEditor
                        property={prop}
                        rowId={row.id}
                        value={row.values[prop.id]}
                        canEdit={canEdit}
                        editing={editingPropId === prop.id}
                        onStartEdit={() => setEditingPropId(prop.id)}
                        onStopEdit={() => setEditingPropId((cur) => (cur === prop.id ? null : cur))}
                        onCommit={(val) => onUpdateCell(row.id, prop.id, val)}
                        onLeave={(val) => onUpdateCell(row.id, prop.id, val, { keepalive: true })}
                        onUpdateProperty={canEdit && !locked ? onUpdateProperty : undefined}
                        members={members}
                        relationRowTitles={relationRowTitles}
                        onLinkTitles={onLinkTitles}
                      />
                    </div>
                  </div>
                ))}
              </div>
              {canEdit && !locked && (
                <div className="db-peek-add-prop">
                  <button
                    type="button"
                    className="db-peek-add-prop-btn"
                    aria-haspopup="dialog"
                    aria-expanded={addPropOpen}
                    onClick={() => setAddPropOpen((o) => !o)}
                  >
                    <PlusIcon size={13} />
                    <span>Add a property</span>
                  </button>
                  {addPropOpen && (
                    <AddPropertyPopover
                      databaseId={databaseId}
                      properties={properties}
                      workspaceDatabases={workspaceDatabases}
                      onCreate={async (input) => {
                        await onCreateProperty(input);
                        setAddPropOpen(false);
                      }}
                      onClose={() => setAddPropOpen(false)}
                    />
                  )}
                </div>
              )}

              <hr className="db-peek-divider" />
            </>
              }
            />
          </div>


          {/* Inline linked views declared on this row page */}
          {linkedViews.length > 0 && (
            <div className="db-peek-linked-views">
              {linkedViews.map((lv) => (
                <InlineLinkedView
                  key={lv.id}
                  targetDatabaseId={lv.databaseId as string}
                  relationPropertyId={lv.relationProperty}
                  sourceRowPageId={row.id}
                  canEdit={canEdit}
                  members={members}
                  onRowChanged={onRefreshParent}
                />
              ))}
            </div>
          )}
        </div>
      </aside>
    </div>
  );
}
