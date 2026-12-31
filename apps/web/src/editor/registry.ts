import type { AnyExtension } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import TableRow from '@tiptap/extension-table-row';
import TableHeader from '@tiptap/extension-table-header';
import TableCell from '@tiptap/extension-table-cell';
import { Image } from '../extensions/image.ts';
import { TaskList, TaskItem } from '../extensions/todo.tsx';
import { Toggle, ToggleSummary, ToggleContent } from '../extensions/toggle.tsx';
import { PageLink } from '../extensions/page-link.tsx';
import { LineSwitches } from '../extensions/turn-into.ts';
import edit1 from './streams/edit1.ts';
import edit2 from './streams/edit2.tsx';
import blocks from './streams/blocks.tsx';
import collab from './streams/collab.ts';
import ai from './streams/ai.tsx';
import data from './streams/data.tsx';
import type { EditorStreamModule } from './streams/types.ts';
import { Storable } from './storable.ts';
import { Table } from './table.ts';
import { TooLarge } from './too-large.ts';

// Order matters: later extensions can override earlier ones, and slash items appear in this order.
const STREAMS: EditorStreamModule[] = [edit1, edit2, blocks, collab, ai, data];

export const streamExtensions = STREAMS.flatMap((s) => s.extensions);
export const streamOverlays = STREAMS.flatMap((s) => s.overlays);
export const streamSlashItems = STREAMS.flatMap((s) => s.slashItems);

/**
 * Every extension that decides what a page's document can hold, each once. The page editor and the public page use this
 * list, and apps/api/test/collab-editor-schema.test.ts builds the same schema from it to prove that the server accepts
 * what the editor makes: a node, mark or attribute added here that the server does not store fails that test.
 * `live`: Yjs owns undo while a page is edited live, so the editor's own history is off.
 */
export function documentExtensions(live: boolean): AnyExtension[] {
  return [
    StarterKit.configure({
      heading: { levels: [1, 2, 3, 4] },
      codeBlock: false, // the one with colours is in edit1 (and the callout is in edit2)
      ...(live ? { history: false } : {}),
    }),
    LineSwitches,
    Image.configure({ allowBase64: false }),
    TaskList,
    TaskItem,
    Toggle,
    ToggleSummary,
    ToggleContent,
    Table.configure({ resizable: false }),
    TableRow,
    TableHeader,
    TableCell,
    PageLink,
    ...streamExtensions,
    Storable,
    TooLarge,
  ];
}
