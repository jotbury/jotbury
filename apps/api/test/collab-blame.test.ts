// Who pays when an update cannot be used. Any editor could send two small messages that made the next keystroke of
// somebody else throw on the server; that person was closed and suspended, and what they typed was never stored (review
// 2026-12-22). Nobody is refused for something that throws only together with what others have sent.

import { test, before, beforeEach, after, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import { buildApp } from '../src/app.ts';
import { closeAllCollabRooms, encodeIntegratedState, flushRoomState, getRoomForTest, invalidateActiveRoom, revokeUserOnPage, setCollabWriterForTest } from '../src/collab/rooms.ts';
import { forgetWork } from '../src/collab/work-budget.ts';
import { setSlownessForTest } from '../src/collab/work-limit.ts';
import { clearCollabTicketState, collabRefusalCountForTest, isUserBannedFromCollab } from '../src/collab/tickets.ts';
import { closeDatabasePools } from '../src/db.ts';
import { type Actor, type App } from './guests-helpers.ts';
import { openSuper, savedText, storedYText } from './helpers/collab-server.ts';
import { collected, eventually, handmade, inRoot, logged, newPage, paragraph, type Peer, team, tooDeep } from './helpers/collab-room.ts';

const MALFORMED = [{ code: 4002, reason: 'malformed protocol frame' }];
const SEND_AGAIN = [{ code: 1013, reason: 'edits needed again' }];

let app: App;
let superC: pg.Client;
let owner: Actor;
let second: Actor;
let third: Actor;

before(async () => {
  app = buildApp();
  superC = await openSuper();
  [owner, second, third] = await team(app, 2);
});

beforeEach(() => {
  clearCollabTicketState();
  // How long the work takes is not what this is about (collab-hard-work.test.ts): the limits are those of a slow machine, so
  // that nothing depends on what else this one has to do.
  setSlownessForTest(4);
});

afterEach(async () => {
  setCollabWriterForTest(null);
  setSlownessForTest(null);
  mock.restoreAll();
  await closeAllCollabRooms();
});

after(async () => {
  await app.close();
  await superC.end();
  await closeDatabasePools();
});

/** Everything received so far has been dealt with, the empty first exchange of a new connection included. */
async function settled(pageId: string): Promise<void> {
  const room = getRoomForTest(pageId) as never as { opQueue: Promise<void> };
  for (let seen: unknown = null; seen !== room.opQueue; ) {
    seen = room.opQueue;
    await room.opQueue;
  }
}

const refusals = (pageId: string) => [owner, second, third].map((a) => collabRefusalCountForTest(pageId, a.userId));
const nextOf = (peer: Peer) => ({ client: peer.doc.clientID, clock: Y.getState(peer.doc.store, peer.doc.clientID) });

const TRAPS: Array<[name: string, updates: (next: { client: number; clock: number }) => Uint8Array[], closed: Peer['closes']]> = [
  // Text over structs that were garbage collected. Everything in it can be used once the overlap is cut off.
  ['structs that overlap', (next) => [
    collected(900),
    handmade(1, (e) => {
      encoding.writeUint8(e, 4 | 128);
      encoding.writeVarUint(e, next.client);
      encoding.writeVarUint(e, next.clock);
      encoding.writeVarString(e, 'abc');
    }, 900),
  ], []],
  // Throws whatever one does: the room gives it up, and whoever sent it has to send it again.
  ['elements nested too deep', (next) => [tooDeep(900, next)], SEND_AGAIN],
];

for (const [name, trap, closed] of TRAPS) {
  test(`${name}, waiting for somebody's next keystroke: it is stored, and they stay connected`, async () => {
    const page = await newPage(app, owner);
    const [victim, reader, attacker] = [await page.join(owner), await page.join(owner), await page.join(second)];
    victim.type('first words');
    await settled(page.id);
    for (const update of trap(nextOf(victim))) attacker.update(update);
    await settled(page.id);
    victim.type('HONEST TEXT');
    await settled(page.id);
    assert.match(await storedYText(superC, page.id), /HONEST TEXT/);
    assert.match(reader.text(), /HONEST TEXT/);
    assert.deepEqual([victim.closes, reader.closes, attacker.closes], [[], [], closed]);
    assert.deepEqual(refusals(page.id), [0, 0, 0]);
    assert.equal(getRoomForTest(page.id)!.parkedUpdates.size, 0);
    victim.type('and more');
    await settled(page.id);
    assert.match(reader.text(), /and more/);
  });

  test(`${name}, waiting for what somebody typed offline: their reconnect stores it`, async () => {
    const page = await newPage(app, owner);
    const [away, reader, attacker] = [await page.join(owner), await page.join(owner), await page.join(second)];
    away.type('first words');
    await settled(page.id);
    away.leave();
    for (const update of trap(nextOf(away))) attacker.update(update);
    await settled(page.id);
    away.doc.getXmlFragment('default').push([paragraph('TYPED OFFLINE')]);
    const back = await page.join(owner, { doc: away.doc });
    await eventually('stored', async () => /TYPED OFFLINE/.test(await storedYText(superC, page.id)));
    await settled(page.id);
    assert.match(reader.text(), /TYPED OFFLINE/);
    assert.deepEqual([back.closes, reader.closes, attacker.closes], [[], [], closed]);
    assert.deepEqual(refusals(page.id), [0, 0, 0]);
  });

  for (const first of ['the trap', 'the keystroke']) {
    test(`${name}, in one batch with the keystroke it waits for (${first} first): the text is stored, nobody is blamed`, async () => {
      const page = await newPage(app, owner);
      const [victim, reader, attacker] = [await page.join(owner), await page.join(owner), await page.join(second)];
      await settled(page.id);
      const updates = trap(nextOf(victim));
      if (first === 'the keystroke') victim.type('HONEST TEXT');
      for (const update of updates) attacker.update(update);
      if (first === 'the trap') victim.type('HONEST TEXT');
      await settled(page.id);
      assert.match(await storedYText(superC, page.id), /HONEST TEXT/);
      assert.match(reader.text(), /HONEST TEXT/);
      assert.deepEqual([victim.closes, reader.closes, attacker.closes], [[], [], closed]);
      assert.deepEqual(refusals(page.id), [0, 0, 0]);
    });
  }
}

test('a trap that throws for nobody who judges it, beside forbidden content of somebody else: only who sent that is named, and what is typed is stored', async () => {
  const page = await newPage(app, owner);
  const [victim, trapper, attacker] = [await page.join(owner), await page.join(second), await page.join(third)];
  victim.type('first words');
  await settled(page.id);
  // It waits for the next keystroke in the first line. In a line that is gone it does no harm: nothing of it goes in.
  trapper.update(tooDeep(900, nextOf(victim)));
  // Forbidden content that waits for the edit before it, which takes the first line out.
  const theirs = new Y.Doc();
  Y.applyUpdate(theirs, Y.encodeStateAsUpdate(attacker.doc));
  const sent: Uint8Array[] = [];
  theirs.on('update', (u: Uint8Array) => void sent.push(u));
  theirs.transact(() => {
    theirs.getXmlFragment('default').delete(0, 1);
    theirs.getXmlFragment('default').push([paragraph('fine')]);
  });
  theirs.getXmlFragment('default').push([new Y.XmlElement('script')]);
  attacker.update(sent[1]);
  await settled(page.id);
  assert.equal(getRoomForTest(page.id)!.parkedUpdates.size, 2);
  attacker.update(sent[0]);
  victim.type((root) => {
    ((root.get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(11, '!');
    root.push([paragraph('HONEST TEXT')]);
  });
  await settled(page.id);
  const stored = await storedYText(superC, page.id);
  assert.match(stored, /HONEST TEXT/);
  assert.doesNotMatch(stored, /script/);
  assert.deepEqual([owner, second, third].map((a) => isUserBannedFromCollab(page.id, a.userId)), [false, false, true]);
  assert.deepEqual([victim, trapper, attacker].map((p) => p.closes), [[], SEND_AGAIN, [{ code: 4008, reason: 'invalid document' }]]);
});

test('the same trap again and again: nothing typed is lost and nobody is suspended', async () => {
  const page = await newPage(app, owner);
  const [victim, reader] = [await page.join(owner), await page.join(owner)];
  await settled(page.id);
  for (let round = 0; round < 8; round++) {
    forgetWork(); // the attacker would have to pause for a minute (collab-hard-work.test.ts)
    const attacker = await page.join(second);
    attacker.update(tooDeep(900 + round, nextOf(victim)));
    await settled(page.id);
    victim.type(`round ${round}`);
    await settled(page.id);
    assert.deepEqual(attacker.closes, SEND_AGAIN);
  }
  for (let round = 0; round < 8; round++) assert.match(reader.text(), new RegExp(`round ${round}`));
  assert.deepEqual([victim.closes, reader.closes, refusals(page.id)], [[], [], [0, 0, 0]]);
});

test('honest text that waits when the room gives up what is parked: its owner is asked for it again, and it is stored', async () => {
  const page = await newPage(app, owner);
  const [early, attacker, trigger] = [await page.join(owner), await page.join(second), await page.join(third)];
  await settled(page.id);
  const next = nextOf(trigger);
  // Keystrokes that overtook the ones before them, as on a reconnect.
  const laptop = new Y.Doc();
  laptop.getXmlFragment('default').push([paragraph('typed offline')]);
  const before = Y.encodeStateVector(laptop);
  laptop.getXmlFragment('default').push([paragraph('typed just now')]);
  early.update(Y.encodeStateAsUpdate(laptop, before));
  attacker.update(tooDeep(900, next));
  await settled(page.id);
  assert.deepEqual([...getRoomForTest(page.id)!.parkedUpdates.keys()].sort(), [owner.userId, second.userId].sort());

  const lines = await logged(async () => {
    trigger.type('the missing one');
    await settled(page.id);
  });
  assert.deepEqual([early.closes, attacker.closes, trigger.closes], [SEND_AGAIN, SEND_AGAIN, []]);
  assert.deepEqual(lines.map(({ ts, ...line }) => line), [
    { level: 'warn', msg: 'collab parked edits dropped, asking for them again', pageId: page.id, connections: 2 },
  ]);
  await page.join(owner, { doc: laptop });
  await eventually('both are stored', async () => /typed offline.*typed just now/s.test(await storedYText(superC, page.id)));
  assert.match(trigger.text(), /the missing one/);
  assert.deepEqual(refusals(page.id), [0, 0, 0]);
});

test('parked content whose owner has gone is given up and logged, with the page and nothing else', async () => {
  const page = await newPage(app, owner);
  const [victim, attacker] = [await page.join(owner), await page.join(second)];
  await settled(page.id);
  attacker.update(tooDeep(900, nextOf(victim)));
  await settled(page.id);
  attacker.leave();
  const lines = await logged(async () => {
    victim.type('HONEST TEXT');
    await settled(page.id);
  });
  assert.deepEqual(lines.map(({ ts, ...line }) => line), [
    { level: 'warn', msg: 'collab parked edits dropped, asking for them again', pageId: page.id, connections: 0 },
  ]);
  assert.match(await storedYText(superC, page.id), /HONEST TEXT/);
  assert.deepEqual(victim.closes, []);
});

test('an update that waits for one of the same batch that is refused: its sender is asked again, not blamed, and nothing is lost', async () => {
  const page = await newPage(app, owner);
  const [a, b, reader] = [await page.join(second), await page.join(third), await page.join(owner)];
  await settled(page.id);
  const untouched = encodeIntegratedState(getRoomForTest(page.id)!.doc);
  // `b` has the edit of `a` already, and types after it.
  a.doc.once('update', (u: Uint8Array) => Y.applyUpdate(b.doc, u, 'remote'));
  a.type('from a');
  a.update(tooDeep(900));
  b.type('from b');
  await settled(page.id);
  assert.deepEqual([a.closes, b.closes, reader.closes], [MALFORMED, SEND_AGAIN, []]);
  assert.deepEqual(refusals(page.id), [0, 1, 0]);
  assert.ok(Buffer.compare(encodeIntegratedState(getRoomForTest(page.id)!.doc), untouched) === 0, 'the refused update has not touched the document');
  await page.join(third, { doc: b.doc });
  await eventually('both are stored', async () => /from a.*from b/s.test(await storedYText(superC, page.id)));
});

test('...and so it is when the one it waits for fell out because its sender lost access', async () => {
  const page = await newPage(app, owner);
  const [a, b] = [await page.join(second), await page.join(third)];
  await settled(page.id);
  a.doc.once('update', (u: Uint8Array) => Y.applyUpdate(b.doc, u, 'remote'));
  a.type('from a');
  b.type('from b');
  revokeUserOnPage(page.id, second.userId);
  await settled(page.id);
  assert.equal(a.closes[0].code, 4003);
  assert.deepEqual(b.closes, SEND_AGAIN);
  assert.deepEqual(refusals(page.id), [0, 0, 0]);
});

for (const failing of [1, 2]) {
  test(`the database fails at the ${failing === 1 ? 'first' : 'second'} sender of a batch that is applied one by one: all of it is tried again, once`, async () => {
    const page = await newPage(app, owner);
    const [a, bad, b, reader] = [await page.join(owner), await page.join(second), await page.join(third), await page.join(owner)];
    await settled(page.id);
    let writes = 0;
    setCollabWriterForTest({
      flushBackoffBaseMs: 1,
      persistYdoc: async () => {
        if (++writes === failing) throw new Error('connection refused');
      },
    });
    a.type('from a');
    bad.update(tooDeep(900));
    b.type('from b');
    await eventually('both are in', () => /from a/.test(reader.text()) && /from b/.test(reader.text()));
    assert.equal(reader.text().split('from a').length, 2, 'once');
    assert.deepEqual([a.closes, bad.closes, b.closes], [[], MALFORMED, []]);
    assert.deepEqual(refusals(page.id), [0, 1, 0], 'counted once');
  });
}

test('a save from outside that has to hold everything received waits for a batch that is applied one by one', async () => {
  const page = await newPage(app, owner);
  const [a, bad, b] = [await page.join(owner), await page.join(second), await page.join(third)];
  await settled(page.id);
  a.type('from a');
  bad.update(tooDeep(900));
  b.type('from b');
  await flushRoomState(page.id);
  const saved = await savedText(superC, page.id);
  assert.ok(/from a/.test(saved) && /from b/.test(saved), saved);
});

test('between two attempts at a batch the process does other work: each reads the whole page', async () => {
  const page = await newPage(app, owner);
  const [a, b, reader] = [await page.join(owner), await page.join(second), await page.join(third)];
  await settled(page.id);
  const seen: string[] = [];
  const toArray = Y.XmlFragment.prototype.toArray;
  mock.method(Y.XmlFragment.prototype, 'toArray', function (this: Y.XmlFragment) {
    if (this._item === null && this.toString().includes('left half')) {
      seen.push('attempt');
      setImmediate(() => seen.push('other work'));
      if (this.toString().includes('right half')) throw new Error('a bug in the check');
    }
    return toArray.call(this);
  });
  a.type('left half');
  b.type('right half');
  await eventually('the first is in', () => /left half/.test(reader.text()));
  assert.deepEqual(seen.slice(0, 3), ['attempt', 'other work', 'attempt']);
});

test('a room that is closed between two attempts: nobody is refused in it any more', async () => {
  const page = await newPage(app, owner);
  const bad = await page.join(second);
  await settled(page.id);
  mock.method(Y.XmlFragment.prototype, 'toArray', () => {
    setImmediate(() => invalidateActiveRoom(page.id));
    throw new Error('a bug in the check');
  });
  bad.type('anything');
  await eventually('closed', () => bad.closes.length > 0);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(bad.closes, [{ code: 4009, reason: 'external_update' }]);
  assert.deepEqual(refusals(page.id), [0, 0, 0]);
});

/** An element no page may hold. */
const forbidden = (client: number) => handmade(1, (e) => {
  inRoot(e, 7);
  encoding.writeVarUint(e, 3);
  encoding.writeVarString(e, 'script');
}, client);

test('a batch that is applied one by one stops when forbidden content closes the room: nothing is written after it', async () => {
  const page = await newPage(app, owner);
  const [bad, worse, late] = [await page.join(second), await page.join(third), await page.join(owner)];
  await settled(page.id);
  bad.update(tooDeep(900));
  worse.update(forbidden(901));
  late.type('after the room was closed');
  await eventually('closed', () => late.closes.length > 0);
  await eventually('the room is gone', () => getRoomForTest(page.id) === null);
  assert.equal(late.closes[0].code, 4008);
  assert.doesNotMatch(await storedYText(superC, page.id), /after the room was closed/);
  assert.deepEqual([owner, second, third].map((a) => isUserBannedFromCollab(page.id, a.userId)), [false, false, true]);
});

for (const waits of [false, true]) {
  test(`structs put under somebody's Yjs id do not make them answer for forbidden content in the same batch${waits ? ' that waited' : ''}`, async () => {
    const page = await newPage(app, owner);
    let honest = await page.join(owner);
    const [spoofer, bad] = [await page.join(second), await page.join(third)];
    honest.type('words');
    await settled(page.id);
    // The next keystrokes are already under way when the spoofed structs reach their browser.
    const typing = new Y.Doc();
    Y.applyUpdate(typing, Y.encodeStateAsUpdate(honest.doc));
    typing.clientID = honest.doc.clientID;
    const next = nextOf(honest);
    const [before, gap] = [Y.encodeStateVector(typing), nextOf(spoofer)];
    ((typing.getXmlFragment('default').get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(5, ' and more');
    // Only while they are away, and by a browser that does not name its id when it comes back (id-owners.ts).
    honest.leave();
    spoofer.answer(collected(next.client, 2, next.clock));
    await settled(page.id);
    assert.equal(Y.getState(getRoomForTest(page.id)!.doc.store, next.client), next.clock + 2, 'they are there');
    honest = await page.join(owner, { doc: honest.doc });
    if (waits) {
      bad.update(handmade(1, (e) => {
        encoding.writeUint8(e, 7 | 128);
        encoding.writeVarUint(e, gap.client);
        encoding.writeVarUint(e, gap.clock);
        encoding.writeVarUint(e, 3);
        encoding.writeVarString(e, 'script');
      }, 901));
    }
    await settled(page.id);
    honest.update(Y.encodeStateAsUpdate(typing, before));
    if (waits) spoofer.type('what the forbidden content waited for');
    else bad.update(forbidden(901));
    await eventually('refused', () => bad.closes.length > 0);
    assert.deepEqual([owner, second, third].map((a) => isUserBannedFromCollab(page.id, a.userId)), [false, false, true]);
  });
}

test('forbidden content is still pinned on its sender when it comes with a trap of its own', async () => {
  const page = await newPage(app, owner);
  const [bad, reader] = [await page.join(second), await page.join(owner)];
  await settled(page.id);
  bad.update(tooDeep(900, { client: 950, clock: 0 }));
  await settled(page.id);
  bad.update(forbidden(950));
  await eventually('refused', () => bad.closes.length > 0);
  assert.equal(isUserBannedFromCollab(page.id, second.userId), true);
  assert.equal(isUserBannedFromCollab(page.id, owner.userId), false);
  assert.equal(reader.closes[0].code, 4008);
});
