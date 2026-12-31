import * as Y from 'yjs';
import { tidyUp } from './tidy-up.ts';

/**
 * Applies a received update to a document, so that it can only fail for what is in it and never for what somebody else
 * has sent before. Y.applyUpdate alone gives no such promise (review 2026-12-22): two small messages of one editor made
 * the next keystroke of another one throw.
 *
 * What the document already has is cut off first. Yjs would cut it off itself, but it throws when what stands in that
 * place is not what the update says, and anybody can put something there under anybody's Yjs id. After the cut the rest
 * hangs on whatever stands there, which is what Yjs does with it as well.
 *
 * What is parked in the document (updates waiting for one that has not arrived) is put aside while the update goes in,
 * and is only read again when something it waits for has arrived, cut the same way. Yjs reads the parked deletes again
 * with every update: with two million of somebody else's, each letter of an honest person took a tenth of a second.
 * `turnToParked` is called when the update itself is done and what is parked has its turn.
 *
 * All of it is one change of the document, as with Y.applyUpdate. When this throws, the document is half changed: use it
 * on a copy first.
 */
export function takeIn(doc: Y.Doc, update: Uint8Array, origin: unknown, v2 = false, turnToParked?: () => void): void {
  Y.transact(doc, () => {
    doc.once('afterTransaction', tidyUp);
    const { store } = doc;
    const putAside = () => {
      const { pendingStructs, pendingDs } = store;
      store.pendingStructs = null;
      store.pendingDs = null;
      return { structs: pendingStructs, deletes: pendingDs };
    };
    const { structs, deletes } = putAside();
    if (v2) Y.applyUpdateV2(doc, Y.diffUpdateV2(update, Y.encodeStateVector(doc)), origin);
    else Y.applyUpdate(doc, Y.diffUpdate(update, Y.encodeStateVector(doc)), origin);
    if (structs === null && deletes === null) return;

    turnToParked?.();
    if (structs !== null) {
      const left = store.pendingStructs; // what this update leaves waiting itself
      if (left === null && !hasAny(doc, structs.missing)) {
        store.pendingStructs = structs;
      } else {
        store.pendingStructs = null;
        const all = left === null ? structs.update : Y.mergeUpdatesV2([structs.update, left.update]);
        Y.applyUpdateV2(doc, Y.diffUpdateV2(all, Y.encodeStateVector(doc)), origin);
      }
    }
    if (deletes === null) return;
    const left = store.pendingDs;
    if (hasAny(doc, firstClocks(deletes))) Y.applyUpdateV2(doc, deletes, origin); // Yjs puts the rest together with what is left
    else store.pendingDs = left === null ? deletes : Y.mergeUpdatesV2([deletes, left]);
  }, origin, false);
}

/** Whether the document has the part with this clock of any of these authors. */
function hasAny(doc: Y.Doc, clocks: ReadonlyMap<number, number>): boolean {
  for (const [client, clock] of clocks) if (clock < Y.getState(doc.store, client)) return true;
  return false;
}

const firstClocksOf = new WeakMap<Uint8Array, ReadonlyMap<number, number>>();

/** The lowest clock of each author that `parked` (V2) writes or deletes: nothing of it can go in before the document has
 *  one of these. Parked content is asked for this with every keystroke, so it is found out once. */
export function firstClocks(parked: Uint8Array): ReadonlyMap<number, number> {
  const known = firstClocksOf.get(parked);
  if (known) return known;
  const first = new Map<number, number>();
  const note = (client: number, clock: number) => {
    if (clock < (first.get(client) ?? Infinity)) first.set(client, clock);
  };
  const { structs, ds } = Y.decodeUpdateV2(parked);
  for (const st of structs) if (!(st instanceof Y.Skip)) note(st.id.client, st.id.clock);
  for (const [client, ranges] of ds.clients) for (const { clock } of ranges) note(client, clock);
  firstClocksOf.set(parked, first);
  return first;
}
