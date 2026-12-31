import { useContext, useMemo } from 'react';
import { NodeViewWrapper, type NodeViewProps } from '@tiptap/react';
import { getStoredToken, type Page } from '../api.ts';
import { PageIndexContext } from '../extensions/page-link.tsx';
import { DatabaseContent } from './DatabaseContent.tsx';
import { DatabaseIcon } from './icons.tsx';
import './inline-database-view.css';

// Editable embedded database (or one of its views) inside a page, used by the
// `databaseView` editor node. Reuses DatabaseContent in inline mode; public share
// pages and users without write access remain read-only.
export function InlineDatabaseView(props: NodeViewProps) {
  const databaseId = typeof props.node.attrs.databaseId === 'string' ? props.node.attrs.databaseId : '';
  const viewId = typeof props.node.attrs.viewId === 'string' ? props.node.attrs.viewId : null;
  const selected = Boolean(props.selected);

  const pageIndex = useContext(PageIndexContext);

  const isPublicView =
    typeof window !== 'undefined' &&
    (window.location.pathname.startsWith('/p/') || !getStoredToken());

  const allPages = useMemo<Page[]>(
    () =>
      pageIndex.listPages().map((p) => ({
        id: p.id,
        workspaceId: '',
        parentId: null,
        title: p.title,
        icon: p.icon,
        position: '0',
      })),
    [pageIndex],
  );

  const wrapperProps = {
    as: 'div' as const,
    className: `db-inline-db-node${selected ? ' is-selected' : ''}`,
    contentEditable: false,
    // A click on something that cannot take the keyboard, like the name of the table, gives it to the block and not to the page.
    tabIndex: -1,
  };

  // The version history shows what a page was, and the rows of a database are as they are now: only its place is marked.
  if (isPublicView || pageIndex.readOnly) {
    return (
      <NodeViewWrapper {...wrapperProps}>
        <div className="db-inline-view db-inline-view-muted">
          <DatabaseIcon size={14} />
          <span>{isPublicView ? 'Database (sign in to view)' : 'Database'}</span>
        </div>
      </NodeViewWrapper>
    );
  }

  if (!databaseId) {
    return (
      <NodeViewWrapper {...wrapperProps}>
        <div className="db-inline-view">
          <p className="db-inline-error" role="alert">
            This database view has no database.
          </p>
        </div>
      </NodeViewWrapper>
    );
  }

  return (
    <NodeViewWrapper {...wrapperProps}>
      <DatabaseContent
        variant="inline"
        databaseId={databaseId}
        initialViewId={viewId}
        allPages={allPages}
        onOpenPage={pageIndex.open}
        readOnly={!props.editor.isEditable}
      />
    </NodeViewWrapper>
  );
}
