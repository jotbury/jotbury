// The text of edits that cannot go into the page any more (typed-text.ts): what was typed, line by line, as it would be read,
// without taking the edits in.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import { linesOf, linesOfBlock, typedText } from '../src/collab/typed-text.ts';
import { docJsonToYDoc } from '../src/collab/seed.ts';
import { validateYDoc } from '../src/collab/validate.ts';
import { collected, paragraph } from './helpers/collab-room.ts';

const root = (doc: Y.Doc) => doc.getXmlFragment('default');
const textAt = (doc: Y.Doc, line: number) => (root(doc).get(line) as Y.XmlElement).get(0) as Y.XmlText;

/** The page, and one update for each change that somebody makes to their copy of it. */
function typed(lines: string[], ...changes: Array<(doc: Y.Doc) => void>): { page: Y.Doc; away: Y.Doc; updates: Uint8Array[] } {
  const [page, away] = [new Y.Doc(), new Y.Doc()];
  root(page).push(lines.map(paragraph));
  Y.applyUpdate(away, Y.encodeStateAsUpdate(page));
  const updates: Uint8Array[] = [];
  away.on('update', (update: Uint8Array) => updates.push(update));
  for (const change of changes) away.transact(() => change(away));
  return { page, away, updates };
}
const read = ({ page, updates }: { page: Y.Doc; updates: Uint8Array[] }) => typedText(updates, Y.encodeStateVector(page));

test('lines come in the order in which they are read, wherever each was put', () => {
  assert.deepEqual(read(typed(['first', 'last'], (d) => [1, 2, 3].forEach((n) => root(d).insert(1, [paragraph(`above ${n}`)])))), ['above 3', 'above 2', 'above 1']);
  assert.deepEqual(read(typed(['first'], (d) => [1, 2, 3].forEach((n) => root(d).push([paragraph(`below ${n}`)])))), ['below 1', 'below 2', 'below 3']);
  const between = typed(['first'], (d) => root(d).push([paragraph('one'), paragraph('three')]), (d) => root(d).insert(2, [paragraph('two')]));
  assert.deepEqual(read(between), ['one', 'two', 'three'], 'over several messages');
});

test('a line is put together from its letters, and from what was typed into the middle of it later', () => {
  const letters = [...'hello world'].map((c, i) => (d: Y.Doc) => textAt(d, 1).insert(i, c));
  assert.deepEqual(read(typed(['first'], (d) => root(d).push([paragraph('')]), ...letters, (d) => textAt(d, 1).insert(5, ' big'))), ['hello big world']);
});

test('what was typed into lines of the page comes place by place', () => {
  const change = typed(['one', 'two'], (d) => textAt(d, 1).insert(3, ' and more'), (d) => textAt(d, 0).insert(0, 'before '), (d) => textAt(d, 1).insert(12, ' still'));
  assert.deepEqual(read(change), [' and more still', 'before ']);
});

test('what was deleted again is not in it, and neither is what the page has already', () => {
  const change = typed(
    ['first'],
    (d) => root(d).push([paragraph('keep this, not this'), paragraph('nor this')]),
    (d) => textAt(d, 1).delete(9, 10),
    (d) => root(d).delete(2, 1),
    (d) => textAt(d, 0).delete(0, 5),
  );
  assert.deepEqual(read(change), ['keep this']);
  Y.applyUpdate(change.page, change.updates[0]);
  root(change.away).push([paragraph('new')]);
  assert.deepEqual(read(change), ['new'], 'the page has got the first message meanwhile');
  Y.applyUpdate(change.page, Y.encodeStateAsUpdate(change.away));
  assert.deepEqual(read(change), []);
});

test('bold text, lists, tables and line breaks give their text; a mention, a picture and a changed setting give none', () => {
  const element = (name: string, children: Array<Y.XmlElement | Y.XmlText>, attributes: Record<string, string> = {}) => {
    const e = new Y.XmlElement(name);
    for (const [key, value] of Object.entries(attributes)) e.setAttribute(key, value);
    e.insert(0, children);
    return e;
  };
  const change = typed(
    ['first'],
    (d) =>
      root(d).push([
        element('bulletList', [element('listItem', [paragraph('in a list')]), element('listItem', [paragraph('second')])]),
        element('table', [element('tableRow', [element('tableCell', [paragraph('left')]), element('tableCell', [paragraph('right')])])]),
        element('paragraph', [new Y.XmlText('before'), element('hardBreak', []), new Y.XmlText('after')]),
        element('image', [], { imageId: 'no text' }),
      ]),
    (d) => textAt(d, 0).format(0, 3, { bold: {} }),
    (d) => (root(d).get(0) as Y.XmlElement).setAttribute('blockColor', 'red'),
    (d) => (root(d).get(0) as Y.XmlElement).setAttribute('blockColor', 'blue'),
  );
  assert.deepEqual(read(change), ['in a list', 'second', 'left', 'right', 'before after']);
  assert.deepEqual(read(typed(['first'], (d) => (root(d).get(0) as Y.XmlElement).setAttribute('blockColor', 'red'))), []);
});

test('a document that keeps what was deleted, as one with an undo step does: deleted text is not among its lines', () => {
  const doc = new Y.Doc({ gc: false });
  root(doc).push([paragraph('stays'), paragraph('goes')]);
  root(doc).delete(1, 1);
  textAt(doc, 0).insert(5, ' and this goes');
  textAt(doc, 0).delete(5, 14);
  assert.deepEqual(linesOf(root(doc)), ['stays']);
});

test('something that arrived without what it hangs on is read all the same', () => {
  const change = typed(['first'], (d) => root(d).push([paragraph('one')]), (d) => root(d).push([paragraph('two')]), (d) => root(d).push([paragraph('three')]));
  assert.deepEqual(typedText([change.updates[0], change.updates[2]], Y.encodeStateVector(change.page)), ['one', 'three']);
  assert.deepEqual(typedText([collected(7)], Y.encodeStateVector(change.page)), [], 'nothing but what was collected');
});

test('a stored document and a live one with the same text have the same lines', () => {
  const p = (...content: object[]) => ({ type: 'paragraph', content });
  const text = (t: string, bold = false) => ({ type: 'text', text: t, ...(bold ? { marks: [{ type: 'bold' }] } : {}) });
  const json = {
    type: 'doc',
    content: [
      p(text('one '), text('bold', true), { type: 'hardBreak' }, text('after')),
      { type: 'paragraph' },
      { type: 'bulletList', content: [{ type: 'listItem', content: [p(text('item'))] }] },
      { type: 'horizontalRule' },
      p(text('last')),
    ],
  };
  const doc = new Y.Doc();
  docJsonToYDoc(json, doc);
  const lines = ['one bold after', 'item', 'last'];
  assert.deepEqual(linesOfBlock(json), lines);
  assert.deepEqual(linesOf(root(doc)), lines);
  assert.deepEqual(linesOfBlock(JSON.parse(validateYDoc(doc).sanitizedJson!)), lines);
});
