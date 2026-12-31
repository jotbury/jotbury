import { useEffect, useState } from 'react';
import { Node, mergeAttributes } from '@tiptap/core';
import { ReactNodeViewRenderer } from '@tiptap/react';
import type { NodeView } from '@tiptap/pm/view';
import { api, type DatabaseProperty } from '../../api.ts';
import { tablesOwn } from '../../databases/block-events.ts';
import { DatabaseIcon } from '../../databases/icons.tsx';
import { CsvImportDialog } from '../../databases/CsvImportDialog.tsx';
import { InlineDatabaseView } from '../../databases/InlineDatabaseView.tsx';
import { LinkedDatabasePicker } from '../../databases/LinkedDatabasePicker.tsx';
import {
  NewDatabaseMenu,
  createDatabaseWithDefaultView,
  instantiateTasksTemplate,
  type NewDatabaseAction,
} from '../../databases/NewDatabaseMenu.tsx';
import { insertBlock } from '../../extensions/insert-block.ts';
import type { SlashItem } from '../../slash-menu.tsx';
import { emptyStream, type EditorOverlayProps, type EditorStreamModule } from './types.ts';

// Owned by the "data" build stream (S6): the `databaseView` node, its page-context bridge
// overlay and the Database slash items. Editor.tsx and slash-menu.tsx are untouched.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The slash menu only receives the Editor instance, so the current page id and
// linked-database picker trigger are bridged from the editor's overlay props into this module.
const pageContext: {
  pageId: string | null;
  openNewDatabaseMenu: ((coords: { top: number; bottom: number; left: number }) => void) | null;
} = { pageId: null, openNewDatabaseMenu: null };

const NOT_CREATED = 'Could not create the database.';

const viewOf = (databaseId: string, viewId: string | null) => insertBlock({ type: 'databaseView', attrs: { databaseId, viewId } });

function DatabasePageContextBridge({ editor, pageId, insertLater }: EditorOverlayProps) {
  const [menuCoords, setMenuCoords] = useState<{ top: number; bottom: number; left: number } | null>(null);
  const [pickerCoords, setPickerCoords] = useState<{ top: number; bottom: number; left: number } | null>(null);
  const [csvTarget, setCsvTarget] = useState<{
    databaseId: string;
    viewId: string | null;
    properties: DatabaseProperty[];
    putIn: ReturnType<EditorOverlayProps['insertLater']>;
  } | null>(null);

  useEffect(() => {
    pageContext.pageId = pageId;
    pageContext.openNewDatabaseMenu = (coords) => setMenuCoords(coords);
    return () => {
      if (pageContext.openNewDatabaseMenu) {
        pageContext.openNewDatabaseMenu = null;
      }
    };
  }, [pageId]);

  async function handleMenuSelect(action: NewDatabaseAction) {
    const coords = menuCoords;
    setMenuCoords(null);
    if (!UUID_RE.test(pageId)) return;

    if (action === 'link') {
      if (coords) setPickerCoords(coords);
      return;
    }

    const putIn = insertLater(NOT_CREATED);
    try {
      const page = await api.getPage(pageId);
      if (action === 'table' || action === 'board') {
        const created = await createDatabaseWithDefaultView(page.workspaceId, {
          name: action === 'board' ? 'Board' : 'Database',
          board: action === 'board',
          parentId: pageId,
        });
        await putIn(viewOf(created.databaseId, created.viewId));
        return;
      }

      if (action === 'tasks') {
        const res = await instantiateTasksTemplate(page.workspaceId, pageId);
        const firstDb = res.databases[0];
        if (firstDb) {
          const views = await api.listViews(firstDb.id).catch(() => []);
          const viewId = (views.find((v) => v.type === 'table') ?? views[0])?.id ?? null;
          await putIn(viewOf(firstDb.id, viewId));
        }
        return;
      }

      if (action === 'csv') {
        const created = await createDatabaseWithDefaultView(page.workspaceId, {
          name: 'Imported database',
          board: false,
          parentId: pageId,
        });
        const detail = await api.getDatabase(created.databaseId);
        setCsvTarget({
          databaseId: created.databaseId,
          viewId: created.viewId,
          properties: detail.properties,
          putIn,
        });
      }
    } catch (err) {
      window.alert(err instanceof Error ? err.message : NOT_CREATED);
    }
  }

  return (
    <>
      {menuCoords && (
        <NewDatabaseMenu
          coords={menuCoords}
          onSelect={(action) => void handleMenuSelect(action)}
          onClose={() => {
            setMenuCoords(null);
            editor.commands.focus();
          }}
        />
      )}
      {pickerCoords && (
        <LinkedDatabasePicker
          pageId={pageId}
          coords={pickerCoords}
          onSelect={(databaseId, viewId) => {
            setPickerCoords(null);
            editor.chain().focus().command(viewOf(databaseId, viewId)).run();
          }}
          onClose={() => {
            setPickerCoords(null);
            editor.commands.focus();
          }}
        />
      )}
      {csvTarget && (
        <CsvImportDialog
          databaseId={csvTarget.databaseId}
          properties={csvTarget.properties}
          onImported={() => {
            void csvTarget.putIn(viewOf(csvTarget.databaseId, csvTarget.viewId));
          }}
          onClose={() => {
            setCsvTarget(null);
            editor.commands.focus();
          }}
        />
      )}
    </>
  );
}

export const DatabaseViewNode = Node.create({
  name: 'databaseView',
  group: 'block',
  atom: true,
  draggable: true,

  addAttributes() {
    return {
      databaseId: {
        default: null,
        parseHTML: (element: HTMLElement) =>
          typeof element.getAttribute('data-database-id') === 'string'
            ? element.getAttribute('data-database-id')
            : null,
        renderHTML: (attrs: Record<string, unknown>) => ({
          'data-database-id': (attrs.databaseId as string | null) ?? null,
        }),
      },
      viewId: {
        default: null,
        parseHTML: (element: HTMLElement) =>
          typeof element.getAttribute('data-view-id') === 'string'
            ? element.getAttribute('data-view-id')
            : null,
        renderHTML: (attrs: Record<string, unknown>) => ({
          'data-view-id': (attrs.viewId as string | null) ?? null,
        }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-database-id]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes), ''];
  },

  addNodeView() {
    return (props) => {
      const isOwn = tablesOwn(props.view, () => nodeView.dom as HTMLElement);
      const nodeView = ReactNodeViewRenderer(InlineDatabaseView, { stopEvent: ({ event }) => isOwn(event) })(props) as NodeView;
      return nodeView;
    };
  },
});

const slashItems: SlashItem[] = [
  {
    id: 'database',
    section: 'Database',
    label: 'Database',
    keywords: ['database', 'table', 'board', 'grid', 'tasks', 'csv', 'linked'],
    icon: <DatabaseIcon size={18} />,
    run: (editor) => {
      const coords = editor.view.coordsAtPos(editor.state.selection.from);
      pageContext.openNewDatabaseMenu?.({ top: coords.top, bottom: coords.bottom, left: coords.left });
    },
  },
];

const stream: EditorStreamModule = {
  ...emptyStream(),
  extensions: [DatabaseViewNode],
  overlays: [DatabasePageContextBridge],
  slashItems,
};
export default stream;
