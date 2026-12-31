import assert from 'node:assert/strict';
import { after } from 'node:test';
import { getExtensionField } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import { Schema, type Node as PmNode } from '@tiptap/pm/model';
import { EditorState, TextSelection, Plugin, type PluginView, type Transaction } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { absolutePositionToRelativePosition, updateYFragment, yDocToProsemirrorJSON, yCursorPluginKey, ySyncPluginKey, yUndoPluginKey, type ProsemirrorBinding } from 'y-prosemirror';
import { applyAwarenessUpdate, Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { KeepPlaces } from '../src/editor/collab/keep-place.ts';
import { Repairs } from '../src/editor/collab/repairs.ts';
import { LiveEditing } from '../src/editor/collab/undo-others.ts';

// People on one live page: the real plugins of live editing, on an editor that draws nothing, so without a browser.

export const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { group: 'block', content: 'inline*' },
    heading: { group: 'block', content: 'inline*', attrs: { level: { default: 1 }, collapsible: { default: false }, open: { default: true } } },
    bulletList: { group: 'block', content: 'listItem+' },
    orderedList: { group: 'block', content: 'listItem+', attrs: { start: { default: 1 } } },
    listItem: { content: 'paragraph block*' },
    taskList: { group: 'block', content: 'taskItem+' },
    taskItem: { content: 'inline*', attrs: { checked: { default: false }, indent: { default: 0 } } },
    toggle: { group: 'block', content: 'toggleSummary toggleContent', attrs: { open: { default: true } } },
    toggleSummary: { content: 'inline*' },
    toggleContent: { content: 'block+' },
    blockquote: { group: 'block', content: 'block+' },
    callout: { group: 'block', content: 'inline*' },
    codeBlock: { group: 'block', content: 'text*', code: true, marks: '' },
    table: { group: 'block', content: 'tableRow+', tableRole: 'table' },
    tableRow: { content: 'tableCell*', tableRole: 'row' },
    tableCell: { content: 'block+', tableRole: 'cell', attrs: { colspan: { default: 1 }, rowspan: { default: 1 } } },
    image: { group: 'block', attrs: { imageId: { default: '' } } },
    text: { group: 'inline' },
    mention: { group: 'inline', inline: true, attrs: { label: { default: '' } } },
    hardBreak: { group: 'inline', inline: true, linebreakReplacement: true },
  },
  marks: { bold: {}, code: {} },
});
export const n = schema.nodes;
export const p = (text: string, ...more: PmNode[]) => [n.paragraph.create(null, schema.text(text)), ...more];
export const page = (...blocks: PmNode[]) => n.doc.create(null, blocks);
export const end = () => p('end')[0];

/** What the editor does by itself when the rows of a table are not equally long, in its simplest form: a wider last cell. Not with cells
 *  that are more than one row high, which belong to the rows below as well. */
const evenRows = new Plugin({
  appendTransaction: (_transactions, _before, { doc, tr }) => {
    doc.descendants((table, pos) => {
      if (table.type !== n.table) return true;
      if (table.children.some((row) => row.children.some((cell) => cell.attrs.rowspan !== 1))) return false;
      const lengths = table.children.map((row) => row.children.reduce((sum, cell) => sum + (cell.attrs.colspan as number), 0));
      table.forEach((row, offset, i) => {
        const last = row.lastChild!;
        const missing = Math.max(...lengths) - lengths[i];
        if (missing > 0) tr.setNodeAttribute(pos + 1 + offset + row.nodeSize - 1 - last.nodeSize, 'colspan', (last.attrs.colspan as number) + missing);
      });
      return false;
    });
    return tr.docChanged ? tr : null;
  },
});
const everybody: Person[] = [];
after(() => everybody.forEach((person) => person.awareness.destroy()));

/** One person's editor on the live page. */
export class Person {
  readonly doc = new Y.Doc();
  readonly awareness: Awareness;
  readonly undo: Y.UndoManager;
  state: EditorState;
  private readonly views: PluginView[] = [];
  /** Happens once, while the next change is still being taken in. */
  meanwhile?: () => void;
  /** `asBefore`: with y-prosemirror alone, as it was before 2026-12-22. */
  constructor(id: number, start: Uint8Array, asBefore = false) {
    this.doc.clientID = id;
    Y.applyUpdate(this.doc, start, 'remote');
    this.awareness = new Awareness(this.doc);
    const { awareness } = this;
    const editor = { schema, options: { enableContentCheck: false } };
    const plugins = (extension: typeof KeepPlaces | typeof Collaboration | typeof Repairs, options: object) =>
      getExtensionField<() => Plugin[]>(extension, 'addProseMirrorPlugins', { name: extension.name, options, editor, storage: {} } as never)();
    const shared = { document: this.doc, field: 'default' };
    this.state = EditorState.create({
      doc: schema.nodeFromJSON(yDocToProsemirrorJSON(this.doc, 'default')),
      plugins: asBefore ? [...plugins(Collaboration, shared), evenRows] : [...plugins(Repairs, {}), ...plugins(KeepPlaces, { awareness }), ...plugins(LiveEditing, shared), evenRows],
    });
    const view = this as unknown as EditorView;
    for (const plugin of this.state.plugins) this.views.push(...[plugin.spec.view?.(view) ?? []].flat());
    this.undo = (yUndoPluginKey.getState(this.state) as { undoManager: Y.UndoManager }).undoManager;
    everybody.push(this);
  }
  /** What the cursor plugin does in a browser as soon as a cursor has moved, this person's own or somebody else's. */
  cursorMoved(): void {
    this.dispatch(this.state.tr.setMeta(yCursorPluginKey, { awarenessUpdated: true }));
  }
  /** Takes in what `other` has written. */
  catchUp(other: Person): void {
    Y.applyUpdate(this.doc, Y.encodeStateAsUpdate(other.doc, Y.encodeStateVector(this.doc)), 'remote');
  }
  hasFocus(): boolean {
    return false;
  }
  dispatch(tr: Transaction): void {
    const before = this.state;
    this.state = before.apply(tr);
    this.state.doc.check();
    for (const view of this.views) view.update?.(this as unknown as EditorView, before);
    const next = this.meanwhile;
    this.meanwhile = undefined;
    next?.();
  }
  /** Where the text of the first line that reads `line` begins. */
  private find(line: string): number {
    let from = -1;
    this.state.doc.descendants((node, pos) => void (from === -1 && node.isTextblock && node.textContent === line && (from = pos + 1)));
    assert.notEqual(from, -1, `"${line}" is on the page`);
    return from;
  }
  /** Selects the line that reads `line`, and makes a change. */
  edit(line: string, change: (state: EditorState) => Transaction): void {
    const from = this.find(line);
    this.dispatch(this.state.tr.setSelection(TextSelection.create(this.state.doc, from, from + line.length)));
    this.undo.stopCapturing();
    this.dispatch(change(this.state));
  }
  /** Changes the page to `blocks`, as one step of the undo. */
  write(...blocks: PmNode[]): void {
    this.undo.stopCapturing();
    this.dispatch(this.state.tr.replaceWith(0, this.state.doc.content.size, blocks));
  }
  /** Puts the cursor at `pos`, or behind the text of a line, and tells the others. */
  goTo(at: string | number): void {
    this.dispatch(this.state.tr.setSelection(TextSelection.create(this.state.doc, typeof at === 'number' ? at : this.find(at) + at.length)));
    const { binding } = ySyncPluginKey.getState(this.state) as { binding: ProsemirrorBinding };
    const head = Y.relativePositionToJSON(absolutePositionToRelativePosition(this.state.selection.head, binding.type, binding.mapping));
    this.awareness.setLocalStateField('cursor', { anchor: head, head });
  }
  type(text: string): void {
    this.dispatch(this.state.tr.insertText(text));
  }
  /** The line that the cursor is in, with a bar where it is. */
  get cursor(): string {
    const { parent, parentOffset } = this.state.selection.$head;
    return `${parent.textContent.slice(0, parentOffset)}|${parent.textContent.slice(parentOffset)}`;
  }
}

/** `sync` gives everybody what the others have, checks that all see the same page, and returns that page in short. */
export function people(count: number, blocks: PmNode[], asBefore = false): { all: Person[]; sync: () => string } {
  const start = new Y.Doc();
  start.clientID = 100;
  updateYFragment(start, start.getXmlFragment('default'), page(...blocks), { mapping: new Map(), isOMark: new Map() });
  const all = Array.from({ length: count }, (_, i) => new Person(i + 1, Y.encodeStateAsUpdate(start), asBefore));
  const sync = () => {
    for (const from of all) {
      for (const to of all) {
        if (from === to) continue;
        to.catchUp(from);
        applyAwarenessUpdate(to.awareness, encodeAwarenessUpdate(from.awareness, [from.doc.clientID]), 'remote');
      }
    }
    // Round again: what the last one had, the first ones have now. And what the editor has repaired in it goes to everybody.
    for (let round = 0; round < 3; round++) {
      for (const to of all) for (const from of all) if (from !== to) to.catchUp(from);
      for (const person of all) person.cursorMoved();
    }
    for (const { doc, state } of all) assert.deepEqual(schema.nodeFromJSON(yDocToProsemirrorJSON(doc, 'default')).toJSON(), state.doc.toJSON(), 'the live document says what is on the screen');
    const [first, ...others] = all.map((person) => outline(person.state.doc));
    for (const other of others) assert.equal(other, first, 'everybody sees the same page');
    return first;
  };
  return { all, sync };
}

/** The page in short: the lines of a list in brackets. */
export const outline = (node: PmNode): string => node.children.map((block) => (block.isTextblock ? `${block.type.name} ${block.textContent}` : `[${block.children.map((item) => item.textContent).join(' | ')}]`)).join('  ');

