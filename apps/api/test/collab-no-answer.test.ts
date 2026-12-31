// The server asks the database about somebody's rights at four places besides the ticket: before they are let in (a guest;
// somebody whose password was changed a moment ago; a session that was signed out a moment ago), right after they are in
// (with guests on), and when their rights have changed. A no closes the connection with 4003, and the browser does not come
// back. No answer is not a no: 1013, and the browser asks again. In both cases nobody who may not gets or writes anything.
import { after, afterEach, before, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import * as Y from 'yjs';
import { buildApp } from '../src/app.ts';
import { checkCollabAccess, type CollabAccessResult } from '../src/collab/access.ts';
import { closeAllCollabRooms, closeSessionCollabSockets, closeUserCollabSockets, invalidateWorkspaceUserCollab, setCollabWriterForTest } from '../src/collab/rooms.ts';
import { appAuthPrisma, closeDatabasePools } from '../src/db.ts';
import { addMember, type Actor, type App, auth, createPage, inviteNewGuest, paragraph, registerActor, writeDoc } from './guests-helpers.ts';
import { openSuper, para, storedYText } from './helpers/collab-server.ts';
import { team } from './helpers/collab-room.ts';
import { askForTicket, openEditor, until } from './helpers/live-editor.ts';

const NO_ANSWER = { code: 1013, reason: 'access check failed' };

let app: App;
let url: string;
let superC: pg.Client;
let owner: Actor;

before(async () => {
  app = buildApp();
  superC = await openSuper();
  url = await app.listen({ port: 0, host: '127.0.0.1' });
  owner = await registerActor(app, 'no-answer');
});

afterEach(async () => {
  Database.last?.back();
  setCollabWriterForTest(null);
  mock.restoreAll();
  delete process.env.JOTBURY_GUESTS;
  await closeAllCollabRooms();
});

after(async () => {
  await app.close();
  await superC.end();
  await closeDatabasePools();
});

const guestsOn = (on: boolean) => void (on ? (process.env.JOTBURY_GUESTS = '1') : delete process.env.JOTBURY_GUESTS);
const sidOf = (actor: Actor): string => JSON.parse(Buffer.from(actor.token.split('.')[1]!, 'base64url').toString()).sid;

async function pageSaying(text: string): Promise<string> {
  const id = await createPage(app, owner, 'No answer', { visibility: 'workspace' });
  await writeDoc(app, owner, id, paragraph(text));
  return id;
}

/** Comes to the page as a browser does, with a new ticket and the document it already has. */
async function come(actor: Actor, pageId: string, doc?: Y.Doc) {
  const res = await askForTicket(url, actor.token, pageId);
  assert.equal(res.status, 200, 'they get a ticket');
  return openEditor(url, ((await res.json()) as { ticket: string }).ticket, pageId, doc);
}

function having(words: string): Y.Doc {
  const doc = new Y.Doc();
  doc.getXmlFragment('default').push([para(words)]);
  return doc;
}

/** The database's answers about rights, one after another: each question of `asked` is handed over and waits until it is answered or fails. */
class Database {
  static last: Database | null = null;
  /** So many questions fail at once from now on, before anything else happens. */
  failing = 0;
  waiting: Array<{ userId: string; answer: () => void; fail: () => void }> = [];
  asked = 0;
  private stopped = false;

  constructor(which: 'access' | 'session') {
    Database.last = this;
    const question = <T,>(userId: string, ask: () => Promise<T>): Promise<T> => {
      if (this.stopped) return ask();
      this.asked += 1;
      const failed = new Error('connect ECONNREFUSED 127.0.0.1:5432');
      if (this.failing > 0) {
        this.failing -= 1;
        return Promise.reject(failed);
      }
      return new Promise((resolve, reject) => {
        this.waiting.push({ userId, answer: () => ask().then(resolve, reject), fail: () => reject(failed) });
      });
    };
    if (which === 'access') {
      setCollabWriterForTest({
        checkAccess: (userId, pageId) => question<CollabAccessResult>(userId, () => checkCollabAccess(userId, pageId)),
      });
      return;
    }
    // The room is made for this person, after the route has asked: the next question about a session is the one in question.
    setCollabWriterForTest({
      afterRoomStateLoad: async () => {
        const real = appAuthPrisma.$queryRaw.bind(appAuthPrisma);
        mock.method(appAuthPrisma, '$queryRaw', ((...args: Parameters<typeof real>) => question('', async () => real(...args))) as never);
      },
    });
  }

  async next(): Promise<{ answer: () => void; fail: () => void }> {
    await until('the database is asked', () => this.waiting.length > 0);
    return this.waiting.shift()!;
  }

  /** From now on everything is answered as always. */
  back(): void {
    this.stopped = true;
    for (const { answer } of this.waiting.splice(0)) answer();
  }
}

type Visitor = Awaited<ReturnType<typeof openEditor>>;

/** How the connection ended. Fails when it goes on, and at once when somebody who must not come in is sent anything. */
async function sentAway(visitor: Visitor, wasIn: 'was in' | 'never in'): Promise<{ code: number; reason: string }> {
  let end: { code: number; reason: string } | null = null;
  void visitor.closed.then((how) => (end = how));
  await until('the connection is closed', () => {
    if (wasIn === 'never in') assert.equal(visitor.frames.length, 0, 'the server has sent something');
    return end !== null;
  });
  return end!;
}

/** Every one of these words is stored exactly once. */
async function storedOnce(pageId: string, words: string[]): Promise<void> {
  const times = async () => {
    const stored = await storedYText(superC, pageId);
    return words.map((word) => stored.split(`>${word}<`).length - 1).join(' ');
  };
  const once = words.map(() => 1).join(' ');
  await until('every word is stored', async () => !(await times()).includes('0'));
  assert.equal(await times(), once);
}

/** Who is asked about, what for, and what makes the answer a real no. */
const PLACES: Array<{
  name: string;
  guests: boolean[];
  which: 'access' | 'session';
  who: (pageId: string) => Promise<Actor>;
  takeAway: (actor: Actor, pageId: string) => Promise<unknown>;
  reason: string;
  /** What the ticket route says to them then. */
  ticket: number;
}> = [
  {
    name: 'a guest, before they are let in',
    guests: [true],
    which: 'access',
    who: (pageId) => inviteNewGuest(app, superC, owner, pageId, 'editor', 'no-answer'),
    takeAway: (actor, pageId) => app.inject({ method: 'DELETE', url: `/pages/${pageId}/access/grants/${actor.userId}`, headers: auth(owner.token) }),
    reason: 'access_changed',
    ticket: 404,
  },
  {
    name: 'somebody whose password was changed a moment ago, before they are let in',
    guests: [false, true],
    which: 'access',
    who: async () => {
      const actor = await member();
      closeUserCollabSockets(actor.userId, 'credentials changed');
      return actor;
    },
    takeAway: (actor) => superC.query(`UPDATE users SET password_hash = 'another', credential_version = credential_version + 1 WHERE id = $1`, [actor.userId]),
    reason: 'credentials changed',
    ticket: 401,
  },
  {
    name: 'a session that was signed out a moment ago, before they are let in',
    guests: [false, true],
    which: 'session',
    who: async () => {
      const actor = await member();
      closeSessionCollabSockets(sidOf(actor), 'signed out');
      return actor;
    },
    takeAway: (actor) => superC.query('UPDATE refresh_tokens SET revoked_at = now() WHERE session_id = $1', [sidOf(actor)]),
    reason: 'signed out',
    ticket: 401,
  },
];

async function member(role = 'editor'): Promise<Actor> {
  const actor = await registerActor(app, 'no-answer-member');
  await addMember(app, owner, actor, role);
  return actor;
}

for (const place of PLACES) {
  for (const guests of place.guests) {
    const title = `${place.name}, guests ${guests ? 'on' : 'off'}`;

    test(`no answer about ${title}: nobody is let in, nothing is sent, and they are live again by asking once more`, async () => {
      guestsOn(guests);
      const pageId = await pageSaying('what the page says');
      const actor = await place.who(pageId);
      const database = new Database(place.which);
      const first = await come(actor, pageId);
      const question = await database.next();
      await new Promise((resolve) => setTimeout(resolve, 100)); // time enough for a document to be sent
      question.fail();
      assert.deepEqual(await sentAway(first, 'never in'), NO_ANSWER);
      database.back();

      const again = await come(actor, pageId, first.doc);
      await until('live again', again.synced);
      assert.match(again.text(), /what the page says/);
      again.type('typed afterwards');
      await storedOnce(pageId, ['typed afterwards', 'what the page says']);
    });

    test(`a real no about ${title}: closed for good, nothing is sent, and there is no new ticket`, async () => {
      guestsOn(guests);
      const pageId = await pageSaying('what the page says');
      const actor = await place.who(pageId);
      const database = new Database(place.which);
      const first = await come(actor, pageId);
      const question = await database.next();
      await place.takeAway(actor, pageId);
      database.back();
      question.answer();
      assert.deepEqual(await sentAway(first, 'never in'), { code: 4003, reason: place.reason });
      assert.equal((await askForTicket(url, actor.token, pageId)).status, place.ticket);
    });
  }
}

test('a guest who may only read by the time they are let in is a reader from the first message on', async () => {
  guestsOn(true);
  const pageId = await pageSaying('what the page says');
  const actor = await inviteNewGuest(app, superC, owner, pageId, 'editor', 'no-answer');
  const database = new Database('access');
  const first = await come(actor, pageId);
  const question = await database.next();
  const lower = await app.inject({ method: 'PUT', url: `/pages/${pageId}/access/grants`, headers: auth(owner.token), payload: { userId: actor.userId, role: 'viewer' } });
  assert.equal(lower.statusCode, 200, lower.body);
  question.answer(); // the next one, right after they are in, waits
  await until('they are in', first.synced);
  const ready = first.frames.map(String).find((frame) => frame.startsWith('{"type":"ready"'));
  assert.equal(JSON.parse(ready!).readOnly, true);
});

test('no answer right after somebody is in, guests on: they are live again by asking once more, and every word is stored', async () => {
  guestsOn(true);
  const pageId = await pageSaying('what the page says');
  const actor = await member();
  const database = new Database('access');
  database.failing = 1;
  const first = await come(actor, pageId, having('typed before')); // as after a restart: words the server has not got yet
  assert.deepEqual(await sentAway(first, 'was in'), NO_ANSWER);
  assert.deepEqual(first.told, ['ready']);
  first.type('typed while away');
  database.back();

  const again = await come(actor, pageId, first.doc);
  await until('live again', again.synced);
  again.type('typed afterwards');
  await storedOnce(pageId, ['what the page says', 'typed before', 'typed while away', 'typed afterwards']);
  assert.equal(database.asked, 1);
});

test('a real no right after somebody is in, guests on: closed for good, and there is no new ticket', async () => {
  guestsOn(true);
  const pageId = await pageSaying('what the page says');
  const actor = await member();
  // The room is made for this person: they are taken off the workspace after the route has let them pass.
  setCollabWriterForTest({
    afterRoomStateLoad: () => superC.query('DELETE FROM workspace_members WHERE user_id = $1 AND workspace_id = $2', [actor.userId, owner.workspaceId]).then(() => undefined),
  });
  const first = await come(actor, pageId);
  const { code, reason } = await sentAway(first, 'was in');
  assert.equal(code, 4003);
  assert.match(reason, /^access(_changed| lost)$/); // the second one when their browser's own answer was looked at first
  assert.equal((await askForTicket(url, actor.token, pageId)).status, 404);
});

test('guests off: nobody is asked about right after they are in', async () => {
  const pageId = await pageSaying('what the page says');
  const database = new Database('access');
  const first = await come(owner, pageId);
  await until('live', first.synced);
  first.type('typed');
  await storedOnce(pageId, ['typed']);
  assert.equal(database.asked, 0);
});

for (const guests of [false, true]) {
  const mode = `guests ${guests ? 'on' : 'off'}`;

  test(`somebody's access is taken away and the database does not answer in that moment, ${mode}: they come back and are refused, and nothing is sent or written on the way`, async () => {
    guestsOn(guests);
    const pageId = await pageSaying('what the page says');
    const [actor, other] = [await member(), await come(owner, pageId)];
    const first = await come(actor, pageId);
    await until('both are live', () => first.synced() && other.synced());
    const { ticket: early } = (await (await askForTicket(url, actor.token, pageId)).json()) as { ticket: string };
    await new Promise((resolve) => setTimeout(resolve, 100)); // the question right after joining is over

    const database = new Database('access');
    await superC.query('DELETE FROM workspace_members WHERE user_id = $1 AND workspace_id = $2', [actor.userId, owner.workspaceId]);
    invalidateWorkspaceUserCollab(owner.workspaceId!, actor.userId);
    const question = await database.next();
    first.type('typed after that');
    question.fail();
    database.back();
    assert.deepEqual(await sentAway(first, 'was in'), NO_ANSWER);
    const had = first.frames.length;
    other.type('said behind the closed door');

    assert.equal((await askForTicket(url, actor.token, pageId)).status, 404, 'no new ticket');
    const back = await openEditor(url, early, pageId, first.doc); // a ticket from before, not used yet
    assert.deepEqual(await sentAway(back, 'never in'), { code: 4003, reason: 'forbidden' });
    assert.equal(first.frames.length, had);
    await storedOnce(pageId, ['what the page says', 'said behind the closed door']);
    assert.doesNotMatch(await storedYText(superC, pageId), /typed after that/);
    assert.doesNotMatch(first.text(), /behind the closed door/);
  });

  test(`a member may only read from now on and the database does not answer in that moment, ${mode}: they come back as a reader, and what they typed is not written`, async () => {
    guestsOn(guests);
    const pageId = await pageSaying('what the page says');
    const [actor, other] = [await member(), await come(owner, pageId)];
    const first = await come(actor, pageId);
    await until('both are live', () => first.synced() && other.synced());
    await new Promise((resolve) => setTimeout(resolve, 100)); // the question right after joining is over

    const database = new Database('access');
    const changed = await app.inject({ method: 'PATCH', url: `/workspaces/${owner.workspaceId}/members/${actor.userId}`, headers: auth(owner.token), payload: { role: 'viewer' } });
    assert.equal(changed.statusCode, 200, changed.body);
    const question = await database.next();
    first.type('typed too late');
    question.fail();
    database.back();
    assert.deepEqual(await sentAway(first, 'was in'), NO_ANSWER);

    const back = await come(actor, pageId, first.doc);
    await until('they read again', back.synced);
    back.type('typed as a reader');
    other.type('said to a reader');
    await until('what others type arrives', () => /said to a reader/.test(back.text()));
    await storedOnce(pageId, ['what the page says', 'said to a reader']);
    assert.doesNotMatch(await storedYText(superC, pageId), /typed too late|typed as a reader/);
  });
}

test('20 people on one page and no answer about any of them, guests on: all are live again, and every word is stored', async () => {
  guestsOn(true);
  const [lead, ...others] = await team(app, 19);
  const pageId = await createPage(app, lead, 'Twenty', { visibility: 'workspace' });
  const people = [lead, ...others];
  const database = new Database('access');
  database.failing = 20;
  const first = await Promise.all(people.map((actor, i) => come(actor, pageId, having(`before ${i}`))));
  assert.deepEqual(await Promise.all(first.map((editor) => sentAway(editor, 'was in'))), people.map(() => NO_ANSWER));
  assert.equal(database.asked, 20);
  database.back();

  const again = await Promise.all(people.map((actor, i) => come(actor, pageId, first[i].doc)));
  await until('everybody is live again', () => again.every((editor) => editor.synced()));
  again.forEach((editor, i) => editor.type(`after ${i}`));
  const words = people.flatMap((_, i) => [`before ${i}`, `after ${i}`]);
  await storedOnce(pageId, words);
  await until('and on every screen', () => again.every((editor) => words.every((word) => editor.text().includes(`>${word}<`))));
});
