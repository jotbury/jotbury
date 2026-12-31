import type { Editor } from '@tiptap/core';
import { closeHistory } from '@tiptap/pm/history';
import type { Node as PmNode } from '@tiptap/pm/model';
import { AllSelection, Selection, TextSelection } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { absolutePositionToRelativePosition, ySyncPluginKey, yUndoPluginKey, type ProsemirrorBinding } from 'y-prosemirror';
import * as Y from 'yjs';
import { takeOver } from './collab/keep-cursor.ts';
import { liveDocOf } from './collab/useCollab.ts';
import { samePlace, type Spot } from './same-place.ts';

/** Longer than anybody types while a page changes over: it is put in in one go, as a paste. */
const LONGEST_TYPED = 1_000;
/** Drawing takes a few ms, and on a page with thousands of to-dos a second. */
const LONGEST_DRAWING_MS = 3_000;
const CONTROLS = 'a, button, input, label, select, textarea';

/**
 * Where letters belong: a place in the text as it was at that moment. None before the text has arrived: its start. `from`:
 * the text from there on was selected, and they take its place. `block`: the line in the live page, when it is a live one.
 */
interface Place {
  editor: Editor;
  doc: PmNode;
  from: number;
  at: number;
  block: LiveBlock | null;
}
type LiveBlock = Y.AbstractType<unknown>;
/** Where to type; with `from` before `at`, over the text between them. */
interface Target extends Spot {
  from: number;
}
interface Waiting {
  place: Place | null;
  text: string;
  /** Where the person was in `text`, usually at its end. */
  caret: number;
  pasted: boolean;
}

/** Letters of a person who has left the page: its text without and with them, and the live document they were typed in. */
export interface Letters {
  before: PmNode;
  after: PmNode;
  typedIn: Y.Doc;
}

/**
 * Takes the keys while the body of a page cannot be typed in for a moment (it is being opened, or it changes over from one
 * editor to the next), and puts them into the text as soon as it can. Without it a browser drops the focus of a body that
 * is no longer editable, and every letter until the next click is lost; after Enter in the title they went into the title.
 *
 * The keys go into a field nobody sees, which is there only for that time. So Backspace, undo, the arrow keys, Cmd+A and
 * Cmd+C work on what waits in it, and not on the text before it; Cmd+B does nothing. What was typed is then typed into the
 * body, so that "- " and Enter do there what they always do; when something was pasted, all of it is pasted, as plain text.
 * For the person it is one step to undo.
 *
 * While text is selected there is no field, because the browser shows and copies only what is selected on the screen. It
 * comes with the first key that writes, see `key`.
 *
 * Nothing is put into a text that is not the page as it is now, see `release`: that would be saved over the page. Nor into
 * a line of somebody else, see samePlace, and it replaces nothing that somebody else wrote.
 */
export class TypeAhead {
  private editor: Editor | null = null;
  private frozen = false;
  /** The text of the page has been on the screen. */
  private shown = false;
  private field: HTMLTextAreaElement | null = null;
  private place: Place | null = null;
  private pasted = false;
  private composing = false;
  private pressed = false;
  /** The editor in which the person has selected text. */
  private selectedIn: Editor | null = null;
  private waiting: Waiting[] = [];
  /** The text is there, and React has not drawn all of it yet, see `waitUntilDrawn`. */
  private drawing: { stop(): void; finish(): void } | null = null;

  /**
   * `settle`: React does at once what it still has to do. Before letters go in, because they can make a block that React draws
   * ("``` "), and React does the rest of its work first then: the block handle registers its plugin, and with a new plugin
   * the editor starts them all afresh. In the middle of a change, the one of the live document would put the text back as
   * it was before that change, with the caret in front of it.
   * `handedOver`: what was typed is in the text of `editor` now, which was `before` without it.
   */
  constructor(settle: () => void, handedOver: (editor: Editor, before: PmNode) => void) {
    this.settle = settle;
    this.handedOver = handedOver;
  }
  private readonly settle: () => void;
  private readonly handedOver: (editor: Editor, before: PmNode) => void;

  /** The body takes no text from now on, but it will again. The keys of a person who is writing in it come here. */
  freeze(editor: Editor): void {
    this.drawing?.stop();
    this.editor = editor;
    this.frozen = true;
    if (!editor.isEditable) return;
    if (editor.view.hasFocus()) {
      // The arrow key or the click just before this: the browser has the new place, and the editor does not know it yet.
      takeOver(editor.view);
      const { from, at } = placeOf(editor);
      if (from < at) this.selectedIn = editor;
      else this.take();
    }
    editor.setEditable(false);
  }

  /** The text of the page is there, and the body stays frozen: the page is just getting its new document. */
  arrived(): void {
    this.shown = true;
  }

  /** The person wants to write in the frozen body: at `at`, or where the caret is. */
  take(at?: number): void {
    if (!this.frozen) return;
    const { view } = this.editor!;
    this.putAway();
    this.selectedIn = null;
    if (this.shown && at !== undefined) setCaret(view, caretAt(view.state.doc, at));
    this.open(this.shown ? placeOf(this.editor!) : null);
  }

  /** The person has selected text, perhaps in the editor that was on the screen before: what is typed takes its place. */
  private takeForSelection(): void {
    const { selectedIn } = this;
    this.selectedIn = null;
    if (selectedIn && document.activeElement === document.body) this.open(placeOf(selectedIn));
  }

  /** What is typed from now on belongs to `place`. */
  private open(place: Place | null): void {
    const { view } = this.editor!;
    this.place = place;
    const field = document.createElement('textarea');
    // The body can be reached with Tab, once it can be typed in. This is no second stop.
    field.tabIndex = -1;
    for (const name of ['aria-label', 'aria-labelledby']) {
      const value = view.dom.getAttribute(name);
      if (value !== null) field.setAttribute(name, value);
    }
    // 16 px: with less, a phone zooms in.
    field.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;padding:0;border:0;opacity:0;font-size:16px;pointer-events:none';
    field.addEventListener('paste', () => (this.pasted = true));
    field.addEventListener('compositionstart', () => (this.composing = true));
    field.addEventListener('compositionend', () => {
      this.composing = false;
      if (!this.frozen) this.release(this.editor!);
    });
    field.addEventListener('keydown', (e) => {
      if (field.value || !(e.metaKey || e.ctrlKey)) return;
      // With nothing left to undo in here, a browser undoes what was typed last somewhere else: in the title.
      if (e.key === 'z') e.preventDefault();
      if (e.key === 'a' && this.place) {
        e.preventDefault();
        this.selectAll();
      }
    });
    // With nothing typed yet, Cmd+C means what is selected in the body: a divider, a picture or cells of a table.
    field.addEventListener('copy', (e) => {
      const { view: body } = this.editor!;
      if (field.value || body.state.selection.empty) return;
      const { dom, text } = body.serializeForClipboard(body.state.selection.content());
      e.clipboardData!.setData('text/html', dom.innerHTML);
      e.clipboardData!.setData('text/plain', text);
      e.preventDefault();
    });
    field.addEventListener('blur', () => {
      // Taken away in here; or the window lost the focus, and will have it again.
      if (this.field === field && document.activeElement !== field) this.putAway();
    });
    this.field = field;
    view.dom.closest('.editor-body')!.append(field);
    field.focus();
  }

  /** With nothing typed yet, Cmd+A means the text on the screen. */
  private selectAll(): void {
    const { view, commands } = this.editor!;
    this.putAway();
    // First on the screen: a frozen editor shows its selection only when there is one in it already.
    window.getSelection()!.selectAllChildren(view.dom);
    commands.selectAll();
    this.selectedIn = this.editor;
  }

  /** A key goes down anywhere. With text of the frozen body selected, a letter, Enter or a paste is meant for its place. */
  key(e: KeyboardEvent): void {
    if (!this.selectedIn || !this.frozen || document.activeElement !== document.body) return;
    const command = (e.metaKey || e.ctrlKey) && !e.altKey;
    // An accent begins as 'Dead', a character of an input method as 'Process'.
    if (!(command ? e.key.toLowerCase() === 'v' : e.key.length === 1 || ['Enter', 'Dead', 'Process'].includes(e.key))) return;
    this.take();
  }

  /** The mouse button goes down anywhere, and up again in the body: perhaps in another editor, which can be typed in by then. */
  press({ button, target }: MouseEvent): void {
    this.pressed = false;
    if (!this.frozen || button !== 0) return;
    this.selectedIn = null;
    this.pressed = this.editor!.view.dom.contains(target as Node);
  }
  click({ target, clientX, clientY }: MouseEvent): void {
    if (!this.pressed) return;
    this.pressed = false;
    const editor = this.editor!;
    const { dom } = editor.view;
    // Not a click into the text: something else in the body was used.
    if (!dom.contains(target as Node) || (target as Element).closest(CONTROLS) || dom.contains(document.activeElement)) return;
    const { isCollapsed, anchorNode, anchorOffset, focusNode, focusOffset } = window.getSelection()!;
    if (!isCollapsed) {
      this.selectedIn = editor;
      // The editor hears of selected words a few ms after the click, and a letter can be quicker.
      const [one, other] = [editor.view.posAtDOM(anchorNode!, anchorOffset), editor.view.posAtDOM(focusNode!, focusOffset)];
      if (isText(editor.state.selection)) select(editor.view, Math.min(one, other), Math.max(one, other));
      return;
    }
    const at = editor.view.posAtCoords({ left: clientX, top: clientY })!.pos;
    if (this.frozen) this.take(at);
    else if (editor.isEditable) {
      setCaret(editor.view, caretAt(editor.state.doc, at));
      editor.view.focus();
    }
  }

  /** A menu opens for the click, which has the keyboard now: on a Mac, Ctrl+click is a click with the first button. */
  forgetPress(): void {
    this.pressed = false;
  }

  /**
   * The text on the screen is the page as it is now. What waits is put into it, and the person goes on writing there,
   * unless they went somewhere else meanwhile. If they may only read the page by now, it stands on the screen like other
   * words that could not be sent any more, to be copied; keys pressed before the page was there go nowhere then.
   */
  release(editor: Editor): void {
    this.drawing?.stop();
    this.editor = editor;
    this.frozen = false;
    // The composition of an accent or a character has to end first.
    if (this.composing || editor.isDestroyed) return;
    this.shown = true;
    this.takeForSelection();
    if (!this.field && this.waiting.length === 0) return;
    if (editor.isEditable) this.waitUntilDrawn(editor);
    else this.handOver(editor);
  }

  /**
   * React draws a to-do, a toggle, a callout or a block of code, and in a new editor only a moment after the text is there.
   * Until then there is no place on the screen for a caret in it: the browser would put it at the start of the page, and
   * the next letters would go there. So the keys go on coming here, all of them in order, unless the person clicks into
   * the text.
   */
  private waitUntilDrawn(editor: Editor): void {
    this.frozen = true;
    // From here on React is not at work any more, and what is typed into a drawn editor is drawn at once.
    const look = () => {
      if (editor.isInitialized && !editor.view.dom.querySelector('.react-renderer:empty')) this.drawing?.finish();
    };
    const lookSoon = () => queueMicrotask(look);
    const observer = new MutationObserver(look);
    observer.observe(editor.view.dom, { childList: true, subtree: true });
    editor.on('create', lookSoon);
    const stop = () => {
      this.drawing = null;
      observer.disconnect();
      editor.off('create', lookSoon);
      clearTimeout(timer);
    };
    const finish = () => {
      const { drawing } = this;
      this.settle();
      // Frozen or released again by that.
      if (this.drawing !== drawing) return;
      stop();
      this.frozen = false;
      if (!this.composing) this.handOver(editor);
    };
    // Something on the page cannot be drawn: the letters go into the text all the same.
    const timer = setTimeout(finish, LONGEST_DRAWING_MS);
    this.drawing = { stop, finish };
    lookSoon();
  }

  /** The person goes to another page, or closes the tab. The text can still be sent, but it will not be drawn any more. */
  leave(): void {
    const { composing } = this;
    this.composing = false;
    // The text arrived in the middle of a composed character, and that will not be finished now.
    if (composing && !this.frozen) this.release(this.editor!);
    this.drawing?.finish();
  }

  private handOver(editor: Editor): void {
    this.takeForSelection();
    const isWriting = this.field !== null;
    this.putAway();
    // The person has clicked into the text meanwhile, and goes on there.
    if (editor.view.hasFocus()) this.waiting.push({ place: placeOf(editor), text: '', caret: 0, pasted: false });
    const before = editor.state.doc;
    const typed = this.putInto(editor);
    if (typed) this.handedOver(editor, before);
    if (!isWriting || !editor.isEditable || !isOnScreen(editor.view)) return;
    editor.view.focus();
    if (typed) editor.view.dispatch(editor.state.tr.scrollIntoView());
  }

  /**
   * The tab is perhaps being closed: what waits goes into the frozen text at once, so that it can be saved with it. For a
   * text that REST saves. The body stays frozen, and goes on taking keys.
   */
  putIn(): void {
    if (!this.shown) return;
    // Not when the page has been taken off the screen: there is no place for a field any more.
    const goesOn = this.field?.isConnected;
    this.putAway();
    this.putInto(this.editor!);
    if (goesOn) this.take();
  }

  /** Something was typed that is not in the text yet. */
  holdsLetters(): boolean {
    return !!this.field?.value || this.waiting.some(({ text }) => text);
  }

  /**
   * The person goes to another page: the text they leave, without and with the letters that may not be stored. That is what
   * still waits, and what has come into the text since `before`. Null when there is nothing.
   */
  takeAlong(before: PmNode | null): Letters | null {
    if (!this.holdsLetters() && !before) return null;
    if (!this.shown) {
      console.warn('letters typed before the text of the page was there are not stored');
      return null;
    }
    const editor = this.editor!;
    const without = before ?? editor.state.doc;
    this.putIn();
    return { before: without, after: editor.state.doc, typedIn: copyOf(liveDocOf(editor)!) };
  }

  /** Puts what waits into the text of `editor`. Says whether that was anything. */
  private putInto(editor: Editor): boolean {
    const { view } = editor;
    // Typed before the text was there: only when the person may write.
    const parts = this.waiting.splice(0).filter(({ place }) => editor.isEditable || this.frozen || place);
    const typed = parts.some((part) => part.text);
    let targets = parts.map(({ place }): Target => {
      // Selected text is typed over, but only when it still is what was selected. A live page can have been made anew of the
      // same text, see `settle`.
      if (place && place.from < place.at && isSameText(place.doc, view.state.doc)) return { from: place.from, at: place.at };
      const spot = place ? samePlace(place.doc, view.state.doc, place.at) : startOf(view.state.doc);
      return { ...spot, from: spot.at };
    });
    let writingAt: number | null = null;
    parts.forEach(({ text, caret, pasted }, i) => {
      const { doc } = view.state;
      const target = targets[i];
      const { from, at, line } = target;
      if (from < at) select(view, from, at);
      else {
        if (line && text) view.dispatch(view.state.tr.insert(at, line));
        setCaret(view, caretAt(view.state.doc, at));
      }
      writingAt = null;
      if (!text) return;
      const put = (some: string) => (pasted || text.length > LONGEST_TYPED ? view.pasteText(some) : type(view, some));
      put(text.slice(0, caret));
      if (caret < text.length) {
        writingAt = view.state.selection.head;
        put(text.slice(caret));
      }
      const grown = view.state.doc.content.size - doc.content.size;
      targets = targets.map((other) => moved(other, target, grown, view.state.selection.head));
    });
    setCaret(view, writingAt);
    if (typed) newUndoStep(view);
    return typed;
  }

  /** Takes the field away; what is in it waits. */
  private putAway(): void {
    const { field, place } = this;
    if (!field) return;
    this.field = null;
    this.composing = false;
    const text = field.value;
    this.waiting.push({ place: place?.editor === this.editor ? follow(place!) : place, text, caret: field.selectionEnd, pasted: this.pasted });
    this.pasted = false;
    field.remove();
  }
}

/** It outlives the page on the screen, and its edits are still those of the same browser. */
function copyOf(live: Y.Doc): Y.Doc {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(live));
  copy.clientID = live.clientID;
  return copy;
}

/** Whether there is a place on the screen for the caret. */
const isOnScreen = (view: EditorView): boolean => view.dom.contains(view.domAtPos(view.state.selection.head).node);

/** Not a picture, a divider or cells of a table. */
const isText = (selection: Selection): boolean => selection instanceof TextSelection || selection instanceof AllSelection;

/** To the last mark and attribute. Not `eq`: each editor has its own kinds of blocks, so no block of one equals one of another. */
const isSameText = (one: PmNode, other: PmNode): boolean => one === other || JSON.stringify(one) === JSON.stringify(other);

/** What is typed takes the place of selected text, as always; not of a selected picture or divider. */
function placeOf(editor: Editor): Place {
  const { doc, selection } = editor.state;
  const { from, to } = selection;
  return { editor, doc, from: isText(selection) ? from : to, at: to, block: liveBlock(editor) };
}

/** The line of the live page that the caret is in; null when it is in no line, or the page is not a live one. */
function liveBlock({ state }: Editor): LiveBlock | null {
  const binding = (ySyncPluginKey.getState(state) as { binding: ProsemirrorBinding } | undefined)?.binding;
  if (!binding || !state.selection.$to.parent.isTextblock) return null;
  const place = absolutePositionToRelativePosition(state.selection.to, binding.type, binding.mapping) as Y.RelativePosition;
  return Y.createAbsolutePositionFromRelativePosition(place, binding.doc)!.type;
}
const isInPage = (block: LiveBlock): boolean => (block.parent as Y.XmlFragment).toArray().includes(block as Y.XmlElement);

/**
 * A live editor has kept its caret in place through everything that arrived meanwhile, so that is the place now. Not when
 * the line is not there any more: the caret is in another one then. And selected text that somebody else changed is not
 * replaced, or their words would be gone unseen: what was typed comes behind it.
 */
function follow(place: Place): Place {
  if (!liveDocOf(place.editor)) return place;
  const now = placeOf(place.editor);
  const { doc, from, at, block } = place;
  // With a divider or a picture selected there is no line. The editor makes selected text of it when it freezes, so the
  // person goes on behind it: the next letter would replace it.
  const isSame = from < at ? doc.slice(from, at).eq(now.doc.slice(now.from, now.at)) : block !== null && isInPage(block);
  return isSame ? now : place;
}

/** Where `target` is once something was typed at `typed`: the text is longer by `grown`, and what was typed ends at `end`. */
function moved(target: Target, typed: Target, grown: number, end: number): Target {
  const { from, at } = target;
  const isSelected = from < at;
  if (at < typed.from || (isSelected && at === typed.from)) return target;
  if (from > typed.at || (isSelected && from === typed.at)) return { ...target, from: from + grown, at: at + grown };
  // The same place once more: behind it. Or in the text selected now: that is not typed over, or those letters would be gone.
  const behind = at > typed.at ? at + grown : end;
  return { from: behind, at: behind };
}

/** Where a page begins; one without any text gets a line at its end. */
function startOf(doc: PmNode): Spot {
  const at = caretAt(doc, 0);
  return at === null ? { at: doc.content.size, line: doc.type.schema.nodes.paragraph.create() } : { at };
}

/** The place for a caret in text at `at` or next to it; null when the page has no text at all, only pictures and such. */
function caretAt(doc: PmNode, at: number): number | null {
  const $at = doc.resolve(Math.min(at, doc.content.size));
  return (Selection.findFrom($at, 1, true) ?? Selection.findFrom($at, -1, true))?.head ?? null;
}

function setCaret(view: EditorView, at: number | null): void {
  if (at !== null) select(view, at, at);
}

function select(view: EditorView, from: number, to: number): void {
  const { doc, selection, tr } = view.state;
  if (selection.from === from && selection.to === to) return;
  view.dispatch(tr.setSelection(TextSelection.between(doc.resolve(from), doc.resolve(to))));
}

function newUndoStep(view: EditorView): void {
  yUndoPluginKey.getState(view.state)?.undoManager.stopCapturing();
  view.dispatch(closeHistory(view.state.tr));
}

/** The same handlers as for a key pressed in the body. */
function type(view: EditorView, text: string): void {
  for (const key of text) {
    const { from, to } = view.state.selection;
    const insert = () => view.state.tr.insertText(key);
    if (key === '\n') view.someProp('handleKeyDown', (handle) => handle(view, new KeyboardEvent('keydown', { key: 'Enter' })));
    else if (!view.someProp('handleTextInput', (handle) => handle(view, from, to, key, insert))) view.dispatch(insert());
  }
}
