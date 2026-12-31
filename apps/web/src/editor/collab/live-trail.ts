import type { JSONContent } from '@tiptap/core';
import { Fragment, type Node as PmNode, type Schema } from '@tiptap/pm/model';
import type { Transaction } from '@tiptap/pm/state';
import { updateYFragment, yDocToProsemirrorJSON, ySyncPluginKey } from 'y-prosemirror';
import * as Y from 'yjs';
import { serverTakes } from './same-document.ts';

// A live document leaves the screen in two ways: REST takes the page over, or the server says "start over" and another
// live document arrives. Both ask the same question: does the screen hold words of this person that the new page does
// not have? Until 2026-12-22 that was guessed from a snapshot or not asked at all, and words were lost both ways. A
// LiveTrail remembers what the live page really showed here and which blocks this person worked on, so the question has an
// answer.

/** A page's doc block as REST has it. All null when nothing was ever written on the page. */
export type StoredPage = { id: string | null; version: number | null; doc: JSONContent | null; writtenBy: string | null };

/** What became of a stored page until it was read again. */
export type Since =
  /** Nobody has written it. */
  | 'unchanged'
  /** A save of this editor got through without an answer, and nobody has written the page after that. */
  | 'saved'
  /** Somebody else has. */
  | 'changed';

/** What a page that wants to take the place of the one on screen (a stored one, or a new live document) means for it. */
export type Takeover =
  /** It may: this person did not type, or everything they typed is in it. */
  | 'stored'
  /** It is an earlier state of the screen: words of this person came after it. */
  | 'mine'
  /** It has changes this editor never showed, and this person typed here. */
  | 'conflict';

/** More than a minute of steady typing. A stored page older than that ends in the choice, never in a silent loss. */
export const TRAIL_LENGTH = 500;

/** What an editor showed at some time, and who made it so. */
export interface Shown {
  doc: PmNode;
  /** The change was made in this editor, not received from someone else. */
  byThisPerson: boolean;
  /** When, in ms. */
  at: number;
}

/**
 * An edit is sent 75 ms after it was made at the latest, and a slow line needs a second. What was written longer than this before
 * the connection was lost has got to the server. When a line had been dead for longer, words of this person are missing from
 * the stored page, and that is noticed: see keepsWork.
 */
const ON_ITS_WAY_MS = 2_000;

export class LiveTrail {
  /** Oldest first; the last one is on screen. ProseMirror documents share all unchanged parts, so this stays small. */
  private readonly shown: Shown[];
  /** For each top-level block on screen: whether this person worked on it. */
  private readonly mine: boolean[];
  /** Blocks that this person removed. */
  private readonly removed: PmNode[] = [];
  private isShortened = false;
  private unsure = Infinity;
  /** The page as it was stored right after the connection was lost. Undefined when nobody could read it. */
  atDrop: JSONContent | null | undefined;
  /** Since when there is a connection; null when there is none. */
  private backAt: number | null = -Infinity;

  /** `doc`: what a live editor shows once its document has arrived from the server, never before. */
  constructor(doc: PmNode) {
    this.shown = [{ doc, byThisPerson: false, at: 0 }];
    this.mine = doc.children.map(() => false);
  }

  /** This person makes several changes at once. What lies between them stays the others'. */
  recordEach(changes: readonly Change[], at = Date.now()): void {
    const [doc, blocks] = [withChanges(this.latest, changes), this.latest.children];
    for (const { from, to, now } of [...changes].reverse()) {
      this.mine.splice(from, to - from, ...now.map(() => true));
      if (now.length === 0) this.removed.push(...blocks.slice(from, to));
    }
    this.show(doc, true, at);
  }

  /** The editor shows `doc` now. `byThisPerson`: the change was made in this editor, not received from someone else. */
  record(doc: PmNode, byThisPerson: boolean, at = Date.now()): void {
    // What changed lies between the first and the last block that differ. A block of this person that somebody else
    // changed as well still has this person's words in it.
    const [before, after] = [this.latest.children, doc.children];
    const most = Math.min(before.length, after.length);
    let start = 0;
    while (start < most && samePage(before[start], after[start])) start++;
    let same = 0;
    while (same < most - start && samePage(before[before.length - 1 - same], after[after.length - 1 - same])) same++;
    const gone = before.slice(start, before.length - same);
    const came = after.length - same - start;
    const mine = byThisPerson || this.mine.slice(start, start + gone.length).includes(true);
    this.mine.splice(start, gone.length, ...Array<boolean>(came).fill(mine));
    if (byThisPerson && came === 0) this.removed.push(...gone);
    this.show(doc, byThisPerson, at);
  }

  /** The connection is lost: what was written just before may have got to the server, or not. */
  away(at = Date.now()): void {
    if (this.backAt === null) return;
    this.atDrop = undefined;
    // Everything from the time before was sent again when the connection came back, and may have been lost once more.
    if (this.backAt <= at - ON_ITS_WAY_MS) this.unsure = at - ON_ITS_WAY_MS;
    this.backAt = null;
  }

  /** The connection is back, with the same live document. */
  back(at = Date.now()): void {
    this.backAt ??= at;
  }

  /** What this person wrote from then on may not have got to the server. */
  get unsureFrom(): number {
    return this.unsure;
  }

  /** The blocks on screen that this person worked on before the oldest of the `steps`, and those they removed. */
  get before(): { worked: readonly boolean[]; removed: readonly PmNode[] } {
    return this.isShortened ? { worked: this.mine, removed: this.removed } : { worked: [], removed: [] };
  }

  /** What was on screen, oldest first. */
  get steps(): readonly Shown[] {
    return this.shown;
  }

  private show(doc: PmNode, byThisPerson: boolean, at: number): void {
    this.shown.push({ doc, byThisPerson, at });
    if (this.shown.length <= TRAIL_LENGTH) return;
    this.shown.shift();
    this.isShortened = true;
  }

  get latest(): PmNode {
    return this.shown[this.shown.length - 1].doc;
  }

  /** Whether this person has changed anything. */
  get isEdited(): boolean {
    return this.mine.includes(true) || this.removed.length > 0;
  }

  /** `next`: the page that wants to take over, null when it has no text yet. Throws when this app cannot show it. */
  takeover(next: JSONContent | null): Takeover {
    if (!this.isEdited) return 'stored';
    const page = pageNode(this.latest.type.schema, next);
    if (this.isAllIn(page)) return 'stored';
    // Newest first: it is nearly always one of the last. What others wrote after it is not at stake, the server sent it.
    let missing = false;
    for (let i = this.shown.length - 1; i >= 0; i--) {
      if (samePage(this.shown[i].doc, page)) return missing ? 'mine' : 'stored';
      missing ||= this.shown[i].byThisPerson;
    }
    return 'conflict';
  }

  /** Whether `page` has every block that this person worked on as it is on screen, and none that this person removed. */
  private isAllIn(page: PmNode): boolean {
    const others = [...page.children];
    const onScreen = this.latest.children;
    const worked = onScreen.filter((_, i) => this.mine[i]);
    // Every line that says the same as one of these has to be there too: it alone is no proof that this one is stored.
    const alike = onScreen.filter((block, i) => this.mine[i] || worked.some((own) => samePage(own, block)));
    const found = alike.every((block) => {
      const at = others.findIndex((other) => samePage(other, block));
      if (at >= 0) others.splice(at, 1);
      return at >= 0;
    });
    const isBack = (block: PmNode) => others.some((other) => samePage(other, block)) && !onScreen.some((shown) => samePage(shown, block));
    return found && !this.removed.some(isBack);
  }
}

/** The trail of a page that REST owns: `text` is on screen, and goes on from the `bases` (oldest first). */
export function restTrail(text: PmNode, bases: ReadonlyArray<JSONContent | null>): LiveTrail {
  const [first, ...later] = bases.map((base) => pageNode(text.type.schema, base));
  const trail = new LiveTrail(first);
  for (const doc of [...later, text]) trail.record(doc, true);
  return trail;
}

/** Whether a change was made in this editor. Undo and redo come back through the live document like a remote change. */
export function madeHere(transaction: Transaction): boolean {
  const sync = transaction.getMeta(ySyncPluginKey) as { isChangeOrigin?: boolean; isUndoRedoOperation?: boolean } | undefined;
  return !sync?.isChangeOrigin || sync.isUndoRedoOperation === true;
}

/**
 * REST lets go of the page: puts what this person changed, up to `text`, which its editor holds, into the live document that
 * arrived. That takes no REST save, so one that fails or hangs cannot keep the page from going live again. `bases`: the page
 * as REST knows it to be stored. Others may have changed it since, see `myChanges`. Null: the person has to choose, and
 * nothing is touched. Nothing is touched either when the server would not take that much. The trail knows which words are
 * this person's.
 */
export function carryInto(arrived: Y.Doc, text: PmNode, bases: ReadonlyArray<JSONContent | null>): LiveTrail | 'too large' | null {
  const { schema } = text.type;
  const page = placedNode(schema, arrived);
  if (!page) return null;
  const known = bases.map((base) => pageNode(schema, base));
  // While a save has no answer, `text` goes on from one of several texts. Only a page that nobody else changed tells which.
  const unchanged = known.find((base) => samePage(base, page));
  const base = unchanged ?? (known.length === 1 ? known[0] : null);
  const changes = base && myChanges(base, text, page);
  if (!changes) return null;
  const trail = new LiveTrail(page);
  if (changes.length === 0) return trail;
  const write = (doc: Y.Doc) => {
    const blocks = doc.getXmlFragment('default');
    // Nobody has ever written here: there is no block yet that a change could go into.
    if (blocks.length === 0) writeInto(doc, withChanges(page, changes));
    else doc.transact(() => writeChanges(blocks, changes), ySyncPluginKey);
  };
  if (!takes(Y.encodeStateAsUpdate(arrived), write)) return unchanged ? 'too large' : null;
  write(arrived);
  trail.recordEach(changes);
  return trail;
}

/**
 * The live page, if every block of it, and every point of a list, has the same place in the live document. Null: there is
 * something in it that this app cannot show, and a change could go into the wrong block.
 */
function placedNode(schema: Schema, doc: Y.Doc): PmNode | null {
  const isPlaced = (parts: Y.XmlFragment, node: PmNode): boolean =>
    parts.toArray().every((part, i) =>
      part instanceof Y.XmlElement && part.nodeName === node.maybeChild(i)?.type.name && (!LISTS.includes(part.nodeName) || isPlaced(part, node.child(i))));
  const blocks = doc.getXmlFragment('default');
  try {
    const page = pageNode(schema, liveJson(doc));
    return blocks.length === 0 || isPlaced(blocks, page) ? page : null;
  } catch {
    // A kind of block or formatting that this app does not know.
    return null;
  }
}

/** One change of a page or a list: its blocks from `from` up to `to`, without that one, became `now`. */
export interface Change {
  from: number;
  to: number;
  now: readonly PmNode[];
  /** Only these points of the list at `from` changed. */
  inside?: Change[];
}

/** Their points are compared one by one, as the blocks of a page are. Every other block is one thing. */
export const LISTS = ['bulletList', 'orderedList', 'taskList'];

/**
 * What this person changed between `base` and `mine`, as changes of `live`, which others have changed since `base` as well.
 * Blocks that only others changed are not in it. An empty line that both filled is new text of both: theirs comes first.
 * Null when it is not certain that every word of both stays and none is there twice, so that the person has to choose:
 * - both changed the same block, or one removed what the other changed;
 * - both wrote new blocks at one place, and one of them begins with all that the other says: it may be the same text, of
 *   which a part had arrived before the connection was lost;
 * - both made the same change, and this person has made others: a text that both moved would be there twice. Or both took a
 *   block away, and others put it elsewhere;
 * - what comes out is no page or no list, because nothing is left in it.
 */
export function myChanges(base: PmNode, mine: PmNode, live: PmNode): Change[] | null {
  let bothMade = false;
  const between = (was: PmNode, here: PmNode, there: PmNode): Change[] | null => {
    const blank = ({ from, to }: Change) => was.children.slice(from, to).every(isBlank);
    const adds = (change: Change) => change.now.length > change.to - change.from || blank(change);
    const theirs = changesOf(was.children, there.children);
    const own = changesOf(was.children, here.children);
    const onlyTheirs = theirs.filter((other) => !own.some((change) => isSame(change, other)));
    const changes: Change[] = [];
    for (const change of own) {
      const { from, to, now } = change;
      if (theirs.some((other) => isSame(change, other))) {
        bothMade ||= !blank(change);
        const gone = was.children.slice(from, to).filter((block) => !isBlank(block));
        if (onlyTheirs.some((other) => other.now.some((block) => gone.some((one) => samePage(one, block) || isLike(one, block))))) return null;
        continue;
      }
      const besides = theirs.filter((other) => other.from <= to && other.to >= from && adds(other) && adds(change));
      const twice = besides.some((other) => other.now.some((block) => now.some((own) => mayBeOneText(block, own))));
      // Where the block `at` of the base is now, or would be, below everything that is new there.
      const isNow = (at: number) => theirs.reduce((sum, other) => (other.to <= at ? sum + other.now.length - (other.to - other.from) : sum), at);
      const inTheWay = theirs.filter((other) => collide(was, change, other));
      if (inTheWay.length === 0) {
        if (twice) return null;
        changes.push({ from: isNow(from), to: isNow(from) + to - from, now });
        continue;
      }
      const [other] = inTheWay;
      const list = was.child(other.from);
      const isOneList = inTheWay.length === 1 && [change, other].every((one) => one.from === other.from && one.to === one.from + 1
        && one.now.length === 1 && sameKind(list, one.now[0])) && LISTS.includes(list.type.name);
      if (isOneList) {
        const inside = between(list, now[0], other.now[0]);
        if (!inside) return null;
        const at = isNow(from);
        if (inside.length > 0) changes.push({ from: at, to: at + 1, now: [withChanges(other.now[0], inside)], inside });
        continue;
      }
      // Something that others replaced has no place left in it where a new line of this person would belong.
      if (twice || ![change, ...inTheWay].every(blank)) return null;
      const below = isNow(inTheWay.at(-1)!.to);
      if (!now.every(isBlank)) changes.push({ from: below, to: below, now });
    }
    return there.type.validContent(withChanges(there, changes).content) ? changes : null;
  };
  const changes = between(base, mine, live);
  return bothMade && changes?.length ? null : changes;
}

/** Whether two changes concern the same block of `was`. */
function collide(was: PmNode, one: Change, other: Change): boolean {
  const meet = (a: Change, b: Change) => a.from < b.to && b.from < a.to;
  // Of two blocks that say the same, one was removed: nobody can tell which.
  const orTwin = (change: Change): Change => {
    let { from, to } = change;
    if (change.now.length > 0 || to === from) return change;
    const isTwin = (a: number, b: number) => !isBlank(was.child(a)) && samePage(was.child(a), was.child(b));
    const length = to - from;
    while (from > 0 && isTwin(from - 1, from - 1 + length)) from--;
    while (to < was.childCount && isTwin(to, to - length)) to++;
    return { ...change, from, to };
  };
  return meet(one, other) || (one.to > one.from && other.to > other.from && (meet(orTwin(one), other) || meet(one, orTwin(other))));
}

/** Nothing is written in it: an empty line, or an empty point of a list. */
export function isBlank(block: PmNode): boolean {
  return block.isTextblock ? block.childCount === 0 : block.type.name === 'listItem' && block.childCount === 1 && isBlank(block.child(0));
}

function mayBeOneText(a: PmNode, b: PmNode): boolean {
  const [one, other] = [a.textContent, b.textContent];
  if (one === '' || other === '') return !isBlank(a) && samePage(a, b);
  return one.startsWith(other) || other.startsWith(one);
}

const isSame = (a: Change, b: Change) =>
  a.from === b.from && a.to === b.to && a.now.length === b.now.length && a.now.every((block, i) => samePage(block, b.now[i]));

/** How `was` became `now`, in as few changes as possible. */
export function changesOf(was: readonly PmNode[], now: readonly PmNode[]): Change[] {
  const changes: Change[] = [];
  const changed = (from: number, blocks: readonly PmNode[]) =>
    blocks.forEach((block, i) => samePage(was[from + i], block) || changes.push({ from: from + i, to: from + i + 1, now: [block] }));
  let [from, next] = [0, 0];
  for (const [at, isAt] of [...sameInBoth(was, now), [was.length, now.length]]) {
    const [gone, came] = [was.slice(from, at), now.slice(next, isAt)];
    const least = Math.min(gone.length, came.length);
    // As many blocks as before: each of them changed. Otherwise those above and below that still say much the same did, and
    // what lies between them was added or removed.
    let above = gone.length === came.length ? least : 0;
    while (above < least && isLike(gone[above], came[above])) above++;
    let below = 0;
    while (below < least - above && isLike(gone.at(-1 - below)!, came.at(-1 - below)!)) below++;
    changed(from, came.slice(0, above));
    if (gone.length + came.length > 2 * (above + below)) changes.push({ from: from + above, to: at - below, now: came.slice(above, came.length - below) });
    changed(at - below, came.slice(came.length - below));
    [from, next] = [at + 1, isAt + 1];
  }
  return changes;
}

function isLike(was: PmNode, now: PmNode): boolean {
  const [a, b] = [was.textContent, now.textContent];
  const least = Math.min(a.length, b.length);
  return least > 0 && lettersInBoth(a, b) * 2 >= least;
}

/** How many letters are the same at the beginning and at the end of both. */
export function lettersInBoth(a: string, b: string): number {
  const least = Math.min(a.length, b.length);
  let same = 0;
  while (same < least && a[same] === b[same]) same++;
  for (let end = 1; same < least && a.at(-end) === b.at(-end); end++) same++;
  return same;
}

/** Pages that differ in more blocks are not compared further: all that lies between the first and the last one is one change. */
const MOST_DIFFERENCES = 1_000;

/** The blocks that are in both, as pairs of their places, in order. As many as possible (E. Myers, 1986). */
export function sameInBoth(a: readonly PmNode[], b: readonly PmNode[]): Array<[number, number]> {
  const most = Math.min(a.length, b.length);
  let start = 0;
  while (start < most && samePage(a[start], b[start])) start++;
  let end = 0;
  while (end < most - start && samePage(a[a.length - 1 - end], b[b.length - 1 - end])) end++;
  const [lengthA, lengthB] = [a.length - start - end, b.length - start - end];

  // For each number of differences: how far one gets in `a`, by how much further one is in `a` than in `b`.
  const steps: Int32Array[] = [];
  const reached = (differences: number, k: number) => (differences < 0 ? k - 1 : (steps[differences][(k + differences) / 2] ?? -1));
  const isDown = (differences: number, k: number) => reached(differences, k - 1) < reached(differences, k + 1);
  const next = (differences: number, k: number) => (isDown(differences, k) ? reached(differences, k + 1) : reached(differences, k - 1) + 1);
  const between: Array<[number, number]> = [];
  search: for (let differences = 0; differences <= MOST_DIFFERENCES; differences++) {
    const step = new Int32Array(differences + 1);
    steps.push(step);
    for (let k = -differences; k <= differences; k += 2) {
      let x = next(differences - 1, k);
      while (x < lengthA && x - k < lengthB && samePage(a[start + x], b[start + x - k])) x++;
      step[(k + differences) / 2] = x;
      if (x < lengthA || x - k < lengthB) continue;
      // Back the same way.
      for (let at = k, i = differences - 1; i >= -1; i--) {
        for (const from = next(i, at); x > from; x--) between.push([start + x - 1, start + x - 1 - at]);
        at += isDown(i, at) ? 1 : -1;
        x = reached(i, at);
      }
      break search;
    }
  }
  const same = (count: number, inA: number, inB: number) => Array.from({ length: count }, (_, i): [number, number] => [inA + i, inB + i]);
  return [...same(start, 0, 0), ...between.reverse(), ...same(end, a.length - end, b.length - end)];
}

/** `node` with these changes. */
export function withChanges(node: PmNode, changes: readonly Change[]): PmNode {
  return node.copy(Fragment.from(changed(node.children, changes)));
}

/** These blocks with these changes. */
export function changed(blocks: readonly PmNode[], changes: readonly Change[]): PmNode[] {
  const now = [...blocks];
  for (const { from, to, now: came } of [...changes].reverse()) now.splice(from, to - from, ...came);
  return now;
}

/** Writes only what changed. All other blocks stay the ones they are, with the cursors of others in them. */
function writeChanges(parent: Y.XmlFragment, changes: readonly Change[]): void {
  const parts = parent.toArray() as Y.XmlElement[];
  for (const { from, to, now, inside } of [...changes].reverse()) {
    if (inside) {
      writeChanges(parts[from], inside);
      continue;
    }
    let kept = 0;
    while (from + kept < to && kept < now.length && parts[from + kept].nodeName === now[kept].type.name) kept++;
    const added = now.slice(kept).map((block) => new Y.XmlElement(block.type.name));
    parent.delete(from + kept, to - from - kept);
    parent.insert(from + kept, added);
    now.forEach((block, i) => write(i < kept ? parts[from + i] : added[i - kept], block));
  }
}

/** Whether `page` is one of these `texts`. Null is a page without text. */
export function isOneOf(texts: ReadonlyArray<JSONContent | null>, page: JSONContent | null, schema: Schema): boolean {
  return texts.some((text) => samePage(pageNode(schema, text), pageNode(schema, page)));
}

/**
 * What happened to the page `known` until it was read as `stored`. `unanswered`: the texts that this editor has sent since
 * then. The text alone does not tell: somebody else may have gone back to an earlier text of this person, who must not undo
 * that unasked. But every write raises the version by one. So the next version is the first write after `known`, and nobody
 * else had seen any of the unanswered texts by then. Who wrote it does not matter, and guests are not told.
 */
export function since(known: Pick<StoredPage, 'id' | 'version'>, unanswered: ReadonlyArray<JSONContent | null>, stored: StoredPage, schema: Schema): Since {
  if (stored.id === known.id && stored.version === known.version) return 'unchanged';
  const next = stored.version === (known.version ?? 0) + 1 && (stored.id === known.id || known.version === null);
  return next && isOneOf(unanswered, stored.doc, schema) ? 'saved' : 'changed';
}

/** Whether the server takes `text` as an edit of the live document with this `state`. */
export function fitsInto(state: Uint8Array, text: PmNode): boolean {
  return takes(state, (doc) => writeInto(doc, text));
}

function takes(state: Uint8Array, edit: (doc: Y.Doc) => void): boolean {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, state);
  const before = Y.encodeStateVector(copy);
  edit(copy);
  const fits = serverTakes(Y.encodeStateAsUpdate(copy, before), copy);
  copy.destroy();
  return fits;
}

function writeInto(doc: Y.Doc, text: PmNode): void {
  write(doc.getXmlFragment('default'), text);
}

/** Makes this part of a live document say what `node` says. */
function write(part: Y.XmlFragment, node: PmNode): void {
  updateYFragment(part.doc!, part, node, { mapping: new Map(), isOMark: new Map() });
}

/** What a live document holds, without changing it. */
export function liveJson(doc: Y.Doc): JSONContent {
  return yDocToProsemirrorJSON(doc, 'default') as JSONContent;
}

/** The stored page as an editor shows it: a page without content is one empty paragraph. */
export function pageNode(schema: Schema, stored: JSONContent | null): PmNode {
  return stored?.content?.length ? schema.nodeFromJSON(stored) : schema.topNodeType.createAndFill()!;
}

/**
 * Whether two documents are the same page once stored. An attribute that is null, empty or missing is one thing (the
 * server stores an image without a description as ''), and formatting counts on text only: live documents carry none on
 * other nodes. Types are compared by name: every editor has a schema of its own, and a trail can go on in the next one.
 */
export function samePage(a: PmNode, b: PmNode): boolean {
  if (a === b) return true;
  // Attributes are slow to compare, and most blocks already differ in their text.
  if (a.nodeSize !== b.nodeSize || a.text !== b.text || a.childCount !== b.childCount) return false;
  if (a.isText) {
    return a.marks.length === b.marks.length && a.marks.every((mark, i) => mark.type.name === b.marks[i].type.name && sameAttrs(mark.attrs, b.marks[i].attrs));
  }
  for (let i = 0; i < a.childCount; i++) if (!samePage(a.child(i), b.child(i))) return false;
  return sameKind(a, b);
}

export const sameKind = (a: PmNode, b: PmNode) => a.type.name === b.type.name && sameAttrs(a.attrs, b.attrs);

function sameAttrs(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  return Object.keys(a).every((key) => JSON.stringify(a[key] ?? '') === JSON.stringify(b[key] ?? ''));
}
