import { useEffect, useRef, useState } from 'react';
import { NodeViewContent, NodeViewWrapper, type NodeViewProps } from '@tiptap/react';
import { CODE_LANGUAGES, normalizeCodeLanguage } from '@jotbury/shared';
import './edit1.css';

export function CodeBlockView({ node, updateAttributes, editor }: NodeViewProps) {
  const language = normalizeCodeLanguage(node.attrs.language) ?? '';
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  async function handleCopy() {
    const text = node.textContent;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
      } finally {
        document.body.removeChild(ta);
      }
    }
    setCopied(true);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopied(false), 1800);
  }

  return (
    <NodeViewWrapper className="edit1-codeblock">
      <div className="edit1-codeblock-header" contentEditable={false}>
        <select
          className="edit1-codeblock-lang"
          aria-label="Code language"
          value={language}
          disabled={!editor.isEditable}
          onChange={(e) => {
            const val = e.target.value;
            updateAttributes({ language: val || null });
          }}
        >
          {CODE_LANGUAGES.map((lang) => (
            <option key={lang.id || 'plain'} value={lang.id}>
              {lang.label}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="edit1-codeblock-copy"
          onClick={() => void handleCopy()}
          aria-label="Copy code"
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre>
        <NodeViewContent as="code" className={language ? `language-${language}` : undefined} />
      </pre>
    </NodeViewWrapper>
  );
}
