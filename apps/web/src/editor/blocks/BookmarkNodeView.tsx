import { useEffect, useState } from 'react';
import { NodeViewWrapper, type NodeViewProps } from '@tiptap/react';
import { getStoredToken } from '../../api.ts';
import './blocks.css';

const PREVIEW_IMAGE_RE = /^\/api\/link-preview\/image\/[0-9a-f]{64}$/;

function safeHttpHref(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.toString();
  } catch {
    return null;
  }
}

function safeSameOriginPreviewImg(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return PREVIEW_IMAGE_RE.test(trimmed) ? trimmed : null;
}

export function BookmarkNodeView({ node, selected }: NodeViewProps) {
  const href = safeHttpHref(node.attrs.url);
  const title = typeof node.attrs.title === 'string' && node.attrs.title ? node.attrs.title : (href ?? 'Bookmark');
  const description = typeof node.attrs.description === 'string' ? node.attrs.description : '';
  const siteName = typeof node.attrs.siteName === 'string' ? node.attrs.siteName : '';
  const imagePath = safeSameOriginPreviewImg(node.attrs.image);
  const [blobSrc, setBlobSrc] = useState<string | null>(null);

  useEffect(() => {
    if (!imagePath) {
      setBlobSrc(null);
      return;
    }
    let live = true;
    let objectUrl: string | null = null;
    const token = getStoredToken();
    if (!token) {
      setBlobSrc(null);
      return;
    }

    fetch(imagePath, {
      headers: { authorization: `Bearer ${token}` },
    })
      .then((res) => (res.ok ? res.blob() : Promise.reject(new Error(`HTTP ${res.status}`))))
      .then((blob) => {
        if (!live) return;
        objectUrl = URL.createObjectURL(blob);
        setBlobSrc(objectUrl);
      })
      .catch(() => {
        if (live) setBlobSrc(null);
      });

    return () => {
      live = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [imagePath]);

  return (
    <NodeViewWrapper className={`s4-block-card${selected ? ' is-selected' : ''}`}>
      {href ? (
        <a
          className="s4-bookmark-link"
          href={href}
          target="_blank"
          rel="noopener noreferrer"
        >
          <div className="s4-bookmark-body">
            <div className="s4-bookmark-title">{title}</div>
            {description && <div className="s4-bookmark-desc">{description}</div>}
            <div className="s4-bookmark-site">{siteName || href}</div>
          </div>
          {blobSrc && (
            <img
              className="s4-bookmark-thumb"
              src={blobSrc}
              alt=""
              loading="lazy"
            />
          )}
        </a>
      ) : (
        <div className="s4-placeholder-box">Invalid bookmark URL</div>
      )}
    </NodeViewWrapper>
  );
}
