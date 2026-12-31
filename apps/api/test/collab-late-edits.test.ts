// Edits that were too much work for the server at that moment (work-budget.ts), and nobody there any more who could send
// them again (review 2026-12-23): they wait in the room and are taken in when the minute is over. What does not get in by
// then has its text kept in the page history. Nothing an honest person has typed and the server has received is only in the log.

import { test, before, beforeEach, after, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import * as encoding from 'lib0/encoding';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';
import { buildApp } from '../src/app.ts';
import { checkCollabAccess } from '../src/collab/access.ts';
import { lateTextKept } from '../src/collab/late-edits.ts';
import { closeAllCollabRooms, closeSessionCollabSockets, closeUserCollabSockets, flushRoomState, getRoomClientCount, getRoomForTest, invalidateActiveRoom, MSG_AWARENESS, setCollabWriterForTest, type CollabWriterHooks } from '../src/collab/rooms.ts';
import { clearCollabTicketState, collabRefusalCountForTest } from '../src/collab/tickets.ts';
import { EXTRA_WORK_MS, forgetWork, restFromLive, restingFor, useExtraWork } from '../src/collab/work-budget.ts';
import { setSlownessForTest } from '../src/collab/work-limit.ts';
import { closeDatabasePools } from '../src/db.ts';
import { acceptPendingGuestInvite, type Actor, addMember, type App, auth, inviteNewGuest, paragraph as block, registerActor, writeDoc } from './guests-helpers.ts';
import { openSuper, savedText, storedYText, syncFrame } from './helpers/collab-server.ts';
import { eventually, guestsAsStarted, logged, newPage, type Page, paragraph, type Peer, sessionOf, team, rightsAsked } from './helpers/collab-room.ts';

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
beforeEach(() => {
  clearCollabTicketState();
  forgetWork();
  hooks();
});
afterEach(async () => {
  mock.restoreAll();
  setCollabWriterForTest(null);
  setSlownessForTest(null);
  guestsAsStarted();
  await closeAllCollabRooms();
});
after(async () => {
  await app.close();
  await superC.end();
  await closeDatabasePools();
});

/** What waits is looked at every few milliseconds instead of after a minute; the minute is over with forgetWork(). */
const hooks = (more: CollabWriterHooks = {}) => setCollabWriterForTest({ flushBackoffBaseMs: 1, tryLaterMs: 5, ...more });

async function settled(page: Page): Promise<void> {
  for (let seen: unknown = null; ; ) {
    const room = getRoomForTest(page.id) as unknown as { opQueue: Promise<void>; pendingBatch: unknown[] } | undefined;
    if (!room || (seen === room.opQueue && room.pendingBatch.length === 0)) return;
    if (seen === room.opQueue) await new Promise((resolve) => setTimeout(resolve, 5));
    seen = room.opQueue;
    await room.opQueue;
    await new Promise((resolve) => setImmediate(resolve));
  }
}
const stored = (page: Page) => storedYText(superC, page.id);
const times = (text: string, part: string) => text.split(part).length - 1;
/** The versions in the history that hold `words`: who they are by, and their lines. */
async function versionsWith(page: Page, words: string): Promise<Array<{ by: string; lines: string[] }>> {
  const { rows } = await superC.query('SELECT author_user_id, content FROM page_versions WHERE page_id = $1 AND content::text LIKE $2 ORDER BY created_at', [page.id, `%${words}%`]);
  return rows.map((r) => ({ by: r.author_user_id, lines: r.content.content.map((block: any) => (block.content ?? []).map((t: any) => t.text).join('')) }));
}

const LINES = 3_000;
/** Ann has written so many lines where Ben, who was offline, has written as many. Ben is back, and has sent nothing yet. */
async function benIsBack(count = LINES, ids = [2_000_000_000, 4_000_000_000]): Promise<{ page: Page; writer: Peer; back: Peer; send: () => void }> {
  const page = await newPage(app, ann);
  const [online, away] = [new Y.Doc(), new Y.Doc()];
  [online.clientID, away.clientID] = ids; // expensive when who comes back has the higher one
  const writer = await page.join(ann, { doc: online });
  writer.type('first line');
  await settled(page);
  Y.applyUpdate(away, Y.encodeStateAsUpdate(online), 'remote');
  const before = Y.encodeStateVector(away);
  const add = (doc: Y.Doc, name: string) =>
    doc.transact(() => {
      for (let i = 0; i < count; i++) doc.getXmlFragment('default').insert(1, [paragraph(`${name} ${i}.`)]);
    });
  add(online, 'ann');
  await settled(page);
  add(away, 'ben');
  const lines = Y.encodeStateAsUpdate(away, before);
  const back = await page.join(ben);
  await settled(page);
  assert.deepEqual(back.closes, []);
  return { page, writer, back, send: () => back.update(lines) };
}
const allOfBen = (text: string) => Array.from({ length: LINES }, (_, i) => `ben ${i}.`).every((line) => times(text, line) === 1);

/** Somebody new on the page of Ann's workspace, signed in, and how they log out or change their password. */
async function signedIn(): Promise<{ who: Actor; refreshToken: string; logOut: () => Promise<void>; changePassword: () => Promise<void> }> {
  const email = `late-${randomUUID()}@example.com`;
  const password = randomUUID();
  const res = await app.inject({ method: 'POST', url: '/auth/register', payload: { email, password, name: 'Dora' } });
  assert.equal(res.statusCode, 200, res.body);
  const { accessToken, refreshToken, user } = res.json();
  const who: Actor = { userId: user.id, email, name: 'Dora', token: accessToken, workspaceId: null };
  await addMember(app, ann, who, 'editor');
  return {
    who,
    refreshToken,
    logOut: async () => assert.equal((await app.inject({ method: 'POST', url: '/auth/logout', payload: { refreshToken } })).statusCode, 200),
    changePassword: async () => {
      const payload = { currentPassword: password, newPassword: randomUUID() };
      const changed = await app.inject({ method: 'POST', url: '/auth/change-password', headers: auth(accessToken), payload });
      assert.equal(changed.statusCode, 200, changed.body);
    },
  };
}

test('somebody has used up their minute, sends 3,000 lines and closes the tab: they are on the page when the minute is over', async () => {
  const { page, writer, back, send } = await benIsBack();
  useExtraWork(ben.userId, EXTRA_WORK_MS - 1);
  const log = await logged(async () => {
    send();
    back.leave();
    await settled(page);
    assert.ok(restingFor(ben.userId) > 0, 'it was too much');
    assert.equal(times(await stored(page), 'ben '), 0);
    writer.type('typed meanwhile');
    await settled(page);
    assert.match(await stored(page), /typed meanwhile/);
    forgetWork();
    await eventually('the lines are there', async () => (await stored(page)).includes('ben 0.'));
  });
  assert.ok(allOfBen(await stored(page)));
  assert.equal(times(writer.text(), 'ben '), LINES, 'on the screen of who stayed as well');
  assert.deepEqual(log.filter((l) => l.level === 'error'), []);
  assert.deepEqual([writer.closes, collabRefusalCountForTest(page.id, ben.userId)], [[], 0]);
  assert.equal((await versionsWith(page, 'ben 1.')).filter((v) => v.lines.at(-1)!.startsWith('ben')).length, 0, 'nothing extra in the history');
});

test('the same while the tab is still open, and it is closed before the browser has sent the lines again', async () => {
  const { page, back, send } = await benIsBack();
  useExtraWork(ben.userId, EXTRA_WORK_MS - 1);
  send();
  await settled(page);
  assert.deepEqual(back.closes, TOO_MUCH);
  assert.equal(getRoomClientCount(page.id), 1);
  forgetWork();
  await eventually('the lines are there', async () => (await stored(page)).includes('ben 0.'));
  assert.ok(allOfBen(await stored(page)));
});

test('it was too much together with the words of somebody else, which could not be stored: only those are tried again at once', async () => {
  const { page, writer, back, send } = await benIsBack();
  useExtraWork(ben.userId, EXTRA_WORK_MS - 1);
  let fails = 0;
  hooks({ beforeBatchPersist: async () => assert.ok(++fails > 1, 'the database is away') });
  send();
  writer.type('typed meanwhile');
  await eventually('stored', async () => (await stored(page)).includes('typed meanwhile'));
  await settled(page);
  assert.deepEqual([fails, back.closes, waits(page)], [2, TOO_MUCH, [ben.userId]]);
  assert.equal(times(await stored(page), 'ben '), 0, 'their minute is not over');
  forgetWork();
  await eventually('the lines are there', async () => (await stored(page)).includes('ben 0.'));
});

test('words that arrive while their sender has to pause are not thrown away either, also when the page has nobody else', async () => {
  const page = await newPage(app, ann);
  const writer = await page.join(ann);
  await settled(page);
  restFromLive(ann.userId);
  writer.type('typed while pausing');
  writer.leave();
  assert.deepEqual(writer.closes, TOO_MUCH);
  await settled(page);
  assert.equal(times(await stored(page), 'typed while'), 0);
  forgetWork();
  await eventually('stored', async () => (await stored(page)).includes('typed while pausing'));
  await eventually('and on the page', async () => (await savedText(superC, page.id)).includes('typed while pausing'));
});

// 6,000 lines are four times the work of 3,000, and more than one person may have in a minute.
for (const [count, ids] of [[6_000, undefined], [10_000, [1, 2]]] as const) {
  test(`the second try with ${count.toLocaleString('en')} lines is too much as well: the page stays as it is, and the history has the lines, under the name of who typed them`, async () => {
    setSlownessForTest(1); // found out while the machine is busy it can be 4, and then 6,000 lines are not too much
    const { page, writer, back, send } = await benIsBack(count, ids && [...ids]);
    send();
    back.leave();
    await settled(page);
    assert.deepEqual(await versionsWith(page, 'ben 1.'), [], 'not before the second try');
    await flushRoomState(page.id);
    // Another minute is over each time: a try that the machine was too busy for does not count.
    await eventually('kept', async () => {
      forgetWork();
      return (await versionsWith(page, 'ben 1.')).length > 0;
    });
    const [{ by, lines }, ...more] = await versionsWith(page, 'ben 1.');
    assert.deepEqual([by, more.length, lines.length, lines[0]], [ben.userId, 0, 1 + 2 * count, 'first line']);
    assert.ok(lines.slice(-count).every((line, i) => line === `ben ${count - 1 - i}.`), 'the page as it is, and then what was typed, as it would be read');
    assert.equal(times(await stored(page), 'ben '), 0);
    assert.deepEqual(writer.closes, []);
  });
}

test('the server stops before the minute is over: the lines are in the history when it has stopped', async () => {
  const { page, back, send } = await benIsBack();
  useExtraWork(ben.userId, EXTRA_WORK_MS - 1);
  send();
  back.leave();
  await settled(page);
  await closeAllCollabRooms();
  const [{ by, lines }] = await versionsWith(page, 'ben 1.');
  assert.deepEqual([by, lines.filter((l) => l.startsWith('ben ')).length], [ben.userId, LINES]);
});

// From here on the edits are small, and wait because their sender has to pause: what happens to them is the same.

/** `actor` has to pause, and types. The tab is closed at once. */
async function typesWhilePausing(page: Page, actor: Actor, words: string, opts: Parameters<Page['join']>[1] = {}): Promise<Peer> {
  const peer = await page.join(actor, opts);
  await settled(page);
  restFromLive(actor.userId);
  peer.type(words);
  peer.leave();
  return peer;
}
const lost = (log: Array<Record<string, any>>) => log.filter((l) => l.msg === 'collab edits lost').map((l) => [l.level, l.pageId, l.bytes > 0, l.why]);
const call = async (method: 'DELETE' | 'PATCH' | 'POST' | 'PUT', url: string, payload?: object) => {
  const res = await app.inject({ method, url, headers: auth(ann.token), payload });
  assert.ok(res.statusCode < 300, `${method} ${url}: ${res.statusCode} ${res.body}`);
};
const inHistory = async (page: Page, words: string) => (await versionsWith(page, words)).map((v) => v.by);

test('the page is replaced from outside while the words wait: they are in the history, after the page as it is now', async () => {
  const page = await newPage(app, ann);
  await typesWhilePausing(page, ben, 'typed while pausing');
  await writeDoc(app, ann, page.id, block('from outside'));
  await eventually('kept', async () => (await inHistory(page, 'while pausing')).length > 0);
  assert.deepEqual(await versionsWith(page, 'while pausing'), [{ by: ben.userId, lines: ['from outside', 'typed while pausing'] }]);
  assert.match(await savedText(superC, page.id), /from outside/);
  assert.doesNotMatch(await savedText(superC, page.id), /while pausing/);
});

test('somebody has left while the database was away, and then the live session ends because the page is another one now: their words are in the history', async () => {
  const page = await newPage(app, ann);
  const [, peer] = [await page.join(ann), await page.join(ben)];
  await settled(page);
  hooks({ beforeBatchPersist: () => Promise.reject(new Error('connect ECONNREFUSED')), flushBackoffBaseMs: 60_000 });
  peer.type('typed last');
  await eventually('not stored', () => (getRoomForTest(page.id) as any).batchTimer !== null);
  peer.leave();
  invalidateActiveRoom(page.id);
  await eventually('kept', async () => (await inHistory(page, 'typed last')).length > 0);
  assert.deepEqual(await inHistory(page, 'typed last'), [ben.userId]);
});

test('the browser has saved the same words over REST meanwhile: nothing is added to the history; only when all of them are new on the page', async () => {
  const lines = (...texts: string[]) => ({ type: 'doc', content: texts.flatMap((text) => block(text).content) });
  for (const [saved, extra] of [
    [['old line', 'typed twice', 'typed twice', 'typed once'], false],
    [['old line', 'typed twice', 'typed once'], true],
    [['old line', 'typed twice', 'typed twice'], true],
  ] as const) {
    const page = await newPage(app, ann);
    await writeDoc(app, ann, page.id, lines('old line'));
    const peer = await page.join(ben);
    await settled(page);
    restFromLive(ben.userId);
    peer.type((root) => root.push(['typed twice', 'typed twice', 'typed once'].map(paragraph)));
    const log = await logged(async () => {
      await writeDoc(app, ben, page.id, lines(...saved));
      await closeAllCollabRooms();
    });
    assert.equal((await versionsWith(page, 'typed')).filter((v) => v.lines.length > saved.length).length, extra ? 1 : 0, saved.join());
    assert.deepEqual(lost(log), []);
    forgetWork();
  }
});

test('the browser comes back to live editing first, and sends the same words again: they are on the page once, and not in the history', async () => {
  const page = await newPage(app, ann);
  hooks({ tryLaterMs: 60_000 });
  const peer = await page.join(ben);
  await settled(page);
  restFromLive(ben.userId);
  peer.type('typed while pausing');
  assert.deepEqual(peer.closes, TOO_MUCH);
  forgetWork();
  const back = await page.join(ben, { doc: peer.doc });
  back.update(Y.encodeStateAsUpdate(peer.doc));
  await settled(page);
  assert.equal(times(await stored(page), 'while pausing'), 1);
  invalidateActiveRoom(page.id);
  await closeAllCollabRooms();
  assert.deepEqual((await versionsWith(page, 'while pausing')).filter((v) => v.lines.length > 1), []);
});

test('the second try comes by itself when the minute is over, and not sooner', async () => {
  const page = await newPage(app, ann);
  hooks({ tryLaterMs: undefined }); // the minute itself, of which three seconds are left
  const peer = await page.join(ben);
  await settled(page);
  const now = Date.now.bind(Date);
  mock.method(Date, 'now', () => now() - 57_000);
  restFromLive(ben.userId);
  mock.restoreAll();
  peer.type('typed while pausing');
  peer.leave();
  await settled(page);
  assert.equal(times(await stored(page), 'while pausing'), 0);
  assert.ok(restingFor(ben.userId) > 0);
  await eventually('on the page', async () => (await stored(page)).includes('while pausing'));
  assert.equal(restingFor(ben.userId), 0);
});

test('the page gets a new document while the words wait: they are in the history', async () => {
  const page = await newPage(app, ann);
  const writer = await page.join(ann);
  await typesWhilePausing(page, ben, 'typed while pausing');
  const room = getRoomForTest(page.id) as unknown as { cost: object };
  hooks({ beforeBatchPersist: async () => void Object.assign(room.cost, { over: 1e6, copying: 1e6 }) });
  writer.type('makes it slow');
  await eventually('kept', async () => (await inHistory(page, 'while pausing')).length > 0);
  assert.deepEqual(await versionsWith(page, 'while pausing'), [{ by: ben.userId, lines: ['makes it slow', 'typed while pausing'] }]);
});

test('the page is locked while the words wait, and unlocked again before the minute is over: they are on the page', async () => {
  const page = await newPage(app, ann);
  await typesWhilePausing(page, ben, 'typed while pausing');
  await call('PATCH', `/pages/${page.id}`, { locked: true });
  await call('PATCH', `/pages/${page.id}`, { locked: false });
  forgetWork();
  await eventually('stored', async () => (await stored(page)).includes('while pausing'));
});

const VIEWER = { role: 'viewer' };
for (const [what, change, keeps] of [
  ['the page is locked', (p: Page) => call('PATCH', `/pages/${p.id}`, { locked: true }), true],
  ['the page is made private', (p: Page) => call('PATCH', `/pages/${p.id}/move-space`, { visibility: 'private' }), false],
  ['the page is put in the trash', (p: Page) => call('DELETE', `/pages/${p.id}`), false],
  ['the member may only read now', (_: Page, who: Actor) => call('PUT', `/workspaces/${ann.workspaceId}/members/${who.userId}/role`, VIEWER), false],
  ['the page is locked and the member may only read', async (p: Page, who: Actor) => {
    await call('PATCH', `/pages/${p.id}`, { locked: true });
    await call('PUT', `/workspaces/${ann.workspaceId}/members/${who.userId}/role`, VIEWER);
  }, false],
  ['the member is removed', (_: Page, who: Actor) => call('DELETE', `/workspaces/${ann.workspaceId}/members/${who.userId}`), false],
] as Array<[string, (p: Page, who: Actor) => Promise<void>, boolean]>) {
  for (const when of ['before the second try', 'and the server stops']) {
    test(`${what} while the words wait, ${when}: they are not on the page, and ${keeps ? 'kept in the history, like live edits that a lock overtakes' : 'nothing is kept, which is logged'}`, async () => {
      const page = await newPage(app, ann);
      const who = await registerActor(app, 'late');
      await addMember(app, ann, who, 'editor');
      const log = await logged(async () => {
        await typesWhilePausing(page, who, 'typed while pausing');
        await change(page, who);
        if (when === 'before the second try') {
          forgetWork();
          await eventually('decided', () => !(getRoomForTest(page.id) as any)?.later.size);
        }
        await closeAllCollabRooms();
      });
      assert.deepEqual(await inHistory(page, 'while pausing'), keeps ? [who.userId] : []);
      assert.doesNotMatch(await stored(page), /while pausing/);
      assert.doesNotMatch(await savedText(superC, page.id), /while pausing/);
      assert.deepEqual(lost(log).map((l) => l.slice(0, 3)), keeps ? [] : [['error', page.id, true]]);
    });
  }
}

for (const [what, change, keeps] of [
  ['is not a guest any more', (_p: Page, guest: Actor) => call('DELETE', `/workspaces/${ann.workspaceId}/guests/${guest.userId}`), false],
  ['still is one, and the page is locked', (p: Page) => call('PATCH', `/pages/${p.id}`, { locked: true }), true],
  ['may only comment now, and the page is locked', async (p: Page, guest: Actor) => {
    await call('POST', `/pages/${p.id}/guests`, { email: guest.email, role: 'commenter' });
    assert.equal((await acceptPendingGuestInvite(app, guest, p.id)).statusCode, 200);
    await call('PATCH', `/pages/${p.id}`, { locked: true });
  }, false],
] as Array<[string, (p: Page, guest: Actor) => Promise<void>, boolean]>) {
  test(`a guest whose words wait ${what}: ${keeps ? 'they are kept in the history' : 'nothing is kept'}`, async () => {
    process.env.JOTBURY_GUESTS = '1';
    const page = await newPage(app, ann);
    const guest = await inviteNewGuest(app, superC, ann, page.id, 'editor', 'late');
    const log = await logged(async () => {
      await typesWhilePausing(page, guest, 'typed while pausing', { guest: true });
      await change(page, guest);
      await closeAllCollabRooms();
    });
    assert.deepEqual(await inHistory(page, 'while pausing'), keeps ? [guest.userId] : []);
    assert.equal(lost(log).length, keeps ? 0 : 1);
  });
}

for (const [what, sql] of [
  ['the password was changed', `UPDATE users SET password_hash = 'another one' WHERE id = $1`],
  ['the session ended', 'UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1'],
]) {
  test(`${what} while the words waited: nothing is kept`, async () => {
    const page = await newPage(app, ann);
    const who = await registerActor(app, 'late');
    await addMember(app, ann, who, 'editor');
    const { rows } = await superC.query('SELECT session_id FROM refresh_tokens WHERE user_id = $1', [who.userId]);
    closeUserCollabSockets(who.userId, 'credentials changed'); // an earlier change, before this session, says nothing about this one
    const log = await logged(async () => {
      await typesWhilePausing(page, who, 'typed while pausing', { sessionId: rows[0].session_id });
      await superC.query(sql, [who.userId]);
      await closeAllCollabRooms();
    });
    assert.deepEqual(await inHistory(page, 'while pausing'), []);
    assert.deepEqual(lost(log), [['error', page.id, true, 'their sender may not write any more']]);
  });
}

test('somebody is taken out of one workspace, which signs them out everywhere, while their words wait in another one: they are kept there', async () => {
  const page = await newPage(app, ann);
  const { who } = await signedIn();
  await addMember(app, ben, who, 'editor');
  await typesWhilePausing(page, who, 'typed while pausing', { sessionId: sessionOf(who) });
  const out = await app.inject({ method: 'DELETE', url: `/workspaces/${ben.workspaceId}/members/${who.userId}`, headers: auth(ben.token) });
  assert.equal(out.statusCode, 200, out.body);
  await closeAllCollabRooms();
  assert.deepEqual(await inHistory(page, 'while pausing'), [who.userId]);
});

for (const [then, keeps] of [['nothing else happens', false], ['its owner sets a new password', true]] as const) {
  test(`a sign-in token is used twice, which ends every session, and ${then}: what waits is ${keeps ? 'in the history' : 'not kept'}`, async () => {
    const page = await newPage(app, ann);
    const { who, refreshToken } = await signedIn();
    const renew = (token: string) => app.inject({ method: 'POST', url: '/auth/refresh', payload: { refreshToken: token } });
    const log = await logged(async () => {
      await typesWhilePausing(page, who, 'typed while pausing', { sessionId: sessionOf(who) });
      const second = await renew(refreshToken);
      assert.equal((await renew(second.json().refreshToken)).statusCode, 200);
      assert.equal((await renew(refreshToken)).statusCode, 401);
      if (keeps) closeUserCollabSockets(who.userId, 'credentials changed');
      await closeAllCollabRooms();
    });
    assert.deepEqual(await inHistory(page, 'while pausing'), keeps ? [who.userId] : []);
    assert.equal(lost(log).length, keeps ? 0 : 1);
  });
}

test('somebody is refused and logs out: what had arrived by then is in the history, and nothing that comes later', async () => {
  const page = await newPage(app, ann);
  const { who, logOut } = await signedIn();
  const peer = await page.join(who, { sessionId: sessionOf(who) });
  await settled(page);
  restFromLive(who.userId);
  const log = await logged(async () => {
    peer.type('typed while pausing');
    peer.type('and some more');
    assert.deepEqual(waits(page), [who.userId, who.userId]);
    await logOut();
    peer.type('typed after logging out'); // this browser has not taken notice of anything
    assert.deepEqual(waits(page), []);
    forgetWork();
    await closeAllCollabRooms();
  });
  assert.deepEqual(await versionsWith(page, 'typed'), [{ by: who.userId, lines: ['typed while pausing', 'and some more'] }]);
  assert.deepEqual([await stored(page), await savedText(superC, page.id)].filter((text) => /typed|more/.test(text)), []);
  assert.deepEqual(lost(log), []);
});

for (const open of [true, false]) {
  test(`somebody is refused and changes their password, the tab is ${open ? 'open' : 'closed'}: what had arrived by then is in the history, and nothing that comes later`, async () => {
    const page = await newPage(app, ann);
    const { who, changePassword } = await signedIn();
    const [colleague, peer] = [await page.join(ben), await page.join(who, { sessionId: sessionOf(who) })];
    await settled(page);
    restFromLive(who.userId);
    const log = await logged(async () => {
      peer.type('typed while pausing');
      if (!open) peer.leave();
      assert.deepEqual(waits(page), [who.userId]);
      await changePassword();
      peer.type('typed after the change');
      assert.deepEqual(waits(page), []);
      assert.deepEqual(colleague.closes, []);
      forgetWork();
      await closeAllCollabRooms();
    });
    assert.deepEqual(await versionsWith(page, 'typed'), [{ by: who.userId, lines: ['typed while pausing'] }]);
    assert.deepEqual([await stored(page), await savedText(superC, page.id)].filter((text) => /typed/.test(text)), []);
    assert.deepEqual(lost(log), []);
  });
}

for (const [what, sql] of [
  ['may only read', `UPDATE workspace_members SET role = 'viewer' WHERE user_id = $1`],
  ['is not a member any more', 'DELETE FROM workspace_members WHERE user_id = $1'],
  ['is disabled', 'UPDATE users SET disabled_at = now() WHERE id = $1'],
]) {
  test(`somebody changes their password, and by then the account ${what}: nothing is kept`, async () => {
    const page = await newPage(app, ann);
    const { who, changePassword } = await signedIn();
    await typesWhilePausing(page, who, 'typed while pausing', { sessionId: sessionOf(who) });
    hooks({ checkAccess: () => Promise.reject(new Error('connect ECONNREFUSED')) });
    const log = await logged(async () => {
      await changePassword();
      await eventually('asked, without an answer', async () => !(await lateTextKept(page.id)));
      await superC.query(sql, [who.userId]);
      hooks();
      await closeAllCollabRooms();
    });
    assert.deepEqual(await inHistory(page, 'while pausing'), []);
    assert.deepEqual(lost(log), [['error', page.id, true, 'their sender may not write any more']]);
  });
}

test('the answer that the password is another one comes before the server knows who changed it: it waits a moment, and the words are kept', async () => {
  const page = await newPage(app, ann);
  const { who } = await signedIn();
  await typesWhilePausing(page, who, 'typed while pausing', { sessionId: sessionOf(who) });
  await superC.query(`UPDATE users SET password_hash = 'another one' WHERE id = $1`, [who.userId]);
  forgetWork();
  await eventually('found by asking', () => !waits(page).length);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(await inHistory(page, 'while pausing'), []);
  closeUserCollabSockets(who.userId, 'credentials changed');
  await closeAllCollabRooms();
  assert.deepEqual(await inHistory(page, 'while pausing'), [who.userId]);
});

test('somebody logs out while the database is away, and it is back later: their last words are in the history', async () => {
  const page = await newPage(app, ann);
  const { who, logOut } = await signedIn();
  const peer = await page.join(who, { sessionId: sessionOf(who) });
  await settled(page);
  hooks({ beforeBatchPersist: () => Promise.reject(new Error('connect ECONNREFUSED')), checkAccess: () => Promise.reject(new Error('connect ECONNREFUSED')) });
  peer.type('typed last');
  await eventually('not stored', () => (getRoomForTest(page.id) as any).batchTimer !== null);
  await logOut();
  await eventually('asked, without an answer', async () => !(await lateTextKept(page.id)));
  assert.deepEqual(await inHistory(page, 'typed last'), []);
  hooks();
  assert.equal(await lateTextKept(page.id), true);
  assert.deepEqual(await inHistory(page, 'typed last'), [who.userId]);
});

test('the answer that the session is over comes before the server knows that it was a log-out: it waits a moment, and the words are kept', async () => {
  const page = await newPage(app, ann);
  const { who } = await signedIn();
  const session = sessionOf(who);
  await typesWhilePausing(page, who, 'typed while pausing', { sessionId: session });
  await superC.query('UPDATE refresh_tokens SET revoked_at = now(), expires_at = now() WHERE session_id = $1', [session]);
  forgetWork();
  await eventually('found by asking', () => !waits(page).length);
  await new Promise((resolve) => setTimeout(resolve, 300)); // the server has long asked, and waits
  assert.deepEqual(await inHistory(page, 'while pausing'), []);
  closeSessionCollabSockets(session, 'signed out');
  await closeAllCollabRooms();
  assert.deepEqual(await inHistory(page, 'while pausing'), [who.userId]);
});

test('somebody logs out, and the account may not write the page any more: nothing is kept', async () => {
  const page = await newPage(app, ann);
  const { who, logOut } = await signedIn();
  await typesWhilePausing(page, who, 'typed while pausing', { sessionId: sessionOf(who) });
  await superC.query('UPDATE users SET disabled_at = now() WHERE id = $1', [who.userId]);
  const log = await logged(async () => {
    await logOut();
    await closeAllCollabRooms();
  });
  assert.deepEqual(await inHistory(page, 'while pausing'), []);
  assert.deepEqual(lost(log), [['error', page.id, true, 'their sender may not write any more']]);
});

/** What waits on a page: who sent it, and how much. */
const waits = (page: Page) => [...((getRoomForTest(page.id) as any)?.later.keys() ?? [])].map((i) => i.client.userId as string);

test('a browser does not know yet that it has to pause: what it types until then waits as well, and it is told nothing more', async () => {
  const page = await newPage(app, ann);
  const [writer, peer] = [await page.join(ann), await page.join(ben)];
  await settled(page);
  restFromLive(ben.userId);
  peer.type('first');
  peer.type('second');
  const told = peer.control.length;
  const cursors = () => (getRoomForTest(page.id) as any).awareness.getStates().size;
  const before = cursors();
  peer.send(syncFrame((e) => syncProtocol.writeSyncStep1(e, new Y.Doc())));
  const cursor = encoding.createEncoder();
  encoding.writeVarUint(cursor, MSG_AWARENESS);
  encoding.writeVarUint8Array(cursor, new Uint8Array([1, 7, 1, 2, 123, 125]));
  peer.send(encoding.toUint8Array(cursor));
  peer.type('third');
  peer.leave();
  assert.deepEqual([waits(page).length, peer.control.length, peer.closes], [3, told, TOO_MUCH]);
  assert.equal(cursors(), before);
  forgetWork();
  await eventually('stored', async () => (await stored(page)).includes('third'));
  await settled(page); // stored a moment before the others are told
  assert.equal(writer.text(), ['first', 'second', 'third'].map((t) => `<paragraph>${t}</paragraph>`).join(''));
});

test('a browser that sends too much while it has to pause is not listened to any more; what waits already stays', async () => {
  const page = await newPage(app, ann);
  const peer = await page.join(ben);
  await settled(page);
  restFromLive(ben.userId);
  let taken = 0;
  const log = await logged(async () => {
    for (let i = 0; i < 40; i++) peer.type(`line ${i}.`);
    peer.leave();
    taken = waits(page).length;
    forgetWork();
    await eventually('stored', async () => (await stored(page)).includes('line 0.'));
  });
  assert.ok(taken > 20 && taken <= 30, `${taken} updates, of 30 that one connection may send in a second`);
  assert.equal(times(await stored(page), 'line '), taken);
  assert.deepEqual(lost(log), [['error', page.id, true, 'too many messages while their sender had to pause']]);
});

test('forbidden content that waited: when it is tried, the page is closed as always, and nothing of it is kept; what waits of others is', async () => {
  const page = await newPage(app, ann);
  const [reader, bad, good] = [await page.join(ann), await page.join(ben), await page.join(cem)];
  await settled(page);
  restFromLive(ben.userId);
  bad.type((root) => root.push([paragraph('beside it'), new Y.XmlElement('script')]));
  bad.leave();
  restFromLive(cem.userId);
  good.type('typed while pausing');
  good.leave();
  const log = await logged(async () => {
    // Only Ben's minute is over.
    forgetWork();
    restFromLive(cem.userId);
    await eventually('the page is closed', () => reader.closes.length > 0);
    await eventually('kept', async () => (await inHistory(page, 'while pausing')).length > 0);
  });
  assert.deepEqual(await inHistory(page, 'while pausing'), [cem.userId]);
  assert.deepEqual([await inHistory(page, 'beside it'), await inHistory(page, 'script')], [[], []]);
  assert.doesNotMatch(await stored(page), /beside it|script/);
  assert.deepEqual(lost(log).map((l) => l[3]), ['the page was closed because of forbidden content']);
});

test('forbidden content of somebody else that waited for the words, and comes in with them: only that is refused, and the words are on the page', async () => {
  const page = await newPage(app, ann);
  const [reader, bad, peer] = [await page.join(ann), await page.join(cem), await page.join(ben)];
  await settled(page);
  restFromLive(ben.userId);
  peer.type('typed while pausing');
  Y.applyUpdate(bad.doc, Y.encodeStateAsUpdate(peer.doc), 'remote');
  bad.type((root) => root.push([new Y.XmlElement('script')])); // comes after words that the page does not have yet
  await settled(page);
  assert.deepEqual([bad.closes, waits(page)], [[], [ben.userId]]);
  const log = await logged(async () => {
    forgetWork();
    await eventually('the words are there', () => /while pausing/.test(reader.text()));
  });
  await settled(page);
  assert.equal(await stored(page), '<paragraph>typed while pausing</paragraph>');
  assert.deepEqual([reader.closes, bad.closes, lost(log)], [[], [{ code: 4008, reason: 'invalid document' }], []]);
});

test('forbidden content that nobody can be named for, when the words are tried: the page is closed, and their text is in the history', async () => {
  const page = await newPage(app, ann);
  const [reader, peer] = [await page.join(ann), await page.join(ben)];
  await settled(page);
  restFromLive(ben.userId);
  peer.type((root) => root.push([paragraph('typed while pausing'), new Y.XmlElement('script')]));
  peer.leave();
  hooks({ attributionBudget: { maxBytes: 1 } }); // finding out who it was is too much work, as on a very large page
  const log = await logged(async () => {
    forgetWork();
    await eventually('the page is closed', () => reader.closes.length > 0);
    await eventually('kept', async () => (await inHistory(page, 'while pausing')).length > 0);
    await lateTextKept(page.id);
  });
  assert.deepEqual([await inHistory(page, 'while pausing'), await inHistory(page, 'script'), lost(log)], [[ben.userId], [], []]);
  assert.equal(await stored(page), '');
  assert.deepEqual([ann, ben].map((who) => collabRefusalCountForTest(page.id, who.userId)), [0, 0]);
});

for (const named of [true, false]) {
  test(`forbidden content in the same batch as the words of somebody who has left (${named ? 'known who sent it' : 'nobody can be named'}): the words are in the history`, async () => {
    const page = await newPage(app, ann);
    const [reader, bad, peer] = [await page.join(ann), await page.join(cem), await page.join(ben)];
    await settled(page);
    if (!named) hooks({ attributionBudget: { maxBytes: 1 } });
    bad.type((root) => root.push([paragraph('beside it'), new Y.XmlElement('script')]));
    peer.type('typed last');
    reader.type('typed by who is still here');
    bad.leave();
    peer.leave();
    await eventually('the page is closed', () => reader.closes.length > 0);
    await eventually('kept', async () => (await inHistory(page, 'typed last')).length > 0);
    await lateTextKept(page.id);
    assert.deepEqual([await inHistory(page, 'typed last'), await inHistory(page, 'script')], [[ben.userId], []]);
    assert.deepEqual(await inHistory(page, 'still here'), [], 'their browser has it');
    assert.deepEqual(await inHistory(page, 'beside it'), named ? [] : [cem.userId]);
  });
}

test('somebody else sends forbidden content while the words wait: they are in the history', async () => {
  const page = await newPage(app, ann);
  const [bad, peer] = [await page.join(cem), await page.join(ben)];
  await settled(page);
  restFromLive(ben.userId);
  peer.type('typed while pausing');
  peer.leave();
  bad.type((root) => root.push([new Y.XmlElement('script')]));
  await eventually('kept', async () => (await inHistory(page, 'while pausing')).length > 0);
  assert.deepEqual(await inHistory(page, 'while pausing'), [ben.userId]);
});

test('nobody is on the page any more: its room stays until the words are on the page', async () => {
  const page = await newPage(app, ann);
  hooks({ roomIdleCloseMs: 1 });
  await typesWhilePausing(page, ben, 'typed while pausing');
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(waits(page), [ben.userId]);
  forgetWork();
  await eventually('the room is closed', () => getRoomForTest(page.id) === null);
  assert.match(await stored(page), /typed while pausing/);
  assert.match(await savedText(superC, page.id), /typed while pausing/);

  const other = await newPage(app, ann);
  await typesWhilePausing(other, ben, 'typed while pausing');
  await new Promise((resolve) => setTimeout(resolve, 60));
  hooks(); // from now on it looks as seldom as it always does
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual([waits(other), (getRoomForTest(other.id) as any).idleCloseTimer._idleTimeout], [[ben.userId], 30_000]);
});

test('the database is away when the minute is over: it is tried again, and after five minutes the words go into the history', async () => {
  for (const back of [true, false]) {
    const page = await newPage(app, ann);
    const writer = await page.join(ann);
    await typesWhilePausing(page, ben, 'typed while pausing');
    let tries = 0;
    const down = async () => {
      tries += 1;
      throw new Error('database away');
    };
    hooks({ beforeBatchPersist: down, ...(back ? {} : { flushMaxRetryWindowMs: 1 }) });
    const log = await logged(async () => {
      forgetWork();
      if (back) {
        await eventually('tried', () => tries > 2);
        assert.deepEqual(waits(page), [ben.userId]);
        hooks();
        await eventually('stored', async () => (await stored(page)).includes('while pausing'));
      } else {
        await eventually('kept', async () => (await inHistory(page, 'while pausing')).length > 0);
        assert.deepEqual(waits(page), []);
        assert.doesNotMatch(await stored(page), /while pausing/);
      }
    });
    assert.deepEqual([lost(log), writer.closes], [[], []]);
  }
});

test('a try that breaks is logged with the page, and there is another', async () => {
  const page = await newPage(app, ann);
  await typesWhilePausing(page, ben, 'typed while pausing');
  await rightsAsked(page); // with guests on every join is followed by such a question
  hooks({
    afterAccessRevalidation: () => {
      hooks();
      throw new Error('a bug');
    },
  });
  const log = await logged(async () => {
    forgetWork();
    await eventually('stored', async () => (await stored(page)).includes('while pausing'));
  });
  assert.deepEqual(log.filter((l) => l.level === 'error').map((l) => [l.msg, l.pageId, l.error]), [['collab edit batch failed', page.id, 'Error: a bug']]);
});

test('the page is locked, and then the session ends: nothing is tried, and nothing kept', async () => {
  const page = await newPage(app, ann);
  const { who } = await signedIn();
  await typesWhilePausing(page, who, 'typed while pausing', { sessionId: sessionOf(who) });
  await call('PATCH', `/pages/${page.id}`, { locked: true });
  await eventually('noticed', () => waits(page).length === 1 && !(getRoomForTest(page.id) as any).leavers.values().next().value.canWrite);
  await superC.query('UPDATE refresh_tokens SET revoked_at = now(), expires_at = now() WHERE session_id = $1', [sessionOf(who)]);
  const log = await logged(async () => {
    forgetWork();
    await eventually('found by asking', () => waits(page).length === 0);
    await closeAllCollabRooms();
  });
  assert.deepEqual(await inHistory(page, 'while pausing'), []);
  assert.deepEqual(lost(log), [['error', page.id, true, 'their sender may not write any more']]);
});

test('the database cannot say whether they may still write: it is asked again', async () => {
  const page = await newPage(app, ann);
  await typesWhilePausing(page, ben, 'typed while pausing');
  let asked = 0;
  hooks({
    checkAccess: async (userId, pageId) => {
      if ((asked += 1) < 3) throw new Error('database away');
      return checkCollabAccess(userId, pageId);
    },
  });
  forgetWork();
  await eventually('stored', async () => (await stored(page)).includes('while pausing'));
  assert.ok(asked >= 3);
  assert.deepEqual((await versionsWith(page, 'while pausing')).filter((v) => v.lines.length > 1), [], 'and not in the history as well');
});

test('one person, three pages: the minute counts for all of them together, and each gets its lines in the end', async () => {
  const pages = [await benIsBack(), await benIsBack(), await benIsBack()];
  useExtraWork(ben.userId, EXTRA_WORK_MS - 1);
  for (const { send, back } of pages) {
    send();
    back.leave();
  }
  for (const { page } of pages) await settled(page);
  assert.deepEqual(pages.map(({ page }) => waits(page).length), [1, 1, 1]);
  for (const over = Date.now() + 15_000; Date.now() < over && pages.some(({ page }) => waits(page).length > 0); ) {
    forgetWork(); // a minute later
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  for (const { page } of pages) assert.ok(allOfBen(await stored(page)));
});

test('too much waits, of one person or of all: the words go into the history at once', async () => {
  const words = 'typed while pausing, '.repeat(10); // 0.2 kB, 0.3 kB with what is around it
  for (const [laterBytes, second, kept] of [
    [{ person: 400, all: 10_000 }, ben, true],
    [{ person: 400, all: 10_000 }, cem, false],
    [{ person: 10_000, all: 400 }, cem, true],
  ] as const) {
    const [one, two] = [await newPage(app, ann), await newPage(app, ann)];
    hooks({ laterBytes });
    await typesWhilePausing(one, ben, words);
    forgetWork();
    hooks({ laterBytes, tryLaterMs: 60_000 });
    restFromLive(ben.userId);
    await typesWhilePausing(two, second, words);
    if (kept) await eventually('kept', async () => (await inHistory(two, 'while pausing')).length > 0);
    assert.deepEqual([waits(one).length, waits(two).length], [1, kept ? 0 : 1], JSON.stringify(laterBytes));
    assert.equal((getRoomForTest(two.id) as any).leavers.size, kept ? 0 : 1);
    await closeAllCollabRooms();
    forgetWork();
  }
});
