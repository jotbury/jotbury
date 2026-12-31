import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { JSONContent } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { baseToKeep, joinedLive, joinedText, mineKept } from '../src/editor/collab/joined-page.ts';
import { LiveTrail, TRAIL_LENGTH } from '../src/editor/collab/live-trail.ts';
import { n, outline, page as pageOf, schema } from './live-people.ts';

const line = (text: string) => n.paragraph.create(null, text ? schema.text(text) : null);
const list = (...points: string[]) => n.bulletList.create(null, points.map((text) => n.listItem.create(null, line(text))));
const todos = (...points: string[]) => n.taskList.create(null, points.map((text) => n.taskItem.create(null, text ? schema.text(text) : null)));
const page = (...blocks: Array<string | PmNode>) => pageOf(...blocks.map((block) => (typeof block === 'string' ? line(block) : block)));
const json = (doc: PmNode) => doc.toJSON() as JSONContent;
const read = (doc: PmNode | null) => doc && outline(doc).replaceAll('paragraph ', '');

type Step = [who: 'me' | 'they', at: number, ...blocks: Array<string | PmNode>];
/** A live page that was lost at 10 seconds. Nothing of the last two had got to the server by then, unless a test says otherwise. */
function lost(first: PmNode, ...steps: Step[]): LiveTrail {
  const trail = new LiveTrail(first);
  for (const [who, at, ...blocks] of steps) trail.record(page(...blocks), who === 'me', at);
  trail.away(10_000);
  trail.atDrop = json(trail.steps.filter(({ at }, i) => i === 0 || at < 8_000).at(-1)!.doc);
  return trail;
}
const join = (trail: LiveTrail, ...stored: Array<string | PmNode>) => read(joinedLive(trail, json(page(...stored))));

test('two people write a new line in the same place: both are there when it is known that this one had not got through', () => {
  const trail = lost(page('one', 'two'), ['me', 9_900, 'one', 'two', 'mine']);
  assert.equal(join(trail, 'one', 'two', 'theirs'), 'one  two  theirs  mine');
  // It may be theirs that became of it.
  trail.atDrop = json(page('one', 'two', 'mi'));
  assert.equal(join(trail, 'one', 'two', 'mi and theirs'), null);
  trail.atDrop = undefined;
  assert.equal(join(trail, 'one', 'two', 'theirs'), null, 'nobody knows');
});

test('a line or a word of the last moment had got through, and somebody else took it out since: it does not come back unasked', () => {
  for (const [last, without] of [[['one', 'two', 'mine'], ['one', 'two']], [['one', 'two mine'], ['one', 'two']]]) {
    const trail = lost(page('one', 'two'), ['me', 9_900, ...last]);
    trail.atDrop = json(page(...last));
    assert.equal(join(trail, ...without), null);
    assert.equal(join(trail, 'one theirs', ...without.slice(1)), null);
    trail.atDrop = json(page(...without));
    assert.equal(join(trail, 'one theirs', ...without.slice(1)), read(page('one theirs', ...last.slice(1))), 'it had not got through');
    trail.atDrop = undefined;
    assert.equal(join(trail, 'one theirs', ...without.slice(1)), null, 'nobody knows');
    assert.equal(join(trail, 'one theirs', ...last.slice(1)), read(page('one theirs', ...last.slice(1))), 'it is there');
  }
});

test('the last letters had not got through, and somebody else has written elsewhere since: both are there', () => {
  const trail = lost(page('one', 'two'), ['me', 5_000, 'one', 'two mi'], ['me', 9_900, 'one', 'two mine']);
  assert.equal(join(trail, 'one theirs', 'two mi'), 'one theirs  two mine');
  assert.equal(join(trail, 'one theirs', 'two mine'), 'one theirs  two mine', 'they had got through');
});

test('what somebody else wrote before the connection was lost, and nobody here has seen, is not taken off the page', () => {
  const trail = lost(page('one', 'two'), ['me', 9_900, 'one', 'two mine']);
  assert.equal(join(trail, 'one', 'new by them', 'two'), 'one  new by them  two mine');
});

test('a new line of this person that the server never had', () => {
  const trail = lost(page('one', 'two'), ['me', 9_800, 'one', '', 'two'], ['me', 9_900, 'one', 'mine', 'two']);
  assert.equal(join(trail, 'one', 'two', 'theirs'), 'one  mine  two  theirs');
  assert.equal(join(trail, 'one', 'theirs', 'two'), 'one  theirs  mine  two', 'theirs is in the same place');
  assert.equal(join(trail, 'one', '', 'two'), null, 'the empty line may be of somebody else');
  trail.atDrop = json(page('one', '', 'two'));
  assert.equal(join(trail, 'one', '', 'two', 'theirs'), 'one  mine  two  theirs', 'it had the empty line');
});

test('a line that this person took away does not come back, and one that somebody else took away does not either', () => {
  const trail = lost(page('one', 'two', 'three'), ['me', 9_900, 'one', 'three']);
  assert.equal(join(trail, 'one', 'two', 'three', 'theirs'), 'one  three  theirs');
  assert.equal(join(trail, 'one', 'three', 'theirs'), 'one  three  theirs');
  const written = lost(page('one', 'two', 'three'), ['me', 9_900, 'one mine', 'two', 'three']);
  assert.equal(join(written, 'one', 'three'), 'one mine  three');
});

test('the points of a list are lines too', () => {
  const trail = lost(page('one', list('a', 'b')), ['me', 9_900, 'one', list('a', 'b mine')]);
  assert.equal(join(trail, 'one', list('a theirs', 'b')), 'one  [a theirs | b mine]');
});

test('both changed the same line: the person has to choose', () => {
  const trail = lost(page('one', 'two'), ['me', 5_000, 'one', 'two mine'], ['me', 9_900, 'one', 'two mine, and more']);
  assert.equal(join(trail, 'one', 'theirs two mine'), null);
  assert.equal(join(trail, 'one'), null, 'or somebody else took it away');
});

test('two lines say the same: nobody can tell which of them the server has', () => {
  const trail = lost(page('todo', 'x', 'other'), ['me', 9_800, 'todo', 'x', 'other', 'tod'], ['me', 9_900, 'todo', 'x', 'other', 'todo']);
  assert.equal(join(trail, 'x', 'other', 'todo', 'theirs'), null);
  assert.equal(join(trail, 'todo', 'x', 'other', 'theirs'), null);
});

test('somebody else went on with a line that this person had just begun: what it was before is not known', () => {
  const trail = lost(page('one', 'two'), ['me', 9_800, 'one', 'two mine'], ['they', 9_850, 'one', 'two mine theirs'], ['me', 9_900, 'one more', 'two mine theirs']);
  trail.atDrop = json(page('one', 'two mine theirs'));
  assert.equal(join(trail, 'one', 'two mine theirs', 'new'), 'one more  two mine theirs  new');
  assert.equal(join(trail, 'one', 'two', 'new'), null);
});

test('a line had been dead long before it was lost: words of this person are missing from the page, and they are asked', () => {
  const trail = lost(page('one', 'two'), ['me', 1_000, 'one', 'two mine'], ['me', 1_100, 'one', 'two mine', 'long ago']);
  assert.equal(join(trail, 'one theirs', 'two'), null);
  const removed = lost(page('one', 'two', 'three'), ['me', 1_000, 'one', 'three']);
  assert.equal(join(removed, 'one theirs', 'two', 'three'), null, 'a line that they took away would be back');
});

test('the connection had only just come back: what was sent again with it may be lost as well', () => {
  const trail = new LiveTrail(page('one', 'two'));
  trail.record(page('one', 'two mine'), true, 5_000);
  trail.away(6_000);
  trail.away(6_500);
  trail.back(9_500);
  trail.back(9_900);
  trail.away(10_000);
  trail.atDrop = json(page('one', 'two'));
  assert.equal(join(trail, 'one theirs', 'two'), 'one theirs  two mine');
  trail.back(11_000);
  trail.away(20_000);
  assert.equal(trail.atDrop, undefined, 'it is read anew');
  trail.atDrop = json(page('one', 'two mine'));
  assert.equal(join(trail, 'one theirs', 'two'), null, 'after a while it has got through');
});

/** So much was done on it that the trail no longer has what this person did. */
function longAgo(): LiveTrail {
  const trail = new LiveTrail(page('one', list('point'), 'gone', 'two'));
  trail.record(page('one', list('point'), 'two'), true, 1);
  trail.record(page('one', list('point mine'), 'two'), true, 2);
  for (let i = 0; i <= TRAIL_LENGTH; i++) trail.record(page('one', list('point mine'), `two ${i}`), false, 3);
  trail.away(10_000);
  return trail;
}
const last = `two ${TRAIL_LENGTH}`;

test('a page on which very much was done: what is no longer known in every step still counts as this person\'s', () => {
  const trail = longAgo();
  assert.equal(join(trail, 'one theirs', list('point mine'), last), `one theirs  [point mine]  ${last}`);
  assert.equal(join(trail, 'one theirs', list('point'), last), null);
  assert.equal(join(trail, 'one theirs', list('point mine'), 'gone', last), null);
});

test('over REST: only a page that nobody else changed tells which of several texts it goes on from', () => {
  const [first, second, mine] = [page('one', 'two'), page('one', 'two mi'), page('one', 'two mine')];
  assert.equal(read(joinedText([first], mine, page('one theirs', 'two'))), 'one theirs  two mine');
  assert.ok(joinedText([first, second], mine, page('one theirs', 'two')) === null);
  assert.ok(joinedText([first, second], mine, second) === null, 'back at a text of this person, but somebody else may have brought it there');
  assert.equal(read(joinedText([first], mine, first)), 'one  two mine');
  assert.ok(joinedText([first], mine, page('one', 'theirs two')) === null, 'both changed it');
});

const keep = (base: PmNode, mine: PmNode, stored: PmNode) => read(mineKept(base, mine, stored));

test('"Keep mine": of a line that both changed this person\'s stays, and all others stay as they are stored', () => {
  assert.equal(keep(page('one', 'two', 'three'), page('one', 'two mine', 'three'), page('one theirs', 'two theirs', 'new', 'three')), 'one theirs  two mine  new  three');
  assert.equal(keep(page('one', 'two', 'three'), page('one', 'three'), page('one', 'two theirs', 'three theirs')), 'one  three theirs', 'this person took it away');
  assert.equal(keep(page('one', 'two', 'three'), page('one', 'two mine', 'three'), page('one', 'three', 'four')), 'one  two mine  three  four', 'somebody else did');
  assert.equal(keep(page(list('a', 'b')), page(list('a mine', 'b')), page(list('a theirs', 'b theirs', 'c'))), '[a mine | b theirs | c]');
});

test('"Keep mine": two new lines at one place both stay, unless one is the other', () => {
  assert.equal(keep(page('one', 'two'), page('one', 'mine', 'two'), page('one', 'theirs', 'two')), 'one  theirs  mine  two');
  assert.equal(keep(page('one', 'two'), page('one', 'mine, and more', 'two'), page('one', 'mine, and', 'two')), 'one  mine, and more  two');
  assert.equal(keep(page('one', '', 'two'), page('one', 'mine', 'two'), page('one', 'theirs', 'two')), 'one  theirs  mine  two', 'both filled the empty line');
});

test('"Keep mine": a line that somebody else moved is there once', () => {
  assert.equal(keep(page('one', 'two', 'three', 'four'), page('one', 'two mine', 'three', 'four'), page('one', 'three', 'four', 'two')), 'one  two mine  three  four');
});

test('"Keep mine": two lines that somebody else joined are one change: what was in the second one is there, and once', () => {
  const [was, joined] = [page('one', 'two', 'three words', 'four'), page('one', 'twothree words', 'four')];
  assert.equal(keep(was, page('one', 'two mine', 'three words', 'four'), joined), 'one  two mine  three words  four');
  assert.equal(keep(was, page('one', 'two', 'three words mine', 'four'), joined), 'one  two  three words mine  four');
  assert.equal(keep(was, page('one', 'two', 'three words', 'four mine'), joined), 'one  twothree words  four mine', 'only they changed these lines');
  assert.equal(keep(was, page('one', 'two mine', 'three words', 'four'), page('one', 'two theirsthree more words', 'four theirs')), 'one  two mine  three words  four theirs', 'and wrote in them');
  assert.equal(keep(was, page('one', 'two', 'mine', 'three words', 'four'), page('one', 'twothree words theirs', 'four')), 'one  twothree words theirs  mine  four', 'a new line in between');
  assert.equal(keep(page('one', 'two', '', 'three words', 'four'), page('one', 'two mine', '', 'three words', 'four'), joined), 'one  two mine    three words  four', 'an empty line was between them');
  assert.equal(keep(was, page('one mine', 'two', 'three words', 'four'), page('onetwothree words', 'four')), 'one mine  two  three words  four', 'three lines became one');
  assert.equal(keep(page('buy milk', 'buy eggs'), page('buy milk mine', 'buy eggs'), page('buy milkbuy eggs')), 'buy milk mine  buy eggs', 'the same word in both');
  assert.equal(keep(page('buy milk', 'buy eggs'), page('buy milk', 'buy eggs mine'), page('buy milkbuy eggs')), 'buy milk  buy eggs mine');
  assert.equal(keep(was, page('one', 'two mine', 'three words', 'four'), page('one', 'theirs', 'twothree words', 'four')), 'one  theirs  two mine  three words  four', 'below a new line of theirs');
  assert.equal(keep(was, page('one', 'two', 'three words', 'four mine'), page('one', 'theirs', 'twothree words', 'four')), 'one  theirs  twothree words  four mine');
});

test('"Keep mine": a line that somebody else split is one change: no part of it is there twice', () => {
  const was = page('one', 'two words', 'three');
  const mine = page('one', 'two words mine', 'three');
  assert.equal(keep(was, mine, page('one', 'two ', 'words', 'three')), 'one  two words mine  three');
  assert.equal(keep(was, mine, page('one', 'two wo', 'rds', 'three theirs')), 'one  two words mine  three theirs', 'inside a word');
  assert.equal(keep(was, mine, page('one', 'two', 'theirs words', 'three')), 'one  two words mine  three', 'and wrote in it');
  assert.equal(keep(page('one', 'two words mi'), page('one', 'two words mine'), page('one', 'two mine', 'words')), 'one  two words mine', 'while this person typed at its end');
  assert.equal(keep(was, mine, page('one', 'two', '', 'words', 'three')), 'one  two words mine  three', 'with an empty line in between');
  assert.equal(keep(page('a b c'), page('a b c mine'), page('a', 'b', 'c')), 'a b c mine', 'in three');
  assert.equal(keep(was, mine, page('one', 'two', 'theirs', 'words', 'three')), 'one  theirs  two words mine  three', 'with a new line of theirs in between');
  assert.equal(keep(was, mine, page('one', 'two', list('theirs'), 'words', 'three')), 'one  [theirs]  two words mine  three', 'or a new list');
  assert.equal(keep(page('one', 'some two words'), page('one', 'some two words mine'), page('one', 'some', 'two words')), 'one  some two words mine', 'the first part is the shorter one');
  assert.equal(keep(was, page('one', 'two words', 'three mine'), page('one', 'two', 'words', 'three')), 'one  two  words  three mine', 'only they changed it');
});

test('"Keep mine": to-dos that somebody else joined or split', () => {
  const was = page('top', todos('milk buy', 'bread buy'));
  assert.equal(keep(was, page('top', todos('milk buy mine', 'bread buy')), page('top', todos('milk buybread buy'))), read(page('top', todos('milk buy mine', 'bread buy'))));
  assert.equal(keep(was, page('top', todos('milk buy mine', 'bread buy')), page('top', todos('milk', 'buy', 'bread buy'))), read(page('top', todos('milk buy mine', 'bread buy'))));
  assert.equal(keep(was, page('top', todos('milk buy mine', 'bread buy')), page('topmilk buy', todos('bread buy'))), read(page('top', todos('milk buy mine', 'bread buy'))), 'the first one to the line above the list');
});

test('"Keep mine": a line that somebody else took away stays away, and a new one that they wrote stays, next to a line that both changed', () => {
  const [was, mine] = [page('one', 'buy milk today', 'buy eggs today'), page('one', 'buy milk today mine', 'buy eggs today')];
  assert.equal(keep(was, mine, page('one', 'buy milk today theirs')), 'one  buy milk today mine');
  assert.equal(keep(was, mine, page('one', 'buy milk today theirs', 'new today', 'buy eggs today')), 'one  buy milk today mine  new today  buy eggs today');
  assert.equal(keep(page('one', 'buy mi'), page('one', 'buy mi mine'), page('one', 'buy milk', 'mixed nuts')), 'one  buy mi mine  mixed nuts', 'they typed on in the last word');
  assert.equal(keep(page('one', 'buy milk'), page('one', 'buy milk mine'), page('one', 'buy mil', 'kiwis')), 'one  buy milk mine  kiwis', 'and took a letter away');
  assert.equal(keep(was, mine, page('one', 'buy cheese today', 'no milk is left', 'buy eggs today')), 'one  buy milk today mine  no milk is left  buy eggs today', 'with a word that they took out of the line');
  // What looks like a part of a line, and is none.
  const milk = page('one', 'buy red milk', 'no eggs left');
  const milkMine = page('one', 'buy red milk mine', 'no eggs left');
  assert.equal(keep(milk, milkMine, page('one', 'buy milk', 'red', 'no eggs left')), 'one  buy red milk mine  red  no eggs left', 'a word from the middle');
  assert.equal(keep(milk, milkMine, page('one', 'buy', 'red kiwis are sold out', 'no eggs left')), 'one  buy red milk mine  red kiwis are sold out  no eggs left', 'one word in both');
  assert.equal(keep(milk, milkMine, page('one', 'buy red', 'no eggs', 'milk')), 'one  buy red milk mine  no eggs  milk', 'another line between');
});

test('"Keep mine" makes no page: a point without its list, or nothing at all', () => {
  assert.equal(keep(page(list('a')), page('mine'), page(list('a', 'b'))), null);
  assert.equal(keep(page('one', 'two'), page('one'), page('two')), null);
});

test('"Keep mine" on very long pages compares them block by block, as they are', () => {
  const lines = (what: string) => Array.from({ length: 501 }, (_, i) => `${what} ${i}`);
  assert.equal(read(mineKept(page('one', ...lines('was')), page('one mine', ...lines('is')), page('one', ...lines('was'), 'theirs'))), read(page('one mine', ...lines('is'), 'theirs')));
});

const baseFor = (trail: LiveTrail, ...stored: Array<string | PmNode>) => read(baseToKeep(trail, json(page(...stored))));

test('"Keep mine" goes on from the page that explains best what is stored', () => {
  const trail = lost(page('one', 'two'), ['me', 5_000, 'one', 'two m'], ['me', 9_800, 'one', 'two mi'], ['me', 9_900, 'one', 'two mine']);
  assert.equal(baseFor(trail, 'one theirs', 'theirs two mi'), 'one  two mi');
  const dead = lost(page('one', 'two'), ['me', 1_000, 'one', 'two mine'], ['me', 1_100, 'one', 'two mine', 'more']);
  assert.equal(baseFor(dead, 'one theirs', 'two'), 'one  two', 'words from long before are missing: all that this person did counts as changed');
});

test('"Keep mine" without a page to go on from: all of the page is this person\'s', () => {
  assert.equal(baseFor(longAgo(), 'one theirs', last), null);
});

test('"Keep mine" while somebody else types on in the same line: each time it is worked out again their line is this person\'s, and never there twice', () => {
  const own = 'First. Here they both write. Here too. And this person wrote all of this at the end.';
  const theirs = (more: string) => `First. They wrote this${more}, before the question was there. Here they both write. Here too.`;
  let [base, kept] = [page('First. Here they both write. Here too.', 'Second.'), page(own, 'Second.')];
  for (const [n, more] of ['', ' and', ' and that'].entries()) {
    const stored = page(theirs(more), 'Second.', `Another line, ${n}.`);
    kept = mineKept(base, kept, stored)!;
    base = stored;
    assert.equal(outline(kept), outline(page(own, 'Second.', `Another line, ${n}.`)));
  }
});

test('"Keep mine", worked out again: lines this person deleted stay away, and new ones are there once', () => {
  const stored = page('One.', 'Two of theirs.', 'Three.');
  assert.equal(outline(mineKept(stored, page('One.', 'Something else.', 'New.', 'Three.'), page('One.', 'Two of theirs, and more.', 'Three.'))!), outline(page('One.', 'Something else.', 'New.', 'Three.')));
  assert.equal(outline(mineKept(stored, page('One.', 'Three.'), page('One.', 'Two of theirs.', 'Three.', 'Four.'))!), outline(page('One.', 'Three.', 'Four.')));
});

test('"Keep mine" when both wrote in the middle and at the end of one line, whatever of the last letters had got through: the line is there once', () => {
  const line = (theirs: string, own: string) => `First. They write this ${theirs} Then this person writes ${own}`;
  const own = 'at the end';
  for (let gotThrough = 0; gotThrough <= own.length; gotThrough++) {
    const trail = new LiveTrail(page('one', line('', '')));
    for (let i = 1; i <= own.length; i++) trail.record(page('one', line('he', own.slice(0, i))), true, 9_000 + i * 80);
    trail.away(10_000);
    const stored = page('one', line('here, and a lot more than that.', own.slice(0, gotThrough)), 'two');
    const mine = page('one', line('he', `${own}, and types on after that`));
    assert.equal(read(mineKept(baseToKeep(trail, json(stored))!, mine, stored)), read(page(...mine.children, 'two')), `${gotThrough} letters`);
  }
});
