// What a person typed is never written over in the page history by a program's write, also when the program has that person's
// own key: a page replaced over /v1, a section of it, a tool of MCP, or the Notion import; and the same for a suggestion of a
// program that the person accepts. "Typed" is here a save of the web app while live editing is away (PATCH /blocks/:id with the
// version); live edits were safe already. The clock is set, not waited for.

process.env.WEBHOOK_SECRET_KEY ??= randomBytes(32).toString('base64');

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { closeAllCollabRooms, setCollabWriterForTest } from '../src/collab/rooms.ts';
import { closeDatabasePools } from '../src/db.ts';
import { signWebhookPayload } from '../src/webhooks/crypto.ts';
import { type Actor, addMember, auth, createPage, registerActor, SUPER_CFG, writeDoc } from './guests-helpers.ts';
import { connectEditor, until } from './helpers/live-editor.ts';
import { importNotionBundle } from './helpers/whole-bundle.ts';

let app: ReturnType<typeof buildApp>;
let superC: pg.Client;
let base: string;
let ann: Actor;
let annsKey: string;
let bensKey: string;
let annsMcpKey: string;
let bot: { id: string; token: string; signingSecret: string };
const bundles = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-program-keeps-typed-'));

before(async () => {
  setCollabWriterForTest({ materializeDebounceMs: 100 }); // what is typed is on the page in a moment, not after three seconds
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  ann = await registerActor(app, 'typed-ann');
  const ben = await registerActor(app, 'typed-ben');
  await addMember(app, ann, ben, 'admin'); // who may make keys
  [annsKey, bensKey] = [await keyOf(ann), await keyOf(ben)];
  annsMcpKey = await keyOf(ann, ['blocks:write', 'pages:write', 'databases:write']); // one that writes over MCP may not read
  const payload = { name: 'Bot', kind: 'n8n', level: 'suggest' };
  const made = await app.inject({ method: 'POST', url: `/workspaces/${ann.workspaceId}/connections`, headers: auth(ann.token), payload });
  assert.equal(made.statusCode, 201, made.body);
  bot = JSON.parse(made.body);
});

after(async () => {
  await closeAllCollabRooms();
  await app?.close();
  await superC?.end();
  await closeDatabasePools();
  fs.rmSync(bundles, { recursive: true, force: true });
});

async function keyOf(who: Actor, scopes = ['blocks:read', 'blocks:write']): Promise<string> {
  const payload = { name: 'job', scopes };
  const res = await app.inject({ method: 'POST', url: `/workspaces/${ann.workspaceId}/tokens`, headers: auth(who.token), payload });
  assert.ok(res.statusCode < 300, res.body);
  return (JSON.parse(res.body) as { token: string }).token;
}

const line = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });
const heading = { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Part' }] };
/** Every page here: a heading, and the words under it. */
const doc = (words: string) => ({ type: 'doc', content: [heading, line(words)] });

const docBlock = async (page: string) =>
  (await superC.query(`SELECT id, version FROM blocks WHERE page_id = $1 AND type = 'doc'`, [page])).rows[0] as { id: string; version: number };

/** The page's versions, oldest first: the words under the heading. */
async function history(page: string): Promise<string[]> {
  const { rows } = await superC.query(`SELECT content #>> '{content,1,content,0,text}' AS words FROM page_versions WHERE page_id = $1 ORDER BY created_at, id`, [page]);
  return rows.map((r) => (r as { words: string }).words);
}

/** The same as whole documents. */
const docsOf = async (page: string): Promise<unknown[]> =>
  (await superC.query(`SELECT content FROM page_versions WHERE page_id = $1 ORDER BY created_at, id`, [page])).rows.map((r) => (r as { content: unknown }).content);
const wordsOf = (content: unknown) => [...JSON.stringify(content).matchAll(/"text":"([^"]*)"/g)].map((m) => m[1]).join(' | ');

const pass = (page: string, seconds: number) =>
  superC.query(`UPDATE page_versions SET created_at = created_at - make_interval(secs => $2), merged_at = merged_at - make_interval(secs => $2) WHERE page_id = $1`, [page, seconds]);

/** A page of ann's, written long ago. */
async function newPage(): Promise<string> {
  const page = await createPage(app, ann, 'Typed and written', { visibility: 'workspace' });
  await writeDoc(app, ann, page, doc('start'));
  await pass(page, 20 * 60);
  return page;
}

async function send(method: 'PATCH' | 'PUT', url: string, token: string, payload: object): Promise<void> {
  const res = await app.inject({ method, url, headers: auth(token), payload });
  assert.equal(res.statusCode, 200, res.body);
}

/** Ann types while live editing is away. */
async function type(page: string, words: string): Promise<void> {
  const { id, version } = await docBlock(page);
  await send('PATCH', `/blocks/${id}`, ann.token, { content: JSON.stringify(doc(words)), baseVersion: version });
}

const put = (page: string, key: string, words: string) => send('PUT', `/v1/pages/${page}/content`, key, { document: doc(words), force: true });

async function mcp(name: string, args: object): Promise<void> {
  const res = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: { ...auth(annsMcpKey), accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.ok(!res.body.includes('isError'), res.body);
}

const PROGRAMS: Record<string, (page: string, words: string) => Promise<void>> = {
  'the page replaced with force': (page, words) => put(page, annsKey, words),
  'the page replaced with baseVersion': async (page, words) =>
    send('PUT', `/v1/pages/${page}/content`, annsKey, { document: doc(words), baseVersion: (await docBlock(page)).version }),
  'a section replaced': (page, words) =>
    send('PATCH', `/v1/pages/${page}/content`, annsKey, { op: 'replace_section', heading: { text: 'Part' }, content: [line(words)] }),
  'a tool of MCP that writes at the start of the page': (page, words) =>
    mcp('edit_page_section', { pageId: page, op: 'insert_after', afterIndex: -1, content: [heading, line(words)] }),
  "the page replaced with somebody else's key": (page, words) => put(page, bensKey, words),
};

for (const [what, write] of Object.entries(PROGRAMS)) {
  test(`${what}: what ann typed a moment ago stays in the history`, async () => {
    const page = await newPage();
    await type(page, 'typed');
    await write(page, 'by the program');
    assert.deepEqual(await history(page), ['start', 'typed', 'by the program']);
  });
}

test('what ann types after a program wrote stays as well, however often both write', async () => {
  const page = await newPage();
  const expected = ['start'];
  await put(page, annsKey, 'program 0');
  for (let i = 1; i <= 5; i++) {
    await pass(page, 10);
    // Goes into the version of the program, as the next save of the same person always did. From now on it is ann's.
    await type(page, `typed ${i}`);
    await pass(page, 10);
    await put(page, annsKey, `program ${i}`);
    expected.push(`typed ${i}`);
  }
  assert.deepEqual(await history(page), [...expected, 'program 5']);
});

/** The Notion import of one page into ann's workspace; every call is a run in which the page has changed. */
function notionPage() {
  const id = randomUUID();
  const text = (content: string) => [{ type: 'text', plain_text: content, text: { content }, annotations: {} }];
  const dir = fs.mkdtempSync(path.join(bundles, 'run-'));
  let day = 0;
  fs.mkdirSync(path.join(dir, 'pages'));
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({ version: 1, exportedAt: '2026-12-01T00:00:00.000Z', databaseIds: [], pageIds: [id], rowIds: [], lastEdited: {}, files: {} }),
  );
  return async (words: string): Promise<string> => {
    const page = {
      object: 'page', id, created_time: '2026-12-01T00:00:00.000Z', last_edited_time: `2026-12-0${++day}T00:00:00.000Z`,
      parent: { type: 'workspace', workspace: true }, properties: { title: { id: 'title', type: 'title', title: text('Imported') } },
    };
    const blocks = [
      { object: 'block', id: randomUUID(), type: 'heading_1', heading_1: { rich_text: text('Part') } },
      { object: 'block', id: randomUUID(), type: 'paragraph', paragraph: { rich_text: text(words) } },
    ];
    fs.writeFileSync(path.join(dir, 'pages', `${id}.json`), JSON.stringify({ page, blocks }));
    const report = await importNotionBundle({ bundleDir: dir, workspaceId: ann.workspaceId!, asUserId: ann.userId });
    assert.deepEqual(report.failures, []);
    return (JSON.parse(fs.readFileSync(path.join(dir, 'idmap.json'), 'utf8')) as { entries: Record<string, { jotburyId: string }> }).entries[id].jotburyId;
  };
}

test('the Notion import, a process of its own: what ann typed on the imported page stays, there and in the history', async () => {
  const run = notionPage();
  const page = await run('imported');
  const before = (await history(page)).slice(0, -1);
  await run('imported again');
  assert.deepEqual(await history(page), [...before, 'imported again'], 'as before: two runs of the import share a version');
  const { rows } = await superC.query('SELECT content_hash FROM page_versions WHERE page_id = $1 ORDER BY created_at DESC LIMIT 1', [page]);
  assert.match(rows[0].content_hash, /^program:/, 'marked as written by a program');
  await type(page, 'typed');
  // Jotbury wins: the import does not write on a page that somebody has changed since.
  await run('imported a third time');
  assert.deepEqual(await history(page), [...before, 'typed']);
});

test('as before: the audit entry of the import is one of the person, without a key and without an address', async () => {
  const run = notionPage();
  const page = await run('imported');
  // The entry for text is written once in a while for each person and page: the older ones out of the way.
  await superC.query(`UPDATE audit_log SET created_at = created_at - interval '1 day' WHERE target_id = $1`, [page]);
  await run('imported again');
  const { rows } = await superC.query(
    `SELECT actor_kind, actor_user_id = $2 AS ann, action, ip, request_id, meta - 'blockId' AS meta FROM audit_log
      WHERE target_id = $1 AND action IN ('page.content_update', 'block.write') ORDER BY created_at`,
    [page, ann.userId],
  );
  const entry = { actor_kind: 'user', ann: true, action: 'page.content_update', ip: null, request_id: null, meta: {} };
  assert.deepEqual(rows, [entry, entry]);
});

test('a program writes, ann types live, the program writes again: what she typed stays in the history', async () => {
  const page = await newPage();
  await put(page, annsKey, 'program 1');
  const editor = await connectEditor(base, ann.token, page);
  editor.type('typed live');
  await until('it is saved', async () => JSON.stringify((await docsOf(page)).at(-1)).includes('typed live'));
  await put(page, annsKey, 'program 2');
  await put(page, annsKey, 'program 3');
  editor.ws.close();
  // Her words went into the version of the program, with what it wrote; from then on that version is hers.
  const typed = { type: 'doc', content: [line('typed live'), ...doc('program 1').content] };
  assert.deepEqual((await docsOf(page)).map(wordsOf), [doc('start'), typed, doc('program 3')].map(wordsOf));
});

/** What the bot suggests for the page: to put this document in the place of its text, or at its end. */
async function suggest(page: string, kind: 'replace' | 'append', document: object): Promise<string> {
  const body = JSON.stringify({ action: 'append', pageId: page, document });
  const time = String(Math.floor(Date.now() / 1000));
  const signed = {
    'content-type': 'application/json',
    'x-jotbury-signature': signWebhookPayload(bot.signingSecret, time, body),
    'x-jotbury-timestamp': time,
    'x-jotbury-delivery': randomUUID(),
  };
  const res = kind === 'replace'
    ? await app.inject({ method: 'POST', url: `/v1/pages/${page}/suggestions`, headers: auth(bot.token), payload: { document } })
    : await app.inject({ method: 'POST', url: `/hooks/${bot.id}`, headers: signed, payload: body });
  assert.ok(res.statusCode < 300, res.body);
  const { suggestion } = JSON.parse(res.body) as { suggestion: { id: string; kind: string } };
  assert.equal(suggestion.kind, kind);
  return suggestion.id;
}

async function accept(suggestion: string): Promise<void> {
  const res = await app.inject({ method: 'POST', url: `/suggestions/${suggestion}/accept`, headers: auth(ann.token) });
  assert.equal(res.statusCode, 200, res.body);
}

const get = async (url: string) => JSON.parse((await app.inject({ method: 'GET', url, headers: auth(ann.token) })).body);
const pageText = async (page: string) =>
  wordsOf(JSON.parse((await superC.query(`SELECT content FROM blocks WHERE page_id = $1 AND type = 'doc'`, [page])).rows[0].content as string));

test('ann types and accepts a suggestion that replaces the page: what she typed is read back from the history', async () => {
  const page = await newPage();
  const suggestion = await suggest(page, 'replace', doc('by the program'));
  await type(page, 'typed');
  await accept(suggestion);
  assert.equal(await pageText(page), 'Part | by the program');
  const { items } = (await get(`/pages/${page}/versions`)) as { items: { id: string }[] };
  const read = await Promise.all(items.map(async ({ id }) => wordsOf((await get(`/pages/${page}/versions/${id}`)).content)));
  assert.deepEqual(read, ['Part | by the program', 'Part | typed', 'Part | start']);
});

test('ann types and accepts a suggestion that adds to the page: her words are on it, and nothing is there twice', async () => {
  const page = await newPage();
  const suggestion = await suggest(page, 'append', { type: 'doc', content: [line('by the program')] });
  await type(page, 'typed');
  await accept(suggestion);
  assert.equal(await pageText(page), 'Part | typed | by the program');
  assert.deepEqual((await docsOf(page)).map(wordsOf), ['Part | start', 'Part | typed', 'Part | typed | by the program']);
});

test('ann accepts a suggestion and types on: her words go into that version, and the next program begins a new one', async () => {
  const page = await newPage();
  await accept(await suggest(page, 'replace', doc('by the program')));
  await type(page, 'typed on');
  assert.deepEqual(await history(page), ['start', 'typed on']);
  await put(page, annsKey, 'by the next program');
  assert.deepEqual(await history(page), ['start', 'typed on', 'by the next program']);
});

test('ann types live and accepts a suggestion before her words are saved: they are saved first, and stay in the history', async () => {
  const page = await newPage();
  const suggestion = await suggest(page, 'replace', doc('by the program'));
  const [editor, other] = [await connectEditor(base, ann.token, page), await connectEditor(base, ann.token, page)];
  editor.type('typed live');
  await until('the server has her words', () => other.text().includes('typed live'));
  assert.equal(await pageText(page), 'Part | start', 'not saved yet');
  await accept(suggestion);
  for (const { ws } of [editor, other]) ws.close();
  assert.equal(await pageText(page), 'Part | by the program');
  assert.deepEqual((await docsOf(page)).map(wordsOf), ['Part | start', 'typed live | Part | start', 'Part | by the program']);
});

test('every way a program can write text says that it is a program; a key opens no other', async () => {
  const last = async (page: string) =>
    (await superC.query(`SELECT content_hash LIKE 'program:%' AS program FROM page_versions WHERE page_id = $1 ORDER BY created_at DESC, id LIMIT 1`, [page])).rows[0]?.program as boolean;
  const empty = () => createPage(app, ann, 'Empty', { visibility: 'workspace' });
  const inserted = (page: string) => send('PATCH', `/v1/pages/${page}/content`, annsKey, { op: 'insert_after', content: [line('new')] });
  const appended = (page: string) => mcp('append_to_page', { pageId: page, text: 'new' });
  const ways: Record<string, [() => Promise<string>, (page: string) => Promise<void>]> = {
    '/v1, a first text': [empty, (page) => put(page, annsKey, 'new')],
    '/v1, a first text added at the end': [empty, inserted],
    '/v1, text added at the end': [newPage, inserted],
    'MCP, a first text': [empty, appended],
    'MCP, text added at the end': [newPage, appended],
    'a suggestion that replaces the page, accepted': [newPage, async (page) => accept(await suggest(page, 'replace', doc('new')))],
    'a suggestion that adds to the page, accepted': [newPage, async (page) => accept(await suggest(page, 'append', doc('new')))],
    ...Object.fromEntries(Object.entries(PROGRAMS).map(([what, write]) => [what, [newPage, (page: string) => write(page, 'new')]])),
  };
  const said: Record<string, boolean> = {};
  for (const [what, [make, write]] of Object.entries(ways)) {
    const page = await make();
    await write(page);
    said[what] = await last(page);
  }
  // A page and a row that a program makes together with their text.
  const made = async (title: string) =>
    (await superC.query(`SELECT id FROM pages WHERE workspace_id = $1 AND title = $2`, [ann.workspaceId, title])).rows[0].id as string;
  await mcp('create_page', { title: 'Made over MCP', text: 'new' });
  said['MCP, a new page'] = await last(await made('Made over MCP'));
  const db = await app.inject({ method: 'POST', url: `/workspaces/${ann.workspaceId}/databases`, headers: auth(ann.token), payload: { name: 'Rows' } });
  await mcp('create_row', { databaseId: (JSON.parse(db.body) as { id: string }).id, title: 'Row over MCP', document: doc('new') });
  said['a new row with text'] = await last(await made('Row over MCP'));
  assert.deepEqual(said, Object.fromEntries(Object.keys(said).map((what) => [what, true])));

  const page = await newPage();
  const { id } = await docBlock(page);
  const version = (await superC.query(`SELECT id FROM page_versions WHERE page_id = $1`, [page])).rows[0].id as string;
  for (const [method, url, payload] of [
    ['POST', '/blocks', { pageId: page, type: 'doc', content: JSON.stringify(doc('new')) }],
    ['PATCH', `/blocks/${id}`, { content: JSON.stringify(doc('new')), force: true }],
    ['POST', `/pages/${page}/versions/${version}/restore`, {}],
    ['POST', `/pages/${page}/versions/${version}/restore-as-copy`, {}],
  ] as const) {
    assert.equal((await app.inject({ method, url, headers: auth(annsKey), payload })).statusCode, 403, url);
  }
  assert.deepEqual(await history(page), ['start']);
});

test('as before: a program that writes every minute has a version for five minutes, and none for the same page again', async () => {
  const page = await newPage();
  // 55 seconds: no write comes just when a version is five minutes old, where how fast the machine is would decide.
  for (let i = 0; i < 60; i++) {
    await put(page, annsKey, `run ${i}`);
    await pass(page, 55);
  }
  const versions = ['start', ...[5, 11, 17, 23, 29, 35, 41, 47, 53, 59].map((i) => `run ${i}`)];
  assert.deepEqual(await history(page), versions);
  await put(page, annsKey, 'run 59');
  await type(page, 'run 59');
  assert.deepEqual(await history(page), versions);
});

test('as before: the first write of a program on an empty page shares its version with the next', async () => {
  const page = await createPage(app, ann, 'Empty', { visibility: 'workspace' });
  await put(page, annsKey, 'first');
  await put(page, annsKey, 'second');
  assert.deepEqual(await history(page), ['second']);
});

test('as before: saves of the same person share a version, also when the second takes a word out', async () => {
  const page = await newPage();
  await type(page, 'one two');
  await type(page, 'one');
  assert.deepEqual(await history(page), ['start', 'one']);
});
