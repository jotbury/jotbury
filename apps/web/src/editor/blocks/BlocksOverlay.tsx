import { useCallback, useEffect, useRef, useState } from 'react';
import { resolveEmbedUrl } from '@jotbury/shared';
import {
  ApiError,
  fetchLinkPreview,
  getPageWorkspaceId,
  uploadFileWithProgress,
  type UploadedFileKind,
} from '../../api.ts';
import { insertBlock } from '../../extensions/insert-block.ts';
import type { EditorOverlayProps } from '../streams/types.ts';
import { registerBlocksOverlay, type S4SlashCommand } from './bus.ts';
import './blocks.css';

interface UploadTask {
  id: string;
  name: string;
  progress: number;
}

function inferKindFromFile(file: File): UploadedFileKind {
  if (file.type.startsWith('video/') || /\.(mp4|webm|mov)$/i.test(file.name)) return 'video';
  if (file.type.startsWith('audio/') || /\.(mp3|ogg|wav|m4a|flac)$/i.test(file.name)) return 'audio';
  return 'file';
}

const NOT_UPLOADED = 'Could not upload that file.';
const NO_PREVIEW = 'Could not fetch link preview.';

const ACCEPT_BY_KIND: Record<UploadedFileKind, string> = {
  video: 'video/mp4,video/webm,video/quicktime,.mp4,.webm,.mov',
  audio: 'audio/mpeg,audio/ogg,audio/wav,audio/mp4,audio/webm,audio/flac,.mp3,.ogg,.wav,.m4a,.flac',
  file: '.pdf,.zip,.txt,.csv,.docx,.xlsx,.pptx,application/pdf,application/zip,text/plain,text/csv',
};

export function BlocksOverlay({ editor, pageId, canEdit, insertLater }: EditorOverlayProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const pendingKindRef = useRef<UploadedFileKind>('file');
  const [acceptAttr, setAcceptAttr] = useState<string>(ACCEPT_BY_KIND.file);
  const [uploads, setUploads] = useState<UploadTask[]>([]);
  const [urlPrompt, setUrlPrompt] = useState<{ mode: 'bookmark' | 'embed' } | null>(null);
  const [urlValue, setUrlValue] = useState('');
  const [urlError, setUrlError] = useState<string | null>(null);
  const [urlBusy, setUrlBusy] = useState(false);
  const urlInputRef = useRef<HTMLInputElement>(null);

  const runUpload = useCallback(
    async (file: File, kind?: UploadedFileKind) => {
      if (!canEdit) return;
      const taskId = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const resolvedKind = kind ?? inferKindFromFile(file);
      const putIn = insertLater(NOT_UPLOADED);
      setUploads((prev) => [...prev, { id: taskId, name: file.name, progress: 0 }]);

      try {
        const res = await uploadFileWithProgress(pageId, file, resolvedKind, (pct) => {
          setUploads((prev) =>
            prev.map((u) => (u.id === taskId ? { ...u, progress: pct } : u)),
          );
        });
        const nodeType =
          res.kind === 'video' ? 'video' : res.kind === 'audio' ? 'audio' : 'fileBlock';
        await putIn(insertBlock({ type: nodeType, attrs: { fileId: res.id, caption: '' } }));
      } catch (e) {
        let msg = NOT_UPLOADED;
        if (e instanceof ApiError) {
          if (e.status === 413) msg = 'That file exceeds the size limit (25 MB for files/audio, 100 MB for video).';
          else if (e.status === 415) msg = 'Unsupported file type.';
          else if (e.status === 507) msg = 'Workspace storage quota exceeded.';
        }
        window.alert(msg);
      } finally {
        setUploads((prev) => prev.filter((u) => u.id !== taskId));
      }
    },
    [canEdit, insertLater, pageId],
  );

  useEffect(() => {
    return registerBlocksOverlay(editor, {
      onCommand: (cmd: S4SlashCommand) => {
        if (!canEdit) return;
        if (cmd.type === 'upload') {
          pendingKindRef.current = cmd.kind;
          setAcceptAttr(ACCEPT_BY_KIND[cmd.kind]);
          setTimeout(() => fileInputRef.current?.click(), 0);
        } else if (cmd.type === 'bookmark' || cmd.type === 'embed') {
          setUrlValue('');
          setUrlError(null);
          setUrlPrompt({ mode: cmd.type });
        } else if (cmd.type === 'equation') {
          editor.chain().focus().command(insertBlock({ type: 'mathBlock', attrs: { latex: '' } })).run();
        }
      },
      onFilesDroppedOrPasted: (files: File[]) => {
        for (const f of files) {
          void runUpload(f);
        }
      },
    });
  }, [canEdit, editor, runUpload]);

  useEffect(() => {
    if (!urlPrompt) return;
    urlInputRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setUrlPrompt(null);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [urlPrompt]);

  async function submitUrlPrompt() {
    if (!urlPrompt || urlBusy) return;
    const raw = urlValue.trim();
    if (!raw) {
      setUrlError('Please enter a URL.');
      return;
    }

    if (urlPrompt.mode === 'embed') {
      const resolved = resolveEmbedUrl(raw);
      if (!resolved) {
        setUrlError('Supported embeds: YouTube, Vimeo, Google Maps (embed URL), Figma, Loom, Spotify.');
        return;
      }
      editor
        .chain()
        .focus()
        .command(insertBlock({ type: 'embed', attrs: { url: resolved.originalUrl, provider: resolved.provider } }))
        .run();
      setUrlPrompt(null);
      return;
    }

    const putIn = insertLater(NO_PREVIEW, '.s4-popover');
    setUrlBusy(true);
    setUrlError(null);
    try {
      const workspaceId = await getPageWorkspaceId(pageId);
      const preview = await fetchLinkPreview(workspaceId, raw);
      await putIn(
        insertBlock({
          type: 'bookmark',
          attrs: {
            url: preview.url,
            title: preview.title,
            description: preview.description,
            image: preview.image,
            siteName: preview.siteName,
          },
        }),
      );
      setUrlPrompt(null);
    } catch (e) {
      setUrlError(e instanceof Error ? e.message : NO_PREVIEW);
    } finally {
      setUrlBusy(false);
    }
  }

  return (
    <>
      <input
        ref={fileInputRef}
        type="file"
        accept={acceptAttr}
        style={{ display: 'none' }}
        onChange={(e) => {
          const files = e.target.files;
          if (files && files.length > 0) {
            void runUpload(files[0], pendingKindRef.current);
          }
          e.target.value = '';
        }}
      />

      {urlPrompt && (
        <div
          className="s4-popover-backdrop"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setUrlPrompt(null);
          }}
        >
          <div
            className="s4-popover"
            role="dialog"
            aria-label={urlPrompt.mode === 'bookmark' ? 'Insert web bookmark' : 'Insert embed'}
          >
            <h3 className="s4-popover-title">
              {urlPrompt.mode === 'bookmark' ? 'Create web bookmark' : 'Embed link'}
            </h3>
            <input
              ref={urlInputRef}
              type="url"
              value={urlValue}
              placeholder={
                urlPrompt.mode === 'bookmark'
                  ? 'https://example.com/article'
                  : 'https://www.youtube.com/watch?v=...'
              }
              aria-label="URL"
              onChange={(e) => setUrlValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void submitUrlPrompt();
                }
              }}
            />
            {urlError && (
              <div className="s4-math-error" role="alert">
                {urlError}
              </div>
            )}
            <div className="s4-popover-actions">
              <button type="button" onClick={() => setUrlPrompt(null)} disabled={urlBusy}>
                Cancel
              </button>
              <button
                type="button"
                className="s4-btn-primary"
                disabled={urlBusy}
                onClick={() => void submitUrlPrompt()}
              >
                {urlBusy ? 'Loading…' : urlPrompt.mode === 'bookmark' ? 'Create bookmark' : 'Embed'}
              </button>
            </div>
          </div>
        </div>
      )}

      {uploads.length > 0 && (
        <div className="s4-upload-tray" role="status" aria-live="polite">
          {uploads.map((u) => (
            <div key={u.id} className="s4-upload-item">
              <div className="s4-file-name">Uploading {u.name}… ({u.progress}%)</div>
              <div className="s4-upload-bar-bg">
                <div className="s4-upload-bar-fill" style={{ width: `${u.progress}%` }} />
              </div>
            </div>
          ))}
        </div>
      )}
    </>
  );
}
