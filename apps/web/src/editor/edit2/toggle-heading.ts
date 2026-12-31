import { Extension } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import type { Node as PmNode } from '@tiptap/pm/model';
import { canToggleHeading, toggleHiddenFlags } from '@jotbury/shared';

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    toggleHeadingBlock: {
      /** Turns the block into a heading that collapses the blocks below it (H1 to H3). */
      setToggleHeading: (attrs: { level: 1 | 2 | 3 }) => ReturnType;
    };
  }
}

/**
 * The headings, by their place, that are open or folded on this screen only: whoever may only read a page can open a folded
 * heading too, to read what is below it. Nothing of this is stored, and after loading the page again it is gone.
 */
type OnThisScreen = ReadonlyMap<number, boolean>;

const toggleHeadingKey = new PluginKey<OnThisScreen>('edit2ToggleHeading');

/** The same headings after a change of the page. One that was opened or folded for everybody meanwhile is as it is stored. */
function follow(own: OnThisScreen, before: PmNode, doc: PmNode): OnThisScreen {
  const start = own.size > 0 ? before.content.findDiffStart(doc.content) : null;
  if (start === null) return own;
  const end = before.content.findDiffEnd(doc.content)!;
  const after = new Map<number, boolean>();
  for (const [pos, open] of own) {
    if (pos < start) after.set(pos, open);
    else if (pos >= end.a) after.set(pos + end.b - end.a, open);
    else {
      // Between two changes: a block that nobody touched is still the same object, also when the page arrives anew.
      const heading = before.nodeAt(pos);
      doc.descendants((node, at) => void (node === heading && after.set(at, open)));
    }
  }
  return after;
}

function collectToggleDecorations(doc: PmNode, own: OnThisScreen): Decoration[] {
  const decorations: Decoration[] = [];

  function walkContainer(container: PmNode, basePos: number) {
    let at = basePos;
    const siblings = Array.from({ length: container.childCount }, (_, i) => {
      const child = container.child(i);
      const open = own.get(at) ?? child.attrs.open !== false;
      at += child.nodeSize;
      const level =
        child.type.name === 'heading' && typeof child.attrs.level === 'number' ? child.attrs.level : null;
      return {
        level,
        collapsible: child.attrs.collapsible === true && canToggleHeading(level),
        open,
      };
    });
    const hidden = toggleHiddenFlags(siblings);
    let offset = basePos;

    for (let i = 0; i < container.childCount; i++) {
      const child = container.child(i);
      const pos = offset;
      offset += child.nodeSize;

      const isHeading = child.type.name === 'heading';
      const level = siblings[i].level;

      if (hidden[i]) {
        decorations.push(
          Decoration.node(pos, pos + child.nodeSize, { class: 'edit2-toggle-hidden' }),
        );
        continue;
      }

      if (isHeading && child.attrs.collapsible === true && canToggleHeading(level)) {
        const isOpen = siblings[i].open;
        decorations.push(
          Decoration.node(pos, pos + child.nodeSize, {
            class: 'edit2-toggle-heading',
            'data-open': isOpen ? 'true' : 'false',
          }),
        );
        decorations.push(
          Decoration.widget(
            pos + 1,
            (view) => {
              const btn = document.createElement('button');
              btn.type = 'button';
              btn.className = 'edit2-toggle-heading-btn';
              btn.setAttribute('aria-label', isOpen ? 'Collapse heading' : 'Expand heading');
              btn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
              btn.contentEditable = 'false';
              btn.textContent = isOpen ? '▾' : '▸';
              btn.addEventListener('mousedown', (e) => {
                e.preventDefault();
                e.stopPropagation();
                const current = view.state.doc.nodeAt(pos);
                if (!current || current.type.name !== 'heading') return;
                const tr = view.state.tr.setMeta(toggleHeadingKey, { pos, open: !isOpen });
                // Whoever edits the page opens or folds it for everybody.
                if (view.editable) tr.setNodeMarkup(pos, undefined, { ...current.attrs, open: !isOpen });
                view.dispatch(tr);
              });
              return btn;
            },
            { side: -1, key: `th-${pos}-${isOpen ? 'o' : 'c'}` },
          ),
        );
      } else if (child.type.name === 'columnList') {
        let colOff = pos + 1;
        for (let c = 0; c < child.childCount; c++) {
          const col = child.child(c);
          walkContainer(col, colOff + 1);
          colOff += col.nodeSize;
        }
      }
    }
  }

  walkContainer(doc, 0);
  return decorations;
}

export const ToggleHeading = Extension.create({
  name: 'toggleHeading',

  addGlobalAttributes() {
    return [
      {
        types: ['heading'],
        attributes: {
          collapsible: {
            default: false,
            parseHTML: (el: HTMLElement) => el.getAttribute('data-collapsible') === 'true',
            renderHTML: (attrs: Record<string, unknown>) =>
              attrs.collapsible ? { 'data-collapsible': 'true' } : {},
          },
          open: {
            default: true,
            parseHTML: (el: HTMLElement) => el.getAttribute('data-open') !== 'false',
            renderHTML: (attrs: Record<string, unknown>) =>
              attrs.collapsible ? { 'data-open': attrs.open === false ? 'false' : 'true' } : {},
          },
        },
      },
    ];
  },

  addCommands() {
    return {
      setToggleHeading:
        ({ level }) =>
        ({ chain }) =>
          chain().setHeading({ level }).updateAttributes('heading', { collapsible: true, open: true }).run(),
    };
  },

  addProseMirrorPlugins() {
    return [
      new Plugin<OnThisScreen>({
        key: toggleHeadingKey,
        state: {
          init: () => new Map(),
          apply(tr, own, before, state) {
            const after = tr.docChanged ? follow(own, before.doc, state.doc) : own;
            const turned = tr.getMeta(toggleHeadingKey) as { pos: number; open: boolean } | undefined;
            return turned ? new Map(after).set(turned.pos, turned.open) : after;
          },
        },
        props: {
          decorations(state) {
            return DecorationSet.create(state.doc, collectToggleDecorations(state.doc, toggleHeadingKey.getState(state)!));
          },
        },
      }),
    ];
  },
});
