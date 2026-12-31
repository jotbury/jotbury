import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CommandProps } from '@tiptap/core';
import { wrapIn } from '@tiptap/pm/commands';
import { Schema, type Node as PmNode } from '@tiptap/pm/model';
import { EditorState, NodeSelection, TextSelection, type Transaction } from '@tiptap/pm/state';
import { TURN_INTO_ITEMS, turnIntoItem } from '@jotbury/shared';
import { LineSwitches, turnBlockInto, turnInto, turnSelectionInto } from '../src/extensions/turn-into.ts';

// The same content rules as the editor's own nodes (extensions/, editor/, StarterKit).
const color = { blockColor: { default: null } };
const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { group: 'block', content: 'inline*', attrs: color },
    heading: { group: 'block', content: 'inline*', attrs: { level: { default: 1 }, collapsible: { default: false }, open: { default: true }, ...color } },
    bulletList: { group: 'block', content: 'listItem+' },
    orderedList: { group: 'block', content: 'listItem+' },
    listItem: { content: 'paragraph block*' },
    taskList: { group: 'block', content: 'taskItem+' },
    taskItem: { content: 'inline*', attrs: { checked: { default: false }, indent: { default: 0 } } },
    toggle: { group: 'block', content: 'toggleSummary toggleContent', attrs: { open: { default: true } } },
    toggleSummary: { content: 'inline*' },
    toggleContent: { content: 'block+' },
    blockquote: { group: 'block', content: 'block+' },
    callout: { group: 'block', content: 'inline*', attrs: color },
    codeBlock: { group: 'block', content: 'text*', code: true, marks: '' },
    horizontalRule: { group: 'block' },
    text: { group: 'inline' },
    hardBreak: { group: 'inline', inline: true, linebreakReplacement: true },
    mention: { group: 'inline', inline: true, attrs: { kind: { default: 'user' }, id: { default: '' }, label: { default: '' } } },
    mathInline: { group: 'inline', inline: true, attrs: { latex: { default: '' } } },
  },
});
const n = schema.nodes;
type Inline = string | PmNode;
const inline = (parts: Inline[]) => parts.filter(Boolean).map((part) => (typeof part === 'string' ? schema.text(part) : part));
const p = (...parts: Inline[]) => n.paragraph.create(null, inline(parts));
const h = (text: string, attrs = {}) => n.heading.create({ level: 2, ...attrs }, schema.text(text));
const todo = (text: string, attrs = {}) => n.taskItem.create(attrs, inline([text]));
const todos = (...items: PmNode[]) => n.taskList.create(null, items);
const li = (...blocks: PmNode[]) => n.listItem.create(null, blocks);
const ul = (...items: PmNode[]) => n.bulletList.create(null, items);
const ol = (...items: PmNode[]) => n.orderedList.create(null, items);
const quote = (...blocks: PmNode[]) => n.blockquote.create(null, blocks);
const callout = (...parts: Inline[]) => n.callout.create(null, inline(parts));
const code = (text: string) => n.codeBlock.create(null, schema.text(text));
const toggle = (title: string, ...body: PmNode[]) =>
  n.toggle.create({ open: false }, [n.toggleSummary.create(null, inline([title])), n.toggleContent.create(null, body.length ? body : p())]);
const rule = () => n.horizontalRule.create();

const SHORT = { paragraph: 'p', bulletList: 'ul', orderedList: 'ol', listItem: 'li', taskList: 'todos', blockquote: 'quote', codeBlock: 'code' } as Record<string, string>;
/** The document in short: attributes only where they are not the usual ones. */
function show(node: PmNode): string {
  if (node.isText) return JSON.stringify(node.text);
  const { type, attrs } = node;
  const inside: string[] = [];
  node.forEach((child) => inside.push(show(child)));
  if (type === n.doc) return inside.join(' ');
  if (type === n.heading) return `h${attrs.level}${attrs.collapsible ? (attrs.open ? ' toggle' : ' closed') : ''}(${inside.join(' ')})`;
  if (type === n.taskItem) return `${attrs.checked ? 'x' : 'o'}${attrs.indent || ''}(${inside.join(' ')})`;
  if (type === n.toggle) return `toggle(${node.child(0).content.size ? show(node.child(0).child(0)) : ''} | ${node.child(1).content.content.map(show).join(' ')})`;
  return `${SHORT[type.name] ?? type.name}(${inside.join(' ')})`;
}
const allText = (doc: PmNode) => doc.textBetween(0, doc.content.size, ' ', '\n').split(/\s+/).filter(Boolean).join(' ');

function find(doc: PmNode, text: string): { from: number; to: number } {
  let from = -1;
  doc.descendants((node, pos) => {
    if (node.isText && node.text!.startsWith(text)) from = pos;
  });
  assert.notEqual(from, -1, `"${text}" is in the document`);
  return { from, to: from + text.length };
}

/** Turns the lines from `first` to `last` as the toolbar does; the editor's own two commands are the real one and a note. */
function select(blocks: PmNode[], first: string, last: string, id: string) {
  const doc = n.doc.create(null, blocks);
  doc.check();
  const state = EditorState.create({ doc, selection: TextSelection.create(doc, find(doc, first).from, find(doc, last).to) });
  const { tr } = state;
  const lists: string[] = [];
  turnSelectionInto(tr, id, { list: (kind) => lists.push(kind), quote: () => wrapIn(n.blockquote)(state, (own) => own.steps.forEach((s) => tr.step(s))) });
  tr.doc.check();
  return { tr, lists, after: show(tr.doc), selected: tr.doc.textBetween(tr.selection.from, tr.selection.to, ' ') };
}
const selected = (blocks: PmNode[], first: string, last: string, id: string) => select(blocks, first, last, id).after;

/** Turns the block `index` of the document as the menu of a block does. */
function block(blocks: PmNode[], index: number, id: string) {
  const doc = n.doc.create(null, blocks);
  doc.check();
  const { tr } = EditorState.create({ doc });
  let pos = 0;
  for (let i = 0; i < index; i++) pos += blocks[i].nodeSize;
  turnBlockInto(tr, id, pos);
  tr.doc.check();
  return { tr, after: show(tr.doc) };
}

const SOURCES: Record<string, { is: string[]; block: PmNode }> = {
  text: { is: ['paragraph'], block: p('AA') },
  heading: { is: ['h2'], block: h('AA') },
  'toggle heading': { is: ['toggleH2'], block: h('AA', { collapsible: true }) },
  bullets: { is: ['bulletList'], block: ul(li(p('one')), li(p('AA')), li(p('three'))) },
  'bullets in bullets': { is: ['bulletList'], block: ul(li(p('one'), ul(li(p('AA'), ul(li(p('deep')))), li(p('x'))))) },
  numbers: { is: ['orderedList'], block: ol(li(p('AA')), li(p('two'))) },
  'to-dos': { is: ['taskList'], block: todos(todo('one', { checked: true }), todo('AA'), todo('three', { indent: 1 })) },
  toggle: { is: ['toggle'], block: toggle('AA', p('inside'), ul(li(p('more')))) },
  quote: { is: ['blockquote'], block: quote(p('AA'), ul(li(p('q2'))), p('q3')) },
  callout: { is: ['callout'], block: callout('AA') },
};

test('every block the menus offer turns into every other one: no text is lost, and nothing stays as it was', () => {
  for (const [name, { is, block: source }] of Object.entries(SOURCES)) {
    for (const { id } of TURN_INTO_ITEMS) {
      const blocks = [p('up'), source, p('down')];
      const before = n.doc.create(null, blocks);
      const byBlock = block(blocks, 1, id);
      const bySelection = select(blocks, 'AA', 'AA', id);
      for (const [how, tr] of [['the menu of the block', byBlock.tr], ['the toolbar', bySelection.tr]] as const) {
        const label = `${name} into ${id} from ${how}`;
        assert.equal(allText(tr.doc), allText(before), label);
        assert.ok(tr.doc.firstChild!.eq(p('up')) && tr.doc.lastChild!.eq(p('down')), `${label}: the blocks around it stay`);
        // From the toolbar a quote is a switch, and lists are left to the editor's own switch.
        const switched = how === 'the toolbar' && (id === 'blockquote' || bySelection.lists.length > 0);
        if (!switched) assert.equal(show(tr.doc) === show(before), is.includes(id), label);
      }
      const { node } = turnIntoItem(id)!;
      let made = 0;
      byBlock.tr.doc.descendants((found) => void (made += found.type.name === node ? 1 : 0));
      assert.ok(made > (id === 'paragraph' ? 2 : 0), `${name} into ${id}: there is one`);
    }
  }
});

test('the block menu: every item of a list, the title of a toggle and every line of a quote turn', () => {
  const list = ul(li(p('one'), ul(li(p('two')), li(p('three'), rule()))), li(p('four')));
  assert.equal(block([list], 0, 'taskList').after, 'todos(o("one") o1("two") o1("three")) horizontalRule() todos(o("four"))');
  assert.equal(block([list], 0, 'orderedList').after, 'ol(li(p("one") ul(li(p("two")) li(p("three") horizontalRule()))) li(p("four")))');
  assert.equal(block([list], 0, 'h1').after, 'h1("one") h1("two") h1("three") horizontalRule() h1("four")');
  const tasks = todos(todo('one'), todo('two', { indent: 1 }), todo('three', { indent: 3 }), todo('four', { indent: 1 }), todo('five'));
  assert.equal(
    block([tasks], 0, 'bulletList').after,
    'ul(li(p("one") ul(li(p("two") ul(li(p("three")))) li(p("four")))) li(p("five")))',
  );
  assert.equal(block([toggle('title', h('in'), p('side'))], 0, 'toggleH1').after, 'h1 toggle("title") h2("in") p("side")');
  assert.equal(block([toggle('title')], 0, 'paragraph').after, 'p("title")');
  assert.equal(block([toggle('')], 0, 'callout').after, 'callout()');
  assert.equal(block([quote(p('one'), toggle('two'), rule())], 0, 'callout').after, 'callout("one") callout("two") horizontalRule()');
  assert.equal(block([quote(rule())], 0, 'h1').after, 'horizontalRule()');
  assert.equal(block([p('a'), quote(p('b'))], 1, 'blockquote').after, 'p("a") quote(p("b"))');
  assert.equal(block([todos(todo('b', { checked: true }))], 0, 'blockquote').after, 'quote(todos(x("b")))');
});

test('the block menu puts the cursor at the start of the text', () => {
  const { tr } = block([p('up'), ul(li(p('one')), li(p('two')))], 1, 'h1');
  assert.equal(tr.selection.$from.parent.textContent, 'one');
  assert.equal(tr.selection.$from.parentOffset, 0);
  assert.ok(tr.selection.empty);
});

test('the toolbar: a line leaves its to-do list, its bullets or its toggle; what hangs below it stays below it', () => {
  const nested = ul(li(p('one'), ul(li(p('two'), ul(li(p('deep')))), li(p('three')))), li(p('four')));
  assert.equal(selected([nested], 'two', 'two', 'h1'), 'ul(li(p("one"))) h1("two") ul(li(p("deep"))) ul(li(p("three"))) ul(li(p("four")))');
  assert.equal(selected([nested], 'two', 'two', 'taskList'), 'ul(li(p("one"))) todos(o("two")) ul(li(p("deep"))) ul(li(p("three"))) ul(li(p("four")))');
  assert.equal(selected([todos(todo('one', { checked: true }), todo('two'))], 'two', 'two', 'paragraph'), 'todos(x("one")) p("two")');
  assert.equal(selected([ul(li(p('one'), todos(todo('two'))))], 'two', 'two', 'callout'), 'ul(li(p("one"))) callout("two")');
  assert.equal(selected([toggle('title', p('in'))], 'title', 'in', 'callout'), 'callout("title") callout("in")');
});

test('the toolbar: every selected line turns, and one that is a to-do already keeps its tick', () => {
  const mixed = [p('one'), todos(todo('two', { checked: true }), todo('three', { indent: 2 })), p('four'), toggle('five')];
  assert.equal(selected(mixed, 'one', 'five', 'taskList'), 'todos(o("one") x("two") o2("three") o("four") o("five"))');
  assert.equal(selected(mixed, 'one', 'five', 'bulletList'), 'ul(li(p("one")) li(p("two") ul(li(p("three")))) li(p("four")) li(p("five")))');
  assert.equal(selected(mixed, 'one', 'five', 'toggle'), 'toggle("one" | p()) toggle("two" | p()) toggle("three" | p()) toggle("four" | p()) toggle("five" | p())');
  assert.equal(selected([ul(li(p('one'))), p('two')], 'one', 'two', 'bulletList'), 'ul(li(p("one")) li(p("two")))');
  assert.equal(selected([ol(li(p('one'))), p('two')], 'one', 'two', 'bulletList'), 'ul(li(p("one")) li(p("two")))');
});

test('the toolbar leaves lines that are all in lists to the editor when they are to be a list', () => {
  const { lists, tr } = select([ul(li(p('one')), li(p('two')))], 'one', 'two', 'orderedList');
  assert.deepEqual(lists, ['orderedList']);
  assert.equal(tr.docChanged, false);
});

test('Text: out of a quote and out of a further line of a bullet; a heading in a quote stays in it', () => {
  assert.equal(selected([quote(p('one'), p('two'))], 'one', 'one', 'paragraph'), 'p("one") quote(p("two"))');
  assert.equal(selected([quote(h('one'))], 'one', 'one', 'paragraph'), 'quote(p("one"))');
  assert.equal(selected([ul(li(p('one'), p('two'), p('three')))], 'two', 'two', 'paragraph'), 'ul(li(p("one"))) p("two") p("three")');
  assert.equal(selected([ul(li(p('one'), p('two')))], 'two', 'two', 'h1'), 'ul(li(p("one") h1("two")))');
});

test('Quote from the toolbar: around the blocks, else around the plain lines, and out of the quote again', () => {
  assert.equal(selected([p('one'), todos(todo('two', { checked: true }))], 'one', 'two', 'blockquote'), 'quote(p("one") todos(x("two")))');
  assert.equal(selected([todos(todo('one'), todo('two'), todo('three'))], 'two', 'three', 'blockquote'), 'todos(o("one")) quote(p("two") p("three"))');
  assert.equal(selected([ul(li(p('one'), p('two')))], 'one', 'one', 'blockquote'), 'quote(p("one")) p("two")');
  assert.equal(selected([ul(li(p('one'), p('two')))], 'one', 'two', 'blockquote'), 'quote(p("one") p("two"))');
  assert.equal(selected([quote(todos(todo('one', { checked: true })), p('two'))], 'one', 'one', 'blockquote'), 'todos(x("one")) quote(p("two"))');
});

test('Heading makes a plain heading of a toggle heading, Toggle heading an open one, and the colour stays', () => {
  const closed = h('one', { collapsible: true, open: false, blockColor: 'red' });
  assert.equal(selected([closed], 'one', 'one', 'h2'), 'h2("one")');
  const { tr, after } = select([closed], 'one', 'one', 'toggleH3');
  assert.equal(after, 'h3 toggle("one")');
  assert.equal(tr.doc.firstChild!.attrs.blockColor, 'red');
  assert.equal(select([closed], 'one', 'one', 'callout').tr.doc.firstChild!.attrs.blockColor, 'red');
});

test('Code writes out what it cannot hold: a mention, a formula and a line break', () => {
  const line = [
    'ask ',
    n.mention.create({ id: 'u1', label: 'Ann' }),
    ' by ',
    n.mention.create({ kind: 'date', id: '2026-12-24' }),
    ' for ',
    n.mathInline.create({ latex: 'x^2' }),
    n.hardBreak.create(),
    'end',
  ];
  assert.equal(selected([p(...line)], 'ask', 'end', 'codeBlock'), 'code("ask @Ann by 2026-12-24 for $x^2$\\nend")');
  assert.equal(block([callout(...line)], 0, 'codeBlock').after, 'code("ask @Ann by 2026-12-24 for $x^2$\\nend")');
  assert.equal(block([code('one\ntwo')], 0, 'bulletList').after, 'ul(li(p("one" hardBreak() "two")))');
  assert.equal(block([code('one\ntwo')], 0, 'codeBlock').after, 'p("one" hardBreak() "two")');
});

test('the selection stays on its text, also when the text gets shorter or longer', () => {
  assert.equal(select([p('a'), todos(todo('one'), todo('two')), p('b')], 'one', 'two', 'h1').selected, 'one two');
  assert.equal(select([p('a'), ul(li(p('one'), ul(li(p('two')))))], 'one', 'two', 'taskList').selected, 'one two');
  assert.equal(select([toggle('one', p('two'))], 'one', 'two', 'bulletList').selected, 'one two');
  assert.equal(select([p(n.mention.create({ id: 'u1', label: 'Ann' }), 'end')], 'end', 'end', 'codeBlock').tr.selection.$to.parent.textContent, '@Annend');
});

test('nothing changes without a line, a block or a known name', () => {
  const doc = n.doc.create(null, [rule(), p('one')]);
  const same = (change: (tr: Transaction) => void, state = EditorState.create({ doc })) => {
    const { tr } = state;
    change(tr);
    assert.equal(tr.docChanged, false);
  };
  const none = { list: () => assert.fail(), quote: () => assert.fail() };
  same((tr) => turnSelectionInto(tr, 'h1', none), EditorState.create({ doc, selection: NodeSelection.create(doc, 0) }));
  same((tr) => turnSelectionInto(tr, 'nope', none), EditorState.create({ doc, selection: TextSelection.create(doc, 2) }));
  same((tr) => turnBlockInto(tr, 'nope', 1));
  same((tr) => turnBlockInto(tr, 'h1', doc.content.size));
});

test('a selection that is not of text, as that of table cells, is kept by the editor', () => {
  const doc = n.doc.create(null, [todos(todo('one'))]);
  const { tr } = EditorState.create({ doc, selection: NodeSelection.create(doc, 0) });
  turnSelectionInto(tr, 'h1', { list: () => assert.fail(), quote: () => assert.fail() });
  assert.equal(show(tr.doc), 'h1("one")');
});

test('turnInto: with a block it is that block, without one the selection with the editor\'s own commands', () => {
  const doc = n.doc.create(null, [ul(li(p('one'))), p('two')]);
  const calls: string[] = [];
  const commands = Object.fromEntries(
    ['toggleBulletList', 'toggleOrderedList', 'toggleBlockquote'].map((name) => [name, () => Boolean(calls.push(name))]),
  );
  const run = (id: string, blockPos?: number) => {
    const { tr } = EditorState.create({ doc, selection: TextSelection.create(doc, 3) });
    assert.equal(turnInto(id, blockPos)({ tr, commands } as unknown as CommandProps), true);
    return show(tr.doc);
  };
  assert.equal(run('h1', 9), 'ul(li(p("one"))) h1("two")');
  assert.equal(run('h1'), 'h1("one") p("two")');
  for (const id of ['bulletList', 'orderedList', 'blockquote']) assert.equal(run(id), show(doc));
  assert.deepEqual(calls, ['toggleBulletList', 'toggleOrderedList', 'toggleBlockquote']);
});

test('the switches for a heading and the two lists turn the lines the editor\'s own ones leave alone, and are those for all others', () => {
  const switches = (LineSwitches.config.addCommands as unknown as () => Record<string, (attrs?: { level: number }) => (props: CommandProps) => boolean>)();
  const run = (blocks: PmNode[], first: string, last: string, name: string) => {
    const doc = n.doc.create(null, blocks);
    const { tr } = EditorState.create({ doc, selection: TextSelection.create(doc, find(doc, first).from, find(doc, last).to) });
    const own: unknown[] = [];
    const commands = { toggleNode: (...args: unknown[]) => own.push('node', ...args), toggleList: (...args: unknown[]) => own.push('list', ...args) };
    assert.ok(switches[name](name === 'toggleHeading' ? { level: 2 } : undefined)({ tr, commands } as unknown as CommandProps));
    tr.doc.check();
    if (own.length > 0) assert.equal(tr.docChanged, false);
    return own.length > 0 ? own : show(tr.doc);
  };
  const made: Record<string, { line: string; own: unknown[] }> = {
    toggleHeading: { line: 'h2("one")', own: ['node', 'heading', 'paragraph', { level: 2 }] },
    toggleBulletList: { line: 'ul(li(p("one")))', own: ['list', 'bulletList', 'listItem'] },
    toggleOrderedList: { line: 'ol(li(p("one")))', own: ['list', 'orderedList', 'listItem'] },
  };
  for (const [name, { line, own }] of Object.entries(made)) {
    assert.equal(run([todos(todo('one'), todo('two'))], 'one', 'one', name), `${line} todos(o("two"))`);
    assert.equal(run([toggle('one', p('in'))], 'one', 'one', name), `${line} p("in")`);
    for (const blocks of [[p('one')], [h('one')], [h('one', { collapsible: true })], [quote(p('one'), p('two'))], [callout('one')], [ul(li(p('one')))], [toggle('t', p('one'))]]) {
      assert.deepEqual(run(blocks, 'one', 'one', name), own);
    }
    // One line that the editor leaves alone is enough: all of them turn.
    assert.equal(run([p('a'), todos(todo('one'))], 'a', 'one', name), name === 'toggleHeading' ? 'h2("a") h2("one")' : line.replace('li(', 'li(p("a")) li('));
  }
  // A bullet with bullets below it stands in the way of a heading only, and only on its first line.
  const nested = [ul(li(p('one'), p('more'), ul(li(p('below')))))];
  assert.equal(run(nested, 'one', 'one', 'toggleHeading'), 'h2("one") p("more") ul(li(p("below")))');
  for (const line of ['more', 'below']) assert.deepEqual(run(nested, line, line, 'toggleHeading'), made.toggleHeading.own);
  for (const name of ['toggleBulletList', 'toggleOrderedList']) assert.deepEqual(run(nested, 'one', 'one', name), made[name].own);
});
