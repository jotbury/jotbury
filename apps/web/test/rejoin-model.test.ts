import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { JSONContent } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import * as Y from 'yjs';
import { baseToKeep, joinedLive, mineKept } from '../src/editor/collab/joined-page.ts';
import { changesOf, lettersInBoth, liveJson, LiveTrail, myChanges, withChanges } from '../src/editor/collab/live-trail.ts';
import { outline, schema } from './live-people.ts';

// A connection is lost in the middle of typing, and REST takes the page over: what this person wrote and what others wrote
// meanwhile are brought together from the texts alone. Here that is done on a few thousand made-up pages, and compared with
// what live editing itself makes of the same edits: that one knows of every letter who wrote it, and where.

type Random = (below: number) => number;
function randomFrom(seed: number): Random {
  let state = seed;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
}

// Every person writes with letters of their own: a word says who wrote it, and no word is there twice. "todo" anybody writes.
const LETTERS = ['ABCDEFGH', 'JKLMNPQR', 'STUVWXYZ'];
const wordOf = (who: number, count: number) => [...(count + 8).toString(8)].map((digit) => LETTERS[who][Number(digit)]).join('');

// The live document, line by line, as an editor writes it.
const LISTS = ['bulletList', 'taskList'];
type Parent = Y.XmlFragment | Y.XmlElement;
interface Place { parent: Parent; at: number }
const isList = (part: unknown) => part instanceof Y.XmlElement && LISTS.includes(part.nodeName);
const parts = (parent: Parent) => parent.toArray() as Y.XmlElement[];
const placesOf = (doc: Y.Doc): Place[] => {
  const page = doc.getXmlFragment('default');
  return parts(page).flatMap((block, at) => (isList(block) ? parts(block).map((_, i) => ({ parent: block, at: i })) : [{ parent: page, at }]));
};
/** The element that the text of a line is in: a point of a list has a paragraph for it. */
const textIn = (line: Y.XmlElement) => (line.nodeName === 'listItem' ? (line.get(0) as Y.XmlElement) : line);
const textOf = (line: Y.XmlElement) => (textIn(line).toArray() as Y.XmlText[]).map((text) => text.toString()).join('');
function newLine(parent: Parent, text: string): Y.XmlElement {
  const own = new Y.XmlElement(!isList(parent) || (parent as Y.XmlElement).nodeName === 'bulletList' ? 'paragraph' : 'taskItem');
  if (text) own.insert(0, [new Y.XmlText(text)]);
  if (!isList(parent) || own.nodeName === 'taskItem') return own;
  const point = new Y.XmlElement('listItem');
  point.insert(0, [own]);
  return point;
}

/** A page as an editor shows it: it takes away a list without points, and a page without a line gets one. */
function shown(doc: Y.Doc): PmNode {
  const content = ((liveJson(doc).content ?? []) as JSONContent[]).filter(({ type, content: points }) => !LISTS.includes(type!) || points?.length);
  return content.length ? schema.nodeFromJSON({ type: 'doc', content }) : schema.topNodeType.createAndFill()!;
}

class Someone {
  readonly doc = new Y.Doc();
  readonly out: Array<{ update: Uint8Array; at: number }> = [];
  readonly incoming: Uint8Array[] = [];
  /** The letters of a word that are still to come, and where they go. */
  private letters = '';
  private cursor: Y.RelativePosition | null = null;
  private words = 0;
  private readonly id: number;
  private readonly random: Random;
  /** Whether this person stays away from a line. */
  private readonly isTheirs: (text: string) => boolean;
  private readonly moves: boolean;
  constructor(id: number, start: Uint8Array, random: Random, isTheirs: (text: string) => boolean, moves: boolean) {
    [this.id, this.random, this.isTheirs, this.moves] = [id, random, isTheirs, moves];
    this.doc.clientID = id + 1;
    Y.applyUpdate(this.doc, start);
  }
  /** One change, as a person makes it. False when there is nothing to change. */
  goesOn(now: number): boolean {
    const before = Y.encodeStateVector(this.doc);
    let changed = false;
    this.doc.transact(() => (changed = this.typeOn() || this.begin()));
    if (changed) this.out.push({ update: Y.encodeStateAsUpdate(this.doc, before), at: now });
    return changed;
  }
  private typeOn(): boolean {
    const at = this.letters && this.cursor && Y.createAbsolutePositionFromRelativePosition(this.cursor, this.doc);
    if (!at) return false;
    const [next, ...rest] = this.letters;
    this.letters = rest.join('');
    // The line may have been removed meanwhile.
    if ((at.type.parent as Y.XmlElement | null)?.parent === null) return false;
    (at.type as Y.XmlText).insert(at.index, next);
    this.cursor = Y.createRelativePositionFromTypeIndex(at.type, at.index + 1);
    return true;
  }
  /** Types `word` into this line, one letter now and the others later. */
  private type(line: Y.XmlElement, index: number, word: string): boolean {
    const own = textIn(line);
    if (own.length === 0) own.insert(0, [new Y.XmlText()]);
    this.cursor = Y.createRelativePositionFromTypeIndex(own.get(0) as Y.XmlText, index);
    this.letters = word;
    return this.typeOn();
  }
  private begin(): boolean {
    const free = placesOf(this.doc).filter(({ parent, at }) => !this.isTheirs(textOf(parts(parent)[at])));
    if (free.length === 0) return false;
    const { parent, at } = free[this.random(free.length)];
    const line = parts(parent)[at];
    const text = textOf(line);
    const word = () => wordOf(this.id, this.words++);
    const space = text.indexOf(' ');
    switch (this.random(14)) {
      case 0: case 1: case 2: case 3: case 4: return this.type(line, text.length, `${text && ' '}${word()}`);
      case 5: return this.type(line, 0, `${word()} `);
      case 6: case 7: case 8: {
        parent.insert(at + 1, [newLine(parent, '')]);
        [this.letters, this.cursor] = [['', 'todo', word(), word()][this.random(4)], null];
        const own = textIn(parts(parent)[at + 1]);
        if (this.letters) own.insert(0, [new Y.XmlText()]);
        if (this.letters) this.cursor = Y.createRelativePositionFromTypeIndex(own.get(0) as Y.XmlText, 0);
        return true;
      }
      case 9: {
        if (parent.length === 1) return false;
        parent.delete(at, 1);
        return true;
      }
      case 10: { // a line is split at a space
        if (space < 0) return false;
        const own = textIn(line).get(0) as Y.XmlText;
        own.delete(space, own.length - space);
        parent.insert(at + 1, [newLine(parent, text.slice(space + 1))]);
        return true;
      }
      case 11: { // a word is removed
        if (space < 0) return false;
        const own = textIn(line).get(0) as Y.XmlText;
        const from = text.lastIndexOf(' ');
        own.delete(from, own.length - from);
        return true;
      }
      case 12: { // a line goes to another place
        const to = this.random(parent.length);
        if (to === at || !this.moves) return false;
        parent.delete(at, 1);
        parent.insert(to, [newLine(parent, text)]);
        return true;
      }
      default: { // two lines become one
        const above = at > 0 ? parts(parent)[at - 1] : null;
        if (!above || isList(above) || textIn(above).length === 0 || this.isTheirs(textOf(above))) return false;
        const own = textIn(above).get(0) as Y.XmlText;
        own.insert(own.length, text && ` ${text}`);
        parent.delete(at, 1);
        return true;
      }
    }
  }
}

interface Round {
  trail: LiveTrail;
  atDrop: PmNode;
  stored: PmNode;
  /** What live editing makes of it. */
  right: PmNode;
  /** The words that somebody else took away. */
  removed: ReadonlySet<string>;
}

/** Longer than this no letter was on its way to the server when the connection was lost. */
const TO_THE_SERVER_MS = 1_500;

/**
 * One page, two or three people, and a connection that is lost. The first of them is "this person". `apart`: each has lines of
 * their own. `moves`: a line may go to another place.
 */
function play(seed: number, apart: boolean, moves = true): Round {
  const random = randomFrom(seed);
  const count = 2 + random(2);
  const start = new Y.Doc();
  start.clientID = 100;
  const page = start.getXmlFragment('default');
  for (let i = 3 + random(6); i > 0; i--) {
    const lines = ['', 'todo', `one${i} two${i}`, `one${i} two${i} three${i}`, `long${i} line${i} of${i} words${i}`];
    const block = random(4) ? null : new Y.XmlElement(LISTS[random(2)]);
    page.push([block ?? newLine(page, lines[random(lines.length)])]);
    if (block) block.insert(0, Array.from({ length: 1 + random(4) }, () => newLine(block, lines[random(lines.length)])));
  }
  const first = Y.encodeStateAsUpdate(start);
  const server = new Y.Doc();
  Y.applyUpdate(server, first);
  // By the first word of the page or of a person that is in it.
  const ownerOf = (text: string): number => {
    const letter = /[A-Z\d]/.exec(text)?.[0] ?? '0';
    return Number(letter) >= 0 ? Number(letter) % count : LETTERS.findIndex((letters) => letters.includes(letter));
  };
  const all = Array.from({ length: count }, (_, i) => new Someone(i, first, random, (text) => apart && ownerOf(text) !== i, moves));
  const [me, ...others] = all;
  const trail = new LiveTrail(shown(me.doc));
  let now = 10_000;
  const arrives = (from: Someone) => {
    const sent = from.out.shift();
    if (!sent) return;
    Y.applyUpdate(server, sent.update);
    for (const other of all) if (other !== from) other.incoming.push(sent.update);
  };
  const receives = (who: Someone) => {
    const update = who.incoming.shift();
    if (!update) return;
    Y.applyUpdate(who.doc, update);
    if (who === me) trail.record(shown(me.doc), false, now);
  };
  const removed = new Set<string>();
  const goesOn = (who: Someone) => {
    const before = wordsOf(shown(who.doc));
    if (!who.goesOn(now)) return false;
    const after = wordsOf(shown(who.doc));
    if (who !== me) for (const [word, times] of before) if ((after.get(word) ?? 0) < times) removed.add(word);
    return true;
  };
  for (let step = 10 + random(70); step > 0; step--) {
    now += 20 + random(300);
    while (me.out[0] && now - me.out[0].at > TO_THE_SERVER_MS) arrives(me);
    const who = all[random(all.length)];
    const what = random(3);
    if (what === 0 && goesOn(who) && who === me) trail.record(shown(me.doc), true, now);
    if (what === 1) arrives(who);
    if (what === 2) receives(who);
  }
  trail.away(now);
  let atDrop = shown(server);
  const later = random(16);
  const readAt = random(later + 1);
  for (let step = 0; step <= later; step++) {
    if (step === readAt) atDrop = shown(server);
    const who = others[random(others.length)];
    const what = random(3);
    if (what === 0) goesOn(who);
    if (what === 1) arrives(who);
    if (what === 2) receives(who);
  }
  trail.atDrop = json(atDrop);
  const both = new Y.Doc();
  Y.applyUpdate(both, Y.encodeStateAsUpdate(server));
  Y.applyUpdate(both, Y.encodeStateAsUpdate(me.doc));
  return { trail, atDrop, stored: shown(server), right: shown(both), removed };
}

/** How often each word is there. Words that two people wrote into one another are two words, and so is a word that is not finished. */
function wordsOf(...pages: PmNode[]): Map<string, number> {
  const words = new Map<string, number>();
  for (const page of pages) for (const [word] of outline(page).matchAll(/[A-H]+|[J-R]+|[S-Z]+|(?:one|two|three|long|line|of|words)\d|to?d?o?(?![a-z])/g)) words.set(word, (words.get(word) ?? 0) + 1);
  return words;
}
function whatIsWrong(page: PmNode, { trail, stored, right, removed }: Round): string | null {
  const [there, screen, onServer, ideal] = [page, trail.latest, stored, right].map((doc) => wordsOf(doc));
  const steps = trail.steps.map(({ doc, byThisPerson }) => ({ words: wordsOf(doc), byThisPerson }));
  const tookAway = (word: string) => steps.some(({ words, byThisPerson }, i) => byThisPerson && (words.get(word) ?? 0) < (steps[i - 1].words.get(word) ?? 0));
  for (const word of new Set([...there.keys(), ...screen.keys(), ...onServer.keys(), ...ideal.keys()])) {
    const [is, mine, theirs, should] = [there, screen, onServer, ideal].map((words) => words.get(word) ?? 0);
    // Live editing loses what is typed into a line while somebody moves it.
    if (LETTERS[0].includes(word[0]) && is !== mine && is !== should) return `${word}: this person has it ${mine} times, and the page ${is} times`;
    if (LETTERS[0].includes(word[0]) && removed.has(word) && is > theirs && is > should) return `${word} is back`;
    if (LETTERS[0].includes(word[0])) continue;
    // This person had moved it: live editing has it still.
    if (removed.has(word) && is >= theirs) continue;
    // Both split a line, or wrote "todo": live editing has two of them then, and one is right as well.
    // And who takes a line away takes it away also when somebody else has just moved it.
    const isGone = steps.some(({ words }) => words.has(word)) && mine < theirs && is >= mine;
    // Somebody else went on with a word that this person moved: live editing has both of them.
    if ([...there.keys()].some((longer) => longer !== word && longer.startsWith(word) && onServer.has(longer) && !screen.has(longer))) continue;
    if (is < should && is < Math.max(mine, theirs) && !isGone) return `${word} is lost`;
    // Not a word that somebody wrote in an empty line which this person took away: better a line too much than a word less.
    if (is > Math.max(should, mine) && tookAway(word) && word !== 'todo') return `${word} is back`;
  }
  return null;
}

const ROUNDS = 1_500;
/** What `wrong` says of the page that `make` makes in each round, with all that is needed to see why. */
function inEachRound(apart: boolean, make: (round: Round) => PmNode | null, wrong: (page: PmNode, round: Round) => string | null, moves = true) {
  const [asked, reasons]: [number[], string[]] = [[], []];
  for (let seed = 1; seed <= ROUNDS; seed++) {
    const round = play(seed, apart, moves);
    const page = make(round);
    if (!page) asked.push(seed);
    const reason = page && wrong(page, round);
    if (reason) reasons.push(`${seed} ${reason}\n  screen ${outline(round.trail.latest)}\n  stored ${outline(round.stored)}\n  made   ${outline(page)}\n  right  ${outline(round.right)}`);
  }
  return { asked: asked.length, reasons };
}
const json = (page: PmNode) => page.toJSON() as JSONContent;

for (const apart of [true, false]) {
  const how = apart ? 'each in lines of their own' : 'also in the same lines';
  test(`what people wrote, ${how}, is brought together as live editing does it, or the person is asked`, () => {
    const { asked, reasons } = inEachRound(apart, ({ trail, stored }) => joinedLive(trail, json(stored)), whatIsWrong);
    assert.equal(reasons.length, 0, reasons.slice(0, 3).join('\n'));
    // These pages are much more alike in their lines, and changed much more at once, than a real one.
    assert.ok(asked < ROUNDS * (apart ? 0.25 : 0.55), `asked ${asked} times in ${ROUNDS}`);
  });
}

test('the page as it is on the server when somebody asks for it, or as it is on screen, is no base: words get lost, or come back', () => {
  const joinedFrom = (base: PmNode, { trail, stored }: Round) => {
    const changes = myChanges(base, trail.latest, stored);
    return changes && withChanges(stored, changes);
  };
  assert.ok(inEachRound(true, (round) => joinedFrom(round.atDrop, round), whatIsWrong).reasons.length > ROUNDS / 10);
  assert.ok(inEachRound(true, (round) => joinedFrom(round.trail.latest, round), whatIsWrong).reasons.length > ROUNDS / 10);
});

/** "Keep mine": which word of this person is not on the page. */
function whatIsMissing(page: PmNode, { trail }: Round): string | null {
  const there = wordsOf(page);
  const missing = [...wordsOf(trail.latest)].find(([word, times]) => LETTERS[0].includes(word[0]) && (there.get(word) ?? 0) < times);
  return missing ? `${missing[0]} is missing` : null;
}
/** "Keep mine": which line that others wrote is not on the page, although this person never worked on it. */
function whatIsReplaced(page: PmNode, { trail, stored }: Round): string | null {
  const lines = (one: PmNode) => one.children.flatMap((block) => (LISTS.includes(block.type.name) ? block.children : [block]));
  // Every line that this person changed, in all its states, and what others made of it on this screen.
  const worked = lines(trail.latest).map((line) => line.textContent).filter((text) => /[A-H]/.test(text));
  trail.steps.forEach(({ doc, byThisPerson }, i) => {
    if (!byThisPerson) return;
    for (const { from, to, now } of changesOf(lines(trail.steps[i - 1].doc), lines(doc)))
      for (const line of [...lines(trail.steps[i - 1].doc).slice(from, to), ...now]) worked.push(line.textContent);
  });
  for (const line of lines(stored)) {
    const text = line.textContent;
    // It may be such a line, written on by somebody else, or a part of one that they split: then this person's stays.
    const isPartOf = (own: string) => own.split(' ').some((word) => /\d/.test(word) && text.split(' ').includes(word));
    if (text === '' || worked.some((own) => own && (isPartOf(own) || own.includes(text) || text.includes(own) || lettersInBoth(own, text) * 2 >= Math.min(own.length, text.length)))) continue;
    if (!lines(page).some((other) => other.textContent === text)) return `"${text}" of others is not there any more`;
  }
  return null;
}

/** "Keep mine" when lines were joined or split: which word that the page had is gone from it, or there twice, and nobody did that. */
function whatIsTorn(page: PmNode, { trail, stored }: Round): string | null {
  const [there, screen, onServer] = [page, trail.latest, stored].map((doc) => wordsOf(doc));
  for (const word of new Set([...there.keys(), ...screen.keys()])) {
    if (!/\d/.test(word)) continue; // of a word that somebody types half may be there
    const [is, mine, theirs] = [there, screen, onServer].map((words) => words.get(word) ?? 0);
    if (is < Math.min(mine, theirs)) return `${word} is gone, and nobody took it away`;
    if (is > Math.max(mine, theirs)) return `${word} is there ${is} times`;
  }
  return null;
}

test('"Keep mine" keeps every word of this person, and the lines that only others worked on', () => {
  for (const apart of [true, false]) {
    const kept = ({ trail, stored }: Round) => {
      const base = baseToKeep(trail, json(stored));
      return base && mineKept(base, trail.latest, stored);
    };
    const { asked, reasons } = inEachRound(apart, kept, whatIsMissing);
    assert.equal(reasons.length, 0, reasons.slice(0, 3).join('\n'));
    assert.ok(asked < ROUNDS / 15, `the whole page was replaced ${asked} times in ${ROUNDS}`);
    // One that this person moved and somebody else wrote on is one that both changed, and that is not seen here.
    const replaced = inEachRound(apart, kept, whatIsReplaced).reasons;
    assert.ok(replaced.length <= 2, replaced.join('\n'));
    const torn = inEachRound(apart, kept, whatIsTorn, false).reasons;
    // Left are mixtures: half a line joined to the next one, letters that grow together with a word where a line is split. Until a
    // join and a split were each one change there were 39.
    assert.ok(torn.length <= (apart ? 0 : ROUNDS / 100), `${torn.length}\n${torn.join('\n')}`);
  }
});
