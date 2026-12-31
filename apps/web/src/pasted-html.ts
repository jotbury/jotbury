import { Extension } from '@tiptap/core';
import { Plugin } from '@tiptap/pm/state';
import { clampTodoIndent, normalizeBlockColor, type BlockColorValue, type StoredColorName } from '@jotbury/shared';
import { CALLOUT_ICONS } from './editor/edit2/constants.ts';

// Pasted HTML names its to-dos, toggles, callouts and colours in its own way, and the editor reads only its own
// (parseHTML of each extension). This rewrites the first into the second, for the forms Notion uses on the clipboard and
// in its HTML export, and the plain HTML of the same things:
//   to-do     <li>[ ] text, <li><input type="checkbox"> text, <li><div class="checkbox checkbox-on">
//   toggle    <details><summary>
//   callout   <aside> that starts with text, <figure class="callout">, <div class="callout">
//   colour    class="highlight-red", class="block-color-red_background", or exactly one of Notion's own colour values
// A toggle that Notion puts on the clipboard is an ordinary list item there; nothing tells it from a bullet.
//
// Pasted HTML is untrusted. Nothing here is a filter: what it returns goes through the same parse rules as any paste, so a
// block, attribute, link or colour the editor does not know is dropped there. It adds only the names below, from fixed
// lists, never fetches anything, and takes icon images out so that they are not fetched later either.

export interface PastedElement {
  tag: string;
  attrs: Record<string, string>;
  children: PastedNode[];
}
export type PastedNode = PastedElement | string;

/** The part of the browser's DOM that is read here. */
export interface DomNode {
  nodeType: number;
  nodeName: string;
  nodeValue: string | null;
  childNodes: ArrayLike<DomNode>;
  attributes?: ArrayLike<{ name: string; value: string }>;
}

const NOT_CONTENT = new Set(['script', 'style', 'template', 'noscript', 'iframe', 'object', 'embed', 'title']);
const VOID = new Set(['br', 'hr', 'img', 'input', 'wbr', 'col', 'area', 'embed', 'link', 'meta', 'source', 'track']);
const HEADINGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
/** Elements that only hold other blocks or one line of text. */
const WRAPPERS = new Set(['div', 'section', 'article']);
const BLOCKS = new Set([
  ...['p', 'ul', 'ol', 'dl', 'table', 'blockquote', 'pre', 'hr', 'figure', 'details', 'aside', 'header', 'footer', 'nav', 'img'],
  ...HEADINGS,
  ...WRAPPERS,
]);
/** Blocks that have a colour of their own in the editor. */
const COLOURED_BLOCKS = new Set(['p', 'li', 'blockquote', ...HEADINGS]);
/** Elements whose content can be wrapped in a coloured <span> or <mark> and still be valid HTML. */
const COLOURED_TEXT = new Set([
  ...['span', 'mark', 'font', 'strong', 'b', 'em', 'i', 'u', 's', 'del', 'a', 'small', 'label'],
  ...['td', 'th', 'summary', 'div'],
]);

// Notion's own colour values, light theme and dark theme. The dark theme's grays are left out: they are common elsewhere.
const TEXT_COLOURS: Readonly<Record<string, StoredColorName>> = {
  '120,119,116': 'gray',
  '159,107,83': 'brown',
  '217,115,13': 'orange',
  '203,145,47': 'yellow',
  '68,131,97': 'green',
  '51,126,169': 'blue',
  '144,101,176': 'purple',
  '193,76,138': 'pink',
  '212,76,71': 'red',
  '186,133,111': 'brown',
  '199,125,72': 'orange',
  '202,152,73': 'yellow',
  '82,158,114': 'green',
  '94,135,201': 'blue',
  '157,104,211': 'purple',
  '209,87,150': 'pink',
  '223,84,82': 'red',
};
const BACKGROUND_COLOURS: Readonly<Record<string, StoredColorName>> = {
  '241,241,239': 'gray',
  '244,238,238': 'brown',
  '251,236,221': 'orange',
  '251,243,219': 'yellow',
  '237,243,236': 'green',
  '231,243,248': 'blue',
  '244,240,247': 'purple',
  '249,238,243': 'pink',
  '253,235,236': 'red',
  '74,50,40': 'brown',
  '92,59,35': 'orange',
  '86,67,40': 'yellow',
  '36,61,48': 'green',
  '20,58,78': 'blue',
  '60,45,73': 'purple',
  '78,44,60': 'pink',
  '82,46,42': 'red',
};

const el = (tag: string, attrs: Record<string, string>, children: PastedNode[]): PastedElement => ({ tag, attrs, children });
const classesOf = (node: PastedElement): string[] => (node.attrs.class ?? '').split(/\s+/);
const isBlock = (node: PastedNode): node is PastedElement => typeof node !== 'string' && BLOCKS.has(node.tag);
const isTaskList = (node: PastedNode | undefined): node is PastedElement => typeof node === 'object' && node.attrs['data-type'] === 'taskList';
const hasText = (node: PastedNode): boolean => (typeof node === 'string' ? node.trim() !== '' : node.children.some(hasText));
const isBlankText = (node: PastedNode): boolean => typeof node === 'string' && !hasText(node);

export function treeOf(node: DomNode): PastedElement {
  const children: PastedNode[] = [];
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType === 3) children.push(child.nodeValue ?? '');
    else if (child.nodeType === 1 && !NOT_CONTENT.has(child.nodeName.toLowerCase())) children.push(treeOf(child));
  }
  return el(node.nodeName.toLowerCase(), Object.fromEntries(Array.from(node.attributes ?? [], (a) => [a.name, a.value])), children);
}

const escapeText = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\u00a0/g, '&nbsp;');

export function htmlOf(nodes: PastedNode[]): string {
  return nodes
    .map((node) => {
      if (typeof node === 'string') return escapeText(node);
      const attrs = Object.entries(node.attrs).map(([name, value]) => ` ${name}="${escapeText(value).replace(/"/g, '&quot;')}"`);
      return `<${node.tag}${attrs.join('')}>${VOID.has(node.tag) ? '' : `${htmlOf(node.children)}</${node.tag}>`}`;
    })
    .join('');
}

function colourNamed(value: string, names: Readonly<Record<string, StoredColorName>>): string | undefined {
  const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(value);
  const rgb = hex ? hex.slice(1).map((part) => Number.parseInt(part, 16)) : /^rgba?\((\d+)[\s,]+(\d+)[\s,]+(\d+)/i.exec(value)?.slice(1);
  return rgb && names[rgb.join()];
}

function coloursOf(node: PastedElement): BlockColorValue | null {
  const found: { text?: string; background?: string } = {};
  for (const name of classesOf(node)) {
    const match = /^(?:highlight|block-color)-([a-z]+)(_background)?$/.exec(name);
    if (match) found[match[2] ? 'background' : 'text'] = match[1] === 'teal' ? 'green' : match[1];
  }
  for (const [, property, value] of (node.attrs.style ?? '').matchAll(/(?:^|;)\s*(color|background|background-color)\s*:\s*([^;]+)/gi)) {
    if (property.toLowerCase() === 'color') found.text ??= colourNamed(value, TEXT_COLOURS);
    else found.background ??= colourNamed(value, BACKGROUND_COLOURS);
  }
  return normalizeBlockColor(found);
}

const blockColour = (colour: BlockColorValue | null): Record<string, string> => ({
  ...(colour?.text ? { 'data-block-text': colour.text } : {}),
  ...(colour?.background ? { 'data-block-bg': colour.background } : {}),
});
/** The colour a block was given above, for text that moves out of that block. */
const colourOfBlock = (node: PastedElement): BlockColorValue | null =>
  normalizeBlockColor({ text: node.attrs['data-block-text'], background: node.attrs['data-block-bg'] });

function inColour(nodes: PastedNode[], colour: BlockColorValue | null): PastedNode[] {
  const marked = colour?.background ? [el('mark', { 'data-wc-bg': colour.background }, nodes)] : nodes;
  return colour?.text ? [el('span', { 'data-wc-text': colour.text }, marked)] : marked;
}

/** Blocks and text without the wrappers around them; a wrapper that holds only text is a paragraph. */
function unwrapped(nodes: PastedNode[]): PastedNode[] {
  return nodes.flatMap((node) => {
    if (typeof node === 'string' || !WRAPPERS.has(node.tag) || node.attrs['data-type']) return [node];
    return node.children.some(isBlock) ? unwrapped(node.children) : [el('p', {}, node.children)];
  });
}

/** The text a block starts with, where paragraphs become lines of one text, and the blocks that come after it. */
function textAndRest(nodes: PastedNode[]): { text: PastedNode[]; rest: PastedNode[] } {
  const all = unwrapped(nodes);
  const end = all.findIndex((node) => isBlock(node) && node.tag !== 'p');
  const start = end < 0 ? all : all.slice(0, end);
  const lines: PastedNode[][] = [[]];
  for (const node of start) {
    if (isBlock(node)) lines.push(inColour(node.children, colourOfBlock(node)), []);
    else lines[lines.length - 1].push(node);
  }
  const text = lines
    .filter((line) => line.some(hasText))
    .map((line) =>
      line.map((node, i) => {
        if (typeof node !== 'string') return node;
        const from = i === 0 ? node.trimStart() : node;
        return i === line.length - 1 ? from.trimEnd() : from;
      }),
    )
    .flatMap((line, i) => (i === 0 ? line : [el('br', {}, []), ...line]));
  return { text, rest: all.slice(start.length).filter((node) => !isBlankText(node)) };
}

/** Where the content of a block starts: the first thing that is not white space, looking into the elements around it. */
function startOf(nodes: PastedNode[]): { nodes: PastedNode[]; at: number } | null {
  const at = nodes.findIndex((node) => !isBlankText(node));
  const node = nodes[at];
  if (node === undefined) return null;
  const inside = typeof node !== 'string' && ['p', 'div', 'span', 'label'].includes(node.tag) ? startOf(node.children) : null;
  return inside ?? { nodes, at };
}

/** Takes the box off a list item and says whether it was ticked; null when the item has no box. */
function takeBox(item: PastedElement): boolean | null {
  const start = startOf(item.children);
  if (!start) return null;
  const node = start.nodes[start.at];
  if (typeof node === 'string') {
    const box = /^\s*\[([\sx])\](?:\s+|$)/i.exec(node);
    if (!box) return null;
    start.nodes[start.at] = node.slice(box[0].length);
    return box[1].toLowerCase() === 'x';
  }
  const isInput = node.tag === 'input' && node.attrs.type === 'checkbox';
  const classes = classesOf(node);
  if (!isInput && !classes.includes('checkbox')) return null;
  start.nodes.splice(start.at, 1);
  return isInput ? Object.hasOwn(node.attrs, 'checked') : classes.includes('checkbox-on');
}

/** A list with its to-dos in to-do lists and its toggles outside: neither can stand in a bulleted list. */
function listBlocks(list: PastedElement): PastedNode[] {
  const out: PastedNode[] = [];
  const add = (item: PastedNode, attrs: Record<string, string>) => {
    const last = out.at(-1);
    if (typeof last === 'object' && last.attrs === attrs) last.children.push(item);
    else out.push(el('ul', attrs, [item]));
  };
  const todos = { 'data-type': 'taskList' };
  let found = false;
  for (const item of list.children.filter((node) => !isBlankText(node))) {
    if (typeof item === 'string' || item.tag !== 'li') {
      add(item, list.attrs);
      continue;
    }
    const checked = takeBox(item);
    const content = item.children.filter((node) => !isBlankText(node));
    const [only] = content;
    if (checked !== null) {
      found = true;
      const { text, rest } = textAndRest(item.children);
      add(el('li', { 'data-type': 'taskItem', 'data-checked': String(checked) }, inColour(text, colourOfBlock(item))), todos);
      for (const block of rest) {
        if (!isTaskList(block)) out.push(block);
        else for (const child of block.children as PastedElement[]) add(el('li', { ...child.attrs, 'data-indent': indentBelow(child) }, child.children), todos);
      }
    } else if (content.length === 1 && typeof only === 'object' && only.attrs['data-type'] === 'toggle') {
      found = true;
      out.push(only);
    } else {
      add(item, list.attrs);
    }
  }
  return found ? out : [list];
}

const indentBelow = (item: PastedElement): string => String(clampTodoIndent(Number(item.attrs['data-indent'] ?? 0) + 1));

function toggleBlock(details: PastedElement): PastedElement {
  const isSummary = (node: PastedNode): node is PastedElement => typeof node === 'object' && node.tag === 'summary';
  const summary = details.children.find(isSummary)?.children ?? [];
  const title = textAndRest(summary.map((node) => (typeof node === 'object' && HEADINGS.has(node.tag) ? { ...node, tag: 'p' } : node)));
  return el('div', { 'data-type': 'toggle', 'data-open': String(Object.hasOwn(details.attrs, 'open')) }, [
    el('div', { class: 'toggle-summary' }, title.text),
    el('div', { class: 'toggle-content' }, [...title.rest, ...details.children.filter((node) => !isSummary(node))]),
  ]);
}

function isCallout(node: PastedElement): boolean {
  if (node.tag === 'div' || node.tag === 'figure') return classesOf(node).includes('callout');
  if (node.tag !== 'aside' || !hasText(node)) return false;
  // The side column of a web page is an <aside> too; it starts with a heading, a list or a menu.
  const start = node.children.find((child) => !isBlankText(child))!;
  return !isBlock(start) || start.tag === 'p' || start.tag === 'img';
}

const sameIcon = (icon: string): string => icon.replace(/\ufe0f/g, '');

/** Takes out the first element that is there for the icon, and gives its text; null when there is none. */
function takeIconElement(nodes: PastedNode[]): string | null {
  for (const [i, node] of nodes.entries()) {
    if (typeof node === 'string') continue;
    if (classesOf(node).some((name) => name === 'icon' || name === 'callout-icon')) {
      nodes.splice(i, 1);
      return node.children.filter((child) => typeof child === 'string').join('').trim();
    }
    const inside = takeIconElement(node.children);
    if (inside !== null) return inside;
  }
  return null;
}

/** Takes off the emoji, or the picture, that the text of a callout starts with. */
function takeLeadingIcon(nodes: PastedNode[]): string {
  const start = startOf(nodes);
  const first = start?.nodes[start.at];
  if (typeof first === 'string') {
    const text = first.trimStart();
    const icon = CALLOUT_ICONS.find((known) => text.startsWith(sameIcon(known)));
    if (icon) start!.nodes[start!.at] = text.slice(sameIcon(icon).length).replace(/^\ufe0f/, '');
    return icon ?? '';
  }
  if (first?.tag === 'img') start!.nodes.splice(start!.at, 1);
  return '';
}

function calloutBlocks(node: PastedElement): PastedNode[] {
  const icon = takeIconElement(node.children) ?? takeLeadingIcon(node.children);
  const known = CALLOUT_ICONS.find((candidate) => sameIcon(candidate) === sameIcon(icon));
  const { text, rest } = textAndRest(node.children);
  const attrs = { 'data-type': 'callout', ...(known ? { 'data-callout-icon': known } : {}), ...blockColour(coloursOf(node)) };
  // An icon the editor does not offer stays, as the first character of the text.
  return [el('div', attrs, icon && !known ? [`${icon} `, ...text] : text), ...rest];
}

function convert(nodes: PastedNode[]): PastedNode[] {
  const out: PastedNode[] = [];
  let before: PastedNode | undefined;
  for (const block of nodes.flatMap(convertNode)) {
    // Notion's export writes every to-do as a list of its own.
    if (isTaskList(block) && isTaskList(before)) {
      before.children.push(...block.children);
      continue;
    }
    out.push(block);
    if (!isBlankText(block)) before = block;
  }
  return out;
}

function convertNode(node: PastedNode): PastedNode[] {
  if (typeof node === 'string') return [node];
  const children = convert(node.children);
  const callout = isCallout({ ...node, children });
  const colour = callout ? null : coloursOf(node);
  const wraps = COLOURED_TEXT.has(node.tag);
  const next = el(
    node.tag,
    colour && COLOURED_BLOCKS.has(node.tag) ? { ...node.attrs, ...blockColour(colour) } : node.attrs,
    wraps ? inColour(children, colour) : children,
  );
  if (callout) return calloutBlocks(next);
  if (node.tag === 'details') return [toggleBlock(next)];
  return node.tag === 'ul' ? listBlocks(next) : [next];
}

/** Pasted HTML with its to-dos, toggles, callouts and colours written the way the editor reads them. */
export function blocksInPastedHtml(html: string): string {
  if (html.includes('data-pm-slice')) return html; // copied from an editor like ours, which writes its own blocks right
  const read = () => treeOf(new DOMParser().parseFromString(html, 'text/html').body).children;
  const converted = htmlOf(convert(read()));
  return converted === htmlOf(read()) ? html : converted;
}

export const PastedBlocks = Extension.create({
  name: 'pastedBlocks',
  addProseMirrorPlugins: () => [new Plugin({ props: { transformPastedHTML: (html) => blocksInPastedHtml(html) } })],
});
