import { useEffect, useRef, useState } from 'react';
import type { Command, Editor, JSONContent } from '@tiptap/core';
import type { InsertLater } from './editor/late-insert.ts';
import { api, ApiError } from './api.ts';
import { markdownToDoc } from './ai-markdown.ts';
import { SendIcon, SparkleIcon } from './icons.tsx';
import './AskAi.css';

// Insert AI-written blocks at the top level of the document: replace an empty paragraph the caret sits in,
// otherwise add them after the top-level block that holds the caret (never inside a table cell, list item or
// toggle, where block content would be flattened). With no usable caret they go at the end. `isWriting`: the text has the focus.
const atTopLevel =
  (nodes: JSONContent[], isWriting: boolean): Command =>
  ({ tr, commands }) => {
    const { $from } = tr.selection;
    if ($from.depth < 1 || !isWriting) return commands.focus('end') && commands.insertContent(nodes);
    const emptyParagraph = $from.node(1).type.name === 'paragraph' && $from.node(1).content.size === 0;
    const end = $from.after(1);
    return commands.insertContentAt(emptyParagraph ? { from: $from.before(1), to: end } : end, nodes);
  };

const QUICK_ACTIONS: { id: string; label: string }[] = [
  { id: 'rewrite', label: 'Improve writing' },
  { id: 'grammar', label: 'Fix grammar' },
  { id: 'shorter', label: 'Make shorter' },
  { id: 'longer', label: 'Make longer' },
  { id: 'professional', label: 'Professional' },
  { id: 'casual', label: 'Casual' },
  { id: 'summarize', label: 'Summarize' },
  { id: 'explain', label: 'Explain' },
  { id: 'continue', label: 'Continue writing' },
  { id: 'actionItems', label: 'Action items' },
];

const MAX_TEXT_CHARS = 20_000;

function formatAiError(err: unknown): string {
  if (err instanceof ApiError && err.status === 429) {
    return err.message || 'Daily AI quota exceeded. Please try again tomorrow.';
  }
  if (err instanceof ApiError && err.status === 502) {
    return 'AI is unavailable right now. Try again in a minute.';
  }
  return err instanceof Error ? err.message : 'AI request failed.';
}

function previewTextFromBlocks(blocks: JSONContent[]): string {
  const parts: string[] = [];
  const collect = (node: JSONContent) => {
    if (typeof node.text === 'string') parts.push(node.text);
    if (Array.isArray(node.content)) {
      node.content.forEach(collect);
      if (node.type === 'paragraph' || node.type === 'heading' || node.type === 'listItem' || node.type === 'taskItem') {
        parts.push('\n');
      }
    }
  };
  blocks.forEach(collect);
  return parts.join('').replace(/\n{3,}/g, '\n\n').trim();
}

export function AskAi({
  workspaceId,
  editor,
  insertLater,
  onClose,
  onAiInserted,
  onOpenPage,
}: {
  workspaceId: string;
  editor: Editor | null;
  insertLater: InsertLater;
  onClose: () => void;
  onAiInserted: (blockCount: number) => void;
  onOpenPage?: (pageId: string) => void;
}) {
  const [mode, setMode] = useState<'write' | 'workspace'>('write');
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [qaResult, setQaResult] = useState<{
    answer: string;
    sources: Array<{ pageId: string; title: string }>;
  } | null>(null);
  const [result, setResult] = useState<{
    text: string;
    blocks: JSONContent[];
    hadSelection: boolean;
    // The document and range the request was made against: Replace/Insert only act if the page is unchanged
    // (review: edits during inference must not retarget the write).
    doc: Editor['state']['doc'];
    from: number;
    to: number;
  } | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    textareaRef.current?.focus();
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  function resizeTextarea(el: HTMLTextAreaElement) {
    el.style.height = 'auto';
    const lineHeight = 22;
    const maxH = lineHeight * 6 + 16;
    el.style.height = `${Math.min(el.scrollHeight, maxH)}px`;
  }

  function stopRequest() {
    abortRef.current?.abort();
    abortRef.current = null;
    setBusy(false);
  }

  async function handleAsk() {
    const trimmed = prompt.trim();
    if (!trimmed || busy || !editor) return;

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    const rawPageText = editor.getText().trim();
    const pageText = rawPageText ? rawPageText.slice(0, MAX_TEXT_CHARS) : undefined;

    setBusy(true);
    setError(null);
    setResult(null);
    setQaResult(null);

    if (mode === 'workspace') {
      try {
        const res = await api.aiAskWorkspace({
          workspaceId,
          question: trimmed,
          signal: controller.signal,
        });
        setQaResult(res);
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setError(formatAiError(err));
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
          setBusy(false);
        }
      }
      return;
    }

    const putIn = insertLater('AI request failed.', '.ask-ai-panel');
    try {
      const res = await api.ai('ask', {
        workspaceId,
        prompt: trimmed,
        ...(pageText ? { text: pageText } : {}),
        signal: controller.signal,
      });
      const parsed = markdownToDoc(res.text);
      const nodes: JSONContent[] =
        parsed.length > 0
          ? parsed
          : res.text.trim()
            ? [{ type: 'paragraph', content: [{ type: 'text', text: res.text.trim() }] }]
            : [];
      if (nodes.length === 0) {
        setError('AI returned an empty response.');
        return;
      }

      if (!(await putIn(atTopLevel(nodes, editor.view.hasFocus())))) return;
      setPrompt('');
      onAiInserted(nodes.length);
      onClose();
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setError(formatAiError(err));
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setBusy(false);
      }
    }
  }

  async function handleQuickAction(actionId: string) {
    if (!editor || busy) return;
    const snapshotDoc = editor.state.doc;
    const { from, to, empty } = editor.state.selection;
    const hadSelection = !empty;
    const selectedText = hadSelection ? snapshotDoc.textBetween(from, to, '\n').trim() : '';
    const sourceText = (hadSelection ? selectedText : editor.getText()).trim();

    if (!sourceText) {
      setError('Nothing to work on — write some text first.');
      return;
    }

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setBusy(true);
    setError(null);
    setResult(null);
    setQaResult(null);


    try {
      const res = await api.ai(actionId, {
        workspaceId,
        text: sourceText.slice(0, MAX_TEXT_CHARS),
        signal: controller.signal,
      });
      const blocks = markdownToDoc(res.text);
      setResult({
        text: res.text,
        blocks:
          blocks.length > 0
            ? blocks
            : res.text.trim()
              ? [{ type: 'paragraph', content: [{ type: 'text', text: res.text.trim() }] }]
              : [],
        hadSelection,
        doc: snapshotDoc,
        from,
        to,
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setError(formatAiError(err));
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setBusy(false);
      }
    }
  }

  // True when the page and selection range are still exactly what the request was made against.
  function resultIsCurrent(): boolean {
    if (!editor || !result) return false;
    const { from, to } = editor.state.selection;
    if (editor.state.doc.eq(result.doc) && from === result.from && to === result.to) {
      return true;
    }
    setError('The page changed while the AI was working; run it again');
    return false;
  }

  function replaceSelection() {
    if (!editor || !result || result.blocks.length === 0 || !resultIsCurrent()) return;
    editor.chain().focus().insertContentAt({ from: result.from, to: result.to }, result.blocks).run();
    setResult(null);
  }

  function insertBelow() {
    if (!editor || !result || result.blocks.length === 0 || !resultIsCurrent()) return;
    if (result.hadSelection) {
      editor.chain().focus().insertContentAt(result.to, result.blocks).run();
    } else {
      editor.chain().focus().command(atTopLevel(result.blocks, editor.view.hasFocus())).run();
    }
    setResult(null);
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

  const previewText = result ? previewTextFromBlocks(result.blocks) || result.text : '';

  function openSourcePage(pageId: string) {
    if (onOpenPage) {
      onOpenPage(pageId);
    } else {
      window.dispatchEvent(new CustomEvent('jotbury:open-page', { detail: { pageId } }));
    }
    onClose();
  }

  return (
    <div className="ask-ai-panel" role="region" aria-label="Ask AI">
      <div className="ask-ai-modes" role="tablist" aria-label="AI mode">
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'write'}
          className={mode === 'write' ? 'ask-ai-mode-btn active' : 'ask-ai-mode-btn'}
          disabled={busy}
          onClick={() => {
            setMode('write');
            setError(null);
            setQaResult(null);
          }}
        >
          Write
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'workspace'}
          className={mode === 'workspace' ? 'ask-ai-mode-btn active' : 'ask-ai-mode-btn'}
          disabled={busy}
          onClick={() => {
            setMode('workspace');
            setError(null);
            setResult(null);
          }}
        >
          Ask workspace
        </button>
      </div>

      <div className="ask-ai-composer">
        <span className="ask-ai-sparkle" aria-hidden="true">
          <SparkleIcon size={18} />
        </span>
        <textarea
          ref={textareaRef}
          rows={2}
          className="ask-ai-input"
          value={prompt}
          disabled={busy}
          placeholder={
            mode === 'workspace'
              ? 'Ask a question across your readable workspace pages…'
              : 'Ask AI to write anything: ideas, an outline, a draft…'
          }
          aria-label={mode === 'workspace' ? 'Ask workspace question' : 'Ask AI prompt'}
          onChange={(e) => {
            setPrompt(e.target.value);
            resizeTextarea(e.currentTarget);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void handleAsk();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              if (busy) stopRequest();
              else onClose();
            }
          }}
        />
        {busy ? (
          <button type="button" className="ask-ai-stop" onClick={stopRequest}>
            Stop
          </button>
        ) : (
          <button
            type="button"
            className="ask-ai-send"
            disabled={!prompt.trim()}
            onClick={() => void handleAsk()}
            aria-label="Send prompt"
          >
            <SendIcon size={18} />
          </button>
        )}
      </div>

      {mode === 'write' && (
        <div className="ask-ai-chips">
          {QUICK_ACTIONS.map((a) => (
            <button
              key={a.id}
              type="button"
              className="ask-ai-chip"
              disabled={busy}
              onClick={() => void handleQuickAction(a.id)}
            >
              {a.label}
            </button>
          ))}
        </div>
      )}

      {busy && <p className="ask-ai-status">{mode === 'workspace' ? 'Searching workspace…' : 'Writing…'}</p>}
      {error && <p className="ask-ai-error">{error}</p>}

      {qaResult && (
        <div className="ask-ai-result">
          <div className="ask-ai-result-text">{qaResult.answer}</div>
          {qaResult.sources.length > 0 && (
            <div className="ask-ai-sources" aria-label="Sources">
              <span className="ask-ai-sources-label">Sources:</span>
              {qaResult.sources.map((s, idx) => (
                <button
                  key={s.pageId}
                  type="button"
                  className="ask-ai-source-chip"
                  onClick={() => openSourcePage(s.pageId)}
                >
                  [{idx + 1}] {s.title}
                </button>
              ))}
            </div>
          )}
          <div className="ask-ai-result-actions">
            <button
              type="button"
              className="ask-ai-secondary"
              onClick={() => {
                void navigator.clipboard.writeText(qaResult.answer).catch(() => {});
              }}
            >
              Copy
            </button>
            <button type="button" className="ask-ai-secondary" onClick={() => setQaResult(null)}>
              Discard
            </button>
          </div>
        </div>
      )}

      {result && (
        <div className="ask-ai-result">
          <div className="ask-ai-result-text">{previewText}</div>
          <div className="ask-ai-result-actions">
            {result.hadSelection && (
              <button type="button" className="ask-ai-primary" onClick={replaceSelection}>
                Replace selection
              </button>
            )}
            <button type="button" className="ask-ai-primary" onClick={insertBelow}>
              Insert below
            </button>
            <button type="button" className="ask-ai-secondary" onClick={() => void copyResult()}>
              Copy
            </button>
            <button type="button" className="ask-ai-secondary" onClick={() => setResult(null)}>
              Discard
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
