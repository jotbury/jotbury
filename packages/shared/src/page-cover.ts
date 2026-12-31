// Page covers: the fixed contract shared by the API (validation) and the web
// front-end (rendering). A page's `cover` column is exactly one of:
//   - null                    (no cover)
//   - a built-in gradient id  (from PAGE_COVER_GRADIENTS below)
//   - `image:<imageId>`       (an existing image the page's workspace owns)
// Anything else is invalid and must be rejected by the API.

export const PAGE_COVER_GRADIENTS = [
  'gradient-1',
  'gradient-2',
  'gradient-3',
  'gradient-4',
  'gradient-5',
  'gradient-6',
  'gradient-7',
  'gradient-8',
  'gradient-9',
  'gradient-10',
  'gradient-11',
  'gradient-12',
] as const;

export type PageCoverGradientId = (typeof PAGE_COVER_GRADIENTS)[number];

export const PAGE_COVER_IMAGE_PREFIX = 'image:';

// Image ids are Postgres/Prisma uuids.
const IMAGE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const GRADIENT_SET = new Set<string>(PAGE_COVER_GRADIENTS);

export type PageCoverKind =
  | { kind: 'none' }
  | { kind: 'gradient'; id: PageCoverGradientId }
  | { kind: 'image'; imageId: string };

/** true when the value is null, a known gradient id, or `image:<uuid>`. */
export function isValidCover(cover: string | null): boolean {
  if (cover === null) return true;
  if (typeof cover !== 'string') return false;
  if (GRADIENT_SET.has(cover)) return true;
  if (cover.startsWith(PAGE_COVER_IMAGE_PREFIX)) {
    return IMAGE_ID_RE.test(cover.slice(PAGE_COVER_IMAGE_PREFIX.length));
  }
  return false;
}

/** Parse a cover value. Returns null for invalid input (callers must reject it). */
export function parseCover(cover: string | null): PageCoverKind | null {
  if (cover === null) return { kind: 'none' };
  if (typeof cover !== 'string') return null;
  if (GRADIENT_SET.has(cover)) return { kind: 'gradient', id: cover as PageCoverGradientId };
  if (cover.startsWith(PAGE_COVER_IMAGE_PREFIX)) {
    const imageId = cover.slice(PAGE_COVER_IMAGE_PREFIX.length);
    if (IMAGE_ID_RE.test(imageId)) return { kind: 'image', imageId };
    return null;
  }
  return null;
}

export function coverForImage(imageId: string): string {
  return `${PAGE_COVER_IMAGE_PREFIX}${imageId}`;
}

/** Vertical focus for a cover image, 0 (top) .. 100 (bottom). Clamps out-of-range input. */
export function clampCoverPosition(position: unknown, fallback = 50): number {
  if (typeof position !== 'number' || !Number.isFinite(position)) return fallback;
  const n = Math.trunc(position);
  if (n < 0) return 0;
  if (n > 100) return 100;
  return n;
}
