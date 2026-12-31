import { useEffect, useLayoutEffect, useRef, useState } from 'react';

export interface ContextMenuItem {
  id: string;
  label: string;
  active?: boolean;
  danger?: boolean;
  disabled?: boolean;
  strong?: boolean;
  separatorBefore?: boolean;
  onSelect: () => void;
}

const OPEN_EVENT = 'jotbury:contextmenu-open';

/**
 * Reusable floating context menu positioned at the pointer and clamped to the viewport.
 * Ensures only one menu is open at a time and supports full keyboard navigation.
 */
export function ContextMenu({
  x,
  y,
  items,
  onClose,
}: {
  x: number;
  y: number;
  items: ContextMenuItem[];
  onClose: () => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);
  const instanceId = useRef(Symbol('context-menu'));
  const [pos, setPos] = useState({ left: x, top: y });

  // What Escape gives the keyboard back to. Only once: while the menu is open the keyboard is in the menu itself.
  useEffect(() => {
    prevFocusRef.current = document.activeElement as HTMLElement | null;
  }, []);

  // Close any other open ContextMenu.
  useEffect(() => {
    window.dispatchEvent(new CustomEvent(OPEN_EVENT, { detail: instanceId.current }));

    const onOtherOpen = (e: Event) => {
      const detail = (e as CustomEvent<symbol>).detail;
      if (detail !== instanceId.current) onClose();
    };
    window.addEventListener(OPEN_EVENT, onOtherOpen);
    return () => window.removeEventListener(OPEN_EVENT, onOtherOpen);
  }, [onClose]);

  // Clamp/flip inside viewport before paint.
  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const pad = 8;
    let left = x;
    let top = y;
    if (left + rect.width > window.innerWidth - pad) {
      left = Math.max(pad, x - rect.width);
    }
    if (top + rect.height > window.innerHeight - pad) {
      top = Math.max(pad, y - rect.height);
    }
    setPos({ left, top });
  }, [x, y, items.length]);

  // Focus first enabled item on open.
  useEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const first = el.querySelector<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)');
    first?.focus();
  }, []);

  // Global dismiss listeners: outside mousedown, Escape, window blur, scroll, resize.
  useEffect(() => {
    const onMouseDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        prevFocusRef.current?.focus();
      }
    };
    const onDismiss = () => onClose();

    document.addEventListener('mousedown', onMouseDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('blur', onDismiss);
    window.addEventListener('scroll', onDismiss, true);
    window.addEventListener('resize', onDismiss);
    return () => {
      document.removeEventListener('mousedown', onMouseDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('blur', onDismiss);
      window.removeEventListener('scroll', onDismiss, true);
      window.removeEventListener('resize', onDismiss);
    };
  }, [onClose]);

  function handleMenuKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    const el = menuRef.current;
    if (!el) return;
    const buttons = Array.from(
      el.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)'),
    );
    if (buttons.length === 0) return;
    const idx = buttons.indexOf(document.activeElement as HTMLButtonElement);

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      buttons[(idx + 1) % buttons.length].focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      buttons[(idx - 1 + buttons.length) % buttons.length].focus();
    } else if (e.key === 'Home') {
      e.preventDefault();
      buttons[0].focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      buttons[buttons.length - 1].focus();
    }
  }

  return (
    <div
      ref={menuRef}
      className="context-menu"
      role="menu"
      style={{ left: pos.left, top: pos.top }}
      onKeyDown={handleMenuKeyDown}
      onContextMenu={(e) => e.preventDefault()}
    >
      {items.map((item) => (
        <div key={item.id}>
          {item.separatorBefore && <div className="context-menu-sep" role="separator" />}
          <button
            type="button"
            role="menuitem"
            disabled={item.disabled}
            className={`context-menu-item${item.active ? ' active' : ''}${item.danger ? ' danger' : ''}${item.strong ? ' strong' : ''}`}
            onClick={() => {
              onClose();
              item.onSelect();
            }}
          >
            <span>{item.label}</span>
            {item.active && <span className="context-menu-check" aria-hidden>✓</span>}
          </button>
        </div>
      ))}
    </div>
  );
}
