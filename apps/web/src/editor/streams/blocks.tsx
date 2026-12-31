import type { EditorStreamModule } from './types.ts';
import {
  AudioNode,
  BookmarkNode,
  EmbedNode,
  FileBlockNode,
  FileDropPasteExtension,
  MathBlockNode,
  MathInlineNode,
  VideoNode,
} from '../blocks/extensions.ts';
import { BlocksOverlay } from '../blocks/BlocksOverlay.tsx';
import { dispatchS4Command } from '../blocks/bus.ts';
import { CodeIcon, ImageIcon, PageIcon, PageLinkIcon } from '../../icons.tsx';

// Owned by the "blocks" build stream. Add this stream's extensions, overlays and slash items here only.
const stream: EditorStreamModule = {
  extensions: [
    VideoNode,
    AudioNode,
    FileBlockNode,
    BookmarkNode,
    EmbedNode,
    MathInlineNode,
    MathBlockNode,
    FileDropPasteExtension,
  ],
  overlays: [BlocksOverlay],
  slashItems: [
    {
      id: 'video',
      section: 'Media',
      label: 'Video',
      keywords: ['video', 'mp4', 'webm', 'mov', 'movie'],
      icon: <ImageIcon />,
      run: (e) => dispatchS4Command(e, { type: 'upload', kind: 'video' }),
    },
    {
      id: 'audio',
      section: 'Media',
      label: 'Audio',
      keywords: ['audio', 'mp3', 'wav', 'ogg', 'flac', 'm4a', 'sound'],
      icon: <ImageIcon />,
      run: (e) => dispatchS4Command(e, { type: 'upload', kind: 'audio' }),
    },
    {
      id: 'fileBlock',
      section: 'Media',
      label: 'File',
      keywords: ['file', 'upload', 'pdf', 'zip', 'attachment', 'document'],
      icon: <PageIcon />,
      run: (e) => dispatchS4Command(e, { type: 'upload', kind: 'file' }),
    },
    {
      id: 'bookmark',
      section: 'Embeds',
      label: 'Bookmark',
      keywords: ['bookmark', 'link', 'preview', 'url'],
      icon: <PageLinkIcon />,
      run: (e) => dispatchS4Command(e, { type: 'bookmark' }),
    },
    {
      id: 'embed',
      section: 'Embeds',
      label: 'Embed',
      keywords: ['embed', 'youtube', 'vimeo', 'figma', 'loom', 'spotify', 'maps'],
      icon: <PageLinkIcon />,
      run: (e) => dispatchS4Command(e, { type: 'embed' }),
    },
    {
      id: 'equation',
      section: 'Advanced blocks',
      label: 'Equation',
      keywords: ['equation', 'math', 'katex', 'latex', 'formula'],
      icon: <CodeIcon />,
      run: (e) => dispatchS4Command(e, { type: 'equation' }),
    },
  ],
};

export default stream;
