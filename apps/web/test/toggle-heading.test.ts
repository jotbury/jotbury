import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Fragment, Schema, Slice, type Node as PmNode } from '@tiptap/pm/model';
import { EditorState, type Plugin, type Transaction } from '@tiptap/pm/state';
import type { DecorationSet } from '@tiptap/pm/view';
import { ToggleHeading } from '../src/editor/edit2/toggle-heading.ts';

const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { group: 'block', content: 'text*' },
    heading: { group: 'block', content: 'text*', attrs: { level: { default: 2 }, collapsible: { default: true }, open: { default: true } } },
    columnList: { group: 'block', content: 'column+' },
    column: { content: 'block+' },
    text: {},
  },
});
const { paragraph, heading, columnList, column } = schema.nodes;
const p = (text: string) => paragraph.create(null, schema.text(text));
const h = (text: string, open: boolean) => heading.create({ open }, schema.text(text));

const [plugin] = (ToggleHeading.config.addProseMirrorPlugins as () => Plugin[]).call(undefined as never);
const page = (...blocks: PmNode[]) => EditorState.create({ doc: schema.nodes.doc.create(null, blocks), plugins: [plugin] });

/** Where the heading or paragraph with this text stands. */
function place(state: EditorState, text: string): number {
  let at = -1;
  state.doc.descendants((node, pos) => void (node.isTextblock && node.textContent === text && (at = pos)));
  assert.ok(at >= 0, text);
  return at;
}

/** What a click on the arrow does for somebody who may only read the page. */
const turn = (state: EditorState, text: string, open: boolean): EditorState => state.apply(state.tr.setMeta(plugin, { pos: place(state, text), open }));

/** The lines that can be seen, a heading with the arrow it has. */
function seen(state: EditorState): string[] {
  const decorations = (plugin.props.decorations!.call(plugin, state) as DecorationSet).find();
  const at = (pos: number) => decorations.filter((d) => d.from === pos).map((d) => (d as unknown as { type: { attrs?: Record<string, string> } }).type.attrs ?? {});
  const lines: string[] = [];
  state.doc.descendants((node, pos) => {
    if (at(pos).some((attrs) => attrs.class === 'edit2-toggle-hidden')) return false;
    const open = at(pos).find((attrs) => attrs.class === 'edit2-toggle-heading')?.['data-open'];
    if (node.isTextblock) lines.push(`${open ? (open === 'true' ? '▾ ' : '▸ ') : ''}${node.textContent}`);
    return true;
  });
  return lines;
}

/** The change as live editing brings it: the whole page anew, in which a block that nobody touched is the same object. */
function arrives(state: EditorState, change: (tr: Transaction) => void): EditorState {
  const tr = state.tr;
  change(tr);
  return state.apply(state.tr.replace(0, state.doc.content.size, new Slice(Fragment.from(tr.doc.content), 0, 0)));
}

/** The change as a page brings it that is loaded again: every block is a new object. */
const loadedAgain = (state: EditorState, change: (tr: Transaction) => void): EditorState =>
  arrives(state, (tr) => (change(tr), tr.replaceWith(0, tr.doc.content.size, schema.nodeFromJSON(tr.doc.toJSON()).content)));

test('a reader opens and folds headings, also in columns, and the page stays as it is', () => {
  const state = page(h('One', false), p('in one'), columnList.create(null, [column.create(null, [h('Two', true), p('in two')]), column.create(null, [p('beside')])]));
  assert.deepEqual(seen(state), ['▸ One']);
  const opened = turn(state, 'One', true);
  assert.deepEqual(seen(opened), ['▾ One', 'in one', '▾ Two', 'in two', 'beside']);
  const both = turn(opened, 'Two', false);
  assert.deepEqual(seen(both), ['▾ One', 'in one', '▸ Two', 'beside']);
  assert.deepEqual(seen(turn(both, 'One', false)), ['▸ One']);
  assert.ok(both.doc === state.doc); // not assert.equal: a failure would print both objects and use up the memory
});

test('what a reader opened or folded stays so, wherever others write', () => {
  const before = turn(turn(page(p('above'), h('One', false), p('in one'), h('Two', true), p('in two'), h('Three', true), p('last')), 'One', true), 'Two', false);
  const lines = ['above', '▾ One', 'in one', '▸ Two', '▾ Three', 'last'];
  assert.deepEqual(seen(before), lines);
  const write = (text: string, more: string) => (tr: Transaction) => void tr.insertText(more, tr.mapping.map(place(before, text)) + 1);
  for (const [what, change, after] of [
    ['above', write('above', 'x'), ['xabove', ...lines.slice(1)]],
    ['below', write('last', 'x'), [...lines.slice(0, 5), 'xlast']],
    ['in the heading itself', write('One', 'x'), ['above', '▾ xOne', ...lines.slice(2)]],
    ['above and below at once', (tr: Transaction) => (write('last', 'x')(tr), write('above', 'yz')(tr)), ['yzabove', ...lines.slice(1, 5), 'xlast']],
    ['a new line above, and one below', (tr: Transaction) => tr.insert(tr.doc.content.size, p('new')).insert(0, p('new')), ['new', ...lines, 'new']],
    ['the same page once more', () => {}, lines],
  ] as Array<[string, (tr: Transaction) => void, string[]]>) {
    assert.deepEqual(seen(arrives(before, change)), after, what);
    const tr = before.tr;
    change(tr);
    assert.deepEqual(seen(before.apply(tr)), after, `${what}, step by step`);
  }
});

test('what a reader opened stays so when the page is loaded again with a change above or below', () => {
  const before = turn(page(p('above'), h('One', false), p('in one')), 'One', true);
  assert.deepEqual(seen(loadedAgain(before, () => {})), ['above', '▾ One', 'in one']);
  assert.deepEqual(seen(loadedAgain(before, (tr) => tr.insert(0, p('new')))), ['new', 'above', '▾ One', 'in one']);
  assert.deepEqual(seen(loadedAgain(before, (tr) => tr.insert(tr.doc.content.size, p('new')))), ['above', '▾ One', 'in one', 'new']);
  // Changes on both sides of a heading that is a new object: it is as it is stored.
  assert.deepEqual(seen(loadedAgain(before, (tr) => tr.insert(tr.doc.content.size, p('new')).insert(0, p('new')))), ['new', 'above', '▸ One']);
});

test('a heading that is turned for everybody, or taken out, is as it is stored; the others stay', () => {
  const before = turn(turn(page(h('One', false), p('in one'), h('Two', false), p('in two')), 'One', true), 'Two', true);
  const setOpen = (text: string, open: boolean) => (tr: Transaction) => void tr.setNodeMarkup(place(before, text), undefined, { level: 2, collapsible: true, open });
  const opened = arrives(before, setOpen('One', true));
  assert.deepEqual(seen(opened), ['▾ One', 'in one', '▾ Two', 'in two']);
  assert.deepEqual(seen(arrives(opened, setOpen('One', false))), ['▸ One', '▾ Two', 'in two']);
  const gone = arrives(before, (tr) => tr.delete(0, place(before, 'in one')));
  assert.deepEqual(seen(gone), ['in one', '▾ Two', 'in two']);
  assert.deepEqual(seen(arrives(gone, (tr) => tr.insert(0, h('One', false)))), ['▸ One', '▾ Two', 'in two']);
});
