import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { NodeViewWrapper, type NodeViewProps } from '@tiptap/react';
import katex from 'katex';
import 'katex/dist/katex.min.css';
import './blocks.css';

function renderKatexSafe(latex: string, displayMode: boolean): string {
  return katex.renderToString(latex, {
    displayMode,
    throwOnError: false,
    trust: false,
    strict: 'ignore',
    maxExpand: 1000,
    maxSize: 100,
  });
}

function getKatexError(latex: string, displayMode: boolean): string | null {
  if (!latex.trim()) return null;
  try {
    katex.renderToString(latex, {
      displayMode,
      throwOnError: true,
      trust: false,
      strict: 'ignore',
      maxExpand: 1000,
      maxSize: 100,
    });
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : 'Invalid LaTeX';
  }
}

function MathEditPopover({
  initialLatex,
  displayMode,
  onSave,
  onClose,
}: {
  initialLatex: string;
  displayMode: boolean;
  onSave: (latex: string) => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState(initialLatex);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    textareaRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  const previewHtml = useMemo(() => renderKatexSafe(draft || '\\text{Preview}', displayMode), [draft, displayMode]);
  const parseError = useMemo(() => getKatexError(draft, displayMode), [draft, displayMode]);

  // Not drawn in the page: the page's editor takes a click there for one on the equation, and with it the keyboard, and the
  // next key replaces the equation.
  return createPortal(
    <div
      className="s4-popover-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="s4-popover" role="dialog" aria-label="Edit equation">
        <h3 className="s4-popover-title">{displayMode ? 'Edit block equation' : 'Edit inline equation'}</h3>
        <textarea
          ref={textareaRef}
          className="s4-popover-textarea"
          value={draft}
          maxLength={2000}
          placeholder="E = mc^2"
          aria-label="LaTeX equation"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              onSave(draft.slice(0, 2000));
            }
          }}
        />
        <div
          className="s4-math-preview"
          // Safe: output comes strictly from KaTeX with trust: false.
          dangerouslySetInnerHTML={{ __html: previewHtml }}
        />
        {parseError && (
          <div className="s4-math-error" role="alert">
            {parseError}
          </div>
        )}
        <div className="s4-popover-actions">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="s4-btn-primary"
            onClick={() => onSave(draft.slice(0, 2000))}
          >
            Done
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

export function MathInlineNodeView({ node, updateAttributes, selected, editor }: NodeViewProps) {
  const latex = typeof node.attrs.latex === 'string' ? node.attrs.latex : '';
  const [editing, setEditing] = useState(false);
  const html = useMemo(() => renderKatexSafe(latex || '\\text{eq}', false), [latex]);

  return (
    <NodeViewWrapper
      as="span"
      className={`s4-math-inline${selected ? ' is-selected' : ''}`}
      onClick={() => {
        if (editor.isEditable) setEditing(true);
      }}
      title={editor.isEditable ? 'Click to edit equation' : undefined}
    >
      <span
        // Safe: output comes strictly from KaTeX with trust: false.
        dangerouslySetInnerHTML={{ __html: html }}
      />
      {editing && (
        <MathEditPopover
          initialLatex={latex}
          displayMode={false}
          onClose={() => setEditing(false)}
          onSave={(next) => {
            updateAttributes({ latex: next });
            setEditing(false);
          }}
        />
      )}
    </NodeViewWrapper>
  );
}

export function MathBlockNodeView({ node, updateAttributes, selected, editor }: NodeViewProps) {
  const latex = typeof node.attrs.latex === 'string' ? node.attrs.latex : '';
  const [editing, setEditing] = useState(false);
  const html = useMemo(() => (latex.trim() ? renderKatexSafe(latex, true) : ''), [latex]);

  return (
    <NodeViewWrapper
      className={`s4-math-block${selected ? ' is-selected' : ''}`}
      onClick={() => {
        if (editor.isEditable) setEditing(true);
      }}
      title={editor.isEditable ? 'Click to edit equation' : undefined}
    >
      {html ? (
        <div
          // Safe: output comes strictly from KaTeX with trust: false.
          dangerouslySetInnerHTML={{ __html: html }}
        />
      ) : (
        <span className="s4-math-empty">Click to add an equation…</span>
      )}
      {editing && (
        <MathEditPopover
          initialLatex={latex}
          displayMode={true}
          onClose={() => setEditing(false)}
          onSave={(next) => {
            updateAttributes({ latex: next });
            setEditing(false);
          }}
        />
      )}
    </NodeViewWrapper>
  );
}
