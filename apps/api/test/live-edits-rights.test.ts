// Somebody types on a page, others see it, and before the page is saved the right to write it goes: the page is locked,
// the person is removed. What was accepted before that is kept and is in nobody's way; what arrives afterwards is refused.
// (Review 2026-12-22: on a locked page every write from outside got a 503, and where only the typist had ever written the
// page, the next save of the owner removed the words without a trace.)

import { test, before, after, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import * as Y from 'yjs';
import { buildApp } from '../src/app.ts';
import { closeAllCollabRooms, flushRoomState, getRoomForTest, invalidateActiveRoom, readLiveState, recheckPageCollabClients, setCollabWriterForTest } from '../src/collab/rooms.ts';
import { materializeDocBlock } from '../src/blocks/service.ts';
import { checkCollabAccess } from '../src/collab/access.ts';
import { dropPendingInvalidations, flushCollabRoom, flushPendingInvalidations, guardLiveEdits, registerLiveStateReader, replacementEnd, savingLiveEditsFirst } from '../src/collab/invalidate.ts';
import { clearCollabTicketState } from '../src/collab/tickets.ts';
import { closeDatabasePools } from '../src/db.ts';
import { type Actor, addMember, type App, auth, paragraph, registerActor, shareWithGuest, writeDoc } from './guests-helpers.ts';
import { openSuper } from './helpers/collab-server.ts';
import { eventually, pageById, paragraph as yParagraph, type Peer } from './helpers/collab-room.ts';

let app: App;
let superC: pg.Client;
let owner: Actor;
let words = 0;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  superC = await openSuper();
  app = buildApp();
  owner = await registerActor(app, 'rights-owner');
  process.env.JOTBURY_INSTANCE_ADMINS = owner.email;
});

afterEach(async () => {
  setCollabWriterForTest(null);
  clearCollabTicketState();
  await closeAllCollabRooms();
});

after(async () => {
  delete process.env.JOTBURY_INSTANCE_ADMINS;
  await app.close();
  await superC.end();
  await closeDatabasePools();
});

async function call(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: object, actor = owner): Promise<{ status: number; body: string }> {
  const res = await app.inject({ method, url, headers: auth(actor.token), ...(payload ? { payload } : {}) });
  return { status: res.statusCode, body: res.body };
}

async function ok(method: 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: object): Promise<any> {
  const res = await call(method, url, payload);
  assert.ok(res.status < 300, `${method} ${url}: ${res.status} ${res.body}`);
  return res.body ? JSON.parse(res.body) : null;
}

const teamspace = async (members: Actor[]): Promise<string> => {
  const { id } = await ok('POST', `/workspaces/${owner.workspaceId}/teamspaces`, { name: `T${(words += 1)}` });
  for (const m of members) await ok('POST', `/teamspaces/${id}/members`, { userId: m.userId, role: 'editor' });
  return id;
};

interface Page {
  id: string;
  block: string;
  team: string;
  typist: Actor;
  join: ReturnType<typeof pageById>['join'];
  /** On the page; `sees` is an editor as well. */
  types: Peer;
  sees: Peer;
}

/** A page last written by `writer`, with two editors on it. */
async function pageOf(writer: 'owner' | 'typist', inTeamspace = false): Promise<Page> {
  const [typist, watcher] = [await registerActor(app, 'typist'), await registerActor(app, 'watcher')];
  for (const m of [typist, watcher]) await addMember(app, owner, m, 'editor');
  const team = inTeamspace ? await teamspace([typist, watcher]) : '';
  const by = writer === 'owner' ? owner : typist;
  const res = await call('POST', `/workspaces/${owner.workspaceId}/pages`, { title: 'Rights', ...(team ? { visibility: 'teamspace', teamspaceId: team } : { visibility: 'workspace' }) }, by);
  assert.equal(res.status, 200, res.body);
  const { id } = JSON.parse(res.body) as { id: string };
  const block = (await writeDoc(app, by, id, paragraph('before'))).id;
  // Written a while ago: live words are joined to an entry of the last five minutes, whoever wrote that one.
  await superC.query(`UPDATE page_versions SET created_at = created_at - interval '10 minutes' WHERE page_id = $1`, [id]);
  const { join } = pageById(id, owner.workspaceId!);
  return { id, block, team, typist, join, types: await join(typist), sees: await join(watcher) };
}

/** Types a word; done when it is on the other screen. */
async function typed(p: Page, by: Peer = p.types): Promise<string> {
  const word = `word${(words += 1)}x`;
  by.type(word);
  await eventually('the word is on the other screen', () => p.sees.text().includes(word));
  return word;
}

const documentOf = async (p: Page) => (await superC.query(`SELECT content, version FROM blocks WHERE id = $1`, [p.block])).rows[0] as { content: string; version: number };
const entriesWith = async (p: Page, word: string) =>
  (await superC.query(`SELECT author_user_id FROM page_versions WHERE page_id = $1 AND content::text LIKE $2`, [p.id, `%${word}%`])).rows.map((r: { author_user_id: string | null }) => r.author_user_id);
const save = (p: Page, text = 'from the owner') => call('PATCH', `/blocks/${p.block}`, { content: JSON.stringify(paragraph(text)), force: true });

const changes: Record<string, { team?: true; change: (p: Page) => Promise<unknown> }> = {
  'the page is locked': { change: (p) => ok('PATCH', `/pages/${p.id}`, { locked: true }) },
  'the page is made private': { change: (p) => ok('PATCH', `/pages/${p.id}/move-space`, { visibility: 'private' }) },
  'the page is moved to a teamspace of others': { change: async (p) => ok('PATCH', `/pages/${p.id}/move-space`, { visibility: 'teamspace', teamspaceId: await teamspace([]) }) },
  'the member is removed': { change: (p) => ok('DELETE', `/workspaces/${owner.workspaceId}/members/${p.typist.userId}`) },
  'the member becomes a viewer': { change: (p) => ok('PUT', `/workspaces/${owner.workspaceId}/members/${p.typist.userId}/role`, { role: 'viewer' }) },
  'the account is disabled': { change: (p) => ok('POST', `/admin/accounts/${p.typist.userId}/disable`, {}) },
  'the member is removed from the teamspace': { team: true, change: (p) => ok('DELETE', `/teamspaces/${p.team}/members/${p.typist.userId}`) },
  'the member becomes a viewer in the teamspace': { team: true, change: (p) => ok('PATCH', `/teamspaces/${p.team}/members/${p.typist.userId}`, { role: 'viewer' }) },
};

for (const writer of ['typist', 'owner'] as const) {
  for (const [name, { team, change }] of Object.entries(changes)) {
    // The page the owner made private is the owner's; for a page of the typist only its creator can do that.
    if (writer === 'typist' && name === 'the page is made private') continue;
    test(`${name} just after a word was typed (last written by the ${writer}): the word is kept, the owner can save, later words are refused`, async () => {
      const p = await pageOf(writer, team);
      const word = await typed(p);
      const { version } = await documentOf(p);
      await change(p);
      p.types.type('too late');
      const res = await save(p);
      assert.equal(res.status, 200, res.body);
      assert.ok((await documentOf(p)).version > version);
      const authors = await entriesWith(p, word);
      assert.ok(authors.length > 0, 'the word is in the history');
      if (writer === 'typist' || name === 'the page is locked') assert.ok(authors.includes(p.typist.userId), 'with its author');
      assert.equal((await save(p, 'once more')).status, 200);
      assert.deepEqual(await entriesWith(p, 'too late'), []);
      assert.doesNotMatch(p.sees.text(), /too late/);
    });
  }
}

/** What the browser was told last: may the person only read? */
const readOnlyFor = (peer: Peer) => peer.control.filter((m) => m.type === 'readOnly').at(-1)?.readOnly as boolean | undefined;

const locked = async (p: Page) => (await superC.query(`SELECT locked FROM pages WHERE id = $1`, [p.id])).rows[0].locked as boolean;

/** While `during` runs, nothing can be written to the audit log: what does that last in its transaction is held there. */
async function auditHeld(during: () => Promise<void>): Promise<void> {
  await superC.query('BEGIN');
  await superC.query('LOCK TABLE audit_log IN SHARE ROW EXCLUSIVE MODE');
  try {
    await during();
  } finally {
    await superC.query('COMMIT');
  }
}

test('locking a page saves what was typed first, as its author; what is typed while it is being locked is refused, and the session goes on', async () => {
  const p = await pageOf('typist');
  const word = await typed(p);
  let locking: Promise<unknown> | undefined;
  await auditHeld(async () => {
    locking = ok('PATCH', `/pages/${p.id}`, { locked: true });
    await eventually('the page is being locked', () => replacementEnd(p.id) !== undefined);
    p.types.type('too late');
    await sleep(150);
    assert.doesNotMatch(p.sees.text(), /too late/);
  });
  await locking;
  assert.equal(await locked(p), true);
  assert.match((await documentOf(p)).content, new RegExp(word));
  assert.deepEqual(await entriesWith(p, word), [p.typist.userId]);
  await eventually('both are told', () => [p.types, p.sees].every(readOnlyFor));
  assert.deepEqual([p.types.closes, p.sees.closes], [[], []]);
  p.sees.type('too late');
  await sleep(150);
  assert.deepEqual(await entriesWith(p, 'too late'), []);
  assert.doesNotMatch((await documentOf(p)).content, /too late/);
});

test('live edits that cannot be saved: the page is not locked, and the answer says so', async () => {
  const p = await pageOf('owner');
  const word = await typed(p);
  const down = () => Promise.reject(new Error('database down'));
  setCollabWriterForTest({ materializeDoc: down });
  assert.equal((await call('PATCH', `/pages/${p.id}`, { locked: true })).status, 503);
  assert.equal(await locked(p), false);
  setCollabWriterForTest(null);
  await ok('PATCH', `/pages/${p.id}`, { locked: true });
  assert.match((await documentOf(p)).content, new RegExp(word));
});

test('the server was killed before the last words were written, and the page was locked then: who may write it saves them by opening or saving it', async () => {
  for (const comes of ['reads', 'saves'] as const) {
    const p = await pageOf('typist');
    const word = await typed(p);
    invalidateActiveRoom(p.id); // what a kill leaves: the stored live state
    await superC.query(`UPDATE pages SET locked = true WHERE id = $1`, [p.id]);
    const reader = await p.join(p.typist, { canWrite: false });
    await eventually('the reader has the word', () => reader.text().includes(word));
    await assert.rejects(flushRoomState(p.id));
    // An editor may not write a locked page: neither the words nor anything else.
    assert.equal((await call('PATCH', `/blocks/${p.block}`, { content: '{}', force: true }, p.typist)).status, 403);
    assert.doesNotMatch((await documentOf(p)).content, new RegExp(word));
    if (comes === 'reads') {
      assert.ok((await call('GET', `/pages/${p.id}/blocks`)).body.includes(word));
      assert.match((await documentOf(p)).content, new RegExp(word));
      assert.deepEqual(reader.closes, []);
    } else assert.equal((await save(p)).status, 200);
    assert.equal((await entriesWith(p, word)).length, 1);
  }
});

test('an owner types on a locked page: it is saved without anybody asking for it', async () => {
  const p = await pageOf('typist');
  await ok('PATCH', `/pages/${p.id}`, { locked: true });
  const word = await typed(p, await p.join(owner));
  await flushRoomState(p.id);
  assert.match((await documentOf(p)).content, new RegExp(word));
  assert.deepEqual(await entriesWith(p, word), [owner.userId]);
});

test('words wait to be saved after their session was refused, and their author is removed: the word is kept, with its author', async () => {
  const p = await pageOf('typist');
  const word = await typed(p);
  p.sees.type((root) => root.push([new Y.XmlElement('script')]));
  await eventually('the session has ended', () => getRoomForTest(p.id) === null);
  await changes['the member is removed'].change(p);
  assert.equal((await save(p)).status, 200);
  assert.ok((await entriesWith(p, word)).includes(p.typist.userId));
});

test('a page in the trash is not written', async () => {
  const p = await pageOf('typist');
  const word = await typed(p);
  await superC.query(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [p.id]);
  const before = await documentOf(p);
  await assert.rejects(flushRoomState(p.id, owner.userId));
  assert.deepEqual(await entriesWith(p, word), [], 'and it is not taken for a locked one');
  assert.deepEqual(await documentOf(p), before);
});

/** Holds the next batch just before it is stored. */
function heldBatch(): { reached: Promise<void>; release: () => void } {
  let reach!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((resolve) => (reach = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  setCollabWriterForTest({
    beforeBatchPersist: () => {
      reach();
      return released;
    },
  });
  return { reached, release };
}

const ENDS = ['the member is removed', 'the member becomes a viewer', 'the account is disabled', 'the member is removed from the teamspace', 'the member becomes a viewer in the teamspace', 'the guest is removed'];

for (const name of ENDS) {
  test(`${name}, and the next batch holds words from before and after that, and somebody else's: only the other one's are taken in`, async () => {
    const isGuest = name === 'the guest is removed';
    if (isGuest) process.env.JOTBURY_GUESTS = '1';
    try {
      const p = await pageOf('typist', changes[name]?.team);
      let change = () => changes[name]?.change(p);
      if (isGuest) {
        const guest = await registerActor(app, 'guest');
        const shared = await shareWithGuest(app, owner, p.id, guest, 'editor');
        assert.equal(shared.statusCode, 200, shared.body);
        const { join } = p;
        [p.typist, p.types, p.sees] = [guest, await join(guest, { guest: true }), await join(p.sees.actor)];
        change = () => ok('DELETE', `/workspaces/${owner.workspaceId}/guests/${guest.userId}`);
      }
      const accepted = await typed(p);
      const { reached, release } = heldBatch();
      p.sees.type('being stored');
      await reached;
      p.types.type('sent before');
      await change();
      p.types.type('sent after');
      p.sees.type('of the other one');
      release();
      setCollabWriterForTest(null);
      // Whoever may still read the page stays, unless a word of theirs is looked at before the answer about them is here.
      const stays = () => name.includes('a viewer') && p.types.closes.length === 0 && readOnlyFor(p.types) === true;
      await eventually('the typist is told', () => p.types.closes.length > 0 || stays());
      assert.ok(stays() || [4003, 1013].includes(p.types.closes[0].code!), JSON.stringify(p.types.closes));
      while (readLiveState(p.id) !== 'saved') await flushRoomState(p.id);
      const { content } = await documentOf(p);
      for (const kept of [accepted, 'being stored', 'of the other one']) assert.ok(content.includes(kept), `${kept} in ${content}`);
      for (const refused of ['sent before', 'sent after']) { // both were stored nowhere when the right ended
        assert.ok(!(content + p.sees.text()).includes(refused), refused);
        assert.deepEqual(await entriesWith(p, refused), [], refused);
      }
      assert.deepEqual(p.sees.closes, []);
      assert.ok((await entriesWith(p, accepted)).length > 0);
    } finally {
      delete process.env.JOTBURY_GUESTS;
    }
  });
}

/** Everything the server has of a page: the document, the history, the live state and what others see. */
async function everywhere(p: Page): Promise<string> {
  const entries = (await superC.query(`SELECT content::text AS c FROM page_versions WHERE page_id = $1`, [p.id])).rows.map((r: { c: string }) => r.c);
  const stored = new Y.Doc();
  for (const { state } of (await superC.query(`SELECT state FROM page_ydocs WHERE page_id = $1`, [p.id])).rows) Y.applyUpdate(stored, new Uint8Array(state));
  return [(await documentOf(p)).content, ...entries, stored.getXmlFragment('default').toString(), p.sees.text()].join(' ');
}

test('many people on a page, and one of them types on while it is being locked: nothing sent after the lock is taken in, whoever joined when', async () => {
  const p = await pageOf('owner');
  for (let i = 0; i < 12; i++) await p.join(p.sees.actor);
  const last = await registerActor(app, 'last');
  await addMember(app, owner, last, 'editor');
  const types = await p.join(last);
  // A database that is a little way off.
  setCollabWriterForTest({ checkAccess: async (userId, pageId) => (await sleep(50), checkCollabAccess(userId, pageId)) });
  const sent: string[] = [];
  const timer = setInterval(() => {
    sent.push(`sent${(words += 1)}x`);
    types.type(sent.at(-1)!);
  }, 40); // the server disconnects who sends more than 30 messages in a second
  try {
    await eventually('others see it', () => p.sees.text().includes('sent'));
    const locking = ok('PATCH', `/pages/${p.id}`, { locked: true });
    while (!(await locked(p))) await sleep(1);
    const before = sent.length;
    await locking;
    const shown = sent.filter((w) => p.sees.text().includes(w));
    await sleep(50);
    clearInterval(timer);
    assert.ok(sent.length > before + 1, 'typed on after the lock');
    assert.ok((await call('GET', `/pages/${p.id}/blocks`)).status === 200);
    const all = await everywhere(p);
    assert.deepEqual(sent.slice(before).filter((w) => all.includes(w)), [], 'sent after the lock');
    assert.ok(shown.length > 0);
    for (const w of shown) assert.ok((await entriesWith(p, w)).includes(last.userId), `${w} is kept, with its author`);
    assert.deepEqual(p.sees.control.filter((m) => m.type === 'readOnly').at(-1), { type: 'readOnly', readOnly: true });
  } finally {
    clearInterval(timer);
  }
});

test('the question about one person gets no answer: everybody else is asked, on the other pages as well, and the change is answered', async () => {
  for (const name of ['the page is locked', 'the page is moved to a teamspace of others']) {
    const p = await pageOf('owner');
    const child = JSON.parse((await call('POST', `/workspaces/${owner.workspaceId}/pages`, { title: 'Child', parentId: p.id })).body) as { id: string };
    const onChild = await pageById(child.id, owner.workspaceId!).join(p.sees.actor);
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    let asked = 0;
    setCollabWriterForTest({
      checkAccess: async (userId, pageId) => {
        if (userId === p.typist.userId) {
          asked ||= Date.now();
          await answered;
        }
        return checkCollabAccess(userId, pageId);
      },
    });
    const changing = changes[name].change(p);
    if (name === 'the page is locked') {
      await changing;
      assert.equal(p.sees.control.at(-1)!.readOnly, true);
    } else {
      await eventually('the one on the subpage is told', () => onChild.closes.length > 0);
      assert.ok(Date.now() - asked < 1_500, 'while the question on the first page still waits');
      await changing;
      assert.deepEqual([p.sees, onChild].map((c) => c.closes[0]?.code), [4003, 4003]);
    }
    assert.ok(Date.now() - asked < 10_000, `took ${Date.now() - asked} ms`);
    assert.deepEqual(p.types.closes, []);
    p.types.type('sent after');
    answer();
    await eventually('the last one is told', () => (name === 'the page is locked' ? readOnlyFor(p.types) === true : p.types.closes.length > 0));
    await eventually('what was sent is dealt with', () => readLiveState(p.id) !== 'arriving');
    assert.doesNotMatch(await everywhere(p), /sent after/);
    setCollabWriterForTest(null);
  }
});

test('the answer about a sender comes late, when the same question has been asked again: the first answer is not taken for a yes', async () => {
  const p = await pageOf('owner');
  for (let i = 0; i < 4; i++) await p.join(p.sees.actor);
  const last = await registerActor(app, 'last');
  await addMember(app, owner, last, 'editor');
  const types = await p.join(last);
  /** The questions that wait for an answer, in the order they were asked. */
  const questions: Array<{ userId: string; answer: () => void }> = [];
  const ask = (userId: string) => new Promise<void>((answer) => questions.push({ userId, answer }));
  setCollabWriterForTest({ checkAccess: async (userId, pageId) => (await ask(userId), checkCollabAccess(userId, pageId)) });
  const about = () => questions.filter((q) => q.userId === last.userId);
  const locking = ok('PATCH', `/pages/${p.id}`, { locked: true });
  await eventually('the first ones are asked about', () => questions.length > 0);
  types.type('sent after');
  await eventually('its batch asks about the sender', () => about().length === 1);
  for (const q of questions) if (q !== about()[0]) q.answer();
  await eventually('and then the lock does', () => about().length === 2);
  about()[0].answer();
  await eventually('asked again', () => about().length === 3 || p.sees.text().includes('sent after'));
  setCollabWriterForTest(null);
  for (const q of questions) q.answer();
  await locking;
  await eventually('the sender is told', () => readOnlyFor(types) === true);
  await eventually('what was sent is dealt with', () => readLiveState(p.id) !== 'arriving');
  assert.doesNotMatch(await everywhere(p), /sent after/);
});

test('no question is answered for long: nothing is taken in from anybody until then, and whoever still has the right stays', async () => {
  const p = await pageOf('owner');
  for (let i = 0; i < 4; i++) await p.join(p.sees.actor);
  const last = await p.join(p.sees.actor); // with five at a time, the question about the last one is not even asked
  await sleep(1);
  await eventually('what everybody sent on joining is dealt with', () => readLiveState(p.id) === 'saved');
  let answer!: () => void;
  const answered = new Promise<void>((resolve) => (answer = resolve));
  setCollabWriterForTest({ checkAccess: async (userId, pageId) => (await answered, checkCollabAccess(userId, pageId)) });
  await recheckPageCollabClients(p.id); // as after every change of rights
  last.type('sent meanwhile');
  await sleep(300);
  assert.doesNotMatch(await everywhere(p), /sent meanwhile/);
  answer();
  await eventually('the word is taken in', () => p.sees.text().includes('sent meanwhile'));
  for (const c of [p.types, p.sees, last]) {
    assert.deepEqual(c.closes, []);
    assert.ok(!c.control.some((m) => m.type === 'readOnly'));
  }
});

/** Typed, and still in the browser: it sends what is typed every 75 ms. */
function typedNotSent(by: Peer, word = `word${(words += 1)}x`): string {
  by.doc.transact(() => by.doc.getXmlFragment('default').push([yParagraph(word)]), 'remote');
  return word;
}

/** From now on the server's messages reach this browser as `line` lets them. */
function onLine(peer: Peer, line: (deliver: () => void) => void): void {
  const { send } = peer.socket;
  peer.socket.send = (data) => line(() => send(data));
}

const lock = (p: Page) => call('PATCH', `/pages/${p.id}`, { locked: true });

for (const ms of [0, 50, 150, 400]) {
  test(`the last letters are still in the browser when the page is locked, on a line ${ms} ms slow: they are on the page at once, in nobody else's name, and only once`, async () => {
    const p = await pageOf('owner');
    onLine(p.types, (deliver) => void (ms ? setTimeout(deliver, ms) : deliver()));
    const word = typedNotSent(p.types);
    const started = Date.now();
    const res = await lock(p);
    assert.equal(res.status, 200, res.body);
    assert.ok(Date.now() - started >= ms);
    assert.equal((await documentOf(p)).content.split(word).length, 2, 'on the locked page');
    assert.equal(p.sees.text().split(word).length, 2);
    const typedLater = typedNotSent(p.types);
    p.types.update(Y.encodeStateAsUpdate(p.types.doc)); // the browser's own message comes after the lock
    assert.equal((await save(p)).status, 200);
    assert.ok((await entriesWith(p, word)).includes(p.typist.userId));
    assert.doesNotMatch(await everywhere(p), new RegExp(typedLater));
  });
}

/** Is a write from outside holding what arrives on the page? */
const held = (p: Page) => replacementEnd(p.id) !== undefined;

/** What has arrived and has not had its turn yet, and whether something has its turn. */
const inQueue = (p: Page) => getRoomForTest(p.id) as never as { pendingBatch: unknown[]; batchRunning: boolean };

/** The typist types on: during every save another word arrives and is next in the page's queue. `during` runs first.
 *  It is there at once, or never: one who may only read by then, or is to send everything again, is not waited for. */
async function typingOn(p: Page, during: (save: number) => unknown = () => undefined): Promise<{ sent: string[]; saves: () => number }> {
  const sent: string[] = [];
  const typeOn = () => {
    sent.push(`word${(words += 1)}x`);
    p.types.type(sent.at(-1)!);
  };
  typeOn();
  await eventually('others see it', () => p.sees.text().includes(sent[0]));
  let saves = 0;
  setCollabWriterForTest({
    materializeDoc: async (author, pageId, content, version) => {
      await during((saves += 1));
      typeOn();
      return materializeDocBlock(author, pageId, content, version);
    },
  });
  return { sent, saves: () => saves };
}

/** What others see on the page's screen, of these words. */
const seen = (p: Page, sent: string[]) => sent.filter((w) => p.sees.text().includes(w));

test('somebody types on while the last words are saved before a lock: what others see of it is on the locked page', async () => {
  const p = await pageOf('owner');
  const { sent, saves } = await typingOn(p);
  const res = await lock(p);
  assert.equal(res.status, 200, res.body);
  await eventually('what was sent is dealt with', () => readLiveState(p.id) !== 'arriving');
  const { content } = await documentOf(p);
  assert.ok(saves() >= 2, `${saves()} saves`);
  assert.deepEqual(seen(p, sent).filter((w) => !content.includes(w)), [], 'seen by others, and not on the locked page');
  assert.ok(sent.slice(0, saves()).every((w) => content.includes(w)), 'what came before the last save is on it');
});

/** A write from outside that has to save twice because of the typist, holds the page, and then does `then`. */
function holding(p: Page, then: () => Promise<unknown>): Promise<unknown> {
  let runs = 0;
  return savingLiveEditsFirst(async () => {
    if ((runs += 1) === 3) return then();
    const tx = {};
    guardLiveEdits(tx, p.id); // the typist's last word is not saved yet, so this ends the run
    dropPendingInvalidations(tx);
    assert.fail(`run ${runs} found nothing to save`);
  });
}

const FAILED: Record<string, (p: Page) => Promise<void>> = {
  'the lock is refused': async (p) => {
    const role = (to: string) => superC.query(`UPDATE workspace_members SET role = $1 WHERE workspace_id = $2 AND user_id = $3`, [to, owner.workspaceId, owner.userId]);
    const before = (await superC.query(`SELECT role FROM workspace_members WHERE workspace_id = $1 AND user_id = $2`, [owner.workspaceId, owner.userId])).rows[0].role as string;
    const { saves } = await typingOn(p, (save) => (save === 2 ? role('viewer') : undefined));
    try {
      assert.equal((await lock(p)).status, 403);
    } finally {
      await role(before);
    }
    assert.equal(saves(), 2);
  },
  'the last words cannot be saved': async (p) => {
    await typingOn(p, (save) => (save === 2 ? Promise.reject(new Error('killed')) : undefined));
    assert.equal((await lock(p)).status, 503);
  },
  'the database fails': async (p) => {
    await typingOn(p);
    await assert.rejects(
      holding(p, () => {
        assert.ok(held(p));
        throw new Error('connection lost');
      }),
      /connection lost/,
    );
  },
  'whoever locks it hangs up meanwhile': async (p) => {
    const url = await app.listen({ port: 0, host: '127.0.0.1' });
    const request = new AbortController();
    const { saves } = await typingOn(p, (save) => (save === 2 ? request.abort() : undefined));
    const headers = { ...auth(owner.token), 'content-type': 'application/json' };
    await assert.rejects(fetch(`${url}/pages/${p.id}`, { method: 'PATCH', headers, body: '{"locked":true}', signal: request.signal }), /abort/);
    await eventually('the page is locked all the same, and the typist is told', () => readOnlyFor(p.types) === true);
    assert.equal(saves(), 2);
    assert.ok(await locked(p));
    // Else the typist is told to send everything again, and that takes a new connection.
    await eventually('what was sent is dealt with', () => readLiveState(p.id) !== 'arriving');
    await ok('PATCH', `/pages/${p.id}`, { locked: false });
    await recheckPageCollabClients(p.id); // the typist may write again at once, not at the next recheck
  },
};

for (const [name, lockIt] of Object.entries(FAILED)) {
  test(`a page is held for a lock, and ${name}: nothing holds it any more, and typing goes on`, async () => {
    const p = await pageOf('owner');
    await lockIt(p);
    setCollabWriterForTest(null);
    assert.equal(held(p), false);
    const word = await typed(p);
    while (readLiveState(p.id) !== 'saved') await flushRoomState(p.id);
    assert.ok((await documentOf(p)).content.includes(word));
  });
}

test('a save that no lock waits for holds nothing: what arrives during it is taken in', async () => {
  const p = await pageOf('owner');
  const { sent, saves } = await typingOn(p, () => assert.equal(held(p), false));
  for (const save of [flushRoomState, flushCollabRoom]) {
    const before = saves();
    const last = sent.length;
    await save(p.id, owner.userId);
    assert.equal(held(p), false);
    assert.ok(saves() > before);
    await eventually('the word that came during the save is on the other screen', () => p.sees.text().includes(sent[last]));
  }
});

test('a save tells its caller that it is done before the word that came during it has its turn', async () => {
  const p = await pageOf('owner');
  await typingOn(p);
  const told: unknown[] = [];
  await flushRoomState(p.id, owner.userId, () => {
    const { pendingBatch, batchRunning } = inQueue(p);
    told.push([pendingBatch.length, batchRunning]);
  });
  assert.deepEqual(told[0], [1, false]);
});

test('the save tells its caller that it is done when the words are on the page, and not when they cannot be saved', async () => {
  for (const left of ['in the session', 'over from a session that has ended', 'over, and somebody reads the page, which is locked now'] as const) {
    const p = await pageOf('typist');
    const word = await typed(p);
    if (left !== 'in the session') {
      p.sees.type((root) => root.push([new Y.XmlElement('script')])); // is refused, and the session ends
      await eventually('the session has ended', () => getRoomForTest(p.id) === null);
    }
    if (left === 'over, and somebody reads the page, which is locked now') {
      await superC.query(`UPDATE pages SET locked = true WHERE id = $1`, [p.id]);
      await p.join(p.typist, { canWrite: false });
    }
    let told = 0;
    const save = () => flushRoomState(p.id, owner.userId, () => void (told += 1));
    setCollabWriterForTest({ materializeDoc: () => Promise.reject(new Error('killed')) });
    await assert.rejects(save());
    assert.equal(told, 0, left);
    setCollabWriterForTest(null);
    await save();
    assert.ok(told > 0, left);
    assert.ok((await documentOf(p)).content.includes(word), left);
  }
});

test('two writes hold a page at once: when one of them ends, the page is still held for the other', async () => {
  for (const first of ['fails', 'is made'] as const) {
    const p = await pageOf('owner');
    const { sent } = await typingOn(p);
    let end!: () => void;
    const ended = new Promise<void>((resolve) => (end = resolve));
    const long = holding(p, () => ended);
    await eventually('the page is held', () => held(p));
    const short = {};
    guardLiveEdits(short, p.id); // saved just now, so it goes ahead beside the other
    if (first === 'fails') dropPendingInvalidations(short);
    else flushPendingInvalidations(short);
    p.types.type('meanwhile');
    await sleep(100);
    assert.ok(held(p), first);
    assert.doesNotMatch(p.sees.text(), /meanwhile/);
    assert.deepEqual(seen(p, sent), sent.slice(0, 2));
    end();
    await long;
    assert.equal(held(p), false);
    await eventually('what waited is on the other screen', () => p.sees.text().includes('meanwhile'));
  }
});

test('two locks and a move of the same page at once, while somebody types: all are made, nothing stays held, and what others see is on the page', async () => {
  const p = await pageOf('owner');
  const { sent } = await typingOn(p);
  const move = call('PATCH', `/pages/${p.id}/move-space`, { visibility: 'teamspace', teamspaceId: await teamspace([p.typist, p.sees.actor]) });
  for (const res of await Promise.all([lock(p), lock(p), move])) assert.equal(res.status, 200, res.body);
  await eventually('what was sent is dealt with', () => readLiveState(p.id) !== 'arriving');
  assert.equal(held(p), false);
  assert.ok(await locked(p));
  const { content } = await documentOf(p);
  assert.deepEqual(seen(p, sent).filter((w) => !content.includes(w)), []);
});

test('whoever does not answer when a page is locked holds it up for a second and nobody else: nothing is kept waiting in the database, and what comes later is refused', async () => {
  const p = await pageOf('owner');
  onLine(p.types, () => undefined);
  const [silent, quick] = [typedNotSent(p.types), typedNotSent(p.sees)];
  // The second is over only when `release` has been called as well: whoever waits for it before that waits for ever.
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let seconds = 0;
  const { setTimeout: start } = globalThis;
  const hold = (run: () => void, ms?: number) => start(ms === 1_000 ? ((seconds += 1), () => void released.then(run)) : run, ms);
  const timers = mock.method(globalThis, 'setTimeout', hold as typeof setTimeout);
  const started = Date.now();
  const locking = lock(p);
  try {
    await sleep(300);
    // Kept waiting: longer than the moment between two statements, which any other save is in now and then.
    const { rows } = await superC.query(
      `SELECT query FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'
          AND clock_timestamp() - state_change > interval '100 milliseconds'`,
    );
    assert.deepEqual(rows, []);
    let changed = false;
    void ok('PATCH', `/pages/${p.id}`, { title: 'Changed meanwhile' }).then(() => (changed = true));
    await eventually('another change is made before the second is over', () => changed);
    assert.ok(seconds > 0);
    assert.equal(await locked(p), false);
  } finally {
    timers.mock.restore();
    release();
  }
  assert.equal((await locking).status, 200);
  const took = Date.now() - started;
  assert.ok(took >= 990 && took < 5_000, `took ${took} ms`);
  p.types.update(Y.encodeStateAsUpdate(p.types.doc));
  assert.match((await documentOf(p)).content, new RegExp(quick));
  assert.equal((await save(p)).status, 200);
  assert.doesNotMatch(await everywhere(p), new RegExp(silent));
});

test('letters that came too late for the lock are still in that browser: they are on the page once it is unlocked', async () => {
  const p = await pageOf('owner');
  assert.equal((await lock(p)).status, 200);
  const word = typedNotSent(p.types);
  p.types.update(Y.encodeStateAsUpdate(p.types.doc));
  await sleep(100);
  assert.doesNotMatch(await everywhere(p), new RegExp(word));
  await ok('PATCH', `/pages/${p.id}`, { locked: false });
  await recheckPageCollabClients(p.id); // else within 15 s
  await eventually('the word is on the other screen', () => p.sees.text().includes(word));
});

test('an answer to an earlier question does not count as the last letters', async () => {
  const p = await pageOf('owner');
  const line: Array<() => void> = [];
  let hold = true;
  const late = await p.join(p.sees.actor, { line: (deliver) => void (hold ? line.push(deliver) : deliver()) });
  const onJoining = line.length;
  assert.ok(onJoining > 0);
  const locking = lock(p);
  await eventually('asked', () => line.length > onJoining);
  for (const deliver of line.splice(0, onJoining)) deliver();
  const word = typedNotSent(late);
  await sleep(300);
  assert.equal(await locked(p), false, 'the first answer was the one to the join');
  hold = false;
  for (const deliver of line.splice(0)) deliver();
  assert.equal((await locking).status, 200);
  assert.match((await documentOf(p)).content, new RegExp(word));
});

test('somebody closes the page while they are asked: the lock does not wait for them', async () => {
  const p = await pageOf('owner');
  let asked = false;
  onLine(p.types, () => void (asked = true));
  const started = Date.now();
  const locking = lock(p);
  await eventually('asked', () => asked);
  p.types.leave();
  assert.equal((await locking).status, 200);
  assert.ok(Date.now() - started < 900);
});

test('two people lock the page at once, and the page is replaced meanwhile: both are answered, and nothing typed is lost', async () => {
  const p = await pageOf('owner');
  onLine(p.types, (deliver) => void setTimeout(deliver, 200));
  const word = typedNotSent(p.types);
  assert.deepEqual((await Promise.all([lock(p), lock(p)])).map((r) => r.status), [200, 200]);
  assert.match((await documentOf(p)).content, new RegExp(word));

  const q = await pageOf('owner');
  const before = await typed(q);
  onLine(q.types, () => undefined);
  const locking = lock(q);
  await sleep(50);
  assert.equal((await save(q)).status, 200);
  assert.equal((await locking).status, 200);
  assert.match((await documentOf(q)).content, /from the owner/);
  assert.deepEqual(await entriesWith(q, before), [q.typist.userId]);
});

test('the answers of everybody on a page come at once: they do not count for the limit of edits per second on a page', async () => {
  const p = await pageOf('owner');
  const peers = [p.types, p.sees];
  while (peers.length < 6) peers.push(await p.join(peers.length % 2 ? p.sees.actor : p.typist));
  await eventually('what everybody sent on joining is dealt with', () => readLiveState(p.id) === 'saved');
  await sleep(1_000); // the limits count by the second
  const typing = peers.slice(0, 4);
  for (let i = 0; i < 25; i++) for (const peer of typing) peer.type('.');
  const last = peers.map((peer) => typedNotSent(peer));
  assert.equal((await lock(p)).status, 200);
  assert.deepEqual(peers.flatMap((peer) => peer.closes), []);
  const { content } = await documentOf(p);
  assert.deepEqual(last.filter((word) => !content.includes(word)), []);
});

/** Changes the rights. What the typist sends at that moment is received, and is looked at once the answer about them is here. */
async function sentWhileAsked(p: Page, name: string): Promise<string> {
  let answer!: () => void;
  const answered = new Promise<void>((resolve) => (answer = resolve));
  let asked = 0;
  setCollabWriterForTest({
    checkAccess: async (userId, pageId) => {
      if (userId === p.typist.userId) {
        asked += 1;
        await answered;
      }
      return checkCollabAccess(userId, pageId);
    },
  });
  const changing = changes[name].change(p);
  await eventually('the change asks about the typist', () => asked > 0);
  const word = `late${(words += 1)}x`;
  const before = asked;
  p.types.type(word);
  // Whoever is removed from the workspace is also disconnected directly, whatever the answer is.
  await eventually('so does the edit', () => asked > before || p.types.closes.length > 0);
  answer();
  await changing;
  setCollabWriterForTest(null);
  return word;
}

const BACK: Record<string, (p: Page) => Promise<unknown>> = {
  'the page is locked': (p) => ok('PATCH', `/pages/${p.id}`, { locked: false }),
  'the member becomes a viewer': (p) => ok('PUT', `/workspaces/${owner.workspaceId}/members/${p.typist.userId}/role`, { role: 'editor' }),
  'the member becomes a viewer in the teamspace': (p) => ok('PATCH', `/teamspaces/${p.team}/members/${p.typist.userId}`, { role: 'editor' }),
};

for (const [name, back] of Object.entries(BACK)) {
  test(`${name}, and an edit arrives at that moment: its sender goes on seeing the page, and can type again afterwards, on the same connection`, async () => {
    const p = await pageOf('owner', changes[name].team);
    const typist = p.types;
    const before = await typed(p);
    const late = await sentWhileAsked(p, name);
    await eventually('told', () => readOnlyFor(typist) === true);
    await eventually('what was sent is dealt with', () => readLiveState(p.id) !== 'arriving');
    // Whoever goes on sending although they may only read gains nothing, is not asked for anything, and keeps nobody busy.
    let received = 0;
    onLine(typist, (deliver) => (deliver(), void (received += 1)));
    for (let i = 0; i < 20; i++) typist.type('ignored');
    assert.notEqual(readLiveState(p.id), 'arriving', 'not even looked at');
    await sleep(100);
    assert.equal(received, 0);
    const own = await typed({ ...p, sees: typist }, await p.join(owner));
    assert.match(typist.text(), new RegExp(own), 'sees what the owner types');
    const all = await everywhere(p);
    assert.match(all, new RegExp(before));
    assert.doesNotMatch(all, new RegExp(`${late}|ignored`));

    await back(p);
    await recheckPageCollabClients(p.id); // else within 15 s
    await eventually('may type again', () => readOnlyFor(typist) === false);
    const after = await typed(p);
    await flushRoomState(p.id);
    const { content } = await documentOf(p);
    for (const word of [before, late, own, after]) assert.equal(content.split(word).length, 2, `${word} is there once`);
    assert.deepEqual(typist.closes, []);
    assert.ok(!typist.control.some((m) => m.type === 'reload' || m.type === 'error'), JSON.stringify(typist.control));
  });
}

for (const name of ['the member is removed', 'the page is made private', 'the member is removed from the teamspace']) {
  test(`${name}, and an edit arrives at that moment: whoever may not read the page any more is disconnected for good and gets nothing more`, async () => {
    const p = await pageOf('owner', changes[name].team);
    const late = await sentWhileAsked(p, name);
    await eventually('disconnected', () => p.types.closes.length > 0);
    assert.equal(p.types.closes[0].code, 4003);
    let received = 0;
    p.types.socket.send = () => void (received += 1);
    const reader = await p.join(owner);
    await typed({ ...p, sees: reader }, await p.join(owner));
    p.types.type('ignored');
    await sleep(100);
    assert.equal(received, 0);
    assert.doesNotMatch(await everywhere(p) + reader.text(), new RegExp(`${late}|ignored`));
  });
}

test('nobody is asked for a lock that is not allowed, and there is nobody to ask when only readers are there: no waiting', async () => {
  const p = await pageOf('owner');
  let asked = 0;
  for (const peer of [p.types, p.sees]) onLine(peer, () => void (asked += 1));
  assert.equal((await call('PATCH', `/pages/${p.id}`, { locked: true }, p.typist)).status, 403);
  assert.equal(asked, 0);
  const { id } = await ok('POST', `/workspaces/${owner.workspaceId}/pages`, { title: 'Read', visibility: 'workspace' });
  const viewer = await registerActor(app, 'only-reads');
  await addMember(app, owner, viewer, 'viewer');
  const reader = await pageById(id, owner.workspaceId!).join(viewer, { canWrite: false });
  onLine(reader, () => void (asked += 1));
  const started = Date.now();
  await ok('PATCH', `/pages/${id}`, { locked: true });
  assert.ok(Date.now() - started < 900);
  assert.equal(asked, 0);
});

test('who may only read a page makes nothing be saved in their name, and whoever makes it be saved is not named as its author', async () => {
  const p = await pageOf('typist');
  const viewer = await registerActor(app, 'viewer');
  await addMember(app, owner, viewer, 'viewer');
  const word = await typed(p);
  // Everybody leaves while the page cannot be saved: the word waits with its author.
  setCollabWriterForTest({ materializeDoc: () => Promise.reject(new Error('database down')), roomIdleCloseMs: 1, flushMaxRetryWindowMs: 1 });
  for (const peer of [p.types, p.sees]) peer.leave();
  await eventually('the session has ended', () => getRoomForTest(p.id) === null);
  setCollabWriterForTest(null);
  await superC.query(`UPDATE pages SET locked = true WHERE id = $1`, [p.id]);
  await p.join(viewer, { canWrite: false });
  const before = await documentOf(p);
  const row = async () => (await superC.query(`SELECT updated_by, updated_at FROM pages WHERE id = $1`, [p.id])).rows;
  const pageBefore = await row();
  for (const reader of [viewer, p.typist]) {
    assert.equal((await call('GET', `/pages/${p.id}/blocks`, undefined, reader)).status, 200);
    await assert.rejects(flushRoomState(p.id, reader.userId), 'the database refuses it by itself');
  }
  assert.deepEqual([await documentOf(p), await row()], [before, pageBefore]);
  const audit = async () => (await superC.query(`SELECT actor_user_id FROM audit_log WHERE target_id = $1 AND action = 'page.content_update'`, [p.id])).rows;
  const auditBefore = await audit();
  assert.equal((await call('GET', `/pages/${p.id}/blocks`)).status, 200);
  assert.ok((await documentOf(p)).content.includes(word));
  assert.deepEqual(await entriesWith(p, word), [p.typist.userId], 'it goes on with the entry of the typist');
  assert.equal((await superC.query(`SELECT updated_by FROM blocks WHERE id = $1`, [p.block])).rows[0].updated_by, null);
  assert.deepEqual(await audit(), auditBefore);
});

test('somebody deletes a line live and the request of somebody else makes the server store it: the page names who deleted it, or nobody', async () => {
  for (const isLocked of [false, true]) {
    const p = await pageOf('owner');
    await typed(p);
    await flushRoomState(p.id);
    p.types.type((root) => root.delete(0, 1));
    await eventually('the line is gone on the other screen', () => !p.sees.text().includes('before'));
    if (isLocked) await superC.query(`UPDATE pages SET locked = true WHERE id = $1`, [p.id]);
    const { body } = await call('GET', `/pages/${p.id}/blocks`);
    assert.doesNotMatch(body, /before/, 'it is stored');
    assert.equal((JSON.parse(body) as Array<{ updatedBy: string | null }>)[0].updatedBy, isLocked ? null : p.typist.userId);
  }
});

test('writes from outside, one after the other without a gap, do not keep an edit waiting for ever', async () => {
  const p = await pageOf('owner');
  while (readLiveState(p.id) !== 'saved') await flushRoomState(p.id);
  let writes = 0;
  const write = () => {
    const tx = {};
    guardLiveEdits(tx, p.id);
    writes += 1;
    return () => dropPendingInvalidations(tx);
  };
  // Each comes after a save of its own, so it does not mind an edit that is only just arriving.
  registerLiveStateReader((id) => (readLiveState(id) === 'arriving' ? 'saved' : readLiveState(id)));
  setCollabWriterForTest({
    flushBackoffBaseMs: 300,
    // No gap, however slow the database is: the next write begins before it is asked, and ends only after it has answered.
    checkAccess: async (userId, pageId) => {
      let end = () => {};
      try {
        end = write();
      } catch (err) {
        assert.match(String(err), /not saved yet/);
      }
      return checkCollabAccess(userId, pageId).finally(() => setTimeout(end, 30));
    },
  });
  try {
    const end = write();
    p.types.type('does not wait for ever');
    await eventually('it has arrived', () => inQueue(p).batchRunning);
    setTimeout(end, 30);
    await eventually('it is held', () => readLiveState(p.id) === 'unsaved');
    assert.ok(writes >= 5 && writes <= 25, String(writes));
    assert.doesNotMatch(p.sees.text(), /does not wait/, 'held, not taken in');
    assert.throws(() => write()(), /not saved yet/);
    setCollabWriterForTest(null);
    await eventually('it is taken in', () => p.sees.text().includes('does not wait for ever'));
  } finally {
    registerLiveStateReader(readLiveState);
  }
});

/** A parent to move `p` under, between its two subpages. */
async function newPlace(): Promise<{ first: string; second: string; parent: string }> {
  const made = async (title: string, parentId?: string) =>
    (await ok('POST', `/workspaces/${owner.workspaceId}/pages`, { title, ...(parentId ? { parentId } : { visibility: 'workspace' }) })).id as string;
  const parent = await made('New parent');
  return { parent, first: await made('First', parent), second: await made('Second', parent) };
}
const placeOf = async (p: Page) => (await superC.query(`SELECT parent_id, position, locked FROM pages WHERE id = $1`, [p.id])).rows[0] as { parent_id: string | null; position: string; locked: boolean };
const childrenOf = async (parent: string) =>
  (await superC.query(`SELECT id FROM pages WHERE parent_id = $1 ORDER BY position COLLATE "C"`, [parent])).rows.map((r: { id: string }) => r.id);

test('one request moves and locks a page while two people type on it: it is in its new place with all they typed before and nothing they type after, which comes when it is unlocked', async () => {
  const p = await pageOf('owner');
  const { parent, first, second } = await newPlace();
  const both = [p.types, p.sees];
  for (const by of both) { // the first save of what somebody has typed makes an entry in the audit log, which is held below
    by.type('hello');
    await flushRoomState(p.id);
  }
  const sent: Array<{ word: string; by: Peer; other: Peer }> = [];
  // Words only: a failed comparison prints what it has compared, and a peer is a browser with its whole document.
  const wordsSince = (from: number, which: (s: (typeof sent)[number]) => boolean) => sent.slice(from).filter(which).map((s) => s.word);
  const timers = both.map((by, i) =>
    setInterval(() => {
      const word = `sent${(words += 1)}x`;
      sent.push({ word, by, other: both[1 - i] });
      by.type(word);
    }, 80),
  );
  try {
    await eventually('each sees the other', () => both.every((by) => sent.some((s) => s.by === by && s.other.text().includes(s.word))));
    const unsent = both.map((by) => typedNotSent(by));
    const before = sent.length;
    let during = 0;
    let moving!: ReturnType<typeof call>;
    await auditHeld(async () => {
      moving = call('PATCH', `/pages/${p.id}`, { parentId: parent, beforeId: first, afterId: second, locked: true });
      await eventually('it is being locked', () => replacementEnd(p.id) !== undefined);
      during = sent.length;
      await eventually('both type on', () => both.every((by) => sent.slice(during).filter((s) => s.by === by).length > 2));
      assert.deepEqual(wordsSince(during, (s) => s.other.text().includes(s.word)), [], 'taken in while it is being locked');
    });
    const res = await moving;
    assert.equal(res.status, 200, res.body);
    const { content } = await documentOf(p);
    assert.deepEqual([...sent.slice(0, before).map((s) => s.word), ...unsent].filter((w) => content.split(w).length !== 2), [], 'typed before the request: on the page, once');
    const after = sent.length;
    await eventually('both type on after it', () => both.every((by) => sent.slice(after).some((s) => s.by === by)));
    timers.forEach(clearInterval);
    const { parent_id, locked } = await placeOf(p);
    assert.deepEqual([parent_id, locked, await childrenOf(parent)], [parent, true, [first, p.id, second]]);
    await eventually('both are told', () => both.every((by) => by.closes.length > 0 || by.control.some((m) => m.type === 'readOnly' && m.readOnly)));
    assert.deepEqual(wordsSince(during, (s) => s.other.text().includes(s.word)), [], 'taken in after it was locked');
    await flushRoomState(p.id);
    assert.equal((await documentOf(p)).content, content, 'the page stays as it was when it was locked');
    const all = await everywhere({ ...p, sees: { ...p.sees, text: () => '' } }); // whoever typed a word has it on screen
    assert.deepEqual(wordsSince(during, (s) => all.includes(s.word)), [], 'stored after it was locked');

    // Unlocked, both see every word, whoever typed it and whenever. Whose connection was closed has the words on screen and joins again.
    await ok('PATCH', `/pages/${p.id}`, { locked: false });
    await recheckPageCollabClients(p.id); // else within 15 s
    const again = await Promise.all(both.map((by) => (by.closes.length > 0 ? p.join(by.actor, { doc: by.doc }) : by)));
    await eventually('both see every word', () => again.every((by) => sent.every((s) => by.text().includes(s.word))));
    await flushRoomState(p.id);
    const unlocked = (await documentOf(p)).content;
    assert.deepEqual([...sent.map((s) => s.word), ...unsent].filter((w) => unlocked.split(w).length !== 2), [], 'every word is on the page, once');
  } finally {
    timers.forEach(clearInterval);
  }
});

const refusals: Record<string, { status: number; asks: boolean; target: (p: Page) => Promise<{ parentId: string; meanwhile?: () => Promise<unknown> }> }> = {
  'the target is a private page of somebody else': {
    status: 404,
    asks: false,
    target: async (p) => ({ parentId: JSON.parse((await call('POST', `/workspaces/${owner.workspaceId}/pages`, { title: 'Theirs', visibility: 'private' }, p.typist)).body).id }),
  },
  'the target is in a teamspace': {
    status: 422,
    asks: false,
    target: async () => ({ parentId: (await ok('POST', `/workspaces/${owner.workspaceId}/pages`, { title: 'Team', visibility: 'teamspace', teamspaceId: await teamspace([]) })).id }),
  },
  'the target goes to the trash while the people on the page are asked': {
    status: 404,
    asks: true,
    target: async () => {
      const { parent } = await newPlace();
      return { parentId: parent, meanwhile: () => superC.query(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [parent]) };
    },
  },
  'the target is below the page, through a private page of somebody else': {
    status: 403,
    asks: true,
    target: async (p) => {
      const { parent } = await newPlace();
      const hidden = JSON.parse((await call('POST', `/workspaces/${owner.workspaceId}/pages`, { title: 'Hidden', visibility: 'private' }, p.typist)).body).id as string;
      await superC.query(`UPDATE pages SET parent_id = $2 WHERE id = $1`, [hidden, p.id]);
      await superC.query(`UPDATE pages SET parent_id = $2 WHERE id = $1`, [parent, hidden]);
      return { parentId: parent };
    },
  },
};

for (const [why, { status, asks, target }] of Object.entries(refusals)) {
  test(`one request moves and locks a page, and is refused because ${why}: the page is neither moved nor locked, and both people type on`, async () => {
    const p = await pageOf('owner');
    const { parentId, meanwhile } = await target(p);
    const place = await placeOf(p);
    const early = await typed(p);
    let asked = 0;
    const line: Array<() => void> = [];
    let held = Boolean(meanwhile);
    for (const by of [p.types, p.sees]) onLine(by, (deliver) => void ((asked += 1), held ? line.push(deliver) : deliver()));
    const unsent = typedNotSent(p.types);
    const refused = call('PATCH', `/pages/${p.id}`, { parentId, locked: true });
    if (meanwhile) {
      await eventually('both are asked', () => asked === 2);
      await meanwhile();
      held = false;
      for (const deliver of line.splice(0)) deliver();
    }
    const res = await refused;
    assert.equal(res.status, status, res.body);
    assert.equal(asked > 0, asks);
    assert.deepEqual(await placeOf(p), place);
    assert.equal(place.locked, false);
    assert.equal(replacementEnd(p.id), undefined);
    const later = [await typed(p), await typed(p, p.sees)];
    await eventually('the other one sees them, too', () => p.types.text().includes(later[1]));
    p.types.update(Y.encodeStateAsUpdate(p.types.doc)); // the browser sends what it has collected
    await flushRoomState(p.id);
    const { content } = await documentOf(p);
    assert.deepEqual([early, unsent, ...later].filter((w) => content.split(w).length !== 2), []);
    for (const by of [p.types, p.sees]) {
      assert.deepEqual(by.closes, []);
      assert.ok(!by.control.some((m) => m.type === 'readOnly' && m.readOnly), JSON.stringify(by.control));
    }
  });
}
