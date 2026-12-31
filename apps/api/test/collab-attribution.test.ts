// Whoever sends forbidden content is named and suspended, however many people type at the same moment and however large
// the page is. The search for the sender gave up beyond eight people, or when the page was large: nobody was suspended,
// and everybody had to load the page again each time (review 2026-12-22, 60 times in 25 seconds).
// When edits of several people go over a size limit, those that fit go in, and only whoever is alone and still goes over
// it is refused: somebody could have 12 people suspended by making a text too long five times (same review).

import { test, before, beforeEach, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import * as Y from 'yjs';
import { buildApp } from '../src/app.ts';
import { closeAllCollabRooms, type CollabWriterHooks, encodeIntegratedState, getRoomForTest, MAX_CLIENTS_PER_PAGE, setCollabWriterForTest } from '../src/collab/rooms.ts';
import { clearCollabTicketState, collabRefusalCountForTest, isUserBannedFromCollab } from '../src/collab/tickets.ts';
import { closeDatabasePools } from '../src/db.ts';
import { type Actor, type App, registerActor, shareWithGuest, writeDoc } from './guests-helpers.ts';
import { openSuper, storedYText } from './helpers/collab-server.ts';
import { eventually, guestsAsStarted, newPage, type Page, paragraph, type Peer, team } from './helpers/collab-room.ts';

const SEND_AGAIN = [{ code: 1013, reason: 'edits needed again' }];
const INVALID = [{ code: 4008, reason: 'invalid document' }];
const OVER = [{ code: 4008, reason: 'document over a size limit' }];
/** As few pages' worth of work as the search may do on the largest pages: one sender's own edits, and one other's that waited. */
const LARGE = 5;

let app: App;
let superC: pg.Client;
let everybody: Actor[];

before(async () => {
  app = buildApp();
  superC = await openSuper();
  everybody = await team(app, MAX_CLIENTS_PER_PAGE - 1);
});

beforeEach(() => clearCollabTicketState());

afterEach(async () => {
  setCollabWriterForTest(null);
  guestsAsStarted();
  await closeAllCollabRooms();
});

after(async () => {
  await app.close();
  await superC.end();
  await closeDatabasePools();
});

/** Everything received so far has been dealt with. */
async function settled(page: Page): Promise<void> {
  const room = getRoomForTest(page.id) as never as { opQueue: Promise<void> } | undefined;
  for (let seen: unknown = null; room && seen !== room.opQueue; ) {
    seen = room.opQueue;
    await room.opQueue;
  }
}

const sizeOf = (page: Page) => encodeIntegratedState(getRoomForTest(page.id)!.doc).byteLength;

/** A page of `kB` where the first `people` of the team are. `asLarge`: the search may do no more than on a 6.5 MB page. */
async function together(people: number, { kB = 0, asLarge = false, guest = false } = {}): Promise<{ page: Page; peers: Peer[]; atOnce: (send: () => void, hooks?: CollabWriterHooks) => Promise<number> }> {
  const page = await newPage(app, everybody[0]);
  if (guest) assert.equal((await shareWithGuest(app, everybody[0], page.id, await registerActor(app, 'guest'), 'viewer')).statusCode, 200);
  if (kB) {
    // Long lines on the largest pages: the search counts bytes, and every one of these 12 browsers holds the page in here.
    const long = kB > 1_000 ? 10 : 1;
    const lines = Array.from({ length: kB / long }, () => ({ type: 'paragraph', content: [{ type: 'text', text: 'z'.repeat(long * 1000) }] }));
    const { id } = await writeDoc(app, everybody[0], page.id, { type: 'doc', content: lines.slice(0, 1) });
    await superC.query('UPDATE blocks SET content = $1 WHERE id = $2', [JSON.stringify({ type: 'doc', content: lines }), id]);
  }
  const peers: Peer[] = [];
  for (const actor of everybody.slice(0, people)) peers.push(await page.join(actor));
  peers[0].type('first line');
  await settled(page);
  return {
    page,
    peers,
    /** Takes what `send` sends as one batch. Returns how often a state was stored for it. */
    async atOnce(send, hooks) {
      let open!: () => void;
      const gate = new Promise<void>((r) => (open = r));
      let stores = 0;
      const attributionBudget = asLarge ? { maxBytes: LARGE * sizeOf(page) } : undefined;
      setCollabWriterForTest({ attributionBudget, ...hooks, beforeBatchPersist: () => (stores++ === 0 ? gate : Promise.resolve()) });
      peers[1].type('held');
      await eventually('a batch is being stored', () => stores === 1);
      send();
      open();
      await settled(page);
      return stores - 1;
    },
  };
}

const script = (peer: Peer) => peer.type((root) => root.insert(0, [new Y.XmlElement('script')]));
/** The paragraph that says `line`. */
const line = ({ doc }: Pick<Peer, 'doc'>) => (doc.getXmlFragment('default').toArray() as Y.XmlElement[]).find((p) => p.toString().includes('>line'))!.get(0) as Y.XmlText;

/** What `build` does to the page, as an update that waits until `peer` has typed one more character. */
function waitingFor(peer: Peer, build: (root: Y.XmlFragment) => void): Uint8Array {
  const future = new Y.Doc();
  Y.applyUpdate(future, Y.encodeStateAsUpdate(peer.doc));
  future.clientID = peer.doc.clientID;
  line({ doc: future }).insert(line(peer).length, '?');
  const mine = new Y.Doc();
  Y.applyUpdate(mine, Y.encodeStateAsUpdate(future));
  const before = Y.encodeStateVector(mine);
  line({ doc: mine }).insert(line(peer).length + 1, ' ');
  build(mine.getXmlFragment('default'));
  return Y.encodeStateAsUpdate(mine, before);
}

/** Exactly these have been named: suspended, and on record. Only `counted` have a refusal counted against them. */
async function named(page: Page, who: Peer[], nobody = 0, counted: Peer[] = []): Promise<void> {
  const ids = who.map((p) => p.actor.userId).sort();
  assert.deepEqual(everybody.map((a) => a.userId).filter((id) => isUserBannedFromCollab(page.id, id)).sort(), ids);
  const { rows } = await superC.query(`SELECT actor_user_id AS id FROM audit_log WHERE target_id = $1 AND action = 'collab.rejected'`, [page.id]);
  assert.deepEqual(rows.map((r) => r.id).filter(Boolean).sort(), ids);
  assert.equal(rows.length - who.length, nobody, 'rejections nobody is named for');
  assert.deepEqual(everybody.filter((a) => collabRefusalCountForTest(page.id, a.userId) > 0), counted.map((p) => p.actor));
}

const wordsIn = (text: string) => new Set(text.match(/word\d+/g)).size;

for (const people of [12, MAX_CLIENTS_PER_PAGE]) {
  test(`${people} people type at the same moment, one of them something forbidden: that one is named`, async () => {
    const { page, peers, atOnce } = await together(people);
    await atOnce(() => peers.forEach((p, i) => (i === 7 ? script(p) : p.type(`word${i}`))));
    await named(page, [peers[7]]);
    assert.ok(peers.every((p) => p.closes.length === 1));
  });

  test(`${people} people, two of them something forbidden: both are named`, async () => {
    const { page, peers, atOnce } = await together(people);
    await atOnce(() => peers.forEach((p, i) => (i === 2 || i === 9 ? script(p) : p.type(`word${i}`))));
    await named(page, [peers[2], peers[9]]);
  });

  test(`${people} people, and forbidden content that waited for one of them: whoever sent it is named, not who typed`, async () => {
    const { page, peers, atOnce } = await together(people);
    const [writer] = peers;
    writer.type('line');
    await settled(page);
    peers[7].update(waitingFor(writer, (root) => root.push([new Y.XmlElement('script')])));
    await settled(page);
    await atOnce(() => peers.forEach((p, i) => (i === 7 ? undefined : i === 0 ? line(p).insert(4, '1') : p.type(`word${i}`))));
    await named(page, [peers[7]]);
  });

  test(`${people} people on a page as large as they get, one of them something forbidden: named the first time, and half of what the others typed goes in`, async () => {
    const { page, peers, atOnce } = await together(people, { kB: 20, asLarge: true });
    const stores = await atOnce(() => peers.forEach((p, i) => (i === 7 ? script(p) : p.type(`word${i}`))));
    await named(page, [peers[7]]);
    assert.ok(stores <= Math.ceil(Math.log2(people)), `${stores} stores`);
    const kept = wordsIn(await storedYText(superC, page.id));
    assert.ok(kept >= people / 2, `${kept} of ${people - 1} words`);
  });
}

test('a page of 6.5 MB: whoever sends something forbidden is named the first time, and at most one other word does not go in', async () => {
  const { page, peers, atOnce } = await together(12, { kB: 6_500 });
  assert.ok(sizeOf(page) > 6_500_000);
  await atOnce(() => peers.forEach((p, i) => (i === 7 ? script(p) : p.type(`word${i}`))));
  await named(page, [peers[7]]);
  const kept = wordsIn(await storedYText(superC, page.id));
  assert.ok(kept >= 10, `${kept} of 11 words`);
});

test('a page of 6.5 MB, and forbidden content that waited for the one who types: whoever sent it is named', async () => {
  const { page, peers } = await together(3, { kB: 6_500 });
  peers[0].type('line');
  await settled(page);
  peers[2].update(waitingFor(peers[0], (root) => root.push([new Y.XmlElement('script')])));
  await settled(page);
  line(peers[0]).insert(4, '1');
  await settled(page);
  await named(page, [peers[2]]);
});

test('two of 50 on a large page: both are named within two times', async () => {
  const { page, peers, atOnce } = await together(50, { kB: 20, asLarge: true });
  await atOnce(() => peers.forEach((p, i) => (i === 3 || i === 40 ? script(p) : p.type(`word${i}`))));
  const left = [peers[3], peers[40]].filter((p) => !isUserBannedFromCollab(page.id, p.actor.userId));
  assert.equal(left.length, 1);
  const again = await Promise.all(peers.slice(10, 20).map((p) => page.join(p.actor)));
  const back = await page.join(left[0].actor);
  await settled(page);
  again.forEach((p, i) => p.type(`word${100 + i}`));
  script(back);
  await settled(page);
  await named(page, [peers[3], peers[40]]);
});

test('forbidden content that waited, on a large page, for one of 12: whoever sent it is named', async () => {
  const { page, peers, atOnce } = await together(12, { kB: 20, asLarge: true });
  peers[0].type('line');
  await settled(page);
  peers[7].update(waitingFor(peers[0], (root) => root.push([new Y.XmlElement('script')])));
  await settled(page);
  await atOnce(() => peers.forEach((p, i) => (i === 7 ? undefined : i === 0 ? line(p).insert(4, '1') : p.type(`word${i}`))));
  await named(page, [peers[7]]);
});

test('so much is sent at once that there is no telling whose is forbidden: half of the people at a time it can be told', async () => {
  const { page, peers, atOnce } = await together(4, { kB: 20 });
  const [reader, ...others] = peers;
  await atOnce(() => {
    for (const p of [others[0], others[2]]) p.type('x'.repeat(5_000));
    script(others[1]);
  }, { attributionBudget: { maxBytes: 3 * sizeOf(page) + 6_000 } });
  await named(page, [others[1]]);
  assert.equal((await storedYText(superC, page.id)).split('x'.repeat(5_000)).length - 1, 1, 'who was in the other half');
  assert.ok(reader.closes.length > 0);
});

test('content of too many people waited to tell whose is forbidden: it is thrown away, and what was typed goes in', async () => {
  const { page, peers } = await together(6, { kB: 20 });
  const [writer, reader, ...others] = peers;
  writer.type('line');
  await settled(page);
  others.forEach((p, i) => p.update(waitingFor(writer, (root) => root.push([i === 3 ? new Y.XmlElement('script') : paragraph(`waited${i}`)]))));
  await settled(page);
  assert.equal(getRoomForTest(page.id)!.parkedUpdates.size, 4);
  setCollabWriterForTest({ attributionBudget: { maxBytes: LARGE * sizeOf(page) } });
  line(writer).insert(4, ' goes on');
  await settled(page);
  assert.match(await storedYText(superC, page.id), /line goes on/);
  assert.match(reader.text(), /line goes on/);
  assert.deepEqual([writer.closes, reader.closes, ...others.map((p) => p.closes)], [[], [], ...others.map(() => SEND_AGAIN)]);
  await named(page, [], 1);
});

test('a text too long only together with what waited, and too much work to tell whose doing it is: what was typed goes in, nobody is on record, and it counts against whoever left it waiting', async () => {
  const { page, peers } = await together(3);
  const [writer, reader, other] = peers;
  writer.type('line');
  await settled(page);
  other.update(waitingFor(writer, (root) => ((root.toArray() as Y.XmlElement[]).find((p) => p.toString().includes('>line'))!.get(0) as Y.XmlText).insert(6, 'w'.repeat(199_990))));
  await settled(page);
  setCollabWriterForTest({ attributionBudget: { maxBytes: 2 * sizeOf(page) } });
  line(writer).insert(4, ' goes on');
  await settled(page);
  assert.match(reader.text(), /line goes on</);
  assert.deepEqual([writer.closes, reader.closes, other.closes], [[], [], SEND_AGAIN]);
  await named(page, [], 0, [other]);
});

test('a text too long only together with what waited: what was typed goes in, and it counts against whoever left it waiting, not against who typed', async () => {
  const { page, peers } = await together(3);
  const [writer, reader, other] = peers;
  writer.type('line');
  await settled(page);
  other.update(waitingFor(writer, (root) => ((root.toArray() as Y.XmlElement[]).find((p) => p.toString().includes('>line'))!.get(0) as Y.XmlText).insert(6, 'w'.repeat(199_990))));
  await settled(page);
  line(writer).insert(4, ' goes on');
  await settled(page);
  assert.match(reader.text(), /line goes on</);
  assert.deepEqual([writer.closes, reader.closes, other.closes], [[], [], SEND_AGAIN]);
  await named(page, [], 0, [other]);
});

/** Places in the team. */
const whoseIs = (test: (userId: string) => boolean) => everybody.flatMap((a, i) => (test(a.userId) ? [i] : []));
const counted = (page: Page) => whoseIs((id) => collabRefusalCountForTest(page.id, id) > 0);
const suspended = (page: Page) => whoseIs((id) => isUserBannedFromCollab(page.id, id));

/** Those who were told that they went over a limit. It is counted against them, and nobody else is disconnected or blamed. */
function refused(page: Page, peers: Peer[]): number[] {
  const who = peers.flatMap((p, i) => (p.closes.length > 0 ? [i] : []));
  for (const i of who) assert.deepEqual(peers[i].closes, OVER);
  assert.deepEqual(counted(page), who);
  assert.deepEqual(suspended(page), []);
  return who;
}

const last = (peer: Peer) => peer.doc.getXmlFragment('default').toArray().at(-1) as Y.XmlElement;
const nested = (levels: number): Y.XmlElement => {
  const box = new Y.XmlElement('blockquote');
  box.insert(0, [levels > 1 ? nested(levels - 1) : paragraph('deep')]);
  return box;
};
const deepest = (box: Y.XmlElement): Y.XmlElement => {
  const inner = box.get(0) as Y.XmlElement;
  return inner.nodeName === 'blockquote' ? deepest(inner) : box;
};
const blocks = (count: number) => Array.from({ length: count }, () => new Y.XmlElement('paragraph'));
const LIMITS: Array<[limit: string, almost: (root: Y.XmlFragment) => void, over: (peer: Peer) => void]> = [
  ['a text over its length', (root) => root.push([paragraph('L'.repeat(150_000))]), (p) => (last(p).get(0) as Y.XmlText).insert(0, 'M'.repeat(60_000))],
  ['more blocks than a page may have', (root) => root.push(blocks(49_900)), (p) => p.type((root) => root.insert(0, blocks(200)))],
  ['blocks inside each other too deep', (root) => root.push([nested(30)]), (p) => deepest(last(p)).insert(0, [nested(10)])],
];
for (const [limit, almost, over] of LIMITS) {
  test(`${limit}, the first edit of a batch of 12 people: all the others' words are stored, and only who sent it is refused`, async () => {
    const { page, peers, atOnce } = await together(12);
    // Only two browsers receive what comes now: the other ten type on the page as it was. 50,000 blocks take 40 MB in each.
    for (const p of peers) if (p !== peers[2] && p !== peers[5]) p.socket.send = () => undefined;
    peers[2].type(almost);
    await settled(page);
    const others = peers.filter((p) => p !== peers[2]);
    await atOnce(() => {
      over(peers[2]);
      others.forEach((p, i) => p.type((root) => root.insert(0, [paragraph(`word${i}`)])));
    });
    assert.deepEqual(refused(page, peers), [2]);
    assert.equal(wordsIn(await storedYText(superC, page.id)), 11);
    assert.equal(wordsIn(peers[5].text()), 11);
  });
}

test('somebody sends more text at once than a text may hold, in a batch of 12 people: suspended, and the others\' words are stored before the page starts over', async () => {
  const { page, peers, atOnce } = await together(12);
  await atOnce(() => peers.forEach((p, i) => p.type(i === 2 ? 'M'.repeat(200_001) : `word${i}`)));
  assert.deepEqual(suspended(page), [2]);
  assert.deepEqual(counted(page), []);
  assert.equal(wordsIn(await storedYText(superC, page.id)), 11);
});

test('the same person makes a text too long five times: suspended, while nobody else is even counted, and what they typed into that text is kept', async () => {
  const { page, peers, atOnce } = await together(12);
  let attacker = peers[2];
  const others = peers.filter((p) => p !== attacker);
  attacker.type((root) => root.push([paragraph(`line${'L'.repeat(150_000)}`)]));
  await settled(page);
  for (let round = 0; round < 5; round++) {
    if (round > 0) attacker = await page.join(attacker.actor);
    await settled(page);
    await atOnce(() => {
      line(attacker).insert(4, 'M'.repeat(60_000));
      others.forEach((p, i) => line(p).insert(4, ` word${100 * round + i}`));
    });
    assert.deepEqual(attacker.closes, OVER);
  }
  assert.deepEqual(others.flatMap((p) => p.closes), []);
  assert.deepEqual(suspended(page), [2]);
  assert.deepEqual(counted(page).filter((i) => i !== 2), []);
  assert.equal(wordsIn(await storedYText(superC, page.id)), 55);
});

for (const [what, start, theirs] of [
  ['one text too long together: only the second of them is refused', 100_000, 'one'],
  ['a text of their own too long: both are refused', 150_000, 'two'],
] as const) {
  test(`two people make ${what}, and the others keep their words`, async () => {
    const { page, peers, atOnce } = await together(12);
    const [first, second] = [peers[2], peers[9]];
    for (const [p, name] of [[first, 'one'], [second, 'two']] as const) {
      p.type((root) => root.push([paragraph(`${name}${'L'.repeat(start)}`)]));
      await settled(page);
    }
    const text = (p: Peer, name: string) => (p.doc.getXmlFragment('default').toArray() as Y.XmlElement[]).find((e) => e.toString().includes(`>${name}`))!.get(0) as Y.XmlText;
    await atOnce(() => {
      text(first, 'one').insert(3, 'M'.repeat(60_000));
      text(second, theirs).insert(3, 'M'.repeat(60_000));
      peers.forEach((p, i) => (p === first || p === second ? undefined : p.type(`word${i}`)));
    });
    assert.deepEqual(refused(page, peers), theirs === 'one' ? [9] : [2, 9]);
    assert.equal(wordsIn(await storedYText(superC, page.id)), 10);
  });
}

test('12 people make a text too long only together: what fits goes in, and only the one it has no more room for is refused', async () => {
  const { page, peers, atOnce } = await together(12);
  peers[0].type('line');
  await settled(page);
  await atOnce(() => peers.forEach((p) => line(p).insert(4, 'w'.repeat(17_000))));
  assert.equal(refused(page, peers).length, 1);
  assert.equal(line(peers.find((p) => p.closes.length === 0)!).length, 4 + 11 * 17_000);
});

test('a text that is full: who types into it is refused, who types elsewhere on the page at the same moment is not', async () => {
  const { page, peers, atOnce } = await together(12);
  peers[0].type(`line${'w'.repeat(199_996)}`);
  await settled(page);
  await atOnce(() => peers.forEach((p, i) => (i % 2 ? line(p).insert(4, 'x') : p.type(`word${i}`))));
  assert.deepEqual(refused(page, peers), [1, 3, 5, 7, 9, 11]);
  assert.equal(wordsIn(await storedYText(superC, page.id)), 6);
});

test('one person in two windows, and one of them types into a text that is full: that window is told, what was typed in the other is stored', async () => {
  const { page, peers, atOnce } = await together(3);
  peers[0].type(`line${'w'.repeat(199_996)}`);
  const [full, other] = [await page.join(everybody[1]), peers[1]];
  await settled(page);
  await atOnce(() => {
    other.type('word1');
    line(full).insert(4, 'x');
  });
  assert.deepEqual([full.closes, other.closes], [OVER, []]);
  assert.deepEqual(counted(page), [1]);
  assert.equal(wordsIn(await storedYText(superC, page.id)), 1);
});

test('one person pastes into the same text in two windows, too long only together: one paste is stored, the other window is told, and the person is not suspended', async () => {
  const { page, peers, atOnce } = await together(3);
  peers[0].type('line');
  const windows = [await page.join(everybody[1]), peers[1]];
  await settled(page);
  await atOnce(() => windows.forEach((w) => line(w).insert(4, 'w'.repeat(150_000))));
  assert.deepEqual(windows.map((w) => w.closes).sort((a, b) => a.length - b.length), [[], OVER]);
  assert.deepEqual([counted(page), suspended(page), peers[0].closes], [[1], [], []]);
  assert.equal(line(peers[0]).length, 150_004);
});

test('12 people type into a text that is full: one refusal after the other, and other pages get their turn between two', async () => {
  const { page, peers, atOnce } = await together(12);
  peers[0].type(`line${'w'.repeat(199_996)}`);
  await settled(page);
  let turn = 0;
  const turns: number[] = [];
  const others = () => {
    turn++;
    if (turns.length < 12) setImmediate(others);
  };
  others();
  for (const p of peers) {
    const close = p.socket.close;
    p.socket.close = (code, reason) => (turns.push(turn), close(code, reason));
  }
  await atOnce(() => peers.forEach((p) => line(p).insert(4, 'x')));
  assert.equal(refused(page, peers).length, 12);
  assert.equal(new Set(turns).size, 12);
});

test('more waits than a room may keep: only whoever has the most there is disconnected, and all that does not wait goes in', async () => {
  const { page, peers, atOnce } = await together(12);
  peers[0].type('line');
  await settled(page);
  const waits = [4, 9].map((i) => [peers[i], waitingFor(peers[0], (root) => root.push([paragraph('waited'.repeat(i))]))] as const);
  await atOnce(() => {
    waits.forEach(([p, update]) => p.update(update));
    peers.forEach((p, i) => (i === 0 ? undefined : p.type(`word${i}`)));
  }, { parkedMaxBytesPerRoom: Math.max(...waits.map(([, update]) => update.byteLength)) });
  assert.deepEqual(peers.map((p) => p.closes.length), peers.map((_, i) => (i === 9 ? 1 : 0)));
  assert.deepEqual(peers[9].closes, SEND_AGAIN);
  assert.deepEqual(counted(page), [9]);
  assert.equal(wordsIn(await storedYText(superC, page.id)), 11);
});

test('a page link on a page that a guest can read: only who sent it is told, not everybody in the batch', async () => {
  process.env.JOTBURY_GUESTS = '1';
  const { page, peers, atOnce } = await together(12, { guest: true });
  const link = new Y.XmlElement('pageLink');
  link.setAttribute('pageId', page.id);
  await atOnce(() => peers.forEach((p, i) => p.type(i === 2 ? (root) => root.push([link]) : `word${i}`)));
  assert.deepEqual(peers.map((p) => p.closes), peers.map((_, i) => (i === 2 ? [{ code: 4009, reason: 'guest_clean_doc' }] : [])));
  assert.equal(wordsIn(await storedYText(superC, page.id)), 11);
  await named(page, []);
});

test('two accounts, neither of them sends anything forbidden without the other: the one it comes from is named', async () => {
  const { page, peers, atOnce } = await together(3);
  const [, first, second] = peers;
  const theirs = new Y.Doc();
  Y.applyUpdate(theirs, Y.encodeStateAsUpdate(first.doc));
  const box = new Y.XmlElement('paragraph');
  theirs.getXmlFragment('default').push([box]);
  const outer = Y.encodeStateAsUpdate(theirs, Y.encodeStateVector(first.doc));
  const inner = new Y.Doc();
  Y.applyUpdate(inner, Y.encodeStateAsUpdate(theirs));
  const before = Y.encodeStateVector(inner);
  const root = inner.getXmlFragment('default');
  (root.get(root.length - 1) as Y.XmlElement).insert(0, [new Y.XmlElement('script')]);
  await atOnce(() => {
    first.update(outer);
    second.update(Y.encodeStateAsUpdate(inner, before));
  });
  await named(page, [second]);
  assert.deepEqual(second.closes, INVALID);
});
