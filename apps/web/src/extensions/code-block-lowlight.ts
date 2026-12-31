import CodeBlockLowlight from '@tiptap/extension-code-block-lowlight';
import { ReactNodeViewRenderer } from '@tiptap/react';
import { lowlight } from 'lowlight';
import { CodeBlockView } from '../editor/edit1/CodeBlockView.tsx';
import { turnInto } from './turn-into.ts';

export const LowlightCodeBlock = CodeBlockLowlight.extend({
  addCommands() {
    return {
      ...this.parent?.(),
      // As "Turn into" does it: a mention or a formula in the line is written out, the editor's own command drops it.
      toggleCodeBlock: () => (props) =>
        turnInto(props.state.selection.$from.parent.type.name === this.name ? 'paragraph' : 'codeBlock')(props),
    };
  },
  addNodeView() {
    return ReactNodeViewRenderer(CodeBlockView);
  },
}).configure({
  lowlight,
  defaultLanguage: null,
});
