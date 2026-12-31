import { useEffect, useRef, useState } from 'react';
import type { WorkspaceWithRole } from './api.ts';
import { CheckIcon, ChevronDownIcon, LogOutIcon, UsersIcon } from './icons.tsx';

export const ACTIVE_WS_KEY = 'jotbury.activeWorkspaceId';

export function loadSavedWorkspaceId(): string | null {
  try {
    return localStorage.getItem(ACTIVE_WS_KEY);
  } catch {
    return null;
  }
}

export function saveActiveWorkspaceId(id: string): void {
  try {
    localStorage.setItem(ACTIVE_WS_KEY, id);
  } catch {
    /* ignore storage errors */
  }
}

function initialFor(name: string): string {
  const trimmed = name.trim();
  return trimmed ? trimmed[0].toUpperCase() : 'W';
}

export interface WorkspaceUtilityItem {
  key: string;
  label: string;
  icon?: React.ReactNode;
  onSelect?: () => void;
  href?: string;
}

export function WorkspaceSwitcher({
  workspaces,
  activeWorkspace,
  onSelectWorkspace,
  onOpenMembers,
  onExportWorkspace,
  utilityItems,
  themeSlot,
  onSignOut,
}: {
  workspaces: WorkspaceWithRole[];
  activeWorkspace: WorkspaceWithRole | null;
  onSelectWorkspace: (ws: WorkspaceWithRole) => void;
  onOpenMembers: () => void;
  onExportWorkspace?: () => void;
  utilityItems?: WorkspaceUtilityItem[];
  themeSlot?: React.ReactNode;
  onSignOut: () => void;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', onMouseDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onMouseDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open]);

  function handleMenuKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    const items = Array.from(
      e.currentTarget.querySelectorAll<HTMLElement>(
        'button[role="menuitem"]:not(:disabled), a[role="menuitem"]',
      ),
    );
    if (items.length === 0) return;
    const idx = items.indexOf(document.activeElement as HTMLElement);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      items[(idx + 1) % items.length].focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      items[(idx - 1 + items.length) % items.length].focus();
    }
  }

  const label = activeWorkspace?.name ?? 'Workspace';

  return (
    <div className="ws-switcher" ref={wrapRef}>
      <button
        ref={triggerRef}
        type="button"
        className="ws-switcher-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="ws-avatar" aria-hidden="true">
          {initialFor(label)}
        </span>
        <span className="ws-switcher-name">{label}</span>
        <span className="ws-switcher-chevron">
          <ChevronDownIcon size={14} />
        </span>
      </button>

      {open && (
        <div
          className="ws-switcher-menu"
          role="menu"
          aria-label="Workspace menu"
          onKeyDown={handleMenuKeyDown}
        >
          <div className="ws-menu-section-label">Workspaces</div>
          {workspaces.map((ws) => {
            const isActive = activeWorkspace?.id === ws.id;
            return (
              <button
                key={ws.id}
                type="button"
                role="menuitem"
                className={`ws-menu-item${isActive ? ' active' : ''}`}
                onClick={() => {
                  saveActiveWorkspaceId(ws.id);
                  onSelectWorkspace(ws);
                  setOpen(false);
                }}
              >
                <span className="ws-avatar ws-avatar-sm" aria-hidden="true">
                  {initialFor(ws.name)}
                </span>
                <span className="ws-menu-item-label">{ws.name}</span>
                {isActive && (
                  <span className="ws-menu-check" aria-hidden="true">
                    <CheckIcon size={14} />
                  </span>
                )}
              </button>
            );
          })}

          <div className="ws-menu-sep" role="separator" />

          {activeWorkspace && (
            <button
              type="button"
              role="menuitem"
              className="ws-menu-item"
              onClick={() => {
                setOpen(false);
                onOpenMembers();
              }}
            >
              <span className="ws-menu-icon" aria-hidden="true">
                <UsersIcon size={15} />
              </span>
              <span className="ws-menu-item-label">Members</span>
            </button>
          )}

          {activeWorkspace &&
            (activeWorkspace.role === 'owner' || activeWorkspace.role === 'admin') &&
            onExportWorkspace && (
              <button
                type="button"
                role="menuitem"
                className="ws-menu-item"
                title="Export pages you can access as a ZIP archive (private pages of other users and unjoined teamspaces are not included)"
                onClick={() => {
                  setOpen(false);
                  onExportWorkspace();
                }}
              >
                <span className="ws-menu-icon" aria-hidden="true">
                  ⭳
                </span>
                <span className="ws-menu-item-label">Export workspace (pages you can access)</span>
              </button>
            )}
          {((utilityItems && utilityItems.length > 0) || themeSlot) && (
            <div className="ws-menu-sep" role="separator" />
          )}

          {utilityItems?.map((item) =>
            item.href ? (
              <a
                key={item.key}
                role="menuitem"
                href={item.href}
                className="ws-menu-item"
                onClick={() => {
                  setOpen(false);
                  item.onSelect?.();
                }}
              >
                {item.icon && (
                  <span className="ws-menu-icon" aria-hidden="true">
                    {item.icon}
                  </span>
                )}
                <span className="ws-menu-item-label">{item.label}</span>
              </a>
            ) : (
              <button
                key={item.key}
                type="button"
                role="menuitem"
                className="ws-menu-item"
                onClick={() => {
                  setOpen(false);
                  item.onSelect?.();
                }}
              >
                {item.icon && (
                  <span className="ws-menu-icon" aria-hidden="true">
                    {item.icon}
                  </span>
                )}
                <span className="ws-menu-item-label">{item.label}</span>
              </button>
            ),
          )}

          {themeSlot && <div className="ws-menu-theme">{themeSlot}</div>}

          <button
            type="button"
            role="menuitem"
            className="ws-menu-item"
            onClick={() => {
              setOpen(false);
              onSignOut();
            }}
          >
            <span className="ws-menu-icon" aria-hidden="true">
              <LogOutIcon size={15} />
            </span>
            <span className="ws-menu-item-label">Log out</span>
          </button>
        </div>
      )}
    </div>
  );
}
