// What people typed just before they left a page, or before the server stopped (review 2026-12-22): an update the server
// has received counts, however long storing takes. Unless the sender's access was taken away: then none of theirs does,
// and nobody else in the same batch loses anything.

import { test, before, beforeEach, after, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import * as syncProtocol from 'y-protocols/sync';
import { buildApp } from '../src/app.ts';
import { checkCollabAccess } from '../src/collab/access.ts';
import {
  closeAllCollabRooms,
  closeSessionCollabSockets,
  closeUserCollabSockets,
  flushRoomState,
  getRoomClientCount,
  getRoomForTest,
  invalidateActiveRoom,
  invalidateWorkspaceUserCollab,
  MSG_SYNC,
  recheckPageCollabClients,
  revokeUserOnPage,
  setCollabWriterForTest,
  type CollabWriterHooks,
} from '../src/collab/rooms.ts';
import { lateTextKept } from '../src/collab/late-edits.ts';
import { clearCollabTicketState } from '../src/collab/tickets.ts';
import { EXTRA_WORK_MS, extraWorkLeft, useExtraWork } from '../src/collab/work-budget.ts';
import { setSlownessForTest } from '../src/collab/work-limit.ts';
import { closeDatabasePools } from '../src/db.ts';
import { materializeDocBlock } from '../src/blocks/service.ts';
import { type Actor, type App } from './guests-helpers.ts';
import { accountWithPage, editor, openSuper, savedText, startServer, storedYText, syncFrame } from './helpers/collab-server.ts';
import { eventually, guestsAsStarted, handmade, inRoot, logged, newPage, type Page, paragraph, type Peer, sessionOf, team, tooDeep } from './helpers/collab-room.ts';

const SEND_AGAIN = [{ code: 1013, reason: 'edits needed again' }];

/** Often, but not oftener than a busy database answers: the next question makes the answer to the one before out of date. */
const RECHECK_MS = 100;

let app: App;
let superC: pg.Client;
let owner: Actor;
let others: Actor[];

before(async () => {
  app = buildApp();
  superC = await openSuper();
  [owner, ...others] = await team(app, 12);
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

const hooks = (more: CollabWriterHooks = {}) => setCollabWriterForTest({ flushBackoffBaseMs: 1, ...more });
const down = async () => {
  throw new Error('connect ECONNREFUSED');
};

type Room = { clients: Map<string, { questions: unknown[] }>; opQueue: Promise<void>; pendingBatch: unknown[]; batchTimer: unknown; leavers: Set<unknown>; secUpdateCount: number };
const roomOf = (pageId: string) => getRoomForTest(pageId) as never as Room;

/** Everything received so far has been dealt with, or is held for the next attempt. */
async function settled(pageId: string): Promise<void> {
  const room = roomOf(pageId);
  for (let seen: unknown = null; seen !== room.opQueue; ) {
    seen = room.opQueue;
    await room.opQueue;
  }
}

/** Stops the next batch just before it is stored, until `release` is called. */
function gate(more: CollabWriterHooks = {}): { reached: Promise<void>; release: () => void } {
  let reach!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((r) => (reach = r));
  const released = new Promise<void>((r) => (release = r));
  hooks({
    ...more,
    beforeBatchPersist: async () => {
      reach();
      await released;
    },
  });
  return { reached, release };
}

const times = (text: string, part: string) => text.split(part).length - 1;

/** A page where `leaver` has typed "last words" and gone, while an earlier batch of somebody else is being stored. */
async function goneWithWordsWaiting(leaver: Actor, sessionId?: string, alone = false): Promise<{ page: Page; stays: Peer; release: () => void }> {
  const page = await newPage(app, owner);
  const [stays, goes] = [await page.join(owner), await page.join(leaver, { sessionId })];
  await settled(page.id);
  const { reached, release } = gate();
  stays.type('being stored');
  await reached;
  goes.type('last words');
  if (!alone) stays.type('from who stays');
  goes.leave();
  assert.equal(getRoomClientCount(page.id), 1, 'gone for everybody else at once');
  return { page, stays, release };
}

test('text typed just before the connection ends is stored, whatever is still ahead of it', async () => {
  const { page, stays, release } = await goneWithWordsWaiting(others[0]);
  release();
  await settled(page.id);
  const stored = await storedYText(superC, page.id);
  for (const text of ['being stored', 'last words', 'from who stays']) assert.equal(times(stored, text), 1, text);
  assert.match(stays.text(), /last words/);
  assert.equal(roomOf(page.id).leavers.size, 0, 'nothing of theirs is left to wait for');
});

for (const [name, last] of [['is still ahead of them', 'last words'], ['is what they typed', '']]) {
  test(`the last person leaves while the batch being stored ${name}: the room closes after all of it is saved`, async () => {
    const page = await newPage(app, owner);
    const a = await page.join(owner);
    await settled(page.id);
    const { reached, release } = gate({ roomIdleCloseMs: 1 });
    a.type('being stored');
    await reached;
    if (last) a.type(last);
    a.leave();
    await new Promise((r) => setTimeout(r, 20)); // longer than the empty room waits
    assert.ok(getRoomForTest(page.id));
    release();
    await eventually('the room has closed', () => getRoomForTest(page.id) === null);
    assert.match(await savedText(superC, page.id), new RegExp(`being stored.*${last}`, 's'));
  });
}

for (const alone of [true, false]) {
  test(`27 seconds of typing in an outage, then the tab is closed (${alone ? 'nobody else' : 'somebody else'} on the page): stored once, and there on coming back`, async () => {
    const page = await newPage(app, owner);
    const [a, other] = [await page.join(others[0]), alone ? null : await page.join(owner)];
    a.type('before');
    await settled(page.id);
    let attempts = 0;
    hooks({
      roomIdleCloseMs: 1,
      beforeBatchPersist: async () => {
        attempts += 1;
        await down();
      },
    });
    let clock = Date.now();
    const now = mock.method(Date, 'now', () => clock); // ten updates a second
    const words = (a.doc.getXmlFragment('default').get(0) as Y.XmlElement).get(0) as Y.XmlText;
    for (let i = 0; i < 270; i++) {
      clock += 100;
      a.type(() => words.insert(words.length, `${i},`));
      if (i % 10 === 0) await new Promise((r) => setTimeout(r, 1));
    }
    now.mock.restore();
    other?.type('typed by who stays');
    assert.deepEqual(a.closes, []);
    a.leave();
    const before = attempts;
    await eventually('the room waits for the database and tries again', () => attempts > before + 3);
    const back = await page.join(others[0]);
    hooks({ roomIdleCloseMs: 1 });
    const all = `before${Array.from({ length: 270 }, (_, i) => `${i},`).join('')}<`;
    await eventually('it is on the screen again', () => back.text().includes(all));
    const stored = await storedYText(superC, page.id);
    assert.equal(times(stored, all), 1);
    if (other) assert.deepEqual([other.text(), other.closes, times(stored, 'typed by who stays')], [stored, [], 1]);
    back.leave();
    other?.leave();
    await eventually('the room has closed', () => getRoomForTest(page.id) === null);
    assert.ok((await savedText(superC, page.id)).includes(all.slice(0, -1)));
  });
}

test('an outage longer than the retry window: who is there is asked to send again, the edits of who has left are kept', async () => {
  const { page, stays, release } = await goneWithWordsWaiting(others[0]);
  let clock = Date.now();
  mock.method(Date, 'now', () => clock);
  const lines = await logged(async () => {
    let attempts = 0;
    hooks({
      flushMaxRetryWindowMs: 500,
      beforeBatchPersist: async () => {
        attempts += 1;
        clock += 100;
        return down();
      },
    });
    release();
    await eventually('several windows later', () => attempts > 14);
  });
  assert.deepEqual(stays.closes, [{ code: 1013, reason: 'edits could not be stored' }]);
  const failures = lines.filter((l) => /^collab (persist before broadcast failed|edits not stored)/.test(l.msg));
  const reports = failures.filter((l) => l.level === 'error');
  assert.deepEqual([reports[0].pageId, reports[0].updates, reports[0].keptOfPeopleWhoLeft], [page.id, 2, 1]);
  assert.deepEqual([reports[1].updates, reports[1].keptOfPeopleWhoLeft], [1, 1]);
  assert.equal(failures.indexOf(reports[1]) - failures.indexOf(reports[0]), 6, 'reported once for every window of five attempts');
  hooks();
  await eventually('stored', async () => /last words/.test(await storedYText(superC, page.id)));
  const back = await page.join(owner, { doc: stays.doc });
  await settled(page.id);
  assert.equal(times(await storedYText(superC, page.id), 'last words'), 1);
  assert.match(await storedYText(superC, page.id), /from who stays/);
  assert.deepEqual(back.closes, []);
});

test('the database stops answering whether somebody connected may write while their edit is checked: it waits, too', async () => {
  const page = await newPage(app, owner);
  hooks({ accessRecheckMs: RECHECK_MS });
  const [reader, stays, goes] = [await page.join(owner), await page.join(others[0]), await page.join(others[1])];
  await settled(page.id);
  const clients = () => [...(getRoomForTest(page.id) as never as { clients: Map<string, { userId: string; accessUnknown: boolean }> }).clients.values()];
  let written = 0;
  let back = false;
  hooks({
    beforeBatchPersist: async () => void (written += 1),
    checkAccess: async (userId, pageId) => {
      if (back || userId === owner.userId) return checkCollabAccess(userId, pageId);
      if (userId === others[0].userId) return down();
      // Asked right before the write, for who has left: by the time of the answer nobody knows about the other one.
      await eventually('unknown', () => clients().some((c) => c.userId === others[0].userId && c.accessUnknown));
      return checkCollabAccess(userId, pageId);
    },
  });
  stays.type('from who stays');
  goes.type('last words');
  goes.leave();
  await eventually('held', () => roomOf(page.id).batchTimer !== null);
  assert.equal(written, 0);
  back = true;
  await eventually('shown', () => /from who stays/.test(reader.text()) && /last words/.test(reader.text()));
  assert.deepEqual(stays.closes, []);
});

test('the page is replaced from outside while the access of somebody who has left is asked for: the old state is not written over it', async () => {
  const { page, release } = await goneWithWordsWaiting(others[0]);
  let written = 0;
  hooks({
    beforeBatchPersist: async () => void (written += 1),
    checkAccess: async (userId, pageId) => {
      invalidateActiveRoom(page.id);
      return checkCollabAccess(userId, pageId);
    },
  });
  const room = roomOf(page.id);
  release();
  await room.opQueue;
  await room.opQueue;
  assert.ok(getRoomForTest(page.id) === null);
  assert.equal(written, 0);
});

/** Once the page is saved: not in it, and not in its history. */
async function nowhereInTheDatabase(page: Page, text: string, kept: RegExp): Promise<void> {
  await closeAllCollabRooms();
  assert.match(await savedText(superC, page.id), kept);
  const { rows } = await superC.query('SELECT content::text FROM blocks WHERE page_id = $1 UNION ALL SELECT content::text FROM page_versions WHERE page_id = $1', [page.id]);
  assert.ok(rows.length > 1, 'the page and its history');
  assert.doesNotMatch(JSON.stringify(rows), new RegExp(text));
}

/** Whoever logs out or changes their password loses nothing that had arrived before: it is not on the page, but in its history, under their name. */
async function onlyInTheHistory(page: Page, text: string, author: Actor): Promise<void> {
  await lateTextKept(page.id);
  assert.doesNotMatch(await savedText(superC, page.id), new RegExp(text));
  const { rows } = await superC.query('SELECT author_user_id FROM page_versions WHERE page_id = $1 AND content::text LIKE $2', [page.id, `%${text}%`]);
  assert.deepEqual(rows, [{ author_user_id: author.userId }]);
}

const makeViewer = (page: Page, member: Actor) =>
  superC.query(`UPDATE workspace_members SET role = 'viewer' WHERE workspace_id = $1 AND user_id = $2`, [page.workspaceId, member.userId]);

const REVOCATIONS: Array<[name: string, end: (page: Page, leaver: Actor) => unknown]> = [
  ['taken off the page', (page, leaver) => revokeUserOnPage(page.id, leaver.userId)],
  ['password changed', (_page, leaver) => closeUserCollabSockets(leaver.userId, 'credentials changed')],
  ['signed out', (_page, leaver) => closeSessionCollabSockets(sessionOf(leaver), 'signed out')],
  // The room is told, and stores the batch at the same moment as it asks about them.
  ['workspace role changed', async (page, leaver) => {
    await makeViewer(page, leaver);
    invalidateWorkspaceUserCollab(page.workspaceId, leaver.userId);
  }],
  ['page rights changed', async (page, leaver) => {
    await makeViewer(page, leaver);
    void recheckPageCollabClients(page.id);
  }],
  // Nobody tells the room: the database is asked before anything of somebody who has gone is written.
  ['now a viewer, found by asking', makeViewer],
  ['removed from the workspace, found by asking', (page, leaver) =>
    superC.query('DELETE FROM workspace_members WHERE workspace_id = $1 AND user_id = $2', [page.workspaceId, leaver.userId])],
  ['password changed, found by asking', (_page, leaver) => superC.query('UPDATE users SET password_hash = $1 WHERE id = $2', ['changed', leaver.userId])],
  ['account closed', async (_page, leaver) => {
    await superC.query('UPDATE users SET disabled_at = now() WHERE id = $1', [leaver.userId]);
    closeUserCollabSockets(leaver.userId, 'account disabled');
  }],
];

for (const [i, [name, end]] of REVOCATIONS.entries()) {
  const who = i < 8 ? i : i + 3; // the ones in between are still needed
  test(`access that ends after somebody has left (${name}): what they had sent is not stored, everybody else's is`, async () => {
    const leaver = others[who];
    const { page, stays, release } = await goneWithWordsWaiting(leaver, name === 'signed out' ? sessionOf(leaver) : undefined);
    await end(page, leaver);
    release();
    await settled(page.id);
    if (stays.closes.length > 0) {
      // The rights of the whole page changed: who stays may still write, reconnects and sends again.
      assert.equal(name, 'page rights changed');
      assert.deepEqual(stays.closes, SEND_AGAIN);
      await page.join(owner, { doc: stays.doc });
      await settled(page.id);
    }
    const stored = await storedYText(superC, page.id);
    assert.match(stored, /being stored.*from who stays/s);
    assert.doesNotMatch(stored + stays.text(), /last words/);
    if (name === 'signed out' || name === 'password changed') await onlyInTheHistory(page, 'last words', leaver);
    else await nowhereInTheDatabase(page, 'last words', /from who stays/);
  });
}

for (const [i, [name, tell]] of ([
  ['their role', (page, leaver) => invalidateWorkspaceUserCollab(page.workspaceId, leaver.userId)],
  ['who may do what on the page', (page) => recheckPageCollabClients(page.id)],
] as Array<[string, (page: Page, leaver: Actor) => unknown]>).entries()) {
  test(`${name} changes while the database is asked about somebody who has left: its answer is out of date and does not count`, async () => {
    const leaver = others[9 + i]; // a viewer from now on
    const { page, release } = await goneWithWordsWaiting(leaver, undefined, true);
    let asked = 0;
    hooks({
      checkAccess: async (userId, pageId) => {
        const answer = await checkCollabAccess(userId, pageId);
        if (userId === leaver.userId && ++asked === 1) {
          assert.equal(answer.canWrite, true);
          await makeViewer(page, leaver);
          await tell(page, leaver);
        }
        return answer;
      },
    });
    release();
    await settled(page.id);
    assert.ok(asked > 1, 'asked again');
    assert.match(await storedYText(superC, page.id), /being stored/);
    assert.doesNotMatch(await storedYText(superC, page.id), /last words/);
  });
}

test('a session that has ended, found by asking: not stored', async () => {
  const session = '00000000-0000-4000-8000-000000000001'; // no such session
  const { page, release } = await goneWithWordsWaiting(others[8], session);
  release();
  await settled(page.id);
  assert.match(await storedYText(superC, page.id), /from who stays/);
  assert.doesNotMatch(await storedYText(superC, page.id), /last words/);
});

test('when the database cannot say whether somebody who has left may write, their edits wait for the answer', async () => {
  const { page, release } = await goneWithWordsWaiting(others[8]);
  let asked = 0;
  hooks({
    checkAccess: async () => {
      asked += 1;
      return down();
    },
  });
  release();
  await eventually('asked a few times', () => asked > 3);
  assert.doesNotMatch(await storedYText(superC, page.id), /last words/);
  hooks({ checkAccess: checkCollabAccess });
  await eventually('stored', async () => /last words/.test(await storedYText(superC, page.id)));
});

for (const [name, misbehave, code] of [
  ['a broken frame', (peer: Peer) => peer.send(Uint8Array.of(0, 2, 255)), 4002],
  ['too many updates in a second', (peer: Peer) => {
    for (let i = 0; i < 40; i++) peer.type(`one of many ${i}`);
  }, 4008],
  ['the update after all that a page takes in a second', async (peer: Peer, page: Page) => {
    const fill = [];
    for (let i = 0; i < 4; i++) fill.push(await page.join(others[i]));
    const now = Date.now();
    mock.method(Date, 'now', () => now);
    for (let i = 0; roomOf(page.id).secUpdateCount < 100; i++) fill[i % 4].type('of somebody else');
    assert.deepEqual(peer.closes, []);
    peer.type('one of many');
    mock.restoreAll();
  }, 4008],
] as const) test(`closed for what they sent (${name}), not for leaving: nothing of theirs that waits is used`, async () => {
  const page = await newPage(app, owner);
  const [stays, bad] = [await page.join(owner), await page.join(others[8])];
  await settled(page.id);
  const { reached, release } = gate();
  stays.type('being stored');
  await reached;
  bad.type('sent before that');
  await misbehave(bad, page);
  bad.leave();
  const left = roomOf(page.id).leavers.size;
  release();
  await settled(page.id);
  assert.deepEqual([bad.closes[0].code, left], [code, 0]);
  assert.doesNotMatch(await storedYText(superC, page.id), /sent before that|one of many/);
});

test('messages that still arrive after the server has closed a connection are not taken in', async () => {
  const page = await newPage(app, owner);
  const [stays, idle] = [await page.join(owner), await page.join(others[8])];
  await settled(page.id);
  const { reached, release } = gate();
  stays.type('being stored');
  await reached;
  idle.type('sent in time');
  idle.leave();
  idle.type('sent too late');
  release();
  await settled(page.id);
  const stored = await storedYText(superC, page.id);
  assert.match(stored, /sent in time/);
  assert.doesNotMatch(stored, /sent too late/);
});

test('a connection that is idle for minutes, or that cannot be pinged, has only left', async () => {
  mock.timers.enable({ apis: ['setInterval'] });
  const page = await newPage(app, owner);
  const [idle, broken] = [await page.join(owner), await page.join(others[8])];
  await settled(page.id);
  const { reached, release } = gate();
  idle.type('being stored');
  await reached;
  idle.type('from the idle one');
  broken.type('from the broken one');
  broken.socket.ping = () => {
    throw new Error('not open');
  };
  const later = Date.now() + 5 * 60_000 + 1;
  mock.timers.tick(30_000);
  assert.equal(getRoomClientCount(page.id), 1, 'the broken one is gone');
  const now = mock.method(Date, 'now', () => later);
  mock.timers.tick(30_000);
  now.mock.restore();
  assert.deepEqual(idle.closes, [{ code: 4000, reason: 'idle timeout' }]);
  release();
  await settled(page.id);
  assert.match(await storedYText(superC, page.id), /being stored.*from the/s);
  for (const who of ['idle', 'broken']) assert.ok((await storedYText(superC, page.id)).includes(`from the ${who} one`), who);
});

// Somebody loses the right to write while their edit is already being checked, together with somebody else's.
type Access = Awaited<ReturnType<typeof checkCollabAccess>>;
const asViewer = (page: Page, peer: Peer, answer: () => Promise<Access>) => {
  hooks({ checkAccess: answer });
  invalidateWorkspaceUserCollab(page.workspaceId, peer.actor.userId);
};
const ENDINGS: Array<[name: string, end: (page: Page, peer: Peer, access: Access) => unknown, closes: Peer['closes'], kept?: true]> = [
  ['taken off the page', (page, peer) => revokeUserOnPage(page.id, peer.actor.userId), [{ code: 4003, reason: 'access_changed' }]],
  ['signed out', (_page, peer) => closeSessionCollabSockets(sessionOf(peer.actor), 'signed out'), [{ code: 4003, reason: 'signed out' }], true],
  ['now a viewer', (page, peer, access) => asViewer(page, peer, async () => ({ ...access, canWrite: false })), []], // may still read
  // Its rights are in question: a new connection asks for them again.
  ['the answer is still on its way', (page, peer) => asViewer(page, peer, () => new Promise(() => undefined)), SEND_AGAIN, true],
];

for (const [name, end, closes, kept] of ENDINGS) {
  for (const first of [true, false]) {
    test(`access that ends while a batch is checked (${name}), with an honest edit ${first ? 'before' : 'after'} it: only the honest one is stored and shown`, async () => {
      const page = await newPage(app, owner);
      const [reader, honest, other] = [await page.join(owner), await page.join(owner), await page.join(others[8], { sessionId: name === 'signed out' ? sessionOf(others[8]) : undefined })];
      await settled(page.id);
      assert.equal(getRoomClientCount(page.id), 3, 'all three are in the room before the access ends');
      const access = await checkCollabAccess(other.actor.userId, page.id);
      const toArray = Y.XmlFragment.prototype.toArray;
      let attempts = 0;
      mock.method(Y.XmlFragment.prototype, 'toArray', function (this: Y.XmlFragment) {
        if (this._item === null && this.toString().includes('honest')) {
          if (++attempts === 1) end(page, other, access);
          else assert.doesNotMatch(this.toString(), /too late/, 'built again without it');
        }
        return toArray.call(this);
      });
      const send = [() => honest.type('honest'), () => other.type('too late')];
      for (const type of first ? send : send.reverse()) type();
      await settled(page.id);
      mock.restoreAll();
      assert.deepEqual([honest.closes, other.closes], [[], closes]);
      honest.type('and goes on');
      await settled(page.id);
      const stored = await storedYText(superC, page.id);
      assert.match(stored, /honest.*and goes on/s);
      assert.equal(reader.text(), stored);
      assert.doesNotMatch(stored, /too late/);
      hooks(); // the database answers again
      if (kept) await onlyInTheHistory(page, 'too late', other.actor);
      else await nowhereInTheDatabase(page, 'too late', /and goes on/);
    });
  }
}

// With guests on, a batch for a page that holds a page link or a mention waits for the database while it is checked.
for (const [name, go, theirs] of [
  ['leaves', (_page: Page, peer: Peer) => peer.leave(), true],
  ['is taken off the page', (page: Page, peer: Peer) => revokeUserOnPage(page.id, peer.actor.userId), false],
] as const) {
  test(`guests on, a page with a page link, somebody ${name} while a batch is checked: the other one's words stay`, async () => {
    process.env.JOTBURY_GUESTS = '1';
    const page = await newPage(app, owner);
    const [reader, stays, goes] = [await page.join(owner), await page.join(owner), await page.join(others[8])];
    reader.type((root) => {
      const link = new Y.XmlElement('pageLink');
      link.setAttribute('pageId', page.id);
      root.push([link]);
    });
    await settled(page.id);
    assert.match(await storedYText(superC, page.id), /pagelink/i);
    let checks = 0;
    const toArray = Y.XmlFragment.prototype.toArray;
    mock.method(Y.XmlFragment.prototype, 'toArray', function (this: Y.XmlFragment) {
      // Runs as soon as the check waits, which it does only to ask whether a guest can open the page.
      if (this._item === null && this.toString().includes('from who goes') && ++checks === 1) queueMicrotask(() => go(page, goes));
      return toArray.call(this);
    });
    stays.type('from who stays');
    goes.type('from who goes');
    await settled(page.id);
    assert.ok(checks > 0);
    const stored = await storedYText(superC, page.id);
    assert.match(stored, /from who stays/);
    assert.equal(stored.includes('from who goes'), theirs);
    assert.deepEqual([reader.text(), stays.closes], [stored, []]);
  });
}

test('an update that never arrived: the server asks its sender once for what is missing, and the next words are stored', async () => {
  const page = await newPage(app, owner);
  const [a, b] = [await page.join(owner), await page.join(others[0])];
  a.type('first');
  await settled(page.id);
  /** What the server asks of `a` (sync step 1) from now on; while `answers` is false `a` keeps silent. */
  let asked = 0;
  let answers = true;
  const { send } = a.socket;
  a.socket.send = (data) => {
    if (typeof data !== 'string' && data[0] === MSG_SYNC && data[1] === syncProtocol.messageYjsSyncStep1) {
      asked += 1;
      if (!answers) return;
    }
    send(data);
  };
  const lose = (text: string) => a.doc.transact(() => a.doc.getXmlFragment('default').push([paragraph(text)]), 'remote'); // typed, but not sent
  lose('lost on the way');
  a.type('typed after it');
  await settled(page.id);
  assert.equal(asked, 1);
  assert.match(await storedYText(superC, page.id), /first.*lost on the way.*typed after it/s);
  assert.equal(b.text(), a.text());

  // Somebody who does not answer is asked once, whatever else they send.
  answers = false;
  lose('lost again');
  for (const text of ['one', 'two', 'three']) {
    a.type(text);
    await settled(page.id);
  }
  assert.equal(asked, 2);
  assert.doesNotMatch(await storedYText(superC, page.id), /lost again|one/);
  // Everything that waited has gone in: the next gap is a new one.
  answers = true;
  a.update(Y.encodeStateAsUpdate(a.doc));
  await settled(page.id);
  assert.match(await storedYText(superC, page.id), /lost again.*one.*two.*three/s);
  lose('a third time');
  a.type('the end');
  await settled(page.id);
  assert.equal(asked, 3);
  assert.match(await storedYText(superC, page.id), /a third time.*the end/s);
  assert.deepEqual([b.text(), a.closes], [a.text(), []]);
});

test('somebody who types before the first exchange of a new connection is over is not asked twice', async () => {
  const page = await newPage(app, owner);
  const typed = new Y.Doc();
  typed.getXmlFragment('default').push([paragraph('typed offline')]);
  const later = new Promise<Uint8Array>((resolve) => typed.once('update', resolve));
  typed.getXmlFragment('default').push([paragraph('typed on the way in')]);
  // What was typed last arrives before the answer to the server's first question, and has to wait for it.
  const last = await later;
  const a = await page.join(owner, { earlyMessages: [syncFrame((e) => syncProtocol.writeUpdate(e, last))] });
  let asked = 0;
  const { send } = a.socket;
  a.socket.send = (data) => {
    if (typeof data !== 'string' && data[0] === MSG_SYNC && data[1] === syncProtocol.messageYjsSyncStep1) asked += 1;
    send(data);
  };
  await settled(page.id);
  assert.doesNotMatch(await storedYText(superC, page.id), /typed on the way in/);
  assert.equal(asked, 0);
  a.update(Y.encodeStateAsUpdate(typed));
  await settled(page.id);
  assert.match(await storedYText(superC, page.id), /typed offline.*typed on the way in/s);
  assert.equal(asked, 0);
});

for (const [name, asksEverybody, ask] of [
  ['everybody is asked about again', true, (page: Page, _who: Actor) => recheckPageCollabClients(page.id)],
  ['they are asked about again', false, (page: Page, who: Actor) => Promise.resolve(invalidateWorkspaceUserCollab(page.workspaceId, who.userId))],
] as const) {
  test(`rights that change without taking anything away (${name}): what somebody sent before leaving is stored`, async () => {
    const { page, stays, release } = await goneWithWordsWaiting(others[0]);
    void ask(page, others[0]);
    release();
    await settled(page.id);
    assert.match(await storedYText(superC, page.id), /last words/);
    // Whoever is still connected can send again, and is asked to.
    assert.deepEqual(stays.closes, asksEverybody ? SEND_AGAIN : []);
    const back = asksEverybody ? await page.join(owner, { doc: stays.doc }) : stays;
    await settled(page.id);
    assert.match(await storedYText(superC, page.id), /from who stays/);
    assert.match(back.text(), /last words/);
  });
}

test('an honest edit that builds on one that is no longer allowed: its sender is asked for its document again', async () => {
  const page = await newPage(app, owner);
  const [other, honest] = [await page.join(others[8]), await page.join(owner)];
  await settled(page.id);
  const { reached, release } = gate();
  other.type('first');
  await reached;
  other.type('too late');
  const copy = new Y.Doc(); // what the honest one's browser has: it got the edit some other way (a room that lost it)
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(other.doc));
  const before = Y.encodeStateVector(copy);
  copy.getXmlFragment('default').push([paragraph('honest')]);
  honest.update(Y.encodeStateAsUpdate(copy, before));
  release();
  revokeUserOnPage(page.id, others[8].userId);
  await settled(page.id);
  assert.deepEqual(honest.closes, SEND_AGAIN);
  assert.doesNotMatch(await storedYText(superC, page.id), /too late/);
});

test('an edit of somebody who has left that only fails together with the edits of another is in the history', async () => {
  const page = await newPage(app, owner);
  const [stays, bad, goes] = [await page.join(owner), await page.join(others[7]), await page.join(others[8])];
  await settled(page.id);
  const { reached, release } = gate();
  stays.type('being stored');
  await reached;
  // An honest update never fails for what others have sent (collab-take-in.test.ts), so the check is made to.
  bad.type('from the first');
  goes.type('from who has left');
  goes.leave();
  const toArray = Y.XmlFragment.prototype.toArray;
  mock.method(Y.XmlFragment.prototype, 'toArray', function (this: Y.XmlFragment) {
    if (this._item === null && /from the first/.test(this.toString()) && /from who has left/.test(this.toString())) throw new Error('only together');
    return toArray.call(this);
  });
  const lines = await logged(async () => {
    release();
    await settled(page.id);
  });
  assert.match(await storedYText(superC, page.id), /from the first/);
  await onlyInTheHistory(page, 'from who has left', others[8]);
  assert.deepEqual(lines.filter((l) => l.level === 'error'), []);
});

test('the page is replaced from outside while a batch is taken apart: the words of who has left, which were not tried yet, are in the history', async () => {
  const page = await newPage(app, owner);
  const [stays, one, two] = [await page.join(owner), await page.join(others[7]), await page.join(others[8])];
  await settled(page.id);
  const { reached, release } = gate();
  stays.type('being stored');
  await reached;
  for (const [peer, words] of [[one, 'from the first'], [two, 'from the second']] as const) {
    peer.type(words);
    peer.leave();
  }
  const toArray = Y.XmlFragment.prototype.toArray;
  mock.method(Y.XmlFragment.prototype, 'toArray', function (this: Y.XmlFragment) {
    if (this._item === null && /from the first/.test(this.toString()) && /from the second/.test(this.toString())) {
      queueMicrotask(() => invalidateActiveRoom(page.id));
      throw new Error('only together');
    }
    return toArray.call(this);
  });
  release();
  await eventually('replaced', () => getRoomForTest(page.id) === null);
  await onlyInTheHistory(page, 'from the first', others[7]);
  await onlyInTheHistory(page, 'from the second', others[8]);
});

test('what somebody who has left still has parked is not a reason to drop the rest of theirs', async () => {
  const page = await newPage(app, owner);
  const [stays, bad, goes] = [await page.join(owner), await page.join(others[7]), await page.join(others[8])];
  await settled(page.id);
  goes.update(handmade(1, (e) => {
    encoding.writeUint8(e, 4 | 128); // waits for something nobody has sent
    encoding.writeVarUint(e, 12345);
    encoding.writeVarUint(e, 0);
    encoding.writeVarString(e, 'abc');
  }, 900));
  await settled(page.id);
  const { reached, release } = gate();
  stays.type('being stored');
  await reached;
  bad.update(tooDeep(901));
  goes.type('in the same batch');
  let batches = 0;
  hooks({
    beforeBatchPersist: async () => {
      if (++batches > 1) return;
      goes.type('and one more');
      goes.leave();
    },
  });
  release();
  await settled(page.id);
  assert.equal(bad.closes[0].code, 4002);
  assert.match(await storedYText(superC, page.id), /in the same batch.*and one more/s);
});

test('somebody leaves while more waits than the page keeps: their last words are stored, and nobody is refused for want of room', async () => {
  const page = await newPage(app, owner);
  const waitsFor = (clientId: number, struct: number) => handmade(1, (e) => {
    encoding.writeUint8(e, 4 | 128); // waits for something nobody has sent
    encoding.writeVarUint(e, struct);
    encoding.writeVarUint(e, 0);
    encoding.writeVarString(e, 'abc');
  }, clientId);
  const [stays, goes, over] = [await page.join(owner), await page.join(others[0]), await page.join(others[1])];
  await settled(page.id);
  goes.update(waitsFor(910, 12345));
  await settled(page.id);
  const [[, waits]] = getRoomForTest(page.id)!.parkedUpdates;
  hooks({ parkedMaxBytesPerRoom: waits.byteLength });
  const toArray = Y.XmlFragment.prototype.toArray;
  let checks = 0;
  mock.method(Y.XmlFragment.prototype, 'toArray', function (this: Y.XmlFragment) {
    if (++checks === 1) {
      goes.type('last words');
      goes.leave();
    }
    return toArray.call(this);
  });
  over.update(waitsFor(911, 12346));
  await settled(page.id);
  mock.restoreAll();
  assert.deepEqual([...getRoomForTest(page.id)!.parkedUpdates.keys()], []);
  assert.match(await storedYText(superC, page.id), /last words/);
  assert.deepEqual([stays, over].flatMap((p) => p.closes), []);
});

test("an edit that lets in what somebody else's was waiting with is sent back to its sender with that", async () => {
  const page = await newPage(app, owner);
  // Ann and Bob both have a line the server lost. Bob is back first and types before his browser has sent it.
  const [annDoc, bobDoc] = [new Y.Doc(), new Y.Doc()];
  annDoc.getXmlFragment('default').push([paragraph('the line the server lost')]);
  Y.applyUpdate(bobDoc, Y.encodeStateAsUpdate(annDoc));
  const before = Y.encodeStateVector(bobDoc);
  bobDoc.getXmlFragment('default').push([paragraph('typed by Bob')]);
  const watching = await page.join(others[8]);
  await settled(page.id);
  watching.update(Y.encodeStateAsUpdate(bobDoc, before));
  await settled(page.id);
  assert.doesNotMatch(await storedYText(superC, page.id), /typed by Bob/);
  const ann = await page.join(owner, { doc: annDoc });
  await eventually('stored', async () => /typed by Bob/.test(await storedYText(superC, page.id)));
  const stored = await storedYText(superC, page.id);
  assert.match(stored, /the line the server lost.*typed by Bob/s);
  assert.deepEqual([ann.text(), watching.text()], [stored, stored]);
});

test('what may wait in one room is limited in bytes; what was taken in before still counts', async () => {
  const [author, ...six] = await team(app, 6); // some of `others` may only read by now
  const page = await newPage(app, author);
  const writer = await page.join(author);
  const heavy: Peer[] = [];
  for (const actor of six) heavy.push(await page.join(actor));
  await settled(page.id);
  hooks({ beforeBatchPersist: down, flushBackoffBaseMs: 10_000 });
  writer.type('waits');
  await eventually('held', () => roomOf(page.id).batchTimer !== null);
  const big = (client: number) => handmade(1, (e) => {
    inRoot(e, 3, 'unused');
    encoding.writeVarUint8Array(e, new Uint8Array(3.5 * 1024 * 1024));
  }, client);
  for (const [i, peer] of heavy.entries()) for (let n = 0; n < 2; n++) if (i < 5 || n === 0) peer.update(big(1000 + i));
  // 32 MB is the limit, 3.5 MB each: the tenth is the first that is over, the eleventh finds it still full.
  assert.deepEqual(heavy.map((p) => p.closes.map((c) => c.code)), [[], [], [], [], [], [4008]]);
  assert.equal(roomOf(page.id).pendingBatch.length, 11);
});

/** A page nothing can be stored on, with 200 updates of `many` waiting. */
async function twoHundredHeld(before: (page: Page) => Promise<void>): Promise<{ page: Page; many: Peer; words: string[] }> {
  const page = await newPage(app, owner);
  const many = await page.join(owner);
  await settled(page.id);
  hooks({ beforeBatchPersist: down, flushBackoffBaseMs: 10_000 });
  many.type('waits');
  await eventually('held', () => roomOf(page.id).batchTimer !== null);
  await before(page);
  let clock = Date.now();
  mock.method(Date, 'now', () => clock);
  const words = ['waits'];
  while (roomOf(page.id).pendingBatch.length < 200) {
    clock += 100;
    words.push(`word ${words.length};`);
    many.type(words.at(-1)!);
  }
  return { page, many, words };
}

/** Lets the held updates through now, instead of when the timer fires. */
async function storeHeld(page: Page): Promise<void> {
  hooks();
  await flushRoomState(page.id);
}

test('200 held updates become one for each sender; what would be too large together stays as it is', async () => {
  let large!: Peer;
  const { page, many, words } = await twoHundredHeld(async (p) => {
    // The answer to the server's sync request is not the first of what waits.
    const held: Array<() => void> = [];
    large = await p.join(others[0], { line: (deliver) => void held.push(deliver) });
    large.type('early');
    for (const deliver of held) deliver();
    await new Promise((r) => setImmediate(r));
    for (const text of ['A', 'B']) large.type(text.repeat(40 * 1024));
  });
  many.type('one more');
  assert.equal(roomOf(page.id).pendingBatch.length, 4, 'one for all that came before, two large ones, and the new one');
  await storeHeld(page);
  const stored = await storedYText(superC, page.id);
  for (const text of [...words, 'one more', 'early', 'A'.repeat(40 * 1024), 'B'.repeat(40 * 1024)]) assert.equal(times(stored, text), 1, text.slice(0, 9));
  assert.deepEqual([many.closes, large.closes], [[], []]);
  assert.deepEqual([...roomOf(page.id).clients.values()].map((c) => c.questions.length), [0, 0], 'nobody still owes an answer');
});

for (const before of [true, false]) {
  test(`held updates that ${before ? 'were too much work to put together before' : 'take too long to put together'} stay as they are: whoever sends more than may wait sends everything again later`, async () => {
    const { page, many, words } = await twoHundredHeld(async (p) => {
      if (before) useExtraWork(p.id, EXTRA_WORK_MS);
    });
    if (!before) setSlownessForTest(0.000_01); // next to no time is allowed
    const lines = await logged(async () => many.type('one more'));
    setSlownessForTest(null);
    assert.deepEqual(lines.map(({ msg, error }) => [msg, /^Error: stopped after/.test(String(error))]), before ? [] : [['collab held edits not merged', true]]);
    assert.equal(extraWorkLeft(page.id), 0, 'it is not tried with every message');
    assert.equal(roomOf(page.id).pendingBatch.length, words.length);
    assert.deepEqual(many.closes, [{ code: 4008, reason: 'rate limit exceeded' }]);
    await storeHeld(page);
    await page.join(owner, { doc: many.doc });
    await settled(page.id);
    const stored = await storedYText(superC, page.id);
    for (const text of [...words, 'one more']) assert.equal(times(stored, text), 1, text);
  });
}

test('held updates that contradict each other, or cannot be put together: nobody is refused when a message arrives', async () => {
  let odd!: Peer;
  const { page, many, words } = await twoHundredHeld(async (p) => {
    odd = await p.join(others[0]);
    // One Yjs id, the same clocks, other content each time.
    for (const text of ['abcdef', 'xy', 'gone']) odd.update(handmade(1, (e) => {
      inRoot(e, 4, 'unused');
      encoding.writeVarString(e, text);
    }));
  });
  // Called for the update that is typed now, and then to merge what this sender has waiting.
  mock.method(Y.UpdateEncoderV1.prototype, 'toUint8Array').mock.mockImplementationOnce(() => {
    throw new Error('cannot be merged');
  }, 1);
  const lines = await logged(async () => many.type('one more'));
  assert.deepEqual(lines.map(({ msg, updates, error }) => ({ msg, updates, error })), [{ msg: 'collab held edits not merged', updates: words.length, error: 'Error: cannot be merged' }]);
  assert.equal(roomOf(page.id).pendingBatch.length, words.length + 2, 'these stay, those of the other sender are one, and the new one');
  many.type('and one');
  await storeHeld(page);
  const stored = await storedYText(superC, page.id);
  for (const text of [...words, 'one more', 'and one']) assert.equal(times(stored, text), 1, text);
  assert.deepEqual([many.closes, odd.closes], [[], []]);
});

for (const fails of ['', 'the page', 'its live copy']) {
  test(`somebody who opens the page while its empty room is being saved finds the room open (${fails || 'nothing'} fails to be saved)`, async () => {
    const page = await newPage(app, owner);
    await makeViewer(page, others[9]); // sends nothing that would be stored with the page
    const a = await page.join(owner);
    a.type('before');
    await settled(page.id);
    let joined: Peer | null = null;
    hooks({
      roomIdleCloseMs: 1,
      materializeDoc: async (...args) => {
        joined ??= await page.join(others[9], { canWrite: false });
        return fails === 'the page' ? down() : materializeDocBlock(...args);
      },
      ...(fails === 'its live copy' ? { persistYdoc: down } : {}),
    });
    a.leave();
    await eventually('joined', () => joined !== null);
    await settled(page.id);
    assert.equal(getRoomClientCount(page.id), 1);
    hooks();
    await eventually('both saved, without another edit', async () => {
      const { rows } = await superC.query(
        `SELECT b.content, b.version = y.doc_block_version AS same FROM blocks b JOIN page_ydocs y USING (page_id) WHERE page_id = $1 AND b.type = 'doc'`, [page.id]);
      return rows.length === 1 && /before/.test(rows[0].content) && rows[0].same;
    });
    (await page.join(owner)).type('typed after the save');
    await settled(page.id);
    assert.match(joined!.text(), /before.*typed after the save/s);
  });
}

for (const stays of [false, true]) {
  test(`somebody opens the page ${stays ? '' : 'and leaves again '}while the last edits cannot be stored: the room waits for the database${stays ? ' and stays open' : ', then closes'}`, async () => {
    const page = await newPage(app, owner);
    const a = await page.join(owner);
    await settled(page.id);
    let fail!: () => void;
    let reach!: () => void;
    const reached = new Promise<void>((r) => (reach = r));
    const failing = new Promise<void>((_resolve, reject) => (fail = () => reject(new Error('connect ECONNREFUSED'))));
    hooks({ beforeBatchPersist: down, flushBackoffBaseMs: 10_000, roomIdleCloseMs: 1 });
    a.type('the last words');
    await eventually('held', () => roomOf(page.id).batchTimer !== null);
    hooks({
      roomIdleCloseMs: 1,
      flushBackoffBaseMs: 1,
      beforeBatchPersist: () => {
        reach();
        return failing;
      },
    });
    a.leave();
    await reached; // the empty room tries to store them before it closes
    const visitor = await page.join(others[0]);
    assert.doesNotMatch(visitor.text(), /the last words/);
    if (!stays) visitor.leave();
    fail();
    await settled(page.id);
    assert.ok(getRoomForTest(page.id));
    hooks();
    if (stays) {
      await eventually('on the screen of who stays', () => /the last words/.test(visitor.text()));
      assert.deepEqual([getRoomClientCount(page.id), visitor.closes], [1, []]);
      hooks({ roomIdleCloseMs: 1 });
      visitor.leave();
    }
    await eventually('the room has closed', () => getRoomForTest(page.id) === null);
    assert.match(await savedText(superC, page.id), /the last words/);
  });
}

test('a recheck of everybody on the page does not ask for somebody who has gone meanwhile', async () => {
  const page = await newPage(app, owner);
  const [, goes] = [await page.join(owner), await page.join(others[8])];
  await settled(page.id);
  const asked: string[] = [];
  hooks({
    checkAccess: async (userId, pageId) => {
      asked.push(userId);
      goes.leave();
      return checkCollabAccess(userId, pageId);
    },
  });
  await recheckPageCollabClients(page.id);
  assert.deepEqual(asked, [owner.userId]);
});

test('a stop with edits held after a failure: stored if the database is back, and the page named if it is not', async () => {
  for (const back of [true, false]) {
    const page = await newPage(app, owner);
    const a = await page.join(owner);
    await settled(page.id);
    hooks({ beforeBatchPersist: down, flushBackoffBaseMs: 10_000 });
    a.type('held at the stop');
    await eventually('held', () => roomOf(page.id).batchTimer !== null);
    await settled(page.id);
    if (back) hooks();
    const lines = await logged(async () => {
      const stopped = closeAllCollabRooms(200);
      await (back ? stopped : assert.rejects(stopped, /1 page\(s\) not saved/));
    });
    assert.deepEqual(a.closes, [{ code: 1001, reason: 'server closing' }]);
    assert.equal(/held at the stop/.test(await savedText(superC, page.id)), back);
    const lost = lines.filter((l) => l.msg === 'collab page not saved before the stop');
    assert.deepEqual(lost.map((l) => [l.level, l.pageId]), back ? [] : [['error', page.id]]);
  }
});

test('a stop of the real server: updates still waiting behind a large document are stored before it ends', async () => {
  const server = await startServer();
  try {
    const { actor, pageId } = await accountWithPage('stop-waiting');
    const ed = await editor(server, actor.userId, pageId);
    for (let i = 0; i < 5; i++) ed.type(`large ${i} ${'x'.repeat(100 * 1024)}`);
    await eventually('stored', async () => /large 4/.test(await storedYText(superC, pageId)));
    for (const word of ['first', 'second', 'third']) ed.type(`${word} frame`);
    await ed.settled(); // the server has read them
    server.child.kill('SIGTERM');
    assert.deepEqual(await server.exited, { code: 0, signal: null });
    const saved = await savedText(superC, pageId);
    for (const word of ['first', 'second', 'third']) assert.ok(saved.includes(`${word} frame`), `${word} frame is saved`);
  } finally {
    await server.kill();
  }
});
