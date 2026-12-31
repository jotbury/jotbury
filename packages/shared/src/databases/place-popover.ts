export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Size {
  width: number;
  height: number;
}

export type Placement =
  | 'bottom-start'
  | 'bottom-end'
  | 'top-start'
  | 'top-end'
  | 'right-start'
  | 'left-start';

export interface PlaceOptions {
  placement?: Placement;
  gap?: number;
  margin?: number;
  minHeight?: number;
}

export interface Placed {
  x: number;
  y: number;
  placement: Placement;
  maxHeight: number;
}

function allFinite(...values: number[]): boolean {
  return values.every((v) => Number.isFinite(v));
}

export function placePopover(
  anchor: Rect,
  popover: Size,
  viewport: Size,
  opts?: PlaceOptions,
): Placed {
  const placement = (opts?.placement ?? 'bottom-start') as Placement;
  const gap = opts?.gap ?? 4;
  const margin = opts?.margin ?? 8;
  const minHeight = opts?.minHeight ?? 120;

  if (
    !allFinite(anchor.x, anchor.y, anchor.width, anchor.height, popover.width, popover.height, viewport.width, viewport.height)
  ) {
    return { x: margin, y: margin, placement, maxHeight: minHeight };
  }

  let resultPlacement = placement;
  let x = 0;
  let y = 0;

  if (
    placement === 'bottom-start' ||
    placement === 'bottom-end'
  ) {
    const baseY = anchor.y + anchor.height + gap;
    const fitsBelow = baseY + popover.height <= viewport.height - margin;
    const roomBelow = viewport.height - margin - baseY;
    const roomAbove = anchor.y - gap - margin;

    if (!fitsBelow && roomAbove > roomBelow) {
      resultPlacement = placement === 'bottom-start' ? 'top-start' : 'top-end';
      y = anchor.y - gap - popover.height;
    } else {
      y = baseY;
    }

    if (placement === 'bottom-start') {
      x = anchor.x;
    } else {
      x = anchor.x + anchor.width - popover.width;
    }
  } else if (placement === 'top-start' || placement === 'top-end') {
    const baseY = anchor.y - gap - popover.height;
    const fitsAbove = baseY >= margin;
    const roomAbove = anchor.y - gap - margin;
    const roomBelow = viewport.height - margin - (anchor.y + anchor.height + gap);

    if (!fitsAbove && roomBelow > roomAbove) {
      resultPlacement = placement === 'top-start' ? 'bottom-start' : 'bottom-end';
      y = anchor.y + anchor.height + gap;
    } else {
      y = baseY;
    }

    if (placement === 'top-start') {
      x = anchor.x;
    } else {
      x = anchor.x + anchor.width - popover.width;
    }
  } else if (placement === 'right-start') {
    const baseX = anchor.x + anchor.width + gap;
    const fitsRight = baseX + popover.width <= viewport.width - margin;
    const roomRight = viewport.width - margin - baseX;
    const roomLeft = anchor.x - gap - margin;

    if (!fitsRight && roomLeft > roomRight) {
      resultPlacement = 'left-start';
      x = anchor.x - gap - popover.width;
    } else {
      x = baseX;
    }
    y = anchor.y;
  } else {
    // left-start
    const baseX = anchor.x - gap - popover.width;
    const fitsLeft = baseX >= margin;
    const roomLeft = anchor.x - gap - margin;
    const roomRight = viewport.width - margin - (anchor.x + anchor.width + gap);

    if (!fitsLeft && roomRight > roomLeft) {
      resultPlacement = 'right-start';
      x = anchor.x + anchor.width + gap;
    } else {
      x = baseX;
    }
    y = anchor.y;
  }

  // Horizontal clamp
  if (popover.width > viewport.width - 2 * margin) {
    x = margin;
  } else {
    x = Math.max(margin, Math.min(viewport.width - margin - popover.width, x));
  }

  // Vertical clamp
  if (popover.height > viewport.height - 2 * margin) {
    y = margin;
  } else {
    y = Math.max(margin, Math.min(viewport.height - margin - popover.height, y));
  }

  // maxHeight
  let rawMaxHeight: number;
  if (
    resultPlacement === 'top-start' ||
    resultPlacement === 'top-end'
  ) {
    rawMaxHeight = anchor.y - gap - margin;
  } else {
    rawMaxHeight = viewport.height - margin - y;
  }
  const maxHeight = Math.max(minHeight, rawMaxHeight);

  return { x, y, placement: resultPlacement, maxHeight };
}
