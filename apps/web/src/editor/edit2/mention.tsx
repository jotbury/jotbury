import { forwardRef, useContext, useEffect, useImperativeHandle, useMemo, useState } from 'react';
import Mention from '@tiptap/extension-mention';
import {
  NodeViewWrapper,
  ReactNodeViewRenderer,
  ReactRenderer,
  type NodeViewProps,
} from '@tiptap/react';
import type { SuggestionProps, SuggestionKeyDownProps } from '@tiptap/suggestion';
import type { WorkspaceMemberItem } from '../../api.ts';
import { PageIndexContext, type PageIndexEntry } from '../../extensions/page-link.tsx';

export type MentionKind = 'user' | 'page' | 'date';

export interface MentionAttrs {
  kind: MentionKind;
  id: string;
  label: string;
}

// Live store populated by Edit2Overlay so MentionChip and @ suggestion popup
// always resolve current workspace members and pages without touching Editor.tsx.
let storeMembers: WorkspaceMemberItem[] = [];
let storePages: PageIndexEntry[] = [];
const listeners = new Set<() => void>();

export function setEdit2MentionData(data: {
  members?: WorkspaceMemberItem[];
  pages?: PageIndexEntry[];
}) {
  if (data.members !== undefined) storeMembers = data.members;
  if (data.pages !== undefined) storePages = data.pages;
  for (const fn of listeners) fn();
}

function useMentionStore() {
  const [, setTick] = useState(0);
  useEffect(() => {
    const bump = () => setTick((t) => t + 1);
    listeners.add(bump);
    return () => {
      listeners.delete(bump);
    };
  }, []);
  return { members: storeMembers, pages: storePages };
}

function toIsoDate(offsetDays: number): string {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

interface MentionOption {
  kind: MentionKind;
  id: string;
  label: string;
  sublabel?: string;
}

function buildMentionOptions(query: string, members: WorkspaceMemberItem[], pages: PageIndexEntry[]): MentionOption[] {
  const q = query.trim().toLowerCase();
  const out: MentionOption[] = [];

  for (const m of members) {
    if (!q || m.user.name.toLowerCase().includes(q) || m.user.email.toLowerCase().includes(q)) {
      out.push({ kind: 'user', id: m.userId, label: m.user.name, sublabel: m.role });
    }
    if (out.length >= 8) break;
  }

  let pageCount = 0;
  for (const p of pages) {
    const title = (p.title ?? '').trim() || 'Untitled';
    if (!q || title.toLowerCase().includes(q)) {
      out.push({ kind: 'page', id: p.id, label: title, sublabel: 'Page' });
      pageCount++;
    }
    if (pageCount >= 8) break;
  }

  const presetDates: Array<{ label: string; id: string }> = [
    { label: 'Today', id: toIsoDate(0) },
    { label: 'Tomorrow', id: toIsoDate(1) },
    { label: 'Yesterday', id: toIsoDate(-1) },
  ];
  for (const d of presetDates) {
    if (!q || d.label.toLowerCase().includes(q) || d.id.includes(q)) {
      out.push({ kind: 'date', id: d.id, label: d.label, sublabel: d.id });
    }
  }

  if (/^\d{4}-\d{2}-\d{2}$/.test(query.trim())) {
    const iso = query.trim();
    const [y, m, day] = iso.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, day));
    if (dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === day) {
      if (!out.some((o) => o.kind === 'date' && o.id === iso)) {
        out.push({ kind: 'date', id: iso, label: iso, sublabel: 'Date' });
      }
    }
  }

  return out.slice(0, 18);
}

interface SuggestionListHandle {
  onKeyDown: (props: SuggestionKeyDownProps) => boolean;
}

const MentionSuggestionList = forwardRef<SuggestionListHandle, SuggestionProps<MentionOption>>(
  function MentionSuggestionList(props, ref) {
    const [selectedIndex, setSelectedIndex] = useState(0);
    // Read from the store, not from props.items: people who arrive while the menu is open appear in it.
    const { members, pages } = useMentionStore();
    const items = useMemo(() => buildMentionOptions(props.query, members, pages), [props.query, members, pages]);

    useEffect(() => {
      setSelectedIndex(0);
    }, [items]);

    function selectItem(index: number) {
      const item = items[index];
      if (!item) return;
      props.command({ kind: item.kind, id: item.id, label: item.label });
    }

    useImperativeHandle(ref, () => ({
      onKeyDown: ({ event }) => {
        if (event.key === 'ArrowUp') {
          setSelectedIndex((i) => (i - 1 + Math.max(items.length, 1)) % Math.max(items.length, 1));
          return true;
        }
        if (event.key === 'ArrowDown') {
          setSelectedIndex((i) => (i + 1) % Math.max(items.length, 1));
          return true;
        }
        if (event.key === 'Enter') {
          selectItem(selectedIndex);
          return true;
        }
        return false;
      },
    }));

    return (
      <div className="edit2-mention-menu" role="listbox" aria-label="Mention suggestions">
        {items.length === 0 ? (
          <div className="edit2-mention-empty">No matches</div>
        ) : (
          items.map((item, idx) => (
            <button
              key={`${item.kind}-${item.id}`}
              type="button"
              role="option"
              aria-selected={idx === selectedIndex}
              className={`edit2-mention-item${idx === selectedIndex ? ' active' : ''}`}
              onMouseDown={(e) => {
                e.preventDefault();
                selectItem(idx);
              }}
            >
              <span className="edit2-mention-item-icon" aria-hidden="true">
                {item.kind === 'user' ? '@' : item.kind === 'page' ? '📄' : '📅'}
              </span>
              <span className="edit2-mention-item-label">{item.label}</span>
              {item.sublabel && <span className="edit2-mention-item-sub">{item.sublabel}</span>}
            </button>
          ))
        )}
      </div>
    );
  },
);

function MentionChip({ node, selected }: NodeViewProps) {
  const pageCtx = useContext(PageIndexContext);
  const { members } = useMentionStore();

  const kind = (node.attrs.kind as MentionKind) || 'user';
  const id = typeof node.attrs.id === 'string' ? node.attrs.id : '';
  const storedLabel = typeof node.attrs.label === 'string' ? node.attrs.label : '';

  let display = storedLabel;
  if (kind === 'user') {
    const found = members.find((m) => m.userId === id);
    if (found) display = found.user.name;
  } else if (kind === 'page') {
    const entry = id ? pageCtx.get(id) : undefined;
    if (entry) display = entry.title?.trim() || 'Untitled';
  }
  if (!display) display = (kind === 'date' && id) || 'Mention'; // the id of a person or a page tells a reader nothing

  const isClickablePage = kind === 'page' && !pageCtx.readOnly && Boolean(id);

  return (
    <NodeViewWrapper
      as="span"
      className={`edit2-mention-chip edit2-mention-${kind}${selected ? ' is-selected' : ''}${
        isClickablePage ? ' is-clickable' : ''
      }`}
      contentEditable={false}
      onClick={() => {
        if (isClickablePage) pageCtx.open(id);
      }}
      role={isClickablePage ? 'button' : undefined}
      tabIndex={isClickablePage ? 0 : undefined}
      onKeyDown={(e: React.KeyboardEvent) => {
        if (isClickablePage && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault();
          pageCtx.open(id);
        }
      }}
    >
      <span className="edit2-mention-prefix" aria-hidden="true">
        {kind === 'user' ? '@' : kind === 'page' ? '📄 ' : '📅 '}
      </span>
      <span>{display}</span>
    </NodeViewWrapper>
  );
}

export const MentionExtension = Mention.extend({
  addAttributes() {
    return {
      kind: {
        default: 'user',
        parseHTML: (el: HTMLElement) => el.getAttribute('data-mention-kind') || 'user',
        renderHTML: (attrs: Record<string, unknown>) => ({
          'data-mention-kind': String(attrs.kind ?? 'user'),
        }),
      },
      id: {
        default: '',
        parseHTML: (el: HTMLElement) => el.getAttribute('data-mention-id') || '',
        renderHTML: (attrs: Record<string, unknown>) => ({
          'data-mention-id': String(attrs.id ?? ''),
        }),
      },
      label: {
        default: '',
        parseHTML: (el: HTMLElement) => el.getAttribute('data-mention-label') || '',
        renderHTML: (attrs: Record<string, unknown>) => ({
          'data-mention-label': String(attrs.label ?? ''),
        }),
      },
    };
  },

  addNodeView() {
    return ReactNodeViewRenderer(MentionChip);
  },
}).configure({
  suggestion: {
    char: '@',
    allow: ({ editor }) => !editor.storage.storable.linksRefused,
    command: ({ editor, range, props }) => {
      editor
        .chain()
        .focus()
        .insertContentAt(range, [
          { type: 'mention', attrs: props },
          { type: 'text', text: ' ' },
        ])
        .run();
    },
    render: () => {
      let component: ReactRenderer<SuggestionListHandle> | null = null;
      let popup: HTMLDivElement | null = null;

      function positionPopup(rect: DOMRect | null | undefined) {
        if (!popup || !rect) return;
        const left = Math.min(rect.left, window.innerWidth - 280);
        const top = Math.min(rect.bottom + 6, window.innerHeight - 260);
        popup.style.left = `${Math.max(8, left)}px`;
        popup.style.top = `${Math.max(8, top)}px`;
      }

      return {
        onStart: (props) => {
          component = new ReactRenderer(MentionSuggestionList, {
            props,
            editor: props.editor,
          });
          popup = document.createElement('div');
          popup.className = 'edit2-mention-popup';
          popup.appendChild(component.element);
          document.body.appendChild(popup);
          positionPopup(props.clientRect?.());
        },
        onUpdate: (props) => {
          component?.updateProps(props);
          positionPopup(props.clientRect?.());
        },
        onKeyDown: (props) => {
          if (props.event.key === 'Escape') {
            popup?.remove();
            popup = null;
            component?.destroy();
            component = null;
            return true;
          }
          return component?.ref?.onKeyDown(props) ?? false;
        },
        onExit: () => {
          popup?.remove();
          popup = null;
          component?.destroy();
          component = null;
        },
      };
    },
  },
});
