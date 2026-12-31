import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import DragHandle from '@tiptap/extension-drag-handle-react';
import type { Node as PmNode } from '@tiptap/pm/model';
import type { EditorOverlayProps } from '../streams/types.ts';
import { api, getPageWorkspaceId } from '../../api.ts';
import { readWhilePossible } from '../../read-until-loaded.ts';
import { whenSeen } from '../../when-seen.ts';
import { PageIndexContext } from '../../extensions/page-link.tsx';
import { TURN_INTO_ITEMS, blockMenuItems, normalizeBlockColor } from '@jotbury/shared';
import { turnInto } from '../../extensions/turn-into.ts';
import { COLOR_SWATCHES } from '../edit1/palette.ts';
import { deleteColumnAt } from './columns.tsx';
import { setEdit2MentionData } from './mention.tsx';
import './edit2.css';

interface HoveredBlock {
  node: PmNode;
  pos: number;
}

interface MenuState {
  pos: number;
  node: PmNode;
  x: number;
  y: number;
  sub: 'turnInto' | 'color' | null;
}

export function Edit2Overlay({ editor, pageId, canEdit, guest = false }: EditorOverlayProps) {
  const pageCtx = useContext(PageIndexContext);
  const [hovered, setHovered] = useState<HoveredBlock | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const dragStartedRef = useRef(false);

  // Sync live pages & workspace members for @ mentions
  useEffect(() => {
    setEdit2MentionData({ pages: pageCtx.listPages() });
  }, [pageCtx]);

  useEffect(() => {
    if (pageCtx.readOnly || guest) return;
    // The page's own workspace, asked of the server: the workspace last picked in this browser can be another one, or
    // none. Nobody is offered until the answer is there, so never the people of the page that was open before.
    setEdit2MentionData({ members: [] });
    return whenSeen(() =>
      readWhilePossible(
        async () => api.membersLately(await getPageWorkspaceId(pageId)),
        (members) => setEdit2MentionData({ members }),
        () => {},
      ),
    );
  }, [pageId, pageCtx.readOnly, guest]);

  // Stable identity: DragHandle re-registers its plugin whenever this prop changes, and the plugin calls it on
  // registration, so an inline function here causes an endless render loop. Bail out when nothing changed.
  const handleNodeChange = useCallback(({ node, pos }: { node: PmNode | null; pos: number }) => {
    setHovered((prev) => {
      if (!node) return prev === null ? prev : null;
      return prev && prev.node === node && prev.pos === pos ? prev : { node, pos };
    });
  }, []);

  // Dismiss block menu on outside click or Escape
  useEffect(() => {
    if (!menu) return;
    const onMouseDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenu(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setMenu(null);
      }
    };
    document.addEventListener('mousedown', onMouseDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onMouseDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [menu]);

  if (!canEdit || !editor.isEditable) {
    return null;
  }


  function handleAddBelow() {
    if (!hovered) return;
    const insertPos = hovered.pos + hovered.node.nodeSize;
    const { paragraph } = editor.state.schema.nodes;
    if (!paragraph) return;
    const p = paragraph.create(null, editor.state.schema.text('/'));
    const tr = editor.state.tr.insert(insertPos, p);
    editor.view.dispatch(tr);
    editor.chain().focus().setTextSelection(insertPos + 2).run();
  }

  function handleDuplicate(pos: number, node: PmNode) {
    const insertPos = pos + node.nodeSize;
    const copy = node.type.create(node.attrs, node.content, node.marks);
    const tr = editor.state.tr.insert(insertPos, copy);
    editor.view.dispatch(tr.scrollIntoView());
    setMenu(null);
  }

  function handleDelete(pos: number, node: PmNode) {
    const $pos = editor.state.doc.resolve(pos + 1);
    // If deleting the only block inside a column, delete/unwrap the column cleanly
    for (let d = $pos.depth; d >= 1; d--) {
      if ($pos.node(d).type.name === 'column' && $pos.node(d).childCount === 1) {
        deleteColumnAt(editor, $pos.before(d));
        setMenu(null);
        return;
      }
    }
    const tr = editor.state.tr.delete(pos, pos + node.nodeSize);
    editor.view.dispatch(tr);
    setMenu(null);
  }

  function handleTurnInto(pos: number, id: string) {
    editor.chain().focus().command(turnInto(id, pos)).run();
    setMenu(null);
  }

  function handleToggleHeading(pos: number, node: PmNode) {
    if (node.type.name !== 'heading') return;
    const nextCollapsible = !node.attrs.collapsible;
    const tr = editor.state.tr.setNodeMarkup(pos, undefined, {
      ...node.attrs,
      collapsible: nextCollapsible,
      open: true,
    });
    editor.view.dispatch(tr);
    setMenu(null);
  }

  function handleSetBlockColor(
    pos: number,
    node: PmNode,
    patch: { text?: string | null; background?: string | null },
  ) {
    const current = normalizeBlockColor(node.attrs.blockColor) ?? {};
    const nextText = patch.text === undefined ? current.text : patch.text ?? undefined;
    const nextBg = patch.background === undefined ? current.background : patch.background ?? undefined;
    const nextBlockColor =
      nextText || nextBg
        ? { ...(nextText ? { text: nextText } : {}), ...(nextBg ? { background: nextBg } : {}) }
        : null;

    const nextAttrs: Record<string, unknown> = {
      ...node.attrs,
      blockColor: nextBlockColor,
    };
    if (node.type.name === 'callout' && patch.background !== undefined) {
      nextAttrs.color = patch.background;
    }
    const tr = editor.state.tr.setNodeMarkup(pos, undefined, nextAttrs);
    editor.view.dispatch(tr);
    setMenu(null);
  }

  const menuItems = menu
    ? blockMenuItems(menu.node.type.name, { collapsibleHeading: Boolean(menu.node.attrs.collapsible) })
    : [];
  const currentColor = menu ? normalizeBlockColor(menu.node.attrs.blockColor) : null;

  // The DragHandle plugin moves its own DOM node into the editor, so React can no longer remove that node itself
  // when this overlay unmounts (editor turns read-only, editor instance replaced). A host wrapper makes React remove
  // only the wrapper, which stays where React put it.
  return (
    <div className="edit2-overlay-root" style={{ display: 'contents' }}>
      <DragHandle
        editor={editor}
        className="edit2-drag-handle-wrap"
        onNodeChange={handleNodeChange}
      >
        {/* With no block under the pointer the plugin can still show the handle, parked in the window's corner. */}
        <div className="edit2-gutter" style={hovered ? undefined : { visibility: 'hidden' }}>
          <button
            type="button"
            className="edit2-gutter-btn"
            aria-label="Add block below"
            title="Click to add a block below"
            onMouseDown={(e) => {
              e.preventDefault();
              e.stopPropagation();
            }}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              handleAddBelow();
            }}
          >
            +
          </button>
          <button
            type="button"
            className="edit2-gutter-btn edit2-drag-btn"
            aria-label="Drag to move or click for block menu"
            title="Drag to move · Click for menu"
            onDragStart={() => {
              dragStartedRef.current = true;
              setMenu(null);
            }}
            onDragEnd={() => {
              setTimeout(() => {
                dragStartedRef.current = false;
              }, 50);
            }}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              if (dragStartedRef.current || !hovered) return;
              const rect = e.currentTarget.getBoundingClientRect();
              setMenu({
                pos: hovered.pos,
                node: hovered.node,
                x: Math.min(rect.right + 6, window.innerWidth - 230),
                y: Math.min(rect.top, window.innerHeight - 300),
                sub: null,
              });
            }}
          >
            <svg width="14" height="14" viewBox="0 0 14 14" fill="currentColor" aria-hidden="true">
              <circle cx="4.5" cy="3" r="1.1" />
              <circle cx="9.5" cy="3" r="1.1" />
              <circle cx="4.5" cy="7" r="1.1" />
              <circle cx="9.5" cy="7" r="1.1" />
              <circle cx="4.5" cy="11" r="1.1" />
              <circle cx="9.5" cy="11" r="1.1" />
            </svg>
          </button>
        </div>
      </DragHandle>

      {menu && (
        <div
          ref={menuRef}
          className="edit2-block-menu"
          role="menu"
          style={{ left: menu.x, top: menu.y }}
        >
          {menuItems.map((item) => {
            if (item.action === 'turnInto') {
              return (
                <div key={item.action} className="edit2-menu-row-wrap">
                  <button
                    type="button"
                    role="menuitem"
                    aria-haspopup="menu"
                    aria-expanded={menu.sub === 'turnInto'}
                    className={`edit2-menu-item${menu.sub === 'turnInto' ? ' active' : ''}`}
                    onClick={() =>
                      setMenu((m) => (m ? { ...m, sub: m.sub === 'turnInto' ? null : 'turnInto' } : m))
                    }
                  >
                    <span>{item.label}</span>
                    <span aria-hidden="true">›</span>
                  </button>
                  {menu.sub === 'turnInto' && (
                    <div className="edit2-submenu" role="menu">
                      {TURN_INTO_ITEMS.map((t) => (
                        <button
                          key={t.id}
                          type="button"
                          role="menuitem"
                          className="edit2-menu-item"
                          onClick={() => handleTurnInto(menu.pos, t.id)}
                        >
                          <span>{t.label}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              );
            }
            if (item.action === 'color') {
              return (
                <div key={item.action} className="edit2-menu-row-wrap">
                  <button
                    type="button"
                    role="menuitem"
                    aria-haspopup="menu"
                    aria-expanded={menu.sub === 'color'}
                    className={`edit2-menu-item${menu.sub === 'color' ? ' active' : ''}`}
                    onClick={() =>
                      setMenu((m) => (m ? { ...m, sub: m.sub === 'color' ? null : 'color' } : m))
                    }
                  >
                    <span>{item.label}</span>
                    <span aria-hidden="true">›</span>
                  </button>
                  {menu.sub === 'color' && (
                    <div className="edit2-submenu edit2-color-submenu" role="menu">
                      <div className="edit2-color-label">Text color</div>
                      <div className="edit2-swatch-grid">
                        {COLOR_SWATCHES.map((p) => {
                          const isDefault = p.name === 'default';
                          const isActive = isDefault ? !currentColor?.text : currentColor?.text === p.name;
                          return (
                            <button
                              key={`t-${p.name}`}
                              type="button"
                              className={`edit2-swatch${isDefault ? '' : ` wc-text-${p.name}`}${isActive ? ' active' : ''}`}
                              title={isDefault ? 'Default text color' : `${p.label} text`}
                              aria-label={isDefault ? 'Default text color' : `${p.label} text`}
                              aria-pressed={isActive}
                              onClick={() =>
                                handleSetBlockColor(menu.pos, menu.node, { text: isDefault ? null : p.name })
                              }
                            >
                              A
                            </button>
                          );
                        })}
                      </div>
                      <div className="edit2-color-label">Background</div>
                      <div className="edit2-swatch-grid">
                        {COLOR_SWATCHES.map((p) => {
                          const isDefault = p.name === 'default';
                          const isActive = isDefault
                            ? !currentColor?.background
                            : currentColor?.background === p.name;
                          return (
                            <button
                              key={`b-${p.name}`}
                              type="button"
                              className={`edit2-swatch${isDefault ? '' : ` wc-bg-${p.name}`}${isActive ? ' active' : ''}`}
                              title={isDefault ? 'Default background' : `${p.label} background`}
                              aria-label={isDefault ? 'Default background' : `${p.label} background`}
                              aria-pressed={isActive}
                              onClick={() =>
                                handleSetBlockColor(menu.pos, menu.node, {
                                  background: isDefault ? null : p.name,
                                })
                              }
                            >
                              {isDefault ? '∅' : ''}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              );
            }
            const run =
              item.action === 'toggleHeading'
                ? () => handleToggleHeading(menu.pos, menu.node)
                : item.action === 'duplicate'
                  ? () => handleDuplicate(menu.pos, menu.node)
                  : () => handleDelete(menu.pos, menu.node);
            return (
              <div key={item.action} style={{ display: 'contents' }}>
                {item.action === 'duplicate' && <div className="edit2-menu-sep" role="separator" />}
                <button
                  type="button"
                  role="menuitem"
                  className={`edit2-menu-item${item.danger ? ' danger' : ''}`}
                  onClick={run}
                >
                  <span>{item.label}</span>
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
