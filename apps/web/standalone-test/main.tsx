import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { useEditor, EditorContent } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { TaskList, TaskItem } from '../src/extensions/todo.tsx';
import { Toggle, ToggleSummary, ToggleContent } from '../src/extensions/toggle.tsx';
import { Callout } from '../src/extensions/callout.ts';
import { SlashMenu, getSlashState, createEmptyNode, type SlashState, type SlashItem } from '../src/slash-menu.tsx';
import { PageTree } from '../src/App.tsx';
import type { Page } from '../src/api.ts';
import '../src/styles.css';

// Standalone editor test — the real editor's blocks + slash menu, with NO API /
// auth / persistence, so the interactive behaviour can be verified in a browser
// without the backend (which is not available on the build machine).
function TestEditor() {
  const editor = useEditor({
    extensions: [StarterKit, TaskList, TaskItem, Toggle, ToggleSummary, ToggleContent, Callout],
    content:
      '<h1>Block test</h1><p>Type <code>/</code> on a new line to open the slash menu. Try: to-do list, toggle, callout, heading, code.</p><p>/</p>',
  });
  const [slash, setSlash] = useState<SlashState | null>(null);
  useEffect(() => {
    if (!editor) return;
    (window as unknown as { __editor: typeof editor }).__editor = editor;
    const check = () => {
      (window as unknown as { __editor: typeof editor }).__editor = editor;
      setSlash(getSlashState(editor));
    };
    check();
    editor.on('update', check);
    editor.on('selectionUpdate', check);
    return () => {
      editor.off('update', check);
      editor.off('selectionUpdate', check);
    };
  }, [editor]);
  function selectSlashItem(item: SlashItem) {
    if (!editor) return;
    // Single transaction: replace the whole "/query" paragraph with an empty node of
    // the target block type. Doing the delete + transform in one transaction keeps the
    // positions consistent (two transactions threw RangeError).
    editor
      .chain()
      .command(({ tr, state, dispatch }) => {
        const $from = state.selection.$from;
        const para = $from.parent;
        if (para.type.name !== 'paragraph') return false;
        const start = $from.start($from.depth);
        const node = createEmptyNode(item.id, state.schema);
        if (!node) return false;
        if (dispatch) {
          tr.replaceWith(start, start + para.nodeSize, node as never).scrollIntoView();
        }
        return true;
      })
      .run();
    setSlash(null);
  }
  return (
    <div style={{ maxWidth: 720, margin: '24px auto', padding: 16 }}>
      <div className="editor-toolbar">
        <span className="save-status">standalone test — no backend</span>
      </div>
      <EditorContent editor={editor} />
      {slash && (
        <SlashMenu
          query={slash.query}
          coords={slash.coords}
          onSelect={selectSlashItem}
          onClose={() => setSlash(null)}
        />
      )}
    </div>
  );
}

// A mock nested page tree to verify the recursive sidebar (indentation, chevron,
// expand/collapse, icons) renders correctly with no backend.
function TreeDemo() {
  const top: Page[] = [
    { id: 'a', workspaceId: 'w', title: 'Getting started', icon: '📖', position: '1' },
    { id: 'b', workspaceId: 'w', title: 'Projects', icon: '🚀', position: '2' },
  ];
  const children: Record<string, Page[]> = {
    a: [
      { id: 'a1', workspaceId: 'w', title: 'What is Jotbury', icon: null, position: '1' },
      { id: 'a2', workspaceId: 'w', title: 'Your first page', icon: null, position: '2' },
    ],
    b: [{ id: 'b1', workspaceId: 'w', title: 'Jotbury itself', icon: '⚙️', position: '1' }],
    b1: [{ id: 'b1a', workspaceId: 'w', title: 'Deploy notes', icon: null, position: '1' }],
  };
  const [expanded, setExpanded] = useState<Set<string>>(new Set(['a']));
  const [active, setActive] = useState<string | null>(null);
  const toggle = (id: string) =>
    setExpanded((cur) => {
      const n = new Set(cur);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  return (
    <div style={{ maxWidth: 340, margin: '24px auto', padding: 12, border: '1px solid #eee', borderRadius: 8 }}>
      <p className="muted" style={{ margin: '0 0 8px' }}>
        Sidebar tree test — click ▸/▾ to expand/collapse, click a name to select
      </p>
      <div className="page-list">
        <PageTree
          pages={top}
          depth={0}
          activePageId={active}
          children={children}
          expanded={expanded}
          onSelect={(p) => setActive(p.id)}
          onRename={() => {}}
          onDelete={() => {}}
          onToggle={toggle}
          onAddSub={() => {}}
        />
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <>
    <TestEditor />
    <TreeDemo />
  </>,
);
