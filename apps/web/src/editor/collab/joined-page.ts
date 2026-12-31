import type { JSONContent } from '@tiptap/core';
import { Fragment, type Node as PmNode } from '@tiptap/pm/model';
import { changed, changesOf, isBlank, LISTS, myChanges, pageNode, sameInBoth, samePage, lettersInBoth, withChanges, type Change, type LiveTrail } from './live-trail.ts';

// Two people wrote on one page, and the live connection that brings their words together was lost in between. Here that is
// done from the texts: the page as it is stored, the page on this screen, and the last page that both go on from, the base.
// Whoever has the right base knows what each of them changed. A wrong one makes the words of one of them look removed. So
// where it is not certain there is no result, and the person is asked. Until 2026-12-25 they were asked nearly always, and
// "Keep mine" took everything off the page that somebody else had written since.

/** What a page is made of, one below the other: blocks, and the points of a list below the list itself, which is empty here. */
const linesOf = (page: PmNode): PmNode[] => page.children.flatMap(linesIn);
const linesIn = (block: PmNode): PmNode[] => (LISTS.includes(block.type.name) ? [block.copy(Fragment.empty), ...block.children] : [block]);

/** The page that these lines are. Null when that is no page: a point without its list, or nothing at all. */
function pageOf(lines: readonly PmNode[], like: PmNode): PmNode | null {
  const blocks: PmNode[] = [];
  for (const line of lines) {
    if (like.type.contentMatch.matchType(line.type)) blocks.push(line);
    else {
      const list = blocks.pop();
      if (!list || !LISTS.includes(list.type.name)) return null;
      blocks.push(list.copy(list.content.addToEnd(line)));
    }
  }
  const isWhole = blocks.length > 0 && blocks.every((block) => !LISTS.includes(block.type.name) || (block.childCount > 0 && block.type.validContent(block.content)));
  return isWhole ? like.copy(Fragment.from(blocks)) : null;
}

/** Whether one text has all of the other in it, and something before or after that. */
const isOneText = (a: string, b: string) => a !== '' && b !== '' && (a.includes(b) || b.includes(a));

/** The letters of the words that are in both, wherever: of two people one wrote in the middle of a line, and one at its end. */
function wordsInBoth(a: string, b: string): number {
  const others = b.split(' ');
  return a.split(' ').reduce((sum, word) => {
    const at = others.indexOf(word);
    return at < 0 ? sum : sum + others.splice(at, 1)[0].length;
  }, 0);
}

/** How much of two texts is the same, 0 when they do not look like one text: less than half of the shorter one. */
function inBoth(a: string, b: string): number {
  const least = Math.min(a.length, b.length);
  const letters = isOneText(a, b) ? least : Math.max(lettersInBoth(a, b), wordsInBoth(a, b));
  return letters * 2 >= least ? letters : 0;
}

/** How many blocks or lines at the top and at the bottom are the same in both: nearly all of them. */
function sameAround(a: readonly PmNode[], b: readonly PmNode[]): [above: number, below: number] {
  const most = Math.min(a.length, b.length);
  let above = 0;
  while (above < most && samePage(a[above], b[above])) above++;
  let below = 0;
  while (below < most - above && samePage(a[a.length - 1 - below], b[b.length - 1 - below])) below++;
  return [above, below];
}

/** More pairs of lines than this are not looked at one by one. For 200 changed lines it takes some milliseconds, and "Keep mine" does it for each page that may be the right one. */
const MOST_PAIRS = 40_000;

/**
 * How a text became another one, one line at a time: a line became one that looks like it, or it is gone, or a new one came. Not the
 * fewest changes, as in `changesOf`, but those in which a person would see what happened to each line: of two lines that say
 * the same, the one between the neighbours it had.
 */
function lineChanges(before: readonly PmNode[], after: readonly PmNode[]): Change[] {
  const [top, bottom] = sameAround(before, after);
  const [was, now] = [before, after].map((lines) => lines.slice(top, lines.length - bottom));
  if (was.length * now.length > MOST_PAIRS) return changesOf(before, after);
  const [a, b] = [was, now].map((lines) => lines.map((line) => line.textContent));
  const isSame = (i: number, j: number) => a[i] === b[j] && samePage(was[i], now[j]);
  const worth = (i: number, j: number) => {
    if (isSame(i, j)) return 30;
    const letters = inBoth(a[i], b[j]);
    return letters && 10 + Math.floor((20 * letters) / (a[i].length + b[j].length));
  };
  // The most that the lines from i of the old and from j of the new ones on are worth, as pairs in order.
  const most = Array.from({ length: was.length + 1 }, () => new Uint16Array(now.length + 1));
  const asPair = (i: number, j: number) => {
    const pair = worth(i, j);
    return pair && pair + most[i + 1][j + 1];
  };
  for (let i = was.length - 1; i >= 0; i--) {
    for (let j = now.length - 1; j >= 0; j--) most[i][j] = Math.max(most[i + 1][j], most[i][j + 1], asPair(i, j));
  }
  const changes: Change[] = [];
  let [i, j, above, next] = [0, 0, 0, 0];
  const between = () => {
    if (i > above) changes.push({ from: top + above, to: top + i, now: [] });
    if (j > next) changes.push({ from: top + i, to: top + i, now: now.slice(next, j) });
  };
  while (most[i][j] > 0) {
    if (asPair(i, j) === most[i][j]) {
      between();
      if (!isSame(i, j)) changes.push({ from: top + i, to: top + i + 1, now: [now[j]] });
      [above, next] = [++i, ++j];
    } else if (most[i + 1][j] === most[i][j]) i++;
    else j++;
  }
  [i, j] = [was.length, now.length];
  between();
  return changes;
}

/** What a step changed, from the bottom to the top. `wasAt`, `isAt`: the place of these lines in the page before and after. */
function changesFrom(before: PmNode, after: PmNode): Array<{ wasAt: number; isAt: number; gone: PmNode[]; came: readonly PmNode[] }> {
  const [start, end] = sameAround(before.children, after.children);
  const above = before.children.slice(0, start).reduce((sum, block) => sum + linesIn(block).length, 0);
  const [was, is] = [before, after].map((page) => page.children.slice(start, page.childCount - end).flatMap(linesIn));
  let more = 0;
  return lineChanges(was, is).map(({ from, to, now }) => {
    const change = { wasAt: above + from, isAt: above + from + more, gone: was.slice(from, to), came: now };
    more += now.length - (to - from);
    return change;
  }).reverse();
}

/** A place on the page where a line is, was or will be. */
interface Place {
  /** This person worked on it when it was not certain any more what gets to the server. */
  touched: boolean;
  /** There was a line in it at the time that is looked at. */
  inUse: boolean;
  /** Somebody else changed it after that time. */
  theirs: boolean;
}
/** One line, or none, for each place. */
type Column = Array<PmNode | null>;

/**
 * The pages that the server may have had when the connection was lost, as far as this screen knows them, newest first. What
 * this person wrote goes to the server in order: it had everything up to one of their changes, and nothing after that one.
 * What others wrote had come from there, and stays. So this goes back in time and takes one change of this person after the
 * other out of the page on screen. Every line keeps its place meanwhile, wherever lines were added or taken away.
 */
function possibleBases({ steps, unsureFrom }: Pick<LiveTrail, 'steps' | 'unsureFrom'>): {
  places: Place[];
  bases: Column[];
  /** Every line that this person made or changed, in all its states. */
  said: PmNode[];
  /** Without all of these changes. What somebody else did to such a line later is not in it either. */
  before: Column;
} {
  let now: Column = linesOf(steps.at(-1)!.doc);
  const places: Place[] = now.map(() => ({ touched: false, inUse: true, theirs: false }));
  const bases = [now];
  const said: PmNode[] = [];
  let isKnown = true;
  for (let i = steps.length - 1; i > 0 && steps[i].at >= unsureFrom; i--) {
    const { byThisPerson } = steps[i];
    now = [...now];
    for (const { isAt, gone, came } of changesFrom(steps[i - 1].doc, steps[i].doc)) {
      const inUse = places.flatMap((place, at) => (place.inUse ? at : []));
      const those = inUse.slice(isAt, isAt + came.length);
      // Somebody else went on with it: nobody can say what it would be without this change.
      if (byThisPerson && those.some((at) => places[at].theirs)) isKnown = false;
      those.forEach((at, j) => {
        const isNew = j >= gone.length;
        if (byThisPerson) now[at] = isNew ? null : gone[j];
        places[at] = { touched: places[at].touched || byThisPerson, inUse: !isNew, theirs: !byThisPerson };
      });
      const below = (those.at(-1) ?? (isAt === 0 ? -1 : inUse[isAt - 1])) + 1;
      const less = gone.slice(came.length);
      const none = less.map(() => null);
      for (const base of bases) base.splice(below, 0, ...none);
      now.splice(below, 0, ...(byThisPerson ? less : none));
      places.splice(below, 0, ...less.map(() => ({ touched: byThisPerson, inUse: true, theirs: !byThisPerson })));
      if (byThisPerson) said.push(...[...gone, ...came].filter((line) => !isBlank(line)));
    }
    if (!byThisPerson) continue;
    if (isKnown) bases.push(now);
  }
  return { places, bases, said, before: now };
}

const isLine = (line: PmNode | null): line is PmNode => line !== null;
const howOften = (lines: Readonly<Column>, line: PmNode) => lines.filter((other) => other && samePage(line, other)).length;

/** Whether all that this person worked on last is in `stored` as it is in `base`. */
function fits(base: Column, places: readonly Place[], stored: readonly PmNode[]): boolean {
  const lines = base.filter(isLine);
  const pairs = new Map([...sameInBoth(lines, stored), [-1, -1], [lines.length, stored.length]]);
  /** The line `at` and the one above it still follow each other. */
  const follows = (at: number) => pairs.has(at) && pairs.get(at - 1) === pairs.get(at)! - 1;
  let next = 0;
  return base.every((line, i) => {
    const at = next;
    if (line) next++;
    if (!places[i].touched) return true;
    // Every empty line looks the same, and a line that is gone looks like nothing: both have to be where they were.
    if (!line) return follows(at);
    return isBlank(line) ? follows(at) && follows(at + 1) : follows(at) || follows(at + 1);
  });
}

/**
 * The pages that the server had for all that can be seen: nearly always one, or none when somebody else worked on the same lines.
 * `had`: its page right after the connection was lost, if somebody could read it. What had got there was on it. When it is not
 * in `stored` now, somebody has taken it out. Without `had` nobody can tell this from words that never got there.
 */
function likelyBases({ places, bases, said }: ReturnType<typeof possibleBases>, had: readonly PmNode[] | null, stored: readonly PmNode[]): PmNode[][] {
  const isKnown = bases.map((base) => had !== null && fits(base, places, had));
  const oldest = had ? isKnown.lastIndexOf(true) : 0;
  // Two lines say the same: nobody can tell which of them the server has.
  if (said.some((line) => bases.some((base) => howOften(base, line) > 1))) return [];
  return bases.filter((base, i) => i <= oldest && (isKnown[i] || fits(base, places, stored)) && said.every((line) => howOften(base, line) === howOften(stored, line))).map((base) => base.filter(isLine));
}

const wordsOf = (lines: readonly PmNode[]) => lines.flatMap((line) => line.textContent.split(/\s+/)).filter(Boolean);

/** What this person did on a live page, as far as this screen knows. `written`: the lines on it that they wrote last. */
function workOn({ steps, before, latest }: LiveTrail) {
  const own = linesOf(steps[0].doc).map(() => false);
  const removed = before.removed.flatMap(linesIn);
  const written: PmNode[] = [];
  for (let i = 1; i < steps.length; i++) {
    const { byThisPerson } = steps[i];
    const changes = changesFrom(steps[i - 1].doc, steps[i].doc);
    // Somebody else may have moved a line of this person, joined it to another or split it: its words are in another one now.
    const moved = changes.flatMap(({ wasAt, gone }) => gone.filter((_, j) => own[wasAt + j]));
    for (const { wasAt, gone, came } of changes) {
      const isOwn = byThisPerson || own.slice(wasAt, wasAt + gone.length).includes(true);
      own.splice(wasAt, gone.length, ...came.map((line) => isOwn || moved.some((other) => inBoth(line.textContent, other.textContent) > 0)));
      if (!byThisPerson) continue;
      removed.push(...gone.filter((line) => howOften(came, line) === 0));
      written.push(...came);
    }
  }
  const ownBefore = latest.children.flatMap((block, i) => linesIn(block).map(() => before.worked[i] ?? false));
  const screen = linesOf(latest);
  const stillThere = [...new Set(written)].filter((line) => !isBlank(line) && howOften(screen, line) > 0);
  return { screen, own: own.map((isOwn, i) => isOwn || ownBefore[i]), removed: removed.filter((line) => !isBlank(line)), written: stillThere };
}

/**
 * Whether no word that this person wrote is missing from `page`, and no line that they removed is in it again. One is missing
 * when the connection had been dead for a while before it was lost, and when somebody else removed it meanwhile.
 */
function keepsWork({ screen, own, removed, written }: ReturnType<typeof workOn>, page: PmNode): boolean {
  const lines = linesOf(page);
  if (written.some((line) => howOften(screen, line) > howOften(lines, line))) return false;
  let [from, next] = [0, 0];
  return [...sameInBoth(screen, lines), [screen.length, lines.length]].every(([to, at]) => {
    const news = lines.slice(next, at);
    const missing = wordsOf(screen.slice(from, to).filter((line, i) => own[from + i] && howOften(lines, line) === 0));
    [from, next] = [to + 1, at + 1];
    const there = wordsOf(news);
    let found = 0;
    return !news.some((line) => howOften(removed, line) > 0) && missing.every((word) => (found = there.indexOf(word, found) + 1) > 0);
  });
}

/**
 * The page that a live editor and the people who went on without it have made together. `trail`: what that editor showed,
 * `stored`: the page now. Null: it is not certain, and the person has to choose.
 */
export function joinedLive(trail: LiveTrail, stored: JSONContent | null): PmNode | null {
  const mine = trail.latest;
  const page = pageNode(mine.type.schema, stored);
  const had = trail.atDrop === undefined ? null : linesOf(pageNode(mine.type.schema, trail.atDrop));
  const pages = likelyBases(possibleBases(trail), had, linesOf(page)).map((lines) => {
    const base = pageOf(lines, mine);
    const changes = base && myChanges(base, mine, page);
    return changes && withChanges(page, changes);
  });
  const [joined] = pages;
  return joined && pages.every((other) => other && samePage(other, joined)) && keepsWork(workOn(trail), joined) ? joined : null;
}

/** The same for a page that REST saves. `bases`: the texts that the server may have had last, see `carryInto`. */
export function joinedText(bases: readonly PmNode[], mine: PmNode, page: PmNode): PmNode | null {
  // While a save has no answer, `mine` goes on from one of several texts, and nobody can tell which. A page that is the same as
  // one of them does not: somebody else may have gone back to it. See `since` for a save that got through.
  const base = bases.length === 1 ? bases[0] : null;
  const changes = base && myChanges(base, mine, page);
  return changes && withChanges(page, changes);
}

const wordsIn = (text: string) => text.split(' ').filter(Boolean);
const lettersIn = (text: string) => text.replaceAll(' ', '').length;

/** A text without the words of another one that is its end or its beginning. A word may have grown together with the next one. */
function without(text: string, other: string, isItsEnd: boolean): string {
  const words = isItsEnd ? wordsIn(other).reverse() : wordsIn(other);
  const rest = words.reduce((left, word) => {
    const at = isItsEnd ? left.lastIndexOf(word) : left.indexOf(word);
    return at < 0 ? left : `${left.slice(0, at)} ${left.slice(at + word.length)}`;
  }, text);
  return wordsIn(rest).join(' ');
}

/** What the lines from `from` to `to` are after these changes of them. */
const after = (was: readonly PmNode[], from: number, to: number, changes: readonly Change[]) =>
  changed(was.slice(from, to), changes.map((change) => ({ ...change, from: change.from - from, to: change.to - from })));

/** `wrote`: the lines in it that somebody else wrote, and that are no part of another one. */
type LineChange = Change & { wrote: readonly PmNode[] };

/**
 * The same changes, but two lines that became one, and one that became two, are one change of all these lines. For `lineChanges`
 * the second half is a change of its own: a line that is gone, or a new one. What tells them from a line that somebody really
 * took away or wrote is that its text is in the line beside it now, or was.
 */
function joinsAndSplits(was: readonly PmNode[], changes: readonly Change[]): LineChange[] {
  const textOf = (lines: readonly PmNode[]) => lines.map((line) => line.textContent).join(' ').trim();
  const hasText = (line: PmNode) => !isBlank(line) && !LISTS.includes(line.type.name);
  /** Whether the text that one line lost is in the other one: that one is gone, or this one is new. */
  const hasMoved = (from: Change, to: Change) => {
    const isJoin = from.now.length === 0;
    if (from.from === from.to || isJoin === (to.from === to.to)) return false;
    const goesDown = from.from < to.from;
    const [text, there] = [from, to].map((change) => textOf(was.slice(change.from, change.to)));
    const lost = without(text, textOf(from.now), !goesDown);
    const came = without(textOf(to.now), there, goesDown);
    if (lost === '') return false;
    const inBoth = wordsInBoth(lost, came) * 2;
    if (isJoin) return came.startsWith(lost) || came.endsWith(lost) || inBoth > lettersIn(lost);
    // The end of a line goes to the new one below, and its beginning to the one above. A word may be in both by chance.
    const [words, news] = [lost, came].map(wordsIn);
    const isCutThere = goesDown ? text.endsWith(words.at(-1)!) : text.startsWith(words[0]);
    return isCutThere && (words[0] === news[0] || words.at(-1) === news.at(-1)) && inBoth > Math.min(lettersIn(lost), lettersIn(came));
  };
  const together: LineChange[] = [];
  /** Where the other half of this change is, right above it. New lines may be between them. */
  const otherHalf = (change: Change) => {
    for (let at = together.length - 1; at >= 0 && !was.slice(together[at].to, change.from).some(hasText); at--) {
      if (hasMoved(together[at], change) || hasMoved(change, together[at])) return at;
    }
    return -1;
  };
  const oneByOne = changes.flatMap(({ from, to, now }): LineChange[] => {
    if (now.length === 0) return was.slice(from, to).map((_, i) => ({ from: from + i, to: from + i + 1, now, wrote: [] }));
    return from === to ? now.map((line) => ({ from, to, now: [line], wrote: [line] })) : [{ from, to, now, wrote: [] }];
  });
  /** A new line that turns out to be half of another one is no new one. */
  const wroteIn = ({ from, to, wrote }: LineChange) => (from < to ? wrote : []);
  for (let change of oneByOne) {
    for (let at = otherHalf(change); at >= 0; at = otherHalf(change)) {
      const [above, ...between] = together.splice(at);
      const written = between.flatMap((other) => other.now);
      const wrote = [...wroteIn(above), ...(written.some(hasText) ? written : []), ...wroteIn(change)];
      change = { from: above.from, to: change.to, now: after(was, above.from, change.to, [above, ...between, change]), wrote };
    }
    together.push(change);
  }
  // Lines that are really gone stay one change, as they were: a list goes with its points, and comes back with them.
  return together.reduce<LineChange[]>((all, change) => {
    const above = all.at(-1);
    if (above?.to !== change.from || above.now.length + change.now.length > 0) return [...all, change];
    return [...all.slice(0, -1), { ...above, to: change.to }];
  }, []);
}

/**
 * "Keep mine", when both changed the same block: the stored `page`, with this person's version of every line that both changed
 * since `base`. All other lines that somebody else wrote stay, and so do both of two new ones at one place. Null when that
 * makes no page.
 */
export function mineKept(base: PmNode, mine: PmNode, page: PmNode): PmNode | null {
  const was = linesOf(base);
  const own: LineChange[] = lineChanges(was, linesOf(mine)).map((change) => ({ ...change, wrote: [] }));
  const others = joinsAndSplits(was, lineChanges(was, linesOf(page)));
  // Changes of the same lines are one: from there on nobody can say which line of one is which line of the other.
  const groups: Array<{ from: number; to: number; own: LineChange[]; others: LineChange[] }> = [];
  for (const change of [...others, ...own].sort((a, b) => a.from - b.from || a.to - b.to)) {
    if (!groups.length || groups.at(-1)!.to <= change.from) groups.push({ from: change.from, to: change.to, own: [], others: [] });
    const group = groups.at(-1)!;
    group.to = Math.max(group.to, change.to);
    (own.includes(change) ? group.own : group.others).push(change);
  }
  const removed = ({ from, to, now }: Change) => was.slice(from, to).filter((line) => !isBlank(line) && howOften(now, line) === 0);
  // A line that somebody else moved is in its old place again, with what this person wrote in it.
  const back = groups.flatMap((group) => (group.own.length ? group.others.flatMap(removed) : []));
  // Both have a new line at one place, and one says all that the other does: it is this person's, as far as it had got to the server.
  const isOneLine = (line: PmNode, at: number) => own.some(({ from, to, now }) => from === to && was.slice(Math.min(from, at), Math.max(from, at)).every(isBlank)
    && now.some((other) => isOneText(line.textContent, other.textContent)));
  const changes = groups.map(({ from, to, own: ours, others: over }): Change => {
    const isStill = (line: PmNode) => howOften(back, line) === 0;
    const rest = over.filter((change) => change.from < change.to).flatMap((change) => change.now.filter(isStill));
    // A new line of this person between two that somebody else made one: both only wrote, and neither of them loses anything.
    const isMine = ours.some((change) => change.from < change.to || rest.length === 0);
    const news = over.flatMap(({ from: at, to: end, wrote }) => (at === end || isMine ? wrote.filter((line) => isStill(line) && !isOneLine(line, at)) : []));
    return { from, to, now: [...news, ...(isMine ? after(was, from, to, ours) : [...rest, ...ours.flatMap((change) => change.now)])] };
  });
  return pageOf(changed(was, changes), mine);
}

/**
 * The page that a live editor and `stored` go on from, for "Keep mine". Where that is not certain it is the one that explains
 * best what is stored, and of which no word of this person gets lost. Null: there is none, and the whole page is theirs.
 */
export function baseToKeep(trail: LiveTrail, stored: JSONContent | null): PmNode | null {
  const mine = trail.latest;
  const page = pageNode(mine.type.schema, stored);
  const lines = linesOf(page);
  const { bases, before } = possibleBases(trail);
  const atFirst = possibleBases({ steps: trail.steps, unsureFrom: -Infinity }).before;
  const known = [...bases, before].map((column) => ({ column, changes: lineChanges(column.filter(isLine), lines).length }));
  const inOrder = [...known.sort((a, b) => a.changes - b.changes).map(({ column }) => column), atFirst];
  const work = workOn(trail);
  const isTwice = (now: PmNode[]) => work.written.some((line) => howOften(now, line) > Math.max(howOften(work.screen, line), howOften(lines, line)));
  for (const column of inOrder) {
    const base = pageOf(column.filter(isLine), mine);
    const kept = base && mineKept(base, mine, page);
    if (kept && !isTwice(linesOf(kept)) && keepsWork(work, kept)) return base;
  }
  return null;
}
