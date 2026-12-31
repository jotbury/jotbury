import { Node, mergeAttributes } from '@tiptap/core';
import { ReactNodeViewRenderer } from '@tiptap/react';
import {
  IMAGE_LAYOUT_DEFAULT,
  IMAGE_WIDTH_DEFAULT,
  normalizeImageLayout,
  type ImageLayout,
} from '@jotbury/shared';
import { ImageNodeView } from '../ImageNodeView.tsx';
import { insertBlock } from './insert-block.ts';

// Vendored minimal replacement for @tiptap/extension-image (the package cannot
// be installed in the offline build environment). It is STRICTER than the
// stock extension: the node stores ONLY { imageId, alt, width, layout } — there
// is no `src` attribute at all, so a document can never carry an arbitrary URL
// or a data: URI. Rendering is done by the editor's image hydration (src/images.ts),
// which fetches the bytes with the Bearer token and sets an object URL.

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    image: {
      setImage: (attributes: {
        imageId: string;
        alt?: string | null;
        width?: number;
        layout?: ImageLayout;
      }) => ReturnType;
    };
  }
}

export interface ImageOptions {
  // Parity with @tiptap/extension-image; must stay false — base64 embedding is
  // exactly what this design forbids (id-only nodes, Bearer-served files).
  allowBase64: boolean;
  HTMLAttributes: Record<string, unknown>;
}

export const Image = Node.create<ImageOptions>({
  name: 'image',
  group: 'block',
  atom: true,
  draggable: true,

  addOptions() {
    return {
      allowBase64: false,
      HTMLAttributes: {},
    };
  },

  addAttributes() {
    return {
      imageId: {
        default: null,
        parseHTML: (element: HTMLElement) => element.getAttribute('data-image-id'),
        renderHTML: () => ({}),
      },
      alt: {
        default: null,
        parseHTML: (element: HTMLElement) => element.getAttribute('alt'),
        renderHTML: () => ({}),
      },
      width: {
        default: IMAGE_WIDTH_DEFAULT,
        parseHTML: (element: HTMLElement) => {
          const raw = element.getAttribute('data-width');
          const parsed = raw === null ? undefined : Number(raw);
          return normalizeImageLayout({ width: parsed }).width;
        },
        renderHTML: (attributes: Record<string, unknown>) => ({
          'data-width': String(normalizeImageLayout({ width: attributes.width }).width),
        }),
      },
      layout: {
        default: IMAGE_LAYOUT_DEFAULT,
        parseHTML: (element: HTMLElement) =>
          normalizeImageLayout({ layout: element.getAttribute('data-layout') }).layout,
        renderHTML: (attributes: Record<string, unknown>) => ({
          'data-layout': normalizeImageLayout({ layout: attributes.layout }).layout,
        }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'img[data-image-id]' }];
  },

  renderHTML({ node, HTMLAttributes }) {
    const { width, layout } = normalizeImageLayout(node.attrs);
    return [
      'img',
      mergeAttributes(
        {
          'data-image-id': node.attrs.imageId ?? null,
          alt: node.attrs.alt ?? null,
          'data-width': String(width),
          'data-layout': layout,
        },
        HTMLAttributes,
      ),
    ];
  },

  addNodeView() {
    return ReactNodeViewRenderer(ImageNodeView);
  },

  addCommands() {
    return {
      setImage:
        (attributes) =>
        ({ commands }) => {
          const { width, layout } = normalizeImageLayout(attributes);
          return commands.command(
            insertBlock({
              type: this.name,
              attrs: { imageId: attributes.imageId, alt: attributes.alt ?? null, width, layout },
            }),
          );
        },
    };
  },
});
