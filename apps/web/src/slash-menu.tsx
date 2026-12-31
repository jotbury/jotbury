import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Editor } from '@tiptap/core';
import { INLINE_ATOM, shouldCloseSlashOnSpace, slashItemAllowed, slashItemMatches, slashQuery } from '@jotbury/shared';
import { aiAllowed } from './ai-off.ts';
import { streamSlashItems } from './editor/registry.ts';
import { insertBlock } from './extensions/insert-block.ts';
import {
  BulletListIcon,
  CalloutIcon,
  CodeIcon,
  DividerIcon,
  HeadingIcon,
  ImageIcon,
  NumberedListIcon,
  PageIcon,
  PageLinkIcon,
  QuoteIcon,
  SparkleIcon,
  TableIcon,
  TextIcon,
  TodoIcon,
  ToggleIcon,
} from './icons.tsx';

export type SlashSection = 'Suggested' | 'Basic blocks' | 'Inline' | 'Advanced blocks' | 'Media' | 'Embeds' | 'Database';

const SECTION_ORDER: SlashSection[] = ['Suggested', 'Basic blocks', 'Inline', 'Advanced blocks', 'Media', 'Embeds', 'Database'];

export interface SlashItem {
  id: string;
  section: SlashSection;
  label: string;
  keywords: string[];
  hint?: string;
  icon: ReactNode;
  /** It works on the text of the page: where nothing is written yet it is left out. */
  needsText?: boolean;
  run: (editor: Editor) => void;
}

const BASE_SLASH_ITEMS: SlashItem[] = [
  {
    id: 'askAi',
    section: 'Suggested',
    label: 'Ask AI',
    keywords: ['ai', 'ask', 'write', 'generate', 'assistant'],
    icon: <SparkleIcon />,
    run: () => {},
  },
  {
    id: 'paragraph',
    section: 'Basic blocks',
    label: 'Text',
    keywords: ['text', 'paragraph', 'plain'],
    icon: <TextIcon />,
    run: (e) => e.chain().focus().setParagraph().run(),
  },
  {
    id: 'heading1',
    section: 'Basic blocks',
    label: 'Heading 1',
    keywords: ['h1', 'heading', 'title'],
    hint: '#',
    icon: <HeadingIcon level={1} />,
    run: (e) => e.chain().focus().toggleHeading({ level: 1 }).run(),
  },
  {
    id: 'heading2',
    section: 'Basic blocks',
    label: 'Heading 2',
    keywords: ['h2', 'heading'],
    hint: '##',
    icon: <HeadingIcon level={2} />,
    run: (e) => e.chain().focus().toggleHeading({ level: 2 }).run(),
  },
  {
    id: 'heading3',
    section: 'Basic blocks',
    label: 'Heading 3',
    keywords: ['h3', 'heading'],
    hint: '###',
    icon: <HeadingIcon level={3} />,
    run: (e) => e.chain().focus().toggleHeading({ level: 3 }).run(),
  },
  {
    id: 'heading4',
    section: 'Basic blocks',
    label: 'Heading 4',
    keywords: ['h4', 'heading'],
    hint: '####',
    icon: <HeadingIcon level={4} />,
    run: (e) => e.chain().focus().toggleHeading({ level: 4 }).run(),
  },
  {
    id: 'bulletList',
    section: 'Basic blocks',
    label: 'Bulleted list',
    keywords: ['bullet', 'unordered', 'list', 'ul'],
    hint: '-',
    icon: <BulletListIcon />,
    run: (e) => e.chain().focus().toggleBulletList().run(),
  },
  {
    id: 'orderedList',
    section: 'Basic blocks',
    label: 'Numbered list',
    keywords: ['numbered', 'ordered', 'list', 'ol'],
    hint: '1.',
    icon: <NumberedListIcon />,
    run: (e) => e.chain().focus().toggleOrderedList().run(),
  },
  {
    id: 'taskList',
    section: 'Basic blocks',
    label: 'To-do list',
    keywords: ['todo', 'task', 'checkbox', 'checklist'],
    icon: <TodoIcon />,
    run: (e) => e.chain().focus().setTaskList().run(),
  },
  {
    id: 'toggle',
    section: 'Basic blocks',
    label: 'Toggle list',
    keywords: ['toggle', 'collapse', 'details'],
    icon: <ToggleIcon />,
    run: (e) => e.chain().focus().setToggle().run(),
  },
  {
    id: 'page',
    section: 'Basic blocks',
    label: 'Page',
    keywords: ['page', 'subpage', 'sub-page', 'new'],
    icon: <PageIcon />,
    run: () => {},
  },
  {
    id: 'callout',
    section: 'Basic blocks',
    label: 'Callout',
    keywords: ['callout', 'note', 'highlight'],
    icon: <CalloutIcon />,
    run: (e) => e.chain().focus().setCallout().run(),
  },
  {
    id: 'blockquote',
    section: 'Basic blocks',
    label: 'Quote',
    keywords: ['quote', 'blockquote'],
    hint: '>',
    icon: <QuoteIcon />,
    run: (e) => e.chain().focus().toggleBlockquote().run(),
  },
  {
    id: 'table',
    section: 'Basic blocks',
    label: 'Table',
    keywords: ['table', 'grid', 'rows', 'columns'],
    icon: <TableIcon />,
    run: (e) => e.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(),
  },
  {
    id: 'horizontalRule',
    section: 'Basic blocks',
    label: 'Divider',
    keywords: ['divider', 'rule', 'line', 'hr'],
    hint: '---',
    icon: <DividerIcon />,
    run: (e) => e.chain().focus().command(insertBlock({ type: 'horizontalRule' })).run(),
  },
  {
    id: 'pageLink',
    section: 'Basic blocks',
    label: 'Link to page',
    keywords: ['link', 'page', 'mention', 'reference'],
    icon: <PageLinkIcon />,
    run: () => {},
  },
  {
    id: 'image',
    section: 'Media',
    label: 'Image',
    keywords: ['image', 'picture', 'photo', 'upload'],
    icon: <ImageIcon />,
    run: () => {},
  },
  {
    id: 'codeBlock',
    section: 'Media',
    label: 'Code',
    keywords: ['code', 'codeblock', 'pre'],
    hint: '```',
    icon: <CodeIcon />,
    run: (e) => e.chain().focus().toggleCodeBlock().run(),
  },
];

// Streams add their own entries in editor/streams/*.ts; they are appended here.
export const SLASH_ITEMS: SlashItem[] = [...BASE_SLASH_ITEMS, ...streamSlashItems];

export interface SlashState {
  query: string;
  /** The entries that match the query and can do something here. */
  items: SlashItem[];
  from: number;
  to: number;
  coords: { top: number; bottom: number; left: number };
}

export function getSlashState(editor: Editor, guest = false, linksRefused = guest, aiOff = false): SlashState | null {
  const { selection } = editor.state;
  if (!selection.empty) return null;
  const $pos = selection.$from;
  const parent = $pos.parent;
  if (parent.type.name !== 'paragraph') return null;
  const typed = slashQuery(parent.textBetween(0, $pos.parentOffset, undefined, INLINE_ATOM));
  if (!typed) return null;
  const { query } = typed;
  // The "/" and the query are no text of the page: they go when an entry is chosen.
  const hasText = editor.getText().trim() !== parent.textBetween($pos.parentOffset - typed.length, $pos.parentOffset).trim();
  const items = SLASH_ITEMS.filter(
    (i) => slashItemAllowed(i.id, guest, linksRefused) && aiAllowed(i.id, aiOff) && (hasText || !i.needsText) && slashItemMatches(i.label, i.keywords, query),
  );
  if (shouldCloseSlashOnSpace(query, items.length > 0)) return null;
  const coords = editor.view.coordsAtPos(selection.from);
  return {
    query,
    items,
    // Only the "/" and the query: picking an item deletes this range, and the rest of the line must stay.
    from: selection.from - typed.length,
    to: selection.from,
    coords: { top: coords.top, bottom: coords.bottom, left: coords.left },
  };
}

export function createEmptyNode(id: string, schema: unknown): unknown {
  const n = (
    schema as {
      nodes: Record<
        string,
        {
          create: (a?: unknown, c?: unknown) => unknown;
          createAndFill: (a?: unknown, c?: unknown) => unknown;
        }
      >;
    }
  ).nodes;
  switch (id) {
    case 'paragraph':
      return n.paragraph.create();
    case 'heading1':
      return n.heading.create({ level: 1 });
    case 'heading2':
      return n.heading.create({ level: 2 });
    case 'heading3':
      return n.heading.create({ level: 3 });
    case 'heading4':
      return n.heading.create({ level: 4 });
    case 'bulletList':
      return n.bulletList.createAndFill();
    case 'orderedList':
      return n.orderedList.createAndFill();
    case 'taskList': {
      const item = n.taskItem.createAndFill(null, n.text.create(''));
      return item ? n.taskList.createAndFill(null, [item]) : null;
    }
    case 'toggle': {
      const summary = n.toggleSummary.create();
      const content = n.toggleContent.createAndFill();
      return content ? n.toggle.createAndFill(null, [summary, content]) : null;
    }
    case 'blockquote':
      return n.blockquote.createAndFill();
    case 'callout':
      return n.callout.create();
    case 'table': {
      const makeCell = (cellType: { createAndFill: (a?: unknown, c?: unknown) => unknown }) =>
        cellType.createAndFill(null, n.paragraph.create());
      const headerRow = n.tableRow.createAndFill(null, [
        makeCell(n.tableHeader),
        makeCell(n.tableHeader),
        makeCell(n.tableHeader),
      ]);
      const bodyRow1 = n.tableRow.createAndFill(null, [
        makeCell(n.tableCell),
        makeCell(n.tableCell),
        makeCell(n.tableCell),
      ]);
      const bodyRow2 = n.tableRow.createAndFill(null, [
        makeCell(n.tableCell),
        makeCell(n.tableCell),
        makeCell(n.tableCell),
      ]);
      return headerRow && bodyRow1 && bodyRow2
        ? n.table.createAndFill(null, [headerRow, bodyRow1, bodyRow2])
        : null;
    }
    case 'codeBlock':
      return n.codeBlock.create();
    case 'horizontalRule':
      return n.horizontalRule.create();
    default:
      return n.paragraph.create();
  }
}

export function SlashMenu({
  query,
  items,
  coords,
  onSelect,
  onClose,
}: {
  query: string;
  items: SlashItem[];
  coords: { top: number; bottom: number; left: number };
  onSelect: (item: SlashItem) => void;
  onClose: () => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(0);
  const [pos, setPos] = useState({ top: coords.bottom + 4, left: coords.left });

  const { flatItems, sections } = useMemo(() => {
    const grouped: { section: SlashSection; items: { item: SlashItem; index: number }[] }[] = [];
    const flat: SlashItem[] = [];
    for (const section of SECTION_ORDER) {
      const inSection = items.filter((i) => i.section === section);
      if (inSection.length === 0) continue;
      grouped.push({
        section,
        items: inSection.map((item) => {
          const index = flat.length;
          flat.push(item);
          return { item, index };
        }),
      });
    }
    return { flatItems: flat, sections: grouped };
  }, [items]);

  useEffect(() => setActive(0), [query]);

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const pad = 8;
    let left = coords.left;
    if (left + rect.width > window.innerWidth - pad) {
      left = Math.max(pad, window.innerWidth - rect.width - pad);
    }
    if (left < pad) left = pad;

    let top = coords.bottom + 4;
    if (top + rect.height > window.innerHeight - pad) {
      const above = coords.top - 4 - rect.height;
      top = above >= pad ? above : Math.max(pad, window.innerHeight - rect.height - pad);
    }
    setPos({ top, left });
  }, [coords, flatItems.length]);

  useEffect(() => {
    const activeEl = listRef.current?.querySelector<HTMLElement>('.slash-item.active');
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [active, query]);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if (flatItems.length === 0) return;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        setActive((a) => (a + 1) % flatItems.length);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        setActive((a) => (a - 1 + flatItems.length) % flatItems.length);
      } else if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        e.stopPropagation();
        if (flatItems[active]) onSelect(flatItems[active]);
      }
    }
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [flatItems, active, onSelect, onClose]);

  return (
    <div
      ref={menuRef}
      className="slash-menu"
      style={{ position: 'fixed', top: pos.top, left: pos.left }}
      role="menu"
      aria-label="Insert block"
    >
      <div ref={listRef} className="slash-menu-list">
        {sections.length === 0 ? (
          <div className="slash-empty">No results</div>
        ) : (
          sections.map((group, groupIdx) => (
            <div
              key={group.section}
              className={`slash-section${groupIdx > 0 ? ' slash-section-bordered' : ''}`}
            >
              <div className="slash-section-title">{group.section}</div>
              {group.items.map(({ item, index }) => (
                <button
                  key={item.id}
                  type="button"
                  className={`slash-item${index === active ? ' active' : ''}`}
                  role="menuitem"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    onSelect(item);
                  }}
                  onMouseEnter={() => setActive(index)}
                >
                  <span className="slash-item-icon" aria-hidden="true">
                    {item.icon}
                  </span>
                  <span className="slash-item-label">{item.label}</span>
                  {item.hint && <span className="slash-item-hint">{item.hint}</span>}
                </button>
              ))}
            </div>
          ))
        )}
      </div>
      <div className="slash-footer">
        <button
          type="button"
          className="slash-footer-close"
          onMouseDown={(e) => {
            e.preventDefault();
            onClose();
          }}
        >
          Close menu
        </button>
        <span className="slash-footer-esc">esc</span>
      </div>
    </div>
  );
}
