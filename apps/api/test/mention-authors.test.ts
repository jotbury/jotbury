import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import { noMentionAuthors } from '../src/blocks/live-mentions.ts';
import { noteMentionAuthors } from '../src/collab/mention-authors.ts';

// Who put which mention into a live page, and who took one out, read from what each sender's update really changed.

const ANNA = '11111111-1111-4111-8111-111111111111';
const BEN = '22222222-2222-4222-8222-222222222222';
const CARL = '33333333-3333-4333-8333-333333333333';

/** A room document, and what `sender` does to it from a copy of their own. The ids of ANNA, BEN and CARL are known. */
function room() {
  const doc = new Y.Doc();
  const authors = noMentionAuthors();
  const ids = new Map<number, string>();
  const edit = (sender: string, change: (page: Y.XmlFragment) => void) => {
    const own = new Y.Doc({ gc: false }); // nothing deleted is dropped from the update: the worst a sender can do
    Y.applyUpdate(own, Y.encodeStateAsUpdate(doc));
    if ([ANNA, BEN, CARL].includes(sender)) ids.set(own.clientID, sender);
    const before = Y.encodeStateVector(own);
    own.transact(() => change(own.getXmlFragment('default')));
    const note = (tr: Y.Transaction) => noteMentionAuthors(tr, sender, (id) => ids.get(id) ?? null, authors);
    doc.on('afterTransaction', note);
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(own, before));
    doc.off('afterTransaction', note);
  };
  const put = () => Object.fromEntries(authors.put);
  const took = () => Object.fromEntries(authors.took);
  return { edit, put, took };
}

function node(name: string, id: unknown): Y.XmlElement {
  const el = new Y.XmlElement(name);
  el.setAttribute('kind', 'user');
  el.setAttribute('id', id as string);
  return el;
}

test('typing a mention, and taking it out', () => {
  const { edit, put, took } = room();
  edit(ANNA, (page) => page.push([new Y.XmlElement('paragraph'), node('mention', BEN.toUpperCase())]));
  assert.deepEqual([put(), took()], [{ [BEN]: ANNA }, {}]);
  edit(CARL, (page) => page.push([new Y.XmlText('no mention')]));
  assert.deepEqual([put(), took()], [{ [BEN]: ANNA }, {}]);
  edit(CARL, (page) => page.delete(1, 1));
  assert.deepEqual([put(), took()], [{ [BEN]: ANNA }, { [BEN]: CARL }]);
});

test('a mention changed in place into another person is one out and one in', () => {
  const { edit, put, took } = room();
  edit(ANNA, (page) => page.push([node('mention', BEN)]));
  edit(CARL, (page) => (page.get(0) as Y.XmlElement).setAttribute('id', ANNA));
  assert.deepEqual([put(), took()], [{ [BEN]: ANNA, [ANNA]: CARL }, { [BEN]: CARL }]);
});

test('the first to mention a person counts, unless it was that person', () => {
  const { edit, put } = room();
  edit(BEN, (page) => page.push([node('mention', BEN)]));
  assert.deepEqual(put(), { [BEN]: BEN });
  edit(ANNA, (page) => page.push([node('mention', BEN)]));
  assert.deepEqual(put(), { [BEN]: ANNA });
  edit(CARL, (page) => page.push([node('mention', BEN)]));
  assert.deepEqual(put(), { [BEN]: ANNA });
});

test('nobody is named for a mention under an id that nobody is known to write with, until somebody known makes it too', () => {
  const { edit, put } = room();
  edit('somebody', (page) => page.push([node('mention', BEN)]));
  assert.deepEqual(put(), { [BEN]: null });
  edit('somebody', (page) => page.push([node('mention', BEN)]));
  assert.deepEqual(put(), { [BEN]: null });
  edit(CARL, (page) => page.push([node('mention', BEN)]));
  assert.deepEqual(put(), { [BEN]: CARL });
  edit('somebody', (page) => page.push([node('mention', BEN)]));
  assert.deepEqual(put(), { [BEN]: CARL });
});

test('typed and taken out again in one update leaves nothing behind: it never was in the page', () => {
  const { edit, put, took } = room();
  edit(ANNA, (page) => {
    page.push([node('mention', BEN)]);
    page.delete(0, 1);
  });
  assert.deepEqual([put(), took()], [{}, {}]);
});

test('an id that is not a person, and an id on something that is not a mention, are not mentions', () => {
  const { edit, put, took } = room();
  edit(ANNA, (page) => page.push([node('mention', 'x'), node('mention', 7), node('pageLink', BEN)]));
  edit(ANNA, (page) => page.delete(0, 3));
  assert.deepEqual([put(), took()], [{}, {}]);
});
