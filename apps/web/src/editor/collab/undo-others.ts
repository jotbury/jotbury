import type { ContentMatch, Schema } from '@tiptap/pm/model';
import Collaboration from '@tiptap/extension-collaboration';
import { defaultDeleteFilter, defaultProtectedNodes, ySyncPluginKey } from 'y-prosemirror';
import * as Y from 'yjs';

// A change of the page often writes blocks again as new ones. Undoing it takes the new blocks away, and until 2026-12-22 it
// took everything along that other people had written into them since. Now a new block that holds anything of somebody else
// stays, with only that in it: this person's own words go, and stand in the old block, which is back.
// Every part of the live document says which browser wrote it. For somebody alone, all of a new block is their own, so that
// every answer here is the one that y-prosemirror gives by default.

/** A part of the live document that holds other parts. */
type Part = Y.XmlFragment | Y.XmlText;
type Step = Y.UndoManager['undoStack'][number];

/** The blocks that `step` wrote and that stay when it is undone. */
function blocksThatStay(step: Step, doc: Y.Doc, schema: Schema): Set<Y.XmlElement> {
  const transaction = doc._transaction!;
  const isOthers = (item: Y.Item): boolean => item.id.client !== doc.clientID;
  /** The item, or what it is since it was taken away and brought back: a copy, which this person's browser wrote, whoever wrote
   *  the words first. It is cut out of what it has grown together with, and later words may have cut it into several pieces. */
  const piecesOf = (item: Y.Item): Y.Item[] => {
    if (!item.redone) return [item];
    const { client, clock } = item.redone;
    const end = clock + item.length;
    Y.getItemCleanEnd(transaction, doc.store, Y.createID(client, end - 1));
    const pieces: Y.Item[] = [];
    for (let at = clock; at < end; at += pieces.at(-1)!.length) pieces.push(Y.getItemCleanStart(transaction, Y.createID(client, at)));
    return pieces.flatMap(piecesOf);
  };

  const written = new Set<Y.XmlElement>();
  const further: Y.Item[] = [];
  const known = new Map<Part, boolean>();
  Y.iterateDeletedStructs(transaction, step.insertions, (struct) => {
    const [first, ...others] = piecesOf(struct as Y.Item);
    further.push(...others);
    if (!(first.content instanceof Y.ContentType)) return;
    const { type } = first.content;
    if (type instanceof Y.XmlElement) written.add(type);
    // What others wrote in it before it was brought back: only the earlier copies still say that it is theirs.
    for (let old = struct as Y.Item; old.redone; old = Y.getItem(doc.store, old.redone) as Y.Item) {
      for (let item = (old.content as Y.ContentType).type._start; item; item = item.right) {
        if (isOthers(item) && piecesOf(item).some((piece) => !piece.deleted)) known.set(type as Part, true);
      }
    }
  });

  const holdsOthers = (part: Part): boolean => {
    let holds = known.get(part);
    if (holds !== undefined) return holds;
    holds = false;
    for (let item = part._start; item && !holds; item = item.right) {
      if (item.deleted || !item.countable) continue;
      holds = isOthers(item) || (item.content instanceof Y.ContentType && holdsOthers(item.content.type as Part));
    }
    known.set(part, holds);
    return holds;
  };

  const stay = new Set<Y.XmlElement>();
  const keep = (block: Y.XmlElement): void => {
    if (stay.has(block)) return;
    stay.add(block);
    keepWhole(block);
  };
  /** Keeps what a block that is there afterwards cannot do without: the editor takes a list item without its first line, for
   *  example, off the page with all that is in it. */
  const keepWhole = (around: Y.XmlElement): void => {
    const { contentMatch, inlineContent } = schema.nodes[around.nodeName];
    if (inlineContent) return; // A line may hold anything, or nothing.
    const inside = around.toArray() as Y.XmlElement[];
    const goes = new Set(inside.filter((block) => written.has(block) && !holdsOthers(block)));
    const isWhole = (without: Set<Y.XmlElement>): boolean => {
      let match: ContentMatch | null = contentMatch;
      for (const block of inside) if (!without.has(block)) match = match && match.matchType(schema.nodes[block.nodeName]);
      return match?.validEnd === true;
    };
    if (goes.size === 0 || isWhole(goes)) return;
    const gone = new Set<Y.XmlElement>();
    for (const block of goes) {
      if (isWhole(gone.add(block))) continue;
      gone.delete(block);
      keep(block);
    }
  };

  for (const block of written) if (holdsOthers(block)) keep(block);
  for (const around of new Set([...written].map((block) => block.parent))) if (around instanceof Y.XmlElement && !written.has(around)) keepWhole(around);
  // The rows of a table stay equally long: with one cell of a new row or column, the others stay too. A row that goes takes
  // its cells along.
  const cells = [...written].filter((block) => (schema.nodes[block.nodeName].spec.tableRole as string | undefined)?.endsWith('cell'));
  const tableOf = (cell: Y.XmlElement) => cell.parent!.parent;
  const uneven = new Set(cells.filter((cell) => stay.has(cell)).map(tableOf));
  for (const cell of cells) if (uneven.has(tableOf(cell))) keep(cell);
  // Yjs takes away only the first piece of a copy, which is enough where the block goes with all that is in it.
  for (const piece of further) if (piece.parent instanceof Y.XmlText && stay.has(piece.parent.parent as Y.XmlElement)) piece.delete(transaction);
  return stay;
}

/** The undo of y-prosemirror, with this one difference. */
export function undoThatKeepsOthers(page: Y.XmlFragment, schema: Schema): Y.UndoManager {
  const doc = page.doc!;
  const undo = new Y.UndoManager(page, {
    trackedOrigins: new Set([ySyncPluginKey]),
    captureTransaction: (transaction) => transaction.meta.get('addToHistory') !== false,
    deleteFilter: (item) => {
      // Asked before anything is taken away. The step that is being undone is the one that came off the stack last.
      const last = steps[stack().length];
      if (last !== step) [step, staying] = [last, blocksThatStay(last, doc, schema)];
      const block = item.parentSub === null ? item.content instanceof Y.ContentType && item.content.type : item.parent;
      return defaultDeleteFilter(item, defaultProtectedNodes) && !(block instanceof Y.XmlElement && staying.has(block));
    },
  });
  const stack = () => (undo.undoing ? undo.undoStack : undo.redoStack);
  let steps: Step[] = [];
  let step: Step | null = null;
  let staying = new Set<Y.XmlElement>();
  doc.on('beforeTransaction', () => {
    if (undo.undoing || undo.redoing) steps = [...stack()];
  });
  return undo;
}

/** Live editing with that undo. */
export const LiveEditing = Collaboration.extend({
  addProseMirrorPlugins() {
    const { document, field } = this.options as { document: Y.Doc; field: string };
    this.options.yUndoOptions = { undoManager: undoThatKeepsOthers(document.getXmlFragment(field), this.editor.schema) };
    return this.parent!();
  },
});
