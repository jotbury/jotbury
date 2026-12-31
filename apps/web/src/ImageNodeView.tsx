import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
} from 'react';
import { NodeViewWrapper, type NodeViewProps } from '@tiptap/react';
import {
  IMAGE_WIDTH_MAX,
  IMAGE_WIDTH_MIN,
  normalizeImageLayout,
  type ImageLayout,
} from '@jotbury/shared';

type LoadStatus = 'pending' | 'loaded' | 'failed';

const LAYOUT_OPTIONS: { value: ImageLayout; label: string }[] = [
  { value: 'left', label: 'Align left' },
  { value: 'center', label: 'Center' },
  { value: 'right', label: 'Align right' },
  { value: 'wrap-left', label: 'Wrap text left' },
  { value: 'wrap-right', label: 'Wrap text right' },
];

const SIZE_PRESETS = [25, 50, 75, 100] as const;

function LayoutIcon({ layout }: { layout: ImageLayout }) {
  switch (layout) {
    case 'left':
      return (
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
          <rect x="1.5" y="2" width="11" height="1.5" rx="0.75" fill="currentColor" />
          <rect x="1.5" y="5" width="7" height="4" rx="0.75" fill="currentColor" />
          <rect x="1.5" y="10.5" width="11" height="1.5" rx="0.75" fill="currentColor" />
        </svg>
      );
    case 'center':
      return (
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
          <rect x="1.5" y="2" width="11" height="1.5" rx="0.75" fill="currentColor" />
          <rect x="3.5" y="5" width="7" height="4" rx="0.75" fill="currentColor" />
          <rect x="1.5" y="10.5" width="11" height="1.5" rx="0.75" fill="currentColor" />
        </svg>
      );
    case 'right':
      return (
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
          <rect x="1.5" y="2" width="11" height="1.5" rx="0.75" fill="currentColor" />
          <rect x="5.5" y="5" width="7" height="4" rx="0.75" fill="currentColor" />
          <rect x="1.5" y="10.5" width="11" height="1.5" rx="0.75" fill="currentColor" />
        </svg>
      );
    case 'wrap-left':
      return (
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
          <rect x="1.5" y="2.5" width="5.5" height="5.5" rx="0.75" fill="currentColor" />
          <rect x="8.5" y="2.5" width="4" height="1.5" rx="0.75" fill="currentColor" />
          <rect x="8.5" y="5.5" width="4" height="1.5" rx="0.75" fill="currentColor" />
          <rect x="1.5" y="10" width="11" height="1.5" rx="0.75" fill="currentColor" />
        </svg>
      );
    case 'wrap-right':
      return (
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
          <rect x="7" y="2.5" width="5.5" height="5.5" rx="0.75" fill="currentColor" />
          <rect x="1.5" y="2.5" width="4" height="1.5" rx="0.75" fill="currentColor" />
          <rect x="1.5" y="5.5" width="4" height="1.5" rx="0.75" fill="currentColor" />
          <rect x="1.5" y="10" width="11" height="1.5" rx="0.75" fill="currentColor" />
        </svg>
      );
  }
}

function downloadFilename(alt: unknown, mime: string): string {
  const cleaned =
    typeof alt === 'string'
      ? alt
          .replace(/[^a-zA-Z0-9 _-]/g, '')
          .trim()
          .slice(0, 60)
          .trim()
      : '';
  const base = cleaned || 'image';
  const ext =
    mime === 'image/jpeg'
      ? 'jpg'
      : mime === 'image/png'
        ? 'png'
        : mime === 'image/gif'
          ? 'gif'
          : mime === 'image/webp'
            ? 'webp'
            : 'jpg';
  return `${base}.${ext}`;
}

export function ImageNodeView({ node, updateAttributes, selected, editor }: NodeViewProps) {
  const imageId = typeof node.attrs.imageId === 'string' ? node.attrs.imageId : '';
  const alt = typeof node.attrs.alt === 'string' ? node.attrs.alt : '';
  const { width, layout } = normalizeImageLayout(node.attrs);
  const editable = editor.isEditable;

  const wrapperRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);

  const [status, setStatus] = useState<LoadStatus>('pending');
  const [dragWidth, setDragWidth] = useState<number | null>(null);

  const dragStateRef = useRef<{
    pointerId: number;
    startX: number;
    startWidthPx: number;
    containerWidth: number;
    isLeftHandle: boolean;
    latestWidth: number;
  } | null>(null);

  // Sync load/failed state from the hydrated <img> element.
  useEffect(() => {
    const img = imgRef.current;
    if (!img) return;

    const syncFromDom = () => {
      if (img.getAttribute('data-image-failed') === 'true') {
        setStatus('failed');
      } else if (img.complete && img.naturalWidth > 0 && (img.currentSrc || img.src)) {
        setStatus('loaded');
      } else {
        setStatus('pending');
      }
    };

    syncFromDom();

    const observer = new MutationObserver(syncFromDom);
    observer.observe(img, {
      attributes: true,
      attributeFilter: ['data-image-failed', 'src'],
    });
    return () => observer.disconnect();
  }, [imageId]);

  const handleDownload = useCallback(() => {
    const img = imgRef.current;
    if (!img || status !== 'loaded') return;
    const src = img.currentSrc || img.src;
    // Only ever download the blob: URL the hydration created. No fetch: the page CSP blocks fetch of blob: URLs.
    if (!src.startsWith('blob:')) return;
    const a = document.createElement('a');
    a.href = src;
    a.download = downloadFilename(alt, img.getAttribute('data-image-mime') ?? '');
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  }, [alt, status]);

  const isLeftHandle = layout === 'right' || layout === 'wrap-right';

  const onResizePointerDown = useCallback(
    (e: PointerEvent<HTMLDivElement>) => {
      if (!editable) return;
      const wrapper = wrapperRef.current;
      if (!wrapper) return;
      const container = editor.view.dom as HTMLElement;
      const containerWidth = container.getBoundingClientRect().width;
      const startWidthPx = wrapper.getBoundingClientRect().width;
      if (containerWidth <= 0) return;

      e.preventDefault();
      e.stopPropagation();
      e.currentTarget.setPointerCapture(e.pointerId);

      dragStateRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startWidthPx,
        containerWidth,
        isLeftHandle,
        latestWidth: width,
      };
      setDragWidth(width);
    },
    [editable, editor.view.dom, isLeftHandle, width],
  );

  const onResizePointerMove = useCallback(
    (e: PointerEvent<HTMLDivElement>) => {
      const st = dragStateRef.current;
      if (!st || st.pointerId !== e.pointerId) return;
      const delta = st.isLeftHandle ? st.startX - e.clientX : e.clientX - st.startX;
      const nextPx = st.startWidthPx + delta;
      const rawPct = (nextPx / st.containerWidth) * 100;
      const nextWidth = normalizeImageLayout({ width: rawPct, layout }).width;
      st.latestWidth = nextWidth;
      setDragWidth(nextWidth);
    },
    [layout],
  );

  const finishResize = useCallback(
    (e: PointerEvent<HTMLDivElement>) => {
      const st = dragStateRef.current;
      if (!st || st.pointerId !== e.pointerId) return;
      dragStateRef.current = null;
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      const committed = st.latestWidth;
      setDragWidth(null);
      if (committed !== width) {
        updateAttributes({ width: committed });
      }
    },
    [updateAttributes, width],
  );

  const onResizeKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>) => {
      if (!editable) return;
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      e.stopPropagation();
      const step = e.shiftKey ? 1 : 5;
      const delta = e.key === 'ArrowRight' ? step : -step;
      const next = normalizeImageLayout({ width: width + delta, layout }).width;
      if (next !== width) {
        updateAttributes({ width: next });
      }
    },
    [editable, layout, updateAttributes, width],
  );

  const displayWidth = dragWidth ?? width;
  const wrapperStyle = { '--img-width': `${displayWidth}%` } as CSSProperties;

  return (
    <NodeViewWrapper
      ref={wrapperRef}
      className={`img-node${selected ? ' is-selected' : ''}`}
      data-layout={layout}
      style={wrapperStyle}
    >
      {editable && selected && (
        <div
          className="img-toolbar"
          role="toolbar"
          aria-label="Image options"
          onMouseDown={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
        >
          {LAYOUT_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              className={`img-toolbar-btn${layout === opt.value ? ' active' : ''}`}
              aria-label={opt.label}
              title={opt.label}
              aria-pressed={layout === opt.value}
              onClick={() => updateAttributes({ layout: opt.value })}
            >
              <LayoutIcon layout={opt.value} />
            </button>
          ))}
          <span className="img-toolbar-sep" role="separator" aria-orientation="vertical" />
          {SIZE_PRESETS.map((pct) => (
            <button
              key={pct}
              type="button"
              className={`img-toolbar-btn img-toolbar-size${width === pct ? ' active' : ''}`}
              aria-pressed={width === pct}
              onClick={() => updateAttributes({ width: pct })}
            >
              {pct}%
            </button>
          ))}
        </div>
      )}

      <div className="img-node-frame">
        {editable && (
          <div
            className="img-drag-handle"
            data-drag-handle=""
            aria-label="Drag to move image"
            title="Drag to move"
          >
            ⠿
          </div>
        )}

        {status !== 'loaded' && (
          <div className="img-placeholder" aria-live="polite">
            {status === 'failed' ? (alt || 'Image unavailable') : ''}
          </div>
        )}

        <img
          ref={imgRef}
          data-image-id={imageId}
          alt={alt}
          draggable={false}
          className={status === 'loaded' ? 'img-node-img' : 'img-node-img img-node-img-pending'}
          onLoad={() => setStatus('loaded')}
          onError={() => setStatus('failed')}
        />

        {status === 'loaded' && (
          <div className="img-download-bar">
            <button
              type="button"
              className="img-download-btn"
              aria-label="Download image"
              title="Download"
              onMouseDown={(e) => e.stopPropagation()}
              onClick={handleDownload}
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path
                  d="M8 2.5v7.25m0 0L5.25 7m2.75 2.75L10.75 7M3 12.5h10"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          </div>
        )}

        {editable && (
          <div
            className={`img-resize-handle ${isLeftHandle ? 'img-resize-handle-left' : 'img-resize-handle-right'}`}
            role="slider"
            tabIndex={0}
            aria-label="Image width"
            aria-valuemin={IMAGE_WIDTH_MIN}
            aria-valuemax={IMAGE_WIDTH_MAX}
            aria-valuenow={displayWidth}
            aria-valuetext={`${displayWidth}%`}
            onPointerDown={onResizePointerDown}
            onPointerMove={onResizePointerMove}
            onPointerUp={finishResize}
            onPointerCancel={finishResize}
            onKeyDown={onResizeKeyDown}
          />
        )}

        {dragWidth !== null && (
          <div className="img-size-badge" aria-hidden="true">
            {dragWidth}%
          </div>
        )}
      </div>
    </NodeViewWrapper>
  );
}
