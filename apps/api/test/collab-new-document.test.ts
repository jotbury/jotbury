// A page that has become slow gets a new live document, made from its text (LE-2, review 2026-12-22): what may come in
// between, and that no word is lost by it.

import { test, before, beforeEach, after, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';
import { buildApp } from '../src/app.ts';
import { lateTextKept } from '../src/collab/late-edits.ts';
import type { PageCost } from '../src/collab/page-cost.ts';
import { closeAllCollabRooms, closeSessionCollabSockets, closeUserCollabSockets, type CollabWriterHooks, getRoomForTest, invalidateActiveRoom, MAX_UPDATE_BYTES, recheckPageCollabClients, setCollabWriterForTest } from '../src/collab/rooms.ts';
import { clearCollabTicketState } from '../src/collab/tickets.ts';
import { setSlownessForTest } from '../src/collab/work-limit.ts';
import { appUserPrisma, closeDatabasePools } from '../src/db.ts';
import { type Actor, type App } from './guests-helpers.ts';
import { openSuper, savedText, syncFrame } from './helpers/collab-server.ts';
import { eventually, guestsAsStarted, logged, newPage, type Page, paragraph, type Peer, rightsAsked, team } from './helpers/collab-room.ts';
import { copyingTakes } from './helpers/processor-time.ts';

const RELOAD = [{ code: 4009, reason: 'external_update' }];

let app: App;
let superC: pg.Client;
let ann: Actor;
let ben: Actor;

before(async () => {
  app = buildApp();
  superC = await openSuper();
  [ann, ben] = await team(app, 1);
});
beforeEach(() => clearCollabTicketState());
afterEach(async () => {
  mock.restoreAll();
  setSlownessForTest(null);
  setCollabWriterForTest(null);
  guestsAsStarted();
  await closeAllCollabRooms();
});
after(async () => {
  await app.close();
  await superC.end();
  await closeDatabasePools();
});

interface Room {
  opQueue: Promise<void>;
  renewing: boolean;
  cost: PageCost;
}
const roomOf = (page: Page) => getRoomForTest(page.id) as unknown as Room;
async function settled(page: Page): Promise<void> {
  const room = roomOf(page);
  for (let seen: unknown = null; seen !== room.opQueue; ) {
    seen = room.opQueue;
    await room.opQueue;
  }
}
const down = async (): Promise<never> => {
  throw new Error('database away');
};
const saved = async (page: Page) => (await savedText(superC, page.id)).match(/"text":"[^"]*"/g)?.map((t) => t.slice(8, -1)) ?? [];

/** Runs `then` when all has been taken in for the new document, and the old one is about to be thrown away. */
function atTheLastMoment(then: () => void): void {
  const real = appUserPrisma.$executeRawUnsafe;
  mock.method(appUserPrisma, '$executeRawUnsafe', function (this: unknown, sql: string, ...rest: unknown[]) {
    if (sql.includes('collab_system_delete_ydoc')) then();
    return real.call(this as never, sql, ...rest);
  });
}

/** The versions in the history of the page that have more than its first line: who they are by, and their lines. */
async function kept(page: Page): Promise<string[][]> {
  const { rows } = await superC.query('SELECT author_user_id, content FROM page_versions WHERE page_id = $1 ORDER BY created_at', [page.id]);
  return rows.map((r) => [r.author_user_id, ...r.content.content.map((p: any) => p.content[0].text)]).filter((r) => r.length > 2);
}

/** A session of Ann. With guests on, the server looks it up whenever somebody else joins. */
async function signedIn(): Promise<string> {
  const { rows } = await superC.query(
    "INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at, session_id) VALUES (gen_random_uuid(), $1, $2, now() + interval '1 day', gen_random_uuid()) RETURNING session_id",
    [ann.userId, randomUUID()],
  );
  return rows[0].session_id;
}

/** A page that has just become slow: its people have been told to stop typing, and it gets its new document in a moment. */
async function slowPage(join?: Parameters<Page['join']>[1]): Promise<{ page: Page; room: Room; peers: [Peer, Peer] }> {
  const page = await newPage(app, ann);
  const peers: [Peer, Peer] = [await page.join(ann, join), await page.join(ben)];
  await settled(page);
  const room = roomOf(page);
  setCollabWriterForTest({ beforeBatchPersist: async () => void Object.assign(room.cost, { over: 1e6, copying: 1e6 }) });
  peers[0].type('one');
  await settled(page);
  assert.equal(room.renewing, true);
  await eventually('both have it', () => peers.every((p) => p.text() === '<paragraph>one</paragraph>'));
  for (const p of peers) assert.equal(p.control.at(-1)?.readOnly, true);
  setCollabWriterForTest(null);
  return { page, room, peers };
}

/** Waits until the page has its new document. Everybody has a second and a half to stop typing; here they have done so. */
async function newDocument(page: Page): Promise<void> {
  const notice = (getRoomForTest(page.id) as any)?.renewTimer as (NodeJS.Timeout & { _onTimeout: () => void; _destroyed: boolean }) | null | undefined;
  if (notice && !notice._destroyed) {
    const isOver = notice._onTimeout;
    clearTimeout(notice); // which also forgets what it was for
    isOver();
  }
  await eventually('a new document', () => getRoomForTest(page.id) === null);
}

test('who may write hears that it is only for a moment, who may not does not; also when that changes meanwhile', async () => {
  const { page, peers } = await slowPage();
  const told = ({ control }: Peer) => {
    const last = control.filter((m) => 'readOnly' in m).at(-1)!;
    return Object.fromEntries(Object.entries(last).filter(([key]) => ['readOnly', 'renewing'].includes(key)));
  };
  const FOR_NOW = { readOnly: true, renewing: true };
  const FOR_GOOD = { readOnly: true };
  const asRole = async (role: string) => {
    await superC.query('UPDATE workspace_members SET role = $1 WHERE workspace_id = $2 AND user_id = $3', [role, page.workspaceId, ben.userId]);
    await recheckPageCollabClients(page.id);
  };
  assert.deepEqual(peers.map(told), [FOR_NOW, FOR_NOW]);
  await asRole('viewer');
  assert.deepEqual(peers.map(told), [FOR_NOW, FOR_GOOD]);
  const late = await page.join(ben, { canWrite: false });
  assert.deepEqual([late, await page.join(ann)].map(told), [FOR_GOOD, FOR_NOW], 'who comes meanwhile');
  await asRole('editor');
  assert.deepEqual([...peers, late].map(told), [FOR_NOW, FOR_NOW, FOR_NOW], 'nobody types before the new document is there');
  await newDocument(page);
  const again = await page.join(ben);
  assert.deepEqual(told(again), { readOnly: false });
});

test('the database is away when the page is to get its new document: that waits until everything is saved', async () => {
  const { page, room, peers } = await slowPage();
  const late = await page.join(ben);
  assert.deepEqual(late.control.filter((m) => m.type === 'ready').map((m) => m.readOnly), [true], 'whoever comes now does not type either');
  const tries = { store: 0, save: 0 };
  const hooks: CollabWriterHooks = {
    flushBackoffBaseMs: 20,
    beforeBatchPersist: async () => void ((tries.store += 1) < 3 && (await down())),
    materializeDoc: async () => ((tries.save += 1), down()),
  };
  setCollabWriterForTest(hooks);
  peers[1].type('two');
  await eventually('tried to save', () => tries.save >= 2);
  assert.ok(tries.store >= 3);
  assert.ok(roomOf(page) === room, 'the page goes on with the document it has');
  assert.deepEqual(peers.map((p) => p.closes), [[], []]);
  setCollabWriterForTest({ flushBackoffBaseMs: 20 });
  await newDocument(page);
  assert.deepEqual(peers.map((p) => p.closes), [RELOAD, RELOAD]);
  assert.deepEqual(await saved(page), ['one', 'two']);
  const again = await page.join(ann);
  await eventually('open again', () => again.text() === '<paragraph>one</paragraph><paragraph>two</paragraph>');
});

for (const [what, hook] of [
  ['while its last edits are stored', 'beforeBatchPersist'],
  ['while it is saved', 'materializeDoc'],
] as const) {
  for (const guests of ['0', '1']) {
    test(`guests ${guests === '1' ? 'on' : 'off'}, the page is replaced from outside ${what}, before it gets its new document: that is the new one then`, async () => {
      process.env.JOTBURY_GUESTS = guests;
      const { page, room, peers } = await slowPage();
      let removed = 0;
      const real = appUserPrisma.$executeRawUnsafe;
      mock.method(appUserPrisma, '$executeRawUnsafe', function (this: unknown, sql: string, ...rest: unknown[]) {
        if (sql.includes('collab_system_delete_ydoc')) removed += 1;
        return real.call(appUserPrisma, sql, ...rest);
      });
      let replaced = false;
      setCollabWriterForTest({
        [hook]: async () => {
          // Once: with guests on, replacing the page saves what it does not have yet, and that comes by here again.
          if (!replaced) {
            replaced = true;
            invalidateActiveRoom(page.id);
          }
          return { blockId: null, version: 0, conflict: false };
        },
      });
      peers[1].type('two');
      await eventually('both are sent away', () => peers.every((p) => p.closes.length > 0));
      await eventually('replaced', () => getRoomForTest(page.id) === null);
      await room.opQueue;
      assert.equal(removed, 0, 'what is stored belongs to the page as it is now');
      assert.deepEqual(peers.map((p) => p.closes), [RELOAD, RELOAD]);
      assert.deepEqual(peers.map((p) => p.control.at(-1)?.type), ['reload', 'reload'], 'and told why');
    });
  }
}

test('copying the page has to be stopped, but works with more time: what was typed is in the new document as well', async () => {
  const page = await newPage(app, ann);
  const [writer, other] = [await page.join(ann), await page.join(ben)];
  writer.type('one');
  await settled(page);
  copyingTakes(() => 600); // more than it may at once, less than at the second try
  const lines = await logged(async () => {
    writer.type('two');
    await newDocument(page);
  });
  assert.deepEqual(lines.map((l) => l.msg), ['collab page has become slow, it gets a new document']);
  assert.deepEqual([writer, other].map((p) => p.closes), [RELOAD, RELOAD]);
  assert.deepEqual(await saved(page), ['one', 'two']);
});

test('copying the page takes too long at the second try as well: what was typed is in the history, of whoever has left and of whoever is there', async () => {
  const page = await newPage(app, ann);
  const [writer, gone] = [await page.join(ann), await page.join(ben)];
  writer.type('one');
  await settled(page);
  let ms = 1_000;
  copyingTakes(() => (ms *= 10));
  const lines = await logged(async () => {
    gone.type('typed last');
    gone.leave();
    writer.type('two');
    await newDocument(page);
    await lateTextKept(page.id);
  });
  assert.deepEqual(lines.map((l) => `${l.level}: ${l.msg}`), [
    'warn: collab page has become slow, it gets a new document',
    'warn: collab edits did not go into the page, their text is in its history',
    'warn: collab edits did not go into the page, their text is in its history',
  ]);
  assert.deepEqual((await kept(page)).sort(), [[ann.userId, 'one', 'two'], [ben.userId, 'one', 'typed last']].sort());
  assert.deepEqual(writer.closes, RELOAD);
  assert.deepEqual(await saved(page), ['one']);
});

for (const guests of ['0', '1']) {
  test(`guests ${guests === '1' ? 'on' : 'off'}, words arrive after the last edits were taken in for the new document, of whoever leaves and of a browser that goes on typing: they are in the history`, async () => {
    process.env.JOTBURY_GUESTS = guests;
    const { page, peers } = await slowPage();
    const [stays, leaves] = peers;
    atTheLastMoment(() => {
      stays.type('from who stays');
      leaves.type('from who leaves');
      leaves.leave();
    });
    await newDocument(page);
    assert.deepEqual([stays.closes, stays.control.at(-1)?.type], [RELOAD, 'reload']);
    await eventually('kept at once, as nobody has them any more', async () => (await kept(page)).length > 0);
    assert.deepEqual(await kept(page), [[ben.userId, 'one', 'from who leaves']]);
    await lateTextKept(page.id);
    assert.deepEqual((await kept(page))[1], [ann.userId, 'one', 'from who stays'], 'the browser may be closed as well by now');
    assert.deepEqual(await saved(page), ['one']);
  });
}

test('the last words before "Log out" arrive after the last edits were taken in, and the server stops before they are written: they are in the history when it has stopped', async () => {
  const sessionId = await signedIn();
  const { page, peers } = await slowPage({ sessionId });
  atTheLastMoment(() => peers[0].type('last words'));
  await newDocument(page);
  closeSessionCollabSockets(sessionId, 'signed out');
  assert.deepEqual(await kept(page), []);
  await closeAllCollabRooms();
  assert.deepEqual(await kept(page), [[ann.userId, 'one', 'last words']]);
});

test('the browser of somebody who has typed on brings the words into the new document: they are not in the history as well', async () => {
  const { page, peers } = await slowPage();
  const lines = await logged(async () => {
    atTheLastMoment(() => peers[0].type('typed on'));
    await newDocument(page);
    const again = await page.join(ann);
    await settled(page);
    again.type('typed on');
    await eventually('brought again', async () => (await saved(page)).length > 1);
    await lateTextKept(page.id);
  });
  assert.deepEqual(await saved(page), ['one', 'typed on']);
  assert.deepEqual(lines, []);
});

/** The old document is gone, `peers` have not heard of it yet, and what they send still arrives. */
async function justReplaced(join?: Parameters<Page['join']>[1], before?: (peers: [Peer, Peer]) => void): Promise<{ page: Page; peers: [Peer, Peer] }> {
  const { page, room, peers } = await slowPage(join);
  before?.(peers);
  setCollabWriterForTest({ hearOutMs: 60_000 });
  await newDocument(page);
  assert.equal(room.renewing, true);
  assert.deepEqual(peers.map((p) => p.closes), [RELOAD, RELOAD]);
  return { page, peers };
}

test('the old document is gone, and a tab that has not heard of it sends its last letters and closes: they are in the history, once', async () => {
  const { page, peers } = await justReplaced();
  const lines = await logged(async () => {
    peers[0].type('last words');
    peers[0].type('and more');
    peers[0].send(syncFrame((e) => syncProtocol.writeSyncStep1(e, peers[0].doc)));
    peers[0].send(new Uint8Array([1, 0]));
    peers[0].leave();
    peers[0].type('after the end');
    await lateTextKept(page.id);
  });
  assert.deepEqual(await kept(page), [[ann.userId, 'one', 'last words', 'and more']]);
  assert.deepEqual(await saved(page), ['one']);
  assert.deepEqual(lines.map((l) => l.msg), ['collab edits did not go into the page, their text is in its history']);
  peers[1].leave();
  await lateTextKept(page.id);
  assert.equal((await kept(page)).length, 1, 'nothing for who has sent nothing');
});

/** What the server listens to on the old connection of the first of the two, once the page has its new document. */
async function listening(): Promise<{ page: Page; peers: [Peer, Peer]; heard: Map<string, (...args: any[]) => void> }> {
  const heard = new Map<string, (...args: any[]) => void>();
  const { page, peers } = await justReplaced(undefined, ([{ socket }]) => {
    const { on } = socket;
    socket.on = (event, listener) => (heard.set(event, listener), on(event, listener));
  });
  return { page, peers, heard };
}

test('a message of text on the old connection is no edit, whatever is in it: it is not kept, and the last letters after it are still heard', async () => {
  const { page, peers, heard } = await listening();
  const lines = await logged(async () => {
    const other = new Y.Doc();
    other.getXmlFragment('default').push([paragraph('sent as text')]);
    heard.get('message')!(Buffer.from(syncFrame((e) => syncProtocol.writeUpdate(e, Y.encodeStateAsUpdate(other)))), false);
    peers[0].type('last words');
    peers[0].leave();
    await lateTextKept(page.id);
  });
  assert.deepEqual(await kept(page), [[ann.userId, 'one', 'last words']]);
  assert.deepEqual(lines.map((l) => l.msg), ['collab edits did not go into the page, their text is in its history']);
});

test('the server stops in the moment in which the tab closes: its last letters are in the history once', async () => {
  const { page, peers, heard } = await listening();
  const lines = await logged(async () => {
    peers[0].type('last words');
    const closed = heard.get('close')!;
    const stopped = closeAllCollabRooms();
    closed();
    await stopped;
  });
  assert.deepEqual(await kept(page), [[ann.userId, 'one', 'last words']]);
  assert.deepEqual(lines.map((l) => l.msg), ['collab edits did not go into the page, their text is in its history']);
});

test('the same letters come in the answer to a question of the server, together with what everybody has: only they are kept', async () => {
  const { page, peers } = await justReplaced();
  const before = peers[0].doc;
  const away = new Y.Doc();
  Y.applyUpdate(away, Y.encodeStateAsUpdate(before));
  away.getXmlFragment('default').push([paragraph('last words')]);
  peers[0].answer(Y.encodeStateAsUpdate(away));
  peers[0].leave();
  await lateTextKept(page.id);
  assert.deepEqual(await kept(page), [[ann.userId, 'one', 'last words']]);
});

test('the browser brings its last letters into the new document as well: they are on the page once, and not in the history', async () => {
  const { page, peers } = await justReplaced();
  const lines = await logged(async () => {
    peers[0].type('last words');
    const again = await page.join(ann);
    await settled(page);
    again.type('last words');
    await eventually('on the page', async () => (await saved(page)).length > 1);
    peers[0].leave();
    await lateTextKept(page.id);
  });
  assert.deepEqual(await saved(page), ['one', 'last words']);
  assert.deepEqual(lines, [], 'no version for them');
});

test('two seconds after the new document nobody is heard any more', async () => {
  const { page, peers } = await slowPage();
  setCollabWriterForTest({ hearOutMs: 50 });
  await newDocument(page);
  peers[0].type('in time');
  await new Promise((resolve) => setTimeout(resolve, 60));
  peers[0].type('too late');
  await lateTextKept(page.id);
  assert.deepEqual(await kept(page), [[ann.userId, 'one', 'in time']]);
});

test('who may not write is not heard, and neither is a page that is replaced from outside', async () => {
  const { page, peers } = await slowPage();
  await superC.query("UPDATE workspace_members SET role = 'viewer' WHERE workspace_id = $1 AND user_id = $2", [page.workspaceId, ben.userId]);
  await recheckPageCollabClients(page.id);
  await newDocument(page);
  await superC.query("UPDATE workspace_members SET role = 'editor' WHERE workspace_id = $1 AND user_id = $2", [page.workspaceId, ben.userId]);
  peers[1].type('from a reader');
  peers[1].leave();
  await lateTextKept(page.id);
  assert.deepEqual(await kept(page), []);
  const back = await page.join(ann);
  await settled(page);
  invalidateActiveRoom(page.id);
  back.type('after a restore');
  back.leave();
  await lateTextKept(page.id);
  assert.deepEqual(await kept(page), []);
});

test('the right to write is gone when the last letters are to be stored: nothing is kept, and the log says so', async () => {
  const { page, peers } = await justReplaced();
  peers[1].type('last words');
  await superC.query("UPDATE workspace_members SET role = 'viewer' WHERE workspace_id = $1 AND user_id = $2", [page.workspaceId, ben.userId]);
  try {
    const lines = await logged(async () => {
      peers[1].leave();
      await lateTextKept(page.id);
    });
    assert.deepEqual(lines.map((l) => l.why), ['their sender may not write any more']);
  } finally {
    await superC.query("UPDATE workspace_members SET role = 'editor' WHERE workspace_id = $1 AND user_id = $2", [page.workspaceId, ben.userId]);
  }
  assert.deepEqual(await kept(page), []);
});

for (const [what, signOut] of [
  ['logs out', (session: string) => closeSessionCollabSockets(session, 'signed out')],
  ['has a new password', () => closeUserCollabSockets(ann.userId, 'password changed')],
] as const) {
  test(`somebody ${what} right after the page has its new document: nothing that comes after that is kept, and the log says so`, async () => {
    const sessionId = await signedIn();
    const { page, peers } = await justReplaced({ sessionId });
    const lines = await logged(async () => {
      signOut(sessionId);
      peers[0].type('typed by the next person');
      peers[0].type('and more');
      peers[0].leave();
      await lateTextKept(page.id);
    });
    assert.deepEqual(lines.map((l) => l.why), ['their sender has signed out']);
    assert.deepEqual(await kept(page), []);
  });
}

for (const [what, why, send] of [
  ['something that is no edit', /not readable/, (p: Peer) => p.update(new Uint8Array([9, 9, 9]))],
  ['more than an edit may have', /not readable: Error: too large/, (p: Peer) => p.send(new Uint8Array(MAX_UPDATE_BYTES + 1))],
  ['words under the id of somebody else', /under the id of somebody else/, (p: Peer, other: Peer) => {
    const forged = new Y.Doc();
    Y.applyUpdate(forged, Y.encodeStateAsUpdate(other.doc));
    forged.clientID = other.doc.clientID;
    const known = Y.encodeStateVector(forged);
    forged.getXmlFragment('default').push([paragraph('forged')]);
    p.update(Y.encodeStateAsUpdate(forged, known));
  }],
  ['200 edits', /too much/, (p: Peer) => {
    for (let i = 0; i < 200; i++) p.type(`${i}`);
  }],
] as const) {
  test(`a browser that is still heard sends ${what}: it is not heard any more, what it sent before is kept, and the log says so`, async () => {
    const { page, peers } = await justReplaced();
    const [other, sender] = peers;
    const lines = await logged(async () => {
      sender.type('last words');
      send(sender, other);
      sender.type('after that');
      await lateTextKept(page.id);
    });
    assert.match(lines.find((l) => l.msg === 'collab edits lost')!.why, why);
    assert.equal(lines.filter((l) => l.msg === 'collab edits lost').length, 1);
    const [version] = await kept(page);
    assert.deepEqual(version.slice(0, 3), [ben.userId, 'one', 'last words']);
    assert.ok(!version.includes('forged') && !version.includes('after that'));
  });
}

test('the server stops while an old connection is still heard: what it has sent is in the history', async () => {
  const { page, peers } = await justReplaced();
  peers[0].type('last words');
  await closeAllCollabRooms();
  assert.deepEqual(await kept(page), [[ann.userId, 'one', 'last words']]);
});

for (const enough of [true, false]) {
  test(`the server stops while a page that takes too long to be copied has edits waiting: they are tried once more with more time, ${enough ? 'and saved' : 'and if that is not enough either the stop goes on, and says so'}`, async () => {
    const page = await newPage(app, ann);
    const [writer, other] = [await page.join(ann), await page.join(ben)];
    writer.type('one');
    await settled(page);
    setCollabWriterForTest({ beforeBatchPersist: down, flushBackoffBaseMs: 60_000 });
    writer.type('two');
    await settled(page);
    setCollabWriterForTest(null);
    let ms = 1_000;
    copyingTakes(() => (enough ? 1_000 : (ms *= 10)));
    const lines = await logged(closeAllCollabRooms);
    assert.deepEqual(lines.filter((l) => l.level === 'error').map((l) => [l.msg, l.updates]), enough ? [] : [['collab edits not stored before the room closed', 1]]);
    assert.equal(getRoomForTest(page.id), null);
    assert.deepEqual(await saved(page), enough ? ['one', 'two'] : ['one']);
    const { rows } = await superC.query('SELECT 1 FROM page_ydocs WHERE page_id = $1', [page.id]);
    assert.equal(rows.length, 0, 'opened from its text next time');
    assert.deepEqual([writer, other].map((p) => p.closes), [1, 2].map(() => [{ code: 1001, reason: 'server closing' }]));
  });
}

/** `then` runs when the old document is about to be deleted, and the database deletes it only when `then` is over. */
function whileItIsDeleted(then: () => Promise<unknown>): void {
  const real = appUserPrisma.$executeRawUnsafe;
  mock.method(appUserPrisma, '$executeRawUnsafe', async function (this: unknown, sql: string, ...rest: unknown[]) {
    if (sql.includes('collab_system_delete_ydoc')) await then();
    return real.call(this as never, sql, ...rest); // `this` can be a transaction
  });
}

test('the database does not delete the old document at first: the page gets its new one as soon as it does, and can be typed in again', async () => {
  const { page, peers } = await slowPage();
  setCollabWriterForTest({ flushBackoffBaseMs: 20 });
  let tries = 0;
  whileItIsDeleted(async () => void ((tries += 1) < 3 && (await down())));
  const lines = await logged(() => newDocument(page));
  assert.equal(tries, 3);
  assert.deepEqual(lines.map((l) => l.msg), Array(2).fill('collab slow document not removed'));
  assert.deepEqual(peers.map((p) => p.closes), [RELOAD, RELOAD]);
  const again = await page.join(ann);
  assert.equal(again.control.find((m) => m.type === 'ready')?.readOnly, false);
  again.type('two');
  await settled(page);
  await closeAllCollabRooms();
  assert.deepEqual(await saved(page), ['one', 'two']);
});

test('the page is replaced from outside while the old document is deleted: that is the new one, and whoever has opened it already stays', async () => {
  const { page, room, peers } = await slowPage();
  let fresh: Peer | undefined;
  whileItIsDeleted(async () => {
    invalidateActiveRoom(page.id);
    fresh = await page.join(ben);
  });
  await eventually('opened again', () => fresh !== undefined);
  await room.opQueue;
  assert.deepEqual(peers.map((p) => p.closes), [RELOAD, RELOAD]);
  assert.deepEqual(fresh!.closes, []);
});

for (const guests of ['0', '1']) {
  for (const what of ['stays', 'leaves again', 'may not write any more'] as const) {
    test(`guests ${guests === '1' ? 'on' : 'off'}, the last person has left a slow page, and somebody who ${what} opens it and types while its old document is deleted`, async () => {
      process.env.JOTBURY_GUESTS = guests;
      const page = await newPage(app, ann);
      const first = await page.join(ann);
      first.type('one');
      await settled(page);
      copyingTakes(() => 5_000);
      setCollabWriterForTest({ roomIdleCloseMs: 1 });
      const role = (is: string) => superC.query('UPDATE workspace_members SET role = $1 WHERE workspace_id = $2 AND user_id = $3', [is, page.workspaceId, ben.userId]);
      let second: Peer | undefined;
      whileItIsDeleted(async () => {
        if (second) return;
        second = await page.join(ben);
        await rightsAsked(page);
        second.type('from Ben');
        if (what === 'leaves again') second.leave();
        if (what === 'may not write any more') await role('viewer');
      });
      try {
        await logged(async () => {
          first.leave();
          await eventually('the old document is gone', () => second !== undefined && getRoomForTest(page.id) === null);
          await lateTextKept(page.id);
        });
        if (what === 'leaves again') assert.deepEqual(second!.closes, []);
        else assert.deepEqual([second!.closes, second!.control.at(-1)?.type], [RELOAD, 'reload'], 'the browser opens the page anew');
        assert.deepEqual(await kept(page), what === 'may not write any more' ? [] : [[ben.userId, 'one', 'from Ben']]);
        assert.deepEqual(await saved(page), ['one'], 'the browser brings its words along when it is still there');
      } finally {
        await role('editor');
      }
      mock.restoreAll();
      const again = await page.join(ben);
      again.type('two');
      await settled(page);
      await closeAllCollabRooms();
      assert.deepEqual(await saved(page), ['one', 'two']);
    });
  }
}

test('the server has answered before it stored the last letters, and their browser goes away with that answer: they are on the page', async () => {
  const { page, peers } = await slowPage();
  const [, goes] = peers;
  let answered = false;
  setCollabWriterForTest({ beforeBatchPersist: async () => void (await eventually('it has gone', () => answered)) });
  goes.type('two');
  const { send } = goes.socket;
  await new Promise<void>((resolve) => {
    goes.socket.send = (data) => {
      send(data);
      if (typeof data !== 'string') resolve();
    };
    goes.send(syncFrame((e) => syncProtocol.writeSyncStep1(e, goes.doc)));
  });
  assert.deepEqual(await saved(page), [], 'nothing is stored yet');
  goes.leave();
  answered = true;
  await newDocument(page);
  assert.deepEqual(await saved(page), ['one', 'two']);
});

test('the server stops while a page is about to get its new document: it is saved, and opened from its text next time', async () => {
  const { page, peers } = await slowPage();
  peers[1].type('two'); // under way when typing was stopped
  await closeAllCollabRooms();
  assert.deepEqual(await saved(page), ['one', 'two']);
  const { rows } = await superC.query('SELECT 1 FROM page_ydocs WHERE page_id = $1', [page.id]);
  assert.equal(rows.length, 0);
  assert.deepEqual(peers.map((p) => p.closes), [1, 2].map(() => [{ code: 1001, reason: 'server closing' }]));
});

for (const [what, removed] of [['', true], [', and the database does not remove it', false]] as const) {
  test(`a page that cannot even be copied any more when it closes is opened from its text${what}`, async () => {
    const page = await newPage(app, ann);
    const writer = await page.join(ann);
    writer.type('one');
    await settled(page);
    copyingTakes(() => 5_000);
    const real = appUserPrisma.$executeRawUnsafe;
    mock.method(appUserPrisma, '$executeRawUnsafe', function (this: unknown, sql: string, ...rest: unknown[]) {
      return !removed && sql.includes('collab_system_delete_ydoc') ? down() : real.call(appUserPrisma, sql, ...rest);
    });
    const lines = await logged(closeAllCollabRooms);
    assert.deepEqual(lines.map((l) => l.msg), ['collab page not copied before it closed', ...(removed ? [] : ['collab slow document not removed'])]);
    const { rows } = await superC.query('SELECT 1 FROM page_ydocs WHERE page_id = $1', [page.id]);
    assert.equal(rows.length, removed ? 0 : 1);
    assert.deepEqual(await saved(page), ['one']);
  });
}
