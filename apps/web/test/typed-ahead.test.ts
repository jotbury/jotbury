import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import type { Node as PmNode } from '@tiptap/pm/model';
import { n, outline, page, people, schema } from './live-people.ts';
import { Body, drawn, goTo, linesOf, moment, released, tab, Thing, Typist } from './typing-tab.ts';

// What a person gets who types while the text of a page cannot be typed in for a moment: which letters, where, in which order.
// In a browser: apps/e2e/tests/type-ahead.spec.ts.

const text = (...lines: string[]): PmNode[] => lines.map((line) => n.paragraph.create(null, line ? schema.text(line) : null));
const picture = () => n.image.create();
/** A page that has been open for a while, and is frozen now. */
function frozen(body: Body): Typist {
  const typist = new Typist();
  typist.ahead.release(body.editor);
  typist.ahead.freeze(body.editor);
  return typist;
}
/** A page on which two people work live: `mine` on the screen of this person, and the other one, who can `write`. */
function live(...lines: PmNode[]) {
  const { all, sync } = people(2, lines);
  const [me, other] = all;
  return { mine: new Body(me), other, sync, me };
}
beforeEach(() => goTo(tab.body));

test('letters typed in the frozen text are in it afterwards, once, where the caret was, and the person goes on there', async () => {
  const body = new Body(text('one two', 'three')).writeBehind('one');
  const typist = frozen(body);
  typist.type(' and a half');
  assert.equal(body.reads, 'one| two / three', 'nothing is in the frozen text');
  assert.equal(typist.ahead.holdsLetters(), true);

  await released(typist, body);

  assert.equal(body.reads, 'one and a half| two / three');
  assert.equal(typist.ahead.holdsLetters(), false);
  assert.ok(body.hasFocus());
  assert.equal(body.scrolled, 1, 'the place comes into view');
  assert.ok(!typist.field(body));
  assert.deepEqual(typist.handed.map(({ without, into }) => [without, into === body.editor]), [['one two / three', true]]);
  typist.type('!', body);
  assert.equal(body.reads, 'one and a half!| two / three');
  assert.equal(typist.lost, '');
});

test('nothing was typed: the caret is where it was, and nothing is reported or scrolled', async () => {
  const body = new Body(text('one two')).writeBehind('one');
  const typist = frozen(body);
  assert.equal(typist.ahead.holdsLetters(), false);
  await released(typist, body);
  assert.equal(body.reads, 'one| two');
  assert.ok(body.hasFocus());
  assert.equal(typist.handed.length, 0);
  assert.equal(body.scrolled, 0);
});

test('nobody is typing: the page is ready, and React is not made to hurry', async () => {
  const body = new Body(text('one'));
  const typist = frozen(body);
  await released(typist, body);
  assert.equal(typist.settled, 0);
  assert.ok(!body.hasFocus());
});

test('the person is not in the text, or it is frozen already: no field takes the keys', () => {
  const body = new Body(text('one'));
  const typist = frozen(body);
  assert.ok(!typist.field(body));
  assert.equal(body.isEditable, false);
  typist.type('x');
  assert.equal(typist.lost, 'x');
  body.focus();
  typist.ahead.freeze(body.editor);
  assert.ok(!typist.field(body));
});

test('the browser has the caret somewhere else than the editor knows yet: the letters are where the browser has it', async () => {
  const body = new Body(text('one', 'two')).writeBehind('one');
  body.ahead = body.find('two') + 3;
  const typist = frozen(body);
  typist.type('!');
  await released(typist, body);
  assert.equal(body.reads, 'one / two!|');
});

test('the field: named like the text, no stop for Tab, not seen, and the keyboard is in it', () => {
  const body = new Body(text('one')).writeBehind('one');
  const field = frozen(body).field(body)!;
  assert.deepEqual(field.names, { 'aria-label': 'Page text' });
  assert.equal(field.tabIndex, -1);
  assert.match(field.style.cssText, /opacity:0;font-size:16px;pointer-events:none/);
  assert.ok(tab.activeElement === field);
});

test('the text comes back in a new editor, and others have written above: the letters are in the line they were typed in', async () => {
  const typist = frozen(new Body(text('one', 'two')).writeBehind('two'));
  typist.type('!');
  const now = new Body(text('new', 'one', 'two', 'last'));
  await released(typist, now);
  assert.equal(now.reads, 'new / one / two!| / last');
});

test('the line is not there any more: the letters get a new one in its place; without letters none is made', async () => {
  for (const typed of ['mine', '']) {
    const typist = frozen(new Body(text('first line', 'second line', 'third line')).writeBehind('second line'));
    typist.type(typed);
    const now = new Body(text('first line', 'third line'));
    await released(typist, now);
    assert.equal(now.reads, typed ? 'first line / mine| / third line' : 'first line / |third line');
  }
});

test('typed while the page is being opened: the letters are at the start of its text', async () => {
  const body = new Body([picture(), ...text('one')]);
  const typist = new Typist();
  typist.ahead.take(0);
  assert.ok(!typist.field(body), 'a page that can be typed in needs none');
  body.isEditable = false;
  typist.ahead.freeze(body.editor);
  typist.ahead.take(0);
  assert.equal(typist.press('a', { metaKey: true }), true, 'there is no text yet to select');
  typist.type('Hi ');
  await released(typist, body);
  assert.equal(body.reads, '<image> / Hi |one');
});

test('the text has arrived, and the page is still getting its new document: a click and letters are for their place in it', async () => {
  const body = new Body(text('one', 'two'));
  body.isEditable = false;
  const typist = new Typist();
  typist.ahead.freeze(body.editor);
  typist.ahead.arrived();
  typist.click(body, body.find('two') + 3);
  typist.type('!');
  await released(typist, body);
  assert.equal(body.reads, 'one / two!|');
});

test('a page without any line of text: the letters get one at its end, and the picture stays', async () => {
  const body = new Body([picture()]);
  body.isEditable = false;
  const typist = new Typist();
  typist.ahead.freeze(body.editor);
  typist.ahead.take(0);
  typist.type('a');
  await released(typist, body);
  assert.equal(body.reads, '<image> / a|');
});

test('a page this person may only read: keys pressed before it was there go nowhere', async () => {
  const body = new Body(text('one'));
  body.isEditable = false;
  const typist = new Typist();
  typist.ahead.freeze(body.editor);
  typist.ahead.take(0);
  typist.type('a');
  await released(typist, body, false);
  assert.equal(body.reads.replace('|', ''), 'one');
  assert.equal(typist.ahead.holdsLetters(), false);
  assert.equal(typist.handed.length, 0);
});

test('the page is locked meanwhile: what was typed is on the screen to be copied, and the text does not take the keyboard', async () => {
  const body = new Body(text('one')).writeBehind('one');
  const typist = frozen(body);
  typist.type(' more');
  body.isDrawn = false; // no caret has to be in it, so nothing has to be waited for
  await released(typist, body, false);
  assert.equal(body.reads, 'one more|');
  assert.ok(!body.hasFocus());
});

test('the page is off the screen by then: the letters are in it, and it does not take the keyboard', async () => {
  const body = new Body(text('one')).writeBehind('one');
  const typist = frozen(body);
  typist.type('!');
  body.isShown = false;
  await released(typist, body);
  assert.equal(body.reads, 'one!|');
  assert.ok(!body.hasFocus());
});

test('"- " and Enter do what they always do, and one undo takes back all that was typed', async () => {
  const body = new Body(text('one', '')).writeBehind('one');
  body.dispatch(body.state.tr.insertText('!'));
  body.caret(body.state.doc.content.size - 1);
  const typist = frozen(body);
  typist.type('- a\nb');
  await released(typist, body);
  assert.match(outline(body.state.doc), /^paragraph one!  \[a.*b\]$/);
  body.undo();
  assert.equal(outline(body.state.doc).startsWith('paragraph one!'), true, 'what was typed before the change is a step of its own');
  assert.ok(!linesOf(body.state.doc).includes('b'));
});

test('the person goes on typing afterwards: one undo takes back that, and not what was handed over with it', async () => {
  const body = new Body(text('one')).writeBehind('one');
  const typist = frozen(body);
  typist.type('ab');
  await released(typist, body);
  typist.type('c', body);
  body.undo();
  assert.equal(linesOf(body.state.doc), 'oneab');
});

test('something is pasted between letters: all of it is one paste, as plain text', async () => {
  const body = new Body(text('')).writeBehind('');
  const typist = frozen(body);
  typist.type('- ');
  typist.paste('<b>x</b>');
  await released(typist, body);
  assert.deepEqual(body.pastes, ['- <b>x</b>']);
  assert.equal(outline(body.state.doc), 'paragraph - <b>x</b>');

  // The next letters are typed again.
  typist.ahead.freeze(body.editor);
  typist.type('y');
  await released(typist, body);
  assert.equal(body.pastes.length, 1);
  assert.equal(body.reads, '- <b>x</b>y|');
});

test('very much text is put in at once, and up to a thousand letters are typed', async () => {
  for (const [length, pastes] of [[1_000, 0], [1_001, 1]]) {
    const body = new Body(text('')).writeBehind('');
    const typist = frozen(body);
    typist.type('x'.repeat(length));
    await released(typist, body);
    assert.equal(body.pastes.length, pastes);
    assert.equal(body.state.doc.textContent.length, length);
  }
});

test('the person has gone back in what they typed: it is in order, and they go on in the middle of it', async () => {
  const body = new Body(text('one')).writeBehind('one');
  const typist = frozen(body);
  typist.type(' ac');
  typist.field(body)!.selectionEnd = 2;
  await released(typist, body);
  assert.equal(body.reads, 'one a|c');
});

for (const [how, sent] of [['a letter', (t: Typist) => t.type('X')], ['a paste', (t: Typist) => t.paste('X')]] as const) {
  test(`words are selected when the page freezes, and then comes ${how}: it takes their place, and nothing else is there before`, async () => {
    const body = new Body(text('one two three')).select('two');
    const typist = frozen(body);
    assert.ok(!typist.field(body), 'the words stay selected on the screen');
    for (const [key, held] of [['c', { metaKey: true }], ['c', { ctrlKey: true }], ['ArrowLeft', {}], ['Shift', {}]] as const) typist.press(key, held);
    assert.ok(!typist.field(body), 'keys that write nothing');
    sent(typist);
    await released(typist, body);
    assert.equal(body.reads, 'one X| three');
    assert.equal(typist.lost, '');
  });
}

test('words are selected, and an accent, a character of an input method, or a letter with Ctrl and Alt begins: the field is there for it', () => {
  for (const [key, held] of [['Dead', {}], ['Process', {}], ['Enter', {}], ['@', { ctrlKey: true, altKey: true }]] as const) {
    const body = new Body(text('one two')).select('two');
    const typist = frozen(body);
    typist.press(key, held);
    assert.ok(typist.field(body), key);
    goTo(tab.body);
  }
});

test('words are selected, and nothing is typed: they are selected afterwards, also in a new editor with the same text', async () => {
  const typist = frozen(new Body(text('one two')).select('two'));
  const now = new Body(text('one two'));
  await released(typist, now);
  assert.equal(now.reads, 'one [two]');
  assert.ok(now.hasFocus());
  assert.equal(typist.handed.length, 0);
});

test('words are selected, and the person goes to the title: a key there is not for the text, and the title keeps the keyboard', async () => {
  const body = new Body(text('one two')).select('two');
  const typist = frozen(body);
  const title = new Thing();
  goTo(title);
  typist.type('T');
  assert.equal(title.value, 'T');
  await released(typist, body);
  assert.ok(tab.activeElement === title);
  assert.equal(body.reads, 'one [two]');
  assert.equal(typist.handed.length, 0);
});

test('words are selected, the person presses Enter in the title and types: letters after that are not for the words', async () => {
  const body = new Body(text('one two')).select('two');
  const typist = frozen(body);
  typist.ahead.take(0);
  typist.type('X');
  goTo(tab.body);
  typist.type('y');
  assert.equal(typist.lost, 'y');
  await released(typist, body);
  assert.equal(body.reads, 'X|one two');
});

test('before the text of the page is there, nothing is done to what is on the screen', () => {
  const body = new Body(text('one', 'two')).writeBehind('two');
  goTo(tab.body);
  body.isEditable = false;
  const typist = new Typist();
  typist.ahead.freeze(body.editor);
  typist.ahead.take(0);
  assert.equal(body.reads, 'one / two|');
});

test('words are typed over, and somebody else has changed them: their words stay, and the letters come behind', async () => {
  const typist = frozen(new Body(text('one two three')).select('two'));
  typist.type('X');
  const now = new Body(text('one t-wo three'));
  await released(typist, now);
  assert.equal(now.reads, 'one t-woX| three');
});

test('a picture is selected when the page freezes: the letters do not take its place', async () => {
  const body = new Body([...text('one'), picture(), ...text('two')]).selectPicture();
  const typist = frozen(body);
  typist.type('X');
  await released(typist, body);
  assert.match(linesOf(body.state.doc), /^one \/ <image> \/ .*X/);
});

test('the person clicks into two lines and types in each: the letters are where they were typed, and the caret is in the last', async () => {
  for (const [first, second] of [['one', 'two'], ['two', 'one']]) {
    const body = new Body(text('one', 'two')).writeBehind(first);
    const typist = frozen(body);
    typist.type('1');
    typist.click(body, body.find(second) + 3);
    typist.type('22');
    await released(typist, body);
    assert.equal(body.reads, first === 'one' ? 'one1 / two22|' : 'one22| / two1');
    assert.equal(typist.lost, '');
  }
});

test('the person clicks below a picture at the end of the page: the letters are in the last line of text', async () => {
  const body = new Body([...text('one', 'two'), picture()]);
  const typist = frozen(body);
  typist.click(body, body.state.doc.content.size);
  typist.type('!');
  await released(typist, body);
  assert.equal(body.reads, 'one / two!| / <image>');
});

test('the person clicks into the same place once more: it goes on behind what was typed there', async () => {
  const body = new Body(text('one')).writeBehind('one');
  const typist = frozen(body);
  typist.type('ab');
  typist.click(body, body.find('one') + 3);
  typist.type('cd');
  await released(typist, body);
  assert.equal(body.reads, 'oneabcd|');
});

test('letters are typed, then words next to them are selected and typed over: none of the letters is lost', async () => {
  // Typed right before the words, right behind them, in them, and in a line above them.
  for (const [behind, words, reads] of [
    ['one ', 'two', 'one abX| three'],
    ['two', 'two', 'one X|ab three'],
    ['tw', 'two', 'one twaboX| three'],
    ['one', 'three', 'oneab two X|'],
  ]) {
    const body = new Body(text('one two three')).writeBehind(behind);
    const typist = frozen(body);
    typist.type('ab');
    const from = body.find(words);
    typist.click(body, from + words.length, { to: from });
    assert.ok(!typist.field(body), 'the words are selected on the screen');
    typist.type('X');
    await released(typist, body);
    assert.equal(body.reads, reads);
    assert.equal(typist.lost, '');
  }
});

test('words are selected and typed over, and then the person clicks into where they were: it goes on behind the new ones', async () => {
  const body = new Body(text('one two three')).select('two');
  const typist = frozen(body);
  typist.type('new');
  typist.click(body, body.find('two') + 1);
  typist.type('er');
  typist.click(body, body.find('three') + 5);
  typist.type('!');
  await released(typist, body);
  assert.equal(body.reads, 'one newer three!|');
});

test('a link, a box to tick, the other mouse button, or a click that began elsewhere: not a click into the frozen text', () => {
  const body = new Body(text('one'));
  const typist = frozen(body);
  const link = new Thing();
  link.isControl = true;
  body.dom.append(link);
  const elsewhere = new Thing();
  const nothing = (what: string, act: () => void) => {
    act();
    assert.ok(!typist.field(body), what);
    goTo(tab.body);
  };
  nothing('a link', () => typist.click(body, 2, { on: link }));
  nothing('the other button', () => typist.click(body, 2, { button: 2 }));
  nothing('beside the text', () => typist.click(body, 2, { on: elsewhere }));
  nothing('down beside it', () => (typist.mouseDown(elsewhere), typist.mouseUp(body.dom, 2)));
  nothing('up beside it', () => (typist.mouseDown(body.dom), typist.mouseUp(elsewhere, 2)));
  nothing('the same button up again', () => typist.mouseUp(body.dom, 2));
  nothing('a menu has opened for it', () => (typist.mouseDown(body.dom), typist.ahead.forgetPress(), typist.mouseUp(body.dom, 2)));
  nothing('something in the text has the keyboard since the button went down', () => {
    typist.mouseDown(body.dom);
    link.focus();
    typist.mouseUp(body.dom, 2);
  });
  typist.click(body, 2);
  assert.ok(typist.field(body));
});

test('words are selected, and the person clicks somewhere else in the text: they are not typed over', async () => {
  const body = new Body(text('one two')).select('two');
  const typist = frozen(body);
  typist.mouseDown(body.dom);
  assert.equal(typist.press('X'), true);
  assert.ok(!typist.field(body));
  typist.mouseUp(body.dom, body.find('one') + 3);
  typist.type('!');
  await released(typist, body);
  assert.equal(body.reads, 'one!| two');
});

test('cells or a picture are marked with the mouse: that stays as the editor has it', () => {
  const body = new Body([...text('one'), picture()]).selectPicture();
  goTo(tab.body);
  const typist = frozen(body);
  typist.click(body, 1, { to: 3 });
  assert.equal(body.reads, 'one / <image>');
});

test('the button goes down in the frozen text, and up when it can be typed in: the caret is there; not when it can only be read', async () => {
  for (const isEditable of [true, false]) {
    const body = new Body(text('one two'));
    const typist = frozen(body);
    typist.mouseDown(body.dom);
    await released(typist, body, isEditable);
    typist.mouseUp(body.dom, body.find('one') + 3);
    assert.equal(body.hasFocus(), isEditable);
    if (isEditable) assert.equal(body.reads, 'one| two');
  }
});

test('Cmd+A with nothing typed selects the text, which is copied or typed over; with letters it is for them', async () => {
  const body = new Body(text('one', 'two')).writeBehind('one');
  const typist = frozen(body);
  typist.type('x');
  assert.equal(typist.press('a', { metaKey: true }), true);
  const field = typist.field(body)!;
  Object.assign(field, { value: '', selectionEnd: 0 });
  assert.equal(typist.press('a'), true, 'just a letter');
  assert.equal(typist.press('a', { ctrlKey: true }), false);
  assert.ok(!typist.field(body));
  typist.type('new');
  await released(typist, body);
  assert.equal(linesOf(body.state.doc), 'new');
});

test('undo with nothing typed leaves the title alone; with letters it is for them', () => {
  const body = new Body(text('one')).writeBehind('one');
  const typist = frozen(body);
  assert.equal(typist.press('z', { metaKey: true }), false);
  typist.type('x');
  assert.equal(typist.press('z', { metaKey: true }), true);
});

test('Cmd+C with nothing typed copies the picture that is selected; otherwise the browser copies by itself', () => {
  const body = new Body([...text('one'), picture()]).selectPicture();
  const typist = frozen(body);
  assert.deepEqual(typist.copy(), { 'text/html': 'image', 'text/plain': '*' });
  typist.type('x');
  assert.equal(typist.copy(), null);
  const other = new Body(text('one')).writeBehind('one');
  assert.equal(frozen(other).copy(), null, 'nothing is selected');
});

test('the person goes to the title: the keyboard stays there, and what was typed before is in the text', async () => {
  const body = new Body(text('one')).writeBehind('one');
  const typist = frozen(body);
  typist.type('!');
  const title = new Thing();
  goTo(title);
  assert.ok(!typist.field(body));
  assert.equal(typist.ahead.holdsLetters(), true);
  await released(typist, body);
  assert.equal(body.reads, 'one!|');
  assert.ok(tab.activeElement === title);
  assert.equal(body.scrolled, 0);
});

test('the window loses the keyboard for a moment: the field stays, and what is in it', () => {
  const body = new Body(text('one')).writeBehind('one');
  const typist = frozen(body);
  typist.type('ab');
  const field = typist.field(body)!;
  field.dispatchEvent(new Event('blur')); // it still is the active element then
  assert.ok(typist.field(body) === field);
  assert.equal(field.value, 'ab');
});

test('a character is being composed when the page is ready: it goes in when it is finished, once', async () => {
  const body = new Body(text('one')).writeBehind('one');
  const typist = frozen(body);
  const field = typist.field(body)!;
  field.dispatchEvent(new Event('compositionstart'));
  typist.type('e');
  await released(typist, body);
  assert.equal(body.reads, 'one|', 'not half done');
  field.value = 'é';
  field.dispatchEvent(new Event('compositionend'));
  await moment();
  assert.equal(body.reads, 'oneé|');
  assert.equal(typist.handed.length, 1);
});

test('a character is composed and finished while the page is frozen: nothing goes in before the page is ready', async () => {
  const body = new Body(text('one')).writeBehind('one');
  const typist = frozen(body);
  const field = typist.field(body)!;
  field.dispatchEvent(new Event('compositionstart'));
  typist.type('é');
  field.dispatchEvent(new Event('compositionend'));
  await moment();
  assert.equal(body.reads, 'one|');
  await released(typist, body);
  assert.equal(body.reads, 'oneé|');
});

test('the person goes to the title in the middle of a composed character: the text does not wait for its end', async () => {
  const body = new Body(text('one')).writeBehind('one');
  const typist = frozen(body);
  typist.field(body)!.dispatchEvent(new Event('compositionstart'));
  typist.type('e');
  goTo(new Thing());
  await released(typist, body);
  assert.equal(body.reads, 'onee|');
});

test('the page arrives while a character is being composed, and the person leaves: what was typed is in the text', async () => {
  const body = new Body(text('one')).writeBehind('one');
  const typist = frozen(body);
  typist.type('a');
  typist.field(body)!.dispatchEvent(new Event('compositionstart'));
  await released(typist, body);
  assert.equal(body.reads, 'one|');
  typist.ahead.leave();
  assert.equal(body.reads, 'onea|');
});

test('the person leaves while the page is frozen: nothing goes into a text that is not the page as it is now', () => {
  const body = new Body(text('one')).writeBehind('one');
  const typist = frozen(body);
  typist.type('a');
  typist.field(body)!.dispatchEvent(new Event('compositionstart'));
  typist.ahead.leave();
  assert.equal(body.reads, 'one|');
  assert.equal(typist.ahead.holdsLetters(), true);
});

test('a to-do is not drawn yet: the keys go on coming to the field until it is, and all of them are in order', async () => {
  const body = new Body(text('one')).writeBehind('one');
  const typist = frozen(body);
  typist.type('a');
  body.isDrawn = false;
  await released(typist, body);
  drawn();
  typist.type('b');
  assert.equal(body.reads, 'one|');
  body.isDrawn = true;
  drawn();
  assert.equal(body.reads, 'oneab|');
  assert.equal(typist.settled, 1, 'React has done first what it had left');
  assert.equal(typist.lost, '');
});

test('a to-do is not drawn yet, and a character is being composed by the time it is: it waits for its end', async () => {
  const body = new Body(text('one')).writeBehind('one');
  const typist = frozen(body);
  body.isDrawn = false;
  await released(typist, body);
  const field = typist.field(body)!;
  field.dispatchEvent(new Event('compositionstart'));
  typist.type('é');
  body.isDrawn = true;
  drawn();
  assert.equal(body.reads, 'one|');
  field.dispatchEvent(new Event('compositionend'));
  await moment();
  assert.equal(body.reads, 'oneé|');
});

test('a to-do is not drawn yet, and the person clicks into another line, which has the keyboard: they go on there', async () => {
  const body = new Body(text('one', 'two')).writeBehind('one');
  const typist = frozen(body);
  typist.type('a');
  body.isDrawn = false;
  await released(typist, body);
  body.writeBehind('two');
  body.isDrawn = true;
  drawn();
  assert.equal(body.reads, 'onea / two|');
  assert.ok(body.hasFocus());
});

test('the tab may be about to close: what waits is in the frozen text at once, never a second time, and typing goes on', async () => {
  const body = new Body(text('one')).writeBehind('one');
  const typist = frozen(body);
  typist.type('ab');
  typist.ahead.putIn();
  assert.equal(body.reads, 'oneab|');
  assert.equal(body.isEditable, false);
  typist.ahead.putIn();
  assert.equal(body.reads, 'oneab|');
  typist.type('c');
  await released(typist, body);
  assert.equal(body.reads, 'oneabc|');
  assert.equal(typist.lost, '');
});

test('the tab may be about to close, and the text of the page is not there yet: the letters go on waiting for it', async () => {
  const body = new Body(text('one'));
  body.isEditable = false;
  const typist = new Typist();
  typist.ahead.freeze(body.editor);
  typist.ahead.take(0);
  typist.type('a');
  typist.ahead.putIn();
  assert.equal(linesOf(body.state.doc), 'one');
  await released(typist, body);
  assert.equal(body.reads, 'a|one');
});

test('the page has been taken off the screen: the letters are put in, and no new field is made', () => {
  const body = new Body(text('one')).writeBehind('one');
  const typist = frozen(body);
  typist.type('a');
  typist.field(body)!.isConnected = false;
  typist.ahead.putIn();
  assert.equal(body.reads, 'onea|');
  assert.ok(!typist.field(body));
});

test('live: others write above, in front of the caret and below meanwhile: the letters are where the caret was', async () => {
  const { mine, other, sync } = live(...text('one', 'two'));
  const typist = frozen(mine.writeBehind('two'));
  other.goTo(1);
  other.type('They: ');
  other.goTo('two');
  other.dispatch(other.state.tr.insertText('new ', other.state.selection.from - 3));
  sync();
  typist.type('!');
  await released(typist, mine);
  assert.equal(mine.reads, 'They: one / new two!|');
  assert.equal(sync(), 'paragraph They: one  paragraph new two!');
});

test('live: somebody else writes other words in the line that the person types in: it still is their line', async () => {
  const { mine, other, sync } = live(...text('first', 'second', 'third'));
  const typist = frozen(mine.writeBehind('second'));
  typist.type('!');
  other.edit('second', ({ tr }) => tr.insertText('quite another text'));
  sync();
  await released(typist, mine);
  assert.equal(linesOf(mine.state.doc), 'first / quite another text! / third');
});

test('live: the line is taken out by somebody else: the letters get a new one there, and are in no line of theirs', async () => {
  const { mine, other, sync } = live(...text('first line', 'second line', 'third line'));
  const typist = frozen(mine.writeBehind('second line'));
  typist.type('mine');
  other.write(...text('first line', 'third line'));
  sync();
  await released(typist, mine);
  assert.equal(linesOf(mine.state.doc), 'first line / mine / third line');
});

test('live: words are typed over: their place is taken, but not when somebody else has written in them', async () => {
  for (const theirs of ['', '-']) {
    const { mine, other, sync } = live(...text('one two three'));
    const typist = frozen(mine.select('two'));
    typist.type('X');
    if (theirs) other.dispatch(other.state.tr.insertText(theirs, other.state.doc.textContent.indexOf('two') + 2));
    sync();
    await released(typist, mine);
    assert.equal(linesOf(mine.state.doc), theirs ? 'one t-woX three' : 'one X three');
    sync();
  }
});

test('live: a picture is selected, and the person types: it stays, and the letters are below it', async () => {
  const { mine } = live(...text('one'), picture(), ...text('two'));
  const typist = frozen(mine.selectPicture());
  typist.type('X');
  await released(typist, mine);
  assert.match(linesOf(mine.state.doc), /^one \/ <image> \/ X/);
});

test('live: undo takes back what was handed over, and not what was typed before', async () => {
  const { mine, me } = live(...text('one'));
  mine.writeBehind('one');
  mine.dispatch(mine.state.tr.insertText('!'));
  const typist = frozen(mine);
  typist.type('ab');
  await released(typist, mine);
  assert.equal(linesOf(mine.state.doc), 'one!ab');
  mine.dispatch(mine.state.tr.insertText('c'));
  me.undo.undo();
  assert.equal(linesOf(mine.state.doc), 'one!ab', 'what comes after it is a step of its own');
});

test('the person goes to another page: the text without and with their letters goes along, and the live document they were typed in', () => {
  const { mine, me } = live(...text('one'));
  const typist = frozen(mine.writeBehind('one'));
  typist.type('ab');
  const letters = typist.ahead.takeAlong(null)!;
  assert.deepEqual([linesOf(letters.before), linesOf(letters.after)], ['one', 'oneab']);
  assert.ok(letters.typedIn !== me.doc, 'a copy, as the page on the screen goes');
  assert.equal(letters.typedIn.clientID, me.doc.clientID);
  assert.match(letters.typedIn.getXmlFragment('default').toString(), /oneab/);
  assert.equal(typist.ahead.holdsLetters(), false);
});

test('the person goes to another page: letters that are in the text already, but not stored, go along as well', () => {
  const { mine } = live(...text('one more'));
  const letters = frozen(mine.writeBehind('more')).ahead.takeAlong(page(...text('one')))!;
  assert.deepEqual([linesOf(letters.before), linesOf(letters.after)], ['one', 'one more']);
});

test('the person goes to another page: nothing was typed, or before the text was there: nothing goes along', (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const { mine } = live(...text('one'));
  assert.ok(frozen(mine.writeBehind('one')).ahead.takeAlong(null) === null);
  assert.equal(warn.mock.callCount(), 0);

  mine.isEditable = false;
  const typist = new Typist();
  typist.ahead.freeze(mine.editor);
  typist.ahead.take(0);
  typist.type('a');
  assert.ok(typist.ahead.takeAlong(null) === null);
  assert.equal(warn.mock.callCount(), 1, 'that letters are gone is said');
});
