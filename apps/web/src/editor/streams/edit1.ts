import { Extension } from '@tiptap/core';
import Link from '@tiptap/extension-link';
import Placeholder from '@tiptap/extension-placeholder';
import Underline from '@tiptap/extension-underline';
import { LowlightCodeBlock } from '../../extensions/code-block-lowlight.ts';
import { BubbleToolbar } from '../edit1/BubbleToolbar.tsx';
import { isSafeLinkHref } from '@jotbury/shared';
import { NamedColor, NamedHighlight, NamedTextStyle } from '../edit1/named-colors.ts';
import type { EditorStreamModule } from './types.ts';

const Edit1Shortcuts = Extension.create({
  name: 'edit1Shortcuts',
  addKeyboardShortcuts() {
    return {
      'Mod-k': () => {
        if (!this.editor.isEditable) return false;
        this.editor.view.dom.dispatchEvent(new CustomEvent('edit1:open-link'));
        return true;
      },
      'Mod-Shift-h': () => {
        if (this.editor.isActive('highlight')) {
          return this.editor.chain().focus().unsetHighlight().run();
        }
        return this.editor.chain().focus().setHighlight({ color: 'yellow' }).run();
      },
      'Mod-Shift-s': () => this.editor.chain().focus().toggleStrike().run(),
      'Mod-e': () => this.editor.chain().focus().toggleCode().run(),
      'Mod-u': () => this.editor.chain().focus().toggleUnderline().run(),
    };
  },
});

// Owned by the "edit1" build stream. Add this stream's extensions, overlays and slash items here only.
const stream: EditorStreamModule = {
  extensions: [
    Underline,
    NamedTextStyle,
    NamedColor,
    NamedHighlight,
    Link.configure({
      autolink: true,
      linkOnPaste: true,
      openOnClick: false,
      protocols: ['http', 'https', 'mailto'],
      validate: (href) => isSafeLinkHref(href),
      HTMLAttributes: {
        rel: 'noopener noreferrer nofollow',
        target: '_blank',
      },
    }),
    LowlightCodeBlock,
    Placeholder.configure({
      placeholder: ({ node }) => {
        if (node.type.name === 'heading') {
          const level = typeof node.attrs.level === 'number' ? node.attrs.level : 1;
          return `Heading ${level}`;
        }
        if (node.type.name === 'paragraph') {
          return "Type '/' for commands";
        }
        return '';
      },
      showOnlyWhenEditable: true,
      showOnlyCurrent: true,
    }),
    Edit1Shortcuts,
  ],
  overlays: [BubbleToolbar],
  slashItems: [],
};

export default stream;
