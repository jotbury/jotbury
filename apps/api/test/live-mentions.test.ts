// Mentions typed while a page is edited live: the save the live room makes (materializeDocBlock) notifies the people
// newly mentioned, once, exactly as a REST save does. The rules are tested on that save itself; the last tests go
// through a live room, a restart of it, a version restore and the mail server.
import { after, afterEach, before, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as encoding from 'lib0/encoding';
import { buildApp } from '../src/app.ts';
import { materializeDocBlock } from '../src/blocks/service.ts';
import { appUserPrisma } from '../src/db.ts';
import { MAX_TAKEN_OUT, mentionsBefore, newlyMentioned, noMentionAuthors, noteUnconfirmed, notifyLiveMentions, notifyUnconfirmed } from '../src/blocks/live-mentions.ts';
import { checkCollabAccess } from '../src/collab/access.ts';
import { closeAllCollabRooms, flushRoomState, invalidateActiveRoom, joinCollabRoom, MSG_SYNC, setCollabWriterForTest, type CollabSocket } from '../src/collab/rooms.ts';
import { flushMailJobs } from '../src/mail/notify.ts';
import { startFakeSmtp, type FakeSmtpServer } from './fake-smtp.ts';
import { addMember, auth, createPage, registerActor, SUPER_CFG, writeDoc, type Actor, type App } from './guests-helpers.ts';
import { eventually, tooDeep } from './helpers/collab-room.ts';
import { storedYText } from './helpers/collab-server.ts';
import { ensureRls } from './helpers/rls.ts';

let app: App;
let superC: pg.Client;
let owner: Actor;
let editor: Actor;
let viewer: Actor;
let commenter: Actor;
let outsider: Actor;

before(async () => {
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  await ensureRls(superC);
  app = buildApp();
  await app.ready();
  [owner, editor, viewer, commenter, outsider] = await Promise.all(['owner', 'editor', 'viewer', 'commenter', 'outsider'].map((label) => registerActor(app, label)));
  await addMember(app, owner, editor, 'editor');
  await addMember(app, owner, viewer, 'viewer');
  await addMember(app, owner, commenter, 'commenter');
});

// One person may have only so many live connections at a time.
afterEach(() => closeAllCollabRooms());

after(async () => {
  await app.close();
  await superC.end();
});

const text = (value: string) => ({ type: 'text', text: value });
const mention = (user: Actor) => ({ type: 'mention', attrs: { kind: 'user', id: user.userId, label: user.name } });
const line = (...content: object[]) => ({ type: 'paragraph', content });
const doc = (...content: object[]) => ({ type: 'doc', content });

/** A page of the owner and the live saves made on it, each building on the version the last one left. */
async function livePage(opts: { visibility?: 'private' } = {}) {
  const pageId = await createPage(app, owner, 'Team Doc', opts);
  let version = 0;
  const save = async (by: Actor | null, content: object) => {
    const res = await materializeDocBlock(by?.userId ?? null, pageId, JSON.stringify(content), version);
    if (!res.conflict) version = res.version;
    return res;
  };
  return { pageId, save };
}

/** Who has been told about a mention on the page, and by whom: "editor < owner" is the owner mentioning the editor. */
async function told(pageId: string): Promise<string[]> {
  const { rows } = await superC.query<{ user_id: string; actor_id: string }>(
    `SELECT user_id, actor_id FROM notifications WHERE page_id = $1 AND kind = 'doc_mention' ORDER BY created_at`,
    [pageId],
  );
  const name = (id: string) => [owner, editor, viewer, commenter, outsider].find((a) => a.userId === id)?.name.replace('G ', '');
  return rows.map((r) => `${name(r.user_id)} < ${name(r.actor_id)}`);
}

async function savedText(pageId: string): Promise<string> {
  const { rows } = await superC.query<{ content: string }>(`SELECT content FROM blocks WHERE page_id = $1 AND type = 'doc'`, [pageId]);
  return rows[0].content;
}

test('a person newly mentioned in a live edit is told once, by the person who edited', async () => {
  const { pageId, save } = await livePage();
  await save(owner, doc(line(text('Ask '), mention(editor))));
  assert.deepEqual(await told(pageId), ['editor < owner']);

  // The same text again, more text, the mention moved to another line, a second mention of the same person.
  await save(owner, doc(line(text('Ask '), mention(editor))));
  await save(owner, doc(line(text('Please ask '), mention(editor))));
  await save(editor, doc(line(text('Please')), line(mention(editor), text(' ask'))));
  await save(owner, doc(line(mention(editor), text(' and '), mention(editor))));
  assert.deepEqual(await told(pageId), ['editor < owner']);

  const inbox = JSON.parse((await app.inject({ method: 'GET', url: '/notifications', headers: auth(editor.token) })).body) as {
    items: Array<{ kind: string; pageId: string }>;
  };
  assert.deepEqual(inbox.items.filter((i) => i.pageId === pageId).map((i) => i.kind), ['doc_mention']);
});

test('nobody is told about themselves, and only members who can read the page are told', async () => {
  const shared = await livePage();
  await shared.save(owner, doc(line(mention(owner), mention(outsider), mention(viewer))));
  assert.deepEqual(await told(shared.pageId), ['viewer < owner']);

  const secret = await livePage({ visibility: 'private' });
  await secret.save(owner, doc(line(mention(editor), mention(viewer))));
  assert.deepEqual(await told(secret.pageId), []);
});

test('a mention that was in the page before the live edit is not new', async () => {
  const pageId = await createPage(app, owner, 'Written over REST');
  const { version } = await writeDoc(app, owner, pageId, doc(line(mention(editor))));
  assert.deepEqual(await told(pageId), ['editor < owner']);
  await materializeDocBlock(viewer.userId, pageId, JSON.stringify(doc(line(mention(editor), text('!')))), version);
  await materializeDocBlock(owner.userId, pageId, JSON.stringify(doc(line(mention(editor), text('!')))), version + 1);
  assert.deepEqual(await told(pageId), ['editor < owner']);
});

test('a live save right before a REST save of the same page: a mention that is in both is told once', async () => {
  const { pageId, save } = await livePage();
  await save(owner, doc(line(text('Ask '), mention(editor))));
  // Older than the ten minutes in which nobody is told twice, so that this rule is not what keeps it at one.
  await superC.query(`UPDATE notifications SET created_at = created_at - interval '1 day' WHERE page_id = $1`, [pageId]);
  await writeDoc(app, owner, pageId, doc(line(text('Please ask '), mention(editor), text(' and '), mention(viewer))));
  assert.deepEqual(await told(pageId), ['editor < owner', 'viewer < owner']);
});

test('cutting a mention in one save and pasting it in a later one is a move, for ten minutes and for the same person', async (t) => {
  const { pageId, save } = await livePage();
  const withIt = doc(line(text('Ask '), mention(editor)));
  const without = doc(line(text('Ask ')));
  // The mention itself is old, so the rule "not twice within ten minutes" has nothing to say about it.
  const makeOld = () => superC.query(`UPDATE notifications SET created_at = created_at - interval '1 day' WHERE page_id = $1`, [pageId]);
  await save(owner, withIt);
  await makeOld();

  await save(owner, without);
  await save(owner, withIt);
  assert.deepEqual(await told(pageId), ['editor < owner'], 'cut and pasted');

  await save(owner, without);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 10 * 60_000 });
  await save(owner, withIt);
  t.mock.timers.reset();
  assert.deepEqual(await told(pageId), ['editor < owner', 'editor < owner'], 'typed again ten minutes later');

  await makeOld();
  await save(owner, without);
  await save(viewer, without);
  await addMember(app, owner, outsider, 'editor');
  await save(outsider, withIt);
  assert.deepEqual((await told(pageId)).slice(2), ['editor < outsider'], 'typed by somebody else');
});

test('what was taken out is remembered for a limited number of mentions and a limited time', (t) => {
  const none = new Set<string>();
  const change = (before: Set<string>, after: Set<string>, by = 'someone', pageId = 'page-m') =>
    newlyMentioned(pageId, before, after, noMentionAuthors(), by);
  const told = (...ids: string[]) => new Map([['someone', ids]]);
  const putBack = (id: string) => change(none, new Set([id]));
  const ids = Array.from({ length: MAX_TAKEN_OUT + 1 }, (_, i) => `person-${i}`);
  assert.deepEqual(change(new Set(ids), none), new Map());
  assert.deepEqual(putBack('person-0'), told('person-0'), 'the oldest was forgotten');
  assert.deepEqual(putBack('person-1'), new Map());
  change(new Set(['stays']), new Set(['stays']));
  assert.deepEqual(putBack('stays'), told('stays'), 'was never taken out');
  assert.deepEqual(putBack('person-1'), told('person-1'), 'put back once, then gone from the list');
  assert.deepEqual(change(none, new Set(['person-2']), 'someone', 'page-n'), told('person-2'), 'on another page');
  assert.deepEqual(change(none, new Set(['person-2']), 'else'), new Map([['else', ['person-2']]]), 'by somebody else');

  // Ten minutes on, one mention taken out clears everything older than that: the list does not stay full.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 10 * 60_000 });
  change(new Set(['late']), none);
  t.mock.timers.setTime(Date.now() - 60_000);
  assert.deepEqual(putBack('person-3'), told('person-3'));
  assert.deepEqual(putBack('late'), new Map());
});

test('each new mention goes to the person who made it, else to the last editor, else to nobody', () => {
  const authors = noMentionAuthors();
  authors.put.set('b', 'anna').set('d', 'carl');
  authors.took.set('x', 'anna').set('y', 'carl');
  const none = new Set<string>();
  const after = new Set(['a', 'b', 'c', 'd']);
  assert.deepEqual(newlyMentioned('page-o', none, after, authors, 'zoe'), new Map([['zoe', ['a', 'c']], ['anna', ['b']], ['carl', ['d']]]));
  assert.deepEqual(newlyMentioned('page-o', none, after, authors, null), new Map([['anna', ['b']], ['carl', ['d']]]));
  authors.put.set('c', null); // nobody knows who made it: the last editor is not named for it
  assert.deepEqual(newlyMentioned('page-o', none, after, authors, 'zoe'), new Map([['zoe', ['a']], ['anna', ['b']], ['carl', ['d']]]));

  // Anna and Carl each cut a mention; Anna pastes both. Hers is a move, his is not.
  newlyMentioned('page-o', new Set(['x', 'y']), none, authors, 'zoe');
  authors.put.set('x', 'anna').set('y', 'anna');
  assert.deepEqual(newlyMentioned('page-o', none, new Set(['x', 'y']), authors, 'zoe'), new Map([['anna', ['y']]]));
});

test('a save without a known, still allowed author tells nobody, and a refused save neither', async () => {
  const { pageId, save } = await livePage();
  assert.equal((await save(null, doc(line(mention(editor))))).conflict, false);
  const second = await livePage();
  await second.save(owner, doc(line(text('x'))));
  // A commenter may not write: the save stands (the owner wrote before), but the commenter is not its author.
  assert.equal((await second.save(commenter, doc(line(mention(editor))))).conflict, false);
  assert.match(await savedText(second.pageId), new RegExp(editor.userId));
  const third = await livePage();
  const refused = await materializeDocBlock(owner.userId, third.pageId, JSON.stringify(doc(line(mention(editor)))), 7);
  assert.equal(refused.conflict, true);
  assert.deepEqual([await told(pageId), await told(second.pageId), await told(third.pageId)], [[], [], []]);
});

test('trouble with the notifications never reaches the save', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const { pageId } = await livePage();
  // Reading what was there before fails (an id Postgres cannot take), or finds no page.
  assert.equal(await mentionsBefore(['bad\u0000id'], pageId), null);
  assert.equal(warn.mock.callCount(), 1);
  assert.equal(await mentionsBefore([owner.userId], 'no-such-page'), null);
  // A reader who cannot see the page is no use, the next one is; without readers nothing is known.
  const stranger = await registerActor(app, 'stranger');
  assert.equal((await mentionsBefore([null, stranger.userId, owner.userId], pageId))?.workspaceId, owner.workspaceId);
  assert.equal(await mentionsBefore([], pageId), null);
  // The database refuses the notification (a viewer may not make one): nothing is written, nothing is thrown.
  const base = { workspaceId: owner.workspaceId!, mentioned: new Set<string>() };
  await notifyLiveMentions(pageId, base, JSON.stringify(doc(line(mention(editor)))), noMentionAuthors(), viewer.userId);
  assert.equal(warn.mock.callCount(), 2);
  assert.deepEqual(await told(pageId), []);
});

test('a save that ended in an error but is in the page tells the people it mentions, once; a text of somebody else tells nobody', async () => {
  const { pageId, save } = await livePage();
  const before = { workspaceId: owner.workspaceId!, mentioned: new Set<string>() };
  const ours = doc(line(text('Ask '), mention(editor)));
  const authors = noMentionAuthors();
  await notifyUnconfirmed(pageId, authors, owner.userId); // no save has ended in an error
  noteUnconfirmed(authors, before, JSON.stringify(ours));
  noteUnconfirmed(authors, { ...before, mentioned: new Set([editor.userId]) }, JSON.stringify(doc(line(text('tried again')))));
  await notifyUnconfirmed(pageId, authors, owner.userId); // the page has no text yet
  await save(null, doc(line(text('Written by somebody else '), mention(editor))));
  await notifyUnconfirmed(pageId, authors, owner.userId);
  await save(null, ours);
  await notifyUnconfirmed(pageId, authors, null); // nobody to read the page as
  assert.deepEqual(await told(pageId), []);
  await notifyUnconfirmed(pageId, authors, owner.userId);
  assert.deepEqual(await told(pageId), ['editor < owner']);
  await superC.query(`UPDATE notifications SET created_at = created_at - interval '1 day' WHERE page_id = $1`, [pageId]);
  await notifyUnconfirmed(pageId, authors, owner.userId);
  assert.deepEqual(await told(pageId), ['editor < owner']);
});

/** A signed-in browser in the page's live room, with its own copy of the document. */
async function connect(pageId: string, user: Actor) {
  const handlers = new Map<string, (...args: any[]) => void>();
  const socket: CollabSocket = {
    readyState: 1,
    bufferedAmount: 0,
    send: () => {},
    close: () => { socket.readyState = 3; handlers.get('close')?.(); },
    ping: () => {},
    terminate: () => { socket.readyState = 3; handlers.get('close')?.(); },
    on: (event, listener) => { handlers.set(event, listener); },
    off: (event) => { handlers.delete(event); },
  };
  const { credentialEpoch } = await checkCollabAccess(user.userId, pageId);
  await joinCollabRoom({ pageId, workspaceId: owner.workspaceId!, userId: user.userId, userName: user.name, canWrite: true, credentialEpoch, socket });
  const own = new Y.Doc();
  const send = (update: Uint8Array) => {
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MSG_SYNC);
    syncProtocol.writeUpdate(enc, update);
    handlers.get('message')!(Buffer.from(encoding.toUint8Array(enc)), true);
  };
  own.on('update', send);
  const type = (...nodes: Array<Y.XmlElement | Y.XmlText>) => {
    const p = new Y.XmlElement('paragraph');
    p.insert(0, nodes);
    own.getXmlFragment('default').push([p]);
  };
  const clear = () => own.getXmlFragment('default').delete(0, own.getXmlFragment('default').length);
  return { type, clear, send, socket };
}

function yMention(user: Actor): Y.XmlElement {
  const node = new Y.XmlElement('mention');
  for (const [key, value] of Object.entries(mention(user).attrs)) node.setAttribute(key, value);
  return node;
}

test('through a live room: typed once, told once; closing the room, restoring and editing on tell nobody again', async () => {
  const pageId = await createPage(app, owner, 'Live');
  const first = await connect(pageId, owner);
  first.type(new Y.XmlText('Ask '), yMention(editor));
  await flushRoomState(pageId);
  assert.deepEqual(await told(pageId), ['editor < owner']);
  await superC.query(`UPDATE notifications SET created_at = created_at - interval '1 day' WHERE page_id = $1`, [pageId]);

  // The room is closed and loaded again from the database, and somebody edits on.
  await closeAllCollabRooms();
  const second = await connect(pageId, editor);
  second.type(new Y.XmlText('Yes'));
  await flushRoomState(pageId);
  assert.match(await savedText(pageId), /Yes/);
  await closeAllCollabRooms();

  // The page is emptied over REST, then the version with the mention is restored and edited live.
  const { rows } = await superC.query<{ id: string }>(
    `INSERT INTO page_versions (id, page_id, workspace_id, author_user_id, author_kind, reason, title, content, content_hash, created_at)
     SELECT gen_random_uuid()::text, page_id, workspace_id, $2, 'user', 'edit', 'Live', content::jsonb, md5(content), now() - interval '1 hour'
       FROM blocks WHERE page_id = $1 AND type = 'doc' RETURNING id`,
    [pageId, owner.userId],
  );
  await writeDoc(app, owner, pageId, doc(line(text('empty'))));
  const restored = await app.inject({ method: 'POST', url: `/pages/${pageId}/versions/${rows[0].id}/restore`, headers: auth(owner.token) });
  assert.equal(restored.statusCode, 200, restored.body);
  assert.match(await savedText(pageId), new RegExp(editor.userId));
  const third = await connect(pageId, owner);
  third.type(new Y.XmlText('After the restore'));
  await flushRoomState(pageId);
  assert.match(await savedText(pageId), /After the restore/);
  assert.deepEqual(await told(pageId), ['editor < owner']);
});

test('through a live room: the author is the person who typed the mention, not the last one who typed', async () => {
  const pageId = await createPage(app, owner, 'Two at once');
  const [mine, theirs] = [await connect(pageId, owner), await connect(pageId, editor)];
  mine.type(new Y.XmlText('Ask '), yMention(editor));
  theirs.type(new Y.XmlText('Typing too'));
  await flushRoomState(pageId);
  assert.match(await savedText(pageId), /Typing too/);
  assert.deepEqual(await told(pageId), ['editor < owner']);

  // The next save starts afresh: a mention made and taken out before says nothing about one made now.
  mine.type(yMention(viewer));
  mine.clear();
  await flushRoomState(pageId);
  theirs.type(yMention(viewer));
  mine.type(new Y.XmlText('and more'));
  await flushRoomState(pageId);
  assert.deepEqual(await told(pageId), ['editor < owner', 'viewer < editor']);
});

test('through a live room: a save in the name of nobody, because the last editor may not write any more, keeps the author of each mention', async () => {
  const pageId = await createPage(app, owner, 'Saved for nobody');
  const leaving = await registerActor(app, 'leaving');
  await addMember(app, owner, leaving, 'editor');
  const [mine, theirs] = [await connect(pageId, owner), await connect(pageId, leaving)];
  mine.type(new Y.XmlText('Start'));
  await flushRoomState(pageId);
  mine.type(new Y.XmlText('Ask '), yMention(editor));
  theirs.type(new Y.XmlText('Also ask '), yMention(viewer));
  await eventually('both are stored', async () => /Also ask/.test(await storedYText(superC, pageId)));
  await superC.query(`UPDATE workspace_members SET role = 'viewer' WHERE user_id = $1 AND workspace_id = $2`, [leaving.userId, owner.workspaceId]);
  await flushRoomState(pageId);
  assert.match(await savedText(pageId), /Also ask/);
  const { rows } = await superC.query(`SELECT updated_by FROM blocks WHERE page_id = $1 AND type = 'doc'`, [pageId]);
  assert.deepEqual(rows, [{ updated_by: null }]);
  // Nobody is told by a person who may not write any more; the other mention keeps its author.
  assert.deepEqual(await told(pageId), ['editor < owner']);
});

test('through a live room: guests on, and the page changes from outside before a live mention is saved: it is saved then, in the name of who made it', async (t) => {
  const pageId = await createPage(app, owner, 'Reloaded for a guest');
  const [mine, theirs] = [await connect(pageId, owner), await connect(pageId, editor)];
  mine.type(new Y.XmlText('Ask '), yMention(editor));
  theirs.type(new Y.XmlText('Typed last'));
  await eventually('both are stored', async () => /Typed last/.test(await storedYText(superC, pageId)));
  assert.deepEqual(await told(pageId), [], 'not saved yet');
  const before = process.env.JOTBURY_GUESTS;
  t.after(() => (before === undefined ? delete process.env.JOTBURY_GUESTS : (process.env.JOTBURY_GUESTS = before)));
  process.env.JOTBURY_GUESTS = '1';
  invalidateActiveRoom(pageId);
  await eventually('the mention is saved', async () => (await told(pageId)).length > 0);
  assert.match(await savedText(pageId), /Typed last/);
  assert.deepEqual(await told(pageId), ['editor < owner']);
});

test('through a live room: when an unusable update makes the batch go in one sender at a time, each mention keeps its author', async () => {
  const pageId = await createPage(app, owner, 'Split batch');
  const [mine, bad, theirs] = [await connect(pageId, owner), await connect(pageId, owner), await connect(pageId, editor)];
  mine.type(new Y.XmlText('Ask '), yMention(editor));
  bad.send(tooDeep(900));
  theirs.type(new Y.XmlText('Ask '), yMention(viewer));
  await flushRoomState(pageId);
  assert.deepEqual([mine, bad, theirs].map((c) => c.socket.readyState), [1, 3, 1]);
  assert.deepEqual((await told(pageId)).sort(), ['editor < owner', 'viewer < editor']);
});

/**
 * A page whose live session has just ended over a refused edit. Before that the owner mentioned the editor, and the editor
 * typed last: as the author of the mention that person would not be told. Both wait to be saved.
 */
async function endedUnsaved(t: TestContext, title: string): Promise<string> {
  t.after(() => setCollabWriterForTest(null));
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  const pageId = await createPage(app, owner, title);
  const [mine, theirs] = [await connect(pageId, owner), await connect(pageId, editor)];
  setCollabWriterForTest({ materializeDoc: () => Promise.reject(new Error('the database is busy')) });
  mine.type(new Y.XmlText('Ask '), yMention(editor));
  theirs.type(new Y.XmlText('Typing too'));
  await eventually('both are stored', async () => /Typing too/.test(await storedYText(superC, pageId)));
  mine.type(new Y.XmlElement('madeUp'));
  await eventually('the room is closed', () => theirs.socket.readyState === 3);
  setCollabWriterForTest(null);
  return pageId;
}

test('through a live room: what waits to be saved after a refused edit keeps the author of each mention, whoever saves it', async (t) => {
  const reopened = await endedUnsaved(t, 'Opened again');
  await connect(reopened, editor);
  const left = await endedUnsaved(t, 'Not opened again');
  for (const pageId of [reopened, left]) {
    await flushRoomState(pageId);
    assert.match(await savedText(pageId), /Typing too/);
    assert.deepEqual(await told(pageId), ['editor < owner']);
  }
});

/** The next save of a live page is committed, but the connection breaks before the server hears of it. */
function commitNotConfirmed(t: TestContext): void {
  const real = appUserPrisma.$transaction.bind(appUserPrisma) as (...args: unknown[]) => Promise<unknown>;
  const mocked = t.mock.method(appUserPrisma, '$transaction', (async (...args: unknown[]) => {
    const { stack } = new Error();
    if (!stack?.includes('materializeDocBlock') || stack.includes('mentionsBefore')) return real(...args);
    mocked.mock.restore();
    await real(...args);
    throw new Error('Server has closed the connection');
  }) as never);
}

test('through a live room: what waited to be saved is in the page, but the confirmation got lost: the people it mentions are told', async (t) => {
  const pageId = await endedUnsaved(t, 'Saved without a word');
  commitNotConfirmed(t);
  await assert.rejects(flushRoomState(pageId));
  assert.match(await savedText(pageId), new RegExp(editor.userId));
  assert.deepEqual(await told(pageId), []);
  await flushRoomState(pageId);
  assert.deepEqual(await told(pageId), ['editor < owner']);
});

test('through a live room: a mention that only gets into the page history, because the page was replaced, tells nobody', async (t) => {
  const pageId = await endedUnsaved(t, 'Replaced meanwhile');
  await superC.query(
    `INSERT INTO blocks (id, page_id, workspace_id, position, type, content, props, created_at, updated_at, version)
     VALUES (gen_random_uuid()::text, $1, $2, 'V', 'doc', $3, '{}', now(), now(), 7)`,
    [pageId, owner.workspaceId, JSON.stringify(doc(line(text('from outside'))))],
  );
  await flushRoomState(pageId);
  assert.match(await savedText(pageId), /from outside/);
  const { rows } = await superC.query(`SELECT 1 FROM page_versions WHERE page_id = $1 AND content::text LIKE $2`, [pageId, `%${editor.userId}%`]);
  assert.equal(rows.length, 1);
  assert.deepEqual(await told(pageId), []);
});

test('through a live room: a session that is replaced because it is out of date loses no mention that reached the page', async (t) => {
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  const pageId = await createPage(app, owner, 'Out of date');
  const [mine, theirs] = [await connect(pageId, owner), await connect(pageId, editor)];
  mine.type(new Y.XmlText('Ask '), yMention(editor));
  theirs.type(new Y.XmlText('Typing too'));
  await eventually('both are stored', async () => /Typing too/.test(await storedYText(superC, pageId)));
  commitNotConfirmed(t);
  await assert.rejects(flushRoomState(pageId));
  assert.match(await savedText(pageId), new RegExp(editor.userId), 'the save has reached the page');

  // The session still builds on the version before its own save. It is replaced; what comes later is only in the history.
  theirs.type(yMention(viewer));
  await eventually('the session is replaced', async () => {
    await flushRoomState(pageId).catch(() => undefined);
    return mine.socket.readyState === 3 && theirs.socket.readyState === 3;
  });
  assert.doesNotMatch(await savedText(pageId), new RegExp(viewer.userId));
  assert.deepEqual(await told(pageId), ['editor < owner']);

  // The new session builds on the page as it is, and tells nobody again.
  await superC.query(`UPDATE notifications SET created_at = created_at - interval '1 day' WHERE page_id = $1`, [pageId]);
  const again = await connect(pageId, owner);
  again.type(new Y.XmlText('Going on'));
  await flushRoomState(pageId);
  assert.match(await savedText(pageId), /Going on/);
  assert.deepEqual(await told(pageId), ['editor < owner']);
});

test('through a live room: a mention cut by one person while another types, and pasted again, is still a move', async () => {
  const pageId = await createPage(app, owner, 'Cut and paste');
  const [mine, theirs] = [await connect(pageId, owner), await connect(pageId, editor)];
  mine.type(yMention(viewer));
  await flushRoomState(pageId);
  await superC.query(`UPDATE notifications SET created_at = created_at - interval '1 day' WHERE page_id = $1`, [pageId]);
  mine.clear();
  theirs.type(new Y.XmlText('one'));
  await flushRoomState(pageId);
  assert.doesNotMatch(await savedText(pageId), new RegExp(viewer.userId));
  mine.type(yMention(viewer));
  theirs.type(new Y.XmlText('two'));
  await flushRoomState(pageId);
  assert.match(await savedText(pageId), new RegExp(viewer.userId));
  assert.deepEqual(await told(pageId), ['viewer < owner']);
});

/** Runs `body` with mail going to `smtp`. */
async function withMail(smtp: FakeSmtpServer, extra: Record<string, string>, body: () => Promise<void>): Promise<void> {
  const env = { MAIL_HOST: '127.0.0.1', MAIL_PORT: String(smtp.port), MAIL_FROM: 'Jotbury <noreply@jotbury.test>', PUBLIC_BASE_URL: 'https://jotbury.test', ...extra };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  try {
    await body();
  } finally {
    await smtp.close();
    await flushMailJobs();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('through a live room: a REST save of the page while a live mention is not saved yet tells each person once', async () => {
  const smtp = await startFakeSmtp();
  await withMail(smtp, {}, async () => {
    const pageId = await createPage(app, owner, 'Live and REST');
    // Every notification of this page counts as a day old, so that "not twice within ten minutes" cannot hide a second one.
    await superC.query(`CREATE FUNCTION test_old_notification() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.created_at := now() - interval '1 day'; RETURN NEW; END $$`);
    await superC.query(`CREATE TRIGGER test_old_notification BEFORE INSERT ON notifications FOR EACH ROW WHEN (NEW.page_id = '${pageId}') EXECUTE FUNCTION test_old_notification()`);
    try {
      const live = await connect(pageId, owner);
      live.type(new Y.XmlText('Ask '), yMention(editor));
      await flushRoomState(pageId);
      live.type(new Y.XmlText('and '), yMention(viewer));
      const both = doc(line(text('Ask '), mention(editor)), line(text('and '), mention(viewer)), line(text('from outside')));
      await writeDoc(app, owner, pageId, both);
      await writeDoc(app, owner, pageId, both);
      assert.match(await savedText(pageId), /from outside/);
    } finally {
      await superC.query('DROP FUNCTION test_old_notification() CASCADE');
    }
    assert.deepEqual((await told(pageId)).sort(), ['editor < owner', 'viewer < owner']);
    await flushMailJobs();
    const mails = smtp.messages.filter((m) => /mentioned you in/.test(m.headers.subject ?? ''));
    assert.deepEqual(mails.map((m) => m.rcptTo[0]).sort(), [editor.email, viewer.email].sort());
  });
});

test('one email per new mention, with the author and a link to the page', async () => {
  const smtp = await startFakeSmtp();
  await withMail(smtp, {}, async () => {
    const { pageId, save } = await livePage();
    await save(owner, doc(line(mention(editor), mention(owner))));
    await save(owner, doc(line(text('again '), mention(editor), mention(owner))));
    await flushMailJobs();
    const mails = smtp.messages.filter((m) => /mentioned you in/.test(m.headers.subject ?? ''));
    assert.deepEqual(mails.map((m) => m.rcptTo), [[editor.email]]);
    assert.match(mails[0].headers.subject, /^G owner mentioned you in/);
    assert.match(mails[0].body.replace(/=\r\n/g, ''), new RegExp(`https://jotbury\\.test/page/${pageId}`));
  });
});

test('a mail server that does not answer does not hold up the save', async () => {
  const smtp = await startFakeSmtp({ silent: true });
  await withMail(smtp, { MAIL_DETACH: 'true' }, async () => {
    const { pageId, save } = await livePage();
    // Returns although the mail server has said nothing yet, and never will.
    assert.equal((await save(owner, doc(line(mention(editor))))).conflict, false);
    assert.equal(smtp.messages.length, 0);
    assert.deepEqual(await told(pageId), ['editor < owner']);
  });
});
