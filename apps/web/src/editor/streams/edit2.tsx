import type { Editor } from '@tiptap/core';
import type { EditorStreamModule } from './types.ts';
import { BlockColor } from '../edit2/block-color.ts';
import { CalloutOptions } from '../edit2/callout-options.tsx';
import { Column, ColumnList } from '../edit2/columns.tsx';
import { TableOfContents } from '../edit2/table-of-contents.tsx';
import { ToggleHeading } from '../edit2/toggle-heading.ts';
import { MentionExtension } from '../edit2/mention.tsx';
import { PastedBlocks } from '../../pasted-html.ts';
import { Edit2Overlay } from '../edit2/BlockHandleOverlay.tsx';
import { insertBlock } from '../../extensions/insert-block.ts';
import { HeadingIcon } from '../../icons.tsx';

function ColumnsIcon({ count }: { count: number }) {
  return (
    <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <rect x="3" y="4" width="14" height="12" rx="2" />
      {Array.from({ length: count - 1 }, (_, i) => {
        const x = 3 + ((i + 1) * 14) / count;
        return <path key={i} d={`M${x} 4v12`} />;
      })}
    </svg>
  );
}

function TocIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <path d="M4 6h12M6 10h10M8 14h8" />
    </svg>
  );
}

// Owned by the "edit2" build stream. Add this stream's extensions, overlays and slash items here only.
const stream: EditorStreamModule = {
  extensions: [
    BlockColor,
    CalloutOptions,
    ColumnList,
    Column,
    TableOfContents,
    ToggleHeading,
    MentionExtension,
    PastedBlocks,
  ],
  overlays: [Edit2Overlay],
  slashItems: [
    ...([1, 2, 3] as const).map((level) => ({
      id: `toggleHeading${level}`,
      section: 'Basic blocks' as const,
      label: `Toggle heading ${level}`,
      keywords: ['toggle', 'collapse', 'collapsible', 'heading', `h${level}`, 'foldable'],
      icon: <HeadingIcon level={level} />,
      run: (e: Editor) => e.chain().focus().setToggleHeading({ level }).run(),
    })),
    {
      id: 'columns2',
      section: 'Advanced blocks',
      label: '2 columns',
      keywords: ['columns', '2 columns', 'two columns', 'layout', 'split'],
      icon: <ColumnsIcon count={2} />,
      run: (e) => e.chain().focus().insertColumns(2).run(),
    },
    {
      id: 'columns3',
      section: 'Advanced blocks',
      label: '3 columns',
      keywords: ['columns', '3 columns', 'three columns', 'layout'],
      icon: <ColumnsIcon count={3} />,
      run: (e) => e.chain().focus().insertColumns(3).run(),
    },
    {
      id: 'tableOfContents',
      section: 'Advanced blocks',
      label: 'Table of contents',
      keywords: ['toc', 'table of contents', 'outline', 'headings', 'contents'],
      icon: <TocIcon />,
      run: (e) => e.chain().focus().command(insertBlock({ type: 'tableOfContents' })).run(),
    },
  ],
};

export default stream;
