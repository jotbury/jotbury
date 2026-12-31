import { useCallback, useEffect, useRef, useState } from 'react';
import { NodeViewWrapper, type NodeViewProps } from '@tiptap/react';
import { getFileMeta, getFileStreamUrl, getStoredToken, type UploadedFileInfo } from '../../api.ts';
import { DownloadIcon, PageIcon } from '../../icons.tsx';
import './blocks.css';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STREAM_URL_REFRESH_BUFFER_MS = 60_000;

const streamUrlCache = new Map<string, { url: string; expiresAtMs: number }>();
const streamUrlInflight = new Map<string, Promise<string>>();

async function resolveCachedStreamUrl(fileId: string, forceRefresh = false): Promise<string> {
  if (!forceRefresh) {
    const cached = streamUrlCache.get(fileId);
    if (cached && cached.expiresAtMs - Date.now() > STREAM_URL_REFRESH_BUFFER_MS) {
      return cached.url;
    }
  } else {
    streamUrlCache.delete(fileId);
  }

  const inflight = streamUrlInflight.get(fileId);
  if (inflight) return inflight;

  const p = getFileStreamUrl(fileId)
    .then(({ url, expiresAt }) => {
      const expiresAtMs = Date.parse(expiresAt);
      streamUrlCache.set(fileId, {
        url,
        expiresAtMs: Number.isFinite(expiresAtMs) ? expiresAtMs : Date.now() + 9 * 60_000,
      });
      return url;
    })
    .finally(() => {
      streamUrlInflight.delete(fileId);
    });

  streamUrlInflight.set(fileId, p);
  return p;
}

function getPublicShareToken(): string | null {
  if (typeof window === 'undefined') return null;
  const m = /^\/p\/([^/]+)/.exec(window.location.pathname);
  return m ? decodeURIComponent(m[1]) : null;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function useFileAsset(fileId: string, loadStreamUrl: boolean) {
  const [meta, setMeta] = useState<UploadedFileInfo | null>(null);
  const [srcUrl, setSrcUrl] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const retriedRef = useRef(false);

  useEffect(() => {
    if (!UUID_RE.test(fileId)) {
      setError(true);
      return;
    }
    let live = true;
    retriedRef.current = false;
    setError(false);
    setSrcUrl(null);
    const publicToken = getPublicShareToken();

    getFileMeta(fileId, publicToken)
      .then((info) => {
        if (live) setMeta(info);
      })
      .catch(() => {
        if (live) setError(true);
      });

    if (loadStreamUrl) {
      if (publicToken) {
        setSrcUrl(`/api/p/${encodeURIComponent(publicToken)}/files/${encodeURIComponent(fileId)}`);
      } else {
        resolveCachedStreamUrl(fileId)
          .then((url) => {
            if (live) setSrcUrl(url);
          })
          .catch(() => {
            if (live) setError(true);
          });
      }
    }

    return () => {
      live = false;
    };
  }, [fileId, loadStreamUrl]);

  const handleMediaError = useCallback(() => {
    const publicToken = getPublicShareToken();
    if (publicToken || retriedRef.current || !UUID_RE.test(fileId)) {
      setError(true);
      return;
    }
    retriedRef.current = true;
    resolveCachedStreamUrl(fileId, true)
      .then((url) => setSrcUrl(url))
      .catch(() => setError(true));
  }, [fileId]);

  return { meta, srcUrl, error, handleMediaError };
}

function CaptionRow({
  caption,
  editable,
  onChange,
}: {
  caption: string;
  editable: boolean;
  onChange: (val: string) => void;
}) {
  if (!editable && !caption) return null;
  if (!editable) {
    return <div className="s4-caption-text">{caption}</div>;
  }
  return (
    <input
      type="text"
      className="s4-caption-input"
      value={caption}
      maxLength={500}
      placeholder="Write a caption…"
      aria-label="Caption"
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

export function VideoNodeView({ node, updateAttributes, selected, editor }: NodeViewProps) {
  const fileId = typeof node.attrs.fileId === 'string' ? node.attrs.fileId : '';
  const caption = typeof node.attrs.caption === 'string' ? node.attrs.caption : '';
  const { srcUrl, error, handleMediaError } = useFileAsset(fileId, true);

  return (
    <NodeViewWrapper className={`s4-block-card${selected ? ' is-selected' : ''}`}>
      <div className="s4-media-wrap">
        {error ? (
          <div className="s4-placeholder-box">Video unavailable</div>
        ) : srcUrl ? (
          <video className="s4-video" controls preload="metadata" src={srcUrl} onError={handleMediaError} />
        ) : (
          <div className="s4-placeholder-box">Loading video…</div>
        )}
      </div>
      <CaptionRow
        caption={caption}
        editable={editor.isEditable}
        onChange={(v) => updateAttributes({ caption: v })}
      />
    </NodeViewWrapper>
  );
}

export function AudioNodeView({ node, updateAttributes, selected, editor }: NodeViewProps) {
  const fileId = typeof node.attrs.fileId === 'string' ? node.attrs.fileId : '';
  const caption = typeof node.attrs.caption === 'string' ? node.attrs.caption : '';
  const { meta, srcUrl, error, handleMediaError } = useFileAsset(fileId, true);

  return (
    <NodeViewWrapper className={`s4-block-card${selected ? ' is-selected' : ''}`}>
      <div className="s4-media-wrap">
        {meta?.originalName && <div className="s4-file-name" style={{ marginBottom: 6 }}>{meta.originalName}</div>}
        {error ? (
          <div className="s4-placeholder-box">Audio unavailable</div>
        ) : srcUrl ? (
          <audio className="s4-audio" controls preload="metadata" src={srcUrl} onError={handleMediaError} />
        ) : (
          <div className="s4-placeholder-box">Loading audio…</div>
        )}
      </div>
      <CaptionRow
        caption={caption}
        editable={editor.isEditable}
        onChange={(v) => updateAttributes({ caption: v })}
      />
    </NodeViewWrapper>
  );
}

export function FileBlockNodeView({ node, updateAttributes, selected, editor }: NodeViewProps) {
  const fileId = typeof node.attrs.fileId === 'string' ? node.attrs.fileId : '';
  const caption = typeof node.attrs.caption === 'string' ? node.attrs.caption : '';
  const { meta, error } = useFileAsset(fileId, false);
  const [downloading, setDownloading] = useState(false);

  async function handleDownload() {
    if (!UUID_RE.test(fileId) || downloading) return;
    setDownloading(true);
    try {
      const publicToken = getPublicShareToken();
      const url = publicToken
        ? `/api/p/${encodeURIComponent(publicToken)}/files/${encodeURIComponent(fileId)}`
        : `/api/files/${encodeURIComponent(fileId)}`;
      const token = getStoredToken();
      const res = await fetch(url, {
        headers: !publicToken && token ? { authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) return;
      const blob = await res.blob();
      const objectUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objectUrl;
      a.download = meta?.originalName || 'download';
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(objectUrl);
    } finally {
      setDownloading(false);
    }
  }

  return (
    <NodeViewWrapper className={`s4-block-card${selected ? ' is-selected' : ''}`}>
      <div className="s4-file-row">
        <div className="s4-file-meta">
          <span className="s4-file-icon" aria-hidden="true">
            <PageIcon size={18} />
          </span>
          <div style={{ minWidth: 0 }}>
            <div className="s4-file-name">
              {error ? 'File unavailable' : (meta?.originalName ?? 'Loading file…')}
            </div>
            {meta && <div className="s4-file-size">{formatBytes(meta.sizeBytes)}</div>}
          </div>
        </div>
        <button
          type="button"
          className="s4-download-btn"
          disabled={error || !meta || downloading}
          onClick={() => void handleDownload()}
        >
          <DownloadIcon size={14} />
          <span>{downloading ? 'Downloading…' : 'Download'}</span>
        </button>
      </div>
      <CaptionRow
        caption={caption}
        editable={editor.isEditable}
        onChange={(v) => updateAttributes({ caption: v })}
      />
    </NodeViewWrapper>
  );
}
