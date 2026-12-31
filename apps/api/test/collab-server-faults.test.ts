// What a live-editing room does when an update cannot be used, and when something fails that no client caused (the
// database is away, a transaction times out, a bug): the process stays, the failure is logged with the page, only the
// sender of an unusable update is closed, and text the server has received is kept and tried again (review 2026-12-22).

import { test, before, beforeEach, after, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
// @ts-expect-error ws ships no types and @types/ws is not installed
import WebSocket from 'ws';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import { buildApp } from '../src/app.ts';
import {
  closeAllCollabRooms,
  flushRoomState,
  getRoomClientCount,
  getRoomForTest,
  invalidateActiveRoom,
  invalidateWorkspaceUserCollab,
  revokeUserOnPage,
  setCollabWriterForTest,
  type CollabWriterHooks,
} from '../src/collab/rooms.ts';
import { checkCollabAccess } from '../src/collab/access.ts';
import { clearCollabTicketState, collabRefusalCountForTest, isUserBannedFromCollab } from '../src/collab/tickets.ts';
import { setSlownessForTest } from '../src/collab/work-limit.ts';
import { closeDatabasePools } from '../src/db.ts';
import { type Actor, type App, auth, registerActor } from './guests-helpers.ts';
import { openSuper, savedText, storedYText } from './helpers/collab-server.ts';
import { collected, eventually, guestsAsStarted, handmade, inRoot, LEVELS, logged, newPage, rightsAsked, team, tooDeep } from './helpers/collab-room.ts';

const MALFORMED = [{ code: 4002, reason: 'malformed protocol frame' }];
const SEND_AGAIN = [{ code: 1013, reason: 'edits needed again' }];

/** Often, but not oftener than a busy database answers: the next question makes the answer to the one before out of date. */
const RECHECK_MS = 100;

let app: App;
let superC: pg.Client;
let owner: Actor;
let second: Actor;
let third: Actor;
let fourth: Actor;

before(async () => {
  app = buildApp();
  superC = await openSuper();
  [owner, second, third, fourth] = await team(app, 3);
});

beforeEach(() => clearCollabTicketState());

afterEach(async () => {
  setCollabWriterForTest(null);
  setSlownessForTest(null);
  mock.restoreAll();
  guestsAsStarted();
  await closeAllCollabRooms();
});

after(async () => {
  await app.close();
  await superC.end();
  await closeDatabasePools();
});

/** Retries come quickly. */
const hooks = (more: CollabWriterHooks = {}) => setCollabWriterForTest({ flushBackoffBaseMs: 1, ...more });

/** Makes the check of every document that holds all of `words` throw, after `passes` checks that still work. */
function throwOnCheck(words: string[], passes = 0): { count: () => number } {
  const toArray = Y.XmlFragment.prototype.toArray;
  let count = 0;
  mock.method(Y.XmlFragment.prototype, 'toArray', function (this: Y.XmlFragment) {
    // Only the document's root: elements inherit this method.
    if (this._item === null && words.every((w) => this.toString().includes(w)) && ++count > passes) throw new Error('a bug in the check');
    return toArray.call(this);
  });
  return { count: () => count };
}

/** Everything received so far has been dealt with, the empty first exchange of a new connection included. */
const settled = (pageId: string) => (getRoomForTest(pageId) as never as { opQueue: Promise<void> }).opQueue;

test('an update that throws while it is applied: its sender is closed, the rest of the batch counts, nobody else is touched', async () => {
  const page = await newPage(app, owner);
  const [a, b, bad, reader] = [await page.join(owner), await page.join(second), await page.join(third), await page.join(owner)];
  a.type('before the bad one');
  bad.update(tooDeep(900));
  b.type('after the bad one');
  await eventually('both honest edits reach the others', () => /before the bad one/.test(reader.text()) && /after the bad one/.test(reader.text()));
  // The batch is taken apart by sender, and with the first exchange of a connection still in it the honest ones can go in first.
  await eventually('the sender is closed', () => bad.closes.length > 0);
  assert.deepEqual(bad.closes, MALFORMED);
  assert.deepEqual([a, b, reader].map((p) => p.closes), [[], [], []]);
  assert.equal(collabRefusalCountForTest(page.id, third.userId), 1);
  assert.equal(collabRefusalCountForTest(page.id, owner.userId) + collabRefusalCountForTest(page.id, second.userId), 0);
  const stored = await storedYText(superC, page.id);
  assert.ok(/before the bad one/.test(stored) && /after the bad one/.test(stored), stored);
});

test('an update that throws while it is checked: the one sender among many is found and closed', async () => {
  const page = await newPage(app, owner);
  const [a, b, bad, c] = [await page.join(owner), await page.join(second), await page.join(third), await page.join(owner)];
  throwOnCheck(['poison pill']);
  a.type('one');
  b.type('two');
  bad.type('poison pill');
  c.type('three');
  await eventually('the honest edits are in', () => ['one', 'two', 'three'].every((w) => a.text().includes(w)));
  await eventually('the sender is closed', () => bad.closes.length > 0);
  assert.deepEqual(bad.closes, MALFORMED);
  assert.deepEqual([a, b, c].map((p) => p.closes), [[], [], []]);
  assert.doesNotMatch(await storedYText(superC, page.id), /poison pill/);
});

test('...and so is a lone sender', async () => {
  const page = await newPage(app, owner);
  const [reader, bad] = [await page.join(owner), await page.join(third)];
  throwOnCheck(['poison pill']);
  bad.type('poison pill');
  await eventually('closed', () => bad.closes.length > 0);
  assert.deepEqual([bad.closes, reader.closes], [MALFORMED, []]);
});

test('updates that contradict what the room holds parked are taken in as far as they go, and nobody is disconnected', async () => {
  // Found by the fuzz test: a copy of the room with the parked updates merged into the document took the third one, the
  // room itself threw on it, and the whole page was disconnected.
  const page = await newPage(app, owner);
  const [reader, bad] = [await page.join(owner), await page.join(third)];
  const lines = await logged(async () => {
    for (const hex of ['0101020083010b02010200', '0101020000040102010e04', '020102030101056f74686572020001000102011901']) {
      bad.update(Buffer.from(hex, 'hex'));
      await settled(page.id);
    }
  });
  assert.deepEqual([bad.closes, reader.closes, lines], [[], [], []]);
  reader.type('the page goes on');
  await eventually('stored', async () => /the page goes on/.test(await storedYText(superC, page.id)));
});

test('updates that only throw together: the first goes in, the other sender is asked for its document again and not blamed', async () => {
  const page = await newPage(app, owner);
  const [a, b, reader] = [await page.join(owner), await page.join(second), await page.join(third)];
  await settled(page.id); // no answer to a question of the server is on its way any more: whoever types first is the first
  throwOnCheck(['left half', 'right half']);
  a.type('left half');
  b.type('right half');
  await eventually('one is closed', () => b.closes.length > 0);
  assert.deepEqual([a.closes, b.closes, reader.closes], [[], SEND_AGAIN, []]);
  assert.equal(collabRefusalCountForTest(page.id, second.userId), 0);
  assert.match(reader.text(), /left half/);
  mock.restoreAll();
  await page.join(second, { doc: b.doc });
  await eventually('sent again on reconnecting', () => /right half/.test(reader.text()));
});

test('...also when others of the batch were applied before the one it does not go together with was found', async () => {
  const page = await newPage(app, owner);
  const [a, b, c, d] = [await page.join(owner), await page.join(owner), await page.join(second), await page.join(third)];
  await settled(page.id);
  throwOnCheck(['left half', 'right half']);
  a.type('left half');
  b.type('two');
  c.type('right half');
  d.type('four');
  await eventually('one is closed', () => c.closes.length > 0);
  await settled(page.id);
  assert.deepEqual([a, b, c, d].map((p) => p.closes), [[], [], SEND_AGAIN, []]);
  assert.equal(collabRefusalCountForTest(page.id, second.userId), 0);
  assert.ok(['left half', 'two', 'four'].every((w) => d.text().includes(w)));
});

test('it would take too long to find out whether an update throws by itself: its sender is asked again and not blamed', async () => {
  const page = await newPage(app, owner);
  const [a, b] = [await page.join(owner), await page.join(second)];
  const checks = throwOnCheck(['right half']);
  a.type('left half');
  b.type('right half');
  const { toArray } = Y.XmlFragment.prototype;
  mock.method(Y.XmlFragment.prototype, 'toArray', function (this: Y.XmlFragment) {
    // Both together and it alone have been tried: what is asked now takes longer than is allowed.
    for (const until = performance.now() + 100; checks.count() === 2 && performance.now() < until; );
    try {
      return toArray.call(this);
    } finally {
      if (checks.count() === 2) setSlownessForTest(0.01);
    }
  });
  await eventually('one is closed', () => b.closes.length > 0);
  setSlownessForTest(null);
  assert.deepEqual([checks.count(), a.closes, b.closes], [2, [], SEND_AGAIN]);
  assert.equal(collabRefusalCountForTest(page.id, second.userId), 0);
});

test('repeated bad frames suspend the account from the page for a while', async () => {
  const page = await newPage(app, owner);
  const patient = await page.join(second);
  patient.send(Uint8Array.of(9)); // a kind of message this server does not know: ignored
  assert.deepEqual(patient.closes, []);
  const frames = [[], [0], [0, 9], [0, 2, 200], [0, 2, 1, 200]];
  for (const [i, frame] of frames.entries()) {
    assert.equal(isUserBannedFromCollab(page.id, second.userId), false, `after ${i}`);
    const bad = await page.join(second);
    bad.send(Uint8Array.from(frame));
    assert.deepEqual(bad.closes, MALFORMED);
  }
  assert.equal(isUserBannedFromCollab(page.id, second.userId), true);
  assert.equal(isUserBannedFromCollab(page.id, owner.userId), false);
});

test('while the database cannot store edits they are kept, in order, and stored when it is back; the sender is told once', async () => {
  const page = await newPage(app, owner);
  const [a, reader] = [await page.join(owner), await page.join(second)];
  await settled(page.id); // both have sent what they had, which is nothing
  let failures = 0;
  hooks({
    beforeBatchPersist: async () => {
      failures += 1;
      if (failures === 1) a.type('and a second line'); // arrives while the first is being stored
      throw new Error('Transaction already closed: could not start a transaction');
    },
  });
  const lines = await logged(async () => {
    a.type('typed during the outage');
    await eventually('tried a few times', () => failures > 3);
  });
  assert.doesNotMatch(reader.text(), /outage/, 'nobody is shown what is not stored');
  assert.equal(a.control.filter((m) => m.code === 'persist_failed').length, 1);
  assert.ok(lines.some((l) => l.pageId === page.id && /Transaction already closed/.test(l.error)), JSON.stringify(lines));
  a.type('still typing');
  hooks();
  await eventually('stored and shown', () => /still typing/.test(reader.text()));
  assert.match(await storedYText(superC, page.id), /typed during the outage.*and a second line.*still typing/s);
  assert.deepEqual([a.closes, reader.closes], [[], []]);
});

test('an outage longer than the retry window: the senders are disconnected and send their edits again', async () => {
  const page = await newPage(app, owner);
  const [a, reader] = [await page.join(owner), await page.join(second)];
  await settled(page.id); // both have sent what they had, which is nothing
  hooks({
    flushMaxRetryWindowMs: 20,
    beforeBatchPersist: async () => {
      throw new Error('connect ECONNREFUSED');
    },
  });
  const lines = await logged(async () => {
    a.type('typed during a long outage');
    await eventually('disconnected', () => a.closes.length > 0);
  });
  assert.deepEqual(a.closes, [{ code: 1013, reason: 'edits could not be stored' }]);
  assert.deepEqual(reader.closes, []);
  assert.ok(lines.some((l) => l.level === 'error' && l.pageId === page.id && l.updates === 1 && /not stored/.test(l.msg)), JSON.stringify(lines));
  assert.equal(collabRefusalCountForTest(page.id, owner.userId), 0, "not the sender's fault");
  hooks();
  await page.join(owner, { doc: a.doc });
  await eventually('sent again on reconnecting', () => /typed during a long outage/.test(reader.text()));
});

test('a batch that fails in a way nobody foresaw is logged, kept and tried again', async () => {
  const page = await newPage(app, owner);
  const [a, reader] = [await page.join(owner), await page.join(second)];
  hooks();
  await rightsAsked(page);
  const { clients } = getRoomForTest(page.id) as never as { clients: Map<string, unknown> };
  mock.method(clients, 'has').mock.mockImplementationOnce(() => {
    throw new Error('nobody foresaw this');
  }, 1); // the first call is made when the update arrives, the second when it is taken in
  const lines = await logged(async () => {
    a.type('kept through a bug');
    await eventually('it arrives', () => /kept through a bug/.test(reader.text()));
  });
  assert.ok(lines.some((l) => l.msg === 'collab edit batch failed' && l.pageId === page.id && l.error === 'Error: nobody foresaw this'), JSON.stringify(lines));
  assert.deepEqual(a.closes, []);
});

test('an access recheck that cannot be made stops writing but drops nothing: what was sent meanwhile is written once access is confirmed', async () => {
  const page = await newPage(app, owner);
  const reader = await page.join(second);
  let checks = 0;
  hooks({ accessRecheckMs: RECHECK_MS });
  const peer = await page.join(third);
  await rightsAsked(page);
  hooks({
    checkAccess: async () => {
      checks += 1;
      throw new Error('connect ECONNREFUSED');
    },
  });
  const lines = await logged(async () => {
    await eventually('told to stop writing', () => peer.control.some((m) => m.type === 'readOnly' && m.readOnly));
    peer.type('sent before the browser knew');
    const seen = checks;
    await eventually('asked again since', () => checks > seen + 2);
  });
  assert.doesNotMatch(await storedYText(superC, page.id), /sent before/, 'not written on trust');
  assert.equal(lines.filter((l) => l.msg === 'collab access recheck failed').length, 1, 'logged once a minute, not every time');
  assert.ok(lines.every((l) => l.pageId === page.id));
  hooks({ accessRecheckMs: RECHECK_MS });
  await eventually('written', () => /sent before the browser knew/.test(reader.text()));
  assert.equal(peer.control.at(-1)?.readOnly, false, 'may write again');
  assert.deepEqual([reader, peer].map((p) => p.closes), [[], []]);
});

test('...and is not written when the recheck finds the access gone, or reduced to reading', async () => {
  const page = await newPage(app, owner);
  const reader = await page.join(owner);
  // Not readLiveState: it says 'unsaved' as long as the line typed before is not saved, whatever is held.
  const held = () => {
    const room = getRoomForTest(page.id) as never as { pendingBatch: unknown[]; batchRunning: boolean };
    return room.batchRunning || room.pendingBatch.length > 0;
  };
  for (const [loss, access] of [
    ['gone', { allowed: false, canWrite: false }],
    ['reading only', { allowed: true, canWrite: false }],
  ] as const) {
    let answer = false;
    hooks({ accessRecheckMs: RECHECK_MS });
    const peer = await page.join(second);
    await rightsAsked(page);
    hooks({
      checkAccess: async (userId, pageId) => {
        if (!answer) throw new Error('connect ECONNREFUSED');
        return { ...(await checkCollabAccess(userId, pageId)), ...access };
      },
    });
    await eventually('told to stop writing', () => peer.control.some((m) => m.type === 'readOnly' && m.readOnly));
    peer.type(`must not be written: ${loss}`);
    await eventually('it has arrived and is held', held);
    answer = true;
    // The real rights come back below, so only after that edit has met the answer: the newest answer decides.
    await eventually('asked and dealt with', () => !held());
    if (!access.allowed) await eventually('closed', () => peer.closes.length > 0);
    assert.deepEqual(peer.closes.map((c) => c.code), access.allowed ? [] : [4003], loss);
    hooks();
    reader.type(`the room goes on after ${loss}`);
    await eventually('stored', async () => (await storedYText(superC, page.id)).includes(`the room goes on after ${loss}`));
    assert.doesNotMatch(await storedYText(superC, page.id), /must not be written/);
  }
});

test('the page is saved from outside while the server asks whether somebody may still write: what they sent, forbidden or not, belongs to the session that is over', async () => {
  const page = await newPage(app, owner);
  const joined: { room?: { opQueue: Promise<void>; batchRunning: boolean } } = {};
  hooks({
    accessRecheckMs: RECHECK_MS,
    checkAccess: async (userId, pageId) => {
      if (!joined.room?.batchRunning) throw new Error('connect ECONNREFUSED');
      invalidateActiveRoom(page.id);
      return checkCollabAccess(userId, pageId);
    },
  });
  const peer = await page.join(second);
  await eventually('told to stop writing', () => peer.control.some((m) => m.type === 'readOnly' && m.readOnly));
  const room = getRoomForTest(page.id) as never as NonNullable<typeof joined.room>;
  joined.room = room;
  await room.opQueue;
  peer.type('sent before');
  peer.type((root) => root.push([new Y.XmlElement('script')]));
  await eventually('over', () => getRoomForTest(page.id) === null);
  await room.opQueue;
  assert.deepEqual(peer.closes, [{ code: 4009, reason: 'external_update' }]);
  assert.deepEqual([isUserBannedFromCollab(page.id, second.userId), collabRefusalCountForTest(page.id, second.userId)], [false, 0]);
  assert.equal((await superC.query(`SELECT count(*)::int AS n FROM audit_log WHERE target_id = $1 AND action = 'collab.rejected'`, [page.id])).rows[0].n, 0);
  assert.doesNotMatch(await storedYText(superC, page.id), /sent before|script/);
});

test('a room whose document cannot be copied is opened again from what is stored, and saves it', async () => {
  const page = await newPage(app, owner);
  const [a, b] = [await page.join(owner), await page.join(second)];
  a.type('stored before the fault');
  await eventually('stored', () => /stored before/.test(b.text()));
  assert.equal(await savedText(superC, page.id), '', 'not in the document block yet');

  const structs = getRoomForTest(page.id)!.doc.store.clients.get(a.doc.clientID)!;
  mock.method(structs[0], 'write', () => {
    throw new Error('broken document');
  });
  const lines = await logged(async () => {
    b.type('typed at the fault');
    await eventually('both are disconnected', () => a.closes.length + b.closes.length === 2);
  });
  const RESTARTED = [{ code: 1013, reason: 'room restarted' }];
  assert.deepEqual([a.closes, b.closes], [RESTARTED, RESTARTED]);
  assert.ok(lines.some((l) => l.level === 'error' && l.pageId === page.id && /restarted/.test(l.msg) && /broken document/.test(l.error)), JSON.stringify(lines));

  await page.join(second, { doc: b.doc });
  await eventually('the edit at the fault came back with its sender', async () => /typed at the fault/.test(await storedYText(superC, page.id)));
  await flushRoomState(page.id);
  assert.match(await savedText(superC, page.id), /stored before the fault.*typed at the fault/s);
});

test('a room that breaks when somebody has just left keeps their last words in the history', async () => {
  const page = await newPage(app, owner);
  const [a, b] = [await page.join(owner), await page.join(second)];
  await settled(page.id);
  a.type('stored before the fault');
  await eventually('stored', () => /stored before/.test(b.text()));
  const structs = getRoomForTest(page.id)!.doc.store.clients.get(a.doc.clientID)!;
  mock.method(structs[0], 'write', () => {
    throw new Error('broken document');
  });
  b.type('typed at the fault');
  b.leave();
  await eventually('disconnected', () => a.closes.length > 0);
  await eventually('in the history', async () => (await superC.query('SELECT 1 FROM page_versions WHERE page_id = $1 AND content::text LIKE $2 AND author_user_id = $3', [page.id, '%typed at the fault%', second.userId])).rows.length === 1);
});

test('a room that throws while it takes in what it has just stored loses nothing either', async () => {
  const page = await newPage(app, owner);
  const [a, b] = [await page.join(owner), await page.join(second)];
  await settled(page.id);
  getRoomForTest(page.id)!.doc.on('beforeTransaction', () => {
    throw new Error('broken document');
  });
  a.type('stored, then the fault');
  await eventually('both are disconnected', () => a.closes.length + b.closes.length === 2);
  assert.equal(getRoomClientCount(page.id), 0);
  assert.match(await storedYText(superC, page.id), /stored, then the fault/);
  const again = await page.join(second);
  await flushRoomState(page.id);
  assert.match(await savedText(superC, page.id), /stored, then the fault/);
  assert.match(again.text(), /stored, then the fault/);
});

test('somebody writes and leaves while that happens, and their words were not looked at yet: they are in the history', async () => {
  const page = await newPage(app, owner);
  const [a, b] = [await page.join(owner), await page.join(second)];
  await settled(page.id);
  getRoomForTest(page.id)!.doc.on('beforeTransaction', () => {
    throw new Error('broken document');
  });
  hooks({
    beforeBatchPersist: async () => {
      hooks();
      b.type('typed at the fault');
      b.leave();
    },
  });
  a.type('stored, then the fault');
  await eventually('disconnected', () => a.closes.length > 0);
  await eventually('in the history', async () => (await superC.query('SELECT 1 FROM page_versions WHERE page_id = $1 AND content::text LIKE $2 AND author_user_id = $3', [page.id, '%typed at the fault%', second.userId])).rows.length === 1);
});

test('a room that breaks before anything was accepted has nothing to save; one whose stored state cannot be read says so', async () => {
  const empty = await newPage(app, owner);
  const a = await empty.join(owner);
  getRoomForTest(empty.id)!.doc.store.clients.set(1, [{ write: () => { throw new Error('broken document'); }, id: { client: 1, clock: 0 }, length: 1 } as never]);
  let lines = await logged(async () => {
    a.type('first words');
    await eventually('disconnected', () => a.closes.length > 0);
  });
  assert.deepEqual(lines.map((l) => l.msg), ['collab room restarted from its stored state']);

  const page = await newPage(app, owner);
  const b = await page.join(owner);
  await settled(page.id);
  getRoomForTest(page.id)!.doc.on('beforeTransaction', () => {
    throw new Error('broken document');
  });
  throwOnCheck(['unreadable once stored'], 1);
  lines = await logged(async () => {
    b.type('unreadable once stored');
    await eventually('disconnected', () => b.closes.length > 0);
  });
  assert.ok(lines.some((l) => l.level === 'error' && l.pageId === page.id && /stored state cannot be read/.test(l.msg)), JSON.stringify(lines));
});

test('a save that throws while the document is read is tried again until it works', async () => {
  const page = await newPage(app, owner);
  const a = await page.join(owner);
  hooks({ roomIdleCloseMs: 1 });
  a.type('saved in the end');
  await eventually('stored', async () => /saved in the end/.test(await storedYText(superC, page.id)));
  const check = throwOnCheck(['saved in the end']);
  const lines = await logged(async () => {
    a.leave();
    await eventually('tried a few times', () => check.count() > 3);
  });
  assert.ok(lines.some((l) => l.pageId === page.id && /a bug in the check/.test(l.error)), JSON.stringify(lines));
  mock.restoreAll();
  await eventually('saved', async () => /saved in the end/.test(await savedText(superC, page.id)));
});

test('a room that cannot be read when its retry window ends says that its edits were not saved', async () => {
  const page = await newPage(app, owner);
  const a = await page.join(owner);
  a.type('cannot be read');
  await eventually('stored', async () => /cannot be read/.test(await storedYText(superC, page.id)));
  hooks({ roomIdleCloseMs: 1, flushMaxRetryWindowMs: 0 });
  throwOnCheck(['cannot be read']);
  const lines = await logged(async () => {
    a.leave();
    await eventually('the room is closed', () => getRoomForTest(page.id) === null);
  });
  assert.ok(lines.some((l) => l.level === 'error' && l.pageId === page.id && /not saved/.test(l.msg)), JSON.stringify(lines));
});

test('a check that throws just before the Yjs state is written is logged; the text is in the document block, so it counts as saved', async () => {
  const page = await newPage(app, owner);
  const a = await page.join(owner);
  a.type('written twice');
  await eventually('stored', async () => /written twice/.test(await storedYText(superC, page.id)));
  throwOnCheck(['written twice'], 1); // the document block is written, the check after it throws
  const lines = await logged(async () => {
    await flushRoomState(page.id);
  });
  assert.ok(lines.some((l) => l.msg === 'collab persist failed' && l.pageId === page.id), JSON.stringify(lines));
  assert.match(await savedText(superC, page.id), /written twice/);
});

test('work nobody waits for that fails is logged with the page', async () => {
  const page = await newPage(app, owner);
  await page.join(owner);
  hooks({
    afterAccessRevalidation: () => {
      throw new Error('a bug in the recheck');
    },
  });
  const failed: Array<Record<string, any>> = [];
  mock.method(console, 'error', (line: string) => void failed.push(JSON.parse(line)));
  invalidateWorkspaceUserCollab(page.workspaceId, owner.userId);
  // Something may still be under way from joining, and fail as well.
  const recheck = () => failed.find((l) => l.msg === 'collab access recheck failed');
  await eventually('logged', () => recheck() !== undefined);
  assert.deepEqual([recheck()!.pageId, recheck()!.error], [page.id, 'Error: a bug in the recheck']);
});

test('edits written back when a room is invalidated: a check that throws is logged, and the room still closes', async () => {
  process.env.JOTBURY_GUESTS = '1';
  const page = await newPage(app, owner);
  const a = await page.join(owner);
  a.type('written back');
  await eventually('stored', async () => /written back/.test(await storedYText(superC, page.id)));
  await settled(page.id); // stored a moment before the room knows that
  throwOnCheck(['written back']);
  const warned: string[] = [];
  mock.method(console, 'warn', (line: string) => void warned.push(line));
  invalidateActiveRoom(page.id);
  assert.deepEqual(a.closes, [{ code: 4009, reason: 'external_update' }]);
  assert.ok(getRoomForTest(page.id) === null);
  await eventually('logged', () => warned.some((l) => l.includes(page.id) && /write-back/.test(l)));
});

test('a very large backlog is taken in pieces, so that it is never all decoded at once', async () => {
  const page = await newPage(app, owner);
  const [a, b] = [await page.join(owner), await page.join(second)];
  await settled(page.id);
  let batches = 0;
  hooks({
    persistYdoc: async () => {
      batches += 1;
    },
  });
  const big = (client: number) => handmade(1, (e) => {
    inRoot(e, 3, 'unused');
    encoding.writeVarUint8Array(e, new Uint8Array(3 * 1024 * 1024));
  }, client);
  // Each one twice: 12 MB arrive, the document grows by 6.
  for (const [peer, client] of [[a, 7], [a, 7], [b, 8], [b, 8]] as const) peer.update(big(client));
  a.type('after the backlog');
  await eventually('all of it is in', () => /after the backlog/.test(b.text()));
  assert.equal(batches, 2, 'two batches of at most 8 MB');
});

test("attribution: a sender whose own updates throw on the room's state is named; the others are not", async () => {
  const page = await newPage(app, owner);
  const [good, helper, bad] = [await page.join(owner), await page.join(second), await page.join(third)];
  // Alone `bad`'s update throws; after the first one here it does not, because everything in it is already there.
  helper.answer(collected(900, LEVELS));
  helper.update(handmade(1, (e) => {
    inRoot(e, 7);
    encoding.writeVarUint(e, 3);
    encoding.writeVarString(e, 'script');
  }, 901));
  bad.update(tooDeep(900));
  good.type('honest');
  await eventually('the room is closed', () => good.closes.length > 0);
  assert.equal(isUserBannedFromCollab(page.id, second.userId), true, 'sent forbidden content');
  assert.equal(isUserBannedFromCollab(page.id, third.userId), true, 'sent an update that cannot be applied');
  assert.equal(isUserBannedFromCollab(page.id, owner.userId), false);
});

test('attribution: whoever has content parked is not named when the replay without it throws', async () => {
  const page = await newPage(app, owner);
  const [parker, gap, overlap, bad] = [await page.join(owner), await page.join(second), await page.join(third), await page.join(fourth)];
  // Waits for client 906. With it in place the overlapping update adds nothing; without, that one throws.
  parker.update(handmade(1, (e) => {
    encoding.writeUint8(e, 1 | 128); // deleted content
    for (const n of [906, 0, LEVELS]) encoding.writeVarUint(e, n);
  }, 900));
  await eventually('parked', () => getRoomForTest(page.id)!.doc.store.pendingStructs !== null);
  await settled(page.id);
  gap.update(handmade(1, (e) => {
    inRoot(e, 1);
    encoding.writeVarUint(e, 1);
  }, 906));
  overlap.update(tooDeep(900, { client: 906, clock: 0 })); // nothing wrong with it on its own: it waits
  bad.update(handmade(1, (e) => {
    inRoot(e, 7);
    encoding.writeVarUint(e, 3);
    encoding.writeVarString(e, 'script');
  }, 901));
  await eventually('refused', () => bad.closes.length > 0);
  assert.equal(isUserBannedFromCollab(page.id, owner.userId), false);
});

test('access that ends while a batch is being checked: nothing of that batch is written', async () => {
  const page = await newPage(app, owner);
  const [reader, a] = [await page.join(owner), await page.join(second)];
  await settled(page.id);
  const toArray = Y.XmlFragment.prototype.toArray;
  mock.method(Y.XmlFragment.prototype, 'toArray', function (this: Y.XmlFragment) {
    if (this._item === null && this.toString().includes('too late')) revokeUserOnPage(page.id, second.userId);
    return toArray.call(this);
  });
  a.type('too late');
  await settled(page.id);
  assert.equal(a.closes[0].code, 4003);
  assert.doesNotMatch(reader.text() + (await storedYText(superC, page.id)), /too late/);
});

test('a room that is closed while edits wait or are being stored takes no more of them', async () => {
  const page = await newPage(app, owner);
  let a = await page.join(owner);
  await settled(page.id);
  a.type('waiting when the room closed');
  invalidateActiveRoom(page.id);
  assert.deepEqual(a.closes, [{ code: 4009, reason: 'external_update' }]);

  a = await page.join(owner);
  await settled(page.id);
  const room = getRoomForTest(page.id) as never as { opQueue: Promise<void>; materializeTimer: unknown };
  hooks({ beforeBatchPersist: async () => invalidateActiveRoom(page.id) });
  a.type('being stored when the room closed');
  await eventually('closed', () => a.closes.length > 0);
  await room.opQueue;
  assert.equal(room.materializeTimer, null, 'a closed room schedules no save');
});

test('joining a page whose room cannot be opened closes that connection for now, and says why in the log', async () => {
  const actor = await registerActor(app, 'join-fails');
  const page = await newPage(app, actor);
  hooks({
    afterRoomStateLoad: async () => {
      throw new Error('connect ECONNREFUSED');
    },
  });
  const ticket = JSON.parse((await app.inject({ method: 'POST', url: '/collab/ticket', headers: auth(actor.token), payload: { pageId: page.id } })).body).ticket;
  const base = await app.listen({ port: 0, host: '127.0.0.1' });
  const lines = await logged(async () => {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/collab/${page.id}`, ['jotbury.collab.v1', `ticket.${ticket}`], { origin: base });
    assert.equal(await new Promise((resolve, reject) => ws.on('close', resolve).on('error', reject)), 1013);
  });
  assert.ok(lines.some((l) => l.msg === 'collab join failed' && l.pageId === page.id && /ECONNREFUSED/.test(l.error)), JSON.stringify(lines));
});

test('an MCP request whose clean-up fails is answered, and the failure is logged', async () => {
  const actor = await registerActor(app, 'mcp-close');
  const created = await app.inject({
    method: 'POST',
    url: `/workspaces/${actor.workspaceId}/tokens`,
    headers: auth(actor.token),
    payload: { name: 'close', scopes: ['databases:read'] },
  });
  assert.equal(created.statusCode, 201, created.body);
  mock.method(StreamableHTTPServerTransport.prototype, 'close', async () => {
    throw new Error('already closed');
  });
  const warned: string[] = [];
  mock.method(console, 'warn', (line: string) => void warned.push(line));
  const res = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: { ...auth(JSON.parse(created.body).token), accept: 'application/json, text/event-stream' },
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
  });
  assert.equal(res.statusCode, 200, res.body);
  await eventually('logged', () => warned.some((l) => /"mcp close failed".*already closed/.test(l)));
});
