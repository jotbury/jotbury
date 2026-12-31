import { Extension, type Command } from '@tiptap/core';
import { Fragment, Slice, type Node as PmNode, type NodeRange } from '@tiptap/pm/model';
import { TextSelection, type Transaction } from '@tiptap/pm/state';
import { ReplaceAroundStep, canJoin, findWrapping, liftTarget } from '@tiptap/pm/transform';
import { clampTodoIndent, turnIntoItem, type TurnIntoItem } from '@jotbury/shared';

// "Turn into", from the menu of a block and from the toolbar of a selection. Every line that is meant becomes the chosen
// block, whatever it stands in: the text of a to-do, a bullet and the title of a toggle are first taken out of their list
// or toggle, because no other block may stand there. What hangs below such a line (nested bullets, the inside of a toggle)
// stays, below it. The steps work on the transaction only, so they can be tested without a browser. A line is meant by the
// position where its text starts.

/** What the editor's own commands do well already; each works on the selection. */
export interface TurnIntoSwitches {
  /** Bullets to numbers and back, or out of the list when the lines are in that kind of list already. */
  list: (id: 'bulletList' | 'orderedList') => unknown;
  /** Puts the selected blocks in a quote; false when they cannot stand in one as they are. */
  quote: () => boolean;
}

/** The command: turns the block at `blockPos`, or the lines of the selection when there is none. One step to undo. */
export function turnInto(id: string, blockPos?: number): Command {
  return ({ tr, commands }) => {
    if (blockPos !== undefined) turnBlockInto(tr, id, blockPos);
    else {
      turnSelectionInto(tr, id, {
        list: (kind) => (kind === 'bulletList' ? commands.toggleBulletList() : commands.toggleOrderedList()),
        quote: () => commands.toggleBlockquote(),
      });
    }
    return true;
  };
}

/**
 * The switches for one kind of line (toolbar, right-click menu, keyboard, public page) are the editor's own, which cannot
 * take a line out of a to-do or the title of a toggle, nor make a heading of a bullet with more below it: they did nothing
 * there. For such a line they do what "Turn into" does.
 */
export const LineSwitches = Extension.create({
  name: 'lineSwitches',
  addCommands() {
    const list = (kind: 'bulletList' | 'orderedList') => (): Command => (props) =>
      selectedLines(props.tr).some((pos) => isFixed(props.tr, pos)) ? turnInto(kind)(props) : props.commands.toggleList(kind, 'listItem');
    return {
      toggleHeading: ({ level }) => (props) => {
        const stuck = selectedLines(props.tr).some((pos) => isFixed(props.tr, pos) || hasMoreBelow(props.tr, pos));
        return stuck ? turnInto(`h${level}`)(props) : props.commands.toggleNode('heading', 'paragraph', { level });
      },
      toggleBulletList: list('bulletList'),
      toggleOrderedList: list('orderedList'),
    };
  },
});

/** The text of a to-do and the title of a toggle can be nothing else where they stand. */
const isFixed = (tr: Transaction, pos: number): boolean => ['taskItem', 'toggleSummary'].includes(tr.doc.resolve(pos).parent.type.name);

/** The line of a bullet that holds more than this line. */
function hasMoreBelow(tr: Transaction, pos: number): boolean {
  const item = around(tr, pos);
  return item.type.name === 'listItem' && item.childCount > 1 && tr.doc.resolve(pos).index(-1) === 0;
}

/** Turns the lines of the selection into `id`. The selection stays on its text. */
export function turnSelectionInto(tr: Transaction, id: string, switches: TurnIntoSwitches): void {
  const item = turnIntoItem(id);
  const lines = selectedLines(tr);
  if (!item || lines.length === 0) return;
  if ((item.id === 'bulletList' || item.id === 'orderedList') && lines.every((pos) => around(tr, pos).type.name === 'listItem')) {
    switches.list(item.id);
    return;
  }
  const { selection } = tr;
  const ends = [selection.$anchor, selection.$head].map(($end) => ({ line: lines.indexOf($end.start()), offset: $end.parentOffset }));
  const now = item.id === 'blockquote' ? switchQuote(tr, lines, switches) : turnLines(tr, item, lines);
  if (!now || !(selection instanceof TextSelection)) return;
  const [anchor, head] = ends.map(({ line, offset }) => now[line] + Math.min(offset, tr.doc.resolve(now[line]).parent.content.size));
  tr.setSelection(TextSelection.create(tr.doc, anchor, head));
}

/** Turns the block at `pos` into `id`; the cursor goes to the start of its text. A block made of lines turns line by line. */
export function turnBlockInto(tr: Transaction, id: string, pos: number): void {
  const item = turnIntoItem(id);
  const block = tr.doc.nodeAt(pos);
  if (!item || !block) return;
  const { nodes } = tr.doc.type.schema;
  let lines = linesOf(block, pos);
  const inside = () => tr.doc.resolve(pos + 1).blockRange(tr.doc.resolve(pos + block.nodeSize - 1))!;
  if (item.id === 'blockquote') {
    if (block.type !== nodes.blockquote) lines = moved(tr, lines, () => wrapInQuote(tr, pos, pos + block.nodeSize));
  } else if ((item.id === 'bulletList' || item.id === 'orderedList') && (block.type === nodes.bulletList || block.type === nodes.orderedList)) {
    tr.setNodeMarkup(pos, nodes[item.id]);
  } else {
    if (block.type === nodes.blockquote) lines = moved(tr, lines, () => liftOut(tr, inside()));
    // "Code" on a code block makes text of it again.
    const same = item.id === 'codeBlock' && block.type === nodes.codeBlock;
    lines = turnLines(tr, same ? turnIntoItem('paragraph')! : item, lines);
  }
  if (lines.length > 0) tr.setSelection(TextSelection.create(tr.doc, lines[0]));
}

/** The lines the selection touches, in the order of the document. */
function selectedLines(tr: Transaction): number[] {
  const lines: number[] = [];
  for (const { $from, $to } of tr.selection.ranges) {
    tr.doc.nodesBetween($from.pos, $to.pos, (node, pos) => {
      if (node.isTextblock) lines.push(pos + 1);
    });
  }
  return lines.sort((a, b) => a - b);
}

/** The lines a block is made of: itself, the items of a list with those of the lists in them, the title of a toggle. */
function linesOf(block: PmNode, pos: number): number[] {
  if (block.isTextblock) return [pos + 1];
  const lines: number[] = [];
  block.forEach((child, offset, index) => {
    const meant = {
      bulletList: true,
      orderedList: true,
      taskList: true,
      blockquote: true,
      listItem: index === 0 || child.type.name.endsWith('List'),
      toggle: index === 0,
    }[block.type.name];
    if (meant) lines.push(...linesOf(child, pos + 1 + offset));
  });
  return lines;
}

/** Runs `change` and gives the places of `lines` after it. */
function moved(tr: Transaction, lines: number[], change: () => void): number[] {
  const steps = tr.steps.length;
  change();
  const { maps } = tr.mapping;
  return lines.map((pos) => maps.slice(steps).reduce((at, map) => map.map(at), pos));
}

/** The node that holds the line at `pos`. */
const around = (tr: Transaction, pos: number): PmNode => tr.doc.resolve(pos).node(-1);

function liftOut(tr: Transaction, range: NodeRange): void {
  const target = liftTarget(range);
  if (target !== null) tr.lift(range, target);
}

function wrapInQuote(tr: Transaction, from: number, to: number): void {
  const range = tr.doc.resolve(from).blockRange(tr.doc.resolve(to))!;
  const wrapping = findWrapping(range, tr.doc.type.schema.nodes.blockquote);
  if (wrapping) tr.wrap(range, wrapping);
}

/** In a quote: out of it. Else into one, as they stand or, where that cannot be, as plain lines. Null: the editor did it. */
function switchQuote(tr: Transaction, lines: number[], switches: TurnIntoSwitches): number[] | null {
  const { $from, $to } = tr.selection;
  const inQuote = $from.blockRange($to, (node) => node.type.name === 'blockquote');
  if (inQuote) return moved(tr, lines, () => liftOut(tr, inQuote));
  if (switches.quote()) return null;
  const free = freeLines(tr, lines, () => true, () => true);
  return moved(tr, free, () => wrapInQuote(tr, free[0] - 1, tr.doc.resolve(free[free.length - 1]).after()));
}

/** Turns each line into `item` and gives the places of the lines after it. */
function turnLines(tr: Transaction, item: TurnIntoItem, all: number[]): number[] {
  const { nodes } = tr.doc.type.schema;
  const type = nodes[item.node];
  // A line that is one already stays as it is: a to-do keeps its tick.
  const turns = all.map((pos) => !isAlready(tr, pos, item));
  const levels = all.map((pos) => levelOf(tr, pos));
  const least = Math.min(...levels.filter((_, i) => turns[i]));
  // Text in a quote, or on a further line of a bullet, has no other way to become plain text than out of there.
  const plain = all.map((pos) => item.id === 'paragraph' && tr.doc.resolve(pos).parent.type === nodes.paragraph);
  const quoted = all.map((pos, i) => plain[i] && around(tr, pos).type === nodes.blockquote);
  let lines = freeLines(tr, all, (i) => turns[i], (i) => plain[i]);

  for (let i = lines.length - 1; i >= 0; i--) {
    if (!turns[i]) continue;
    lines = moved(tr, lines, () => {
      const $line = tr.doc.resolve(lines[i]);
      if (quoted[i]) return liftOut(tr, $line.blockRange()!);
      const heading = item.level ? { level: item.level, collapsible: Boolean(item.toggle), open: true } : {};
      if (type === nodes.codeBlock) inlineToText(tr, $line.start());
      // Lists and toggles are made of plain lines, below.
      const line = type.isTextblock ? type : nodes.paragraph;
      if ($line.parent.type !== line || item.level) tr.setBlockType(lines[i], lines[i], line, { ...$line.parent.attrs, ...heading });
    });
  }
  if (type.isTextblock) return lines;

  for (let end = lines.length; end > 0; ) {
    let start = end - 1;
    if (turns[start]) {
      // Lines that follow one another make one list.
      while (type !== nodes.toggle && start > 0 && turns[start - 1] && tr.doc.resolve(lines[start - 1]).after() === lines[start] - 1) start--;
      const from = lines[start] - 1;
      const run = lines.slice(start, end).map((pos, i) => ({ line: tr.doc.resolve(pos).parent, level: levels[start + i] - least }));
      const block = type === nodes.toggle ? toggleOf(run[0].line) : type === nodes.taskList ? todosOf(run) : listOf(run, type);
      const to = tr.doc.resolve(lines[end - 1]).after();
      lines = moved(tr, lines, () => tr.replaceWith(from, to, block));
      lines.splice(start, end - start, ...linesOf(block, from));
      lines = moved(tr, lines, () => joinLists(tr, from + block.nodeSize));
      lines = moved(tr, lines, () => joinLists(tr, from));
    }
    end = start;
  }
  return lines;
}

function isAlready(tr: Transaction, pos: number, item: TurnIntoItem): boolean {
  const $line = tr.doc.resolve(pos);
  if (item.id === 'taskList') return $line.parent.type.name === 'taskItem';
  if (item.id === 'toggle') return $line.parent.type.name === 'toggleSummary';
  return around(tr, pos).type.name === 'listItem' && $line.index(-1) === 0 && $line.node(-2).type.name === item.id;
}

/** How far the line is indented in its list; 0 for a line outside a list. */
function levelOf(tr: Transaction, pos: number): number {
  const $line = tr.doc.resolve(pos);
  let level = $line.parent.type.name === 'taskItem' ? clampTodoIndent($line.parent.attrs.indent) + 1 : 0;
  for (let depth = $line.depth - 1; depth > 0; depth--) if ($line.node(depth).type.name === 'listItem') level++;
  return Math.max(0, level - 1);
}

type Run = { line: PmNode; level: number }[];

function toggleOf(line: PmNode): PmNode {
  const { toggle, toggleSummary, toggleContent, paragraph } = line.type.schema.nodes;
  return toggle.create(null, [toggleSummary.create(null, line.content), toggleContent.create(null, paragraph.create())]);
}

function todosOf(run: Run): PmNode {
  const { taskList, taskItem } = run[0].line.type.schema.nodes;
  return taskList.create(null, run.map(({ line, level }) => taskItem.create({ indent: clampTodoIndent(level) }, line.content)));
}

/** A list of the lines, with those that are indented further than the one above them in a list of their own below it. */
function listOf(run: Run, type: PmNode['type']): PmNode {
  const items: PmNode[] = [];
  for (let i = 0; i < run.length; ) {
    let end = i + 1;
    while (end < run.length && run[end].level > run[i].level) end++;
    const nested = end > i + 1 ? [listOf(run.slice(i + 1, end), type)] : [];
    items.push(type.schema.nodes.listItem.create(null, [run[i].line, ...nested]));
    i = end;
  }
  return type.create(null, items);
}

/** Two lists of one kind that meet at `pos` become one. */
function joinLists(tr: Transaction, pos: number): void {
  const { nodeBefore, nodeAfter } = tr.doc.resolve(pos);
  if (nodeBefore?.type.name.endsWith('List') && nodeBefore.type === nodeAfter?.type && canJoin(tr.doc, pos)) tr.join(pos);
}

/** Takes the lines that are meant out of the to-do, the bullet or the toggle whose text they are; `further`: any line of a bullet. */
function freeLines(
  tr: Transaction,
  all: number[],
  meant: (i: number) => boolean,
  further: (i: number) => boolean,
): number[] {
  let lines = all;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!meant(i)) continue;
    const $line = tr.doc.resolve(lines[i]);
    if ($line.parent.type.name === 'taskItem') lines = moved(tr, lines, () => outOfList(tr, lines[i], $line.depth));
    else if ($line.parent.type.name === 'toggleSummary') lines = moved(tr, lines, () => outOfToggle(tr, lines[i]));
    else if ($line.node(-1).type.name !== 'listItem' || ($line.index(-1) > 0 && !further(i))) continue;
    // Bullets in bullets: all the way out.
    while (around(tr, lines[i]).type.name === 'listItem') {
      lines = moved(tr, lines, () => {
        const $at = tr.doc.resolve(lines[i]);
        if ($at.index(-1) > 0) tr.split($at.before());
      });
      lines = moved(tr, lines, () => outOfList(tr, lines[i], tr.doc.resolve(lines[i]).depth - 1));
    }
  }
  return lines;
}

/**
 * Takes the item at `depth` around `pos` out of its list, which is split there: the blocks of a bullet as they are, the
 * text of a to-do as a plain line.
 */
function outOfList(tr: Transaction, pos: number, depth: number): void {
  const $pos = tr.doc.resolve(pos);
  const list = $pos.node(depth - 1);
  const index = $pos.index(depth - 1);
  const start = $pos.before(depth);
  const end = $pos.after(depth);
  const above = index > 0 ? 1 : 0;
  const below = index < list.childCount - 1 ? 1 : 0;
  const part = Fragment.from(list.copy(Fragment.empty));
  const line = $pos.node(depth).isTextblock ? [list.type.schema.nodes.paragraph.create()] : [];
  const around = (above ? part : Fragment.empty).append(Fragment.from(line)).append(below ? part : Fragment.empty);
  tr.step(
    new ReplaceAroundStep(start - 1 + above, end + 1 - below, start + 1, end - 1, new Slice(around, above, below), above + line.length),
  );
}

/** Takes a toggle apart: its title becomes a plain line, what was inside stands below it. */
function outOfToggle(tr: Transaction, titleStart: number): void {
  const $title = tr.doc.resolve(titleStart);
  const { toggle: toggleType, toggleContent, paragraph } = $title.parent.type.schema.nodes;
  const start = $title.before(-1);
  const toggle = $title.node(-1);
  const inside = toggle.child(1);
  const empty = toggleContent.create(null, paragraph.create());
  // An inside with nothing in it but its empty line is not worth a line.
  if (!inside.eq(empty)) {
    const insideStart = $title.after() + 1;
    const left = new Slice(Fragment.from(toggleType.create(null, empty)), 2, 0);
    tr.step(new ReplaceAroundStep(insideStart, start + toggle.nodeSize, insideStart, insideStart + inside.content.size, left, 4));
  }
  const end = start + tr.doc.nodeAt(start)!.nodeSize;
  tr.step(new ReplaceAroundStep(start, end, titleStart, $title.end(), new Slice(Fragment.from(paragraph.create()), 0, 0), 1));
}

/** Code holds text only: a mention and a formula in the line at `lineStart` are written out, so that nothing is lost. */
function inlineToText(tr: Transaction, lineStart: number): void {
  const line = tr.doc.resolve(lineStart).parent;
  const steps = tr.steps.length;
  line.forEach((child, offset) => {
    const { kind, label, id, latex } = child.attrs;
    const text = { mention: `${kind === 'user' ? '@' : ''}${label || id}`, mathInline: `$${latex}$` }[child.type.name];
    if (!text) return;
    const at = tr.mapping.slice(steps).map(lineStart + offset);
    tr.replaceWith(at, at + child.nodeSize, line.type.schema.text(text));
  });
}
