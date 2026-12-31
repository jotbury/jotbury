import { type EditorStreamModule } from './types.ts';
import { CollabOverlay } from '../collab/CollabOverlay.tsx';

// Owned by the "collab" build stream. Add this stream's extensions, overlays and slash items here only.
const stream: EditorStreamModule = {
  extensions: [],
  overlays: [CollabOverlay],
  slashItems: [],
};
export default stream;
