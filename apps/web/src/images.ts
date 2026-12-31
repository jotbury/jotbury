import { useEffect, useRef } from 'react';
import type { JSONContent } from '@tiptap/core';
import type { Editor } from '@tiptap/react';
import { normalizeImageLayout } from '@jotbury/shared';
import { getStoredToken } from './api.ts';

// Jotbury — image node plumbing (v1).
//
// A document stores images as { type: 'image', attrs: { imageId, alt } } — an
// id only, never a src/URL. Rendering resolves the id to bytes through the
// Bearer-authenticated API (auth pages) or the share-token endpoint (public
// pages) and sets an object URL on the <img>. Sanitising on load AND before
// save drops any image node that is not id-only (a `src` attribute, a data:
// URI, or a non-UUID imageId) — so a crafted document cannot embed an
// arbitrary URL (tracking pixel, XSS) into a page.

export const IMAGE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The fetch URL for an image id, or null when the id is not a UUID. */
export function imageFetchUrl(imageId: string, publicToken: string | null): string | null {
  if (!IMAGE_ID_RE.test(imageId)) return null;
  return publicToken
    ? `/api/p/${publicToken}/images/${imageId}`
    : `/api/images/${imageId}`;
}

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  const n = Math.trunc(val);
  return n < min ? min : n > max ? max : n;
}

function sanitizeColwidth(val: unknown): number[] | null {
  if (!Array.isArray(val) || val.length === 0 || val.length > 20) return null;
  const out: number[] = [];
  for (const item of val) {
    if (typeof item !== 'number' || !Number.isFinite(item)) return null;
    const n = Math.trunc(item);
    if (n < 20 || n > 2000) return null;
    out.push(n);
  }
  return out;
}

/**
 * Sanitise one document node. Image nodes survive only with a UUID imageId and
 * NO src attribute; their attrs are normalised to { imageId, alt?, width, layout }.
 * pageLink nodes survive only with a UUID pageId. Heading levels are clamped 1..4,
 * and table cell attrs are clamped to safe integer bounds.
 * Content is recursed and invalid children are dropped. null = the node is removed.
 */
export function sanitizeDocNode(node: JSONContent): JSONContent | null {
  if (node.type === 'image') {
    const attrs = (node.attrs ?? {}) as Record<string, unknown>;
    const imageId = attrs.imageId;
    if (typeof imageId !== 'string' || !IMAGE_ID_RE.test(imageId)) return null;
    if (attrs.src !== undefined) return null; // never store a src, in any form
    const { width, layout } = normalizeImageLayout(attrs);
    const clean: JSONContent = {
      type: 'image',
      attrs: {
        imageId,
        ...(typeof attrs.alt === 'string' ? { alt: attrs.alt } : {}),
        width,
        layout,
      },
    };
    return clean;
  }

  if (node.type === 'pageLink') {
    const attrs = (node.attrs ?? {}) as Record<string, unknown>;
    const pageId = attrs.pageId;
    if (typeof pageId !== 'string' || !IMAGE_ID_RE.test(pageId)) return null;
    return { type: 'pageLink', attrs: { pageId } };
  }

  let next = node;
  if (node.type === 'heading') {
    // Only the level is checked here. Whether it folds, is folded and its colour are the server's to check and stay as
    // they are: dropping them unfolded and uncoloured a heading every time a page was opened or saved over REST.
    const attrs = (node.attrs ?? {}) as Record<string, unknown>;
    next = { ...node, attrs: { ...attrs, level: clampInt(attrs.level, 1, 4, 1) } };
  } else if (node.type === 'table' || node.type === 'tableRow') {
    if (node.attrs !== undefined) {
      const { attrs: _ignored, ...rest } = node;
      next = rest;
    }
  } else if (node.type === 'tableCell' || node.type === 'tableHeader') {
    const attrs = (node.attrs ?? {}) as Record<string, unknown>;
    next = {
      ...node,
      attrs: {
        colspan: clampInt(attrs.colspan, 1, 20, 1),
        rowspan: clampInt(attrs.rowspan, 1, 20, 1),
        colwidth: sanitizeColwidth(attrs.colwidth),
      },
    };
  }

  if (Array.isArray(next.content)) {
    const kept: JSONContent[] = [];
    for (const child of next.content) {
      const clean = sanitizeDocNode(child);
      if (clean) kept.push(clean);
    }
    return { ...next, content: kept };
  }
  return next;
}

/** Sanitise a whole document (doc root). null = nothing valid survived. */
export function sanitizeDoc(doc: JSONContent): JSONContent | null {
  return sanitizeDocNode(doc);
}

export class HeicConvertError extends Error {}

const HEIC_MIMES = new Set([
  'image/heic',
  'image/heif',
  'image/heic-sequence',
  'image/heif-sequence',
]);

const HEIC_MAX_BYTES = 50 * 1024 * 1024;

export function isHeicFile(file: File): boolean {
  const mime = file.type.toLowerCase();
  if (HEIC_MIMES.has(mime)) return true;
  if ((!mime || mime === 'application/octet-stream') && /\.(heic|heif)$/i.test(file.name)) {
    return true;
  }
  return false;
}

function toJpegFilename(name: string): string {
  const base = name.replace(/\.[^.]+$/, '');
  return `${base || 'image'}.jpg`;
}

/**
 * Convert a HEIC/HEIF file to JPEG in the browser before upload.
 * Non-HEIC files are returned untouched. Throws HeicConvertError on failure.
 */
// A small HEIC can declare enormous dimensions (a decompression bomb); the byte limit alone does not stop
// that. Both decoders rasterise to full size, so check the declared size first. Real phone photos are
// about 12-48 megapixels.
const HEIC_MAX_PIXELS = 100_000_000;
const HEIC_MAX_SIDE = 20_000;
const HEIC_CONVERT_TIMEOUT_MS = 60_000;

/**
 * Largest width/height declared by the file's `ispe` (image spatial extents) boxes, read from the header
 * region. Returns null when none can be found. Exported for tests.
 */
export function heicDeclaredSize(bytes: Uint8Array): { width: number; height: number } | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let best: { width: number; height: number } | null = null;
  // box layout: size(4) 'ispe'(4) version+flags(4) width(4) height(4); the tag sits at offset i
  for (let i = 4; i + 16 <= bytes.length; i++) {
    if (bytes[i] === 0x69 && bytes[i + 1] === 0x73 && bytes[i + 2] === 0x70 && bytes[i + 3] === 0x65) {
      const width = view.getUint32(i + 8);
      const height = view.getUint32(i + 12);
      if (!best || width * height > best.width * best.height) best = { width, height };
    }
  }
  return best;
}

async function assertHeicSizeIsSane(file: File): Promise<void> {
  const head = new Uint8Array(await file.slice(0, 1024 * 1024).arrayBuffer());
  const size = heicDeclaredSize(head);
  // Fail closed: a HEIC whose dimensions cannot be read is not decoded.
  if (!size || size.width < 1 || size.height < 1) {
    throw new HeicConvertError('Could not read the HEIC dimensions.');
  }
  if (size.width > HEIC_MAX_SIDE || size.height > HEIC_MAX_SIDE || size.width * size.height > HEIC_MAX_PIXELS) {
    throw new HeicConvertError('HEIC photo is too large to convert.');
  }
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new HeicConvertError('HEIC conversion timed out.')), ms);
    work.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

export async function convertHeicIfNeeded(file: File): Promise<File> {
  if (!isHeicFile(file)) return file;
  if (file.size > HEIC_MAX_BYTES) {
    throw new HeicConvertError('HEIC photo exceeds 50 MB.');
  }
  await assertHeicSizeIsSane(file);
  return withTimeout(decodeHeicToJpeg(file), HEIC_CONVERT_TIMEOUT_MS);
}

async function decodeHeicToJpeg(file: File): Promise<File> {

  try {
    const img = await createImageBitmap(file, { imageOrientation: 'from-image' });
    try {
      const canvas = document.createElement('canvas');
      canvas.width = img.width;
      canvas.height = img.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas 2D context unavailable');
      ctx.drawImage(img, 0, 0);
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, 'image/jpeg', 0.92),
      );
      if (!blob) throw new Error('Canvas JPEG encoding failed');
      return new File([blob], toJpegFilename(file.name), { type: 'image/jpeg' });
    } finally {
      img.close();
    }
  } catch {
    // Browser cannot decode HEIC natively; fall back to lazy-loaded heic-to/csp.
  }

  try {
    const { heicTo } = await import('heic-to/csp');
    const result = await heicTo({ blob: file, type: 'image/jpeg', quality: 0.92 });
    const blob = Array.isArray(result) ? result[0] : result;
    if (!(blob instanceof Blob)) {
      throw new HeicConvertError('HEIC conversion produced no image.');
    }
    return new File([blob], toJpegFilename(file.name), { type: 'image/jpeg' });
  } catch (err) {
    if (err instanceof HeicConvertError) throw err;
    throw new HeicConvertError(err instanceof Error ? err.message : 'HEIC conversion failed.');
  }
}

/**
 * Downscale + recompress an image File in the browser (Canvas) BEFORE upload, so a
 * multi-MB iPhone photo does not land on disk at full resolution. Only resizes when the
 * long edge exceeds `maxEdge`; re-encodes as JPEG at `quality`. Returns the ORIGINAL
 * File when it is already small enough, when the result would not be smaller, or when
 * the image cannot be decoded — so a decode failure never blocks an upload (the server's
 * 5 MB cap + magic-byte check still apply). EXIF orientation is respected.
 */
export async function downscaleImage(
  file: File,
  maxEdge = 2048,
  quality = 0.82,
): Promise<File> {
  // Only downscale the two common STATIC photo formats, each to its OWN kind so nothing
  // is lost: JPEG->JPEG (opaque) and PNG->PNG (alpha preserved). GIF/WebP can be animated
  // (createImageBitmap keeps only the first frame) and can carry alpha, so they are
  // uploaded unchanged (the server's 5 MB cap + magic-byte check still apply). review
  // review 2026-11-18: the original version re-encoded everything as JPEG, which dropped
  // animation and turned transparent PNG areas black.
  const targetMime =
    file.type === 'image/jpeg' ? 'image/jpeg'
    : file.type === 'image/png' ? 'image/png'
    : null;
  if (!targetMime) return file;

  try {
    const img = await createImageBitmap(file, { imageOrientation: 'from-image' });
    try {
      // Pixel ceiling (review 2026-11-18): a >60MP source would blow up a mobile tab
      // during decode/encode. Real phone photos are ~12MP, so this only trips on
      // pathological input; we fall back to the original (the 5 MB cap still applies).
      if (img.width * img.height > 60_000_000) return file;
      const longest = Math.max(img.width, img.height);
      if (longest <= maxEdge) return file; // already small enough — don't re-encode
      const scale = maxEdge / longest;
      const w = Math.max(1, Math.round(img.width * scale));
      const h = Math.max(1, Math.round(img.height * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) return file;
      ctx.drawImage(img, 0, 0, w, h);
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, targetMime, targetMime === 'image/jpeg' ? quality : undefined),
      );
      if (!blob || blob.size >= file.size) return file; // never make it bigger
      const ext = targetMime === 'image/jpeg' ? 'jpg' : 'png';
      return new File([blob], file.name.replace(/\.[^.]+$/, '') + '.' + ext, { type: targetMime });
    } finally {
      img.close();
    }
  } catch {
    return file; // cannot decode — upload the original
  }
}

const BLOB_CACHE_CAP = 40;

/**
 * Resolve imageId -> <img src> for every img[data-image-id] in the editor DOM.
 * Auth pages send the Bearer token; public pages put the share token in the
 * URL (it is already in the page's public URL). Object URLs are cached per
 * imageId and revoked on unmount. Re-runs on every editor transaction, so
 * ProseMirror re-creating an <img> re-applies the (instant, cached) src.
 */
export function useImageHydration(editor: Editor | null, publicToken: string | null): void {
  const cacheRef = useRef<Map<string, string>>(new Map());
  // imageId -> MIME of the fetched bytes, exposed on the <img> as data-image-mime so the download
  // button can name the file without re-fetching (a fetch of a blob: URL is blocked by the CSP).
  const mimeRef = useRef<Map<string, string>>(new Map());
  // security review (2026-11-18): hydrate runs on every editor transaction.
  // Without these guards a failed image re-fetches on every keystroke and a
  // slow image fetches once per concurrent transaction — together they exhaust
  // the per-IP rate limit and 429 the editor's saves. inflight dedupes
  // concurrent fetches; failed marks a dead image so it is never re-fetched
  // for the page's lifetime.
  const inflightRef = useRef<Set<string>>(new Set());
  const failedRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!editor) return;

    const evictUnusedBlobUrls = (): void => {
      if (cacheRef.current.size <= BLOB_CACHE_CAP) return;
      const referenced = new Set<string>();
      editor.state.doc.descendants((node) => {
        if (node.type.name === 'image' && typeof node.attrs.imageId === 'string') {
          referenced.add(node.attrs.imageId);
        }
      });
      for (const [id, objectUrl] of cacheRef.current) {
        if (cacheRef.current.size <= BLOB_CACHE_CAP) break;
        if (referenced.has(id)) continue;
        URL.revokeObjectURL(objectUrl);
        cacheRef.current.delete(id);
        mimeRef.current.delete(id);
      }
    };

    const hydrate = (): void => {
      const root = editor.view.dom as HTMLElement;
      root.querySelectorAll<HTMLImageElement>('img[data-image-id]').forEach((el) => {
        const imageId = el.getAttribute('data-image-id');
        if (!imageId) return;
        const url = imageFetchUrl(imageId, publicToken);
        if (!url) {
          el.setAttribute('data-image-failed', 'true');
          return; // non-UUID: never fetched, never rendered
        }
        const cached = cacheRef.current.get(imageId);
        if (cached) {
          el.removeAttribute('data-image-failed');
          const cachedMime = mimeRef.current.get(imageId);
          if (cachedMime) el.setAttribute('data-image-mime', cachedMime);
          el.src = cached;
          return;
        }
        // Never re-fetch a dead image (every keystroke) or an in-flight one
        // (concurrent transactions) — see the refs above.
        if (failedRef.current.has(imageId)) {
          el.setAttribute('data-image-failed', 'true');
          return;
        }
        if (inflightRef.current.has(imageId)) return;
        inflightRef.current.add(imageId);
        // Bearer-only auth (no cookies) — the object URL keeps the image out of
        // any cross-origin context.
        const init: RequestInit = publicToken
          ? {}
          : { headers: { authorization: `Bearer ${getStoredToken() ?? ''}` } };
        fetch(url, init)
          .then((res) => (res.ok ? res.blob() : Promise.reject(new Error(`HTTP ${res.status}`))))
          .then((blob) => {
            const objectUrl = URL.createObjectURL(blob);
            cacheRef.current.set(imageId, objectUrl);
            mimeRef.current.set(imageId, blob.type);
            // The element may have been re-created since the fetch started.
            const fresh = (editor.view.dom as HTMLElement).querySelectorAll<HTMLImageElement>(
              `img[data-image-id="${imageId}"]`,
            );
            fresh.forEach((node) => {
              node.removeAttribute('data-image-failed');
              node.setAttribute('data-image-mime', blob.type);
              node.src = objectUrl;
            });
            evictUnusedBlobUrls();
          })
          .catch(() => {
            // Unresolvable image: the <img> simply has no src. No crash — and
            // mark it failed so we stop re-fetching it on every transaction.
            failedRef.current.add(imageId);
            const fresh = (editor.view.dom as HTMLElement).querySelectorAll<HTMLImageElement>(
              `img[data-image-id="${imageId}"]`,
            );
            fresh.forEach((node) => node.setAttribute('data-image-failed', 'true'));
          })
          .finally(() => {
            inflightRef.current.delete(imageId);
          });
      });
      evictUnusedBlobUrls();
    };

    hydrate();
    // 'transaction' also covers programmatic setContent (which the app calls
    // with emitUpdate=false, so 'update' alone would miss the first render).
    editor.on('transaction', hydrate);
    // The image node view is a React component: its <img> is mounted AFTER the transaction that
    // created the node, so 'transaction' alone can run before the element exists (the image then
    // stays blank until some later keystroke). Watch for newly mounted elements too. Only childList
    // is observed, so hydrate setting src/data-* attributes cannot retrigger it.
    let timer: ReturnType<typeof setTimeout> | null = null;
    const observer = new MutationObserver(() => {
      if (timer !== null) return;
      // A timer, not requestAnimationFrame: rAF never fires in a hidden/background tab.
      timer = setTimeout(() => {
        timer = null;
        hydrate();
      }, 0);
    });
    observer.observe(editor.view.dom, { childList: true, subtree: true });
    return () => {
      editor.off('transaction', hydrate);
      observer.disconnect();
      if (timer !== null) clearTimeout(timer);
    };
  }, [editor, publicToken]);

  useEffect(() => {
    const cache = cacheRef.current;
    const mime = mimeRef.current;
    const inflight = inflightRef.current;
    const failed = failedRef.current;
    return () => {
      for (const objectUrl of cache.values()) URL.revokeObjectURL(objectUrl);
      cache.clear();
      mime.clear();
      inflight.clear();
      failed.clear();
    };
  }, []);
}
