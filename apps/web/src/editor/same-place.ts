import type { Node as PmNode } from '@tiptap/pm/model';

// Somebody was writing in a line, and the page comes back in a later state, which others have changed, perhaps at several
// places. What was typed meanwhile belongs into that line, and never into a line of somebody else. So the lines of both
// states are compared, at every depth: paragraphs, headings, points of a list, to-dos. In a table the row is looked for
// first, then the column: many cells are empty, and one empty cell reads like the other.

/** A block with text in it, one without (a picture, a divider), or a row or cell of a table. */
interface Line {
  pos: number;
  node: PmNode;
  /** What it says. What is no letter is one sign, so a place in the text of a line is a place in its block. */
  text: string;
}

/** Where to go on writing: at `at`. With `line`: the old line is not there any more, and this new one is to be put in there. */
export interface Spot {
  at: number;
  line?: PmNode;
}

/** Where the place `at` of the text `from` is in `to`, a later state of that text. */
export function samePlace(from: PmNode, to: PmNode, at: number): Spot {
  if (at === 0) return lineBelow(to);
  const all = linesOf(from);
  const mine = all[lineAt(all, at)];
  // Its text is there once, then and now: that is the line, even when somebody has moved it.
  const says = ({ text }: Line) => text === mine.text;
  const same = linesOf(to).filter(says);
  if (mine.text !== '' && same.length === 1 && all.filter(says).length === 1) return goOn(from, mine, at, to, { now: same[0] });

  const [lines, now] = [linesOf(from, true), linesOf(to, true)];
  const i = lineAt(lines, at);
  const found = findLine(lines, now, i);
  if (lines[i].node.type.name !== 'tableRow') return goOn(from, mine, at, to, found);
  const cells = found.now && sameCell(from, lines[i], at, to, found.now);
  // Without its row or its column, the line belongs below the table.
  if (!cells) return newLine(from, lines[i], to, { above: found.now ?? found.above });
  const old = linesIn(cells[0]);
  return goOn(from, mine, at, to, findLine(old, linesIn(cells[1]), lineAt(old, at)));
}

/** `rows`: a row of a table counts as one line. */
function linesOf(doc: PmNode, rows = false, start = 0): Line[] {
  const lines: Line[] = [];
  doc.descendants((node, pos) => {
    const whole = node.isTextblock || (rows && node.type.name === 'tableRow');
    if (whole) lines.push(lineFrom(node, start + pos));
    else if (node.isLeaf) lines.push({ pos: start + pos, node, text: `\ufffc${node.type.name}` });
    return !whole;
  });
  return lines;
}
const linesIn = ({ node, pos }: Line): Line[] => linesOf(node, false, pos + 1);
const lineFrom = (node: PmNode, pos: number): Line => ({ pos, node, text: node.textBetween(0, node.content.size, '', '\ufffc') });

/** The line that `at` is in, or the last one before it. */
const lineAt = (lines: Line[], at: number): number => Math.max(0, lines.filter(({ pos }) => pos < at).length - 1);

/** The cell of `row` that `at` is in, and the same cell of `now`, what stands in the place of the row; null when there is none. */
function sameCell(from: PmNode, row: Line, at: number, to: PmNode, now: Line): [Line, Line] | null {
  if (now.node.type.name !== 'tableRow') return null;
  const cellsOf = (line: Line) => {
    const cells: Line[] = [];
    line.node.forEach((node, offset) => cells.push(lineFrom(node, line.pos + 1 + offset)));
    return cells;
  };
  const [cells, others] = [cellsOf(row), cellsOf(now)];
  // With another text altogether it is another row. A table fills up cell by cell, so one cell that stayed will do.
  const isRow = row.text === '' || isAlike(row.text, now.text) || cells.some(({ text }, c) => text !== '' && isAlike(text, others[c]?.text ?? ''));
  if (!isRow) return null;
  const i = lineAt(cells, at);
  if (cells.length === others.length) return [cells[i], others[i]];
  // A column came or went: the whole column says which one it is.
  const columns = (doc: PmNode, line: Line, of: Line[]) => {
    const rows = doc.resolve(line.pos).parent.children;
    return of.map((cell, c) => ({ cell, text: rows.map((one) => one.maybeChild(c)?.textContent ?? '').join('') }));
  };
  const column = findLine(columns(from, row, cells), columns(to, now, others), i).now;
  return column ? [cells[i], column.cell] : null;
}

// How far apart two states are: for each line that came or went, that was changed, or that has another text altogether.
const [CAME_OR_WENT, CHANGED, REPLACED] = [2, 2, 3];
/** Above 1,000 changed lines against 1,000, a look at the letters of every pair takes too long: they are the same or they are not. */
const MANY_PAIRS = 1_000_000;
/** Above 10,000 against 10,000 the tab would stand still for more than half a second, and with 50,000 for half a minute. */
const TOO_MANY_PAIRS = 100_000_000;

type Text = { text: string };
/** `now`: the line, as it is now. Without it, the line is gone, from between `above` and `below`. */
interface Found<T> {
  now?: T;
  above?: T;
  below?: T;
}

/** What became of line `i` of `before` in `after`. */
function findLine<T extends Text>(before: Text[], after: T[], i: number): Found<T> {
  const isSame = (a: number, b: number) => before[a].text === after[b].text;
  const least = Math.min(before.length, after.length);
  const more = after.length - before.length;
  let head = 0;
  while (head < least && isSame(head, head)) head += 1;
  let tail = before.length;
  while (tail > head && tail + more > head && isSame(tail - 1, tail - 1 + more)) tail -= 1;
  if (i < head) return { now: after[i] };
  if (i >= tail) return { now: after[i + more] };

  // The shortest way from the one state to the other says what became of the line. When two are as short, it counts as
  // gone rather than as changed.
  const now = after.slice(head, tail + more);
  const pairs = (tail - head) * now.length;
  // Not looked for any more: it counts as gone, from the same height.
  if (pairs > TOO_MANY_PAIRS) {
    const height = head + Math.min(i - head, now.length);
    return { above: after[height - 1], below: after[height] };
  }
  const many = pairs > MANY_PAIRS;
  const change = (a: Text, b: Text) => (a.text === b.text ? 0 : !many && isAlike(a.text, b.text) ? CHANGED : REPLACED);
  const above = distances(before.slice(head, i), now, change);
  const below = distances(before.slice(i + 1, tail).reverse(), [...now].reverse(), change).reverse();
  const mine = before[i];
  const ways: Array<Found<T> & { length: number }> = [
    ...now.flatMap((line, j) => (line.text === mine.text ? [{ now: line, length: above[j] + below[j + 1] }] : [])),
    ...above.map((_, j) => ({ above: after[head + j - 1], below: after[head + j], length: above[j] + CAME_OR_WENT + below[j] })),
    ...now.map((line, j) => ({ now: line, length: above[j] + (isAlike(mine.text, line.text) ? CHANGED : REPLACED) + below[j + 1] })),
  ];
  const shortest = (some: typeof ways) => some.reduce((best, way) => (way.length < best.length ? way : best));
  const best = shortest(ways);
  // Two lines may just as well be the one: then it is neither, rather than the wrong one.
  const candidates = ways.filter(({ now: line, length }) => line && length === best.length);
  return candidates.length > 1 ? shortest(ways.filter(({ now: line }) => !line)) : best;
}

/** How far all of `old` is from the first 0, 1, 2 … lines of `now`. */
function distances(old: Text[], now: Text[], change: (a: Text, b: Text) => number): number[] {
  let row = Array.from({ length: now.length + 1 }, (_, j) => j * CAME_OR_WENT);
  for (const line of old) {
    const next = [row[0] + CAME_OR_WENT];
    for (let j = 0; j < now.length; j += 1) next.push(Math.min(row[j] + change(line, now[j]), row[j + 1] + CAME_OR_WENT, next[j] + CAME_OR_WENT));
    row = next;
  }
  return row;
}

/** How many letters two texts have in common at the start, and behind that at the end. */
function common(a: string, b: string): [start: number, end: number] {
  const least = Math.min(a.length, b.length);
  let start = 0;
  while (start < least && a[start] === b[start]) start += 1;
  let end = 0;
  while (end < least - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end += 1;
  return [start, end];
}

/** Whether two texts are one line before and after a change: half of it stayed, or something was only added or taken out. */
function isAlike(a: string, b: string): boolean {
  if (a === b) return true;
  const [start, end] = common(a, b);
  const [shorter, longer] = [Math.min(a.length, b.length), Math.max(a.length, b.length)];
  return (start + end) * 2 >= longer || (shorter > 2 && start + end === shorter);
}

/** Where the place `at` of a text is in a later state of it. What was added right there is before it. */
function sameLetter(before: string, after: string, at: number): number {
  const [start, end] = common(before, after);
  if (at < start) return at;
  // In words that are not there any more: behind what stands there now. Never between the two halves of a sign.
  const place = after.length - Math.min(before.length - at, end);
  return /[\udc00-\udfff]/.test(after[place] ?? '') ? place + 1 : place;
}

/** The place in the line that was found, if it can be written in there, or a new line. */
function goOn(from: PmNode, mine: Line, at: number, to: PmNode, found: Found<Line>): Spot {
  const { now } = found;
  const $at = from.resolve(at);
  const block = $at.parent.isTextblock ? $at.parent : $at.nodeBefore;
  // Below a table or a list, but not in a line yet.
  if (!block?.isTextblock && !block?.isLeaf) return lineBelow(to, now ?? found.above);
  if (now?.node.isTextblock && mine.node.isTextblock) {
    if (now.text === '') return { at: now.pos + 1 }; // emptied by somebody else
    if (isAlike(mine.text, now.text)) return { at: now.pos + 1 + sameLetter(mine.text, now.text, Math.min(at - mine.pos - 1, mine.text.length)) };
  }
  return newLine(from, mine, to, found);
}

/**
 * A new line for what was typed in `mine`: of the same kind, next to where it was. When the list or the cell it was in is
 * not there either, a paragraph below what was above it.
 */
function newLine(from: PmNode, mine: Line, to: PmNode, { now, above, below }: Found<Line>): Spot {
  const { nodes } = to.type.schema;
  const $mine = from.resolve(mine.pos);
  // A point of a list is a block around its line, a to-do is a line itself.
  const isPoint = $mine.parent.type.name === 'listItem';
  const depth = $mine.depth - (isPoint ? 1 : 0);
  const around = $mine.node(depth);
  const kind = isPoint ? nodes.listItem : nodes[mine.node.type.name === 'taskItem' ? 'taskItem' : 'paragraph'];
  const beside = (line: Line | undefined, side: 0 | 1): Spot | null => {
    if (!line) return null;
    const $line = to.resolve(line.pos);
    for (let d = $line.depth; d > 0; d -= 1) {
      const index = $line.index(d) + side;
      if ($line.node(d).type.name === around.type.name && $line.node(d).canReplaceWith(index, index, kind)) return { at: $line.posAtIndex(index, d), line: kind.createAndFill()! };
    }
    return null;
  };
  const i = $mine.index(depth);
  const near = now ? beside(now, 1) : ((i > 0 ? beside(above, 1) : null) ?? (i < around.childCount - 1 ? beside(below, 0) : null));
  return near ?? lineBelow(to, now ?? above);
}

/** A new paragraph below the list, the table or whatever else `line` is in; without it at the top of the page. */
function lineBelow(to: PmNode, line?: Line): Spot {
  const $line = line && to.resolve(line.pos);
  return { at: $line ? $line.posAtIndex($line.index(0) + 1, 0) : 0, line: to.type.schema.nodes.paragraph.create() };
}
