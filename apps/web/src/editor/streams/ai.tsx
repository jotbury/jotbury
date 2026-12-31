import { SparkleIcon } from '../../icons.tsx';
import { SelectionAi } from '../ai/SelectionAi.tsx';
import type { EditorStreamModule } from './types.ts';

// Owned by the "ai" build stream. Add this stream's extensions, overlays and slash items here only.
const stream: EditorStreamModule = {
  extensions: [],
  overlays: [SelectionAi],
  slashItems: [
    {
      id: 'ai-improve',
      section: 'Suggested',
      label: 'Improve writing',
      keywords: ['ai', 'improve', 'rewrite', 'polish'],
      icon: <SparkleIcon />,
      needsText: true,
      run: () => {
        window.dispatchEvent(new CustomEvent('jotbury:selection-ai-action', { detail: { action: 'improve' } }));
      },
    },
    {
      id: 'ai-fix',
      section: 'Suggested',
      label: 'Fix grammar',
      keywords: ['ai', 'fix', 'grammar', 'spelling'],
      icon: <SparkleIcon />,
      needsText: true,
      run: () => {
        window.dispatchEvent(new CustomEvent('jotbury:selection-ai-action', { detail: { action: 'fix' } }));
      },
    },
    {
      id: 'ai-simplify',
      section: 'Suggested',
      label: 'Simplify text',
      keywords: ['ai', 'simplify', 'plain', 'clear'],
      icon: <SparkleIcon />,
      needsText: true,
      run: () => {
        window.dispatchEvent(new CustomEvent('jotbury:selection-ai-action', { detail: { action: 'simplify' } }));
      },
    },
  ],
};

export default stream;
