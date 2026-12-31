// The text of a save that is refused because of somebody else is in the page history (blocks/keep-refused.ts, rls.sql section
// 41): 409 when somebody has changed the page, 412 when somebody is live on it. One question of the browser is one entry,
// brought up to date; nobody gets into the history of a page that they may not write, nor into the entry of somebody else.

process.env.JOTBURY_GUESTS = '1';
process.env.WEBHOOK_SECRET_KEY ??= randomBytes(32).toString('base64');

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { closeAllCollabRooms, setCollabWriterForTest } from '../src/collab/rooms.ts';
import { closeDatabasePools } from '../src/db.ts';
import { type Actor, addMember, auth, createPage, inviteNewGuest, paragraph, registerActor, sqlAs, SUPER_CFG, writeDoc } from './guests-helpers.ts';
import { connectEditor, until } from './helpers/live-editor.ts';
import { withoutFunction } from './helpers/without-function.ts';

let app: ReturnType<typeof buildApp>;
let superC: pg.Client;
let base: string;
let owner: Actor;
let ann: Actor;
let ben: Actor;
let viewer: Actor;
let stranger: Actor;

before(async () => {
  setCollabWriterForTest({ materializeDebounceMs: 100 }); // what is typed is on the page in a moment, not after three seconds
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  [owner, ann, ben, viewer, stranger] = await Promise.all(['owner', 'ann', 'ben', 'viewer', 'stranger'].map((who) => registerActor(app, `kept-${who}`)));
  await addMember(app, owner, ann, 'editor');
  await addMember(app, owner, ben, 'editor');
  await addMember(app, owner, viewer, 'viewer');
});

after(async () => {
  await closeAllCollabRooms();
  await app?.close();
  await superC?.end();
  await closeDatabasePools();
});

const text = (words: string) => JSON.stringify(paragraph(words));
type Headers = Record<string, string>;
const as = (id: string): Headers => ({ 'x-keep-as': id });
/** What the browser sends with a save after a question. */
const answered = (id: string): Headers => ({ ...as(id), 'x-kept-before': '1' });
const only = (id: string): Headers => ({ ...as(id), 'x-keep-only': '1' });

interface Page {
  id: string;
  block: string;
}
async function page(title: string, words = 'the page'): Promise<Page> {
  const id = await createPage(app, owner, title, { visibility: 'workspace' });
  return { id, block: (await writeDoc(app, owner, id, paragraph(words))).id };
}

async function patch(p: Page, who: Actor, body: object, headers: Headers = {}) {
  const res = await app.inject({ method: 'PATCH', url: `/blocks/${p.block}`, headers: { ...auth(who.token), ...headers }, payload: body });
  return { status: res.statusCode, body: JSON.parse(res.body) as Record<string, unknown> };
}
async function post(pageId: string, who: Actor, body: object, headers: Headers = {}) {
  const payload = { pageId, type: 'doc', ...body };
  const res = await app.inject({ method: 'POST', url: '/blocks', headers: { ...auth(who.token), ...headers }, payload });
  return { status: res.statusCode, body: JSON.parse(res.body) as Record<string, unknown> };
}
/** A save on top of a version that the page does not have any more, or never had. */
const late = (words: string) => ({ content: text(words), baseVersion: 1_000_000 });

const stored = async (p: Page) => (await superC.query(`SELECT content, version, updated_by FROM blocks WHERE page_id = $1 ORDER BY id`, [p.id])).rows as Array<{ content: string; version: number }>;
interface Entry {
  words: string;
  author: string | null;
  asked: boolean;
}
/** The history of a page, oldest first. */
async function history(p: { id: string }): Promise<Entry[]> {
  const { rows } = await superC.query<Entry>(
    `SELECT content #>> '{content,0,content,0,text}' AS words, author_user_id AS author, content_hash LIKE 'asked:%' AS asked
       FROM page_versions WHERE page_id = $1 ORDER BY created_at, id`,
    [p.id],
  );
  return rows;
}
const askedOf = async (p: { id: string }, who: Actor) => (await history(p)).filter((e) => e.asked && e.author === who.userId).map((e) => e.words);

test('a save that is refused because the page has changed: its text is in the history, the page stays, and the answer says so', async () => {
  const p = await page('Refused');
  const { version } = (await stored(p))[0];
  const before = await stored(p);
  const plain = await patch(p, ann, late('nobody asked for this'));
  assert.equal(plain.status, 409);
  assert.deepEqual(Object.keys(plain.body), ['error', 'currentVersion', 'updatedAt'], 'an older browser gets the answer it knows');
  assert.equal((await history(p)).length, 1, 'and nothing is kept for it');

  const refused = await patch(p, ann, late("Ann's words"), as(randomUUID()));
  assert.deepEqual(refused, { status: 409, body: { ...plain.body, kept: true } });
  assert.equal(plain.body.currentVersion, version);
  assert.deepEqual(await stored(p), before);
  assert.deepEqual((await history(p)).at(-1), { words: "Ann's words", author: ann.userId, asked: true });

  // The person finds it as any other version, under their name.
  const list = JSON.parse((await app.inject({ url: `/pages/${p.id}/versions`, headers: auth(ann.token) })).body) as { items: Array<{ id: string; reason: string; author: { id: string } }> };
  assert.equal(list.items[0].author.id, ann.userId);
  assert.equal(list.items[0].reason, 'edit');
  const back = await app.inject({ method: 'POST', url: `/pages/${p.id}/versions/${list.items[0].id}/restore`, headers: auth(ann.token) });
  assert.equal(back.statusCode, 200, back.body);
  assert.match((await stored(p))[0].content, /Ann's words/);
});

test('a second document for a page that has one by now: its text is kept as well', async () => {
  const p = await page('Refused, new');
  const plain = await post(p.id, ann, { content: text('first words') });
  assert.equal(plain.status, 409);
  assert.deepEqual(await post(p.id, ann, { content: text('first words') }, as(randomUUID())), { status: 409, body: { ...plain.body, kept: true } });
  assert.deepEqual(await askedOf(p, ann), ['first words']);
});

test('one question is one entry, brought up to date while others write; a second question, tab or person has an entry of its own', async () => {
  const p = await page('One entry');
  const [first, second, bens] = [randomUUID(), randomUUID(), randomUUID()];
  for (const n of [1, 2, 3]) {
    assert.equal((await patch(p, ann, late(`Ann ${n}`), as(first))).body.kept, true);
    assert.equal((await patch(p, ben, late(`Ben ${n}`), as(bens))).body.kept, true);
    assert.equal((await patch(p, owner, { content: text(`owner ${n}`) })).status, 200);
  }
  assert.deepEqual(await askedOf(p, ann), ['Ann 3']);
  assert.deepEqual(await askedOf(p, ben), ['Ben 3']);
  // The two entries interrupt the owner's own once: what the owner writes goes on being joined.
  assert.deepEqual((await history(p)).filter((e) => !e.asked).map((e) => e.words), ['the page', 'owner 3']);
  await patch(p, ann, late('Ann, other tab'), as(second));
  assert.deepEqual(await askedOf(p, ann), ['Ann 3', 'Ann, other tab']);
  // The id of somebody else is a question of one's own.
  assert.equal((await patch(p, ben, late('Ben with the id of Ann'), as(first))).body.kept, true);
  assert.deepEqual(await askedOf(p, ann), ['Ann 3', 'Ann, other tab']);
  assert.deepEqual(await askedOf(p, ben), ['Ben 3', 'Ben with the id of Ann']);
  // On another page the same id is another entry, too.
  const q = await page('Another page');
  await patch(q, ann, late('elsewhere'), as(first));
  assert.deepEqual([await askedOf(p, ann), await askedOf(q, ann)], [['Ann 3', 'Ann, other tab'], ['elsewhere']]);
});

test('after 24 hours an entry is not written into any more', async () => {
  const p = await page('A day');
  const id = randomUUID();
  await patch(p, ann, late('yesterday'), as(id));
  await superC.query(`UPDATE page_versions SET created_at = created_at - interval '25 hours' WHERE page_id = $1`, [p.id]);
  await patch(p, ann, late('today'), as(id));
  assert.deepEqual(await askedOf(p, ann), ['yesterday', 'today']);
});

test('no entry for what the page or its history has already, and no second copy once the save got through', async () => {
  const p = await page('No copy', 'one');
  const id = randomUUID();
  assert.equal((await patch(p, ann, late('one'), as(id))).body.kept, true, 'on the page');
  await patch(p, ben, { content: text('two') });
  await patch(p, owner, { content: text('three') });
  assert.equal((await patch(p, ann, late('two'), as(id))).body.kept, true, 'in the history');
  assert.deepEqual(await askedOf(p, ann), []);
  // The words of somebody else's question may still change, so they are not enough.
  await patch(p, ben, late('the same'), as(randomUUID()));
  await patch(p, ann, late('the same'), as(id));
  assert.deepEqual(await askedOf(p, ann), ['the same']);

  // "Keep mine", for a member: once in the history, and the entry of the question is gone.
  await patch(p, ann, late('mine'), as(id));
  assert.equal((await patch(p, ann, { content: text('mine') }, answered(id))).status, 200);
  assert.deepEqual(await askedOf(p, ann), []);
  assert.deepEqual((await history(p)).filter((e) => e.words === 'mine').length, 1);
  assert.deepEqual(await askedOf(p, ben), ['the same'], "somebody else's stays");
  // What was not stored stays.
  await patch(p, ann, late('mine, longer'), as(id));
  await patch(p, ann, { content: text('mine, shorter') }, answered(id));
  assert.deepEqual(await askedOf(p, ann), ['mine, longer']);

  // An ordinary save does not look for a second copy, whatever id it has: it costs what it did.
  await patch(p, ann, late('ordinary'), as(id));
  await patch(p, ann, { content: text('ordinary') }, as(id));
  assert.deepEqual(await askedOf(p, ann), ['ordinary']);

  // The same for the first text of a page.
  const empty = await createPage(app, owner, 'No copy, empty', { visibility: 'workspace' });
  assert.deepEqual((await post(empty, ann, { content: text('first') }, only(id))).body.kept, true);
  assert.equal((await history({ id: empty })).at(-1)!.words, 'first');
  assert.equal((await post(empty, ann, { content: text('first') }, answered(id))).status, 200);
  assert.deepEqual((await history({ id: empty })).filter((e) => e.words === 'first').map((e) => e.asked), [false]);
});

test('a request that only keeps never writes the page, whatever else it says', async () => {
  const p = await page('Only kept');
  const guest = await inviteNewGuest(app, superC, owner, p.id, 'editor', 'kept-only');
  const before = await stored(p);
  const { version } = before[0];
  let n = 0;
  for (const who of [ann, guest]) {
    for (const extra of [{}, { force: true }, { baseVersion: version }, { baseVersion: version, force: true }, { baseVersion: 2_147_483_647 }]) {
      const id = randomUUID();
      const words = `only ${++n}`;
      const answer = await patch(p, who, { content: text(words), ...extra }, only(id));
      assert.equal(answer.status, 409);
      assert.equal(answer.body.currentVersion, version);
      assert.equal(answer.body.kept, true);
      assert.ok((await askedOf(p, who)).includes(words));
    }
    const answer = await post(p.id, who, { content: text(`only new ${n}`) }, only(randomUUID()));
    assert.deepEqual([answer.status, answer.body.currentVersion, answer.body.kept], [409, version, true]);
    // Without an id nothing is kept, and still nothing written.
    for (const headers of [{ 'x-keep-only': '1' }, { 'x-keep-only': '0' }, { 'x-keep-only': '' }] as Headers[]) {
      assert.deepEqual(Object.hasOwn((await patch(p, who, { content: text('x'), force: true }, headers)).body, 'kept'), false);
      assert.equal((await post(p.id, who, { content: text('x') }, headers)).status, 409);
    }
  }
  for (const body of [{ type: 'paragraph' }, { type: 'paragraph', content: 'x' }, { props: { a: 1 } }, { position: 'Z' }, { content: null }]) {
    assert.deepEqual((await patch(p, ann, body, only(randomUUID()))).body.kept, false);
  }
  assert.equal((await post(p.id, ann, { type: 'paragraph', content: 'x' }, only(randomUUID()))).body.kept, false);
  assert.deepEqual(await stored(p), before);
  // A text for a block that is not the document of a page has no page history to go to.
  const single = await post(p.id, ann, { type: 'paragraph', content: 'a single block' });
  assert.equal(single.status, 200);
  const kept = (await askedOf(p, ann)).length;
  const answer = await patch({ id: p.id, block: single.body.id as string }, ann, { content: text('not a document') }, only(randomUUID()));
  assert.deepEqual([answer.status, answer.body.kept, (await askedOf(p, ann)).length], [409, false, kept]);

  // A page without any text: nothing is created there either.
  const empty = await createPage(app, owner, 'Only kept, empty', { visibility: 'workspace' });
  const visitor = await inviteNewGuest(app, superC, owner, empty, 'editor', 'kept-empty');
  for (const who of [ann, visitor]) {
    const answer = await post(empty, who, { content: text(`into nothing ${who.name}`) }, only(randomUUID()));
    assert.deepEqual([answer.status, answer.body.currentVersion, answer.body.kept], [409, 0, true]);
    assert.deepEqual(await askedOf({ id: empty }, who), [`into nothing ${who.name}`]);
  }
  assert.deepEqual(await stored({ id: empty, block: '' }), []);
});

test('a save that waits because somebody else is live: its text is kept at once, for a member and a guest, and nobody has to start over', async () => {
  const p = await page('Live');
  const guest = await inviteNewGuest(app, superC, owner, p.id, 'editor', 'kept-live');
  const there = await connectEditor(base, ben.token, p.id);
  const before = await stored(p);
  for (const who of [ann, guest]) {
    const alone = { 'x-only-if-alone': '1' };
    const save = { content: text(`frozen ${who.name}`), baseVersion: before[0].version };
    const plain = await patch(p, who, save, alone);
    assert.equal(plain.status, 412);
    assert.deepEqual(Object.keys(plain.body), ['error']);
    assert.deepEqual(await patch(p, who, save, { ...alone, ...as(randomUUID()) }), { status: 412, body: { ...plain.body, kept: true } });
    assert.deepEqual(await askedOf(p, who), [`frozen ${who.name}`]);
  }
  const made = await post(p.id, guest, { content: text('first') }, { 'x-only-if-alone': '1', ...as(randomUUID()) });
  assert.equal(made.status, 412);
  assert.equal(made.body.kept, true);
  assert.deepEqual(await stored(p), before);
  assert.deepEqual(there.told.filter((type) => type !== 'ready'), []);
  there.ws.close();
});

/** The page has the text of the question by now, and that entry is the newest one. */
async function askedForWhatIsThere(title: string) {
  const p = await page(title, 'first');
  const id = randomUUID();
  await patch(p, ben, { content: text('there') });
  await patch(p, ann, late('mine'), as(id));
  await patch(p, ann, late('there'), as(id));
  assert.deepEqual((await history(p)).at(-1), { words: 'there', author: ann.userId, asked: true });
  return p;
}

test('somebody types live on a page that has the text of the newest question: their words do not go into that entry', async () => {
  const p = await askedForWhatIsThere('Live after a question');
  const there = await connectEditor(base, ben.token, p.id);
  there.type(' and on');
  await until('the live words are stored', async () => (await stored(p))[0].content.includes('and on'));
  const entries = await history(p);
  assert.deepEqual(entries.filter((e) => e.asked), [{ words: 'there', author: ann.userId, asked: true }]);
  assert.deepEqual(entries.filter((e) => e.words.includes('and on')).map((e) => [e.author, e.asked]), [[ben.userId, false]]);
  there.ws.close();
});

for (const how of ['writes over', 'deletes'] as const) {
  test(`a public link ${how} a text that only the entry of a question holds: the text gets an entry that nobody can change any more`, async () => {
    const p = await askedForWhatIsThere(`Link ${how}`);
    await superC.query(`DELETE FROM page_versions WHERE page_id = $1 AND content_hash NOT LIKE 'asked:%'`, [p.id]);
    const shared = await app.inject({ method: 'POST', url: `/pages/${p.id}/share`, headers: auth(ann.token), payload: { permission: 'edit' } });
    const { token } = JSON.parse(shared.body) as { token: string };
    const [{ version }] = await stored(p);
    const res =
      how === 'deletes'
        ? await app.inject({ method: 'DELETE', url: `/share/${token}/blocks/${p.block}` })
        : await app.inject({ method: 'POST', url: `/share/${token}/blocks`, payload: { blockId: p.block, position: 'V', type: 'doc', content: text('visitor'), baseVersion: version, writer: randomUUID() } });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual((await history(p)).filter((e) => e.words === 'there').map((e) => e.asked).sort(), [false, true]);
  });
}

test('a guest who edits gets the same: one entry for a question, no second copy, and never a page link', async () => {
  const p = await page('Guest');
  const guest = await inviteNewGuest(app, superC, owner, p.id, 'editor', 'kept-guest');
  const id = randomUUID();
  const plain = await patch(p, guest, late('g'));
  assert.deepEqual(Object.keys(plain.body), ['error', 'currentVersion']);
  for (const words of ['guest 1', 'guest 2']) assert.deepEqual(await patch(p, guest, late(words), as(id)), { status: 409, body: { ...plain.body, kept: true } });
  assert.deepEqual(await askedOf(p, guest), ['guest 2']);
  const { version } = (await stored(p))[0];
  assert.equal((await patch(p, guest, { content: text('guest 2'), baseVersion: version }, answered(id))).status, 200);
  assert.deepEqual((await history(p)).filter((e) => e.words === 'guest 2').map((e) => e.asked), [false]);

  // Nor a member on such a page: the save itself would be refused for it, and so would a restore.
  const link = JSON.stringify({ type: 'doc', content: [{ type: 'pageLink', attrs: { pageId: p.id } }] });
  const entries = await history(p);
  for (const who of [guest, ann]) assert.deepEqual((await patch(p, who, { content: link, baseVersion: 1_000_000 }, as(randomUUID()))).body.kept, false);
  assert.deepEqual(await history(p), entries);
  const inside = await page('Members only');
  assert.equal((await patch(inside, ann, { content: link, baseVersion: 1_000_000 }, as(randomUUID()))).body.kept, true);
});

test('what is kept is checked as a save is: what no page may hold is taken out, and what is no document is not kept', async () => {
  const p = await page('Checked');
  const dirty = {
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'clean' }] },
      { type: 'image', attrs: { src: 'https://example.com/x.png' } },
      { type: 'script', content: [{ type: 'text', text: 'alert(1)' }] },
    ],
  };
  assert.equal((await patch(p, ann, { content: JSON.stringify(dirty), baseVersion: 1_000_000 }, as(randomUUID()))).body.kept, true);
  const { rows } = await superC.query(`SELECT content FROM page_versions WHERE page_id = $1 AND content_hash LIKE 'asked:%'`, [p.id]);
  assert.deepEqual(rows, [{ content: { type: 'doc', content: [dirty.content[0]] } }]);
  const before = await history(p);
  const deep = `{"type":"doc","content":[${'{"type":"blockquote","content":['.repeat(80)}${']}'.repeat(80)}]}`;
  for (const content of ['no JSON', '[]', deep]) {
    assert.deepEqual((await patch(p, ann, { content, baseVersion: 1_000_000 }, as(randomUUID()))).body.kept, false, content.slice(0, 20));
  }
  // An id that is none is as good as no id.
  for (const id of ['1', randomUUID().toUpperCase(), `${randomUUID()}0`, "x' OR true --"]) {
    assert.equal(Object.hasOwn((await patch(p, ann, late('no id'), as(id))).body, 'kept'), false, id);
  }
  assert.deepEqual(await history(p), before);
});

test('nobody gets into the history of a page that they may not write, and the answer is the one of a plain save', async () => {
  const p = await page('Rights');
  const [reads, comments] = [await inviteNewGuest(app, superC, owner, p.id, 'viewer', 'kept-reads'), await inviteNewGuest(app, superC, owner, p.id, 'commenter', 'kept-comments')];
  const before = await history(p);
  const keep = (who: Actor, question: string = randomUUID()) => sqlAs(who.userId, 'SELECT public.keep_refused_text($1, $2, $3) AS kept', p.id, text('not allowed'), question);
  for (const who of [stranger, viewer, reads, comments]) {
    const plain = await patch(p, who, late('not allowed'));
    assert.ok([403, 404].includes(plain.status));
    for (const headers of [as(randomUUID()), only(randomUUID())]) assert.deepEqual(await patch(p, who, late('not allowed'), headers), plain);
    const made = await post(p.id, who, { content: text('not allowed') });
    assert.ok([403, 404].includes(made.status));
    for (const headers of [as(randomUUID()), only(randomUUID())]) assert.deepEqual(await post(p.id, who, { content: text('not allowed') }, headers), made);
    await assert.rejects(keep(who), /forbidden/, 'the database says the same by itself');
  }
  assert.deepEqual(await history(p), before);

  // A right that is taken away while the question is open: the entry stays as it was.
  const id = randomUUID();
  await patch(p, ann, late('while allowed'), as(id));
  const refusedNow = async (why: RegExp) => {
    await assert.rejects(keep(ann, id), why);
    assert.deepEqual(await askedOf(p, ann), ['while allowed']);
  };
  const lock = async (locked: boolean) => {
    const res = await app.inject({ method: 'PATCH', url: `/pages/${p.id}`, headers: auth(owner.token), payload: { locked } });
    assert.equal(res.statusCode, 200, res.body);
  };
  await lock(true);
  assert.equal((await patch(p, ann, late('locked'), only(id))).status, 403);
  await refusedNow(/forbidden/);
  assert.equal((await patch(p, owner, late('the owner may'), as(randomUUID()))).body.kept, true);
  await lock(false);
  await superC.query(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [p.id]);
  await refusedNow(/page not found/);
  await superC.query(`UPDATE pages SET deleted_at = NULL WHERE id = $1`, [p.id]);
  await superC.query(`UPDATE users SET disabled_at = now() WHERE id = $1`, [ann.userId]);
  await refusedNow(/forbidden/);
  await superC.query(`UPDATE users SET disabled_at = NULL WHERE id = $1`, [ann.userId]);
  await superC.query(`UPDATE workspace_members SET role = 'viewer' WHERE user_id = $1 AND workspace_id = $2`, [ann.userId, owner.workspaceId]);
  await refusedNow(/forbidden/);
  await superC.query(`UPDATE workspace_members SET role = 'editor' WHERE user_id = $1 AND workspace_id = $2`, [ann.userId, owner.workspaceId]);
  await assert.rejects(sqlAs('', 'SELECT public.keep_refused_text($1, $2, $3)', p.id, text('x'), id), /forbidden/);
  // Straight to the database: neither another form of id, nor something that is no document.
  for (const question of ['', 'x', `${id}%`]) await assert.rejects(keep(ann, question), /invalid text or question/);
  await assert.rejects(sqlAs(ann.userId, 'SELECT public.keep_refused_text($1, $2, $3)', p.id, '{"type":"paragraph"}', id), /type=doc/);
  // Another person cannot take the entry away, not even with its id.
  await superC.query(`INSERT INTO page_versions (id, workspace_id, page_id, author_user_id, author_kind, reason, content, content_hash, created_at)
    SELECT gen_random_uuid()::text, workspace_id, page_id, NULL, 'system', 'edit', content, 'x', now() FROM page_versions WHERE page_id = $1 AND content_hash LIKE 'asked:%' AND author_user_id = $2`, [p.id, ann.userId]);
  await sqlAs(ben.userId, 'SELECT public.drop_kept_copy($1, $2)::text', p.id, id);
  assert.deepEqual(await askedOf(p, ann), ['while allowed']);
  await sqlAs(ann.userId, 'SELECT public.drop_kept_copy($1, $2)::text', p.id, id);
  assert.deepEqual(await askedOf(p, ann), []);
});

test('nobody fills the history of a page: 2,000 entries or 50 MB for each person, page and day', async () => {
  const fill = (p: Page, n: number, content: string, who: Actor) =>
    superC.query(
      `WITH big AS MATERIALIZED (SELECT ${content} AS content)
       INSERT INTO page_versions (id, workspace_id, page_id, author_user_id, author_kind, reason, content, content_hash, created_at)
       SELECT gen_random_uuid()::text, $1, $2, $3, 'user', 'edit', big.content, 'asked:' || i, now() FROM big, generate_series(1, ${n}) i`,
      [owner.workspaceId, p.id, who.userId],
    );
  const many = await page('Many');
  const id = randomUUID();
  await patch(many, ann, late('before'), as(id));
  await fill(many, 1_998, `'{}'::jsonb`, ann);
  assert.equal((await patch(many, ann, late('the last one'), as(randomUUID()))).body.kept, true);
  assert.equal((await patch(many, ann, late('one too many'), as(randomUUID()))).body.kept, false);
  assert.equal((await patch(many, ann, late('goes on'), as(id))).body.kept, true, 'an entry that is there is brought up to date');
  assert.equal((await patch(many, ben, late('Ben'), as(randomUUID()))).body.kept, true, 'somebody else is not concerned');
  await superC.query(`UPDATE page_versions SET created_at = created_at - interval '1 day' WHERE page_id = $1`, [many.id]);
  assert.equal((await patch(many, ann, late('the next day'), as(randomUUID()))).body.kept, true);

  const large = await page('Large');
  await patch(large, ann, late('small'), as(id));
  await fill(large, 6, `to_jsonb((SELECT string_agg(md5(i::text), '') FROM generate_series(1, 400000) i))`, ann);
  const { rows } = await superC.query(`SELECT sum(pg_column_size(content))::int AS size FROM page_versions WHERE page_id = $1`, [large.id]);
  assert.ok(rows[0].size > 50_000_000, `${rows[0].size}`);
  assert.equal((await patch(large, ann, late('too much'), as(randomUUID()))).body.kept, false);
  assert.equal((await patch(large, ann, late('grown'), as(id))).body.kept, false, 'nor may a small entry grow');
  await superC.query(`DELETE FROM page_versions WHERE page_id = ANY($1)`, [[many.id, large.id]]);
});

test('the words of a refused save do not hide a real change from the audit log', async () => {
  const p = await page('Audit');
  const rows = async () => (await superC.query(`SELECT 1 FROM audit_log WHERE target_id = $1 AND actor_user_id = $2 AND action = 'page.content_update'`, [p.id, ann.userId])).rows.length;
  await patch(p, ann, late('refused'), as(randomUUID()));
  assert.equal(await rows(), 0);
  await patch(p, ann, { content: text('changed') });
  assert.equal(await rows(), 1);
  await patch(p, ann, { content: text('changed again') });
  assert.equal(await rows(), 1, 'once in five minutes, as before');
});

test('when the history cannot be written the answer says so, and a save that got through stands', async () => {
  const p = await page('Failing');
  for (const how of ['refused', 'missing'] as const) {
    const id = randomUUID();
    const failed = await withoutFunction('keep_refused_text', how, () => patch(p, ann, late(`lost ${how}`), as(id)));
    assert.deepEqual([failed.status, failed.body.kept], [409, false]);
    assert.equal((await patch(p, ann, late(`lost ${how}`), as(id))).body.kept, true, 'the next try');
    const saved = await withoutFunction('drop_kept_copy', how, () => patch(p, ann, { content: text(`lost ${how}`) }, answered(id)));
    assert.equal(saved.status, 200);
    assert.equal((await history(p)).filter((e) => e.words === `lost ${how}`).length, 2);
  }
  // A document that is gone: the save is not refused because of somebody else.
  assert.equal((await patch({ ...p, block: randomUUID() }, ann, late('x'), as(randomUUID()))).status, 404);
});
