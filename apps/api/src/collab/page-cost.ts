import * as Y from 'yjs';
import type { IdOwners } from './id-owners.ts';
import { docJsonToYDoc } from './seed.ts';
import { validateYDoc } from './validate.ts';
import { EXTRA_WORK_MS, extraWorkLeft, useExtraWork } from './work-budget.ts';
import { cpuMs, limited, perThread, slowness, TooMuchWork } from './work-limit.ts';

// What a batch of edits may cost the thread that serves everybody, and who answers for it (review 2026-12-22, LE-2).
//
// Three things are done with every batch: the page is copied, the edits are taken in, the result is read. Copying and
// reading cost what the page is worth, whoever types. Taking in is the senders' affair. Measured with every kind of block,
// 8 MB pages and pages that 60 people had worked on, copying takes at most 0.7 µs for each part of the document (a Yjs
// struct) and 6 ns for each byte, reading 1.6 µs and 9 ns. Two to three times as much is free. What goes beyond is counted
// against whoever caused it (work-budget.ts).
//
// All times are milliseconds of the machine the limits were measured on (slowness).

const free = {
  copying: (parts: number, bytes: number) => 2 + 0.002 * parts + 0.000_02 * bytes,
  takingIn: (parts: number, bytes: number) => 2 + 0.000_5 * parts + 0.000_05 * bytes,
  reading: (parts: number, bytes: number) => 2 + 0.004 * parts + 0.000_03 * bytes,
};
/** More than an honest page has: it may hold 50,000 blocks and texts. */
const MAX_FREE_PARTS = 200_000;
/** On top of what is free before work is stopped, or the garbage collector stepping in would stop honest work. */
const SLACK_MS = 100;
/** A page that has cost this much more than its size explains gets a new document. */
const PAGE_TOO_SLOW_MS = 300;

const partsOf = (doc: Y.Doc): number => {
  let parts = 0;
  for (const structs of doc.store.clients.values()) parts += structs.length;
  return Math.min(parts, MAX_FREE_PARTS);
};

/** Runs `work` within this time (work-limit.ts). */
export function within<T>(ms: number, work: () => T, patience = 1): T {
  return limited(Math.max(1, ms) * slowness(), work, patience);
}

/** Puts updates of one sender together, for a room that has to hold them. The time counts for `page`, all of it. */
export function putTogether(page: string, updates: Uint8Array[]): Uint8Array {
  const start = cpuMs();
  try {
    return within(SLACK_MS, () => Y.mergeUpdates(updates));
  } finally {
    useExtraWork(page, (cpuMs() - start) / slowness());
  }
}

/** Who answers for how much of something; only the proportions count. */
type Shares = ReadonlyMap<string, number>;

const add = (shares: Map<string, number>, who: string, part: number): unknown => shares.set(who, (shares.get(who) ?? 0) + part);

/** Adds `much` to `to`, divided like `shares`. */
function share(to: Map<string, number>, shares: Shares, much: number): void {
  const total = [...shares.values()].reduce((sum, part) => sum + part, 0);
  for (const [who, part] of shares) add(to, who, (much * part) / (total || 1));
}

function charge(shares: Shares, ms: number): void {
  const each = new Map<string, number>();
  share(each, shares, ms);
  for (const [who, part] of each) useExtraWork(who, part);
}

const sentBytesOf = new WeakMap<Uint8Array, number>();

/** The size of something that waits (V2) as it was sent. It is kept packed, where a million tiny pieces can take a hundred
 *  bytes and are still a million pieces for whoever reads them. */
export function sentBytes(record: Uint8Array): number {
  let bytes = sentBytesOf.get(record);
  if (bytes === undefined) sentBytesOf.set(record, (bytes = Y.convertUpdateFormatV2ToV1(record).byteLength));
  return bytes;
}

/** What a page costs beyond what its size explains, for as long as its room is open. */
export class PageCost {
  copyingOver = 0;
  readingOver = 0;
  /** Added up since both were last 0. */
  over = 0;
  /** What copying and reading it took last, all in all. */
  copying = 0;
  reading = 0;
  /** Copying it had to be stopped, so it takes in no more edits. */
  stuck = false;
  /** The last attempt was stopped because the machine is busy: the patience that the next one needs. 0 otherwise. */
  busy = 0;
  /** What the edits under way have been counted for already, in attempts that were stopped because the machine is busy. */
  counted = 0;
  /** Edits have gone in since it was last copied. */
  uncopied = false;
  /** Whose edits these are. What they did to the page shows when it is copied. */
  authors: Shares = new Map();
  /** More than 1 when a new document would be no faster: the page is like that, or the machine is slow today. */
  patience = 1;

  get tooSlow(): boolean {
    return this.stuck || this.over >= PAGE_TOO_SLOW_MS;
  }

  get slowToOpen(): boolean {
    return this.stuck || this.over >= SLACK_MS;
  }

  /** Whether a new document with the same text would cost less than half. If not, this page may cost more from now on. */
  renewalHelps(doc: Y.Doc): boolean {
    const now = this.copying + this.reading;
    const fresh = new Y.Doc();
    docJsonToYDoc(JSON.parse(validateYDoc(doc).sanitizedJson!), fresh);
    const start = cpuMs();
    const copy = new Y.Doc();
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(fresh));
    Y.encodeStateAsUpdate(copy);
    validateYDoc(copy);
    if ((2 * (cpuMs() - start)) / slowness() < now) return true;
    this.patience *= 4;
    this.over = 0;
    this.stuck = false;
    return false;
  }
}

/** What an attempt has to know of the room. */
interface Room {
  doc: Y.Doc;
  lastGoodState: Uint8Array | null;
  ids: IdOwners;
  cost: PageCost;
  /** More than 0 when the same batch is tried again, because the database did not take it. That counts once. */
  batchAttempt: number;
}

interface Sent {
  client: { userId: string };
  update: Uint8Array;
}

/** One try at a batch, on a copy of the page. Throws TooMuchWork when it is stopped. */
export class Attempt {
  private readonly room: Room;
  private readonly sent: Sent[];
  private readonly sentBytes: number;
  private readonly waiting: ReadonlyMap<string, Uint8Array>;
  private readonly parked: ReadonlyMap<string, unknown>;
  private readonly patience: number;
  private readonly freeTakingIn: number;
  /** What taking in may cost at most. */
  private readonly limit: number;
  private takingIn = 0;
  private readonly takingInFor = new Map<string, number>();
  private takingInWaiting = 0;
  private turn: { who: string | null; start: number } = { who: null, start: 0 };
  private readingOver = 0;
  private authors: Shares = new Map();

  /** `waiting`: by person, earlier updates that still wait for something and may come in with these. `parked`: those of
   *  the updates `sent` that turn out to wait, filled in while they are taken in. */
  constructor(room: Room, sent: Sent[], waiting: ReadonlyMap<string, Uint8Array>, parked: ReadonlyMap<string, unknown>, patience: number) {
    this.room = room;
    this.sent = sent;
    this.waiting = waiting;
    this.parked = parked;
    this.patience = patience;
    this.sentBytes = sent.reduce((sum, { update }) => sum + update.byteLength, 0);
    this.freeTakingIn = free.takingIn(partsOf(room.doc), this.sentBytes);
    // Only one person who can be the cause may use what they have left. With several it is found out who it is first.
    const people = new Set([...waiting.keys(), ...sent.map((s) => s.client.userId)]);
    const left = people.size > 1 ? 0 : room.batchAttempt > 0 ? EXTRA_WORK_MS : extraWorkLeft([...people][0]) + room.cost.counted;
    this.limit = this.freeTakingIn + Math.max(SLACK_MS, left);
  }

  private get pageBytes(): number {
    return this.room.lastGoodState?.byteLength ?? 0;
  }

  private measure<T>(ms: number, work: () => T, note: (used: number) => void): T {
    const start = cpuMs();
    const used = () => (cpuMs() - start) / slowness();
    try {
      const result = within(ms, work, this.patience);
      note(used());
      return result;
    } catch (err) {
      if (err instanceof TooMuchWork) this.room.cost.busy = err.starved;
      note(used());
      throw err;
    }
  }

  copy<T>(work: () => T): T {
    const { cost, doc } = this.room;
    cost.busy = 0;
    const allowed = free.copying(partsOf(doc), this.pageBytes) * cost.patience;
    try {
      return this.measure(allowed + 2 * cost.copyingOver + PAGE_TOO_SLOW_MS, work, (used) => {
        const over = Math.max(0, used - allowed);
        charge(cost.authors, over - cost.copyingOver);
        cost.authors = new Map();
        cost.copying = used;
        cost.copyingOver = over;
        cost.over += over;
        cost.uncopied = false;
      });
    } catch (err) {
      cost.stuck = err instanceof TooMuchWork && err.starved === 0;
      throw err;
    }
  }

  takeIn<T>(work: () => T): T {
    this.turn = { who: null, start: cpuMs() };
    return this.measure(this.limit - this.takingIn, work, (used) => {
      this.takingIn += used;
      this.turnTo(null);
    });
  }

  /** Within `takeIn`: what follows is done for `who`, or for whatever has been waiting (null). What an update lets in that
   *  was waiting is not its sender's doing. */
  turnTo(who: string | null): void {
    const { turn } = this;
    const now = cpuMs();
    if (turn.who === null) this.takingInWaiting += now - turn.start;
    else add(this.takingInFor, turn.who, now - turn.start);
    this.turn = { who, start: now };
  }

  /** Who answers for what waited, by how much each has waiting: somebody whose first words wait for a moment must not pay
   *  for the two million pieces of another. */
  private get waitingShares(): Shares {
    const shares = new Map<string, number>();
    for (const [who, record] of this.waiting) add(shares, who, sentBytes(record));
    for (const { client, update } of this.sent) if (this.parked.has(client.userId)) add(shares, client.userId, update.byteLength);
    return shares.size > 0 ? shares : new Map(this.sent.map((s) => [s.client.userId, 1]));
  }

  /** Whose the parts are that `result` has and the page does not have yet, counted. */
  private newParts(result: Y.Doc): Shares {
    const shares = new Map<string, number>();
    let unknown = 0;
    for (const [id, structs] of result.store.clients) {
      const known = Y.getState(this.room.doc.store, id);
      if (known === Y.getState(result.store, id)) continue;
      const parts = structs.length - Y.findIndexSS(structs, known);
      const owner = this.room.ids.ownerOf(id);
      if (owner) add(shares, owner, parts);
      else unknown += parts;
    }
    share(shares, this.waitingShares, unknown);
    return shares;
  }

  /** Reading `result`, the copy with the edits in it. Honest edits never make a page slow to read, so the slack is small. */
  read<T>(result: Y.Doc, work: () => T): T {
    const { cost } = this.room;
    this.authors = this.newParts(result);
    const allowed = free.reading(partsOf(result), this.pageBytes + this.sentBytes) * cost.patience;
    return this.measure(allowed + 2 * cost.readingOver + SLACK_MS, work, (used) => {
      cost.reading = used;
      this.readingOver = Math.max(0, used - allowed);
    });
  }

  /** Finding out who of `people` broke a rule: everything is done again for each of them. */
  findCulprit<T>(people: number, work: () => T): T {
    const { cost } = this.room;
    return this.measure((people + 1) * 2 * (cost.copying + this.takingIn + cost.reading) + SLACK_MS, work, () => {});
  }

  /** Counts what it cost. `accepted`: the edits become part of the page. */
  settle(accepted: boolean): void {
    const { cost, batchAttempt } = this.room;
    const busy = cost.busy > 0;
    // Without the time of this thread nobody knows whose work it was when the machine is busy.
    if (batchAttempt === 0 && (!busy || perThread())) {
      const shares = new Map(this.takingInFor);
      share(shares, this.waitingShares, this.takingInWaiting);
      const over = this.takingIn - this.freeTakingIn;
      charge(shares, over - cost.counted);
      cost.counted = Math.max(cost.counted, over);
    }
    if (busy) return; // it is tried again
    cost.counted = 0;
    charge(this.authors, this.readingOver - cost.readingOver);
    if (!accepted) return;
    cost.readingOver = this.readingOver;
    cost.over = cost.copyingOver + cost.readingOver === 0 ? 0 : cost.over + cost.readingOver;
    cost.uncopied = true;
    cost.authors = this.authors;
  }
}
