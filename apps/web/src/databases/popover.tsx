import { forwardRef, useCallback, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { placePopover, type Placement, type Rect, type Size } from '@jotbury/shared';

export type DismissReason = 'outside' | 'escape';

interface SharedProps {
  placement?: Placement;
  /** Called on a mouse press outside the panel and its anchor, or on Escape. */
  onDismiss?: (reason: DismissReason) => void;
}

type DivProps = React.HTMLAttributes<HTMLDivElement> & SharedProps & { as?: 'div' };

type FormProps = React.FormHTMLAttributes<HTMLFormElement> & SharedProps & { as: 'form' };

// Panels live in document.body, so DOM containment says a click in a menu is "outside" whatever opened it, and the
// menu is closed before the click lands. This remembers where each panel hangs from.
const anchors = new WeakMap<Node, Node>();

/** Like root.contains(target), but a popover panel counts as being inside its anchor, at any depth of nesting. */
export function containsThroughPopovers(root: Node, target: Node | null): boolean {
  let node = target;
  while (node && node !== root) node = anchors.get(node) ?? node.parentNode;
  return node !== null;
}

export type PopoverProps = DivProps | FormProps;

interface PopoverPos {
  x: number;
  y: number;
  maxHeight: number;
}

export const Popover = forwardRef<HTMLDivElement | HTMLFormElement, PopoverProps>(
  function Popover(
    { as = 'div', placement = 'bottom-start', onDismiss, onClick, onDoubleClick, children, style, ...rest },
    forwardedRef,
  ) {
    const markerRef = useRef<HTMLSpanElement>(null);
    const internalRef = useRef<HTMLDivElement | HTMLFormElement | null>(null);
    const [pos, setPos] = useState<PopoverPos | null>(null);

    const setRefs = useCallback(
      (node: HTMLDivElement | HTMLFormElement | null) => {
        internalRef.current = node;
        if (typeof forwardedRef === 'function') {
          forwardedRef(node);
        } else if (forwardedRef) {
          (forwardedRef as React.MutableRefObject<HTMLDivElement | HTMLFormElement | null>).current = node;
        }
      },
      [forwardedRef],
    );

    const dismissRef = useRef(onDismiss);
    dismissRef.current = onDismiss;

    useLayoutEffect(() => {
      const anchor = markerRef.current?.parentElement;
      const el = internalRef.current;
      if (!anchor || !el) return;
      anchors.set(el, anchor);
      const onPointer = (e: MouseEvent) => {
        if (!containsThroughPopovers(anchor, e.target as Node)) dismissRef.current?.('outside');
      };
      const onKey = (e: KeyboardEvent) => {
        if (e.key === 'Escape') dismissRef.current?.('escape');
      };
      window.addEventListener('mousedown', onPointer);
      window.addEventListener('keydown', onKey);
      return () => {
        window.removeEventListener('mousedown', onPointer);
        window.removeEventListener('keydown', onKey);
      };
    }, []);

    useLayoutEffect(() => {
      const measure = () => {
        const anchor = markerRef.current?.parentElement;
        const el = internalRef.current;
        if (!anchor || !el) return;

        const anchorRect = anchor.getBoundingClientRect();
        const rect: Rect = {
          x: anchorRect.left,
          y: anchorRect.top,
          width: anchorRect.width,
          height: anchorRect.height,
        };
        const size: Size = {
          width: el.offsetWidth,
          height: el.offsetHeight,
        };
        const viewport: Size = {
          width: window.innerWidth,
          height: window.innerHeight,
        };

        const next = placePopover(rect, size, viewport, { placement });
        setPos((prev) => {
          if (
            prev &&
            prev.x === next.x &&
            prev.y === next.y &&
            prev.maxHeight === next.maxHeight
          ) {
            return prev;
          }
          return { x: next.x, y: next.y, maxHeight: next.maxHeight };
        });
      };

      measure();
      window.addEventListener('resize', measure);
      window.addEventListener('scroll', measure, true);

      const el = internalRef.current;
      const ro =
        el && typeof ResizeObserver !== 'undefined'
          ? new ResizeObserver(measure)
          : null;
      if (el && ro) ro.observe(el);

      return () => {
        window.removeEventListener('resize', measure);
        window.removeEventListener('scroll', measure, true);
        ro?.disconnect();
      };
    }, [placement]);

    const panelStyle: React.CSSProperties = {
      ...style,
      position: 'fixed',
      left: pos ? pos.x : 0,
      top: pos ? pos.y : 0,
      maxHeight: pos?.maxHeight,
      overflowY: 'auto',
      ...(pos ? {} : { visibility: 'hidden' }),
    };

    // React events bubble from a portal to its React parents, so without this a click on a menu item would also
    // click the cell, header or tab the menu hangs from (reopening what the item just closed).
    const events = {
      onClick: (e: React.MouseEvent) => {
        e.stopPropagation();
        (onClick as React.MouseEventHandler | undefined)?.(e);
      },
      onDoubleClick: (e: React.MouseEvent) => {
        e.stopPropagation();
        (onDoubleClick as React.MouseEventHandler | undefined)?.(e);
      },
    };

    const panel =
      as === 'form' ? (
        <form
          ref={setRefs}
          style={panelStyle}
          {...(rest as React.FormHTMLAttributes<HTMLFormElement>)}
          {...events}
        >
          {children}
        </form>
      ) : (
        <div
          ref={setRefs}
          style={panelStyle}
          {...(rest as React.HTMLAttributes<HTMLDivElement>)}
          {...events}
        >
          {children}
        </div>
      );

    return (
      <>
        <span ref={markerRef} hidden aria-hidden="true" />
        {createPortal(panel, document.body)}
      </>
    );
  },
);
