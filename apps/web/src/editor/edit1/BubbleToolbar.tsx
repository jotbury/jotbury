import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { NodeSelection } from '@tiptap/pm/state';
import type { EditorOverlayProps } from '../streams/types.ts';
import {
  TURN_INTO_ITEMS,
  canonicalHighlightColor,
  canonicalTextColor,
  currentBlockLabel,
  isTurnIntoActive,
  isValidAnchorSelection,
  normalizeAnchorQuote,
} from '@jotbury/shared';
import { turnInto } from '../../extensions/turn-into.ts';
import { useAiOff } from '../../use-ai-off.ts';
import { COLOR_SWATCHES, isSafeLinkHref, normalizeLinkInput } from './palette.ts';
import './edit1.css';

type SubPopover = 'turnInto' | 'color' | 'link' | null;

interface LinkCardState {
  href: string;
  top: number;
  left: number;
  pos: number;
}

export function BubbleToolbar({ editor, canEdit, guest }: EditorOverlayProps) {
  const aiOff = useAiOff();
  const [visible, setVisible] = useState(false);
  const [coords, setCoords] = useState<{ top: number; left: number; below: boolean }>({
    top: 0,
    left: 0,
    below: false,
  });
  const [openPopover, setOpenPopover] = useState<SubPopover>(null);
  const [linkDraft, setLinkDraft] = useState('');
  const [linkError, setLinkError] = useState<string | null>(null);
  const [linkCard, setLinkCard] = useState<LinkCardState | null>(null);
  const [, setTick] = useState(0);

  const toolbarRef = useRef<HTMLDivElement>(null);
  const linkCardRef = useRef<HTMLDivElement>(null);
  const linkInputRef = useRef<HTMLInputElement>(null);
  const dismissedRef = useRef(false);

  const editable = canEdit && editor.isEditable;

  const updateToolbarPosition = useCallback(() => {
    if (!editable) {
      setVisible(false);
      return;
    }
    const { selection } = editor.state;
    const { from, to, empty } = selection;
    if (
      empty ||
      selection instanceof NodeSelection ||
      editor.isActive('codeBlock') ||
      dismissedRef.current
    ) {
      if (openPopover !== 'link') {
        setVisible(false);
        setOpenPopover(null);
      }
      return;
    }

    try {
      const start = editor.view.coordsAtPos(from);
      const end = editor.view.coordsAtPos(to);
      const midX = (start.left + end.left) / 2;
      const topY = Math.min(start.top, end.top);
      const bottomY = Math.max(start.bottom, end.bottom);
      const below = topY < 60;
      const clampedLeft = Math.max(180, Math.min(window.innerWidth - 180, midX));
      setCoords({
        left: clampedLeft,
        top: below ? bottomY + 8 : topY - 8,
        below,
      });
      setVisible(true);
      setTick((t) => t + 1);
    } catch {
      setVisible(false);
    }
  }, [editor, editable, openPopover]);

  useEffect(() => {
    const onSelectionUpdate = () => {
      dismissedRef.current = false;
      updateToolbarPosition();
    };
    const onTransaction = () => {
      if (visible) setTick((t) => t + 1);
    };
    editor.on('selectionUpdate', onSelectionUpdate);
    editor.on('transaction', onTransaction);

    const onPointerUp = () => {
      dismissedRef.current = false;
      requestAnimationFrame(updateToolbarPosition);
    };
    const onScrollOrResize = () => {
      if (visible) updateToolbarPosition();
      setLinkCard(null);
    };

    const dom = editor.view.dom;
    dom.addEventListener('mouseup', onPointerUp);
    dom.addEventListener('touchend', onPointerUp);
    window.addEventListener('scroll', onScrollOrResize, true);
    window.addEventListener('resize', onScrollOrResize);

    return () => {
      editor.off('selectionUpdate', onSelectionUpdate);
      editor.off('transaction', onTransaction);
      dom.removeEventListener('mouseup', onPointerUp);
      dom.removeEventListener('touchend', onPointerUp);
      window.removeEventListener('scroll', onScrollOrResize, true);
      window.removeEventListener('resize', onScrollOrResize);
    };
  }, [editor, updateToolbarPosition, visible]);

  // Listen for Cmd/Ctrl+K custom event from Edit1Shortcuts
  useEffect(() => {
    if (!editable) return;
    const dom = editor.view.dom;
    const onOpenLink = () => {
      const { from, to, empty } = editor.state.selection;
      if (empty && !editor.isActive('link')) return;
      dismissedRef.current = false;
      const currentHref = (editor.getAttributes('link').href as string | undefined) ?? '';
      setLinkDraft(currentHref);
      setLinkError(null);
      try {
        const start = editor.view.coordsAtPos(from);
        const end = editor.view.coordsAtPos(to);
        const midX = (start.left + end.left) / 2;
        const topY = Math.min(start.top, end.top);
        const below = topY < 60;
        setCoords({
          left: Math.max(180, Math.min(window.innerWidth - 180, midX)),
          top: below ? Math.max(start.bottom, end.bottom) + 8 : topY - 8,
          below,
        });
      } catch {
        /* keep existing coords */
      }
      setVisible(true);
      setOpenPopover('link');
      requestAnimationFrame(() => linkInputRef.current?.focus());
    };
    dom.addEventListener('edit1:open-link', onOpenLink);
    return () => dom.removeEventListener('edit1:open-link', onOpenLink);
  }, [editor, editable]);

  // Click handling on links: read-only opens in new tab; editable shows hover/action card
  useEffect(() => {
    const dom = editor.view.dom;
    const onClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      const anchor = target?.closest('a[href]') as HTMLAnchorElement | null;
      if (!anchor) {
        setLinkCard(null);
        return;
      }
      const href = anchor.getAttribute('href') ?? '';
      if (!editable) {
        e.preventDefault();
        if (isSafeLinkHref(href)) {
          window.open(href, '_blank', 'noopener,noreferrer');
        }
        return;
      }
      e.preventDefault();
      const rect = anchor.getBoundingClientRect();
      let pos = editor.state.selection.from;
      try {
        const coordsPos = editor.view.posAtCoords({ left: e.clientX, top: e.clientY });
        if (coordsPos) pos = coordsPos.pos;
      } catch {
        /* fallback to current selection */
      }
      setLinkCard({
        href,
        top: rect.bottom + 6,
        left: Math.max(12, Math.min(window.innerWidth - 340, rect.left)),
        pos,
      });
    };
    dom.addEventListener('click', onClick);
    return () => dom.removeEventListener('click', onClick);
  }, [editor, editable]);

  // Escape & click-away
  useEffect(() => {
    if (!visible && !linkCard) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (openPopover) {
        e.preventDefault();
        setOpenPopover(null);
        editor.commands.focus();
        return;
      }
      if (linkCard) {
        e.preventDefault();
        setLinkCard(null);
        return;
      }
      if (visible) {
        e.preventDefault();
        dismissedRef.current = true;
        setVisible(false);
        editor.commands.focus();
      }
    };
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (toolbarRef.current?.contains(target)) return;
      if (linkCardRef.current?.contains(target)) return;
      setLinkCard(null);
      if (!editor.view.dom.contains(target)) {
        setVisible(false);
        setOpenPopover(null);
      } else {
        setOpenPopover(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('mousedown', onMouseDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('mousedown', onMouseDown);
    };
  }, [visible, openPopover, linkCard, editor]);

  function openLinkPopover() {
    if (openPopover === 'link') {
      setOpenPopover(null);
      return;
    }
    const currentHref = (editor.getAttributes('link').href as string | undefined) ?? '';
    setLinkDraft(currentHref);
    setLinkError(null);
    setOpenPopover('link');
    requestAnimationFrame(() => linkInputRef.current?.focus());
  }

  function applyLink(e: React.FormEvent) {
    e.preventDefault();
    const res = normalizeLinkInput(linkDraft);
    if (!res.ok) {
      setLinkError(res.error);
      return;
    }
    editor
      .chain()
      .focus()
      .extendMarkRange('link')
      .setLink({ href: res.href })
      .run();
    setLinkError(null);
    setOpenPopover(null);
  }

  function removeLink() {
    editor.chain().focus().extendMarkRange('link').unsetLink().run();
    setLinkDraft('');
    setLinkError(null);
    setOpenPopover(null);
  }

  function handleCommentClick() {
    const { from, to, empty } = editor.state.selection;
    const $from = editor.state.doc.resolve(from);
    const $to = editor.state.doc.resolve(to);
    const topLevelStartIndex = $from.depth >= 1 ? $from.index(0) : -1;
    const topLevelEndIndex = $to.depth >= 1 ? $to.index(0) : -1;
    const rawText = empty ? '' : editor.state.doc.textBetween(from, to, ' ');
    const quote = normalizeAnchorQuote(rawText);
    if (!quote || topLevelStartIndex < 0 || topLevelStartIndex !== topLevelEndIndex) return;
    setVisible(false);
    setOpenPopover(null);
    window.dispatchEvent(
      new CustomEvent('jotbury:start-anchor-comment', {
        detail: { quote },
      }),
    );
  }

  function handleAskAiClick() {
    editor.view.dom.dispatchEvent(new CustomEvent('jotbury:ask-ai'));
    setVisible(false);
    setOpenPopover(null);
    setTimeout(() => {
      const input = document.querySelector<HTMLTextAreaElement>('.ask-ai-panel .ask-ai-input');
      input?.focus();
    }, 60);
  }

  function handleImageClick() {
    // The picture goes after the selection, never over it.
    editor.commands.setTextSelection(editor.state.selection.to);
    setVisible(false);
    setOpenPopover(null);
    editor.view.dom.dispatchEvent(new CustomEvent('jotbury:pick-image'));
  }

  // The toolbar is centred on the selection; pull it back when its real width would leave the window.
  useLayoutEffect(() => {
    const el = toolbarRef.current;
    if (!el) return;
    const half = el.offsetWidth / 2 + 8;
    // Stay off the sidebar too, as long as the writing column is wide enough to hold the toolbar.
    const column = editor.view.dom.getBoundingClientRect().left;
    const min = column + 2 * half < window.innerWidth ? column + half - 8 : half;
    el.style.left = `${Math.max(min, Math.min(window.innerWidth - half, coords.left))}px`;

    // Its open menu stands below the button, above it where the window ends, and where neither has room it is pushed up.
    const menu = el.querySelector<HTMLElement>('.edit1-popover');
    if (!menu) return;
    const button = menu.parentElement!.getBoundingClientRect();
    const { height } = menu.getBoundingClientRect();
    const above = button.top - 6 - height;
    const lowest = window.innerHeight - 8 - height;
    const top = button.bottom + 6 <= lowest ? button.bottom + 6 : above >= 8 ? above : Math.max(8, lowest);
    menu.style.top = `${top - button.top}px`;
  });

  if (!editable) return null;

  const activeColor = canonicalTextColor(editor.getAttributes('textStyle').color);
  const activeHighlight = canonicalHighlightColor(editor.getAttributes('highlight').color);
  const activeLinkHref = (editor.getAttributes('link').href as string | undefined) ?? null;
  const hasCommentButton = typeof document !== 'undefined' && Boolean(document.querySelector('.page-comments-toggle'));

  const sel = editor.state.selection;
  const $selFrom = editor.state.doc.resolve(sel.from);
  const $selTo = editor.state.doc.resolve(sel.to);
  const canAnchorComment = isValidAnchorSelection({
    empty: sel.empty,
    topLevelStartIndex: $selFrom.depth >= 1 ? $selFrom.index(0) : -1,
    topLevelEndIndex: $selTo.depth >= 1 ? $selTo.index(0) : -1,
    text: sel.empty ? '' : editor.state.doc.textBetween(sel.from, sel.to, ' '),
  });

  return (
    <>
      {visible && (
        <div
          ref={toolbarRef}
          className="edit1-bubble"
          role="toolbar"
          aria-label="Text formatting"
          style={{
            top: coords.top,
            left: coords.left,
            transform: coords.below ? 'translate(-50%, 0)' : 'translate(-50%, -100%)',
          }}
        >
          {!guest && !aiOff && (
            <>
              <button
                type="button"
                className="edit1-bubble-btn"
                title="Ask AI about selection"
                aria-label="Ask AI"
                onMouseDown={(e) => e.preventDefault()}
                onClick={handleAskAiClick}
              >
                Ask AI
              </button>
              <span className="edit1-bubble-sep" aria-hidden="true" />
            </>
          )}

          <div className="edit1-anchor-wrap">
            <button
              type="button"
              className="edit1-bubble-btn"
              aria-haspopup="menu"
              aria-expanded={openPopover === 'turnInto'}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setOpenPopover((p) => (p === 'turnInto' ? null : 'turnInto'))}
            >
              <span>{currentBlockLabel(editor)}</span>
              <span aria-hidden="true">▾</span>
            </button>
            {openPopover === 'turnInto' && (
              <div className="edit1-popover edit1-turninto-menu" role="menu" aria-label="Turn into">
                {TURN_INTO_ITEMS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    role="menuitem"
                    className={`edit1-turninto-item ${isTurnIntoActive(editor, opt) ? 'active' : ''}`}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      editor.chain().focus().command(turnInto(opt.id)).run();
                      setOpenPopover(null);
                    }}
                  >
                    <span>{opt.label}</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          <span className="edit1-bubble-sep" aria-hidden="true" />

          <button
            type="button"
            className={`edit1-bubble-btn ${editor.isActive('bold') ? 'active' : ''}`}
            title="Bold (Cmd+B)"
            aria-label="Bold"
            aria-pressed={editor.isActive('bold')}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => editor.chain().focus().toggleBold().run()}
          >
            <strong>B</strong>
          </button>
          <button
            type="button"
            className={`edit1-bubble-btn ${editor.isActive('italic') ? 'active' : ''}`}
            title="Italic (Cmd+I)"
            aria-label="Italic"
            aria-pressed={editor.isActive('italic')}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => editor.chain().focus().toggleItalic().run()}
          >
            <em>I</em>
          </button>
          <button
            type="button"
            className={`edit1-bubble-btn ${editor.isActive('underline') ? 'active' : ''}`}
            title="Underline (Cmd+U)"
            aria-label="Underline"
            aria-pressed={editor.isActive('underline')}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => editor.chain().focus().toggleUnderline().run()}
          >
            <span style={{ textDecoration: 'underline' }}>U</span>
          </button>
          <button
            type="button"
            className={`edit1-bubble-btn ${editor.isActive('strike') ? 'active' : ''}`}
            title="Strikethrough (Cmd+Shift+S)"
            aria-label="Strikethrough"
            aria-pressed={editor.isActive('strike')}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => editor.chain().focus().toggleStrike().run()}
          >
            <span style={{ textDecoration: 'line-through' }}>S</span>
          </button>
          <button
            type="button"
            className={`edit1-bubble-btn ${editor.isActive('code') ? 'active' : ''}`}
            title="Inline code (Cmd+E)"
            aria-label="Inline code"
            aria-pressed={editor.isActive('code')}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => editor.chain().focus().toggleCode().run()}
          >
            <code>{'</>'}</code>
          </button>

          <div className="edit1-anchor-wrap">
            <button
              type="button"
              className={`edit1-bubble-btn ${editor.isActive('link') ? 'active' : ''}`}
              title="Link (Cmd+K)"
              aria-label="Link"
              aria-expanded={openPopover === 'link'}
              onMouseDown={(e) => e.preventDefault()}
              onClick={openLinkPopover}
            >
              Link
            </button>
            {openPopover === 'link' && (
              <div className="edit1-popover edit1-link-popover" role="dialog" aria-label="Edit link">
                <form className="edit1-link-form" onSubmit={applyLink}>
                  <input
                    ref={linkInputRef}
                    type="text"
                    className="edit1-link-input"
                    value={linkDraft}
                    onChange={(e) => {
                      setLinkDraft(e.target.value);
                      if (linkError) setLinkError(null);
                    }}
                    placeholder="Paste or type a URL (https://…)"
                    aria-label="Link URL"
                  />
                  {linkError && (
                    <p className="edit1-link-error" role="alert">
                      {linkError}
                    </p>
                  )}
                  <div className="edit1-link-actions">
                    <button type="submit" className="edit1-link-primary">
                      Apply
                    </button>
                    {activeLinkHref && isSafeLinkHref(activeLinkHref) && (
                      <button
                        type="button"
                        className="edit1-link-secondary"
                        onClick={() => window.open(activeLinkHref, '_blank', 'noopener,noreferrer')}
                      >
                        Open
                      </button>
                    )}
                    {editor.isActive('link') && (
                      <button
                        type="button"
                        className="edit1-link-secondary"
                        onClick={removeLink}
                      >
                        Remove
                      </button>
                    )}
                  </div>
                </form>
              </div>
            )}
          </div>

          <div className="edit1-anchor-wrap">
            <button
              type="button"
              className={`edit1-bubble-btn ${activeColor || activeHighlight ? 'active' : ''}`}
              title="Text & highlight color"
              aria-label="Text and highlight color"
              aria-expanded={openPopover === 'color'}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setOpenPopover((p) => (p === 'color' ? null : 'color'))}
            >
              <span
                className={`edit1-color-sample${activeColor ? ` wc-text-${activeColor}` : ''}${activeHighlight ? ` wc-bg-${activeHighlight}` : ''}`}
              >
                A
              </span>
              <span aria-hidden="true">▾</span>
            </button>
            {openPopover === 'color' && (
              <div className="edit1-popover edit1-color-popover" role="dialog" aria-label="Color palette">
                <div className="edit1-color-section-label">Text color</div>
                <div className="edit1-color-grid">
                  {COLOR_SWATCHES.map((swatch) => {
                    const isDefault = swatch.name === 'default';
                    const isActive = isDefault ? !activeColor : activeColor === swatch.name;
                    return (
                      <button
                        key={swatch.name}
                        type="button"
                        className={`edit1-swatch${isDefault ? '' : ` wc-text-${swatch.name}`}${isActive ? ' active' : ''}`}
                        title={isDefault ? 'Default text color' : swatch.label}
                        aria-label={isDefault ? 'Default text color' : `${swatch.label} text`}
                        aria-pressed={isActive}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => {
                          if (isDefault) editor.chain().focus().unsetColor().run();
                          else editor.chain().focus().setColor(swatch.name).run();
                          setOpenPopover(null);
                        }}
                      >
                        A
                      </button>
                    );
                  })}
                </div>

                <div className="edit1-color-section-label">Highlight</div>
                <div className="edit1-color-grid">
                  {COLOR_SWATCHES.map((swatch) => {
                    const isDefault = swatch.name === 'default';
                    const isActive = isDefault ? !activeHighlight : activeHighlight === swatch.name;
                    return (
                      <button
                        key={swatch.name}
                        type="button"
                        className={`edit1-swatch${isDefault ? '' : ` wc-bg-${swatch.name}`}${isActive ? ' active' : ''}`}
                        title={isDefault ? 'Default background' : `${swatch.label} background`}
                        aria-label={isDefault ? 'Default background' : `${swatch.label} background`}
                        aria-pressed={isActive}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => {
                          if (isDefault) editor.chain().focus().unsetHighlight().run();
                          else editor.chain().focus().setHighlight({ color: swatch.name }).run();
                          setOpenPopover(null);
                        }}
                      >
                        {isDefault ? '∅' : ''}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          <span className="edit1-bubble-sep" aria-hidden="true" />

          {(
            [
              ['H2', 'H2', editor.isActive('heading', { level: 2 }), () => editor.chain().focus().toggleHeading({ level: 2 }).run()],
              ['• List', '• List', editor.isActive('bulletList'), () => editor.chain().focus().toggleBulletList().run()],
              ['1. List', '1. List', editor.isActive('orderedList'), () => editor.chain().focus().toggleOrderedList().run()],
              ['Code block', 'Code', editor.isActive('codeBlock'), () => editor.chain().focus().toggleCodeBlock().run()],
            ] as const
          ).map(([name, text, active, run]) => (
            <button
              key={name}
              type="button"
              className={`edit1-bubble-btn ${active ? 'active' : ''}`}
              aria-label={name}
              aria-pressed={active}
              onMouseDown={(e) => e.preventDefault()}
              onClick={run}
            >
              {text}
            </button>
          ))}
          {!guest && (
            <button
              type="button"
              className="edit1-bubble-btn"
              aria-label="Image"
              onMouseDown={(e) => e.preventDefault()}
              onClick={handleImageClick}
            >
              Image
            </button>
          )}

          {hasCommentButton && (
            <span className="edit1-bubble-sep" aria-hidden="true" />
          )}

          {hasCommentButton && (
            <button
              type="button"
              className="edit1-bubble-btn"
              disabled={!canAnchorComment}
              title={
                canAnchorComment
                  ? 'Comment on selection'
                  : 'Select 1–300 characters in a single block to comment'
              }
              aria-label="Comment"
              onMouseDown={(e) => e.preventDefault()}
              onClick={handleCommentClick}
            >
              Comment
            </button>
          )}

        </div>
      )}

      {linkCard && (
        <div
          ref={linkCardRef}
          className="edit1-link-card"
          role="dialog"
          aria-label="Link actions"
          style={{ top: linkCard.top, left: linkCard.left }}
        >
          <span className="edit1-link-card-url" title={linkCard.href}>
            {linkCard.href}
          </span>
          {isSafeLinkHref(linkCard.href) && (
            <button
              type="button"
              className="edit1-link-secondary"
              onClick={() => {
                window.open(linkCard.href, '_blank', 'noopener,noreferrer');
                setLinkCard(null);
              }}
            >
              Open
            </button>
          )}
          <button
            type="button"
            className="edit1-link-secondary"
            onClick={() => {
              const pos = linkCard.pos;
              setLinkCard(null);
              editor.chain().focus().setTextSelection(pos).extendMarkRange('link').run();
              editor.view.dom.dispatchEvent(new CustomEvent('edit1:open-link'));
            }}
          >
            Edit
          </button>
          <button
            type="button"
            className="edit1-link-secondary"
            onClick={() => {
              const pos = linkCard.pos;
              setLinkCard(null);
              editor.chain().focus().setTextSelection(pos).extendMarkRange('link').unsetLink().run();
            }}
          >
            Remove
          </button>
        </div>
      )}
    </>
  );
}
