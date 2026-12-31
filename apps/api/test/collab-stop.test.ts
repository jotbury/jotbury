// The end of live editing when the server stops (review 2026-12-22): every open page is saved, a few at a time, what fails
// is tried again as long as there is time, and a page that is not saved is named, so that the stop does not look like a
// success.

import { test, before, beforeEach, after, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import * as Y from 'yjs';
import { buildApp } from '../src/app.ts';
import {
  closeAllCollabRooms,
  flushRoomState,
  getRoomClientCount,
  getRoomForTest,
  readLiveState,
  setCollabWriterForTest,
  type CollabWriterHooks,
} from '../src/collab/rooms.ts';
import { clearCollabTicketState } from '../src/collab/tickets.ts';
import { appWorkerPrisma, closeDatabasePools } from '../src/db.ts';
import { materializeDocBlock } from '../src/blocks/service.ts';
import { replacementEnd } from '../src/collab/invalidate.ts';
import { type Actor, type App, auth } from './guests-helpers.ts';
import { accountWithPage, editor, type Editor, openSuper, savedText, type Server, startServer, storedYText } from './helpers/collab-server.ts';
import { eventually, logged, newPage, type Page, paragraph, type Peer, team } from './helpers/collab-room.ts';

let app: App;
let superC: pg.Client;
let owner: Actor;
let others: Actor[];

before(async () => {
  app = buildApp();
  superC = await openSuper();
  [owner, ...others] = await team(app, 3);
});

beforeEach(() => clearCollabTicketState());

afterEach(async () => {
  setCollabWriterForTest(null);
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
const saved = (page: Page) => savedText(superC, page.id);
const roomOf = (page: Page) =>
  getRoomForTest(page.id) as never as { opQueue: Promise<unknown>; batchAttempt: number; batchTimer: unknown };
const UNSAVED = 'collab page not saved before the stop';

/** `count` pages, each open with an edit that is not in the page's document yet. */
async function typedOn(count: number): Promise<Array<{ page: Page; peer: Peer }>> {
  const open = [];
  for (let i = 0; i < count; i++) {
    const page = await newPage(app, owner);
    open.push({ page, peer: await page.join([owner, ...others][i % 4]) });
  }
  // All at the end, so that the first page is not saved (3 s after its edit) before the last one is typed on.
  open.forEach(({ peer }, i) => peer.type(`typed on page ${i}`));
  for (const { page } of open) await eventually('taken in', async () => /typed on/.test(await storedYText(superC, page.id)));
  return open;
}

/** An edit that has arrived, and could not be taken in so far. It is not tried again by itself within a test. */
async function typedAndWaits(page: Page, peer: Peer, text: string): Promise<void> {
  hooks({ flushBackoffBaseMs: 60_000, beforeBatchPersist: down });
  peer.type(text);
  await eventually('tried', () => roomOf(page).batchAttempt > 0);
}

type Lines = Array<Record<string, any>>;

/** The stop, and the pages it named as not saved. */
async function stop(limitMs?: number, lines: Lines = []): Promise<{ error: string | null; unsaved: string[] }> {
  let error: string | null = null;
  await logged(async () => {
    await closeAllCollabRooms(limitMs).catch((err: Error) => (error = err.message));
  }, lines);
  return { error, unsaved: lines.filter((l) => l.msg === UNSAVED && l.level === 'error').map((l) => l.pageId) };
}

/** A stop whose time is over as soon as what the test is about has happened, and not by the clock: how long a save takes is
 *  up to the machine. `done` can read what has been logged by then. */
async function stopWhen(done: (lines: Lines) => boolean | Promise<boolean>): ReturnType<typeof stop> {
  const { setTimeout: start } = globalThis;
  const limit = 987_654; // told from every other timer by its length
  const lines: Lines = [];
  let waited: Promise<void> | undefined;
  const timer = (run: () => void, ms?: number) => {
    if (ms !== limit) return start(run, ms);
    waited = eventually('what the stop waits for', () => done(lines)).finally(run);
    return start(() => undefined, 0);
  };
  const spy = mock.method(globalThis, 'setTimeout', timer as typeof setTimeout);
  try {
    const result = await stop(limit, lines);
    await waited;
    return result;
  } finally {
    spy.mock.restore();
  }
}

/** Nothing of the page waits for a save any more, and its session is gone. */
const ended = (page: Page): boolean => readLiveState(page.id) === 'none';

/** The page could not be saved, and has not been given up: one try is refused three times at most, before, when and after it
 *  takes in what still waits, so with the fourth time another try has begun. */
const triedAgain = (lines: Lines, page: Page): boolean =>
  lines.filter((l) => l.pageId === page.id && ['collab materialize failed', 'collab persist before broadcast failed'].includes(l.msg)).length > 3;

test('many open pages: a few are saved at a time, and all are saved', async () => {
  const open = await typedOn(10);
  let now = 0;
  let most = 0;
  hooks({
    materializeDoc: async (...args) => {
      most = Math.max(most, ++now);
      try {
        return await materializeDocBlock(...args);
      } finally {
        now -= 1;
      }
    },
  });
  assert.deepEqual(await stop(), { error: null, unsaved: [] });
  assert.equal(most, 4);
  for (const [i, { page, peer }] of open.entries()) {
    assert.match(await saved(page), new RegExp(`typed on page ${i}`));
    assert.deepEqual(peer.closes, [{ code: 1001, reason: 'server closing' }]);
    assert.ok(getRoomForTest(page.id) === null);
  }
});

test('the database is away for a moment at the stop: the save is tried until it is back', async () => {
  const [{ page }, other] = await typedOn(2);
  let calls = 0;
  hooks({ materializeDoc: async (...args) => (args[1] === page.id && ++calls < 9 ? down() : materializeDocBlock(...args)) });
  assert.deepEqual(await stop(), { error: null, unsaved: [] });
  assert.equal(calls, 9);
  assert.match(await saved(page), /typed on page 0/);
  assert.match(await saved(other.page), /typed on page 1/);
});

test('one room that breaks while it is saved does not cost the others their save', async () => {
  const open = await typedOn(6);
  const { awareness } = getRoomForTest(open[0].page.id)! as never as { awareness: { destroy: () => void } };
  const destroy = awareness.destroy.bind(awareness);
  awareness.destroy = () => {
    destroy();
    throw new Error('broken');
  };
  assert.deepEqual(await stop(), { error: null, unsaved: [] });
  for (const { page } of open) assert.match(await saved(page), /typed on/);
});

test('a page that cannot be saved is named, the others are saved, and a second attempt of the stop has it still', async () => {
  const [bad, good] = await typedOn(2);
  hooks({ materializeDoc: async (...args) => (args[1] === bad.page.id ? down() : materializeDocBlock(...args)) });
  assert.deepEqual(await stopWhen((lines) => ended(good.page) && triedAgain(lines, bad.page)), { error: 'live editing: 1 page(s) not saved', unsaved: [bad.page.id] });
  assert.match(await saved(good.page), /typed on page 1/);
  assert.doesNotMatch(await saved(bad.page), /typed on/);
  hooks();
  assert.deepEqual(await stop(), { error: null, unsaved: [] });
  assert.match(await saved(bad.page), /typed on page 0/);
});

test('when the time is over the stop has ended: it does not go on trying beside the second attempt', async () => {
  const [{ page }] = await typedOn(1);
  let tries = 0;
  hooks({
    materializeDoc: async () => {
      tries += 1;
      return down();
    },
  });
  assert.deepEqual(await stop(100), { error: 'live editing: 1 page(s) not saved', unsaved: [page.id] });
  await roomOf(page).opQueue; // the try that was being made when the time was over
  const made = tries;
  assert.ok(made > 1, `${made} tries`);
  await newPage(app, owner); // time for many more, 1 ms apart
  assert.equal(tries, made);
});

test('pages that take too long are named when the time is over; the others do not wait for them', async () => {
  const open = await typedOn(6);
  const slow = open.slice(0, 2).map(({ page }) => page.id);
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  hooks({
    materializeDoc: async (...args) => {
      if (slow.includes(args[1])) await released;
      return materializeDocBlock(...args);
    },
  });
  const { error, unsaved } = await stop(1_000);
  assert.equal(error, 'live editing: 2 page(s) not saved');
  assert.deepEqual(unsaved.sort(), slow.sort());
  for (const { page } of open.slice(2)) assert.match(await saved(page), /typed on/);
  release();
});

/** Somebody else holds the pages' document locks: every save of them hangs, until the returned function is called. */
async function holdLocks(pageIds: string[]): Promise<() => Promise<void>> {
  const holder = await openSuper();
  await holder.query('BEGIN');
  for (const id of pageIds) await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [id]);
  return () => holder.end();
}

/** Whether a save of the page waits for such a lock. */
const hangs = async (pageId: string): Promise<boolean> =>
  (await superC.query(`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND (classid::bigint << 32 | objid::bigint) = hashtextextended($1, 0)`, [pageId])).rowCount! > 0;

const version = async (pageId: string): Promise<number> =>
  (await superC.query(`SELECT coalesce(max(version), 0) AS v FROM blocks WHERE page_id = $1 AND type = 'doc'`, [pageId])).rows[0].v;

test('saves that hang do not keep the other pages from being saved', async () => {
  const open = await typedOn(9);
  const held = open.slice(0, 8).map(({ page }) => page.id);
  const release = await holdLocks(held);
  hooks({ stopSlowMs: 50 });
  try {
    const { error, unsaved } = await stop(2_000);
    assert.equal(error, 'live editing: 8 page(s) not saved');
    assert.deepEqual(unsaved.sort(), held.sort());
    assert.match(await saved(open[8].page), /typed on page 8/);
  } finally {
    await release();
  }
});

for (const waits of [false, true]) {
  test(`a save${waits ? ' of a page nobody has open' : ''} that still runs when the stop gives up and tries a second time is made once`, async () => {
    const page = waits ? await waitingSave((await typedOn(1))[0]) : (await typedOn(1))[0].page;
    hooks();
    const release = await holdLocks([page.id]);
    const first = await stop(300).finally(() => setTimeout(release, 300));
    assert.deepEqual(first, { error: 'live editing: 1 page(s) not saved', unsaved: [page.id] });
    assert.equal(await version(page.id), 0);
    assert.deepEqual(await stop(), { error: null, unsaved: [] });
    assert.match(await saved(page), /typed on page 0/);
    assert.equal(await version(page.id), 1);
  });
}

test('what a page has taken in is saved although what still waits in it cannot be, and pages with less waiting come first', async () => {
  const open = await typedOn(5);
  const order: string[] = [];
  hooks({
    beforeBatchPersist: down,
    materializeDoc: async (...args) => {
      order.push(args[1]);
      return materializeDocBlock(...args);
    },
  });
  open[0].peer.type(`waits ${'x'.repeat(1000)}`);
  const { error, unsaved } = await stopWhen((lines) => open.slice(1).every(({ page }) => ended(page)) && triedAgain(lines, open[0].page));
  assert.equal(error, 'live editing: 1 page(s) not saved');
  assert.deepEqual(unsaved, [open[0].page.id]);
  assert.match(await saved(open[0].page), /typed on page 0/);
  assert.doesNotMatch(await saved(open[0].page), /waits/);
  assert.equal(order.at(-1), open[0].page.id);
  hooks();
  assert.deepEqual(await stop(), { error: null, unsaved: [] });
  assert.match(await saved(open[0].page), /waits/);
});

test('...and also when taking in what still waits hangs until the time is over', async () => {
  const [{ page, peer }] = await typedOn(1);
  let goOn = () => {};
  const held = new Promise<void>((resolve) => (goOn = resolve));
  await typedAndWaits(page, peer, 'waits');
  let reached = false;
  hooks({ beforeBatchPersist: () => ((reached = true), held) });
  assert.deepEqual(await stopWhen(() => reached), { error: 'live editing: 1 page(s) not saved', unsaved: [page.id] });
  assert.match(await saved(page), /typed on page 0/);
  assert.doesNotMatch(await saved(page), /waits/);
  goOn();
  hooks();
  assert.deepEqual(await stop(), { error: null, unsaved: [] });
  assert.match(await saved(page), /typed on page 0.*waits/s);
});

test('one try is enough for a page with text that is taken in and text that still waits', async () => {
  const [{ page, peer }] = await typedOn(1);
  await typedAndWaits(page, peer, 'waits');
  hooks({ flushBackoffBaseMs: 60_000 }); // no second try within the time
  assert.deepEqual(await stop(5_000), { error: null, unsaved: [] });
  assert.match(await saved(page), /typed on page 0.*waits/s);
});

test('a page the stop has given up on does not try again by itself', async () => {
  const [{ page, peer }] = await typedOn(1);
  await typedAndWaits(page, peer, 'waits');
  assert.notEqual(roomOf(page).batchTimer, null);
  assert.deepEqual(await stop(300), { error: 'live editing: 1 page(s) not saved', unsaved: [page.id] });
  await roomOf(page).opQueue;
  assert.equal(roomOf(page).batchTimer, null);
});

test('the live copy cannot be stored at first: it is tried again, so that it fits the saved page', async () => {
  const [{ page }] = await typedOn(1);
  hooks({
    persistYdoc: async () => {
      hooks();
      return down();
    },
  });
  assert.deepEqual(await stop(), { error: null, unsaved: [] });
  const { rows } = await superC.query(
    `SELECT b.version AS page, y.doc_block_version AS live FROM blocks b JOIN page_ydocs y USING (page_id) WHERE b.page_id = $1 AND b.type = 'doc'`,
    [page.id],
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].live, rows[0].page);
});

test('a page that is being closed for content it may not hold: nothing more of it is saved, and the stop does not wait for it', async () => {
  const [{ page }] = await typedOn(1);
  (getRoomForTest(page.id) as never as { poisoned: boolean }).poisoned = true;
  assert.deepEqual(await stop(), { error: null, unsaved: [] });
  assert.equal(await saved(page), '');
});

/** A page whose last session ended without a save: the save waits (pendingProjections). */
async function waitingSave({ page, peer }: { page: Page; peer: Peer }, more: CollabWriterHooks = {}): Promise<Page> {
  hooks({ materializeDoc: down, roomIdleCloseMs: 1, flushMaxRetryWindowMs: 1, ...more });
  peer.leave();
  await eventually('closed without being saved', () => getRoomForTest(page.id) === null);
  return page;
}

test('a save that waits for a page nobody has open is made at the stop; if it cannot be, the page is named', async () => {
  const page = await waitingSave((await typedOn(1))[0]);
  assert.deepEqual(await stop(50), { error: 'live editing: 1 page(s) not saved', unsaved: [page.id] });
  assert.doesNotMatch(await saved(page), /typed on/);
  let calls = 0;
  hooks({ materializeDoc: async (...args) => (++calls < 4 ? down() : materializeDocBlock(...args)) });
  assert.deepEqual(await stop(), { error: null, unsaved: [] });
  assert.equal(calls, 4);
  assert.match(await saved(page), /typed on page 0/);
});

test('a save that waits is made by somebody who opens the page; the retries stop, and start again for the next one', async () => {
  const [first, second] = await typedOn(2);
  const retry = { pendingProjectionRetryMs: 10 };
  const page = await waitingSave(first, retry);
  await page.join(owner);
  hooks(retry);
  await flushRoomState(page.id);
  assert.match(await saved(page), /typed on page 0/);
  await new Promise((done) => setTimeout(done, 100)); // a retry is due before that, and nothing waits any more
  const next = await waitingSave(second, retry);
  assert.doesNotMatch(await saved(next), /typed on/);
  hooks(retry);
  await eventually('saved, with nobody there', async () => /typed on page 1/.test(await saved(next)));
});

test('an open page that cannot be saved does not keep the saves that wait from being made', async () => {
  const page = await waitingSave((await typedOn(1))[0]);
  const [bad] = await typedOn(1);
  let calls = 0;
  hooks({
    materializeDoc: async (...args) => (args[1] === bad.page.id || ++calls < 3 ? down() : materializeDocBlock(...args)),
  });
  assert.deepEqual(await stopWhen((lines) => ended(page) && triedAgain(lines, bad.page)), { error: 'live editing: 1 page(s) not saved', unsaved: [bad.page.id] });
  assert.match(await saved(page), /typed on page 0/);
});

test('a save that waits, but newer text has been saved since: the newer text stays, and nothing is reported', async () => {
  const page = await newPage(app, owner);
  const peer = await page.join(owner);
  peer.type('first');
  await flushRoomState(page.id);
  peer.type('overtaken');
  await eventually('taken in', async () => /overtaken/.test(await storedYText(superC, page.id)));
  hooks({ materializeDoc: down, roomIdleCloseMs: 1, flushMaxRetryWindowMs: 1 });
  peer.leave();
  await eventually('closed without being saved', () => getRoomForTest(page.id) === null);
  hooks();
  // By another process: this one hears nothing of it.
  await superC.query(`UPDATE blocks SET content = replace(content, 'first', 'newer'), version = version + 1 WHERE page_id = $1`, [page.id]);
  assert.deepEqual(await stop(), { error: null, unsaved: [] });
  assert.match(await saved(page), /newer/);
  assert.doesNotMatch(await saved(page), /overtaken/);
});

/** Refuses every save of the pages to their document (or their history), until the returned function is called. */
async function refuseSaves(pageIds: string[], table: 'blocks' | 'page_versions' = 'blocks'): Promise<() => Promise<unknown>> {
  await superC.query(`CREATE OR REPLACE FUNCTION public.collab_stop_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'disk full'; END $$`);
  await superC.query(`CREATE OR REPLACE TRIGGER collab_stop_refuse BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW WHEN (NEW.page_id IN (${pageIds.map((id) => `'${id}'`).join()})) EXECUTE FUNCTION public.collab_stop_refuse()`);
  return () => superC.query('DROP FUNCTION IF EXISTS public.collab_stop_refuse() CASCADE');
}

const inHistory = async (page: Page, words: string) =>
  (await superC.query(`SELECT author_user_id FROM page_versions WHERE page_id = $1 AND content::text LIKE $2`, [page.id, `%${words}%`])).rows.map((r) => r.author_user_id);
const call = async (method: 'DELETE' | 'PATCH' | 'POST', url: string, payload?: object) => app.inject({ method, url, headers: auth(owner.token), payload });

test('a page has an open session and an older save that waits as well: the session is saved, the older words are in the history, nothing is reported', async () => {
  const page = await newPage(app, owner);
  const peer = await page.join(others[0]);
  peer.type('first');
  await flushRoomState(page.id);
  peer.type('overtaken');
  await eventually('taken in', async () => /overtaken/.test(await storedYText(superC, page.id)));
  hooks({ materializeDoc: down, roomIdleCloseMs: 1, flushMaxRetryWindowMs: 1 });
  peer.leave();
  await eventually('closed without being saved', () => getRoomForTest(page.id) === null);
  await superC.query(`UPDATE blocks SET content = replace(content, 'first', 'newer'), version = version + 1 WHERE page_id = $1`, [page.id]);
  await superC.query('DELETE FROM page_ydocs WHERE page_id = $1', [page.id]);
  (await page.join(others[1])).type('in the new session');
  await eventually('taken in', async () => /new session/.test(await storedYText(superC, page.id)));
  hooks();
  assert.deepEqual(await stop(), { error: null, unsaved: [] });
  assert.match(await saved(page), /newer.*in the new session/s);
  assert.doesNotMatch(await saved(page), /overtaken/);
  assert.deepEqual(await inHistory(page, 'overtaken'), [others[0].userId]);
});

for (const [name, gone] of [
  ['is in the trash', (page: Page) => call('DELETE', `/pages/${page.id}`)],
  ['has been deleted', async (page: Page) => [await call('DELETE', `/pages/${page.id}`), await call('DELETE', `/pages/${page.id}/permanent`)][1]],
] as const) {
  test(`a page that ${name} takes no save any more: its last words are kept in its history as long as it has one, and the stop does not wait for them`, async () => {
    const [{ page: open, peer }, good, leaving] = await typedOn(3);
    const closed = await waitingSave(leaving);
    hooks();
    for (const page of [closed, open]) assert.equal((await gone(page)).statusCode, 200);
    peer.type('typed afterwards');
    if (name === 'is in the trash') {
      const allow = await refuseSaves([closed.id, open.id], 'page_versions');
      const refused = (lines: Lines, page: Page) => lines.some((l) => l.msg === 'collab edits not kept in the history' && l.pageId === page.id);
      const { unsaved } = await stopWhen((lines) => ended(good.page) && refused(lines, closed) && refused(lines, open)).finally(allow);
      assert.deepEqual(unsaved.sort(), [closed.id, open.id].sort(), 'nothing is given up while the history cannot be written');
    }
    const started = Date.now();
    assert.deepEqual(await stop(), { error: null, unsaved: [] });
    assert.ok(Date.now() - started < 5_000);
    assert.ok(getRoomForTest(open.id) === null);
    assert.match(await saved(good.page), /typed on page 1/);
    for (const page of [closed, open]) assert.equal((await inHistory(page, 'typed on page')).length, name === 'is in the trash' ? 1 : 0);
    assert.deepEqual(await inHistory(open, 'typed afterwards'), []);
    assert.deepEqual(await stop(), { error: null, unsaved: [] });
    if (name === 'has been deleted') return;
    // Restored and opened again, they have their last words again.
    for (const page of [closed, open]) {
      assert.equal((await call('POST', `/pages/${page.id}/restore-from-trash`)).statusCode, 200);
      await page.join(owner);
      await flushRoomState(page.id);
      assert.match(await saved(page), /typed on page/);
    }
  });
}

test('a page in the trash whose session cannot be read any more is named, and the others are saved', async () => {
  const [bad, good] = await typedOn(2);
  assert.equal((await call('DELETE', `/pages/${bad.page.id}`)).statusCode, 200);
  const room = getRoomForTest(bad.page.id) as never as { doc: Y.Doc | null };
  const { doc } = room;
  room.doc = null;
  hooks();
  assert.deepEqual(await stopWhen((lines) => ended(good.page) && triedAgain(lines, bad.page)), { error: 'live editing: 1 page(s) not saved', unsaved: [bad.page.id] });
  assert.match(await saved(good.page), /typed on page 1/);
  room.doc = doc;
  assert.deepEqual(await stop(), { error: null, unsaved: [] });
});

for (const open of [true, false]) {
  test(`a locked page takes no save by somebody who may not write it any more (${open ? 'open' : 'nobody has it open'}): the words are in its history, and the stop does not wait for them`, async () => {
    const [, byEditor] = await typedOn(2);
    const page = open ? byEditor.page : await waitingSave(byEditor);
    hooks();
    await superC.query('UPDATE pages SET locked = true WHERE id = $1', [page.id]);
    assert.deepEqual(await stop(3_000), { error: null, unsaved: [] });
    assert.ok(getRoomForTest(page.id) === null);
    assert.doesNotMatch(await saved(page), /typed on/);
    assert.deepEqual(await inHistory(page, 'typed on page 1'), [byEditor.peer.actor.userId]);
  });
}

test('a locked page that has also received edits of somebody who may write it is not given up', async () => {
  const [other, { page }] = await typedOn(2);
  const byOwner = await page.join(owner);
  await superC.query('UPDATE pages SET locked = true WHERE id = $1', [page.id]);
  hooks({ beforeBatchPersist: down });
  byOwner.type('received just before');
  assert.deepEqual(await stopWhen((lines) => ended(other.page) && triedAgain(lines, page)), { error: 'live editing: 1 page(s) not saved', unsaved: [page.id] });
  assert.match(await saved(other.page), /typed on page 0/);
  hooks();
  assert.deepEqual(await stop(), { error: null, unsaved: [] });
  assert.match(await saved(page), /typed on page 1.*received just before/s);
});

test('a page was locked for a while and could not be saved then: at the stop it is saved like any other, also when that first fails and then hangs', async () => {
  const [other, { page, peer }] = await typedOn(2);
  const lock = (on: boolean) => superC.query('UPDATE pages SET locked = $2 WHERE id = $1', [page.id, on]);
  await lock(true);
  await assert.rejects(flushRoomState(page.id));
  await lock(false);
  await flushRoomState(page.id);
  peer.type('after it was unlocked');
  await eventually('taken in', async () => /unlocked/.test(await storedYText(superC, page.id)));
  const notSaved = { error: 'live editing: 1 page(s) not saved', unsaved: [page.id] };
  hooks({ materializeDoc: async (...args) => (args[1] === page.id ? down() : materializeDocBlock(...args)) });
  assert.deepEqual(await stopWhen((lines) => ended(other.page) && triedAgain(lines, page)), notSaved);
  assert.match(await saved(other.page), /typed on page 0/);
  hooks();
  await superC.query('BEGIN');
  try {
    await superC.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [page.id]);
    assert.deepEqual(await stopWhen(() => hangs(page.id)), notSaved);
  } finally {
    await superC.query('COMMIT');
  }
  assert.deepEqual(await stop(), { error: null, unsaved: [] });
  assert.match(await saved(page), /typed on page 1.*after it was unlocked/s);
});

for (const ends of [true, false]) {
  test(`a page is just being locked at the stop, and somebody goes on typing: ${ends ? 'the stop waits until it is locked' : 'the locking hangs, and the stop does not hang with it'}`, async () => {
    const [other, { page, peer }] = await typedOn(2); // an editor's page: its owner may write it locked, too
    // The lock's transaction is held up at its end, at the entry in the audit log. The first save of a page makes one, too.
    for (const id of [page.id, other.page.id]) await flushRoomState(id);
    peer.type('just before');
    other.peer.type('elsewhere');
    await eventually('taken in', async () => /just before/.test(await storedYText(superC, page.id)));
    await superC.query('BEGIN');
    await superC.query('LOCK TABLE audit_log IN SHARE ROW EXCLUSIVE MODE');
    const locking = call('PATCH', `/pages/${page.id}`, { locked: true });
    let result;
    try {
      await eventually('it is being locked', () => replacementEnd(page.id) !== undefined);
      peer.type('too late');
      let done = false;
      const stopping = stop(ends ? undefined : 1_000).finally(() => (done = true));
      await eventually('the other page is saved', async () => /elsewhere/.test(await saved(other.page)));
      assert.equal(done, false);
      if (!ends) result = await stopping;
      await superC.query('COMMIT');
      result ??= await stopping;
    } finally {
      await superC.query('ROLLBACK');
    }
    assert.deepEqual(result, ends ? { error: null, unsaved: [] } : { error: 'live editing: 1 page(s) not saved', unsaved: [page.id] });
    assert.equal((await locking).statusCode, 200);
    assert.deepEqual(await stop(), { error: null, unsaved: [] });
    assert.match(await saved(page), /just before/);
    assert.doesNotMatch(await saved(page), /too late/);
  });
}

for (const fails of [false, true]) {
  test(`a page that is being opened at the stop is waited for: text of it that a crash left unsaved is ${fails ? 'reported if it cannot be saved' : 'saved'}`, async () => {
    const [{ page }] = await typedOn(1);
    await closeAllCollabRooms();
    // What a crash leaves: the live state is stored with an edit that the page's document does not have.
    const doc = new Y.Doc();
    const { rows } = await superC.query('SELECT state FROM page_ydocs WHERE page_id = $1', [page.id]);
    Y.applyUpdate(doc, rows[0].state);
    doc.getXmlFragment('default').push([paragraph('before the crash')]);
    await superC.query('UPDATE page_ydocs SET state = $2, state_vector = $3 WHERE page_id = $1', [page.id, Buffer.from(Y.encodeStateAsUpdate(doc)), Buffer.from(Y.encodeStateVector(doc))]);

    let release!: () => void;
    let reach!: () => void;
    const reached = new Promise<void>((resolve) => (reach = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    hooks({
      afterRoomStateLoad: async () => {
        reach();
        await released;
      },
      ...(fails ? { materializeDoc: down } : {}),
    });
    const joining = page.join(owner, { gone: true }); // the stop closes the connections first (preClose in app.ts)
    await reached;
    let done = false;
    const stopping = stop(fails ? 300 : undefined).finally(() => (done = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(done, false, 'the stop waits for the page');
    release();
    const result = await stopping;
    await joining;
    if (fails) {
      assert.deepEqual(result, { error: 'live editing: 1 page(s) not saved', unsaved: [page.id] });
      hooks();
      assert.deepEqual(await stop(), { error: null, unsaved: [] });
    } else {
      assert.deepEqual(result, { error: null, unsaved: [] });
    }
    assert.ok(getRoomForTest(page.id) === null);
    assert.match(await saved(page), /typed on page 0.*before the crash/s);
  });
}

test('a page that cannot be opened has nothing to save', async () => {
  const page = await newPage(app, owner);
  hooks({ afterRoomStateLoad: () => new Promise((_resolve, reject) => setTimeout(() => reject(new Error('connect ECONNREFUSED')), 20)) });
  const joining = assert.rejects(page.join(owner));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(await stop(), { error: null, unsaved: [] });
  await joining;
});

test('a connection that ends while its page is loading is not let in, and the page closes by itself', async () => {
  const page = await newPage(app, owner);
  hooks({ roomIdleCloseMs: 1 });
  const peer = await page.join(owner, { gone: true });
  assert.equal(getRoomClientCount(page.id), 0);
  assert.deepEqual(peer.control, []);
  await eventually('closed', () => getRoomForTest(page.id) === null);
});

for (const back of [true, false]) {
  test(`the real server: a page cannot be saved at the stop, ${back ? 'and then it can: all is saved, exit code 0' : 'however often it is tried: named in the log, exit code 1, every other page is saved'}`, async () => {
    const server = await startServer();
    const pages: string[] = [];
    let allow: () => Promise<unknown> = async () => undefined;
    try {
      for (const word of ['refused', 'accepted']) {
        const { actor, pageId } = await accountWithPage(`stop-${word}`);
        const ed = await editor(server, actor.userId, pageId);
        ed.type(`${word} words`);
        await eventually('taken in', async () => /words/.test(await storedYText(superC, pageId)));
        pages.push(pageId);
      }
      allow = await refuseSaves([pages[0]]);
      server.child.kill('SIGTERM');
      if (back) {
        await eventually('tried', () => server.output().includes('collab materialize failed'));
        await allow();
      }
      assert.deepEqual(await server.exited, { code: back ? 0 : 1, signal: null });
      const lines = server.output().split('\n').filter((l) => l.includes(UNSAVED));
      assert.deepEqual([...new Set(lines.map((l) => JSON.parse(l).pageId))], back ? [] : [pages[0]]);
      // The second step ends by itself as well, inside the time shutdown.ts gives it, and names what is left once more.
      const steps = server.output().split('\n').filter((l) => l.includes('shutdown step failed')).map((l) => JSON.parse(l));
      const why = 'Error: live editing: 1 page(s) not saved';
      assert.deepEqual(steps.map((l) => [l.step, l.err]), back ? [] : [['close app', why], ['save rooms', why]]);
      assert.doesNotMatch(server.output(), /refused words/);
      assert.equal(/refused words/.test(await savedText(superC, pages[0])), back);
      assert.match(await savedText(superC, pages[1]), /accepted words/);
    } finally {
      await server.kill();
      await allow();
    }
  });
}

/** Ends the page's live session on that server with an edit that is refused: what was typed before still waits to be saved. */
async function endWithRefusedEdit(ed: Editor, page: Page): Promise<void> {
  ed.doc.getXmlFragment('default').push([new Y.XmlElement('madeUp')]);
  assert.equal((await ed.closed).reason, 'invalid document');
  assert.equal(await saved(page), '');
}

async function stopServer(server: Server): Promise<void> {
  server.child.kill('SIGTERM');
  assert.deepEqual(await server.exited, { code: 0, signal: null });
}

test('the real server ends while a save hangs: the page is named, nothing of the save remains, and the next server makes it once', async () => {
  const { actor, pageId } = await accountWithPage('stop-hangs');
  let server = await startServer();
  let release: () => Promise<void> = async () => undefined;
  try {
    (await editor(server, actor.userId, pageId)).type('typed before the stop');
    await eventually('taken in', async () => /typed before/.test(await storedYText(superC, pageId)));
    release = await holdLocks([pageId]);
    server.child.kill('SIGTERM');
    await eventually('a save hangs', () => hangs(pageId));
    assert.deepEqual(await server.exited, { code: 1, signal: null });
    assert.ok(server.output().split('\n').some((l) => l.includes(UNSAVED) && l.includes(pageId)));
    assert.equal(await version(pageId), 0);
    await release();
    await eventually('nothing of the old server is left', async () => !(await hangs(pageId)));
    assert.equal(await version(pageId), 0, 'rolled back');

    server = await startServer();
    const back = await editor(server, actor.userId, pageId);
    await eventually('there again', () => /typed before/.test(back.text()));
    back.type('typed after the start');
    await eventually('taken in', async () => /after the start/.test(await storedYText(superC, pageId)));
    await stopServer(server);
    assert.equal((await savedText(superC, pageId)).split('typed before the stop').length, 2, 'once');
    assert.match(await savedText(superC, pageId), /after the start/);
    assert.equal(await version(pageId), 1);
  } finally {
    await release();
    await server.kill();
  }
});

test('an app that closes without having saved a page says so, and still closes its database pool', async () => {
  const [{ page }] = await typedOn(1);
  hooks({ materializeDoc: down });
  const second = buildApp();
  await second.ready();
  const closed = mock.method(appWorkerPrisma, '$disconnect');
  const { setTimeout: start } = globalThis; // one second and not ten, which is time for a second try
  const timer = (run: () => void, ms?: number) => start(run, ms === 10_000 ? 1_000 : ms);
  const clock = mock.method(globalThis, 'setTimeout', timer as typeof setTimeout);
  try {
    await assert.rejects(async () => second.close(), /1 page\(s\) not saved/);
    assert.equal(closed.mock.callCount(), 1);
  } finally {
    clock.mock.restore();
    closed.mock.restore();
  }
  hooks();
  assert.deepEqual(await stop(), { error: null, unsaved: [] });
  assert.match(await saved(page), /typed on page 0/);
});

test('two servers after each other: a mention that waits for its save at the stop is saved, and the person told once', async () => {
  const page = await newPage(app, owner);
  const told = async () =>
    (await superC.query(`SELECT user_id, actor_id FROM notifications WHERE page_id = $1 AND kind = 'doc_mention'`, [page.id])).rows;
  let server = await startServer();
  try {
    const ed = await editor(server, owner.userId, page.id);
    ed.doc.transact(() => {
      const mention = new Y.XmlElement('mention');
      for (const [key, value] of [['kind', 'user'], ['id', others[0].userId], ['label', others[0].name]]) mention.setAttribute(key, value);
      const line = new Y.XmlElement('paragraph');
      line.insert(0, [new Y.XmlText('Ask '), mention]);
      ed.doc.getXmlFragment('default').push([line]);
    });
    await eventually('taken in', async () => /mention/.test(await storedYText(superC, page.id)));
    await endWithRefusedEdit(ed, page);
    await stopServer(server);
    assert.match(await saved(page), new RegExp(others[0].userId));
    assert.deepEqual(await told(), [{ user_id: others[0].userId, actor_id: owner.userId }]);

    server = await startServer();
    (await editor(server, others[1].userId, page.id)).type('and goes on');
    await eventually('taken in', async () => /and goes on/.test(await storedYText(superC, page.id)));
    await stopServer(server);
    assert.match(await saved(page), /Ask .*and goes on/);
    assert.equal((await told()).length, 1);
  } finally {
    await server.kill();
  }
});

test('two servers at once: a save that waits in one of them never overwrites what the other has saved since', async () => {
  const page = await newPage(app, owner);
  const [first, second] = [await startServer(), await startServer()];
  try {
    const ed = await editor(first, owner.userId, page.id);
    ed.type('typed first');
    await eventually('taken in', async () => /typed first/.test(await storedYText(superC, page.id)));
    await endWithRefusedEdit(ed, page);
    (await editor(second, others[0].userId, page.id)).type('typed later');
    await eventually('taken in', async () => /typed later/.test(await storedYText(superC, page.id)));
    await stopServer(second);
    const newest = await saved(page);
    assert.match(newest, /typed first.*typed later/);
    await stopServer(first);
    assert.equal(await saved(page), newest);
  } finally {
    await first.kill();
    await second.kill();
  }
});
