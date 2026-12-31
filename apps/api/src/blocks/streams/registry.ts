import edit1 from './edit1.ts';
import edit2 from './edit2.ts';
import blocks from './blocks.ts';
import collab from './collab.ts';
import ai from './ai.ts';
import data from './data.ts';
import type { DocStreamSanitizers } from './types.ts';

const ALL: DocStreamSanitizers[] = [edit1, edit2, blocks, collab, ai, data];

export const STREAM_NODE_SANITIZERS: DocStreamSanitizers['nodes'] = Object.assign({}, ...ALL.map((s) => s.nodes));
export const STREAM_MARK_SANITIZERS: DocStreamSanitizers['marks'] = Object.assign({}, ...ALL.map((s) => s.marks));
