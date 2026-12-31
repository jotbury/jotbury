// A public edit link replaces only the version its page has shown, and what it replaces stays in the page history.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { closeAllCollabRooms, setCollabWriterForTest } from '../src/collab/rooms.ts';
import { closeDatabasePools } from '../src/db.ts';
import { type Actor, auth, createPage, paragraph, registerActor, SUPER_CFG, writeDoc } from './guests-helpers.ts';
import { connectEditor, until } from './helpers/live-editor.ts';

let app: ReturnType<typeof buildApp>;
let superC: pg.Client;
let port: number;
let ann: Actor;

before(async () => {
  setCollabWriterForTest({ materializeDebounceMs: 100 }); // what is typed is on the page in a moment, not after three seconds
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
  port = (app.server.address() as AddressInfo).port;
  ann = await registerActor(app, 'link-ann');
});

after(async () => {
  await closeAllCollabRooms();
  await app?.close();
  await superC?.end();
  await closeDatabasePools();
});

interface Shared {
  page: string;
  /** The page's document; 'none' while nobody has written the page. */
  block: string;
  link: string;
}

/** A page of ann's with these words (or one that nobody has written), and a public link to it. */
async function shared(words: string | null, permission = 'edit'): Promise<Shared> {
  const page = await createPage(app, ann, 'Shared', { visibility: 'workspace' });
  const block = words === null ? 'none' : (await writeDoc(app, ann, page, paragraph(words))).id;
  const res = await app.inject({ method: 'POST', url: `/pages/${page}/share`, headers: auth(ann.token), payload: { permission } });
  assert.equal(res.statusCode, 200, res.body);
  return { page, block, link: (JSON.parse(res.body) as { token: string }).token };
}

/** A visitor's save. `version`: what the visitor's page holds; left out, as an older web app sends it. */
async function save(to: Shared, words: string, version?: unknown, over: object = {}) {
  const payload = { blockId: to.block, position: 'V', type: 'doc', content: JSON.stringify(paragraph(words)), baseVersion: version, ...over };
  const res = await app.inject({ method: 'POST', url: `/share/${to.link}/blocks`, payload });
  return { status: res.statusCode, body: JSON.parse(res.body) as { id: string; version: number; error?: string; stored?: { id: string; version: number } | null } };
}

/** A save that was refused: the answer says where the page's document is now, and holds nothing of what is in it. */
const refusedAt = (to: Shared, version: number) => ({ status: 409, body: { error: 'conflict', stored: { id: to.block, position: 'V', version } } });

const wordsOf = (content: unknown): string => [...JSON.stringify(content).matchAll(/"text":"([^"]*)"/g)].map((m) => m[1]).join(' ');

async function docs(page: string) {
  const { rows } = await superC.query(`SELECT id, version, content FROM blocks WHERE page_id = $1 AND type = 'doc' AND deleted_at IS NULL`, [page]);
  return rows.map((r) => ({ id: r.id as string, version: r.version as number, words: wordsOf(JSON.parse(r.content as string)) }));
}

/** The page history as a member sees it, newest first: who, and which words. */
async function history(page: string): Promise<string[]> {
  const res = await app.inject({ method: 'GET', url: `/pages/${page}/versions`, headers: auth(ann.token) });
  const { items } = JSON.parse(res.body) as { items: { id: string; author: { id: string | null; name: string } }[] };
  return Promise.all(
    items.map(async ({ id, author }) => {
      const one = await app.inject({ method: 'GET', url: `/pages/${page}/versions/${id}`, headers: auth(ann.token) });
      return `${author.name === 'System' && author.id === null ? 'System' : author.id === ann.userId ? 'ann' : '?'}: ${wordsOf(JSON.parse(one.body))}`;
    }),
  );
}

/** Moves the page's history into the past. */
const age = (page: string, minutes: number) =>
  superC.query(
    `UPDATE page_versions SET created_at = created_at - make_interval(mins => $2), merged_at = merged_at - make_interval(mins => $2) WHERE page_id = $1`,
    [page, minutes],
  );

test('a save of the version that is stored is taken, one of any other changes nothing', async () => {
  const to = await shared('hello');
  const first = await save(to, 'hello you', 1);
  assert.deepEqual([first.status, first.body.version], [200, 2]);
  for (const version of [1, 3, 0]) assert.deepEqual(await save(to, 'late', version), refusedAt(to, 2));
  assert.deepEqual(await docs(to.page), [{ id: to.block, version: 2, words: 'hello you' }]);
  assert.deepEqual(await history(to.page), ['System: hello you', 'ann: hello']);
  assert.equal((await save(to, 'hello you two', 2)).status, 200);
});

test('a save that does not say which version it goes on from is taken as before', async () => {
  const to = await shared('hello');
  await writeDoc(app, ann, to.page, paragraph('changed by ann'));
  assert.equal((await save(to, 'from an old tab')).status, 200);
  assert.deepEqual(await history(to.page), ['System: from an old tab', 'ann: changed by ann']);
});

test('the version of one save is not taken for that of the next on the same connection', async () => {
  const to = await shared('hello');
  assert.equal((await save(to, 'hello you', 1)).status, 200); // what is set for a transaction that fails is gone anyway
  for (let i = 0; i < 25; i++) assert.equal((await save(to, `no version ${i}`)).status, 200); // more than there are connections
});

test('only a whole number that fits is a version', async () => {
  const to = await shared('hello');
  for (const version of [-1, 1.5, '1', null, 2 ** 31]) assert.equal((await save(to, 'x', version)).status, 400, String(version));
});

test('a page nobody has written: the first words are stored, and only the first visitor’s', async () => {
  const to = await shared(null);
  const answers = await Promise.all([save(to, 'one', 0), save(to, 'two', 0), save(to, 'three', 0)]);
  assert.deepEqual(answers.map((a) => a.status).sort(), [200, 409, 409]);
  const taken = answers.findIndex((a) => a.status === 200);
  const words = ['one', 'two', 'three'][taken];
  assert.deepEqual(await docs(to.page), [{ id: answers[taken].body.id, version: 1, words }]);
  assert.deepEqual((await history(to.page))[0], `System: ${words}`);
});

test('of saves at the same time that go on from the same version one is taken', async () => {
  const to = await shared('hello');
  const member = app.inject({
    method: 'PATCH',
    url: `/blocks/${to.block}`,
    headers: auth(ann.token),
    payload: { content: JSON.stringify(paragraph('by ann')), baseVersion: 1 },
  });
  const visitors = await Promise.all(Array.from({ length: 6 }, (_, i) => save(to, `visitor ${i}`, 1)));
  const statuses = [(await member).statusCode, ...visitors.map((v) => v.status)].sort();
  assert.deepEqual(statuses, [200, 409, 409, 409, 409, 409, 409]);
  assert.equal((await docs(to.page))[0].version, 2);
});

test('the id of a block on another page answers like one that does not exist, and nothing there is touched', async () => {
  const other = await shared('secret');
  for (const [words, version] of [['hello', 1], ['hello', 0], [null, 1], [null, 0], [null, undefined]] as const) {
    const answers = [];
    for (const blockId of [other.block, 'no-such-block']) {
      const { status, body } = await save(await shared(words), 'x', version, { blockId });
      answers.push([status, body.error, body.version, body.id === blockId]);
    }
    assert.deepEqual(answers[0], answers[1], `${words} ${version}`);
  }
  assert.deepEqual(await docs(other.page), [{ id: other.block, version: 1, words: 'secret' }]);
  assert.deepEqual(await history(other.page), ['ann: secret']);
});

test('a link that is withdrawn, expired or only for reading, and a page in the bin: refused with and without a version, no entry', async () => {
  const refused = async (to: Shared, status: number) => {
    for (const version of [1, 7, undefined]) assert.equal((await save(to, 'x', version)).status, status);
    const { rows } = await superC.query('SELECT count(*)::int AS n FROM page_versions WHERE page_id = $1', [to.page]);
    assert.equal(rows[0].n, 1);
  };
  await refused(await shared('hello', 'view'), 403);
  const expired = await shared('hello');
  await superC.query(`UPDATE page_shares SET expires_at = now() - interval '1 minute' WHERE token = $1`, [expired.link]);
  await refused(expired, 404);
  const withdrawn = await shared('hello');
  assert.equal((await app.inject({ method: 'DELETE', url: `/pages/${withdrawn.page}/share`, headers: auth(ann.token) })).statusCode, 200);
  await refused(withdrawn, 404);
  const binned = await shared('hello');
  await superC.query('UPDATE pages SET deleted_at = now() WHERE id = $1', [binned.page]);
  await refused(binned, 404);
});

test('a locked page: refused with and without a version, and the history stays as it is', async () => {
  const to = await shared('hello');
  await superC.query('UPDATE pages SET locked = true WHERE id = $1', [to.page]);
  for (const version of [1, undefined]) assert.ok((await save(to, 'x', version)).status >= 400);
  assert.deepEqual(await docs(to.page), [{ id: to.block, version: 1, words: 'hello' }]);
  assert.deepEqual(await history(to.page), ['ann: hello']);
});

test('what somebody typed for an hour is one entry for every five minutes, and the text before it stays', async () => {
  const to = await shared('before');
  for (let i = 1; i <= 60; i++) {
    assert.equal((await save(to, `typed ${i}`, i)).status, 200);
    await age(to.page, 1); // a save every minute
  }
  const hour = Array.from({ length: 12 }, (_, i) => `System: typed ${60 - 5 * i}`);
  assert.deepEqual(await history(to.page), [...hour, 'ann: before']);
  await age(to.page, 2);
  assert.equal((await save(to, 'after a pause', 61)).status, 200);
  assert.deepEqual(await history(to.page), ['System: after a pause', ...hour, 'ann: before']);
});

test('what one visitor wrote stays in the history when another visitor replaces it right after', async () => {
  const to = await shared('before');
  const [one, two] = [randomUUID(), randomUUID()];
  assert.equal((await save(to, 'by the first', 1, { writer: one })).status, 200);
  assert.equal((await save(to, 'by the first visitor', 2, { writer: one })).status, 200);
  assert.equal((await save(to, 'all gone', 3, { writer: two })).status, 200);
  assert.equal((await save(to, 'an old tab', undefined)).status, 200); // says neither
  assert.equal((await save(to, 'an old tab, still', undefined)).status, 200);
  assert.deepEqual(await history(to.page), ['System: an old tab, still', 'System: all gone', 'System: by the first visitor', 'ann: before']);
});

test('a member can bring back what a visitor replaced', async () => {
  const to = await shared('before');
  await save(to, 'all gone', 1);
  const list = JSON.parse((await app.inject({ method: 'GET', url: `/pages/${to.page}/versions`, headers: auth(ann.token) })).body).items;
  const restored = await app.inject({ method: 'POST', url: `/pages/${to.page}/versions/${list[1].id}/restore`, headers: auth(ann.token) });
  assert.equal(restored.statusCode, 200, restored.body);
  assert.equal((await docs(to.page))[0].words, 'before');
  assert.deepEqual(await save(to, 'late', 2), refusedAt(to, 3));
});

test('a text that has no entry of its own gets one before it is replaced', async () => {
  const to = await shared('by ann');
  // As visitors’ saves were until now: stored, without an entry.
  await superC.query(`UPDATE blocks SET content = $2, updated_by = NULL, version = 2 WHERE id = $1`, [to.block, JSON.stringify(paragraph('an earlier visitor'))]);
  await save(to, 'new', 2);
  assert.deepEqual(await history(to.page), ['System: new', 'System: an earlier visitor', 'ann: by ann']);
  // The same for a member’s text.
  await superC.query(`UPDATE blocks SET content = $2, updated_by = $3, version = 4 WHERE id = $1`, [to.block, JSON.stringify(paragraph('ann again')), ann.userId]);
  await save(to, 'newer', 4);
  assert.deepEqual((await history(to.page)).slice(0, 3), ['System: newer', 'ann: ann again', 'System: new']);
  const { rows } = await superC.query('SELECT author_kind FROM page_versions WHERE page_id = $1 ORDER BY created_at DESC', [to.page]);
  assert.deepEqual(rows.map((r) => r.author_kind), ['system', 'user', 'system', 'system', 'user']);
});

test('an entry that live editing left without a name is not written over', async () => {
  const to = await shared('hello');
  await superC.query(
    `INSERT INTO page_versions (id, workspace_id, page_id, author_kind, reason, title, content, content_hash, created_at)
     SELECT gen_random_uuid()::text, workspace_id, page_id, 'system', 'edit', 'Shared', $2::jsonb, 'x', now() FROM blocks WHERE id = $1`,
    [to.block, JSON.stringify(paragraph('live'))],
  );
  await superC.query('UPDATE blocks SET content = $2 WHERE id = $1', [to.block, JSON.stringify(paragraph('live'))]);
  await save(to, 'visitor', 1);
  assert.deepEqual(await history(to.page), ['System: visitor', 'System: live', 'ann: hello']);
});

test('nothing in the entry says who the visitor was', async () => {
  const to = await shared('hello');
  await save(to, 'visitor', 1);
  const { rows } = await superC.query('SELECT * FROM page_versions WHERE page_id = $1 ORDER BY created_at DESC LIMIT 1', [to.page]);
  const { id: _id, workspace_id: _ws, page_id: _page, created_at: _at, content: _content, content_hash: hash, ...rest } = rows[0];
  assert.deepEqual(rest, { author_user_id: null, author_kind: 'system', reason: 'edit', title: 'Shared', icon: null, merged_at: null });
  assert.match(hash, /^share:[0-9a-f]{64}$/);
  assert.equal((await save(to, 'x', 2, { writer: 'Ann from 192.0.2.7' })).status, 400, 'only a random number is taken');
});

test('a save of an unchanged text, a text that is no document, and other blocks leave no entry', async () => {
  const to = await shared('hello');
  await superC.query('UPDATE blocks SET content = $2 WHERE id = $1', [to.block, JSON.stringify(paragraph('hello'))]);
  assert.equal((await save(to, 'hello', 1)).status, 200);
  const made = await app.inject({ method: 'POST', url: '/blocks', headers: auth(ann.token), payload: { pageId: to.page, type: 'text', content: '"a line"', position: 'W' } });
  const line = await save(to, 'x', 99, { blockId: (JSON.parse(made.body) as { id: string }).id, type: 'paragraph', content: '"another line"' });
  assert.equal(line.status, 200, 'the version is that of the document');
  assert.deepEqual(await history(to.page), ['ann: hello']);

  // An older API could store what is no document.
  await superC.query(`SELECT * FROM share_upsert_block($1, $2, NULL, 'V', 'doc', 'no JSON', '{}')`, [to.link, to.block]);
  assert.deepEqual(await history(to.page), ['ann: hello']);
  assert.equal((await save(to, 'visitor', 3)).status, 200);
  assert.deepEqual(await history(to.page), ['System: visitor', 'ann: hello']);
  await superC.query(`UPDATE blocks SET content = 'no JSON' WHERE id = $1`, [to.block]);
  assert.equal((await save(to, 'again', 4)).status, 200);
  assert.deepEqual(await history(to.page), ['System: again', 'System: visitor', 'ann: hello']);
});

test('words typed live and not saved yet are saved first, and the visitor who has not seen them is asked', async () => {
  const to = await shared('hello');
  const editor = await connectEditor(`http://127.0.0.1:${port}`, ann.token, to.page);
  editor.type('typed live');
  const answer = await save(to, 'visitor', 1);
  assert.deepEqual([answer.status, answer.body.stored?.id, answer.body.stored?.version], [409, to.block, 2]);
  await until('the live words are stored', async () => (await docs(to.page))[0].words.includes('typed live'));
  editor.ws.close();
});

/** Ann types on the page in the live editor; `instead`: she empties it first. */
async function typeLive(to: Shared, words: string, instead = false) {
  const editor = await connectEditor(`http://127.0.0.1:${port}`, ann.token, to.page);
  if (instead) editor.doc.getXmlFragment('default').delete(0, editor.doc.getXmlFragment('default').length);
  editor.type(words);
  await until(`${words} is stored`, async () => (await docs(to.page))[0].words.includes(words));
  editor.ws.close();
  await editor.closeCode;
}

test('what a member types live after a visitor is an entry of the member, and the visitor’s entry stays as it is', async () => {
  const to = await shared('hello');
  assert.equal((await save(to, 'hello visitor', 1)).status, 200);
  await typeLive(to, 'live');
  await typeLive(to, 'more');
  assert.deepEqual(await history(to.page), ['ann: more live hello visitor', 'System: hello visitor', 'ann: hello']);
});

test('a member who replaces a visitor’s words live leaves them in the history', async () => {
  const to = await shared('hello');
  assert.equal((await save(to, 'visitor', 1)).status, 200);
  await typeLive(to, 'all new', true);
  assert.deepEqual(await history(to.page), ['ann: all new', 'System: visitor', 'ann: hello']);
});

test('a visitor and a member in turns: each entry holds the words of one of them, under the right name', async () => {
  const to = await shared('hello');
  const writer = randomUUID();
  await typeLive(to, 'live');
  assert.equal((await save(to, 'visitor', 2, { writer })).status, 200);
  await writeDoc(app, ann, to.page, paragraph('saved by ann'));
  assert.equal((await save(to, 'visitor again', 4, { writer })).status, 200);
  assert.equal((await save(to, 'visitor again and on', 5, { writer })).status, 200);
  assert.deepEqual(await history(to.page), [
    'System: visitor again and on', 'ann: saved by ann', 'System: visitor', 'ann: live hello',
  ]);
});

test('a live save of the text that a visitor has stored adds no entry', async () => {
  const to = await shared('hello');
  await save(to, 'visitor', 1);
  const live = (words: string, version: number) =>
    superC.query('SELECT version, conflict FROM collab_materialise_doc($1, $2, $3, $4)', [to.page, JSON.stringify(paragraph(words)), version, ann.userId]);
  assert.deepEqual((await live('visitor', 2)).rows, [{ version: 3, conflict: false }]);
  assert.deepEqual(await history(to.page), ['System: visitor', 'ann: hello']);
  await live('visitor and ann', 3);
  assert.deepEqual(await history(to.page), ['ann: visitor and ann', 'System: visitor', 'ann: hello']);
});

test('the times of live entries are right in every time zone: they are joined for five minutes, and stand in order', async () => {
  const to = await shared('hello');
  await age(to.page, 10);
  for (const [i, zone] of ['America/Toronto', 'Asia/Tokyo', 'UTC'].entries()) {
    await superC.query(`SET TimeZone = '${zone}'`);
    await superC.query('SELECT 1 FROM collab_materialise_doc($1, $2, $3, $4)', [to.page, JSON.stringify(paragraph(`live ${i}`)), i + 1, ann.userId]);
  }
  await superC.query('RESET TimeZone');
  assert.deepEqual(await history(to.page), ['ann: live 2', 'ann: hello']);
  assert.equal((await save(to, 'visitor', 4)).status, 200);
  assert.deepEqual(await history(to.page), ['System: visitor', 'ann: live 2', 'ann: hello']);
  await age(to.page, 5);
  await superC.query('SELECT 1 FROM collab_materialise_doc($1, $2, $3, $4)', [to.page, JSON.stringify(paragraph('live 3')), 5, ann.userId]);
  await age(to.page, 4);
  await superC.query('SELECT 1 FROM collab_materialise_doc($1, $2, $3, $4)', [to.page, JSON.stringify(paragraph('live 4')), 6, ann.userId]);
  await age(to.page, 5);
  await superC.query('SELECT 1 FROM collab_materialise_doc($1, $2, $3, $4)', [to.page, JSON.stringify(paragraph('live 5')), 7, ann.userId]);
  assert.deepEqual((await history(to.page)).slice(0, 3), ['ann: live 5', 'ann: live 4', 'System: visitor']);
});

test('a refused save on a page without a document says that there is none', async () => {
  assert.deepEqual(await save(await shared(null), 'late', 3), { status: 409, body: { error: 'conflict', stored: null } });
});

// The budget of history entries that public links make on a page: 2,000 entries or 50 MB in 24 hours.

/** `count` entries of public links, `hours` old, each with a text of `bytes` bytes that cannot be compressed. The link is older. */
async function linkEntries(page: string, count: number, hours: number, bytes = 0, hash = 'share:somebody') {
  await superC.query(`UPDATE page_shares SET created_at = created_at - interval '30 hours' WHERE page_id = $1`, [page]);
  await superC.query(
    `INSERT INTO page_versions (id, workspace_id, page_id, author_kind, reason, content, content_hash, created_at)
     SELECT gen_random_uuid()::text, p.workspace_id, p.id, 'system', 'edit', t.text, $5, now() - make_interval(mins => ($3::float * 60)::int)
       FROM pages p, generate_series(1, $2),
            (SELECT to_jsonb(COALESCE(string_agg(md5(random()::text), ''), '')) AS text FROM generate_series(1, $4::int / 32)) t
      WHERE p.id = $1`,
    [page, count, hours, bytes, hash],
  );
}
const saveRaw = (to: Shared, words: string, baseVersion: number | undefined, writer = randomUUID()) =>
  app.inject({ method: 'POST', url: `/share/${to.link}/blocks`, payload: { blockId: to.block, position: 'V', type: 'doc', content: JSON.stringify(paragraph(words)), baseVersion, writer } });
const entries = async (page: string) => (await superC.query('SELECT count(*)::int AS n FROM page_versions WHERE page_id = $1', [page])).rows[0].n as number;

for (const [what, count, hours, bytes, hash] of [
  ['2,000 entries', 1999, 20, 0, 'share:somebody'],
  ['2,000 entries, some of them made to keep what a link replaced', 1999, 20, 0, 'replaced'],
  ['50 MB', 10, 20, 5_000_000, 'share:somebody'],
] as const) {
  test(`links have made ${what} in 24 hours: no further one, the answer says when, and nothing is changed`, async () => {
    const to = await shared('hello');
    await linkEntries(to.page, count, hours, bytes, hash);
    const writer = randomUUID();
    if (!bytes) assert.equal((await saveRaw(to, 'the last one', 1, writer)).statusCode, 200);
    const [before] = await docs(to.page);
    const made = await entries(to.page);
    const res = await saveRaw(to, 'too much', before.version);
    assert.equal(res.statusCode, 429, res.body);
    assert.deepEqual(JSON.parse(res.body), { error: 'too many changes through this link; try again later' });
    const wait = Number(res.headers['retry-after']);
    assert.ok(wait > 4 * 3600 - 120 && wait <= 4 * 3600, `the oldest entry is no longer counted in ${wait} s`);
    assert.deepEqual(await docs(to.page), [before]);
    assert.equal(await entries(to.page), made);
    if (!bytes) {
      assert.equal((await saveRaw(to, 'the last one, more', before.version, writer)).statusCode, 200, 'joining the own entry is free');
      assert.equal(await entries(to.page), made);
    }
    // Members are not concerned.
    await writeDoc(app, ann, to.page, paragraph('by ann'));
    assert.equal((await docs(to.page))[0].words, 'by ann');
    await age(to.page, 4 * 60 + 1);
    const [now] = await docs(to.page);
    assert.equal((await saveRaw(to, 'the next day', now.version)).statusCode, 200);
    if (bytes) await superC.query('DELETE FROM page_versions WHERE page_id = $1', [to.page]); // 50 MB for every run
  });
}

/** From now on until `undo` every row of this page written to the history or to the documents is an error that no route
 *  knows. Of this page only: other test files write to the same tables at the same time. */
async function noWrites(page: string) {
  await superC.query(`CREATE OR REPLACE FUNCTION test_no_writes() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'written'; END $$`);
  for (const table of ['page_versions', 'blocks']) {
    for (const [event, row] of [['INSERT', 'NEW'], ['UPDATE', 'NEW'], ['DELETE', 'OLD']]) {
      await superC.query(`CREATE TRIGGER test_no_${event} BEFORE ${event} ON ${table} FOR EACH ROW WHEN (${row}.page_id = '${page}') EXECUTE FUNCTION test_no_writes()`);
    }
  }
  return () => superC.query('DROP FUNCTION test_no_writes() CASCADE');
}

/** A save as a page of before sends it, without the version it goes on from. */
const oldSave = (to: Shared, content: string | null) =>
  app.inject({ method: 'POST', url: `/share/${to.link}/blocks`, payload: { blockId: to.block, position: 'V', type: 'doc', content } });

for (const [what, deleted, act] of [
  ['writes over it', false, (to: Shared) => saveRaw(to, 'visitor', 1)],
  ['saves no text at all', false, (to: Shared) => oldSave(to, null)],
  ['deletes it', false, (to: Shared) => app.inject({ method: 'DELETE', url: `/share/${to.link}/blocks/${to.block}` })],
  ['writes under the id of the deleted document', true, (to: Shared) => oldSave(to, JSON.stringify(paragraph('visitor')))],
] as const) {
  test(`the budget is used up and a member's text has no entry yet: a visitor who ${what} is refused before anything is written`, async () => {
    const to = await shared('hello');
    await linkEntries(to.page, 2000, 20);
    // As a page that was copied or came with a template: ann's words, and no entry that holds them.
    await superC.query('UPDATE blocks SET content = $2, updated_by = $3, deleted_at = $4 WHERE id = $1', [to.block, JSON.stringify(paragraph('only here')), ann.userId, deleted ? new Date() : null]);
    const row = async () => (await superC.query('SELECT content, version, updated_by, deleted_at FROM blocks WHERE id = $1', [to.block])).rows[0] as object;
    const before = await row();
    const made = await entries(to.page);
    const undo = await noWrites(to.page);
    try {
      const res = await act(to);
      assert.equal(res.statusCode, 429, res.body);
      assert.ok(Number(res.headers['retry-after']) > 3600);
    } finally {
      await undo();
    }
    assert.deepEqual(await row(), before);
    assert.equal(await entries(to.page), made);
    // A day later the same is taken, and ann's words are in the history.
    await age(to.page, 5 * 60);
    assert.equal((await act(to)).statusCode, 200);
    assert.ok((await history(to.page)).includes(`${deleted ? 'System' : 'ann'}: only here`));
  });
}

test('saves at the same moment: only as many as the budget still has room for', async () => {
  const to = await shared('hello');
  await linkEntries(to.page, 1997, 20);
  const made = await entries(to.page);
  const answers = await Promise.all(Array.from({ length: 8 }, (_, i) => saveRaw(to, `visitor ${i}`, undefined))); // as an old page saves: any version is replaced
  assert.deepEqual(answers.map((a) => a.statusCode).sort(), [200, 200, 200, 429, 429, 429, 429, 429]);
  assert.equal(await entries(to.page), made + 3);
});

test('the budget is used up: deleting and writing again, or the first words of a page, need an entry too', async () => {
  const to = await shared('hello');
  assert.equal((await saveRaw(to, 'visitor', 1)).statusCode, 200);
  assert.equal((await app.inject({ method: 'DELETE', url: `/share/${to.link}/blocks/${to.block}` })).statusCode, 200);
  const unwritten = await shared(null);
  for (const page of [to, unwritten]) {
    await linkEntries(page.page, 2000, 20);
    assert.equal((await saveRaw(page, 'again', 0)).statusCode, 429);
    assert.deepEqual(await docs(page.page), []);
    assert.equal(await entries(page.page), page === to ? 2002 : 2000);
  }
});

test('a save that begins within the budget keeps everything it replaces', async () => {
  const to = await shared('hello');
  await linkEntries(to.page, 1999, 20);
  await superC.query('UPDATE blocks SET content = $2, deleted_at = now() WHERE id = $1', [to.block, JSON.stringify(paragraph('only here'))]);
  assert.equal((await oldSave(to, JSON.stringify(paragraph('visitor')))).statusCode, 200);
  assert.deepEqual((await history(to.page)).slice(0, 2), ['System: visitor', 'System: only here']);
  assert.equal((await saveRaw(to, 'more', 2)).statusCode, 429);
});

test('what does not count: entries of members, of other pages, older ones, and those of a link that was withdrawn', async () => {
  const to = await shared('hello');
  const other = await shared('hello');
  await linkEntries(other.page, 2000, 1);
  await linkEntries(to.page, 2000, 25);
  await linkEntries(to.page, 2000, 1, 0, 'a member');
  assert.equal((await saveRaw(to, 'one', 1)).statusCode, 200);
  assert.equal((await saveRaw(other, 'one', 1)).statusCode, 429);
  // The way out for the owner: withdraw the link that somebody abuses, and share the page again.
  assert.equal((await app.inject({ method: 'DELETE', url: `/pages/${other.page}/share`, headers: auth(ann.token) })).statusCode, 200);
  const again = await app.inject({ method: 'POST', url: `/pages/${other.page}/share`, headers: auth(ann.token), payload: { permission: 'edit' } });
  const { token } = JSON.parse(again.body) as { token: string };
  assert.notEqual(token, other.link);
  assert.equal((await saveRaw({ ...other, link: token }, 'one', 1)).statusCode, 200);
});

test('ids and positions longer than anything Jotbury makes are refused before they reach the database', async () => {
  const to = await shared('hello');
  for (const field of ['blockId', 'parentId', 'position']) {
    assert.equal((await save(to, 'x', 1, { [field]: 'x'.repeat(101) })).status, 400, field);
    assert.equal((await save(to, 'x', 1, { [field]: 'x'.repeat(3000) })).status, 400, field);
  }
  assert.deepEqual(await docs(to.page), [{ id: to.block, version: 1, words: 'hello' }]);
  assert.equal((await save(to, 'x', 1, { parentId: null, position: 'x'.repeat(100) })).status, 200);
});

test('a line of the page does not become a second document, which nobody would see', async () => {
  const to = await shared('hello');
  const made = await app.inject({ method: 'POST', url: '/blocks', headers: auth(ann.token), payload: { pageId: to.page, type: 'text', content: '"a line"', position: 'W' } });
  const { id } = JSON.parse(made.body) as { id: string };
  for (const version of [undefined, 0, 1]) assert.equal((await save(to, 'second', version, { blockId: id })).status, 409, `${version}`);
  assert.deepEqual(await docs(to.page), [{ id: to.block, version: 1, words: 'hello' }]);
  assert.equal((await save(to, 'x', undefined, { blockId: id, type: 'todo', content: '"a task"' })).status, 200, 'it can still be another line');
});
