export type BlockType =
  | 'text' | 'heading_1' | 'heading_2' | 'heading_3'
  | 'bullet_list' | 'numbered_list' | 'todo' | 'toggle'
  | 'quote' | 'callout' | 'divider' | 'code' | 'image' | 'file'
  | 'table' | 'equation' | 'embed' | 'database' | 'column_list' | 'column'
  | 'synced_block';

export interface Block {
  id: string;
  parentId: string | null;
  prevId: string | null;
  nextId: string | null;
  type: BlockType;
  props?: Record<string, unknown>;
}

export type Blocks = Record<string, Block>;

function clone(blocks: Blocks): Blocks {
  const out: Blocks = {};
  for (const k of Object.keys(blocks)) out[k] = { ...blocks[k] };
  return out;
}

function headOf(blocks: Blocks, parentId: string | null): string | null {
  for (const k of Object.keys(blocks)) {
    const bl = blocks[k];
    if (bl.parentId === parentId && bl.prevId === null) return k;
  }
  return null;
}

/** Child block ids of `parentId` (null = top level) in list order. */
export function orderedChildren(blocks: Blocks, parentId: string | null): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  let cur = headOf(blocks, parentId);
  while (cur) {
    if (seen.has(cur)) break; // cycle guard
    seen.add(cur);
    out.push(cur);
    cur = blocks[cur].nextId;
  }
  return out;
}

/** Insert `block` as the new head of `parentId`'s list. Returns a new map. */
export function insertAtHead(blocks: Blocks, block: Block, parentId: string | null): Blocks {
  const m = clone(blocks);
  const head = headOf(m, parentId);
  const nb: Block = { ...block, parentId, prevId: null, nextId: head };
  m[nb.id] = nb;
  if (head) m[head].prevId = nb.id;
  return m;
}

/** Insert `block` immediately after `afterId` (inherits its parent). Returns a new map. */
export function insertAfter(blocks: Blocks, block: Block, afterId: string): Blocks {
  const m = clone(blocks);
  const after = m[afterId];
  if (!after) throw new Error('insertAfter: unknown block ' + afterId);
  const nb: Block = { ...block, parentId: after.parentId, prevId: afterId, nextId: after.nextId };
  m[nb.id] = nb;
  after.nextId = nb.id;
  if (nb.nextId) m[nb.nextId].prevId = nb.id;
  return m;
}

/** Remove `id`, relinking its neighbours. Returns a new map. */
export function removeBlock(blocks: Blocks, id: string): Blocks {
  const m = clone(blocks);
  const bl = m[id];
  if (!bl) throw new Error('removeBlock: unknown block ' + id);
  if (bl.prevId) m[bl.prevId].nextId = bl.nextId;
  if (bl.nextId) m[bl.nextId].prevId = bl.prevId;
  delete m[id];
  return m;
}

/** Move `id` to after `afterId` (or to the head of its parent when afterId is null). */
export function moveBlock(blocks: Blocks, id: string, afterId: string | null): Blocks {
  const bl = blocks[id];
  if (!bl) throw new Error('moveBlock: unknown block ' + id);
  let m = removeBlock(blocks, id);
  m = afterId === null ? insertAtHead(m, bl, bl.parentId) : insertAfter(m, bl, afterId);
  return m;
}

/** True if every parent group is a well-formed, fully-linked list (no orphans, cycles, or broken pointers). */
export function isConsistent(blocks: Blocks): boolean {
  const parents = new Set<string | null>();
  for (const k of Object.keys(blocks)) parents.add(blocks[k].parentId);
  for (const p of parents) {
    const ids = orderedChildren(blocks, p);
    const expected = Object.keys(blocks).filter((k) => blocks[k].parentId === p);
    if (ids.length !== expected.length) return false;
    for (const id of ids) {
      const bl = blocks[id];
      if (bl.prevId && blocks[bl.prevId]?.nextId !== id) return false;
      if (bl.nextId && blocks[bl.nextId]?.prevId !== id) return false;
    }
  }
  return true;
}
