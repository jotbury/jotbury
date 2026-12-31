import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { JSONContent } from '@tiptap/core';
import { Schema, type Node as PmNode } from '@tiptap/pm/model';
import * as Y from 'yjs';
import { prosemirrorToYDoc } from 'y-prosemirror';
import { carryInto, liveJson, LiveTrail, myChanges, withChanges } from '../src/editor/collab/live-trail.ts';
import { schema as basic } from './live-people.ts';

// Somebody comes back to live editing with words that are not stored, and others have changed the page meanwhile. What each
// of them changed stays, once. Where that is not certain, the person chooses and nothing is touched.

const { nodes, marks } = basic.spec;
const schema = new Schema({
  nodes: (nodes as { append(more: object): typeof nodes }).append({
    column: { content: 'block+' },
    columnList: { group: 'block', content: 'column column+' },
    databaseView: { group: 'block', attrs: { databaseId: {} } },
    horizontalRule: { group: 'block' },
    picture: { group: 'block', attrs: { imageId: {}, width: { default: 100 } } },
  }),
  marks,
});
const n = schema.nodes;

const words = (text: string) => (text ? schema.text(text) : null);
const p = (text = '') => n.paragraph.create(null, words(text));
const h = (text = '') => n.heading.create(null, words(text));
const li = (text: string, ...more: PmNode[]) => n.listItem.create(null, [p(text), ...more]);
const ul = (...items: (string | PmNode)[]) => n.bulletList.create(null, items.map((item) => (typeof item === 'string' ? li(item) : item)));
const ol = (start: number, ...items: string[]) => n.orderedList.create({ start }, items.map((item) => li(item)));
const todo = (text: string, checked = false) => n.taskItem.create({ checked }, words(text));
const todos = (...items: (string | PmNode)[]) => n.taskList.create(null, items.map((item) => (typeof item === 'string' ? todo(item) : item)));
const table = (...rows: string[][]) => n.table.create(null, rows.map((row) => n.tableRow.create(null, row.map((cell) => n.tableCell.create(null, p(cell))))));
const toggle = (title: string, ...blocks: PmNode[]) => n.toggle.create(null, [n.toggleSummary.create(null, words(title)), n.toggleContent.create(null, blocks)]);
const columns = (...texts: string[]) => n.columnList.create(null, texts.map((text) => n.column.create(null, p(text))));
const code = (text: string) => n.codeBlock.create(null, words(text));
const image = (imageId: string, width = 100) => n.picture.create({ imageId, width });
const database = (databaseId: string) => n.databaseView.create({ databaseId });
const line = () => n.horizontalRule.create();

type Block = string | PmNode;
const page = (blocks: Block[]): PmNode => n.doc.create(null, blocks.map((of) => (typeof of === 'string' ? p(of) : of)));
const json = (doc: PmNode): JSONContent => doc.toJSON() as JSONContent;
/** As text: two documents would be written out whole when a check fails. */
const said = (doc: PmNode): string => JSON.stringify(doc.toJSON());
const liveNode = (doc: Y.Doc): PmNode => schema.nodeFromJSON(liveJson(doc));

/** Every block and every point of a list in the live document: which object it is, and what it says. */
function objects(doc: Y.Doc): Map<string, string> {
  const all = new Map<string, string>();
  const visit = (part: Y.XmlFragment, isPage: boolean) => {
    for (const child of part.toArray()) {
      if (!(child instanceof Y.XmlElement)) continue;
      const { client, clock } = child._item!.id;
      all.set(`${client}:${clock}`, child.toString());
      if (isPage) visit(child, false);
    }
  };
  visit(doc.getXmlFragment('default'), true);
  return all;
}

/** Null when the person has to choose. Otherwise the page as it is then, and the trail of it. */
function merge(base: PmNode, mine: PmNode, live: PmNode, bases: Array<JSONContent | null> = [json(base)]) {
  const doc = prosemirrorToYDoc(live, 'default');
  const state = Y.encodeStateAsUpdate(doc);
  const before = objects(doc);
  const trail = carryInto(doc, mine, bases);
  if (trail === null) {
    assert.ok(Buffer.compare(Y.encodeStateAsUpdate(doc), state) === 0, 'nothing is touched');
    return null;
  }
  assert.ok(trail instanceof LiveTrail);
  const now = liveNode(doc);
  assert.equal(said(trail.latest), said(now), 'the trail knows what is on screen');
  return { page: now, trail, before, after: objects(doc) };
}

interface Case {
  name: string;
  base: Block[];
  mine: Block[];
  live: Block[];
  /** Null: the person chooses. */
  then: Block[] | null;
}

const CASES: Case[] = [
  { name: 'each in lines of their own', base: ['a', 'b', 'c'], mine: ['a', 'b mine', 'c'], live: ['a theirs', 'b', 'c theirs'], then: ['a theirs', 'b mine', 'c theirs'] },
  { name: 'in lines next to each other', base: ['a', 'b'], mine: ['a mine', 'b'], live: ['a', 'b theirs'], then: ['a mine', 'b theirs'] },
  { name: 'the same line', base: ['a', 'b'], mine: ['a mine', 'b'], live: ['a theirs', 'b'], then: null },
  { name: 'the same line, in the same way', base: ['a', 'b'], mine: ['a more', 'b'], live: ['a more', 'b theirs'], then: ['a more', 'b theirs'] },
  { name: 'the kind of a block changed here, its words there', base: ['a', 'b'], mine: [h('a'), 'b'], live: ['a theirs', 'b'], then: null },
  { name: 'removed here, changed there', base: ['a', 'b'], mine: ['b'], live: ['a theirs', 'b'], then: null },
  { name: 'changed here, removed there', base: ['a', 'b'], mine: ['a mine', 'b'], live: ['b'], then: null },
  { name: 'removed here, others changed another line', base: ['a', 'b', 'c'], mine: ['a', 'c'], live: ['a theirs', 'b', 'c'], then: ['a theirs', 'c'] },
  { name: 'removed by both', base: ['a', 'b', 'c'], mine: ['a', 'c'], live: ['a', 'c theirs'], then: ['a', 'c theirs'] },
  { name: 'everything removed, a part of it by each', base: ['a', 'b'], mine: ['a'], live: ['b'], then: null },

  { name: 'new lines at the same place, theirs above mine', base: ['a', 'b'], mine: ['a', 'mine', 'b'], live: ['a', 'theirs', 'b'], then: ['a', 'theirs', 'mine', 'b'] },
  { name: 'new lines at the end', base: ['a'], mine: ['a', 'mine 1', 'mine 2'], live: ['a', 'theirs 1', 'theirs 2'], then: ['a', 'theirs 1', 'theirs 2', 'mine 1', 'mine 2'] },
  { name: 'new lines above and below a line that both left alone', base: ['a'], mine: ['mine', 'a'], live: ['a', 'theirs'], then: ['mine', 'a', 'theirs'] },
  { name: 'a new line between two that others changed', base: ['a', 'b'], mine: ['a', 'mine', 'b'], live: ['a theirs', 'b theirs'], then: ['a theirs', 'mine', 'b theirs'] },
  { name: 'a line with a new one below it, next to a new line of others', base: ['a', 'b'], mine: ['a mine', 'new', 'b'], live: ['a', 'theirs', 'b'], then: ['a mine', 'theirs', 'new', 'b'] },
  { name: 'the same new line', base: ['a'], mine: ['a', 'new'], live: ['a', 'new'], then: ['a', 'new'] },
  { name: 'both begin with an empty line at the end of the page', base: ['a'], mine: ['a', '', 'mine'], live: ['a', '', 'theirs'], then: ['a', '', 'theirs', '', 'mine'] },
  { name: 'new headings that begin with the same words', base: ['a'], mine: ['a', h('Notes of Ann')], live: ['a', h('Notes of Ben')], then: ['a', h('Notes of Ben'), h('Notes of Ann')] },
  { name: 'a new line of which a part had arrived', base: ['a'], mine: ['a', 'hello world'], live: ['a', 'hello wor'], then: null },
  { name: 'a new line that had arrived, with more below it', base: ['a'], mine: ['a', 'new', 'mine'], live: ['a', 'new'], then: null },
  { name: 'a new line that others wrote on', base: ['a'], mine: ['a', 'hello', 'mine'], live: ['a', 'hello world'], then: null },
  { name: 'a new line that had arrived, and then the empty one below it was filled', base: ['a', ''], mine: ['a', 'new', 'mine'], live: ['a', 'new', ''], then: null },
  { name: 'a new line that had arrived, and then the one above it was written on', base: ['a', 'b'], mine: ['a mine', 'new', 'b'], live: ['a', 'new', 'b'], then: ['a mine', 'new', 'b'] },
  { name: 'a part of a new line had arrived, and then the one above it was written on', base: ['a', 'b'], mine: ['a mine', 'new line', 'b'], live: ['a', 'new', 'b'], then: null },
  { name: 'two old lines of which one begins like the other', base: ['do', 'done'], mine: ['do it', 'done'], live: ['do', 'do it now'], then: ['do it', 'do it now'] },

  { name: 'the empty last line, filled by both', base: ['a', ''], mine: ['a', 'mine'], live: ['a', 'theirs'], then: ['a', 'theirs', 'mine'] },
  { name: 'the empty last line, filled by both, with more below it', base: ['a', ''], mine: ['a', 'mine 1', 'mine 2'], live: ['a', 'theirs 1', 'theirs 2'], then: ['a', 'theirs 1', 'theirs 2', 'mine 1', 'mine 2'] },
  { name: 'the empty last line, of which a part had arrived', base: ['a', ''], mine: ['a', 'hello world'], live: ['a', 'hello wor'], then: null },
  { name: 'the empty last line, filled there and removed here', base: ['a', ''], mine: ['a'], live: ['a', 'theirs'], then: ['a', 'theirs'] },
  { name: 'the empty last line, removed there and filled here', base: ['a', ''], mine: ['a', 'mine'], live: ['a'], then: ['a', 'mine'] },
  { name: 'the empty last line, an empty heading here and filled there', base: ['a', ''], mine: ['a', h()], live: ['a', 'theirs'], then: ['a', 'theirs'] },
  { name: 'an empty page', base: [''], mine: ['mine'], live: [h('theirs')], then: [h('theirs'), 'mine'] },
  { name: 'several empty lines', base: ['a', '', '', 'b'], mine: ['a', 'mine', 'b'], live: ['a', 'theirs 1', 'theirs 2', 'b'], then: ['a', 'theirs 1', 'theirs 2', 'mine', 'b'] },
  { name: 'a line and the empty one below it replaced here, the empty one filled there', base: ['a', 'b', ''], mine: ['a', 'mine'], live: ['a', 'b', 'theirs'], then: null },
  { name: 'the empty last line filled here, and replaced there together with the one above it', base: ['a', 'b', ''], mine: ['a', 'b', 'mine'], live: ['a', 'theirs'], then: null },
  { name: 'a new line between two, the one below it changed there', base: ['above', 'below'], mine: ['above', 'mine', 'below'], live: ['above', 'below theirs'], then: ['above', 'mine', 'below theirs'] },
  { name: 'a new line between two, the one below it replaced there', base: ['above', 'below'], mine: ['above', 'mine', 'below'], live: ['above', 'other text'], then: ['above', 'mine', 'other text'] },
  { name: 'a new line between two, the one below it made into two there', base: ['above', 'below the line'], mine: ['above', 'mine', 'below the line'], live: ['above', 'below', 'the line'], then: ['above', 'mine', 'below', 'the line'] },
  { name: 'a new line between two, the one above it removed there', base: ['above', 'below'], mine: ['above', 'mine', 'below'], live: ['below'], then: ['mine', 'below'] },
  { name: 'a new line between two, the one above it removed and the one below it written on there', base: ['above', 'below'], mine: ['above', 'mine', 'below'], live: ['below theirs'], then: ['mine', 'below theirs'] },
  // Nothing tells where between their lines this one belongs.
  { name: 'a new line between two, both of them replaced there by one', base: ['above', 'below'], mine: ['above', 'mine', 'below'], live: ['other text'], then: null },
  { name: 'a new line between two, both of them replaced there by three', base: ['above', 'below'], mine: ['above', 'mine', 'below'], live: ['one', 'two', 'three'], then: null },
  { name: 'one of two empty lines removed here, the other one filled there', base: ['a', '', '', 'b'], mine: ['a', '', 'b'], live: ['a', 'theirs', '', 'b'], then: ['a', 'theirs', 'b'] },
  { name: 'an empty line removed by both, and more here', base: ['a', '', 'b', 'c'], mine: ['a mine', 'b', 'c'], live: ['a', 'b', 'c'], then: ['a mine', 'b', 'c'] },

  { name: 'one of two equal lines removed here, the first one changed there', base: ['x', 'same', 'same', 'y'], mine: ['x', 'same', 'y'], live: ['x', 'same theirs', 'same', 'y'], then: null },
  { name: 'one of two equal lines removed here, the second one changed there', base: ['x', 'same', 'same', 'y'], mine: ['x', 'same', 'y'], live: ['x', 'same', 'same theirs', 'y'], then: null },
  { name: 'the first of two equal lines removed here, below one that was written on, and the second one changed there', base: ['x', 'same', 'same', 'y'], mine: ['x mine', 'same', 'y'], live: ['x', 'same', 'same theirs', 'y'], then: null },
  { name: 'the first of two equal lines changed here, one removed there', base: ['x', 'same', 'same', 'y'], mine: ['x', 'same mine', 'same', 'y'], live: ['x', 'same', 'y'], then: null },
  { name: 'one of two equal lines removed, others wrote elsewhere', base: ['x', 'same', 'same', 'y'], mine: ['x', 'same', 'y'], live: ['x', 'same', 'same', 'y theirs'], then: ['x', 'same', 'y theirs'] },
  { name: 'one of two equal lines removed, others wrote between them', base: ['same', 'same'], mine: ['same'], live: ['same', 'theirs', 'same'], then: ['same', 'theirs'] },
  { name: 'one of two pairs of equal lines removed here, one changed there', base: ['a', 'b', 'a', 'b'], mine: ['a', 'b'], live: ['a theirs', 'b', 'a', 'b'], then: null },

  { name: 'moved here, others wrote elsewhere', base: ['a', 'b', 'c', 'd'], mine: ['b', 'c', 'a', 'd'], live: ['a', 'b', 'c', 'd theirs'], then: ['b', 'c', 'a', 'd theirs'] },
  { name: 'moved here, changed there', base: ['a', 'b', 'c', 'd'], mine: ['b', 'c', 'a', 'd'], live: ['a theirs', 'b', 'c', 'd'], then: null },
  { name: 'moved there, changed here', base: ['a', 'b', 'c', 'd'], mine: ['a mine', 'b', 'c', 'd'], live: ['b', 'c', 'a', 'd'], then: null },
  { name: 'moved by both, to different places', base: ['a', 'b', 'c', 'd'], mine: ['b', 'c', 'a', 'd'], live: ['b', 'c', 'd', 'a'], then: null },
  { name: 'removed here, moved there', base: ['a', 'b'], mine: ['b'], live: ['b', 'a'], then: null },
  { name: 'removed here, written on and moved there', base: ['a', 'b'], mine: ['b'], live: ['b', 'a theirs'], then: null },
  { name: 'two lines changed places there, one of them was written on here', base: ['a', 'b'], mine: ['a', 'b mine'], live: ['b', 'a'], then: ['b mine', 'a'] },
  { name: 'moved here, removed there', base: ['a', 'b'], mine: ['b', 'a'], live: ['b'], then: null },
  { name: 'two lines made one here, and a line above them removed', base: ['x', 'a', 'b', 'y'], mine: ['a b', 'y'], live: ['x', 'a', 'b', 'y theirs'], then: ['a b', 'y theirs'] },
  { name: 'moved by both, to the same place', base: ['a', 'b', 'c', 'd'], mine: ['b', 'c', 'a', 'd'], live: ['b', 'c', 'a', 'd'], then: ['b', 'c', 'a', 'd'] },

  { name: 'different points of one list', base: [ul('a', 'b', 'c')], mine: [ul('a mine', 'b', 'c')], live: [ul('a', 'b', 'c theirs')], then: [ul('a mine', 'b', 'c theirs')] },
  { name: 'the same point of a list', base: [ul('a', 'b')], mine: [ul('a mine', 'b')], live: [ul('a theirs', 'b')], then: null },
  { name: 'new points at the end of a list', base: [ul('a')], mine: [ul('a', 'mine')], live: [ul('a', 'theirs')], then: [ul('a', 'theirs', 'mine')] },
  { name: 'the empty last point of a list, filled by both', base: [ul('a', '')], mine: [ul('a', 'mine')], live: [ul('a', 'theirs')], then: [ul('a', 'theirs', 'mine')] },
  { name: 'the empty last to-do, filled by both', base: [todos('a', '')], mine: [todos('a', 'mine')], live: [todos('a', 'theirs')], then: [todos('a', 'theirs', 'mine')] },
  { name: 'new to-dos that begin with the same word', base: [todos('a')], mine: [todos('a', 'Call Ann')], live: [todos('a', 'Call Ben')], then: [todos('a', 'Call Ben', 'Call Ann')] },
  { name: 'one to-do done here, another one there', base: [todos('a', 'b', 'c')], mine: [todos(todo('a', true), 'b', 'c')], live: [todos('a', 'b', todo('c', true))], then: [todos(todo('a', true), 'b', todo('c', true))] },
  { name: 'a to-do done here and written on there', base: [todos('a', 'b')], mine: [todos(todo('a', true), 'b')], live: [todos('a theirs', 'b')], then: null },
  { name: 'points of a list below one point', base: [ul(li('a', ul('x', 'y')), 'b')], mine: [ul(li('a', ul('x mine', 'y')), 'b')], live: [ul(li('a', ul('x', 'y theirs')), 'b')], then: null },
  { name: 'every point of a list removed, a part of them by each', base: [ul('a', 'b'), 'c'], mine: [ul('a'), 'c'], live: [ul('b'), 'c'], then: null },
  { name: 'the numbers of a list begin elsewhere here, a point changed there', base: [ol(1, 'a', 'b')], mine: [ol(5, 'a', 'b')], live: [ol(1, 'a', 'b theirs')], then: null },
  { name: 'the numbers of a list begin elsewhere there, a point changed here', base: [ol(1, 'a', 'b')], mine: [ol(1, 'a mine', 'b')], live: [ol(5, 'a', 'b')], then: null },
  { name: 'a list with a new line below it here, a point changed there', base: [ul('a', 'b')], mine: [ul('a mine', 'b'), 'mine'], live: [ul('a', 'b theirs')], then: [ul('a mine', 'b theirs'), 'mine'] },
  { name: 'a list below new lines of others', base: ['x', ul('a', 'b'), 'y'], mine: ['x', ul('a mine', 'b'), 'y mine'], live: ['x', 'theirs', ul('a', 'b', 'c theirs'), 'y'], then: ['x', 'theirs', ul('a mine', 'b', 'c theirs'), 'y mine'] },
  { name: 'a point removed by both, and another one changed on both sides', base: [ul('a', 'b', 'c', 'd')], mine: [ul('b mine', 'c', 'd')], live: [ul('b', 'c', 'd theirs')], then: null },
  { name: 'a point removed by both, and nothing else here', base: [ul('a', 'b', 'c')], mine: [ul('b', 'c')], live: [ul('b', 'c theirs')], then: [ul('b', 'c theirs')] },

  { name: 'different cells of one table', base: [table(['a', 'b'])], mine: [table(['a mine', 'b'])], live: [table(['a', 'b theirs'])], then: null },
  { name: 'an empty table filled by both', base: [table(['', ''])], mine: [table(['mine', ''])], live: [table(['', 'theirs'])], then: null },
  { name: 'different lines in one toggle', base: [toggle('t', p('a'), p('b'))], mine: [toggle('t', p('a mine'), p('b'))], live: [toggle('t', p('a'), p('b theirs'))], then: null },
  { name: 'different columns', base: [columns('a', 'b')], mine: [columns('a mine', 'b')], live: [columns('a', 'b theirs')], then: null },
  { name: 'different lines of one code block', base: [code('a\nb')], mine: [code('a mine\nb')], live: [code('a\nb theirs')], then: null },
  {
    name: 'a table here, a toggle, columns and a code block there',
    base: [table(['a', 'b']), toggle('t', p('a')), columns('a', 'b'), code('a')],
    mine: [table(['a mine', 'b']), toggle('t', p('a')), columns('a', 'b'), code('a')],
    live: [table(['a', 'b']), toggle('t', p('a theirs')), columns('a', 'b theirs'), code('a theirs')],
    then: [table(['a mine', 'b']), toggle('t', p('a theirs')), columns('a', 'b theirs'), code('a theirs')],
  },
  { name: 'pictures, databases and dividers', base: ['a', image('1'), database('2'), line(), 'b'], mine: ['a mine', image('1'), database('2'), line(), 'b'], live: ['a', image('1', 50), database('2'), line(), 'theirs', 'b'], then: ['a mine', image('1', 50), database('2'), line(), 'theirs', 'b'] },
  { name: 'a database removed here, others wrote below it', base: ['a', database('2'), 'b'], mine: ['a', 'b'], live: ['a', database('2'), 'b theirs'], then: ['a', 'b theirs'] },
  { name: 'one picture made smaller by both', base: [image('1'), 'a'], mine: [image('1', 40), 'a'], live: [image('1', 50), 'a'], then: null },
  { name: 'different pictures added at the same place', base: ['a'], mine: ['a', image('1')], live: ['a', image('2')], then: ['a', image('2'), image('1')] },
  { name: 'a picture that had arrived, with more below it', base: ['a'], mine: ['a', image('1'), 'mine'], live: ['a', image('1')], then: null },
  { name: 'a picture added here, a line there', base: ['a'], mine: ['a', image('1')], live: ['a', 'theirs'], then: ['a', 'theirs', image('1')] },

  { name: 'an earlier version was restored, without the line that was written on here', base: ['a', 'b', 'c', 'd'], mine: ['a', 'b', 'c', 'd mine'], live: ['a'], then: null },
  { name: 'an earlier version was restored that has the line', base: ['a', 'b', 'c'], mine: ['a mine', 'b', 'c'], live: ['a'], then: ['a mine'] },
];

for (const { name, base, mine, live, then } of CASES) {
  test(`${name}: ${then ? 'both stay' : 'the person chooses'}`, () => {
    const merged = merge(page(base), page(mine), page(live));
    assert.equal(merged && said(merged.page), then && said(page(then)));
    const changes = myChanges(page(base), page(mine), page(live));
    assert.equal(changes && said(withChanges(page(live), changes)), then && said(page(then)), 'the same without a live document');
  });
}

test('a page that nobody has written on yet', () => {
  const doc = new Y.Doc();
  assert.ok(carryInto(doc, page(['mine']), [null]) instanceof LiveTrail);
  assert.equal(said(liveNode(doc)), said(page(['mine'])));
  assert.equal(said(merge(page(['']), page(['mine']), page(['theirs']), [null])!.page), said(page(['theirs', 'mine'])));
});

test('a save has no answer: only from a page that is one of the known texts it goes on', () => {
  const [base, sent, mine] = [page(['a', 'b']), page(['a', 'b mine']), page(['a', 'b mine too'])];
  const known = [json(base), json(sent)];
  assert.ok(merge(base, mine, page(['a theirs', 'b']), known) === null);
  for (const live of [base, sent]) assert.equal(said(merge(base, mine, live, known)!.page), said(mine));
});

test('more than the server takes: the person makes it shorter, or chooses when others have changed the page', () => {
  const [base, mine] = [page(['a', 'b']), page(['a', 'b', 'x'.repeat(5 * 1024 * 1024)])];
  assert.ok(carryInto(prosemirrorToYDoc(base, 'default'), mine, [json(base)]) === 'too large');
  assert.ok(merge(base, mine, page(['a theirs', 'b'])) === null);
});

test('pages that differ in very many lines', () => {
  const lines = (more: (i: number) => string) => page(Array.from({ length: 1_200 }, (_, i) => `${i}${more(i)}`));
  const base = lines(() => '');
  const mine = lines((i) => (i % 3 === 0 ? ' mine' : ''));
  assert.equal(said(merge(base, mine, lines((i) => (i % 3 === 1 ? ' theirs' : '')))!.page), said(lines((i) => [' mine', ' theirs', ''][i % 3])));
  // With more than a thousand differences, what lies between the first and the last one is not looked at closely.
  const nearlyAll = lines((i) => (i === 700 ? '' : ' mine'));
  assert.equal(said(merge(base, nearlyAll, base)!.page), said(nearlyAll));
  const other = page([...Array.from({ length: 700 }, () => 'other'), '700', ...Array.from({ length: 498 }, () => 'other')]);
  assert.equal(said(merge(base, other, base)!.page), said(other));
  assert.ok(merge(base, other, lines((i) => (i === 700 ? ' theirs' : ''))) === null);
});

test('only what this person changed is written: the other blocks stay the same objects, and what is typed in them meanwhile stays', () => {
  const doc = prosemirrorToYDoc(page(['one', 'two', ul('x', 'y'), 'three theirs', '']), 'default');
  const other = new Y.Doc();
  Y.applyUpdate(other, Y.encodeStateAsUpdate(doc));
  const [state, before] = [Y.encodeStateVector(doc), objects(doc)];
  assert.ok(carryInto(doc, page(['one', h('two'), 'new', ul('x', 'y mine', 'z'), 'three', 'mine']), [json(page(['one', 'two', ul('x', 'y'), 'three', '']))]));
  const after = objects(doc);
  const gone = [...before].filter(([id]) => !after.has(id)).map(([, text]) => text);
  assert.deepEqual(gone, ['<paragraph>two</paragraph>'], 'only the line that became a heading is another object');
  // Meanwhile somebody types at the beginning of four lines.
  const blocks = other.getXmlFragment('default');
  const list = blocks.get(2) as Y.XmlElement;
  const lines = [blocks.get(0), (list.get(0) as Y.XmlElement).get(0), (list.get(1) as Y.XmlElement).get(0), blocks.get(3)] as Y.XmlElement[];
  lines.forEach((of, i) => (of.get(0) as Y.XmlText).insert(0, `${'ABCD'[i]} `));
  Y.applyUpdate(other, Y.encodeStateAsUpdate(doc, state));
  assert.equal(said(liveNode(other)), said(page(['A one', h('two'), 'new', ul('B x', 'C y mine', 'z'), 'D three theirs', 'mine'])));
});

test('the trail knows which blocks are of this person, and that those between them are not', () => {
  const { trail } = merge(page(['a', 'b', 'c', 'd', 'e']), page(['a mine', 'b', 'c mine', 'd']), page(['a', 'b theirs', 'c', 'd', 'e']))!;
  assert.equal(said(trail.latest), said(page(['a mine', 'b theirs', 'c mine', 'd'])));
  const takeover = (...blocks: string[]) => trail.takeover(json(page(blocks)));
  assert.equal(takeover('a mine', 'b, changed by others', 'c mine', 'd'), 'stored', 'nothing of this person is missing');
  assert.equal(takeover('a', 'b theirs', 'c', 'd', 'e'), 'mine', 'the page as it came');
  assert.equal(takeover('a mine', 'b theirs', 'c', 'd', 'more'), 'conflict', 'a line of this person is missing');
  assert.equal(takeover('a mine', 'c mine', 'e'), 'conflict', 'a line that this person removed is back');
  const { trail: nothing } = merge(page(['a', 'b']), page(['a', 'b']), page(['a theirs', 'b']))!;
  assert.equal(nothing.takeover(json(page(['anything']))), 'stored', 'nothing changed here');
});

// Random pages and changes, against rules that know nothing of how the comparison works.

/** The same numbers in every run (mulberry32). */
function dice(seed: number) {
  return (count: number): number => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * count);
  };
}
type Dice = ReturnType<typeof dice>;

function randomPage(roll: Dice): PmNode {
  let count = 0;
  const word = () => `b${count++}.`;
  return page(Array.from({ length: 1 + roll(7) }, () => [p(), p('same.'), ul(word(), word(), ''), table([word(), word()]), p(word()), p(`${word()} ${word()}`), h(word())][roll(7)]));
}

/** Changes to `doc` by `who`, each with words of its own. `mayTouch`: which of its blocks, and then none is moved. */
function changed(doc: PmNode, who: string, roll: Dice, mayTouch?: (of: PmNode) => boolean): PmNode {
  let count = 0;
  const word = () => `${who}${count++}.`;
  const written = (of: PmNode): PmNode => {
    if (of.isTextblock) return of.copy(of.content.append(p(`${of.childCount ? ' ' : ''}${word()}`).content));
    const at = roll(of.childCount);
    if (of.type === n.bulletList && roll(3) === 0) return ul(...of.children.slice(0, at), word(), ...of.children.slice(at));
    if (of.type === n.bulletList && of.childCount > 1 && roll(4) === 0) return ul(...of.children.filter((_, i) => i !== at));
    return of.copy(of.content.replaceChild(at, written(of.child(at))));
  };
  let blocks = [...doc.children];
  for (let times = 1 + roll(3); times > 0; times--) {
    const free = blocks.flatMap((of, at) => (!mayTouch || mayTouch(of) ? [at] : []));
    const at = free.length > 0 ? free[roll(free.length)] : -1;
    const of = blocks[at];
    const what = of ? roll(9) : 0;
    if (what <= 1) blocks.splice(roll(blocks.length + 1), 0, roll(5) === 0 ? p() : roll(4) === 0 ? ul(word(), word()) : p(word()));
    else if (what === 2) blocks.splice(at, 1);
    else if (what === 3 && !mayTouch) blocks.splice(roll(blocks.length), 0, ...blocks.splice(at, 1));
    else if (what === 4) blocks.splice(at, 1, written(of), p(word()));
    else if (what === 5 && of.type === n.paragraph) blocks[at] = n.heading.create(null, of.content);
    else blocks[at] = written(of);
    if (blocks.length === 0) blocks = [p()];
  }
  return page(blocks);
}

const wordsOf = (doc: PmNode) => doc.textBetween(0, doc.content.size, ' ', ' ').split(' ').filter(Boolean);
/** Blocks and the points of lists: in none of them may be words of both, unless one of them wrote it like that. */
const piecesOf = (doc: PmNode) => doc.children.flatMap((of) => (of.type === n.bulletList ? of.children : [of])).map((of) => JSON.stringify(of.toJSON()));

test('random changes by both: every word is there as often as it should be, or the person chooses', () => {
  let [carried, asked] = [0, 0];
  for (let seed = 1; seed <= 4_000; seed++) {
    const roll = dice(seed);
    const base = randomPage(roll);
    const [mine, live] = [changed(base, 'm', roll), changed(base, 't', roll)];
    const merged = merge(base, mine, live);
    if (!merged) {
      asked++;
      continue;
    }
    carried++;
    const how = `seed ${seed}:\n${[base, mine, live, merged.page].map(said).join('\n')}`;
    const [had, here, there, now] = [base, mine, live, merged.page].map(wordsOf);
    for (const word of new Set([...had, ...here, ...there, ...now])) {
      const times = (list: string[]) => list.filter((one) => one === word).length;
      if (word === 'same.') {
        // When both removed one of the equal lines, it may have been the same one.
        const both = times(here) < times(had) && times(there) < times(had);
        assert.ok(both || times(now) === times(here) + times(there) - times(had), how);
        continue;
      }
      const removed = times(had) === 1 && (times(here) === 0 || times(there) === 0);
      assert.ok(times(now) === (removed ? 0 : 1), `"${word}" is there ${times(now)} times. ${how}`);
    }
    const known = new Set([...piecesOf(mine), ...piecesOf(live)]);
    assert.ok(piecesOf(merged.page).every((piece) => known.has(piece)), `a block is mixed. ${how}`);
    // A line that others wrote in is still the same object.
    for (const [id, text] of merged.before) if (/^<(paragraph|listitem).*>t\d/i.test(text)) assert.ok(merged.after.get(id) === text, `${text} was written anew. ${how}`);
    assert.ok(merged.trail.takeover(json(merged.page)) === 'stored', how);
  }
  assert.ok(carried > 1_000 && asked > 500, `both happened often: ${carried} carried over, ${asked} asked`);
});

test('random changes in different blocks: nobody is ever asked', () => {
  for (let seed = 1; seed <= 2_000; seed++) {
    const roll = dice(seed);
    const base = page([...Array.from({ length: 2 + roll(6) }, (_, i) => (roll(3) ? p(`b${i}.`) : ul(`b${i}.`, `c${i}.`))), 'end']);
    // Every block begins with a number, which says whose it is.
    const isOf = (whose: number) => (of: PmNode) => /^b\d/.test(of.textContent) && Number(of.textContent[1]) % 2 === whose;
    const [mine, live] = [changed(base, 'm', roll, isOf(0)), changed(base, 't', roll, isOf(1))];
    assert.ok(merge(base, mine, live) !== null, `seed ${seed}:\n${[base, mine, live].map(said).join('\n')}`);
  }
});

// Changes are written by the place of a block. When the live document has something that the page does not show, the places
// below it differ, and the words would go into somebody else's block.
const strange: Array<[string, (blocks: Y.XmlFragment) => void]> = [
  ['a kind of block this app does not know', (blocks) => blocks.insert(0, [new Y.XmlElement('hologram')])],
  ['text beside the blocks, without any letters', (blocks) => blocks.insert(0, [new Y.XmlText()])],
  ['text at the end of a list, without any letters', (blocks) => (blocks.get(1) as Y.XmlElement).push([new Y.XmlText()])],
  ['text beside the blocks', (blocks) => blocks.insert(0, [new Y.XmlText('stray')])],
  ['text without letters beside the points of a list', (blocks) => (blocks.get(1) as Y.XmlElement).insert(0, [new Y.XmlText()])],
  ['a kind of point this app does not know', (blocks) => (blocks.get(1) as Y.XmlElement).insert(0, [new Y.XmlElement('hologram')])],
  ['formatting this app does not know', (blocks) => ((blocks.get(0) as Y.XmlElement).get(0) as Y.XmlText).format(0, 1, { hologram: {} })],
];
for (const [what, add] of strange) {
  test(`the live document holds ${what}: the person chooses, and nothing is touched`, () => {
    const base = page(['a', ul('one', 'two'), 'z']);
    for (const mine of [page(['a', ul('one', 'two mine'), 'z']), page(['a', ul('one', 'two'), 'z mine'])]) {
      const doc = prosemirrorToYDoc(base, 'default');
      add(doc.getXmlFragment('default'));
      const before = doc.getXmlFragment('default').toString();
      assert.ok(carryInto(doc, mine, [json(base)]) === null);
      assert.equal(doc.getXmlFragment('default').toString(), before);
    }
  });
}

test('a live document that holds nothing but text without letters is no empty page: the person chooses', () => {
  const doc = new Y.Doc();
  doc.getXmlFragment('default').insert(0, [new Y.XmlText()]);
  assert.ok(carryInto(doc, page(['mine']), [null]) === null);
  assert.equal(doc.getXmlFragment('default').length, 1);
});
