import { Node, mergeAttributes } from '@tiptap/core';

// Vendored replacement for @tiptap/extension-callout (offline build). A callout is a
// highlighted note box: a fixed icon + inline text. Single-line for v1 (the common
// case); multi-block callouts are a later enhancement.

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    callout: {
      setCallout: () => ReturnType;
    };
  }
}

export const Callout = Node.create({
  name: 'callout',
  // Legal block node so JSON inserts (AI output, paste, stored docs) keep it instead of flattening.
  group: 'block',
  content: 'inline*',
  defining: true,
  addOptions() {
    return { HTMLAttributes: {} };
  },
  parseHTML() {
    return [
      {
        tag: 'div[data-type="callout"]',
        // Without the icon, which is an attribute and not text.
        contentElement: (box: HTMLElement) => box.querySelector<HTMLElement>('.callout-content') ?? box,
      },
    ];
  },
  renderHTML({ HTMLAttributes }) {
    return [
      'div',
      mergeAttributes(HTMLAttributes, { 'data-type': 'callout', class: 'callout' }),
      ['span', { class: 'callout-icon', 'aria-hidden': 'true' }, '💡'],
      // Content hole `0` is required so ProseMirror renders inline* children inside .callout-content.
      ['span', { class: 'callout-content' }, 0],
    ];
  },
  addCommands() {
    return {
      setCallout:
        () =>
        ({ commands }) =>
          // Transform the current block into a callout (its inline content moves in),
          // so a slash-menu selection replaces the line rather than adding a stray node.
          commands.setNode(this.name),
    };
  },
});
