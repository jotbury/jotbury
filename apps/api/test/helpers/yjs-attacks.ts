// Small and valid Yjs updates that cost far more than their size, and honest edits to set against them.
import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import { paragraph } from './collab-room.ts';

type Write = (e: encoding.Encoder) => void;
const num = (e: encoding.Encoder, ...ns: number[]) => ns.forEach((n) => encoding.writeVarUint(e, n));
const str = encoding.writeVarString;
const byte = encoding.writeUint8;
const built = (write: Write): Uint8Array => {
  const e = encoding.createEncoder();
  write(e);
  return encoding.toUint8Array(e);
};

/** One letter after another, each to the right of the one before, in a root nobody reads or after the letter `after`. */
function letters(e: encoding.Encoder, n: number, client: number, after?: [client: number, clock: number]): void {
  byte(e, after ? 4 | 128 : 4);
  if (after) num(e, ...after);
  else {
    num(e, 1);
    str(e, 'aside');
  }
  str(e, 'x');
  for (let i = 0; i < n; i++) {
    byte(e, 1 | 128);
    num(e, client, i, 1);
  }
}

/** Inserts that all say they were made right after the same letter: each is compared with all others. With `after`, all of
 *  it waits until somebody has written that letter. */
export const manyAtOnePlace = (n: number, client = 5, after?: [client: number, clock: number]): Uint8Array =>
  built((e) => {
    num(e, 1, 1 + n + n, client, 0);
    letters(e, n, client, after);
    for (let i = 0; i < n; i++) {
      byte(e, 1 | 192);
      num(e, client, 0, client, n - i, 1);
    }
    num(e, 0);
  });

/** The same in parts that are cheap to take in one by one: part 0 are the letters, each other one `count` inserts. */
export const partAtOnePlace = (n: number, part: number, count: number, client = 5): Uint8Array =>
  built((e) => {
    if (part === 0) {
      num(e, 1, 1 + n, client, 0);
      letters(e, n, client);
    } else {
      const from = (part - 1) * count;
      num(e, 1, count, client, 1 + n + from);
      for (let i = from; i < from + count; i++) {
        byte(e, 1 | 192);
        num(e, client, 0, client, n - i, 1);
      }
    }
    num(e, 0);
  });

/** A long text of which every second letter is deleted, the last one first: each delete moves all that follow. */
export const manySplits = (n: number, client = 5): Uint8Array =>
  built((e) => {
    num(e, 1, 1, client, 0);
    byte(e, 4);
    num(e, 1);
    str(e, 'aside');
    str(e, 'x'.repeat(2 * n));
    num(e, 1, client, n);
    for (let i = n - 1; i >= 0; i--) num(e, 2 * i, 1);
  });

/** Delete ranges that lie on top of each other: each one walks over all letters. */
export const manyDeletes = (n: number, client = 5): Uint8Array =>
  built((e) => {
    num(e, 1, 1 + n, client, 0);
    letters(e, n, client);
    num(e, 1, client, n);
    for (let i = 0; i < n; i++) num(e, 0, n);
  });

/** Parts of many authors nobody has seen, each waiting for an earlier part of the same author. */
export const manyStrangers = (n: number): Uint8Array =>
  built((e) => {
    num(e, n);
    for (let i = 0; i < n; i++) {
      num(e, 1, 1000 + i, 5);
      byte(e, 0);
      num(e, 1);
    }
    num(e, 0);
  });

/** Many roots with one letter each: writing the document looks up the name of each among all of them. */
export const manyRoots = (n: number, client = 5): Uint8Array =>
  built((e) => {
    num(e, 1, n, client, 0);
    for (let i = 0; i < n; i++) {
      byte(e, 4);
      num(e, 1);
      str(e, `r${i}`);
      str(e, 'x');
    }
    num(e, 0);
  });

/** A line in which every letter has one more format than the letter before: cheap to take in, not to read. */
export const manyFormats = (n: number, client = 5): Uint8Array =>
  built((e) => {
    num(e, 1, 2 + 2 * n, client, 0);
    byte(e, 7);
    num(e, 1);
    str(e, 'default');
    num(e, 3);
    str(e, 'paragraph');
    byte(e, 7);
    num(e, 0, client, 0, 6);
    for (let i = 0; i < n; i++) {
      byte(e, i === 0 ? 6 : 6 | 128);
      if (i === 0) num(e, 0, client, 1);
      else num(e, client, 1 + 2 * i);
      str(e, `f${i}`);
      str(e, 'true');
      byte(e, 4 | 128);
      num(e, client, 2 + 2 * i);
      str(e, 'x');
    }
    num(e, 0);
  });

/** Paragraphs that do not say what they stand next to. Yjs compares each with all paragraphs that the page has, if the Yjs
 *  id is higher than those of the people who wrote them. */
export const manyNextToNothing = (n: number, client = 0xffff_0000): Uint8Array =>
  built((e) => {
    num(e, 1, n, client, 0);
    for (let i = 0; i < n; i++) {
      byte(e, 7);
      num(e, 1);
      str(e, 'default');
      num(e, 3);
      str(e, 'paragraph');
    }
    num(e, 0);
  });

/** Tiny parts of one author that nobody has seen, all of them waiting for the first one. */
export const manyWaitingParts = (n: number, client: number): Uint8Array =>
  built((e) => {
    num(e, 1, n, client, 1);
    for (let i = 0; i < n; i++) num(e, 0, 1);
    num(e, 0);
  });

/** Deletes of parts that nobody has seen. */
export const manyWaitingDeletes = (n: number, client: number): Uint8Array =>
  built((e) => {
    num(e, 0, 1, client, n);
    for (let i = 0; i < n; i++) num(e, 2 * i, 1);
  });

export const ATTACKS: Record<string, (n: number, client?: number) => Uint8Array> = {
  manyAtOnePlace,
  manySplits,
  manyDeletes,
  manyStrangers,
  manyRoots,
  manyFormats,
  manyNextToNothing,
};

/** The encoded state of a page of `lines` lines, always the same bytes. */
export function pageOf(lines: number, client = 1): Uint8Array {
  const doc = new Y.Doc();
  doc.clientID = client;
  doc.getXmlFragment('default').insert(0, Array.from({ length: lines }, (_, i) => paragraph(`line ${i} of an ordinary page`)));
  return Y.encodeStateAsUpdate(doc);
}

/** What `change` adds to the page `state` when the editor with this id makes it. */
export function editOf(state: Uint8Array, client: number, change: (root: Y.XmlFragment) => void): Uint8Array {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  doc.clientID = client;
  const before = Y.encodeStateVector(doc);
  doc.transact(() => change(doc.getXmlFragment('default')));
  return Y.encodeStateAsUpdate(doc, before);
}
