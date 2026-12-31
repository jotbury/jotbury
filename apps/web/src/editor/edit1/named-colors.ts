import Color from '@tiptap/extension-color';
import Highlight from '@tiptap/extension-highlight';
import TextStyle from '@tiptap/extension-text-style';
import { canonicalHighlightColor, canonicalTextColor } from '@jotbury/shared';
import './colors.css';

// Text colour and highlight are stored as a NAME (gray, brown, ... red) and drawn by CSS classes
// (colors.css, theme tokens, light and dark). No style attribute is ever written, and a pasted
// style="color:..." is not read, so the editor only produces marks the server sanitiser and the
// collab validator accept (packages/shared/src/editor-format.ts is the shared rule).

export const NamedTextStyle = TextStyle.extend({
  parseHTML() {
    return [{ tag: 'span[data-wc-text]' }];
  },
});

export const NamedColor = Color.extend({
  addGlobalAttributes() {
    return [
      {
        types: this.options.types,
        attributes: {
          color: {
            default: null,
            parseHTML: (element: HTMLElement) => canonicalTextColor(element.getAttribute('data-wc-text')),
            renderHTML: (attributes: Record<string, unknown>) => {
              const name = canonicalTextColor(attributes.color);
              return name ? { class: `wc-text-${name}`, 'data-wc-text': name } : {};
            },
          },
        },
      },
    ];
  },
});

export const NamedHighlight = Highlight.extend({
  addAttributes() {
    return {
      color: {
        default: null,
        parseHTML: (element: HTMLElement) => canonicalHighlightColor(element.getAttribute('data-wc-bg')),
        renderHTML: (attributes: Record<string, unknown>) => {
          const name = canonicalHighlightColor(attributes.color);
          return name ? { class: `wc-bg-${name}`, 'data-wc-bg': name } : {};
        },
      },
    };
  },
  parseHTML() {
    return [{ tag: 'mark[data-wc-bg]' }];
  },
  // The stock ==text== rule and Mod-Shift-h would make a highlight with no colour, which the server drops.
  addInputRules() {
    return [];
  },
  addPasteRules() {
    return [];
  },
  addKeyboardShortcuts() {
    return {};
  },
});
