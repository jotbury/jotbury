import type { Editor } from '@tiptap/core';
import type { UploadedFileKind } from '../../api.ts';

export type S4SlashCommand =
  | { type: 'upload'; kind: UploadedFileKind }
  | { type: 'bookmark' }
  | { type: 'embed' }
  | { type: 'equation' };

export interface BlocksOverlayHandlers {
  onCommand: (cmd: S4SlashCommand) => void;
  onFilesDroppedOrPasted: (files: File[]) => void;
}

const registry = new WeakMap<Editor, BlocksOverlayHandlers>();

export function registerBlocksOverlay(editor: Editor, handlers: BlocksOverlayHandlers): () => void {
  registry.set(editor, handlers);
  return () => {
    if (registry.get(editor) === handlers) {
      registry.delete(editor);
    }
  };
}

export function dispatchS4Command(editor: Editor, cmd: S4SlashCommand): void {
  registry.get(editor)?.onCommand(cmd);
}

export function dispatchS4Files(editor: Editor, files: File[]): void {
  registry.get(editor)?.onFilesDroppedOrPasted(files);
}
