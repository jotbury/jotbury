import { createContext, useContext } from 'react';
import { Node, mergeAttributes } from '@tiptap/core';
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react';
import { PageIcon } from '../icons.tsx';

export interface PageIndexEntry {
  id: string;
  title: string | null;
  icon: string | null;
}

export interface PageIndexContextValue {
  readOnly?: boolean;
  get: (id: string) => { title: string | null; icon: string | null } | undefined;
  open: (id: string) => void;
  listPages: () => PageIndexEntry[];
}

export const PageIndexContext = createContext<PageIndexContextValue>({
  readOnly: false,
  get: () => undefined,
  open: () => {},
  listPages: () => [],
});

export const PageLink = Node.create({
  name: 'pageLink',
  group: 'block',
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      pageId: {
        default: null,
        parseHTML: (element: HTMLElement) => element.getAttribute('data-page-link') || null,
        renderHTML: (attributes: Record<string, unknown>) =>
          typeof attributes.pageId === 'string' && attributes.pageId
            ? { 'data-page-link': attributes.pageId }
            : {},
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-page-link]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { class: 'page-link-node' })];
  },

  addNodeView() {
    return ReactNodeViewRenderer(PageLinkView);
  },
});

function PageLinkView({ node, selected }: NodeViewProps) {
  const ctx = useContext(PageIndexContext);
  const pageId = typeof node.attrs.pageId === 'string' ? node.attrs.pageId : '';

  if (ctx.readOnly) {
    return (
      <NodeViewWrapper className="page-link-node" contentEditable={false}>
        <div className="page-link-row page-link-readonly">
          <span className="page-link-icon" aria-hidden="true">
            <PageIcon size={18} />
          </span>
          <span className="page-link-title muted">Linked page</span>
        </div>
      </NodeViewWrapper>
    );
  }

  const entry = pageId ? ctx.get(pageId) : undefined;
  if (!entry) {
    return (
      <NodeViewWrapper
        className={`page-link-node${selected ? ' is-selected' : ''}`}
        contentEditable={false}
      >
        <div className="page-link-row page-link-missing">
          <span className="page-link-icon" aria-hidden="true">
            <PageIcon size={18} />
          </span>
          <span className="page-link-title muted">Page not found</span>
        </div>
      </NodeViewWrapper>
    );
  }

  const label = entry.title?.trim() || 'Untitled';
  return (
    <NodeViewWrapper
      className={`page-link-node${selected ? ' is-selected' : ''}`}
      contentEditable={false}
    >
      <div
        role="button"
        tabIndex={0}
        className="page-link-row page-link-interactive"
        onClick={() => ctx.open(pageId)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            ctx.open(pageId);
          }
        }}
      >
        <span className="page-link-icon" aria-hidden="true">
          {entry.icon ? entry.icon : <PageIcon size={18} />}
        </span>
        <span className="page-link-title">{label}</span>
      </div>
    </NodeViewWrapper>
  );
}
