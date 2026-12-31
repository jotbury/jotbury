// What a stranger with a public edit link can add to the server: nothing that stays and grows, and one count of requests.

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
let limited: ReturnType<typeof buildApp>; // the same server with its request limits on, as in production
let superC: pg.Client;
let ann: Actor;

before(async () => {
  setCollabWriterForTest({ materializeDebounceMs: 100 }); // what is typed is on the page in a moment, not after three seconds
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
  await app.listen({ port: 0, host: '127.0.0.1' }); // for the live editor
  limited = buildApp({ rateLimitMax: 300 });
  ann = await registerActor(app, 'limits-ann');
});

after(async () => {
  await closeAllCollabRooms();
  await app?.close();
  await limited?.close();
  await superC?.end();
  await closeDatabasePools();
});

/** The refusal: besides the error only where this page's own document is, whatever block id was sent. */
async function refused(page: string) {
  const { rows } = await superC.query(`SELECT id, position, version FROM blocks WHERE page_id = $1 AND type = 'doc' AND deleted_at IS NULL`, [page]);
  return { status: 409, body: { error: 'conflict', stored: rows.length ? { ...(rows[0] as object) } : null } };
}
const TYPES = ['doc', 'text', 'paragraph', 'heading', 'heading_1', 'heading_2', 'heading_3', 'heading_4', 'bulleted_list', 'numbered_list', 'todo', 'quote', 'callout', 'code', 'divider', 'toggle'];

async function share(page: string): Promise<string> {
  const res = await app.inject({ method: 'POST', url: `/pages/${page}/share`, headers: auth(ann.token), payload: { permission: 'edit' } });
  assert.equal(res.statusCode, 200, res.body);
  return (JSON.parse(res.body) as { token: string }).token;
}

/** A page of ann's with these words (null: nobody has written it), and an edit link to it. */
async function shared(words: string | null) {
  const page = await createPage(app, ann, 'Shared', { visibility: 'workspace' });
  const block = words === null ? 'none' : (await writeDoc(app, ann, page, paragraph(words))).id;
  return { page, block, link: await share(page) };
}

async function save(link: string, blockId: string, words: string, over: object = {}) {
  const payload = { blockId, position: 'V', type: 'doc', content: JSON.stringify(paragraph(words)), ...over };
  const res = await app.inject({ method: 'POST', url: `/share/${link}/blocks`, payload });
  return { status: res.statusCode, body: JSON.parse(res.body) as { id: string; error?: string } };
}

const remove = async (link: string, blockId: string) =>
  (await app.inject({ method: 'DELETE', url: `/share/${link}/blocks/${blockId}` })).statusCode;

/** Everything that is stored for the page, deleted rows too: this is what fills the disk. */
async function stored(page: string) {
  const { rows } = await superC.query(`SELECT id, type, content, deleted_at, created_by FROM blocks WHERE page_id = $1 ORDER BY created_at, id`, [page]);
  return rows.map((r) => ({
    id: r.id as string,
    type: r.type as string,
    words: [...String(r.content).matchAll(/"text":"([^"]*)"/g)].map((m) => m[1]).join(' '),
    deleted: r.deleted_at !== null,
    by: r.created_by === ann.userId ? 'ann' : r.created_by === null ? 'link' : '?',
  }));
}
const short = async (page: string) => (await stored(page)).map((r) => `${r.by}: ${r.words}${r.deleted ? ' (deleted)' : ''}`);

test('a link adds nothing to a page that has its document, whatever the type, and the answer tells nothing about the id', async () => {
  const to = await shared('Ours');
  const elsewhere = await shared('Elsewhere');
  const before = await stored(to.page);
  for (const type of TYPES) {
    for (const id of [randomUUID(), elsewhere.block, 'x']) {
      assert.deepEqual(await save(to.link, id, 'more', { type }), await refused(to.page), `${type} ${id}`);
    }
  }
  assert.deepEqual(await stored(to.page), before);
  assert.deepEqual(await short(elsewhere.page), ['ann: Elsewhere']);
});

test('a page that nobody has written takes its first document from a link, and nothing else', async () => {
  const to = await shared(null);
  for (const type of TYPES.filter((t) => t !== 'doc')) assert.deepEqual(await save(to.link, 'new', 'x', { type }), await refused(to.page), type);
  assert.deepEqual(await stored(to.page), []);
  const first = await save(to.link, 'new', 'First words', { props: { color: 'red' } });
  assert.equal(first.status, 200);
  assert.deepEqual((await superC.query(`SELECT props, version, updated_by FROM blocks WHERE id = $1`, [first.body.id])).rows, [{ props: {}, version: 1, updated_by: null }]);
  assert.notEqual(first.body.id, 'new', 'the server chooses the id');
  assert.deepEqual(await save(to.link, 'new', 'Second document'), await refused(to.page));
  assert.equal((await save(to.link, first.body.id, 'First words, more')).status, 200);
  assert.deepEqual(await short(to.page), ['link: First words, more']);
});

test('deleting and writing again through a link keeps one row, and leaves the text of a member that it deleted', async () => {
  const to = await shared('Written by ann');
  assert.equal(await remove(to.link, to.block), 200);
  let id = 'new';
  for (let i = 1; i <= 5; i++) {
    const again = await save(to.link, 'new', `Round ${i}`);
    assert.equal(again.status, 200);
    if (i > 1) assert.equal(again.body.id, id, 'the row that the link itself has added is used again');
    id = again.body.id;
    assert.notEqual(id, to.block);
    if (i < 5) assert.equal(await remove(to.link, id), 200);
  }
  assert.deepEqual(await short(to.page), ['ann: Written by ann (deleted)', 'link: Round 5']);
});

/** A row that a link has added in the past and that was deleted so many minutes ago. */
const addedByLink = (page: string, minutes: number, words: string, type = 'doc') =>
  superC.query(
    `INSERT INTO blocks (id, page_id, workspace_id, position, type, content, created_at, updated_at, deleted_at)
     VALUES ($1, $2, $3, 'V', $6, $4, now(), now(), (now() AT TIME ZONE 'UTC') - make_interval(mins => $5))`,
    [randomUUID(), page, ann.workspaceId, JSON.stringify(paragraph(words)), minutes, type],
  );

test('of several deleted rows that links have added, the last document is used', async () => {
  const to = await shared(null);
  await addedByLink(to.page, 20, 'older');
  await addedByLink(to.page, 10, 'newer');
  await addedByLink(to.page, 30, 'oldest');
  await addedByLink(to.page, 5, 'no document', 'text');
  assert.equal((await save(to.link, 'new', 'Now')).status, 200);
  assert.deepEqual((await short(to.page)).sort(), ['link: Now', 'link: no document (deleted)', 'link: older (deleted)', 'link: oldest (deleted)']);
});

test('a tab whose document was deleted meanwhile brings the page back under the same id, and goes on saving', async () => {
  const to = await shared('Open in a tab');
  const gone = await app.inject({ method: 'DELETE', url: `/blocks/${to.block}`, headers: auth(ann.token) });
  assert.equal(gone.statusCode, 200, gone.body);
  await addedByLink(to.page, -1, 'by another link, deleted later');
  for (const words of ['Open in a tab, one', 'Open in a tab, one two']) {
    const res = await save(to.link, to.block, words);
    assert.deepEqual([res.status, res.body.id], [200, to.block]);
  }
  assert.deepEqual((await short(to.page)).sort(), ['ann: Open in a tab, one two', 'link: by another link, deleted later (deleted)']);
  const read = JSON.parse((await app.inject({ method: 'GET', url: `/share/${to.link}` })).body) as { blocks: { id: string }[] };
  assert.deepEqual(read.blocks.map((b) => b.id), [to.block]);
});

test('a tab whose document was replaced by another is told so, instead of saving into a deleted row', async () => {
  const to = await shared('Old');
  await app.inject({ method: 'DELETE', url: `/blocks/${to.block}`, headers: auth(ann.token) });
  await writeDoc(app, ann, to.page, paragraph('New'));
  const before = await stored(to.page);
  assert.deepEqual(await save(to.link, to.block, 'Old, more'), await refused(to.page));
  assert.deepEqual(await stored(to.page), before);
});

test('twenty first saves at the same moment leave one document', async () => {
  const to = await shared(null);
  const answers = await Promise.all(Array.from({ length: 20 }, (_, i) => save(to.link, 'new', `Visitor ${i}`)));
  assert.equal(answers.filter((a) => a.status === 200).length, 1);
  assert.equal(answers.filter((a) => a.status === 409).length, 19);
  assert.equal((await stored(to.page)).length, 1);
});

test('a second link to the same page adds no more than the first one', async () => {
  const to = await shared(null);
  const first = await save(to.link, 'new', 'By the first link');
  await remove(to.link, first.body.id);
  const revoked = await app.inject({ method: 'DELETE', url: `/pages/${to.page}/share`, headers: auth(ann.token) });
  assert.equal(revoked.statusCode, 200, revoked.body);
  const second = await share(to.page);
  assert.notEqual(second, to.link);
  assert.equal((await save(second, 'new', 'By the second link')).body.id, first.body.id);
  assert.deepEqual(await save(second, 'other', 'More'), await refused(to.page));
  assert.deepEqual(await short(to.page), ['link: By the second link']);
});

test('what a link could change before, it still can: any block that is on the page', async () => {
  const to = await shared('Document');
  const made = await app.inject({ method: 'POST', url: '/blocks', headers: auth(ann.token), payload: { pageId: to.page, type: 'text', content: 'Beside it', position: 'W' } });
  assert.equal(made.statusCode, 200, made.body);
  const text = (JSON.parse(made.body) as { id: string }).id;
  assert.equal((await save(to.link, text, '', { type: 'todo', content: 'Changed', position: 'X' })).status, 200);
  const row = (await superC.query(`SELECT type, content, position FROM blocks WHERE id = $1`, [text])).rows[0] as object;
  assert.deepEqual({ ...row }, { type: 'todo', content: 'Changed', position: 'X' });
  assert.equal(await remove(to.link, text), 200);
  assert.deepEqual(await save(to.link, text, '', { type: 'text', content: 'Back' }), await refused(to.page), 'only a document comes back');
  assert.equal((await stored(to.page)).length, 2);
});

// --- what a member wrote last is in the page history when a link writes over it -----------------------------------

/** The page history without what links have written (share-version.test.ts), oldest first: who, and which words. */
async function history(page: string): Promise<string[]> {
  const { rows } = await superC.query(`SELECT author_user_id, content FROM page_versions WHERE page_id = $1 AND content_hash NOT LIKE 'share:%' ORDER BY created_at, id`, [page]);
  return rows.map((r) => `${r.author_user_id === ann.userId ? 'ann' : r.author_user_id === null ? 'nobody' : '?'}: ${[...JSON.stringify(r.content).matchAll(/"text":"([^"]*)"/g)].map((m) => m[1]).join(' ')}`);
}
const docOf = async (page: string) => (await superC.query(`SELECT id FROM blocks WHERE page_id = $1 AND type = 'doc' AND deleted_at IS NULL`, [page])).rows[0].id as string;

/** Ways in which ann's words get onto a page: saved, copied with the page, and written by the editor's live session. */
const WRITTEN: Record<string, () => Promise<string>> = {
  'saved once': async () => (await shared('Hers')).page,
  'copied with the page': async () => {
    const from = await shared('Hers');
    const res = await app.inject({ method: 'POST', url: `/pages/${from.page}/duplicate`, headers: auth(ann.token), payload: {} });
    assert.equal(res.statusCode, 200, res.body);
    return (JSON.parse(res.body) as { page: { id: string } }).page.id;
  },
  'typed in the live editor': async () => {
    const page = await createPage(app, ann, 'Live', { visibility: 'workspace' });
    const editor = await connectEditor(`http://127.0.0.1:${(app.server.address() as AddressInfo).port}`, ann.token, page);
    editor.type('Hers');
    await until('the words are stored', async () => (await stored(page)).some((b) => b.words === 'Hers'));
    editor.ws.close();
    await editor.closeCode;
    return page;
  },
  'saved over a document that a link had added': async () => {
    const to = await shared(null);
    const { body } = await save(to.link, 'new', 'By a visitor');
    const res = await app.inject({ method: 'PATCH', url: `/blocks/${body.id}`, headers: auth(ann.token), payload: { content: JSON.stringify(paragraph('Hers')) } });
    assert.equal(res.statusCode, 200, res.body);
    return to.page;
  },
};

for (const [how, write] of Object.entries(WRITTEN)) {
  for (const [what, before] of [
    ['a link deletes it and writes under its id', (link: string, id: string) => remove(link, id)],
    ['a link saves over it', async () => 200],
    ['a member deletes it and an open tab writes under its id', async (_: string, id: string) =>
      (await app.inject({ method: 'DELETE', url: `/blocks/${id}`, headers: auth(ann.token) })).statusCode],
  ] as const) {
    test(`words of a member, ${how}: ${what}, and they are in the history`, async () => {
      const page = await write();
      const [link, id] = [await share(page), await docOf(page)];
      assert.equal(await before(link, id), 200);
      assert.equal((await save(link, id, 'A stranger')).status, 200);
      assert.equal(await docOf(page), id);
      const kept = (await history(page)).filter((v) => v.endsWith(': Hers'));
      // Of a deleted document it is not known who wrote it: whoever deleted it is not named for its words.
      assert.deepEqual(kept, [how.startsWith('copied') && what.startsWith('a member deletes') ? 'nobody: Hers' : 'ann: Hers']);
    });
  }
}

test('a link that deletes the words of a member leaves them in the history, also when nothing is written after it', async () => {
  const page = await WRITTEN['copied with the page']();
  assert.equal(await remove(await share(page), await docOf(page)), 200);
  assert.deepEqual(await history(page), ['ann: Hers']);
});

test('the welcome page of a new account, which nobody has saved, is in its history when a link writes over it', async () => {
  const [{ id: page }] = (await superC.query(`SELECT id FROM pages WHERE created_by = $1 AND title = 'Getting started'`, [ann.userId])).rows as { id: string }[];
  assert.deepEqual(await history(page), []);
  assert.equal((await save(await share(page), await docOf(page), 'A stranger')).status, 200);
  const entries = await history(page);
  assert.equal(entries.length, 1);
  assert.match(entries[0], /^ann: Welcome to Jotbury /);
});

test('the words of a visitor are not kept in the name of the member who deleted them', async () => {
  const to = await shared('Hers');
  await save(to.link, to.block, 'A stranger');
  await app.inject({ method: 'DELETE', url: `/blocks/${to.block}`, headers: auth(ann.token) });
  assert.equal((await save(to.link, to.block, 'A stranger, more')).status, 200);
  assert.deepEqual(await history(to.page), ['ann: Hers']); // the visitor's save has left its own entry
});

test('a link still writes over what the history cannot hold, and over a block that is no document', async () => {
  const to = await shared('Hers');
  const before = await history(to.page);
  await superC.query(`UPDATE blocks SET content = $2 WHERE id = $1`, [to.block, '{"type":"doc","content":[{"type":"text","text":"a\\u0000b"}]}']);
  assert.equal((await save(to.link, to.block, 'After a text with a NUL')).status, 200);
  const made = await app.inject({ method: 'POST', url: '/blocks', headers: auth(ann.token), payload: { pageId: to.page, type: 'text', content: '{"text":"Beside it"}', position: 'W' } });
  assert.equal((await save(to.link, (JSON.parse(made.body) as { id: string }).id, '', { type: 'text', content: 'Changed' })).status, 200);
  assert.deepEqual(await history(to.page), before);
});

test('a text that the latest entry holds is not kept twice, however many entries there are before it', async () => {
  const to = await shared('Hers');
  await superC.query(`UPDATE page_versions SET created_at = created_at - interval '3 minutes' WHERE page_id = $1`, [to.page]);
  await writeDoc(app, ann, to.page, paragraph('Hers, later'));
  assert.equal((await save(to.link, to.block, 'A stranger')).status, 200);
  assert.deepEqual(await history(to.page), ['ann: Hers', 'ann: Hers, later']);
});

test('a link that deletes what a member has deleted changes nothing', async () => {
  const page = await WRITTEN['copied with the page']();
  const [link, id] = [await share(page), await docOf(page)];
  await app.inject({ method: 'DELETE', url: `/blocks/${id}`, headers: auth(ann.token) });
  await remove(link, id);
  assert.deepEqual(await history(page), []);
});

test('a page that came with a template is in its history when a link deletes it', async () => {
  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${ann.workspaceId}/templates/projects/instantiate`,
    headers: { ...auth(ann.token), 'idempotency-key': randomUUID() },
    payload: { includeSamples: true },
  });
  assert.equal(res.statusCode, 200, res.body);
  const { rows } = await superC.query(
    `SELECT b.page_id, b.id, b.content::jsonb AS words FROM blocks b JOIN pages p ON p.id = b.page_id
      WHERE p.created_by = $1 AND p.database_id IS NOT NULL AND b.type = 'doc' LIMIT 1`, [ann.userId]);
  assert.deepEqual(await history(rows[0].page_id), []);
  assert.equal(await remove(await share(rows[0].page_id), rows[0].id), 200);
  const kept = await superC.query('SELECT author_user_id, content FROM page_versions WHERE page_id = $1', [rows[0].page_id]);
  assert.deepEqual(kept.rows, [{ author_user_id: ann.userId, content: rows[0].words }]);
});

test('a link adds nothing to the history of another page', async () => {
  const [mine, other] = [await WRITTEN['copied with the page'](), await WRITTEN['copied with the page']()];
  const link = await share(mine);
  await remove(link, await docOf(other));
  await save(link, await docOf(other), 'A stranger');
  assert.deepEqual([await history(mine), await history(other)], [[], []]);
});

test('the server cannot write into the history of any page by itself, only through a link that may edit it', async () => {
  for (const name of ['share_keep_member_text(public.blocks)', 'share_check_history(text)']) {
    const { rows } = await superC.query(`SELECT has_function_privilege('notion_test_user', $1, 'EXECUTE') AS may`, [`public.${name}`]);
    assert.equal(rows[0].may, false, name);
  }
});

test('what links write and delete again and again adds nothing to the history', async () => {
  const page = await WRITTEN['copied with the page']();
  const [link, id] = [await share(page), await docOf(page)];
  for (let i = 1; i <= 5; i++) {
    assert.equal(await remove(link, id), 200);
    assert.equal((await save(link, id, `Round ${i}`)).status, 200);
    assert.equal((await save(link, id, `Round ${i}, more`)).status, 200);
  }
  assert.deepEqual(await history(page), ['ann: Hers']);
});

// --- one count of requests for /share/… and /api/share/… ----------------------------------------------------------

const PUBLIC = [
  ['GET', '/share/zz'],
  ['GET', '/p/zz'],
  ['POST', '/share/zz/blocks'],
  ['DELETE', '/share/zz/blocks/zz'],
] as const;

async function hit(server: ReturnType<typeof buildApp>, method: 'GET' | 'POST' | 'DELETE', url: string, address: string) {
  return server.inject({ method, url, headers: { 'cf-connecting-ip': address }, ...(method === 'POST' ? { payload: {} } : {}) });
}

/** A save of 950 KB as an old page sends it (any version is replaced), each from another network, on the server with its limits on. */
let sender = 0;
const saveLarge = (to: { block: string; link: string }, words: string, over: object = {}) =>
  limited.inject({
    method: 'POST',
    url: `${sender % 2 ? '/api' : ''}/share/${to.link}/blocks`,
    headers: { 'cf-connecting-ip': `2001:db8:77:${(sender++).toString(16)}::1` },
    payload: { blockId: to.block, position: 'V', type: 'doc', content: JSON.stringify(paragraph(words + ' '.repeat(950_000))), ...over },
  });

test('through one link 30 MB are written in a minute, from however many addresses; then it is asked to wait, and nothing is written', async () => {
  const to = await shared('hello');
  for (let i = 0; i < 28; i++) assert.equal((await saveLarge(to, `flood ${i}`)).statusCode, 200);
  const atOnce = await Promise.all(Array.from({ length: 8 }, (_, i) => saveLarge(to, `at once ${i}`)));
  assert.deepEqual(atOnce.map((r) => r.statusCode).sort(), [200, 200, 200, 429, 429, 429, 429, 429]);

  const before = await stored(to.page);
  const entries = await history(to.page);
  const res = await saveLarge(to, 'too much');
  assert.equal(res.statusCode, 429);
  assert.deepEqual(JSON.parse(res.body), { error: 'too many changes through this link; try again later' });
  const wait = Number(res.headers['retry-after']);
  assert.ok(wait >= 1 && wait <= 60, `the page sends its newest text by itself after ${wait} s`);
  assert.deepEqual(await stored(to.page), before);
  assert.deepEqual(await history(to.page), entries);

  assert.equal((await app.inject({ method: 'GET', url: `/share/${to.link}` })).statusCode, 200, 'reading goes on');
  assert.ok((await writeDoc(app, ann, to.page, paragraph('by ann'))).id, 'and so does the member');
  const other = await shared('hello');
  assert.equal((await saveLarge(other, 'another link')).statusCode, 200);
});

test('saves through a link that are not stored are not counted', async () => {
  const to = await shared('hello');
  for (let i = 0; i < 35; i++) assert.equal((await saveLarge(to, 'late', { baseVersion: 7 })).statusCode, 409);
  assert.equal((await saveLarge(to, 'in time', { baseVersion: 1 })).statusCode, 200);
});

test('each public route has one count of 30 a minute under both of its addresses', async () => {
  for (const [n, [method, url]] of PUBLIC.entries()) {
    const address = `198.51.100.${n + 1}`;
    for (let i = 1; i <= 30; i++) {
      const res = await hit(limited, method, i % 2 ? url : `/api${url}`, address);
      assert.notEqual(res.statusCode, 429, `${method} ${url} ${i}`);
      assert.deepEqual([res.headers['x-ratelimit-limit'], res.headers['x-ratelimit-remaining']], ['30', String(30 - i)]);
      assert.ok(Number(res.headers['x-ratelimit-reset']) > 0);
    }
    for (const at of [url, `/api${url}`]) {
      const res = await hit(limited, method, at, address);
      assert.equal(res.statusCode, 429, `${method} ${at}`);
      const wait = Number(res.headers['retry-after']);
      assert.ok(Number.isInteger(wait) && wait > 0 && wait <= 60, String(res.headers['retry-after']));
      assert.deepEqual(JSON.parse(res.body), { error: `Rate limit exceeded, retry in ${wait} seconds` });
      assert.deepEqual([res.headers['x-ratelimit-limit'], res.headers['x-ratelimit-remaining'], Number(res.headers['x-ratelimit-reset'])], ['30', '0', wait]);
    }
    assert.notEqual((await hit(limited, method, url, `203.0.113.${n + 1}`)).statusCode, 429, 'another address has its own count');
  }
});

test('reading, saving and deleting through a link are counted apart, and not together with the rest of the app', async () => {
  const address = '198.51.100.40';
  for (let i = 0; i < 31; i++) await hit(limited, 'GET', '/share/zz', address);
  assert.equal((await hit(limited, 'GET', '/share/zz', address)).statusCode, 429);
  for (const [method, url] of PUBLIC.slice(1)) assert.notEqual((await hit(limited, method, url, address)).statusCode, 429, `${method} ${url}`);
  const other = await hit(limited, 'GET', '/api/auth/me', address);
  assert.deepEqual([other.statusCode, other.headers['x-ratelimit-remaining']], [401, '299']);
});

test('another server has its own counts, and one without limits has none', async () => {
  const address = '198.51.100.50';
  for (let i = 0; i < 31; i++) await hit(limited, 'GET', '/share/zz', address);
  const second = buildApp({ rateLimitMax: 300 });
  assert.equal((await hit(second, 'GET', '/share/zz', address)).statusCode, 404);
  await second.close();
  const free = await hit(app, 'GET', '/share/zz', address);
  assert.deepEqual([free.statusCode, free.headers['x-ratelimit-limit']], [404, undefined]);
});
