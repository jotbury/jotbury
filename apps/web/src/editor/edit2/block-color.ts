import { Extension } from '@tiptap/core';
import { COLORABLE_BLOCKS, normalizeBlockColor } from '@jotbury/shared';

export const BLOCK_COLOR_TYPES: string[] = [...COLORABLE_BLOCKS];

export const BlockColor = Extension.create({
  name: 'blockColor',

  addGlobalAttributes() {
    return [
      {
        types: BLOCK_COLOR_TYPES,
        attributes: {
          blockColor: {
            default: null,
            parseHTML: (element: HTMLElement) => {
              const text = element.getAttribute('data-block-text');
              const background = element.getAttribute('data-block-bg');
              return normalizeBlockColor({ text, background });
            },
            renderHTML: (attributes: Record<string, unknown>) => {
              const val = normalizeBlockColor(attributes.blockColor);
              if (!val) return {};
              const out: Record<string, string> = {};
              if (val.text) out['data-block-text'] = val.text;
              if (val.background) out['data-block-bg'] = val.background;
              return out;
            },
          },
        },
      },
    ];
  },

  addKeyboardShortcuts() {
    return {
      Tab: () => {
        if (this.editor.isActive('listItem')) {
          return this.editor.commands.sinkListItem('listItem');
        }
        return false;
      },
      'Shift-Tab': () => {
        if (this.editor.isActive('listItem')) {
          return this.editor.commands.liftListItem('listItem');
        }
        return false;
      },
    };
  },
});
