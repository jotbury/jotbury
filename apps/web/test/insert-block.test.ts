import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extensions, type Command, type CommandProps, type RawCommands } from '@tiptap/core';
import { Schema, type Node as PmNode } from '@tiptap/pm/model';
import { EditorState, NodeSelection, TextSelection } from '@tiptap/pm/state';
import { behindClicked, insertBlock, insertFor, insertPasted } from '../src/extensions/insert-block.ts';

// The same content rules as the editor's own nodes (extensions/, StarterKit).
const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { group: 'block', content: 'inline*' },
    heading: { group: 'block', content: 'inline*' },
    bulletList: { group: 'block', content: 'listItem+' },
    listItem: { content: 'paragraph block*' },
    taskList: { group: 'block', content: 'taskItem+' },
    taskItem: { content: 'inline*' },
    column: { group: 'block', content: 'block+' },
    horizontalRule: { group: 'block' },
    mathInline: { group: 'inline', inline: true },
    text: { group: 'inline' },
  },
});
const n = schema.nodes;
const line = (type: string) => (value = '') => n[type].create(null, value ? schema.text(value) : null);
const [p, h, todo] = ['paragraph', 'heading', 'taskItem'].map(line);
const wrap = (type: string) => (...content: PmNode[]) => n[type].create(null, content);
const [ul, li, todos, column] = ['bulletList', 'listItem', 'taskList', 'column'].map(wrap);
const rule = n.horizontalRule.create();
const RULE = { type: 'horizontalRule' };

// The editor's own insert commands, on a transaction.
const own = extensions.Commands.config.addCommands!.call({} as never) as RawCommands;
type Insert = typeof insertBlock | typeof insertPasted;

/** Puts `content` in where the text `at` begins, plus `offset` ('': the first empty line), then types "|". */
function typed(blocks: PmNode[], at: string, offset: number, content: object, insert: Insert | ((block: object) => Command) = insertBlock, length = 0): string {
  const doc = n.doc.create(null, blocks);
  doc.check();
  let pos = -1;
  doc.descendants((node, where) => {
    if (pos < 0 && node.isTextblock && node.textContent === at) pos = where + 1 + offset;
  });
  assert.notEqual(pos, -1);
  const { tr } = EditorState.create({ doc, selection: TextSelection.create(doc, pos, pos + length) });
  const props = { tr, dispatch: () => {}, editor: { options: {}, schema } } as unknown as CommandProps;
  props.commands = {
    insertContentAt: (...args: Parameters<RawCommands['insertContentAt']>) => own.insertContentAt!(...args)(props),
    insertContent: (...args: Parameters<RawCommands['insertContent']>) => own.insertContent!(...args)(props),
  } as unknown as CommandProps['commands'];
  assert.equal(insert(content as never)(props), true);
  tr.doc.check();
  assert.ok(tr.selection instanceof TextSelection && tr.selection.empty, 'a cursor, nothing selected');
  return tr.insertText('|').doc.content.toString().slice(1, -1);
}

test('on an empty line: the block takes its place, and the cursor is on an empty line of its own behind it', () => {
  assert.equal(typed([p()], '', 0, RULE), 'horizontalRule, paragraph("|")');
  assert.equal(typed([p('a'), p(), p('b')], '', 0, RULE), 'paragraph("a"), horizontalRule, paragraph("|"), paragraph("b")');
  assert.equal(typed([p(), h('b')], '', 0, RULE), 'horizontalRule, paragraph("|"), heading("b")');
});

test('a list or a divider below is never selected', () => {
  assert.equal(typed([p(), ul(li(p('b')))], '', 0, RULE), 'horizontalRule, paragraph("|"), bulletList(listItem(paragraph("b")))');
  assert.equal(typed([p(), rule], '', 0, RULE), 'horizontalRule, paragraph("|"), horizontalRule');
});

test('an empty line that is already there is used; an empty heading is not', () => {
  assert.equal(typed([p(), p(), p('b')], '', 0, RULE), 'horizontalRule, paragraph("|"), paragraph("b")');
  assert.equal(typed([p(), h()], '', 0, RULE), 'horizontalRule, paragraph("|"), heading');
});

test('inside another block the cursor stays in it', () => {
  assert.equal(typed([column(p()), p('b')], '', 0, RULE), 'column(horizontalRule, paragraph("|")), paragraph("b")');
  assert.equal(typed([ul(li(p('a'), p())), p('b')], '', 0, RULE), 'bulletList(listItem(paragraph("a"), horizontalRule, paragraph("|"))), paragraph("b")');
});

test('in a line of text: before it, after it and in the middle, every letter stays', () => {
  assert.equal(typed([p('a'), p('text'), p('b')], 'text', 0, RULE), 'paragraph("a"), horizontalRule, paragraph("|text"), paragraph("b")');
  assert.equal(typed([p('text'), p('b')], 'text', 4, RULE), 'paragraph("text"), horizontalRule, paragraph("|"), paragraph("b")');
  assert.equal(typed([p('text'), p('b')], 'text', 2, RULE), 'paragraph("te"), horizontalRule, paragraph("|xt"), paragraph("b")');
  assert.equal(typed([todos(todo('text'))], 'text', 2, RULE), 'taskList(taskItem("te")), horizontalRule, taskList(taskItem("|xt"))');
  assert.equal(typed([todos(todo('text'))], 'text', 0, RULE), 'taskList(taskItem), horizontalRule, taskList(taskItem("|text"))');
  assert.equal(typed([ul(li(p('text')))], 'text', 0, RULE), 'bulletList(listItem(paragraph, horizontalRule, paragraph("|text")))');
});

test('selected text is replaced, as before', () => {
  assert.equal(typed([p('text')], 'text', 0, RULE, insertBlock, 2), 'paragraph, horizontalRule, paragraph("|xt")');
});

test('pasted: behind a block that ends it, and in the text when text ends it', () => {
  assert.equal(typed([p(), p('b')], '', 0, [p('x').toJSON(), RULE], insertPasted), 'paragraph("x"), horizontalRule, paragraph("|"), paragraph("b")');
  assert.equal(typed([p('text')], 'text', 2, [RULE], insertPasted), 'paragraph("te"), horizontalRule, paragraph("|xt")');
  assert.equal(typed([p(), p('b')], '', 0, [RULE, p('x').toJSON()], insertPasted), 'horizontalRule, paragraph("x|"), paragraph("b")');
});

/** What there is after "|" has been put in from the menu with what is selected from `from` to `to`; without `to` the block or formula there. */
function pastedOver(blocks: PmNode[], from: number, to?: number): string {
  const doc = n.doc.create(null, blocks);
  doc.check();
  const selection = to === undefined ? NodeSelection.create(doc, from) : TextSelection.create(doc, from, to);
  const { tr } = EditorState.create({ doc, selection });
  assert.equal(behindClicked({ tr } as CommandProps), true);
  tr.insertText('|').doc.check();
  return tr.doc.content.toString().slice(1, -1);
}

test('from the menu: a clicked block without text stays, and what is put in comes on a line of its own behind it', () => {
  assert.equal(pastedOver([p('a'), rule, p('b')], 3), 'paragraph("a"), horizontalRule, paragraph("|"), paragraph("b")');
  assert.equal(pastedOver([rule, p(), p('b')], 0), 'horizontalRule, paragraph("|"), paragraph("b")');
  assert.equal(pastedOver([ul(li(p('a'), rule)), p('b')], 5), 'bulletList(listItem(paragraph("a"), horizontalRule, paragraph("|"))), paragraph("b")');
});

test('from the menu: a clicked formula stays, and what is put in comes behind it in the line', () => {
  const line = n.paragraph.create(null, [schema.text('a'), n.mathInline.create(), schema.text('b')]);
  assert.equal(pastedOver([line], 2), 'paragraph("a", mathInline, "|b")');
});

test('from the menu: marked text gives way, a block with text in it too, and at a cursor nothing does', () => {
  assert.equal(pastedOver([p('text')], 1, 3), 'paragraph("|xt")');
  assert.equal(pastedOver([p('text')], 2, 2), 'paragraph("t|ext")');
  assert.equal(pastedOver([p('a'), p('text'), p('b')], 3), 'paragraph("a"), paragraph("|"), paragraph("b")');
});

test('what the editor refuses to put in moves nothing', () => {
  const props = { tr: EditorState.create({ doc: n.doc.create(null, [rule]), selection: NodeSelection.create(n.doc.create(null, [rule]), 0) }).tr } as CommandProps;
  props.commands = { insertContentAt: () => false, insertContent: () => false } as unknown as CommandProps['commands'];
  for (const insert of [insertBlock, insertPasted]) assert.equal(insert(RULE)(props), false);
  assert.equal(props.tr.docChanged || props.tr.selectionSet, false);
});

test('for what was typed to get it: only that goes, and the text of the line stays below', () => {
  const link = (block: object) => insertFor('/link', block);
  assert.equal(typed([p('a'), p('/link'), p('b')], '/link', 5, RULE, link), 'paragraph("a"), horizontalRule, paragraph("|"), paragraph("b")');
  assert.equal(typed([p('some /linktext')], 'some /linktext', 10, RULE, link), 'horizontalRule, paragraph("|some text")');
});

test('for what was typed to get it, and that is not in front of the cursor any more: nothing else goes', () => {
  const link = (block: object) => insertFor('/link', block);
  assert.equal(typed([p('hello you')], 'hello you', 9, RULE, link), 'paragraph("hello you"), horizontalRule, paragraph("|")');
  assert.equal(typed([p('abc')], 'abc', 3, RULE, link), 'paragraph("abc"), horizontalRule, paragraph("|")');
  assert.equal(typed([p('abc')], 'abc', 3, RULE, (block) => insertFor('', block)), 'paragraph("abc"), horizontalRule, paragraph("|")');
  assert.equal(typed([p()], '', 0, RULE, (block) => insertFor('', block)), 'horizontalRule, paragraph("|")');
});
