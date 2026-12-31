import { registerHooks } from 'node:module';
import type { Editor } from '@tiptap/core';
import { baseKeymap } from '@tiptap/pm/commands';
import { history, undo } from '@tiptap/pm/history';
import { inputRules, wrappingInputRule } from '@tiptap/pm/inputrules';
import { keymap } from '@tiptap/pm/keymap';
import { Fragment, Slice, type Node as PmNode } from '@tiptap/pm/model';
import { AllSelection, EditorState, NodeSelection, TextSelection, type Command, type Transaction } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import type * as Y from 'yjs';
import { type Person, n, page, schema } from './live-people.ts';

// A tab with a person typing in it, for tests of type-ahead.ts without a browser. The text, its changes, the keys and the
// live page are the real ones; what a browser adds is a stand-in: which element has the keyboard, and a field to type in.

// The file that says which editor is live brings the whole API client with it. Here an editor says so itself.
registerHooks({
  load: (url, context, next) =>
    url.endsWith('/collab/useCollab.ts')
      ? { format: 'module', source: 'export const liveDocOf = (editor) => editor.liveDoc;', shortCircuit: true }
      : next(url, context),
});
const { TypeAhead } = await import('../src/editor/type-ahead.ts');

const eventWith = (type: string, more: object) => Object.assign(new Event(type, { cancelable: true }), more);

/** Something on the screen that can have the keyboard. */
export class Thing extends EventTarget {
  names: Record<string, string> = {};
  style = { cssText: '' };
  tabIndex = 0;
  value = '';
  selectionEnd = 0;
  isConnected = true;
  inside: Thing | null = null;
  things: Thing[] = [];
  querySelector: (what: string) => unknown = () => null;
  /** A link, a button or a box to tick. */
  isControl = false;
  getAttribute = (name: string) => this.names[name] ?? null;
  setAttribute = (name: string, value: string) => void (this.names[name] = value);
  contains = (other: Thing | null): boolean => other === this || (!!other?.inside && this.contains(other.inside));
  closest = (what: string): Thing | null => (what === '.editor-body' ? this.inside : this.isControl ? this : null);
  append(thing: Thing) {
    this.things.push(thing);
    thing.inside = this;
  }
  focus() {
    goTo(this);
  }
  remove() {
    this.isConnected = false;
    this.inside!.things = this.inside!.things.filter((thing) => thing !== this);
    if (tab.activeElement === this) goTo(tab.body);
  }
}
/** The keyboard goes to `thing`. The one that had it hears of that. */
export function goTo(thing: Thing): void {
  const before = tab.activeElement;
  tab.activeElement = thing;
  if (before !== thing) before.dispatchEvent(new Event('blur'));
}
const body = new Thing();
export const tab = { body, activeElement: body, createElement: () => new Thing() };
/** What the browser has selected: between two places in the text. */
let marked = [0, 0];
const drawings = new Set<() => void>();
Object.assign(globalThis, {
  document: tab,
  window: {
    getSelection: () => ({ isCollapsed: marked[0] === marked[1], anchorOffset: marked[0], focusOffset: marked[1], selectAllChildren() {} }),
  },
  KeyboardEvent: class extends Event {
    key: string;
    constructor(type: string, { key }: { key: string }) {
      super(type);
      this.key = key;
    }
  },
  MutationObserver: class {
    look: () => void;
    constructor(look: () => void) {
      this.look = look;
    }
    observe = () => void drawings.add(this.look);
    disconnect = () => void drawings.delete(this.look);
  },
});

const plugins = [
  inputRules({ rules: [wrappingInputRule(/^- $/, n.bulletList)] }),
  keymap(baseKeymap),
  history(),
];

/** The body of a page on the screen. `live`: as this person has it on a live page; otherwise REST saves it. */
export class Body {
  readonly dom = new Thing();
  readonly liveDoc: Y.Doc | null;
  readonly view = this as unknown as EditorView;
  isEditable = true;
  isInitialized = true;
  isDestroyed = false;
  composing = false;
  /** React has something left to draw in it. */
  isDrawn = true;
  /** The page is on the screen. */
  isShown = true;
  scrolled = 0;
  pastes: string[] = [];
  /** The browser has the caret here already, and the editor does not know it yet. */
  ahead: number | null = null;
  private own!: EditorState;
  private readonly live: Person | null;
  constructor(what: Person | PmNode[]) {
    this.live = Array.isArray(what) ? null : what;
    this.liveDoc = this.live?.doc ?? null;
    if (Array.isArray(what)) this.own = EditorState.create({ doc: page(...what), plugins });
    new Thing().append(this.dom);
    this.dom.names['aria-label'] = 'Page text';
    this.dom.querySelector = () => (this.isDrawn ? null : 'a to-do');
  }
  get editor(): Editor {
    return this as unknown as Editor;
  }
  get state(): EditorState {
    return this.live?.state ?? this.own;
  }
  dispatch = (tr: Transaction): void => {
    if (this.live) this.live.dispatch(tr);
    else this.own = this.own.apply(tr);
    if (tr.scrolledIntoView) this.scrolled += 1;
  };
  on() {}
  off() {}
  setEditable(now: boolean): void {
    this.isEditable = now;
    if (!now && this.hasFocus()) goTo(tab.body); // as a browser does
  }
  hasFocus = () => tab.activeElement === this.dom;
  focus = () => goTo(this.dom);
  commands = { selectAll: () => this.dispatch(this.state.tr.setSelection(new AllSelection(this.state.doc))) };
  domObserver = {
    flush: () => {
      if (this.ahead !== null) this.caret(this.ahead);
      this.ahead = null;
    },
  };
  someProp(name: 'handleKeyDown' | 'handleTextInput', use: (handle: never) => unknown): unknown {
    for (const plugin of this.state.plugins) {
      const handle = plugin.props[name];
      if (handle && use(handle.bind(plugin) as never)) return true;
    }
    return undefined;
  }
  pasteText(text: string): void {
    this.pastes.push(text);
    this.dispatch(this.state.tr.replaceSelection(new Slice(Fragment.from(schema.text(text)), 0, 0)));
  }
  posAtDOM = (_node: unknown, offset: number) => offset;
  posAtCoords = ({ left }: { left: number }) => ({ pos: left });
  domAtPos = () => ({ node: this.isShown ? this.dom : new Thing() });
  serializeForClipboard = (slice: Slice) => ({
    dom: { innerHTML: slice.content.childCount ? slice.content.child(0).type.name : '' },
    text: slice.content.textBetween(0, slice.content.size, '\n', '*'),
  });

  /** Where the text `words` begins. */
  find(words: string): number {
    let at = -1;
    this.state.doc.descendants((node, pos) => void (at < 0 && node.isTextblock && node.textContent.includes(words) && (at = pos + 1 + node.textContent.indexOf(words))));
    if (at < 0) throw new Error(`"${words}" is not on the page`);
    return at;
  }
  caret(at: number): void {
    this.dispatch(this.state.tr.setSelection(TextSelection.create(this.state.doc, at)));
  }
  /** The caret goes behind `words`, and the person writes here. */
  writeBehind(words: string): this {
    this.caret(this.find(words) + words.length);
    this.focus();
    return this;
  }
  /** The person selects `words`. */
  select(words: string): this {
    const from = this.find(words);
    this.dispatch(this.state.tr.setSelection(TextSelection.create(this.state.doc, from, from + words.length)));
    this.focus();
    return this;
  }
  /** The person selects a picture. */
  selectPicture(): this {
    let at = -1;
    this.state.doc.descendants((node, pos) => void (node.type === n.image && (at = pos)));
    this.dispatch(this.state.tr.setSelection(NodeSelection.create(this.state.doc, at)));
    this.focus();
    return this;
  }
  undo = () => (undo as Command)(this.state, (tr) => this.dispatch(tr));
  /** The lines of the page, with `|` at the caret, or what is selected in brackets. */
  get reads(): string {
    const { selection, tr } = this.state;
    if (selection instanceof TextSelection) {
      if (selection.empty) tr.insertText('|', selection.head);
      else tr.insertText(']', selection.to).insertText('[', selection.from);
    }
    return linesOf(tr.doc);
  }
}
export function linesOf(doc: PmNode): string {
  const lines: string[] = [];
  doc.descendants((node) => {
    if (node.isTextblock) lines.push(node.textContent);
    else if (node.isLeaf) lines.push(`<${node.type.name}>`);
    return !node.isTextblock;
  });
  return lines.join(' / ');
}

/** A person at the keyboard of a tab. */
export class Typist {
  /** Letters that went nowhere. */
  lost = '';
  /** What was handed over: the text without it, and with it. */
  handed: Array<{ without: string; into: Editor }> = [];
  settled = 0;
  readonly ahead = new TypeAhead(
    () => void (this.settled += 1),
    (editor, before) => void this.handed.push({ without: linesOf(before), into: editor }),
  );
  /** The field that nobody sees, when it is there. */
  field(of: Body): Thing | undefined {
    return of.dom.inside!.things.find((thing) => thing !== of.dom);
  }
  /** Presses a key, and says whether the browser may do with it what it always does. */
  press(key: string, held: { metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean } = {}): boolean {
    const more = { key, metaKey: false, ctrlKey: false, altKey: false, ...held };
    this.ahead.key(more as KeyboardEvent);
    const event = eventWith('keydown', more);
    tab.activeElement.dispatchEvent(event);
    return !event.defaultPrevented;
  }
  /** Types: into what has the keyboard. */
  type(text: string, body?: Body): void {
    for (const key of text) {
      this.press(key === '\n' ? 'Enter' : key);
      const { activeElement } = tab;
      if (body?.hasFocus() && body.isEditable) body.dispatch(body.state.tr.insertText(key));
      else if (activeElement === tab.body) this.lost += key;
      else this.put(key);
    }
  }
  paste(text: string): void {
    this.press('v', { metaKey: true });
    tab.activeElement.dispatchEvent(new Event('paste'));
    this.put(text);
  }
  private put(text: string): void {
    const field = tab.activeElement;
    field.value = field.value.slice(0, field.selectionEnd) + text + field.value.slice(field.selectionEnd);
    field.selectionEnd += text.length;
  }
  /** Copies: what the clipboard has then, or null when the browser copies by itself. */
  copy(): Record<string, string> | null {
    const has: Record<string, string> = {};
    const event = eventWith('copy', { clipboardData: { setData: (type: string, data: string) => void (has[type] = data) } });
    tab.activeElement.dispatchEvent(event);
    return event.defaultPrevented ? has : null;
  }
  /** Clicks at `at` in `body`, or drags from there to `to`. */
  click(body: Body, at: number, { to = at, on = body.dom, button = 0 }: { to?: number; on?: Thing; button?: number } = {}): void {
    this.mouseDown(on, button);
    this.mouseUp(on, at, to);
  }
  mouseDown(on: Thing, button = 0): void {
    goTo(tab.body); // frozen text cannot have the keyboard, and what had it loses it
    this.ahead.press({ button, target: on } as unknown as MouseEvent);
  }
  mouseUp(on: Thing, at: number, to = at): void {
    marked = [at, to];
    this.ahead.click({ target: on, clientX: at, clientY: 0 } as unknown as MouseEvent);
  }
}

/** React has drawn something, or not yet. */
export const drawn = (): void => [...drawings].forEach((look) => look());
/** The page has had a moment: what waits for it is in the text. */
export const moment = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 2));
/** The page is as it is now in `body`, and its text can be typed in when `isEditable`. */
export async function released(typist: Typist, body: Body, isEditable = true): Promise<void> {
  body.isEditable = isEditable;
  typist.ahead.release(body.editor);
  await moment();
}
