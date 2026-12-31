// Stream S3 — page header: cover band (gradient or workspace image) with change /
// reposition / remove controls, the "..." page options menu (full width, small text,
// font, lock, duplicate, copy link, trash, last edited by), and the display settings
// applied to the editor container as data attributes (page-header.css).
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  api,
  getStoredToken,
  type Page,
  type PageFont,
  type UpdatePagePatch,
  type WorkspaceRole,
  JUST_NOW_MS,
} from './api.ts';
import { ContextMenu, type ContextMenuItem } from './ContextMenu.tsx';
import { convertHeicIfNeeded, downscaleImage, isHeicFile } from './images.ts';
import { formatRelativeTime } from './CommentsPanel.tsx';
import { readWhilePossible } from './read-until-loaded.ts';
import { whenSeen } from './when-seen.ts';
import { PAGE_COVER_GRADIENTS, buildPagePath, parseCover } from '@jotbury/shared';
import './page-header.css';

const FONTS: { id: PageFont; label: string }[] = [
  { id: 'default', label: 'Font: Default' },
  { id: 'serif', label: 'Font: Serif' },
  { id: 'mono', label: 'Font: Mono' },
];

// Fetch an image id through the authenticated image endpoint and expose a blob URL
// (images are never public URLs; the token lives in localStorage, so the browser
// cannot load /api/images/:id directly).
function useCoverImageUrl(imageId: string | null): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!imageId) {
      setUrl(null);
      return;
    }
    let live = true;
    let objectUrl: string | null = null;
    const token = getStoredToken();
    fetch(`/api/images/${imageId}`, { headers: token ? { authorization: `Bearer ${token}` } : {} })
      .then((res) => (res.ok ? res.blob() : Promise.reject(new Error(`HTTP ${res.status}`))))
      .then((blob) => {
        if (!live) return;
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      })
      .catch(() => {
        if (live) setUrl(null);
      });
    return () => {
      live = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [imageId]);
  return url;
}

export function PageHeader({
  workspaceId,
  pageId,
  myRole,
  onDuplicate,
  onTrash,
  menuSlot,
  extraItems = [],
  iconLabel,
  onToggleIcon,
  onOpenComments,
}: {
  workspaceId: string;
  pageId: string;
  myRole?: WorkspaceRole;
  onDuplicate?: () => void;
  onTrash?: () => void;
  /** Where the page menu button goes (the top bar). Omitted: it renders under the header. */
  menuSlot?: HTMLElement | null;
  /** Page actions that live in the menu but are owned by the app (history, export). */
  extraItems?: ContextMenuItem[];
  iconLabel?: string;
  onToggleIcon?: () => void;
  onOpenComments?: () => void;
}) {
  // The header owns its page row: it loads it once and re-reads it after every
  // successful patch, so cover/settings always reflect the server's state.
  const [page, setPage] = useState<Page | null>(null);
  useEffect(
    () =>
      readWhilePossible(
        () => api.getPage(pageId, JUST_NOW_MS),
        setPage,
        () => setPage(null),
      ),
    [pageId],
  );

  const cover = page?.cover ?? null;
  const parsedCover = cover === null ? null : parseCover(cover);
  const coverKind: { kind: 'none' } | { kind: 'gradient'; id: string } | { kind: 'image'; imageId: string } =
    cover === null ? { kind: 'none' } : (parsedCover ?? { kind: 'none' });
  const coverImageId = coverKind.kind === 'image' ? coverKind.imageId : null;
  const coverUrl = useCoverImageUrl(coverImageId);

  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerTab, setPickerTab] = useState<'gradients' | 'upload'>('gradients');
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [repositioning, setRepositioning] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const coverRef = useRef<HTMLDivElement>(null);
  const pickerRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const editorContainerRef = useRef<HTMLElement | null>(null);

  const isManager = !myRole || myRole === 'owner' || myRole === 'admin' || myRole === 'editor';
  const isOwnerOrAdmin = myRole === 'owner' || myRole === 'admin';
  const locked = page?.locked === true;
  // A locked page is read-only for everyone except owner/admin (server-enforced;
  // the UI reflects it and hides write controls).
  const canWrite = isManager && (!locked || isOwnerOrAdmin);

  const fullWidth = page?.fullWidth === true;
  const smallText = page?.smallText === true;
  const font: PageFont = page?.font ?? 'default';
  const coverPosition = page?.coverPosition ?? 50;

  // Apply display settings to the editor container as data attributes.
  useEffect(() => {
    const host = editorContainerRef.current;
    if (!host) return;
    if (fullWidth) host.setAttribute('data-width', 'full');
    else host.removeAttribute('data-width');
    if (smallText) host.setAttribute('data-small-text', '');
    else host.removeAttribute('data-small-text');
    host.setAttribute('data-font', font);
  }, [fullWidth, smallText, font]);

  // Resolve "Last edited by" from the member list.
  const [editedByName, setEditedByName] = useState<string | null>(null);
  useEffect(() => {
    const userId = page?.updatedBy;
    if (!userId) {
      setEditedByName(null);
      return;
    }
    return whenSeen(() =>
      readWhilePossible(
        () => api.membersLately(workspaceId),
        (members) => setEditedByName(members.find((m) => m.userId === userId)?.user.name ?? null),
        () => setEditedByName(null),
      ),
    );
  }, [page?.updatedBy, workspaceId]);

  async function patch(patch: UpdatePagePatch): Promise<boolean> {
    setError(null);
    setBusy(true);
    try {
      const updated = await api.updatePage(pageId, patch);
      setPage(updated);
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save that change.');
      return false;
    } finally {
      setBusy(false);
    }
  }

  // Close the cover picker on outside click / Escape.
  useEffect(() => {
    if (!pickerOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(e.target as Node)) setPickerOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPickerOpen(false);
    };
    document.addEventListener('mousedown', onMouseDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onMouseDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [pickerOpen]);

  // Vertical drag repositioning: the pointer's Y inside the band maps to 0..100.
  useEffect(() => {
    if (!repositioning) return;
    coverRef.current?.focus();
    const onMove = (e: MouseEvent) => {
      const el = coverRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const ratio = Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height));
      el.style.setProperty('--cover-pos', `${Math.round(ratio * 100)}%`);
    };
    const onUp = (e: MouseEvent) => {
      const el = coverRef.current;
      setRepositioning(false);
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const ratio = Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height));
      void patch({ coverPosition: Math.round(ratio * 100) });
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
    return () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
    };
  }, [repositioning]); // eslint-disable-line react-hooks/exhaustive-deps

  async function handleUploadFile(file: File) {
    setUploading(true);
    setError(null);
    try {
      let toUpload = file;
      if (isHeicFile(file)) toUpload = await convertHeicIfNeeded(file);
      toUpload = await downscaleImage(toUpload);
      const uploaded = await api.uploadImage(pageId, toUpload);
      const ok = await patch({ cover: `image:${uploaded.id}` });
      if (ok) setPickerOpen(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not upload that image.');
    } finally {
      setUploading(false);
    }
  }

  if (!page) return null;

  const menuItems: ContextMenuItem[] = [
    {
      id: 'full-width',
      label: 'Full width',
      active: fullWidth,
      disabled: !canWrite,
      onSelect: () => void patch({ fullWidth: !fullWidth }),
    },
    {
      id: 'small-text',
      label: 'Small text',
      active: smallText,
      disabled: !canWrite,
      onSelect: () => void patch({ smallText: !smallText }),
    },
    ...FONTS.map((f) => ({
      id: `font-${f.id}`,
      label: f.label,
      active: font === f.id,
      disabled: !canWrite,
      separatorBefore: f.id === 'default',
      onSelect: () => void patch({ font: f.id }),
    })),
    ...(isOwnerOrAdmin
      ? [
          {
            id: locked ? 'unlock' : 'lock',
            label: locked ? 'Unlock page' : 'Lock page',
            separatorBefore: true,
            disabled: busy,
            onSelect: () => void patch({ locked: !locked }),
          },
        ]
      : []),
    ...(onDuplicate
      ? [
          {
            id: 'duplicate',
            label: 'Duplicate',
            separatorBefore: true,
            disabled: !canWrite,
            onSelect: () => onDuplicate?.(),
          },
        ]
      : []),
    {
      id: 'copy-link',
      label: 'Copy link',
      separatorBefore: true,
      onSelect: () => {
        const url = `${window.location.origin}${buildPagePath(pageId)}`;
        void navigator.clipboard?.writeText(url).catch(() => {});
      },
    },
    ...(onTrash
      ? [
          {
            id: 'trash',
            label: 'Move to trash',
            danger: true,
            disabled: !canWrite,
            onSelect: () => onTrash?.(),
          },
        ]
      : []),
    ...extraItems,
    {
      id: 'last-edited',
      label:
        page.updatedAt && editedByName
          ? `Last edited by ${editedByName}, ${formatRelativeTime(page.updatedAt)}`
          : page.updatedAt
            ? `Last edited ${formatRelativeTime(page.updatedAt)}`
            : 'No edits yet',
      disabled: true,
      separatorBefore: true,
      onSelect: () => {},
    },
  ];

  const coverStyle =
    coverKind.kind === 'image' && coverUrl
      ? {
          backgroundImage: `url(${coverUrl})`,
          backgroundPosition: `50% ${coverPosition}%`,
        }
      : coverKind.kind === 'gradient'
        ? { ['--cover-gradient' as string]: `var(--cover-${coverKind.id})` }
        : undefined;

  const menuTrigger = (
    <button
      type="button"
      className="page-options-trigger"
      aria-label="Page options"
      aria-haspopup="menu"
      onClick={(e) => {
        const rect = e.currentTarget.getBoundingClientRect();
        setMenu({ x: rect.right, y: rect.bottom + 4 });
      }}
    >
      ⋯
    </button>
  );
  const lockedNote = locked && !isOwnerOrAdmin;

  return (
    <div
      ref={(el) => {
        editorContainerRef.current = el?.closest('.page-workspace-main') ?? null;
      }}
      className="page-header-root"
    >
      {coverKind.kind !== 'none' ? (
        <div
          ref={coverRef}
          className={`page-cover${repositioning ? ' repositioning' : ''}`}
          style={coverStyle}
          role="presentation"
          tabIndex={repositioning ? 0 : -1}
          aria-label={repositioning ? 'Cover position. Use arrow keys, then press Enter to save.' : undefined}
          onKeyDown={(e) => {
            if (!repositioning) return;
            if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
              e.preventDefault();
              const el = coverRef.current;
              if (!el) return;
              const step = e.key === 'ArrowUp' ? -5 : 5;
              const current = el.dataset.pos ? Number(el.dataset.pos) : coverPosition;
              const next = Math.min(100, Math.max(0, current + step));
              el.dataset.pos = String(next);
              el.style.setProperty('--cover-pos', `${next}%`);
            } else if (e.key === 'Enter') {
              e.preventDefault();
              const next = coverRef.current?.dataset.pos
                ? Number(coverRef.current.dataset.pos)
                : coverPosition;
              setRepositioning(false);
              void patch({ coverPosition: next });
            } else if (e.key === 'Escape') {
              e.preventDefault();
              setRepositioning(false);
            }
          }}
        >
          {canWrite && (
            <div className="page-cover-actions">
              <button
                type="button"
                className="page-cover-btn"
                onClick={() => {
                  setPickerTab('gradients');
                  setPickerOpen(true);
                }}
              >
                Change cover
              </button>
              {coverKind.kind === 'image' && (
                <button
                  type="button"
                  className="page-cover-btn"
                  onClick={() => setRepositioning(true)}
                >
                  Reposition
                </button>
              )}
              <button
                type="button"
                className="page-cover-btn"
                onClick={() => void patch({ cover: null }).then((ok) => ok && setPickerOpen(false))}
              >
                Remove
              </button>
            </div>
          )}
        </div>
      ) : null}

      <div className="page-hover-row">
        {canWrite && onToggleIcon && (
          <button type="button" className="page-hover-btn" onClick={onToggleIcon}>
            {iconLabel}
          </button>
        )}
        {canWrite && coverKind.kind === 'none' && (
          <button
            type="button"
            className="page-hover-btn"
            onClick={() => {
              setPickerTab('gradients');
              setPickerOpen(true);
            }}
          >
            Add cover
          </button>
        )}
        {onOpenComments && (
          <button type="button" className="page-hover-btn" onClick={onOpenComments}>
            Add comment
          </button>
        )}
      </div>

      {(lockedNote || menuSlot === undefined) && (
        <div className="page-header-controls">
          {lockedNote && <span className="page-locked-note">This page is locked</span>}
          {menuSlot === undefined && menuTrigger}
        </div>
      )}
      {menuSlot && createPortal(menuTrigger, menuSlot)}

      {pickerOpen && (
        <div ref={pickerRef} className="cover-picker" role="dialog" aria-label="Cover picker">
          <div className="cover-picker-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={pickerTab === 'gradients'}
              className={pickerTab === 'gradients' ? 'active' : ''}
              onClick={() => setPickerTab('gradients')}
            >
              Gradients
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={pickerTab === 'upload'}
              className={pickerTab === 'upload' ? 'active' : ''}
              onClick={() => setPickerTab('upload')}
            >
              Upload
            </button>
          </div>
          {pickerTab === 'gradients' ? (
            <div className="cover-picker-grid" aria-label="Gradient covers">
              {PAGE_COVER_GRADIENTS.map((g) => (
                <button
                  key={g}
                  type="button"
                  aria-pressed={cover === g}
                  aria-label={`Gradient ${g.replace('gradient-', '')}`}
                  className={`cover-swatch${cover === g ? ' active' : ''}`}
                  style={{ ['--cover-gradient' as string]: `var(--cover-${g})` }}
                  onClick={() => {
                    void patch({ cover: g }).then((ok) => ok && setPickerOpen(false));
                  }}
                />
              ))}
            </div>
          ) : (
            <div className="cover-picker-upload">
              <button
                type="button"
                disabled={uploading}
                onClick={() => fileInputRef.current?.click()}
              >
                {uploading ? 'Uploading…' : 'Choose an image…'}
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/jpeg,image/png,image/gif,image/webp,image/heic,image/heif,.heic,.heif"
                style={{ display: 'none' }}
                aria-label="Cover image"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void handleUploadFile(file);
                  e.target.value = '';
                }}
              />
              <p className="muted small">JPG, PNG, GIF, WebP or HEIC, up to 5 MB.</p>
            </div>
          )}
        </div>
      )}

      {error && (
        <div className="page-header-error" role="alert">
          {error}
        </div>
      )}

      {menu && <ContextMenu x={menu.x} y={menu.y} items={menuItems} onClose={() => setMenu(null)} />}
    </div>
  );
}
