import * as Y from 'yjs';

type Struct = Y.Item | Y.GC;

/**
 * Does, at the end of a change, what Yjs does next anyway: what was deleted gives up its content, and neighbours that can
 * be one become one. Yjs takes each of them out of a long list on its own, and all that stand behind it move up. On a page
 * of 10,000 lines, making everything a heading, undoing that or deleting it all took up to two seconds that way, and up to
 * four on a full page (review 2026-12-22, LE-2). Here the list is gone through once: a tenth of a second.
 *
 * The document is the same as without this, byte for byte (collab-tidy-up.test.ts). Yjs then finds nothing left to do.
 */
export function tidyUp(transaction: Y.Transaction): void {
  // Yjs wants to see deleted formats before they are gone.
  if (transaction._needFormattingCleanup) return;
  const { store } = transaction.doc;
  const deleted = [...transaction.deleteSet.clients].map(([client, ranges]) => ({ structs: store.clients.get(client)!, ranges }));
  for (const { structs, ranges } of deleted) for (const range of ranges) giveUpContent(store, structs, range);
  for (const { structs, ranges } of deleted) mergeNeighbours(structs, ranges);
}

function giveUpContent(store: Y.Doc['store'], structs: Struct[], { clock, len }: { clock: number; len: number }): void {
  for (let i = Y.findIndexSS(structs, clock); i < structs.length && structs[i].id.clock < clock + len; i++) {
    const struct = structs[i];
    if (struct instanceof Y.Item && !struct.keep) struct.gc(store, false);
  }
}

/** Every struct of these ranges becomes one with its left neighbour if it can. The one behind each range is left to Yjs:
 *  if it were done here, Yjs would go one further, and the document would not be the same any more. */
function mergeNeighbours(structs: Struct[], ranges: Array<{ clock: number; len: number }>): void {
  const last = ranges.at(-1)!;
  let range = ranges.length - 1;
  let i = Y.findIndexSS(structs, last.clock + last.len - 1);
  let kept = i; // from here on the list is as it will be
  let merged = false;
  for (; i > 0; i--) {
    const right = structs[kept];
    while (range >= 0 && right.id.clock < ranges[range].clock) range -= 1;
    if (range < 0 && !merged) break;
    const left = structs[i - 1];
    merged = (merged || right.id.clock < ranges[range].clock + ranges[range].len) && becomeOne(left, right);
    if (!merged) kept -= 1;
    structs[kept] = left;
  }
  const gone = kept - i;
  if (gone === 0) return;
  structs.copyWithin(i, kept);
  structs.length -= gone;
}

function becomeOne(left: Struct, right: Struct): boolean {
  if (left.constructor !== right.constructor || !left.mergeWith(right as never)) return false;
  if (right instanceof Y.Item && right.parentSub !== null) {
    const { _map } = right.parent as Y.AbstractType<unknown>;
    if (_map.get(right.parentSub) === right) _map.set(right.parentSub, left as Y.Item);
  }
  return true;
}
