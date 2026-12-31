// One module per build stream, so parallel work never edits the same lines of Editor.tsx or slash-menu.tsx.
// A stream exports { extensions, overlays, slashItems }; editor/registry.ts concatenates them in order.
import type { AnyExtension, Editor } from '@tiptap/core';
import type { ComponentType } from 'react';
import type { InsertLater } from '../late-insert.ts';
import type { SlashItem } from '../../slash-menu.tsx';

export interface EditorOverlayProps {
  editor: Editor;
  pageId: string;
  canEdit: boolean;
  /** The guest app's editor: no member data is fetched. */
  guest?: boolean;
  /** For what is put into the text only after a wait: `editor` may not be the one of the page any more by then. */
  insertLater: InsertLater;
}

export interface EditorStreamModule {
  /** Tiptap extensions added to the editor (nodes, marks, plugins). */
  extensions: AnyExtension[];
  /** React components rendered inside the editor wrapper (floating toolbars, handles, panels). */
  overlays: ComponentType<EditorOverlayProps>[];
  /** Extra entries for the "/" menu. */
  slashItems: SlashItem[];
}

export const emptyStream = (): EditorStreamModule => ({ extensions: [], overlays: [], slashItems: [] });
