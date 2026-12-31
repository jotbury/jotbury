import { Extension, Node, mergeAttributes, nodeInputRule } from '@tiptap/core';
import { Plugin } from '@tiptap/pm/state';
import { ReactNodeViewRenderer } from '@tiptap/react';
import { dispatchS4Files } from './bus.ts';
import { AudioNodeView, FileBlockNodeView, VideoNodeView } from './MediaNodeViews.tsx';
import { BookmarkNodeView } from './BookmarkNodeView.tsx';
import { EmbedNodeView } from './EmbedNodeView.tsx';
import { MathBlockNodeView, MathInlineNodeView } from './MathNodeViews.tsx';

function makeMediaExtension(
  name: 'video' | 'audio' | 'fileBlock',
  tag: string,
  component: typeof VideoNodeView,
) {
  return Node.create({
    name,
    group: 'block',
    atom: true,
    draggable: true,

    addAttributes() {
      return {
        fileId: {
          default: null,
          parseHTML: (el: HTMLElement) => el.getAttribute('data-file-id'),
        },
        caption: {
          default: '',
          parseHTML: (el: HTMLElement) => el.getAttribute('data-caption') ?? '',
        },
      };
    },

    parseHTML() {
      return [{ tag: `${tag}[data-file-id]` }];
    },

    renderHTML({ node, HTMLAttributes }) {
      return [
        tag,
        mergeAttributes(
          {
            'data-file-id': node.attrs.fileId ?? null,
            'data-caption': node.attrs.caption ?? '',
          },
          HTMLAttributes,
        ),
      ];
    },

    addNodeView() {
      return ReactNodeViewRenderer(component);
    },
  });
}

export const VideoNode = makeMediaExtension('video', 'div', VideoNodeView).extend({
  parseHTML() {
    return [{ tag: 'div[data-s4-video]' }];
  },
  renderHTML({ node, HTMLAttributes }) {
    return [
      'div',
      mergeAttributes(
        {
          'data-s4-video': '1',
          'data-file-id': node.attrs.fileId ?? null,
          'data-caption': node.attrs.caption ?? '',
        },
        HTMLAttributes,
      ),
    ];
  },
});

export const AudioNode = makeMediaExtension('audio', 'div', AudioNodeView).extend({
  parseHTML() {
    return [{ tag: 'div[data-s4-audio]' }];
  },
  renderHTML({ node, HTMLAttributes }) {
    return [
      'div',
      mergeAttributes(
        {
          'data-s4-audio': '1',
          'data-file-id': node.attrs.fileId ?? null,
          'data-caption': node.attrs.caption ?? '',
        },
        HTMLAttributes,
      ),
    ];
  },
});

export const FileBlockNode = makeMediaExtension('fileBlock', 'div', FileBlockNodeView).extend({
  parseHTML() {
    return [{ tag: 'div[data-s4-file]' }];
  },
  renderHTML({ node, HTMLAttributes }) {
    return [
      'div',
      mergeAttributes(
        {
          'data-s4-file': '1',
          'data-file-id': node.attrs.fileId ?? null,
          'data-caption': node.attrs.caption ?? '',
        },
        HTMLAttributes,
      ),
    ];
  },
});

export const BookmarkNode = Node.create({
  name: 'bookmark',
  group: 'block',
  atom: true,
  draggable: true,

  addAttributes() {
    return {
      url: { default: '' },
      title: { default: '' },
      description: { default: '' },
      image: { default: '' },
      siteName: { default: '' },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-s4-bookmark]' }];
  },

  renderHTML({ node, HTMLAttributes }) {
    return [
      'div',
      mergeAttributes({ 'data-s4-bookmark': '1', 'data-url': node.attrs.url ?? '' }, HTMLAttributes),
    ];
  },

  addNodeView() {
    return ReactNodeViewRenderer(BookmarkNodeView);
  },
});

export const EmbedNode = Node.create({
  name: 'embed',
  group: 'block',
  atom: true,
  draggable: true,

  addAttributes() {
    return {
      url: { default: '' },
      provider: { default: '' },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-s4-embed]' }];
  },

  renderHTML({ node, HTMLAttributes }) {
    return [
      'div',
      mergeAttributes(
        {
          'data-s4-embed': '1',
          'data-url': node.attrs.url ?? '',
          'data-provider': node.attrs.provider ?? '',
        },
        HTMLAttributes,
      ),
    ];
  },

  addNodeView() {
    return ReactNodeViewRenderer(EmbedNodeView);
  },
});

export const MathInlineNode = Node.create({
  name: 'mathInline',
  group: 'inline',
  inline: true,
  atom: true,

  addAttributes() {
    return {
      latex: { default: '' },
    };
  },

  parseHTML() {
    return [{ tag: 'span[data-s4-math-inline]' }];
  },

  renderHTML({ node, HTMLAttributes }) {
    return [
      'span',
      mergeAttributes({ 'data-s4-math-inline': '1', 'data-latex': node.attrs.latex ?? '' }, HTMLAttributes),
    ];
  },

  addInputRules() {
    return [
      nodeInputRule({
        find: /\$([^$\n]+)\$$/,
        type: this.type,
        getAttributes: (match) => ({ latex: (match[1] ?? '').trim().slice(0, 2000) }),
      }),
    ];
  },

  addNodeView() {
    return ReactNodeViewRenderer(MathInlineNodeView);
  },
});

export const MathBlockNode = Node.create({
  name: 'mathBlock',
  group: 'block',
  atom: true,
  draggable: true,

  addAttributes() {
    return {
      latex: { default: '' },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-s4-math-block]' }];
  },

  renderHTML({ node, HTMLAttributes }) {
    return [
      'div',
      mergeAttributes({ 'data-s4-math-block': '1', 'data-latex': node.attrs.latex ?? '' }, HTMLAttributes),
    ];
  },

  addNodeView() {
    return ReactNodeViewRenderer(MathBlockNodeView);
  },
});

function isImageOrHeic(file: File): boolean {
  return file.type.startsWith('image/') || /\.(heic|heif)$/i.test(file.name);
}

export const FileDropPasteExtension = Extension.create({
  name: 's4FileDropPaste',

  addProseMirrorPlugins() {
    return [
      new Plugin({
        props: {
          handlePaste: (_view, event) => {
            const list = event.clipboardData?.files;
            if (!list || list.length === 0) return false;
            const nonImages = Array.from(list).filter((f) => !isImageOrHeic(f));
            if (nonImages.length === 0) return false;
            dispatchS4Files(this.editor, nonImages);
            return true;
          },
          handleDrop: (_view, event) => {
            const list = event.dataTransfer?.files;
            if (!list || list.length === 0) return false;
            const nonImages = Array.from(list).filter((f) => !isImageOrHeic(f));
            if (nonImages.length === 0) return false;
            dispatchS4Files(this.editor, nonImages);
            return true;
          },
        },
      }),
    ];
  },
});
