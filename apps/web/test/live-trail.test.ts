import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { JSONContent } from '@tiptap/core';
import { Schema, type Node as PmNode } from '@tiptap/pm/model';
import { EditorState } from '@tiptap/pm/state';
import * as Y from 'yjs';
import { prosemirrorToYDoc, ySyncPluginKey } from 'y-prosemirror';
import { carryInto, fitsInto, isOneOf, liveJson, LiveTrail, madeHere, restTrail, samePage, since, TRAIL_LENGTH } from '../src/editor/collab/live-trail.ts';

const newSchema = () => new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { group: 'block', content: 'inline*' },
    quote: { group: 'block', content: 'inline*' },
    image: { group: 'block', attrs: { imageId: {}, alt: { default: null } } },
    text: { group: 'inline' },
  },
  marks: { bold: {}, link: { attrs: { href: {}, title: { default: null } } } },
});
const schema = newSchema();
const json = (...lines: string[]) => ({
  type: 'doc',
  content: lines.map((text) => (text ? { type: 'paragraph', content: [{ type: 'text', text }] } : { type: 'paragraph' })),
});
const page = (...lines: string[]) => schema.nodeFromJSON(json(...lines));

test('nothing typed here: the stored page is shown, whatever it holds', () => {
  const trail = new LiveTrail(page('one'));
  assert.equal(trail.takeover(json('one')), 'stored');
  assert.equal(trail.takeover(json('someone else wrote this')), 'stored');
  trail.record(page('one', 'two'), false);
  assert.equal(trail.takeover(json('one')), 'stored', 'words that others typed are theirs to save');
});

test('everything typed here is stored: the stored page is shown', () => {
  const trail = new LiveTrail(page('one'));
  trail.record(page('one', 'typed'), true);
  assert.equal(trail.takeover(json('one', 'typed')), 'stored');
});

test('the stored page is an earlier state of what is on screen: the screen is kept and saved', () => {
  const trail = new LiveTrail(page('one'));
  trail.record(page('one', 't'), true);
  trail.record(page('one', 'ty', 'theirs'), false);
  trail.record(page('one', 'typed', 'theirs'), true);
  for (const stored of [json('one'), json('one', 't'), json('one', 'ty', 'theirs')]) assert.equal(trail.takeover(stored), 'mine');
  assert.deepEqual(trail.latest.toJSON(), json('one', 'typed', 'theirs'));
});

test('only words of other people came after the stored page: nothing of this person is missing from it', () => {
  const trail = new LiveTrail(page('one'));
  trail.record(page('one', 'typed'), true);
  trail.record(page('one', 'typed', 'theirs'), false);
  trail.record(page('one', 'typed', 'theirs too'), false);
  for (const stored of [json('one', 'typed'), json('one', 'typed', 'theirs')]) assert.equal(trail.takeover(stored), 'stored');
  assert.equal(trail.takeover(json('one')), 'mine');
});

test('words that REST has not stored, for the page when it is opened again', () => {
  const trail = restTrail(page('one', 'typed, and more'), [json('one'), json('one', 'typed')]);
  assert.equal(trail.takeover(json('one')), 'mine', 'nobody changed the page');
  assert.equal(trail.takeover(json('one', 'typed')), 'mine', 'an earlier save got through without an answer');
  assert.equal(trail.takeover(json('one', 'typed, and more')), 'stored');
  assert.equal(trail.takeover(json('one', 'typed, and more', 'theirs')), 'stored');
  assert.equal(trail.takeover(json('one', 'theirs')), 'conflict');
  assert.equal(restTrail(page('typed'), [null]).takeover(null), 'mine', 'a page that had no text');
});

test('a stored page is one of the saves of this editor, or it is not', () => {
  const saves = [json('one', 'typed'), json('one', 'typed, and more')];
  const isOwn = (stored: JSONContent | null, texts: Array<JSONContent | null> = saves) => isOneOf(texts, stored, schema);
  assert.ok(isOwn(json('one', 'typed')) && isOwn(json('one', 'typed, and more')));
  assert.ok(!isOwn(json('one')) && !isOwn(json('one', 'typed', 'by somebody else')) && !isOwn(null));
  assert.ok(isOwn(null, [null]) && isOwn(json(''), [null]), 'a page without text');
  assert.ok(!isOwn(json('one'), []));
});

test('a trail goes on in the next editor, which has a schema of its own', () => {
  const next = newSchema();
  const bold = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'b', marks: [{ type: 'bold' }] }] }] };
  const trail = new LiveTrail(schema.nodeFromJSON(bold));
  trail.record(page('typed'), true);
  trail.record(next.nodeFromJSON(json('typed', 'theirs')), false);
  assert.equal(trail.takeover(json('typed')), 'stored');
  assert.equal(trail.takeover(bold), 'mine');
  assert.equal(trail.takeover(json('never shown')), 'conflict');
});

test('a text that was on screen twice counts from the last time', () => {
  const trail = new LiveTrail(page('one'));
  trail.record(page('one', 'typed'), true);
  trail.record(page('one'), true);
  trail.record(page('one', 'theirs'), false);
  assert.equal(trail.takeover(json('one')), 'stored');
  assert.equal(trail.takeover(json('one', 'typed')), 'mine');
});

test('never shown here, but with every word of this person in it: nothing is missing', () => {
  const trail = new LiveTrail(page('one', 'two', 'three'));
  trail.record(page('one', 'two', 'typ', 'three'), true);
  trail.record(page('one', 'two', 'typed', 'three'), true);
  trail.record(page('zero', 'one', 'two', 'typed', 'three'), false);
  assert.equal(trail.takeover(json('one', 'two, changed by others', 'typed', 'their line')), 'stored');
  assert.equal(trail.takeover(json('one', 'two', 'typ', 'their line')), 'conflict', 'not in its last state');
  assert.equal(trail.takeover(json('one', 'two', 'three', 'their line')), 'conflict');
});

test('a block that both worked on is missing unless it is there as both left it', () => {
  const trail = new LiveTrail(page('one', 'two'));
  trail.record(page('one', 'two typed'), true);
  trail.record(page('one', 'two typed theirs'), false);
  assert.equal(trail.takeover(json('two typed theirs', 'more')), 'stored');
  assert.equal(trail.takeover(json('one', 'two typed', 'more')), 'conflict');
  assert.equal(trail.takeover(json('one', 'two typed')), 'stored', 'only the other one came after it');
});

test('the same line typed twice has to be there twice', () => {
  const trail = new LiveTrail(page('one'));
  trail.record(page('one', 'again'), true);
  trail.record(page('one', 'again', 'again'), true);
  assert.equal(trail.takeover(json('again', 'theirs')), 'conflict');
  assert.equal(trail.takeover(json('again', 'theirs', 'again')), 'stored');
});

test('changed into what another line says already: that line is no proof that the change is stored', () => {
  const trail = new LiveTrail(page('one', 'two'));
  trail.record(page('two', 'two'), true);
  assert.equal(trail.takeover(json('one', 'two')), 'mine');
  assert.equal(trail.takeover(json('one', 'two', 'theirs')), 'conflict');
  assert.equal(trail.takeover(json('two', 'two', 'theirs')), 'stored');
  const emptied = new LiveTrail(page('one', ''));
  emptied.record(page('', ''), true);
  assert.equal(emptied.takeover(json('one', '', 'theirs')), 'conflict', 'an emptied line, and an empty one of the page');
});

test('repeated, empty and moved lines that are stored: no question', () => {
  const trail = new LiveTrail(page('one', 'two', ''));
  trail.record(page('one', 'two', '', 'one', ''), true);
  assert.equal(trail.takeover(json('one', 'two', '', 'one', '', 'theirs')), 'stored', 'repeated and empty');
  trail.record(page('two', 'one', '', 'one', ''), true);
  assert.equal(trail.takeover(json('theirs', 'two', 'one', '', 'one', '')), 'stored', 'moved');
});

test('a block that this person removed is not brought back unasked, unless it is on the screen again', () => {
  const trail = new LiveTrail(page('one', 'secret', 'two'));
  trail.record(page('one', 'two'), true);
  assert.equal(trail.takeover(json('one', 'secret', 'two')), 'mine');
  assert.equal(trail.takeover(json('one', 'secret', 'two', 'theirs')), 'conflict');
  assert.equal(trail.takeover(json('one', 'theirs')), 'stored');
  trail.record(page('one', 'two', 'secret'), true);
  assert.equal(trail.takeover(json('one', 'secret', 'theirs')), 'stored');
  const theirs = new LiveTrail(page('one', 'two', 'three'));
  theirs.record(page('one', 'two'), false);
  theirs.record(page('one', 'two typed'), true);
  assert.equal(theirs.takeover(json('two typed', 'three')), 'stored', 'removed by somebody else');
});

test('made here: typing, undo and redo, but not what arrives from others', () => {
  const { tr } = EditorState.create({ doc: page('one') });
  assert.equal(madeHere(tr), true);
  const from = (meta: Record<string, unknown>) => EditorState.create({ doc: page('one') }).tr.setMeta(ySyncPluginKey, meta);
  assert.equal(madeHere(from({ isChangeOrigin: true, isUndoRedoOperation: false })), false);
  assert.equal(madeHere(from({ isChangeOrigin: true })), false);
  assert.equal(madeHere(from({ isChangeOrigin: true, isUndoRedoOperation: true })), true);
  assert.equal(madeHere(from({ snapshot: null })), true);
});

test('the stored page was never on this screen: the person chooses', () => {
  const trail = new LiveTrail(page('one'));
  trail.record(page('one', 'typed'), true);
  assert.equal(trail.takeover(json('one', 'theirs')), 'conflict');
});

test('a page without stored content is one empty line', () => {
  const trail = new LiveTrail(page(''));
  trail.record(page('typed'), true);
  assert.equal(trail.takeover(null), 'mine');
  assert.equal(trail.takeover({ type: 'doc' }), 'mine');
  assert.equal(trail.takeover({ type: 'doc', content: [] }), 'mine');
});

test('an emptied page is a page like any other: clearing it here is kept, being cleared elsewhere is asked about', () => {
  const cleared = new LiveTrail(page('one'));
  cleared.record(page(''), true);
  assert.equal(cleared.takeover(json('one')), 'mine');
  const typed = new LiveTrail(page('one'));
  typed.record(page('one', 'typed'), true);
  assert.equal(typed.takeover(null), 'conflict');
});

test('a stored page this app cannot show is an error, not an empty page', () => {
  const trail = new LiveTrail(page('one'));
  trail.record(page('two'), true);
  assert.throws(() => trail.takeover({ type: 'doc', content: [{ type: 'fromTheFuture' }] }));
});

test('only the last states are remembered; an older stored page is asked about, never silently replaced', () => {
  const trail = new LiveTrail(page('start'));
  for (let i = 1; i < TRAIL_LENGTH; i++) trail.record(page(`edit ${i}`), true);
  assert.equal(trail.takeover(json('start')), 'mine');
  trail.record(page('one more'), true);
  assert.equal(trail.takeover(json('start')), 'conflict');
  assert.equal(trail.takeover(json('edit 1')), 'mine');
});

test('samePage: an attribute that is null, empty or left out is the same; any other difference is not', () => {
  const image = (attrs: Record<string, unknown>) => schema.nodeFromJSON({ type: 'doc', content: [{ type: 'image', attrs }] });
  assert.ok(samePage(image({ imageId: 'a' }), image({ imageId: 'a', alt: '' })));
  assert.ok(samePage(image({ imageId: 'a', alt: '' }), image({ imageId: 'a' })));
  assert.ok(!samePage(image({ imageId: 'a' }), image({ imageId: 'b' })));
  assert.ok(!samePage(image({ imageId: 'a' }), image({ imageId: 'a', alt: 'cat' })));
  assert.ok(!samePage(image({ imageId: 'a' }), page('a')));
  assert.ok(!samePage(page('a'), page('a', 'b')));
  assert.ok(!samePage(page('a'), page('b')));
  const same = page('a', 'b');
  assert.ok(samePage(same, same));
  const quote = schema.nodeFromJSON({ type: 'doc', content: [{ type: 'quote', content: [{ type: 'text', text: 'a' }] }] });
  assert.ok(!samePage(page('a'), quote), 'the same words in another kind of block');
});

test('samePage: formatting counts on text', () => {
  const text = (...marks: Array<{ type: string; attrs?: Record<string, unknown> }>): PmNode =>
    schema.nodeFromJSON({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'a', marks }] }] });
  assert.ok(samePage(text({ type: 'bold' }), text({ type: 'bold' })));
  assert.ok(!samePage(text({ type: 'bold' }), text()));
  assert.ok(!samePage(text({ type: 'bold' }), text({ type: 'link', attrs: { href: 'x' } })));
  assert.ok(samePage(text({ type: 'link', attrs: { href: 'x' } }), text({ type: 'link', attrs: { href: 'x', title: '' } })));
  assert.ok(!samePage(text({ type: 'link', attrs: { href: 'x' } }), text({ type: 'link', attrs: { href: 'y' } })));
});

test('words that REST did not store go into the live document as an edit of this person, and only the words', () => {
  const live = prosemirrorToYDoc(page('one', 'two'), 'default');
  const other = new Y.Doc();
  Y.applyUpdate(other, Y.encodeStateAsUpdate(live));
  const before = Y.encodeStateVector(live);
  const trail = carryInto(live, page('one', 'two and more', 'three'), [json('one', 'two')])!;
  assert.deepEqual(liveJson(live), json('one', 'two and more', 'three'));
  // Somebody else wrote in the first line at the same time: both are there.
  other.getXmlFragment('default').get(0).firstChild.insert(3, ' by others');
  Y.applyUpdate(other, Y.encodeStateAsUpdate(live, before));
  assert.deepEqual(liveJson(other), json('one by others', 'two and more', 'three'));
  assert.equal(trail.takeover(json('one', 'two')), 'mine', 'they are known as words of this person');
});

test('a save without an answer may have been stored: the text goes on from it as well', () => {
  const live = prosemirrorToYDoc(page('one', 'two'), 'default');
  assert.ok(carryInto(live, page('one', 'two', 'three'), [json('one'), json('one', 'two')]));
  assert.deepEqual(liveJson(live), json('one', 'two', 'three'));
});

test('the live document already is the text: nothing is written, and nothing in it counts as typed here', () => {
  const live = prosemirrorToYDoc(page('one', 'two'), 'default');
  const before = Y.encodeStateAsUpdate(live);
  const trail = carryInto(live, page('one', 'two'), [json('one'), json('one', 'two')])!;
  assert.deepEqual(Y.encodeStateAsUpdate(live), before);
  assert.equal(trail.takeover(json('something else')), 'stored');
});

test('somebody else changed the page: the live document is not touched', () => {
  const live = prosemirrorToYDoc(page('one', 'theirs'), 'default');
  const before = Y.encodeStateAsUpdate(live);
  assert.ok(carryInto(live, page('one', 'mine'), [json('one'), null]) === null);
  assert.deepEqual(Y.encodeStateAsUpdate(live), before);
});

test('the first words of an empty page', () => {
  const live = new Y.Doc();
  assert.ok(carryInto(live, page('first'), [null]));
  assert.deepEqual(liveJson(live), json('first'));
});

test('too large for the live server, in one message or as a whole page: the live document is not touched', () => {
  const mb = (count: number) => 'x'.repeat(count * 1024 * 1024);
  const live = prosemirrorToYDoc(page('one', mb(6)), 'default');
  const before = Y.encodeStateAsUpdate(live);
  const bases = [json('one', mb(6))];
  assert.ok(carryInto(live, page('one', mb(6), mb(3)), bases) === 'too large', 'nine as a whole');
  assert.ok(carryInto(live, page('one', mb(6), mb(5)), bases) === 'too large');
  assert.ok(Buffer.compare(Y.encodeStateAsUpdate(live), before) === 0); // 6 MB: node would print them all
  assert.ok(carryInto(live, page('somebody else', mb(6), mb(3)), [json('two')]) === null, 'the person chooses first');
  assert.ok(carryInto(live, page('one', mb(6), mb(1)), bases) instanceof LiveTrail);

  const small = Y.encodeStateAsUpdate(prosemirrorToYDoc(page('one'), 'default'));
  assert.ok(!fitsInto(small, page('one', mb(4))), 'four at once');
  assert.ok(fitsInto(small, page('one', mb(3.9))));
  assert.ok(!fitsInto(small, page('one', 'é'.repeat(2.2 * 1024 * 1024))), 'bytes count, not characters');
});

test('since: only the version tells whether a save got through or somebody else wrote the page', () => {
  const known = { id: 'doc', version: 4 };
  const at = (version: number | null, doc: JSONContent | null, id: string | null = 'doc') => ({ id, version, doc, writtenBy: null });
  const sent = [json('one', 'AAA'), json('one', 'AAA BBB')];
  const became = (stored: ReturnType<typeof at>, before: { id: string | null; version: number | null } = known) => since(before, sent, stored, schema);

  assert.equal(became(at(4, json('one'))), 'unchanged');
  for (const doc of sent) assert.equal(became(at(5, doc)), 'saved');
  assert.equal(became(at(5, json('one', 'theirs'))), 'changed');
  assert.equal(became(at(5, json('one'))), 'changed', 'written again as it was, but not by a save that was sent');
  assert.equal(became(at(6, sent[0])), 'changed', 'the first save, the second one, and somebody went back to the first');
  assert.equal(became(at(3, sent[0])), 'changed');
  assert.equal(became(at(null, null, null)), 'changed', 'deleted');
  for (const version of [4, 5]) assert.equal(became(at(version, sent[0], 'another')), 'changed', 'deleted and written anew');

  const empty = { id: null, version: null };
  assert.equal(became(at(null, null, null), empty), 'unchanged', 'a page that nobody has written on');
  assert.equal(became(at(1, sent[0]), empty), 'saved');
  assert.equal(became(at(2, sent[0]), empty), 'changed');
  assert.equal(became(at(1, sent[0]), { id: 'doc', version: null }), 'saved', 'a comment has asked for the id before');
});
