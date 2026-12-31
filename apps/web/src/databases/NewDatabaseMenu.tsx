import { useEffect, useRef, useState } from 'react';
import { api, type InstantiateTemplateResponse } from '../api.ts';
import { Popover } from './popover.tsx';
import {
  BoardViewIcon,
  DatabaseIcon,
  ListViewIcon,
  TableViewIcon,
  TemplateIcon,
} from './icons.tsx';

export async function createDatabaseWithDefaultView(
  workspaceId: string,
  opts: { name: string; board: boolean; parentId?: string | null },
): Promise<{ databaseId: string; pageId: string; viewId: string | null }> {
  let createdDbId: string | null = null;
  try {
    const db = await api.createDatabase(
      workspaceId,
      { name: opts.name, parentId: opts.parentId ?? null },
      crypto.randomUUID(),
    );
    createdDbId = db.id;
    let viewId: string | null = null;
    if (opts.board) {
      const statusProp = await api.createProperty(db.id, {
        name: 'Status',
        type: 'status',
        config: {
          options: [
            { id: crypto.randomUUID(), name: 'Not started', color: 'gray', group: 'not_started' },
            { id: crypto.randomUUID(), name: 'In progress', color: 'blue', group: 'in_progress' },
            { id: crypto.randomUUID(), name: 'Done', color: 'green', group: 'done' },
          ],
        },
      });
      viewId = (
        await api.createView(db.id, {
          name: 'Board',
          type: 'board',
          config: { v: 1, groupBy: { propertyId: statusProp.id } },
        })
      ).id;
    } else {
      const views = await api.listViews(db.id);
      viewId = (views.find((v) => v.type === 'table') ?? views[0])?.id ?? null;
    }
    return { databaseId: db.id, pageId: db.pageId, viewId };
  } catch (err) {
    if (createdDbId) {
      await api.deleteDatabase(createdDbId).catch(() => {});
    }
    throw err;
  }
}

export async function instantiateTasksTemplate(
  workspaceId: string,
  parentId?: string | null,
): Promise<InstantiateTemplateResponse> {
  return api.instantiateTemplate(
    workspaceId,
    'tasks-only',
    { includeSamples: true, parentId: parentId ?? null },
    crypto.randomUUID(),
  );
}

export type NewDatabaseAction = 'table' | 'board' | 'tasks' | 'csv' | 'link';

export function NewDatabaseMenu({
  coords,
  onSelect,
  onClose,
}: {
  coords: { top: number; bottom: number; left: number };
  onSelect: (action: NewDatabaseAction) => void;
  onClose: () => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(0);

  const items: Array<{
    action: NewDatabaseAction;
    label: string;
    hint?: string;
    icon: React.ReactNode;
  }> = [
    { action: 'table', label: 'Table', hint: 'start empty', icon: <TableViewIcon size={14} /> },
    { action: 'board', label: 'Board', icon: <BoardViewIcon size={14} /> },
    { action: 'tasks', label: 'List of tasks', icon: <ListViewIcon size={14} /> },
    { action: 'csv', label: 'Import from CSV', icon: <TemplateIcon size={14} /> },
    { action: 'link', label: 'Link to an existing database', icon: <DatabaseIcon size={14} /> },
  ];

  useEffect(() => {
    // The Popover is visibility:hidden until its first placement, and a hidden element cannot take focus,
    // so focus the first item on the next frame.
    const raf = requestAnimationFrame(() => {
      rootRef.current?.querySelector<HTMLButtonElement>('button[role="menuitem"]')?.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, []);

  useEffect(() => {
    const onPointer = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    // In the capture phase: the mouse press that opened this menu is still on its way up to the window.
    window.addEventListener('mousedown', onPointer, true);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onPointer, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  function handleKeyDown(e: React.KeyboardEvent) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const next = (active + 1) % items.length;
      setActive(next);
      const btns = rootRef.current?.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]');
      btns?.[next]?.focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const next = (active - 1 + items.length) % items.length;
      setActive(next);
      const btns = rootRef.current?.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]');
      btns?.[next]?.focus();
    }
  }

  return (
    <span
      aria-hidden="true"
      style={{ position: 'fixed', top: coords.bottom + 4, left: coords.left, width: 0, height: 0 }}
    >
      <Popover
        ref={rootRef}
        placement="bottom-start"
        className="db-popover db-new-db-menu"
        role="menu"
        aria-label="New database"
        onKeyDown={handleKeyDown}
      >
      {items.map((item, idx) => (
        <button
          key={item.action}
          type="button"
          role="menuitem"
          className={`db-menu-item db-new-db-item ${idx === active ? 'is-active' : ''}`}
          onMouseEnter={() => setActive(idx)}
          onClick={() => onSelect(item.action)}
        >
          <span className="db-new-db-item-left">
            {item.icon}
            <span>{item.label}</span>
          </span>
          {item.hint && <span className="db-menu-shortcut">{item.hint}</span>}
        </button>
      ))}
      </Popover>
    </span>
  );
}
