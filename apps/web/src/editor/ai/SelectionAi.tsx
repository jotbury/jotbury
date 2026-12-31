import { useContext, useEffect, useRef, useState } from 'react';
import type { Editor, JSONContent } from '@tiptap/core';
import { api, ApiError, getPageWorkspaceId } from '../../api.ts';
import { readWhilePossible } from '../../read-until-loaded.ts';
import { markdownToDoc } from '../../ai-markdown.ts';
import { PageIndexContext } from '../../extensions/page-link.tsx';
import { SparkleIcon } from '../../icons.tsx';
import { useAiOff } from '../../use-ai-off.ts';
import type { EditorOverlayProps } from '../streams/types.ts';
import './SelectionAi.css';

const LANGUAGES = [
  'Spanish',
  'French',
  'German',
  'Italian',
  'Portuguese',
  'Dutch',
  'Japanese',
  'Korean',
  'Chinese (Simplified)',
  'Arabic',
  'Hindi',
  'Russian',
] as const;

const TONES = ['professional', 'casual', 'friendly', 'confident'] as const;

const QUICK_TRANSFORMS = [
  { id: 'improve', label: 'Improve' },
  { id: 'fix', label: 'Fix grammar' },
  { id: 'shorten', label: 'Shorten' },
  { id: 'lengthen', label: 'Lengthen' },
  { id: 'simplify', label: 'Simplify' },
] as const;

const MAX_SELECTION_CHARS = 8000;

function formatTransformError(err: unknown): string {
  if (err instanceof ApiError && err.status === 429) {
    return err.message || 'Daily AI quota exceeded. Please try again tomorrow.';
  }
  if (err instanceof ApiError && err.status === 502) {
    return 'AI is unavailable right now. Try again in a minute.';
  }
  return err instanceof Error ? err.message : 'AI request failed.';
}

export function SelectionAi({ editor, pageId, canEdit }: EditorOverlayProps) {
  const pageIndex = useContext(PageIndexContext);
  const aiOff = useAiOff();
  const [workspaceId, setWorkspaceId] = useState<string | null>(null);
  const [selectionPos, setSelectionPos] = useState<{ top: number; left: number; from: number; to: number; text: string } | null>(null);
  const [open, setOpen] = useState(false);
  const [language, setLanguage] = useState<string>(LANGUAGES[0]);
  const [tone, setTone] = useState<string>(TONES[0]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{
    text: string;
    blocks: JSONContent[];
    doc: Editor['state']['doc'];
    from: number;
    to: number;
  } | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return readWhilePossible(
      () => getPageWorkspaceId(pageId),
      setWorkspaceId,
      () => setWorkspaceId(null),
    );
  }, [pageId]);

  useEffect(() => {
    const onOpenPage = (ev: Event) => {
      const detail = (ev as CustomEvent<{ pageId?: string }>).detail;
      if (detail?.pageId && pageIndex) {
        pageIndex.open(detail.pageId);
      }
    };
    window.addEventListener('jotbury:open-page', onOpenPage);
    return () => {
      window.removeEventListener('jotbury:open-page', onOpenPage);
    };
  }, [pageIndex]);

  useEffect(() => {
    if (!canEdit) {
      setSelectionPos(null);
      setOpen(false);
      return;
    }

    const updateSelection = () => {
      const { from, to, empty } = editor.state.selection;
      if (empty) {
        if (!open) setSelectionPos(null);
        return;
      }
      const text = editor.state.doc.textBetween(from, to, '\n').trim();
      if (!text) {
        if (!open) setSelectionPos(null);
        return;
      }
      try {
        const coords = editor.view.coordsAtPos(from);
        setSelectionPos({
          top: Math.max(48, coords.top - 8),
          left: Math.min(window.innerWidth - 160, Math.max(12, coords.left)),
          from,
          to,
          text: text.slice(0, MAX_SELECTION_CHARS),
        });
      } catch {
        setSelectionPos(null);
      }
    };

    editor.on('selectionUpdate', updateSelection);
    return () => {
      editor.off('selectionUpdate', updateSelection);
    };
  }, [editor, canEdit, open]);

  // It may have been opened before the server said that there is no AI.
  useEffect(() => {
    if (aiOff) setOpen(false);
  }, [aiOff]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        abortRef.current?.abort();
        setOpen(false);
        setResult(null);
        setError(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open]);

  async function runTransform(action: string, extra?: { language?: string; tone?: string }) {
    if (!workspaceId || !selectionPos || busy) return;
    const snapshotDoc = editor.state.doc;
    const { from, to, text } = selectionPos;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setBusy(true);
    setError(null);
    setResult(null);

    try {
      const res = await api.aiTransform({
        workspaceId,
        action,
        text,
        ...extra,
        signal: controller.signal,
      });
      const parsed = markdownToDoc(res.text);
      const blocks: JSONContent[] =
        parsed.length > 0
          ? parsed
          : res.text.trim()
            ? [{ type: 'paragraph', content: [{ type: 'text', text: res.text.trim() }] }]
            : [];
      setResult({
        text: res.text,
        blocks,
        doc: snapshotDoc,
        from,
        to,
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setError(formatTransformError(err));
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setBusy(false);
      }
    }
  }

  useEffect(() => {
    const onSlashTransform = (ev: Event) => {
      const detail = (ev as CustomEvent<{ action?: string }>).detail;
      if (!detail?.action || !canEdit || aiOff) return;
      const { from, to } = editor.state.selection;
      const text = editor.getText().trim().slice(0, MAX_SELECTION_CHARS);
      if (!text) return;
      try {
        const coords = editor.view.coordsAtPos(from);
        setSelectionPos({
          top: Math.max(48, coords.top),
          left: Math.min(window.innerWidth - 460, Math.max(12, coords.left)),
          from,
          to,
          text,
        });
        setOpen(true);
      } catch {
        // ignore
      }
    };
    window.addEventListener('jotbury:selection-ai-action', onSlashTransform);
    return () => window.removeEventListener('jotbury:selection-ai-action', onSlashTransform);
  }, [editor, canEdit, aiOff]);

  function resultIsCurrent(): boolean {
    if (!result) return false;
    const { from, to } = editor.state.selection;
    if (editor.state.doc.eq(result.doc) && from === result.from && to === result.to) {
      return true;
    }
    setError('The page changed while the AI was working; run it again');
    return false;
  }

  function applyReplace() {
    if (!result || result.blocks.length === 0 || !resultIsCurrent()) return;
    editor.chain().focus().insertContentAt({ from: result.from, to: result.to }, result.blocks).run();
    setResult(null);
    setOpen(false);
  }

  function applyInsertBelow() {
    if (!result || result.blocks.length === 0 || !resultIsCurrent()) return;
    editor.chain().focus().insertContentAt(result.to, result.blocks).run();
    setResult(null);
    setOpen(false);
  }

  async function copyResult() {
    if (!result) return;
    try {
      await navigator.clipboard.writeText(result.text);
      setError(null);
    } catch {
      setError('Could not copy to clipboard.');
    }
  }

  if (aiOff || !canEdit || !selectionPos) return null;

  return (
    <>
      {!open && (
        <div
          className="selection-ai-anchor"
          style={{ top: `${selectionPos.top}px`, left: `${selectionPos.left}px` }}
        >
          <button
            type="button"
            className="selection-ai-trigger"
            onClick={() => {
              setOpen(true);
              setError(null);
              setResult(null);
            }}
          >
            <SparkleIcon size={14} />
            <span>AI Tools</span>
          </button>
        </div>
      )}

      {open && (
        <div
          className="selection-ai-popover"
          role="dialog"
          aria-label="Selection AI tools"
          style={{
            top: `${Math.min(window.innerHeight - 320, selectionPos.top + 12)}px`,
            left: `${Math.min(window.innerWidth - 456, Math.max(12, selectionPos.left))}px`,
          }}
        >
          <div className="selection-ai-header">
            <span>Transform selection</span>
            <button
              type="button"
              className="selection-ai-close"
              aria-label="Close AI tools"
              onClick={() => {
                abortRef.current?.abort();
                setOpen(false);
                setResult(null);
              }}
            >
              ✕
            </button>
          </div>

          <div className="selection-ai-actions">
            {QUICK_TRANSFORMS.map((item) => (
              <button
                key={item.id}
                type="button"
                className="selection-ai-chip"
                disabled={busy || !workspaceId}
                onClick={() => void runTransform(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>

          <div className="selection-ai-row">
            <select
              className="selection-ai-select"
              aria-label="Target language"
              value={language}
              disabled={busy}
              onChange={(e) => setLanguage(e.target.value)}
            >
              {LANGUAGES.map((lang) => (
                <option key={lang} value={lang}>
                  {lang}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="selection-ai-chip"
              disabled={busy || !workspaceId}
              onClick={() => void runTransform('translate', { language })}
            >
              Translate
            </button>
          </div>

          <div className="selection-ai-row">
            <select
              className="selection-ai-select"
              aria-label="Target tone"
              value={tone}
              disabled={busy}
              onChange={(e) => setTone(e.target.value)}
            >
              {TONES.map((t) => (
                <option key={t} value={t}>
                  {t[0].toUpperCase() + t.slice(1)}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="selection-ai-chip"
              disabled={busy || !workspaceId}
              onClick={() => void runTransform('tone', { tone })}
            >
              Apply tone
            </button>
          </div>

          {busy && <p className="selection-ai-status">Transforming…</p>}
          {error && <p className="selection-ai-error">{error}</p>}

          {result && (
            <>
              <div className="selection-ai-preview">{result.text}</div>
              <div className="selection-ai-footer">
                <button type="button" className="ask-ai-primary" onClick={applyReplace}>
                  Replace
                </button>
                <button type="button" className="ask-ai-primary" onClick={applyInsertBelow}>
                  Insert below
                </button>
                <button type="button" className="ask-ai-secondary" onClick={() => void copyResult()}>
                  Copy
                </button>
                <button type="button" className="ask-ai-secondary" onClick={() => setResult(null)}>
                  Discard
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </>
  );
}
