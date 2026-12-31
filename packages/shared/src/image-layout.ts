// Image node layout attributes: the ONLY presentation data a stored image node may carry besides
// { imageId, alt }. Both the API (where a document is stored) and the web client (where it is loaded
// and saved) normalise through this one function, so an alternate client or a direct API call can
// never persist anything but a whitelisted layout and a bounded percentage width (no CSS, no URLs).

// Where the image sits and how text runs around it:
//   left / center / right  -> the image takes its own line(s), aligned; text stays above and below
//   wrap-left / wrap-right -> the image floats and the following text wraps around it
export const IMAGE_LAYOUTS = ['left', 'center', 'right', 'wrap-left', 'wrap-right'] as const;
export type ImageLayout = (typeof IMAGE_LAYOUTS)[number];

// Width as a percentage of the page's content column.
export const IMAGE_WIDTH_MIN = 10;
export const IMAGE_WIDTH_MAX = 100;
export const IMAGE_WIDTH_DEFAULT = 100;
export const IMAGE_LAYOUT_DEFAULT: ImageLayout = 'center';

export interface ImageLayoutAttrs {
  width: number;
  layout: ImageLayout;
}

/** Whitelist raw (untrusted) attrs: integer width clamped to 10-100, layout from the fixed list, else defaults. */
export function normalizeImageLayout(raw: unknown): ImageLayoutAttrs {
  const attrs = (raw !== null && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  let width = IMAGE_WIDTH_DEFAULT;
  if (typeof attrs.width === 'number' && Number.isFinite(attrs.width)) {
    width = Math.min(IMAGE_WIDTH_MAX, Math.max(IMAGE_WIDTH_MIN, Math.round(attrs.width)));
  }
  const layout = IMAGE_LAYOUTS.find((l) => l === attrs.layout) ?? IMAGE_LAYOUT_DEFAULT;
  return { width, layout };
}
