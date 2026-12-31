import * as Y from 'yjs';

// Yjs knows an editor only by a number that its browser chose (the client id), and counts what is written under it. If
// somebody else sends something under that number first, the server takes what the editor types next for something it
// already has and drops it, and what is typed around it later goes with it: one forged update of 15 bytes lost 50 of 60
// words, and nobody was told (review 2026-12-22). So as long as a room is open, an id belongs to one person.
//
// What browsers do: they write under their own id only, and name it when they join. Words of other people they send only
// in their answer to the server's sync request, and the server lacks those only when it went back to an older copy of the
// page (a restored backup). Two tabs have two ids; a tab that reconnects keeps its id.

/** Per person and room, so that nobody fills the server's memory. An ordinary visit needs one. */
export const MAX_IDS_PER_PERSON = 20_000;

export class IdOwners {
  /** Whose id it is; null when others brought words under it while its owner was away: nobody can go on under it. */
  private readonly owners = new Map<number, string | null>();
  private readonly added = new Map<string, number>();

  private add(id: number, owner: string | null, by: string): boolean {
    const added = this.added.get(by) ?? 0;
    if (added >= MAX_IDS_PER_PERSON) return false;
    this.added.set(by, added + 1);
    this.owners.set(id, owner);
    return true;
  }

  /** Who writes under this id, if that is known. */
  ownerOf(id: number): string | null {
    return this.owners.get(id) ?? null;
  }

  /** Somebody joins and will write under this id. False: it is not theirs, and they need another one. */
  claim(id: number, userId: string): boolean {
    const owner = this.owners.get(id);
    return owner === undefined ? this.add(id, userId, userId) : owner === userId;
  }

  /**
   * An update that reaches up to `ends` for each id it has something of, without what would be new to `doc` under the id
   * of somebody else who is here (`present`): if it is real, their own browser sends it. `own`: the sender says that they
   * have just written this, and do not answer a sync request. Null: they cannot go on under the id they write with.
   */
  admit(
    update: Uint8Array,
    ends: ReadonlyMap<number, number>,
    doc: Y.Doc,
    sender: { userId: string; own: boolean },
    present: (userId: string) => boolean,
  ): Uint8Array | null {
    const foreign = new Map<number, number>();
    for (const [id, end] of ends) {
      const owner = this.owners.get(id);
      if (owner === sender.userId || owner === null || end <= Y.getState(doc.store, id)) continue;
      if (owner === undefined) {
        if (!this.add(id, sender.own ? sender.userId : null, sender.userId)) return null;
      } else if (sender.own) {
        return null;
      } else if (present(owner)) {
        foreign.set(id, Number.MAX_SAFE_INTEGER);
      } else {
        this.owners.set(id, null);
      }
    }
    return foreign.size === 0 ? update : Y.diffUpdate(update, Y.encodeStateVector(foreign));
  }
}
