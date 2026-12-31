import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Schema, type Node as PmNode } from '@tiptap/pm/model';
import { EditorState, NodeSelection, TextSelection, type Transaction } from '@tiptap/pm/state';
import { enterToggle, leaveTaskList, placeBlock, setToggleOpen } from '../src/extensions/replace-block.ts';

// The same content rules as the editor's own nodes (extensions/todo.tsx, toggle.tsx, edit2/columns.tsx, StarterKit).
const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { group: 'block', content: 'inline*' },
    heading: { group: 'block', content: 'inline*' },
    bulletList: { group: 'block', content: 'listItem+' },
    listItem: { content: 'paragraph block*' },
    taskList: { group: 'block', content: 'taskItem+' },
    taskItem: { content: 'inline*', attrs: { checked: { default: false } } },
    toggle: { group: 'block', content: 'toggleSummary toggleContent', attrs: { open: { default: true } } },
    toggleSummary: { content: 'inline*' },
    toggleContent: { content: 'block+' },
    columnList: { group: 'block', content: 'column{2,5}' },
    column: { content: 'block+' },
    horizontalRule: { group: 'block' },
    text: { group: 'inline' },
  },
});
const n = schema.nodes;
const p = (value = '') => n.paragraph.create(null, value ? schema.text(value) : null);
const h = (value: string) => n.heading.create(null, schema.text(value));
const todo = (value = '', checked = false) => n.taskItem.create({ checked }, value ? schema.text(value) : null);
const todos = (...items: PmNode[]) => n.taskList.create(null, items);
const bullets = (...items: PmNode[]) => n.bulletList.create(null, items.map((i) => n.listItem.create(null, i)));
const toggle = (title: string, body: PmNode[], open = true) =>
  n.toggle.create({ open }, [n.toggleSummary.create(null, title ? schema.text(title) : null), n.toggleContent.create(null, body)]);

/** The document with the cursor drawn as "|". */
function show(tr: Transaction): string {
  const { from, empty } = tr.selection;
  assert.ok(empty, 'a cursor, not a selection');
  tr.doc.check();
  return EditorState.create({ doc: tr.doc }).tr.insertText('|', from).doc.content.toString().replace(/^<|>$/g, '');
}

/** A transaction on a document of `blocks` with the cursor where the text `at` starts plus `offset`, or at position `at`. */
function start(blocks: PmNode[], at: string | number, offset = 0): Transaction {
  const doc = n.doc.create(null, blocks);
  doc.check();
  let pos = typeof at === 'number' ? at : -1;
  doc.descendants((node, where) => {
    if (typeof at === 'string' && node.isText && node.text === at) pos = where + offset;
  });
  assert.notEqual(pos, -1);
  return EditorState.create({ doc, selection: TextSelection.create(doc, pos) }).tr;
}
const never = () => assert.fail('nothing to lift out');
const toTodo = (text: PmNode['content']) => todos(n.taskItem.create(null, text));
const columns = () => n.columnList.create(null, [n.column.create(null, p()), n.column.create(null, p())]);

test('placeBlock: an empty page, the last line and a middle line become the block, with the cursor in it', () => {
  let tr = start([p()], 1);
  assert.equal(placeBlock(tr, never, toTodo), true);
  assert.equal(show(tr), 'taskList(taskItem("|"))');

  tr = start([p('above'), p()], 8);
  assert.equal(placeBlock(tr, never, toTodo), true);
  assert.equal(show(tr), 'paragraph("above"), taskList(taskItem("|"))');

  tr = start([p('above'), p(), p('below')], 8);
  assert.equal(placeBlock(tr, never, toTodo), true);
  assert.equal(show(tr), 'paragraph("above"), taskList(taskItem("|")), paragraph("below")');
});

test('placeBlock: the text of the line moves in and the cursor keeps its place in it', () => {
  const tr = start([p('above'), h('buy milk'), p('below')], 'buy milk', 4);
  assert.equal(placeBlock(tr, never, toTodo), true);
  assert.equal(show(tr), 'paragraph("above"), taskList(taskItem("buy |milk")), paragraph("below")');
});

test('placeBlock keepLine: an empty line is replaced, a line with text stays below the block', () => {
  let tr = start([p('above'), p()], 8);
  assert.equal(placeBlock(tr, never, columns, true), true);
  assert.equal(show(tr), 'paragraph("above"), columnList(column(paragraph("|")), column(paragraph))');

  tr = start([p('buy milk'), p('below')], 'buy milk', 3);
  assert.equal(placeBlock(tr, never, columns, true), true);
  assert.equal(show(tr), 'columnList(column(paragraph("|")), column(paragraph)), paragraph("buy milk"), paragraph("below")');
});

test('placeBlock: the first line of a list item is lifted out first', () => {
  const tr = start([bullets(p('one'))], 'one', 3);
  const lift = () => tr.replaceWith(0, tr.doc.content.size, p('one')).setSelection(TextSelection.create(tr.doc, 4));
  assert.equal(placeBlock(tr, lift, toTodo), true);
  assert.equal(show(tr), 'taskList(taskItem("one|"))');
});

test('placeBlock: nothing changes where the block cannot stand, or where the cursor is not in a line of text', () => {
  const inTodo = start([todos(todo('one'))], 'one');
  assert.equal(placeBlock(inTodo, () => undefined, toTodo), false);
  assert.equal(inTodo.docChanged, false);

  const doc = n.doc.create(null, [n.horizontalRule.create()]);
  const onRule = EditorState.create({ doc, selection: NodeSelection.create(doc, 0) }).tr;
  assert.equal(placeBlock(onRule, () => undefined, toTodo), false);
  assert.equal(onRule.docChanged, false);
});

test('leaveTaskList: an empty to-do becomes an empty line, the to-dos around it stay as they are', () => {
  let tr = start([todos(todo('one', true), todo()), p('below')], 7);
  assert.equal(leaveTaskList(tr), true);
  assert.equal(show(tr), 'taskList(taskItem("one")), paragraph("|"), paragraph("below")');
  assert.equal(tr.doc.child(0).child(0).attrs.checked, true);

  tr = start([todos(todo())], 2);
  assert.equal(leaveTaskList(tr), true);
  assert.equal(show(tr), 'paragraph("|")');

  tr = start([todos(todo(), todo('two', true))], 2);
  assert.equal(leaveTaskList(tr), true);
  assert.equal(show(tr), 'paragraph("|"), taskList(taskItem("two"))');

  tr = start([p('above'), todos(todo('one'), todo(), todo('three'))], 14);
  assert.equal(leaveTaskList(tr), true);
  assert.equal(show(tr), 'paragraph("above"), taskList(taskItem("one")), paragraph("|"), taskList(taskItem("three"))');
});

test('leaveTaskList leaves everything else to the editor', () => {
  for (const tr of [start([todos(todo('one'))], 'one', 3), start([p()], 1)]) {
    assert.equal(leaveTaskList(tr), false);
    assert.equal(tr.docChanged, false);
  }
});

test('enterToggle: the text after the cursor becomes the first line inside, an empty first line is used as it is', () => {
  let tr = start([toggle('Title', [p()])], 'Title', 5);
  assert.equal(enterToggle(tr), true);
  assert.equal(show(tr), 'toggle(toggleSummary("Title"), toggleContent(paragraph("|")))');

  tr = start([p('above'), toggle('Title', [p('body')])], 'Title', 5);
  assert.equal(enterToggle(tr), true);
  assert.equal(show(tr), 'paragraph("above"), toggle(toggleSummary("Title"), toggleContent(paragraph("|"), paragraph("body")))');

  tr = start([toggle('Title', [p()])], 'Title', 2);
  assert.equal(enterToggle(tr), true);
  assert.equal(show(tr), 'toggle(toggleSummary("Ti"), toggleContent(paragraph("|tle"), paragraph))');

  tr = start([toggle('Title', [n.horizontalRule.create()])], 'Title', 5);
  assert.equal(enterToggle(tr), true);
  assert.equal(show(tr), 'toggle(toggleSummary("Title"), toggleContent(paragraph("|"), horizontalRule))');
});

test('enterToggle opens a closed toggle, and does nothing outside a title', () => {
  const closed = start([toggle('Title', [p('body')], false)], 'Title', 5);
  assert.equal(enterToggle(closed), true);
  assert.equal(closed.doc.child(0).attrs.open, true);

  const inBody = start([toggle('Title', [p('body')])], 'body');
  assert.equal(enterToggle(inBody), false);
  assert.equal(inBody.docChanged, false);
});

test('setToggleOpen: a cursor in the part that is hidden moves to the end of the title, any other one stays', () => {
  const blocks = [p('above'), toggle('Title', [p('body')]), p('below')];
  let tr = start(blocks, 'body', 2);
  setToggleOpen(tr, 7, false);
  assert.equal(tr.doc.child(1).attrs.open, false);
  assert.equal(show(tr), 'paragraph("above"), toggle(toggleSummary("Title|"), toggleContent(paragraph("body"))), paragraph("below")');

  for (const [at, expected] of [['above', '"|above"'], ['Title', '"|Title"'], ['below', '"|below"']]) {
    tr = start(blocks, at);
    setToggleOpen(tr, 7, false);
    assert.ok(show(tr).includes(expected), at);
  }

  tr = start(blocks, 'body', 2);
  setToggleOpen(tr, 7, true);
  assert.ok(show(tr).includes('"bo|dy"'));
});
