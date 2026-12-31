// Seeded mutations of real live-editing frames: the same seed gives the same bytes on every machine.
import * as Y from 'yjs';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as syncProtocol from 'y-protocols/sync';
import * as encoding from 'lib0/encoding';
import { MSG_AWARENESS } from '../../src/collab/rooms.ts';
import { para, syncFrame } from './collab-server.ts';

export type Random = () => number;

/** mulberry32: small, fast and the same everywhere. */
export function seeded(seed: number): Random {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const below = (random: Random, n: number) => Math.floor(random() * n);
const pick = <T>(random: Random, from: readonly T[]): T => from[below(random, from.length)];

/** Updates as an editor produces them: paragraphs, typing in the middle, marks, a heading, a list, deletes, undo. */
export function realUpdates(clientID: number): Uint8Array[] {
  const doc = new Y.Doc();
  doc.clientID = clientID;
  const updates: Uint8Array[] = [];
  doc.on('update', (u: Uint8Array) => updates.push(u));
  const root = doc.getXmlFragment('default');
  const undo = new Y.UndoManager(root, { captureTimeout: 0 });
  root.insert(0, [para('hello world'), para('second line'), para('third')]);
  const first = (root.get(0) as Y.XmlElement).get(0) as Y.XmlText;
  first.insert(5, ', brave new');
  first.format(0, 5, { bold: true });
  first.format(2, 6, { link: { href: 'https://example.com', target: '_blank', rel: 'noopener noreferrer nofollow' } });
  first.delete(3, 4);
  const heading = new Y.XmlElement('heading');
  heading.setAttribute('level', 2 as never);
  heading.insert(0, [new Y.XmlText('a heading')]);
  root.insert(1, [heading]);
  const list = new Y.XmlElement('bulletList');
  const item = new Y.XmlElement('listItem');
  item.insert(0, [para('an item 😀')]);
  list.insert(0, [item]);
  root.push([list]);
  root.delete(2, 1);
  undo.undo();
  updates.push(Y.encodeStateAsUpdate(doc));
  return updates;
}

/** The frames the web app sends: updates, sync steps 1 and 2, and cursors. */
export function realFrames(clientID: number): Uint8Array[] {
  const updates = realUpdates(clientID);
  const doc = new Y.Doc();
  for (const u of updates) Y.applyUpdate(doc, u);
  const awareness = new awarenessProtocol.Awareness(doc);
  awareness.setLocalState({ cursor: { anchor: { type: null, tname: 'default', item: null, assoc: 0 }, head: { tname: 'default' } } });
  const cursor = encoding.createEncoder();
  encoding.writeVarUint(cursor, MSG_AWARENESS);
  encoding.writeVarUint8Array(cursor, awarenessProtocol.encodeAwarenessUpdate(awareness, [doc.clientID]));
  awareness.destroy(); // it holds a timer
  return [
    ...updates.map((u) => syncFrame((e) => syncProtocol.writeUpdate(e, u))),
    syncFrame((e) => syncProtocol.writeSyncStep1(e, doc)),
    syncFrame((e) => syncProtocol.writeSyncStep2(e, doc)),
    encoding.toUint8Array(cursor),
  ];
}

const HUGE = [[0xff, 0xff, 0xff, 0xff, 0x0f], [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x0f], [0x80, 0x80, 0x80, 0x08], [0xff, 0x7f]];

/** One to three changes at places the seed picks: a byte replaced, added or dropped, a stretch cut, repeated or moved, a
 *  huge number written in, or the end missing. */
export function mutate(random: Random, original: Uint8Array): Uint8Array {
  let bytes = Array.from(original);
  for (let n = 1 + below(random, 3); n > 0; n--) {
    const at = below(random, bytes.length + 1);
    const stretch = 1 + below(random, 8);
    switch (below(random, 9)) {
      case 0:
        bytes[at] = below(random, 256);
        break;
      case 1:
        bytes[at] = (bytes[at] ?? 0) ^ (1 << below(random, 8));
        break;
      case 2:
        bytes[at] = pick(random, [0, 1, 2, 10, 127, 128, 132, 135, 255]);
        break;
      case 3:
        bytes.splice(at, 0, below(random, 256));
        break;
      case 4:
        bytes.splice(at, stretch);
        break;
      case 5:
        bytes.splice(at, 0, ...bytes.slice(at, at + stretch));
        break;
      case 6:
        bytes.splice(at, 0, ...bytes.splice(below(random, bytes.length + 1), stretch));
        break;
      case 7:
        bytes.splice(at, 1, ...pick(random, HUGE));
        break;
      default:
        bytes = bytes.slice(0, at);
    }
  }
  return Uint8Array.from(bytes, (b) => b ?? 0);
}

/**
 * An update that reads like one from an editor but whose structs contradict each other or the document: clocks that
 * overlap or leave gaps, origins and parents that do not exist or are not elements, every kind of content anywhere,
 * deletes of anything. Most of these decode, so they reach the document itself. `near` is a clock to aim at, such as
 * the next one of somebody who is typing.
 */
export function contradictoryUpdate(random: Random, clients: readonly number[], near = 0): Uint8Array {
  const e = encoding.createEncoder();
  const num = (n: number) => encoding.writeVarUint(e, n);
  const str = (v: string) => encoding.writeVarString(e, v);
  const aimed = () => Math.max(0, near - 3 + below(random, 7));
  const id = () => {
    num(pick(random, clients));
    num(near > 0 && random() < 0.5 ? aimed() : below(random, pick(random, [4, 12, 40])));
  };
  const count = 1 + below(random, Math.min(3, clients.length));
  num(count);
  const first = below(random, clients.length);
  for (let c = 0; c < count; c++) {
    const structs = below(random, 6);
    num(structs);
    num(clients[(first + c) % clients.length]);
    num(near > 0 && random() < 0.5 ? aimed() : below(random, pick(random, [1, 1, 4, 40])));
    for (let i = 0; i < structs; i++) {
      const ref = pick(random, [0, 1, 2, 3, 4, 4, 4, 5, 6, 7, 7, 7, 8, 10]);
      if (ref === 0 || ref === 10) {
        encoding.writeUint8(e, ref);
        num(1 + below(random, 5));
        continue;
      }
      const origin = random() < 0.4;
      const rightOrigin = random() < 0.3;
      const named = random() < 0.2;
      encoding.writeUint8(e, ref | (origin ? 128 : 0) | (rightOrigin ? 64 : 0) | (named ? 32 : 0));
      if (origin) id();
      if (rightOrigin) id();
      if (!origin && !rightOrigin) {
        const inRoot = random() < 0.6;
        num(inRoot ? 1 : 0);
        if (inRoot) str(pick(random, ['default', 'default', 'other', '__proto__']));
        else id();
        if (named) str(pick(random, ['level', '__proto__', 'toString']));
      }
      if (ref === 1) num(1 + below(random, 5));
      else if (ref === 2) {
        num(2);
        str('{"a":1}');
        str('undefined');
      } else if (ref === 3) encoding.writeVarUint8Array(e, Uint8Array.of(1, 2));
      else if (ref === 4) str(pick(random, ['a', 'abc', '😀', 'a longer run of text']));
      else if (ref === 5) str('{"a":[1]}');
      else if (ref === 6) {
        str(pick(random, ['bold', 'link', '__proto__']));
        str(pick(random, ['true', 'null', '{"href":"https://a.example"}']));
      } else if (ref === 7) {
        const type = below(random, 7);
        num(type);
        if (type === 3 || type === 5) str(pick(random, ['paragraph', 'heading', 'script']));
      } else {
        num(1);
        encoding.writeAny(e, pick(random, [1, 'x', null, true, 1.5] as const));
      }
    }
  }
  const deleting = below(random, 3);
  num(deleting);
  for (let c = 0; c < deleting; c++) {
    num(clients[(first + c) % clients.length]);
    num(1);
    num(below(random, 40));
    num(1 + below(random, 5));
  }
  return encoding.toUint8Array(e);
}
