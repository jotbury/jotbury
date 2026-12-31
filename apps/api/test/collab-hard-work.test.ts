// Small and valid updates that would keep the server busy for seconds or minutes (LE-2, review 2026-12-22): the thread that
// serves everybody is given back in time, whoever sent them goes on over REST for a minute, and nobody else notices.

import { test, before, beforeEach, after, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import * as Y from 'yjs';
import { buildApp } from '../src/app.ts';
import { verifyPassword } from '../src/auth/password.ts';
import { closeAllCollabRooms, getRoomForTest, setCollabWriterForTest } from '../src/collab/rooms.ts';
import { clearCollabTicketState, collabRefusalCountForTest, isUserBannedFromCollab } from '../src/collab/tickets.ts';
import { Attempt, type PageCost } from '../src/collab/page-cost.ts';
import { EXTRA_WORK_MS, extraWorkLeft, forgetWork, restingFor, useExtraWork } from '../src/collab/work-budget.ts';
import { cpuMs, setSlownessForTest, slowness } from '../src/collab/work-limit.ts';
import { closeDatabasePools } from '../src/db.ts';
import { type Actor, type App } from './guests-helpers.ts';
import { openSuper, savedText, storedYText } from './helpers/collab-server.ts';
import { eventually, logged, newPage, type Page, paragraph, type Peer, team } from './helpers/collab-room.ts';
import { busyMachine, copyingTakes, everyPartTakes } from './helpers/processor-time.ts';
import { manyAtOnePlace, manyDeletes, manyFormats, manyNextToNothing, manyRoots, manySplits, manyStrangers, manyWaitingDeletes, manyWaitingParts, partAtOnePlace } from './helpers/yjs-attacks.ts';

const TOO_MUCH = [{ code: 1013, reason: 'too much work at once' }];

let app: App;
let superC: pg.Client;
let ann: Actor;
let ben: Actor;
let cem: Actor;

before(async () => {
  app = buildApp();
  superC = await openSuper();
  [ann, ben, cem] = await team(app, 2);
});
beforeEach(() => clearCollabTicketState());
afterEach(async () => {
  mock.timers.reset();
  mock.restoreAll();
  setSlownessForTest(null);
  setCollabWriterForTest(null);
  await closeAllCollabRooms();
});
after(async () => {
  await app.close();
  await superC.end();
  await closeDatabasePools();
});

/** Everything received so far has been dealt with, and what the server sent back has been answered. Edits that are held
 *  because this machine is busy at the moment are waited for as well, or not (`held`). */
async function settled(page: Page, held = false): Promise<void> {
  for (let seen: unknown = null; ; ) {
    const room = getRoomForTest(page.id) as unknown as { opQueue: Promise<void>; pendingBatch: unknown[] } | undefined;
    if (!room || (seen === room.opQueue && (held || room.pendingBatch.length === 0))) return;
    if (seen === room.opQueue) await new Promise((resolve) => setTimeout(resolve, 5));
    seen = room.opQueue;
    await room.opQueue;
    await new Promise((resolve) => setImmediate(resolve));
  }
}
async function join(page: Page, actor: Actor, doc = new Y.Doc()): Promise<Peer> {
  const peer = await page.join(actor, { doc });
  await settled(page);
  return peer;
}
const stored = (page: Page) => storedYText(superC, page.id);
const times = (text: string, part: string) => text.split(part).length - 1;
const resting = () => [ann, ben, cem].map((a) => restingFor(a.userId) > 0);
const nobodySuspended = (page: Page) =>
  assert.deepEqual([ann, ben, cem].map((a) => collabRefusalCountForTest(page.id, a.userId)), [0, 0, 0]);
const ticket = (actor: Actor, page: Page) =>
  app.inject({ method: 'POST', url: '/collab/ticket', headers: { authorization: `Bearer ${actor.token}` }, payload: { pageId: page.id } });

/** Runs `work` and returns the longest time that this thread worked without a pause, in ms of the reference machine. */
async function longestBlock(work: () => Promise<void>): Promise<number> {
  let longest = 0;
  let last = cpuMs();
  let running = true;
  const tick = () => {
    const now = cpuMs();
    longest = Math.max(longest, now - last);
    last = now;
    if (running) setImmediate(tick);
  };
  setImmediate(tick);
  await work();
  await new Promise((resolve) => setImmediate(resolve));
  running = false;
  return longest / slowness();
}
/** Twice what is allowed, which is what a second try may take on a busy machine (work-limit.ts), and what comes with it. The
 *  worst of the attacks below goes on for many seconds when it is not stopped (10,000 letters at one place: 25 s). */
const LONGEST_MS = 2.5 * EXTRA_WORK_MS;

const manyLines = (count: number, name = 'line') => Array.from({ length: count }, (_, i) => paragraph(`${name} ${i}.`));

const ATTACKS: Array<[name: string, update: () => Uint8Array, linesOfPage?: number]> = [
  ['20,000 letters at one place (240 kB)', () => manyAtOnePlace(20_000)],
  ['a text cut into 100,000 pieces (560 kB)', () => manySplits(100_000)],
  ['50,000 deletions on top of each other (500 kB)', () => manyDeletes(50_000)],
  ['parts of 20,000 unknown authors, the most that one person may bring (120 kB)', () => manyStrangers(20_000)],
  ['20,000 texts that no page shows (200 kB)', () => manyRoots(20_000)],
  ['a line with 5,000 formats (100 kB)', () => manyFormats(5_000)],
  ['2,000 paragraphs that do not say where they belong, on a page of 20,000 lines (42 kB)', () => manyNextToNothing(2_000), 20_000],
];
for (const [name, attack, linesOfPage = 0] of ATTACKS) {
  test(`${name}: the server is free again in time, and what others type goes in`, async () => {
    const page = await newPage(app, ann);
    const [writer, attacker] = [await join(page, ann), await join(page, ben)];
    writer.type((root) => root.push(manyLines(linesOfPage)));
    await settled(page);
    const update = attack();
    const longest = await longestBlock(async () => {
      writer.type('typed just before');
      attacker.update(update);
      writer.type('typed just after');
      await settled(page);
    });
    assert.ok(longest < LONGEST_MS, `the server did nothing else for ${Math.round(longest)} ms`);
    assert.deepEqual(attacker.closes, TOO_MUCH);
    assert.deepEqual(writer.closes, []);
    assert.deepEqual(resting(), [false, true, false]);
    nobodySuspended(page);
    writer.type('typed later');
    await settled(page);
    const text = await stored(page);
    assert.equal(times(text, '<paragraph>'), linesOfPage + 3);
    assert.ok(text.endsWith('<paragraph>typed just before</paragraph><paragraph>typed just after</paragraph><paragraph>typed later</paragraph>'), text.slice(-300));
  });
}

test('a long page: everything made a heading, a section moved, all of it deleted, each of these undone: nothing of it is extra work', async () => {
  const page = await newPage(app, ann);
  const [writer, other] = [await join(page, ann), await join(page, ben)];
  const root = writer.doc.getXmlFragment('default');
  root.push(manyLines(10_000));
  await settled(page);
  const undo = new Y.UndoManager(root, { captureTimeout: 0, trackedOrigins: new Set(['typed']) });
  const steps: Record<string, () => void> = {
    headings: () => {
      for (let i = 0; i < 10_000; i++) {
        root.delete(i, 1);
        const heading = new Y.XmlElement('heading');
        heading.setAttribute('level', 2 as never);
        heading.insert(0, [new Y.XmlText(`line ${i}.`)]);
        root.insert(i, [heading]);
      }
    },
    'a section moved': () => {
      root.delete(1_000, 5_000);
      root.insert(4_000, manyLines(5_000, 'moved'));
    },
    'all deleted': () => root.delete(0, root.length),
  };
  for (const [what, work] of Object.entries(steps)) {
    for (const [step, change] of [[what, () => writer.doc.transact(work, 'typed')], [`${what}, undone`, () => void undo.undo()]] as const) {
      forgetWork();
      change();
      await settled(page);
      assert.ok(extraWorkLeft(ann.userId) > 0.8 * EXTRA_WORK_MS, `${step}: ${extraWorkLeft(ann.userId)} left`);
      assert.deepEqual([...writer.closes, ...other.closes], [], step);
      assert.ok(other.doc.getXmlFragment('default').toString() === root.toString(), step); // yes or no: a difference would fill the memory
    }
  }
  assert.ok((await stored(page)) === root.toString(), 'all of it is stored');
});

test('whoever asked too much of the server goes on over REST, and live editing is back after a minute', async () => {
  const page = await newPage(app, ann);
  const other = await newPage(app, ben, 'Another page');
  const attacker = await join(page, ben);
  const elsewhere = await join(other, ben);
  attacker.update(manyAtOnePlace(20_000));
  await settled(page);
  assert.deepEqual(attacker.closes, TOO_MUCH);

  const refused = await ticket(ben, page);
  assert.equal(refused.statusCode, 429, 'which the browser takes for a server that is away, unlike a 403');
  const seconds = Number(refused.headers['retry-after']);
  assert.ok(seconds > 50 && seconds <= 60, `${seconds} s`);
  assert.equal((await ticket(ann, page)).statusCode, 200, 'nobody else');
  elsewhere.type('on the other page');
  assert.deepEqual(elsewhere.closes, TOO_MUCH, 'their other pages as well');

  mock.timers.enable({ apis: ['Date'], now: Date.now() + 61_000 });
  assert.equal((await ticket(ben, page)).statusCode, 200);
  assert.equal(extraWorkLeft(ben.userId), EXTRA_WORK_MS, 'a new minute, with all that belongs to it');
  const back = await join(page, ben);
  back.type('back again');
  await settled(page);
  assert.deepEqual(back.closes, []);
  assert.equal(await stored(page), '<paragraph>back again</paragraph>');
});

test('what somebody has left waiting comes in with the next letter of another person: the one who typed is not made to pay', async () => {
  const page = await newPage(app, ann);
  const [writer, attacker] = [await join(page, ann), await join(page, ben)];
  writer.type('one');
  await settled(page);
  attacker.update(manyAtOnePlace(20_000, 5, [writer.doc.clientID, Y.getState(writer.doc.store, writer.doc.clientID)]));
  await settled(page);
  assert.deepEqual(attacker.closes, [], 'nobody can tell yet');
  const left = extraWorkLeft(ann.userId);
  const longest = await longestBlock(async () => {
    writer.type('two');
    await settled(page);
  });
  assert.ok(longest < LONGEST_MS, `the server did nothing else for ${Math.round(longest)} ms`);
  writer.type('three');
  await settled(page);
  assert.deepEqual(writer.closes, []);
  assert.deepEqual(attacker.closes, [{ code: 1013, reason: 'edits needed again' }]);
  assert.equal(await stored(page), '<paragraph>one</paragraph><paragraph>two</paragraph><paragraph>three</paragraph>');
  assert.ok(extraWorkLeft(ann.userId) > left - 50, 'their part of it is a few bytes');

  // It is sent again by a browser that comes back, and now it is theirs alone.
  const again = await join(page, ben);
  again.answer(manyAtOnePlace(20_000, 5, [writer.doc.clientID, 0]));
  await settled(page);
  assert.deepEqual(again.closes, TOO_MUCH);
  assert.deepEqual(resting(), [false, true, false]);
  nobodySuspended(page);
});

for (const [node, clock] of [['', process.threadCpuUsage], [', in a Node that cannot tell the time of one thread', undefined]] as const) {
  test(`twenty people sign in while two type on a page of 2 MB: nobody who types is charged for that${node}`, async (t) => {
    const page = await newPage(app, ann);
    const writers = [await join(page, ann), await join(page, ben)];
    writers[0].type((root) => root.push(Array.from({ length: 10_000 }, (_, i) => paragraph(`${i} ${'an ordinary line of a page '.repeat(7)}`))));
    await settled(page);
    forgetWork();
    const { threadCpuUsage } = process;
    t.after(() => void Object.assign(process, { threadCpuUsage }));
    Object.assign(process, { threadCpuUsage: clock });
    let typing = true;
    let signedIn = 0;
    // What a check costs is in the stored hash. This one costs what the app's own do (password-cost.test.ts); those of the
    // accounts here are cheaper (helpers/cheap-passwords.mjs).
    const base64 = (bytes: number) => randomBytes(bytes).toString('base64').replaceAll('=', '');
    const stored = `$argon2id$v=19$m=65536,t=3,p=4$${base64(16)}$${base64(32)}`;
    const before = process.cpuUsage();
    const signIns = Array.from({ length: 20 }, async () => {
      for (; typing; signedIn++) assert.equal(await verifyPassword(stored, randomUUID()), false);
    });
    for (let i = 0; i < 12; i++) {
      writers[i % 2].type(`${i}.`);
      await settled(page);
    }
    typing = false;
    await Promise.all(signIns);
    assert.ok(signedIn >= 20, `${signedIn} signed in meanwhile`);
    const work = process.cpuUsage(before).user / 1000;
    assert.ok(work > 20 * signedIn, `${work} ms of work for ${signedIn} sign-ins`); // or it was no full check
    // The other measure can be too high for a moment when this thread has to wait while others work: 0.11 at most was seen on a
    // machine with more to do than it can. With the time of the whole process it is half and more.
    for (const who of [ann, ben]) assert.ok(extraWorkLeft(who.userId) > (clock ? 0.95 : 0.75) * EXTRA_WORK_MS, `${extraWorkLeft(who.userId)} left`);
    assert.deepEqual(writers.flatMap((w) => w.closes), []);
  });
}

for (const [what, left] of [['tiny parts', manyWaitingParts(1_000_000, 900)], ['deletes', manyWaitingDeletes(500_000, 900)]] as const) {
  test(`somebody has left a great many ${what} waiting: a letter of another person is as little work as without them`, async () => {
    const page = await newPage(app, ann);
    const [writer, attacker] = [await join(page, ann), await join(page, ben)];
    setSlownessForTest(4); // so that the attacker is not over the limit already when this machine is busy
    attacker.update(left);
    await settled(page);
    setSlownessForTest(null);
    assert.deepEqual(attacker.closes, []);
    const took: number[] = [];
    for (let i = 0; i < 9; i++) {
      took.push(await longestBlock(async () => {
        writer.type(`${i}.`);
        await settled(page);
      }));
    }
    const usual = took.sort((a, b) => a - b)[4];
    assert.ok(usual < 15, `${usual.toFixed(1)} ms`); // 55 to 90 ms when all of it was read again
    // Not exactly all of it: once in some hundred letters the garbage collector steps in (up to 6 ms, seen with --trace-gc), and
    // that counts for whoever has just typed. With what waits read again each time, and that charged to them, it was 190 to 370 ms.
    assert.ok(extraWorkLeft(ann.userId) > 0.95 * EXTRA_WORK_MS, `${extraWorkLeft(ann.userId)} left`);
    assert.ok(extraWorkLeft(ben.userId) < EXTRA_WORK_MS, 'who sent it has paid for it');
    assert.equal(times(await stored(page), '<paragraph>'), 9);
    assert.deepEqual([...writer.closes, ...attacker.closes], []);
  });
}

test('whoever has made too much work has nothing waiting any more, and nobody else loses what they have waiting', async () => {
  const page = await newPage(app, ann);
  const [writer, attacker, early] = [await join(page, ann), await join(page, ben), await join(page, cem)];
  attacker.update(manyWaitingParts(1_000, 900));
  const sent: Uint8Array[] = [];
  const other = new Y.Doc();
  other.on('update', (u: Uint8Array) => void sent.push(u));
  for (const word of ['one', 'two']) other.getXmlFragment('default').push([paragraph(word)]);
  Y.applyUpdate(early.doc, Y.mergeUpdates(sent), 'remote'); // Cem has both, and the first has not arrived
  early.update(sent[1]);
  await settled(page);
  const room = getRoomForTest(page.id) as unknown as { parkedUpdates: Map<string, Uint8Array> };
  assert.deepEqual([...room.parkedUpdates.keys()], [ben.userId]);
  assert.match(await stored(page), /one.*two/, 'the server has asked Cem for it');
  const large = new Y.Doc();
  large.getXmlFragment('default').push([paragraph('never sent')]);
  const before = Y.encodeStateVector(large);
  large.getXmlFragment('default').push([paragraph('x'.repeat(170_000))]); // more than an equal share of what may wait
  early.update(Y.encodeStateAsUpdate(large, before));
  await settled(page);
  assert.deepEqual([...room.parkedUpdates.keys()].sort(), [ben.userId, cem.userId].sort());
  useExtraWork(ben.userId, EXTRA_WORK_MS);
  writer.type('three');
  await settled(page);
  assert.deepEqual([...room.parkedUpdates.keys()], []);
  assert.deepEqual([writer, attacker, early].map((p) => p.closes), [[], TOO_MUCH, []]);
  nobodySuspended(page);
  assert.match(await stored(page), /one.*two.*three/);
});

test('of what somebody has waiting a part comes in with the edit of another person: the rest waits on in their name', async () => {
  const page = await newPage(app, ann);
  const [writer, owner] = [await join(page, ann), await join(page, ben)];
  const pairs = ['a', 'b'].map((name) => {
    const doc = new Y.Doc();
    const sent: Uint8Array[] = [];
    doc.on('update', (u: Uint8Array) => void sent.push(u));
    for (const word of [`${name}1`, `${name}2`]) doc.getXmlFragment('default').push([paragraph(word)]);
    return sent;
  });
  for (const [, second] of pairs) owner.answer(second);
  await settled(page);
  const room = getRoomForTest(page.id) as unknown as { parkedUpdates: Map<string, Uint8Array> };
  const whole = room.parkedUpdates.get(ben.userId)!.byteLength;
  writer.answer(pairs[0][0]);
  await settled(page);
  assert.equal(await stored(page), '<paragraph>a1</paragraph><paragraph>a2</paragraph>');
  const rest = room.parkedUpdates.get(ben.userId)!.byteLength;
  assert.ok(rest > 0 && rest < whole, `${rest} of ${whole} bytes`);
  writer.answer(pairs[1][0]);
  await settled(page);
  assert.equal(times(await stored(page), '<paragraph>b'), 2);
  assert.equal(room.parkedUpdates.size, 0);
});

for (const [who, id] of [['the higher', 4_000_000_000], ['the lower', 1_000]] as const) {
  test(`3,000 lines written offline go into the same place as 3,000 lines of somebody else (${who} Yjs id comes back): all are stored, and nobody has to wait`, async () => {
    const page = await newPage(app, ann);
    const [online, away] = [new Y.Doc(), new Y.Doc()];
    [online.clientID, away.clientID] = [2_000_000_000, id];
    const writer = await join(page, ann, online);
    writer.type('first line');
    await settled(page);
    (await join(page, ben, away)).leave();
    await settled(page);
    const add = (doc: Y.Doc, name: string) =>
      doc.transact(() => {
        for (let i = 0; i < 3_000; i++) doc.getXmlFragment('default').insert(1, [paragraph(`${name} ${i}.`)]);
      });
    add(away, 'ben');
    add(online, 'ann');
    await settled(page);
    const longest = await longestBlock(async () => {
      const back = await join(page, ben, away);
      await settled(page);
      back.type('and one more');
      await settled(page);
      assert.deepEqual([...writer.closes, ...back.closes], []);
    });
    assert.deepEqual(resting(), [false, false, false]);
    const text = await stored(page);
    for (const name of ['ann', 'ben']) {
      for (let i = 0; i < 3_000; i++) assert.equal(times(text, `>${name} ${i}.<`), 1, `${name} ${i}`);
    }
    assert.equal(times(text, 'and one more'), 1);
    assert.ok(longest < 2 * LONGEST_MS, `${Math.round(longest)} ms`); // the same thread also plays both browsers
  });
}

/** Makes a page slow without one update that costs much: 5,000 inserts at one place, 200 at a time. */
async function slowDown(page: Page, attacker: Peer, parts = 25): Promise<void> {
  for (let part = 0; part <= parts && attacker.closes.length === 0; part++) {
    attacker.update(partAtOnePlace(5_000, part, 200, attacker.doc.clientID));
    await settled(page, true);
  }
}
/** What a browser does when the server says that the page has a new document: it takes that one. */
async function startOver(page: Page, peer: Peer): Promise<Peer> {
  await eventually('told to reload', () => peer.control.some((m) => m.type === 'reload'));
  return join(page, peer.actor);
}
const isReadOnly = (peer: Peer) => peer.control.filter((m) => 'readOnly' in m).at(-1)?.readOnly === true;

test('a page made slow by many cheap updates gets a new document: two people type on, no word is lost or there twice', async () => {
  const page = await newPage(app, ann);
  const [attacker, ...writers] = [await join(page, ben), await join(page, ann), await join(page, cem)];
  const typed: string[] = [];
  /** Types on both sides as long as the browser lets them. */
  const typeOn = async (peers: Peer[], until: () => boolean) => {
    for (let i = 0; !until(); i++) {
      for (const [who, peer] of peers.entries()) {
        if (isReadOnly(peer) || peer.closes.length > 0) continue;
        const text = `${who === 0 ? 'ann' : 'cem'} ${typed.length}.`;
        peer.type(text);
        typed.push(text);
      }
      await new Promise((resolve) => setTimeout(resolve, 100)); // more than 12 updates a second would be over the rate limit
      assert.ok(i < 300, 'the page never got its new document');
    }
  };
  const before = getRoomForTest(page.id);
  const lines = await logged(async () => {
    const slowing = slowDown(page, attacker);
    await typeOn(writers, () => writers.every((w) => w.closes.length > 0));
    await slowing;
  });
  assert.equal(lines.filter((l) => l.msg === 'collab page has become slow, it gets a new document').length, 1);
  const again = await Promise.all(writers.map((w) => startOver(page, w)));
  assert.ok(getRoomForTest(page.id) !== before);
  const start = typed.length;
  await typeOn(again, () => typed.length > start + 20);
  await settled(page);

  const text = await stored(page);
  for (const words of typed) assert.equal(times(text, `>${words}<`), 1, words);
  assert.equal(times(text, '<paragraph>'), typed.length);
  // Not at the first sign, which would be after 2. How many it is depends on the machine: 10 to 14 were seen.
  assert.ok(start >= 4, `${start} lines before the new document`);
  assert.deepEqual(writers.map((w) => w.closes), [1, 2].map(() => [{ code: 4009, reason: 'external_update' }]));
  assert.deepEqual(again.flatMap((w) => w.closes), []);
  nobodySuspended(page);
  // 600 to 850 ms for the one who did it, and 10 to 20 for the others. On a busy machine it is found out earlier.
  const [slowed, ...others] = [ben, ann, cem].map((who) => EXTRA_WORK_MS - extraWorkLeft(who.userId));
  for (const used of others) assert.ok(used < 0.1 * EXTRA_WORK_MS && used < slowed / 3, `${used} ms of ${slowed}`);
});

const paste = async (page: Page, peer: Peer, count: number) => {
  peer.type((root) => root.push(Array.from({ length: count }, (_, i) => paragraph(`line ${i}.`))));
  await settled(page);
};
const typeLines = async (page: Page, peer: Peer, from: number, count: number) => {
  for (let i = from; i < from + count; i++) {
    peer.type(`line ${i}.`);
    await settled(page);
  }
};
const saved = async (page: Page) => (await savedText(superC, page.id)).match(/"text":"[^"]*"/g)?.map((t) => t.slice(8, -1)).join('');
const lines = (count: number) => Array.from({ length: count }, (_, i) => `<paragraph>line ${i}.</paragraph>`).join('');

test('a page that is too slow to be copied at all gets a new document at once, with every word that was stored', async () => {
  const page = await newPage(app, ann);
  const [writer, attacker] = [await join(page, ann), await join(page, ben)];
  await typeLines(page, writer, 0, 3);
  attacker.update(manyAtOnePlace(1_500));
  await settled(page);
  assert.deepEqual(attacker.closes, [], 'taken in: it was not too much');
  setSlownessForTest(0.02); // as if the same page took fifty times as long
  const log = await logged(async () => {
    writer.type('line 3.');
    await eventually('a new document', () => writer.closes.length > 0);
  });
  setSlownessForTest(null);
  assert.deepEqual(log.filter((l) => l.level === 'error'), []);
  assert.deepEqual(writer.closes, [{ code: 4009, reason: 'external_update' }]);
  // `line 3.` is still on Ann's screen, and her browser asks what to do with it (page-start-over.spec.ts). On a busy machine
  // the page can be tried a second time, with more time, and then it is stored.
  const there = (await saved(page))!.endsWith('line 3.') ? 4 : 3;
  assert.equal(await saved(page), 'line 0.line 1.line 2.line 3.'.slice(0, there * 'line 0.'.length));
  const again = await startOver(page, writer);
  await typeLines(page, again, there, 2);
  assert.ok((await stored(page)) === lines(there + 2), 'all of it is stored');
});

test('a page made slow in the last moment before everybody leaves is not slow to open', async () => {
  const page = await newPage(app, ann);
  await typeLines(page, await join(page, ann), 0, 3);
  copyingTakes(() => 200);
  await closeAllCollabRooms();
  assert.equal(await saved(page), 'line 0.line 1.line 2.');
  const { rows } = await superC.query('SELECT 1 FROM page_ydocs WHERE page_id = $1', [page.id]);
  assert.equal(rows.length, 0, 'the slow document is gone, and the page opens from its text');
  await typeLines(page, await join(page, ann), 3, 1);
  assert.equal(await stored(page), lines(4));
});

test('an ordinary page that closes keeps its live document, so that words written offline still fit into it', async () => {
  const page = await newPage(app, ann);
  const writer = await join(page, ann);
  await typeLines(page, writer, 0, 3);
  await closeAllCollabRooms();
  const again = await join(page, ann, writer.doc);
  await typeLines(page, again, 3, 1);
  assert.equal(await stored(page), lines(4));
});

test('a page that a killed server left behind too slow to open is read-only, and nothing of it is deleted', async () => {
  const page = await newPage(app, ann);
  const writer = await join(page, ann);
  await paste(page, writer, 300);
  await closeAllCollabRooms();
  const { rows: [before] } = await superC.query('SELECT state FROM page_ydocs WHERE page_id = $1', [page.id]);
  setSlownessForTest(0.000_01);
  const log = await logged(async () => {
    const reader = await join(page, ann);
    assert.ok(isReadOnly(reader));
    assert.ok(reader.control.some((m) => m.code === 'document_invalid'));
  });
  assert.deepEqual(log.filter((l) => l.level === 'error').map((l) => l.reason), ['stored collaboration state takes too long to open']);
  await closeAllCollabRooms();
  const { rows: [now] } = await superC.query('SELECT state FROM page_ydocs WHERE page_id = $1', [page.id]);
  assert.ok(Buffer.compare(now.state, before.state) === 0, 'what is stored has not changed');
  setSlownessForTest(null);
  assert.ok((await join(page, ann)).text() === lines(300), 'and it opens with all of it');
});

test('a page that would be as slow with a new document keeps the one it has', async () => {
  const page = await newPage(app, ann);
  const writer = await join(page, ann);
  setSlownessForTest(1);
  const measureAgain = everyPartTakes(0.001_5); // copying the page takes 27 ms and reading it 85, and 23 and 44 are free
  await paste(page, writer, 3_000);
  const room = getRoomForTest(page.id) as unknown as { cost: PageCost };
  const log = await logged(() => typeLines(page, writer, 3_000, 12));
  measureAgain();
  assert.ok(room.cost.patience > 1, 'it has been compared, and may take longer from now on');
  assert.deepEqual(log, []);
  assert.ok(getRoomForTest(page.id) === (room as unknown));
  assert.ok(!isReadOnly(writer));
  assert.ok((await stored(page)) === lines(3_012), 'all of it is stored');
});

/** Ben comes back with 3,000 lines that belong into the same place as 3,000 lines of Ann. */
async function comesBackWithMuch(page: Page): Promise<{ writer: Peer; back: () => Promise<Peer>; check: () => Promise<void> }> {
  const [online, away] = [new Y.Doc(), new Y.Doc()];
  [online.clientID, away.clientID] = [2_000_000_000, 4_000_000_000];
  const writer = await join(page, ann, online);
  writer.type('first line');
  await settled(page);
  (await join(page, ben, away)).leave();
  await settled(page);
  for (const [doc, name] of [[away, 'ben'], [online, 'ann']] as const) {
    doc.transact(() => {
      for (let i = 0; i < 3_000; i++) doc.getXmlFragment('default').insert(1, [paragraph(`${name} ${i}.`)]);
    });
  }
  await settled(page);
  return {
    writer,
    back: () => page.join(ben, { doc: away }),
    async check() {
      const text = await stored(page);
      for (const name of ['ann', 'ben']) for (const i of [0, 1_234, 2_999]) assert.equal(times(text, `>${name} ${i}.<`), 1, `${name} ${i}`);
      assert.equal(times(text, '<paragraph>'), 6_001);
      assert.deepEqual(resting(), [false, false, false]);
    },
  };
}

test('a busy machine: work that did not get its processor time is tried again with patience, and nobody has to pause', async () => {
  const page = await newPage(app, ann);
  const { writer, back, check } = await comesBackWithMuch(page);
  // Stopped after 300 ms, and after 600 ms at the second try; there are 450 to do, or more when this machine is busy itself.
  let slow = 0.3;
  setSlownessForTest(slow);
  const more = setInterval(() => setSlownessForTest((slow *= 1.4)), 2_000);
  const notBusy = busyMachine(0.075);
  const peer = await back();
  await eventually('stored', async () => times(await stored(page), '>ben ') > 0);
  clearInterval(more);
  notBusy();
  setSlownessForTest(null);
  await check();
  assert.deepEqual([...writer.closes, ...peer.closes], []);
});

test('a busy machine while it is found out who broke a rule: that is tried again, and the page does not start over for it', async (t) => {
  const page = await newPage(app, ann);
  const [writer, attacker] = [await join(page, ann), await join(page, ben)];
  const { findCulprit } = Attempt.prototype;
  let tries = 0;
  t.mock.method(Attempt.prototype, 'findCulprit', function (this: Attempt, people: number, work: () => unknown) {
    tries += 1;
    if (tries > 1) return findCulprit.call(this, people, work);
    const notBusy = busyMachine(0.01);
    try {
      return findCulprit.call(this, people, () => { for (;;); });
    } finally {
      notBusy();
    }
  } as never);
  attacker.type((root) => root.push([new Y.XmlElement('script')]));
  await eventually('refused', () => attacker.closes.length > 0);
  assert.equal(tries, 2);
  assert.deepEqual([attacker.closes, writer.closes].map((closes) => closes.map((c) => c.reason)), [['invalid document'], ['invalid document']]);
  assert.deepEqual([ann, ben].map((a) => isUserBannedFromCollab(page.id, a.userId)), [false, true]);
});

test('a machine that is much too busy: the edits are held until it is not', async () => {
  const page = await newPage(app, ann);
  setCollabWriterForTest({ flushBackoffBaseMs: 200 });
  const { writer, back, check } = await comesBackWithMuch(page);
  setSlownessForTest(0.005); // stopped after 5 ms, and after 100 ms at the second try
  const notBusy = busyMachine(0.01);
  const peer = await back();
  await settled(page, true);
  assert.equal(times(await stored(page), '>ben '), 0);
  notBusy();
  setSlownessForTest(null);
  await eventually('stored', async () => times(await stored(page), '>ben ') > 0);
  await check();
  assert.deepEqual([...writer.closes, ...peer.closes], []);
});

test('much work that the database does not take is counted once, however often it is tried', async () => {
  const page = await newPage(app, ann);
  const { writer, back, check } = await comesBackWithMuch(page);
  let tries = 0;
  setCollabWriterForTest({ flushBackoffBaseMs: 1, persistYdoc: async () => { tries += 1; throw new Error('database away'); } });
  const peer = await back();
  await eventually('tried four times', () => tries >= 4);
  setCollabWriterForTest(null);
  await eventually('stored', async () => times(await stored(page), '>ben ') > 0);
  await check();
  assert.ok(extraWorkLeft(ben.userId) > 0.2 * EXTRA_WORK_MS, `${extraWorkLeft(ben.userId)} left`);
  assert.deepEqual([...writer.closes, ...peer.closes], []);
});
