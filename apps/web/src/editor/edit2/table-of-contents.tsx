import { useEffect, useState } from 'react';
import { Node, mergeAttributes } from '@tiptap/core';
import { collectToc, type TocEntry, type TocNode } from '@jotbury/shared';
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react';

function collectHeadings(editor: NodeViewProps['editor']): TocEntry[] {
  return collectToc(editor.getJSON() as TocNode);
}

/** Document position of the nth heading (any level), matching TocEntry.ordinal. */
function headingPos(editor: NodeViewProps['editor'], ordinal: number): number | null {
  let seen = 0;
  let found: number | null = null;
  editor.state.doc.descendants((node, pos) => {
    if (found !== null) return false;
    if (node.type.name !== 'heading') return true;
    if (seen === ordinal) found = pos;
    seen += 1;
    return false;
  });
  return found;
}

function TableOfContentsView({ editor, selected }: NodeViewProps) {
  const [headings, setHeadings] = useState<TocEntry[]>(() => collectHeadings(editor));

  useEffect(() => {
    const refresh = () => setHeadings(collectHeadings(editor));
    refresh();
    editor.on('update', refresh);
    return () => {
      editor.off('update', refresh);
    };
  }, [editor]);

  function scrollToHeading(ordinal: number) {
    const pos = headingPos(editor, ordinal);
    if (pos === null) return;
    try {
      const dom = editor.view.nodeDOM(pos);
      const el =
        dom instanceof HTMLElement
          ? dom
          : (editor.view.domAtPos(pos + 1).node as HTMLElement | null);
      const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
      el?.scrollIntoView?.({ behavior: reduced ? 'auto' : 'smooth', block: 'center' });
    } catch {
      /* ignore out-of-range pos */
    }
  }

  return (
    <NodeViewWrapper
      className={`edit2-toc${selected ? ' is-selected' : ''}`}
      contentEditable={false}
    >
      <div className="edit2-toc-header">Table of contents</div>
      {headings.length === 0 ? (
        <div className="edit2-toc-empty">Add headings to see them here</div>
      ) : (
        <nav className="edit2-toc-list" aria-label="Table of contents">
          {headings.map((h, i) => (
            <button
              key={`${h.ordinal}-${i}`}
              type="button"
              className={`edit2-toc-item edit2-toc-l${h.level}`}
              onClick={() => scrollToHeading(h.ordinal)}
            >
              {h.text}
            </button>
          ))}
        </nav>
      )}
    </NodeViewWrapper>
  );
}

export const TableOfContents = Node.create({
  name: 'tableOfContents',
  group: 'block',
  atom: true,
  selectable: true,

  parseHTML() {
    return [{ tag: 'div[data-type="tableOfContents"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      'div',
      mergeAttributes(HTMLAttributes, {
        'data-type': 'tableOfContents',
        class: 'edit2-toc',
      }),
    ];
  },

  addNodeView() {
    return ReactNodeViewRenderer(TableOfContentsView);
  },
});
