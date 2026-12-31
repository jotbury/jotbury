// A page document may be nested MAX_DOC_DEPTH (64) nodes deep, which is up to 132 levels of JSON. Prisma's engine refuses
// a JSON value nested deeper than about 123 levels when it writes one, and about 127 when it reads one, so a document the
// sanitiser accepted was a 500: on create (62 nodes and deeper), on rename, on restore, on a suggestion, and on opening
// the history of a page that live editing or a share link had saved (2026-12-22).
//
// The rule these tests pin, on every write path: a document is either saved, and can then be read back everywhere
// (page, history, comparison, restore, copy), or refused with the path's own 400. Never a 500.

import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { MAX_DOC_DEPTH, materializeDocBlock } from '../src/blocks/service.ts';
import { resetHookRateLimiter } from '../src/routes/hooks.ts';
import { signWebhookPayload } from '../src/webhooks/crypto.ts';
import { importNotionBundle } from './helpers/whole-bundle.ts';

type App = ReturnType<typeof buildApp>;
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Node = { type: string; attrs?: Json; marks?: Json[]; text?: string; content?: Node[] };

const TOO_DEEP = 'document too deeply nested or too large';

let app: App;
let superC: pg.Client;
let savedSecretKey: string | undefined;

/** Text with a link mark: the leaf that needs the most JSON levels below its node (marks, the mark, its attrs). */
const LEAF: Node = {
  type: 'text',
  marks: [{ type: 'link', attrs: { href: 'https://example.com/', target: '_blank', rel: 'noopener noreferrer nofollow' } }],
  text: 'leaf',
};

/** A chain of blockquotes whose text sits `depth` nodes below the root (the root is depth 0). */
function chain(depth: number, leaf: Node = LEAF): Node {
  let node: Node = { type: 'paragraph', content: [leaf] };
  for (let d = depth - 2; d >= 1; d--) node = { type: 'blockquote', content: [node] };
  return node;
}
const deepDoc = (depth: number): Node => ({ type: 'doc', content: [chain(depth)] });
/** The deepest document the sanitiser accepts, and one node deeper. */
const DEEPEST = deepDoc(MAX_DOC_DEPTH);
const TOO_DEEP_DOC = deepDoc(MAX_DOC_DEPTH + 1);

/** `{"a":{"a":...}}`, built as text: JSON.stringify of it would overflow the stack in the test itself. */
const hugeNesting = (levels: number) => '{"a":'.repeat(levels) + '1' + '}'.repeat(levels);

interface Actor {
  jwt: string;
  userId: string;
  workspaceId: string;
}

async function http(method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, token: string | null, payload?: unknown) {
  const res = await app.inject({
    method,
    url,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(typeof payload === 'string' ? { 'content-type': 'application/json' } : {}) },
    ...(payload === undefined ? {} : { payload: payload as Json }),
  });
  return { status: res.statusCode, raw: res.body, body: (res.body ? JSON.parse(res.body) : null) as Json };
}

function ok(r: { status: number; raw: string }, what: string, status = 200): void {
  assert.equal(r.status, status, `${what}: ${r.raw.slice(0, 300)}`);
}

async function register(label: string): Promise<Actor> {
  const email = `deep-${label}-${crypto.randomUUID().slice(0, 8)}@example.com`;
  const reg = await http('POST', '/auth/register', null, { email, password: 'password123', name: `Deep ${label}` });
  ok(reg, 'register');
  const ws = await http('GET', '/workspaces', reg.body.accessToken);
  return { jwt: reg.body.accessToken, userId: reg.body.user.id, workspaceId: (ws.body as unknown as Json[])[0].id };
}

async function newPage(a: Actor, title = 'Deep page'): Promise<string> {
  const r = await http('POST', '/pages', a.jwt, { workspaceId: a.workspaceId, title });
  ok(r, 'create page');
  return r.body.id;
}

async function postDoc(a: Actor, pageId: string, doc: Node) {
  return http('POST', '/blocks', a.jwt, { pageId, type: 'doc', content: JSON.stringify(doc) });
}

async function storedDocs(a: Actor, pageId: string): Promise<Node[]> {
  const r = await http('GET', `/pages/${pageId}/blocks`, a.jwt);
  ok(r, 'list blocks');
  return (r.body as unknown as Json[]).filter((b) => b.type === 'doc').map((b) => JSON.parse(b.content));
}

async function versions(a: Actor, pageId: string): Promise<Json[]> {
  const list = await http('GET', `/pages/${pageId}/versions`, a.jwt);
  ok(list, 'list versions');
  return list.body.items;
}

/** The page holds exactly `doc`, and its newest history entry opens, compares and holds the same document. */
async function assertReadable(a: Actor, pageId: string, doc: Node, what: string): Promise<string> {
  assert.deepEqual(await storedDocs(a, pageId), [doc], `${what}: the page reads back`);
  const [latest] = await versions(a, pageId);
  assert.ok(latest, `${what}: a history entry exists`);
  const one = await http('GET', `/pages/${pageId}/versions/${latest.id}?compare=current`, a.jwt);
  ok(one, `${what}: open the history entry`);
  assert.deepEqual(one.body.content, doc, `${what}: the history entry holds the document`);
  assert.deepEqual(one.body.diff, [], `${what}: no difference from the page`);
  return latest.id;
}

async function token(a: Actor, scopes: string[]): Promise<string> {
  const r = await http('POST', `/workspaces/${a.workspaceId}/tokens`, a.jwt, { name: 'deep docs', scopes });
  ok(r, 'mint token', 201);
  return r.body.token;
}

async function connection(a: Actor, level: 'suggest' | 'edit'): Promise<{ id: string; token: string; signingSecret: string }> {
  const r = await http('POST', `/workspaces/${a.workspaceId}/connections`, a.jwt, { name: `Deep ${level}`, kind: 'n8n', level });
  ok(r, 'create connection', 201);
  return r.body as { id: string; token: string; signingSecret: string };
}

async function hook(conn: { id: string; signingSecret: string }, body: string) {
  resetHookRateLimiter();
  const ts = String(Math.floor(Date.now() / 1000));
  const res = await app.inject({
    method: 'POST',
    url: `/hooks/${conn.id}`,
    headers: {
      'content-type': 'application/json',
      'x-jotbury-signature': signWebhookPayload(conn.signingSecret, ts, body),
      'x-jotbury-timestamp': ts,
      'x-jotbury-delivery': crypto.randomUUID(),
    },
    payload: body,
  });
  return { status: res.statusCode, raw: res.body, body: JSON.parse(res.body) as Json };
}

async function mcp(tok: string, name: string, args: Json): Promise<{ isError: boolean; text: string }> {
  const res = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: { authorization: `Bearer ${tok}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  });
  assert.equal(res.statusCode, 200, res.body);
  const line = res.body.trim().split('\n').filter((l) => l.startsWith('data:')).pop();
  const rpc = JSON.parse(line ? line.slice(5) : res.body) as Json;
  assert.ok(rpc.result, res.body);
  return { isError: rpc.result.isError === true, text: rpc.result.content[0].text };
}

before(async () => {
  savedSecretKey = process.env.WEBHOOK_SECRET_KEY;
  process.env.WEBHOOK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
  superC = new pg.Client(process.env.DATABASE_URL ? { connectionString: process.env.DATABASE_URL } : { host: '/tmp', database: 'notion_test' });
  await superC.connect();
  app = buildApp();
  await app.ready();
});

after(async () => {
  if (savedSecretKey === undefined) delete process.env.WEBHOOK_SECRET_KEY;
  else process.env.WEBHOOK_SECRET_KEY = savedSecretKey;
  resetHookRateLimiter();
  await app?.close();
  await superC?.end();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

test('page editor: every depth from 58 to the limit is saved on create and on update, and reads back; one deeper is a 400', async () => {
  const a = await register('editor');
  for (let depth = 58; depth <= MAX_DOC_DEPTH; depth++) {
    const doc = deepDoc(depth);
    const created = await newPage(a);
    const c = await postDoc(a, created, doc);
    ok(c, `create at depth ${depth}`);
    await assertReadable(a, created, doc, `create at depth ${depth}`);

    // The second save by the same person within two minutes is folded into the first history entry (merge_page_version).
    const other = { type: 'doc', content: [...doc.content!, { type: 'paragraph' }] };
    ok(await http('PATCH', `/blocks/${c.body.id}`, a.jwt, { content: JSON.stringify(other) }), `update at depth ${depth}`);
    await assertReadable(a, created, other, `update at depth ${depth}`);
    assert.equal((await versions(a, created)).filter((v) => v.reason === 'edit').length, 1, 'the two saves share one entry');
  }

  const pageId = await newPage(a);
  const refusedCreate = await postDoc(a, pageId, TOO_DEEP_DOC);
  assert.deepEqual([refusedCreate.status, refusedCreate.body], [400, { error: TOO_DEEP }]);
  const first = await postDoc(a, pageId, { type: 'doc', content: [{ type: 'paragraph' }] });
  const refusedUpdate = await http('PATCH', `/blocks/${first.body.id}`, a.jwt, { content: JSON.stringify(TOO_DEEP_DOC) });
  assert.deepEqual([refusedUpdate.status, refusedUpdate.body], [400, { error: TOO_DEEP }]);
  assert.deepEqual(await storedDocs(a, pageId), [{ type: 'doc', content: [{ type: 'paragraph' }] }], 'a refused save changes nothing');
});

test('history: a page with the deepest document can be renamed, restored and restored as a copy', async () => {
  const a = await register('history');
  const pageId = await newPage(a);
  ok(await postDoc(a, pageId, DEEPEST), 'create');
  const versionId = await assertReadable(a, pageId, DEEPEST, 'create');

  ok(await http('PATCH', `/pages/${pageId}`, a.jwt, { title: 'Renamed' }), 'rename');
  const [renamed] = await versions(a, pageId);
  assert.equal(renamed.reason, 'title');
  assert.equal(renamed.titleSnapshot, 'Renamed');

  const blockId = (await http('GET', `/pages/${pageId}/blocks`, a.jwt)).body[0].id;
  ok(await http('PATCH', `/blocks/${blockId}`, a.jwt, { content: '{"type":"doc","content":[]}' }), 'clear');
  const restored = await http('POST', `/pages/${pageId}/versions/${versionId}/restore`, a.jwt);
  ok(restored, 'restore');
  assert.equal(restored.body.version.reason, 'restore');
  assert.ok(!Number.isNaN(Date.parse(restored.body.version.createdAt)));
  assert.equal((await assertReadable(a, pageId, DEEPEST, 'restore')).length, 36);

  const copy = await http('POST', `/pages/${pageId}/versions/${versionId}/restore-as-copy`, a.jwt);
  ok(copy, 'restore as copy');
  await assertReadable(a, copy.body.id, DEEPEST, 'restore as copy');
});

test('history: a stored version over the limit opens, and restoring it is a 400 that changes nothing', async () => {
  const a = await register('oldversion');
  const pageId = await newPage(a);
  const small: Node = { type: 'doc', content: [{ type: 'paragraph' }] };
  ok(await postDoc(a, pageId, small), 'create');
  // Written before the limit existed (2026-11-19): nothing can store one now.
  const oldId = crypto.randomUUID();
  await superC.query(
    `INSERT INTO page_versions (id, workspace_id, page_id, author_kind, reason, title, content, created_at)
     VALUES ($1, $2, $3, 'system', 'edit', 'Old', $4::jsonb, now() - interval '1 day')`,
    [oldId, a.workspaceId, pageId, JSON.stringify(deepDoc(90))],
  );
  const opened = await http('GET', `/pages/${pageId}/versions/${oldId}`, a.jwt);
  ok(opened, 'open');
  assert.deepEqual(opened.body.content, deepDoc(90));

  const before = (await versions(a, pageId)).length;
  for (const action of ['restore', 'restore-as-copy']) {
    const r = await http('POST', `/pages/${pageId}/versions/${oldId}/${action}`, a.jwt);
    assert.deepEqual([r.status, r.body], [400, { error: TOO_DEEP }], action);
  }
  assert.deepEqual(await storedDocs(a, pageId), [small]);
  assert.equal((await versions(a, pageId)).length, before);
});

for (const stored of ['NULL', "'null'::jsonb"]) {
  test(`history: an entry without a document (a page renamed before it had one), stored as ${stored}, opens and restores to an empty page`, async () => {
    const a = await register('nodoc');
    const pageId = await newPage(a, 'First');
    ok(await http('PATCH', `/pages/${pageId}`, a.jwt, { title: 'Second' }), 'rename');
    const [entry] = await versions(a, pageId);
    // The app writes NULL; a JSON null means the same to every reader and could only come from outside it.
    await superC.query(`UPDATE page_versions SET content = ${stored} WHERE id = $1`, [entry.id]);
    const opened = await http('GET', `/pages/${pageId}/versions/${entry.id}`, a.jwt);
    ok(opened, 'open');
    assert.equal(opened.body.content, null);
    ok(await http('POST', `/pages/${pageId}/versions/${entry.id}/restore`, a.jwt), 'restore');
    const copy = await http('POST', `/pages/${pageId}/versions/${entry.id}/restore-as-copy`, a.jwt);
    ok(copy, 'restore as copy');
    assert.deepEqual((await http('GET', `/pages/${copy.body.id}/blocks`, a.jwt)).body, []);
  });
}

test('history and suggestions: an unknown id, or a version of another page, is still a 404; times are now, and an unexpected failure is still a 500', async () => {
  const a = await register('unknown');
  const conn = await connection(a, 'suggest');
  const pageId = await newPage(a);
  ok(await postDoc(a, pageId, DEEPEST), 'create');
  const missing = crypto.randomUUID();
  const otherPage = await newPage(a);
  ok(await postDoc(a, otherPage, DEEPEST), 'create another');
  const [ofOtherPage] = await versions(a, otherPage);
  for (const id of [missing, ofOtherPage.id]) {
    for (const action of ['restore', 'restore-as-copy']) {
      const r = await http('POST', `/pages/${pageId}/versions/${id}/${action}`, a.jwt);
      assert.deepEqual([r.status, r.body], [404, { error: 'version not found' }], action);
    }
  }
  for (const action of ['accept', 'reject']) {
    assert.equal((await http('POST', `/suggestions/${missing}/${action}`, a.jwt)).status, 404, action);
  }

  // Both rows are inserted by hand-written SQL: their time has to come out as the moment they were made.
  const sent = await http('POST', `/v1/pages/${pageId}/suggestions`, conn.token, { document: DEEPEST });
  ok(sent, 'send', 201);
  const [entry] = await versions(a, pageId);
  for (const at of [entry.createdAt, sent.body.suggestion.createdAt]) {
    assert.ok(Math.abs(Date.now() - Date.parse(at)) < 60_000, `${at} is now`);
  }
  assert.deepEqual([sent.body.suggestion.reviewedAt, sent.body.suggestion.reviewedBy, sent.body.suggestion.summary], [null, null, null]);

  const failing = mock.method(appUserPrisma, '$transaction', async () => {
    throw new Error('database unavailable');
  });
  const quiet = mock.method(console, 'error', () => {});
  try {
    for (const action of ['restore', 'restore-as-copy']) {
      assert.equal((await http('POST', `/pages/${pageId}/versions/${entry.id}/${action}`, a.jwt)).status, 500, action);
    }
  } finally {
    failing.mock.restore();
    quiet.mock.restore();
  }
});

test('v1 API: PUT and PATCH content and a row body save the deepest document; one deeper is 400 invalid_document', async () => {
  const a = await register('v1');
  const tok = await token(a, ['pages:read', 'blocks:read', 'blocks:write', 'databases:read', 'databases:write']);

  for (const [form, document] of [['object', DEEPEST], ['string', JSON.stringify(DEEPEST)]] as const) {
    const pageId = await newPage(a);
    ok(await http('PUT', `/v1/pages/${pageId}/content`, tok, { document }), `PUT ${form}`);
    await assertReadable(a, pageId, DEEPEST, `PUT ${form}`);
    ok(await http('PUT', `/v1/pages/${pageId}/content`, tok, { document }), `PUT ${form} again`);
    const listed = await http('GET', `/v1/pages/${pageId}/blocks`, tok);
    ok(listed, 'GET blocks');
    assert.deepEqual(JSON.parse(listed.body.items[0].content), DEEPEST);
    const patched = await http('PATCH', `/v1/pages/${pageId}/content`, tok, { op: 'insert_after', content: [chain(MAX_DOC_DEPTH)] });
    ok(patched, `PATCH after ${form}`);
    await assertReadable(a, pageId, { type: 'doc', content: [chain(MAX_DOC_DEPTH), chain(MAX_DOC_DEPTH)] }, 'PATCH');
  }

  const pageId = await newPage(a);
  const db = await http('POST', '/v1/databases', tok, { name: 'Deep rows' });
  ok(db, 'create database', 201);
  const row = await http('POST', `/v1/databases/${db.body.database.id}/rows`, tok, { title: 'Row', document: DEEPEST });
  ok(row, 'create row', 201);
  const rowPage = (row.body.row.pageId ?? row.body.row.id) as string;
  await assertReadable(a, rowPage, DEEPEST, 'row body');

  const deeper = { type: 'doc', content: [chain(MAX_DOC_DEPTH + 1)] };
  for (const [what, r] of [
    ['PUT', await http('PUT', `/v1/pages/${pageId}/content`, tok, { document: deeper })],
    ['PUT string', await http('PUT', `/v1/pages/${pageId}/content`, tok, { document: JSON.stringify(deeper) })],
    ['PATCH', await http('PATCH', `/v1/pages/${pageId}/content`, tok, { op: 'insert_after', content: deeper.content })],
    ['row', await http('POST', `/v1/databases/${db.body.database.id}/rows`, tok, { title: 'No', document: deeper })],
  ] as const) {
    assert.deepEqual([r.status, r.body.error?.code, r.body.error?.message], [400, 'invalid_document', TOO_DEEP], what);
  }
});

test('MCP: create_row and edit_page_section save the deepest document; one deeper is an invalid_document tool error', async () => {
  const a = await register('mcp');
  const rest = await token(a, ['databases:read', 'databases:write']);
  const db = (await http('POST', '/v1/databases', rest, { name: 'Deep MCP' })).body.database;
  const rows = await token(a, ['databases:write']);
  const made = await mcp(rows, 'create_row', { databaseId: db.id, title: 'Row', document: DEEPEST });
  assert.equal(made.isError, false, made.text);
  await assertReadable(a, (JSON.parse(made.text) as Json).row.id, DEEPEST, 'MCP create_row');

  const pageId = await newPage(a);
  const blocks = await token(a, ['blocks:write']);
  const edited = await mcp(blocks, 'edit_page_section', { pageId, op: 'insert_after', content: [chain(MAX_DOC_DEPTH)] });
  assert.equal(edited.isError, false, edited.text);
  await assertReadable(a, pageId, DEEPEST, 'MCP edit_page_section');
  const appended = await mcp(blocks, 'append_to_page', { pageId, text: 'plain' });
  assert.equal(appended.isError, false, appended.text);

  for (const [what, r] of [
    ['create_row', await mcp(rows, 'create_row', { databaseId: db.id, title: 'No', document: TOO_DEEP_DOC })],
    ['edit_page_section', await mcp(blocks, 'edit_page_section', { pageId, op: 'insert_after', content: TOO_DEEP_DOC.content })],
  ] as const) {
    assert.equal(r.isError, true, what);
    assert.deepEqual((JSON.parse(r.text) as Json).error, { code: 'invalid_document', message: TOO_DEEP }, what);
  }
});

test('anonymous share write: the deepest document is saved and read back by the visitor and the owner; one deeper is a 400', async () => {
  const a = await register('share');
  const pageId = await newPage(a);
  const share = await http('POST', `/pages/${pageId}/share`, a.jwt, { permission: 'edit' });
  ok(share, 'share');
  const write = (doc: Node) =>
    http('POST', `/share/${share.body.token}/blocks`, null, { blockId: crypto.randomUUID(), position: 'V', type: 'doc', content: JSON.stringify(doc) });
  const refused = await write(TOO_DEEP_DOC);
  assert.deepEqual([refused.status, refused.body], [400, { error: TOO_DEEP }]);
  ok(await write(DEEPEST), 'share write');
  const read = await http('GET', `/share/${share.body.token}`, null);
  ok(read, 'share read');
  assert.deepEqual(JSON.parse(read.body.blocks[0].content), DEEPEST);
  assert.deepEqual(await storedDocs(a, pageId), [DEEPEST]);
  // A visitor's write adds no history entry; the owner's next one snapshots the page as the visitor left it.
  ok(await http('PATCH', `/pages/${pageId}`, a.jwt, { title: 'After the visit' }), 'rename');
  await assertReadable(a, pageId, DEEPEST, 'after the share write');
});

test('live editing: a saved room at the deepest level leaves a page and a history entry that read back', async () => {
  const a = await register('collab');
  const pageId = await newPage(a);
  const saved = await materializeDocBlock(a.userId, pageId, JSON.stringify(DEEPEST), 0);
  assert.equal(saved.conflict, false);
  await assertReadable(a, pageId, DEEPEST, 'collab save');
  await assert.rejects(materializeDocBlock(a.userId, pageId, JSON.stringify(TOO_DEEP_DOC), saved.version), { name: 'Error', kind: 'limit' });
});

test('duplicate: a page and a database row with the deepest document are copied whole', async () => {
  const a = await register('duplicate');
  const pageId = await newPage(a);
  ok(await postDoc(a, pageId, DEEPEST), 'create');
  const copy = await http('POST', `/pages/${pageId}/duplicate`, a.jwt, {});
  ok(copy, 'duplicate page');
  assert.deepEqual(await storedDocs(a, copy.body.id ?? copy.body.page.id), [DEEPEST]);

  const tok = await token(a, ['databases:read', 'databases:write']);
  const db = (await http('POST', '/v1/databases', tok, { name: 'Deep copies' })).body.database;
  const row = (await http('POST', `/v1/databases/${db.id}/rows`, tok, { title: 'Row', document: DEEPEST })).body.row;
  const rowCopy = await http('POST', `/rows/${row.pageId ?? row.id}/duplicate`, a.jwt);
  assert.ok(rowCopy.status < 300, rowCopy.raw);
  assert.deepEqual(await storedDocs(a, rowCopy.body.pageId ?? rowCopy.body.id), [DEEPEST]);
});

test('a column with nothing in it at the last level is refused: the paragraph it is given would be one level too deep', async () => {
  const a = await register('column');
  const columns = (depth: number): Node => {
    let node: Node = { type: 'columnList', content: [{ type: 'column' }, { type: 'column' }] };
    for (let d = depth - 2; d >= 1; d--) node = { type: 'blockquote', content: [node] };
    return { type: 'doc', content: [node] };
  };
  // The columns are at `depth`, their paragraphs one below.
  const pageId = await newPage(a);
  const saved = await postDoc(a, pageId, columns(MAX_DOC_DEPTH - 1));
  ok(saved, 'columns one level above the last');
  const [stored] = await storedDocs(a, pageId);
  ok(await http('PATCH', `/blocks/${saved.body.id}`, a.jwt, { content: JSON.stringify(stored) }), 'what was stored can be saved again');

  const refused = await postDoc(a, await newPage(a), columns(MAX_DOC_DEPTH));
  assert.deepEqual([refused.status, refused.body], [400, { error: TOO_DEEP }]);
});

test('suggestions: the deepest document can be sent, listed, rejected and accepted; one deeper is 400 invalid_document', async () => {
  const a = await register('suggest');
  const conn = await connection(a, 'suggest');
  const pageId = await newPage(a);
  const send = (document: unknown) => http('POST', `/v1/pages/${pageId}/suggestions`, conn.token, { document, summary: 's' });

  const one = await send(DEEPEST);
  ok(one, 'send', 201);
  assert.deepEqual(one.body.suggestion.proposedContent, DEEPEST);
  assert.equal(one.body.suggestion.connectionName, 'Deep suggest');
  const two = await send(JSON.stringify(DEEPEST));
  ok(two, 'send as text', 201);

  for (const [url, tok] of [[`/pages/${pageId}/suggestions`, a.jwt], [`/v1/pages/${pageId}/suggestions?status=pending`, conn.token]] as const) {
    const listed = await http('GET', url, tok);
    ok(listed, url);
    assert.deepEqual(listed.body.items.map((s: Json) => s.id), [two.body.suggestion.id, one.body.suggestion.id], 'newest first');
    assert.deepEqual(listed.body.items.map((s: Json) => s.proposedContent), [DEEPEST, DEEPEST]);
  }

  const rejected = await http('POST', `/suggestions/${one.body.suggestion.id}/reject`, a.jwt);
  ok(rejected, 'reject');
  assert.deepEqual([rejected.body.suggestion.status, rejected.body.suggestion.proposedContent], ['rejected', DEEPEST]);
  const accepted = await http('POST', `/suggestions/${two.body.suggestion.id}/accept`, a.jwt);
  ok(accepted, 'accept');
  assert.deepEqual([accepted.body.suggestion.status, accepted.body.suggestion.reviewedBy], ['accepted', a.userId]);
  await assertReadable(a, pageId, DEEPEST, 'accepted suggestion');

  const refused = await send(TOO_DEEP_DOC);
  assert.deepEqual([refused.status, refused.body.error.code, refused.body.error.message], [400, 'invalid_document', TOO_DEEP]);
  const huge = await http('POST', `/v1/pages/${pageId}/suggestions`, conn.token, `{"document":{"type":"doc","x":${hugeNesting(20_000)}}}`);
  assert.deepEqual([huge.status, huge.body.error.code, huge.body.error.message], [400, 'invalid_document', TOO_DEEP], 'nesting that would overflow the stack');
});

test('inbound hooks: append and create take the deepest document at suggest and at edit level; deeper is a 400', async () => {
  const a = await register('hook');
  const suggest = await connection(a, 'suggest');
  const edit = await connection(a, 'edit');
  const twice: Node = { type: 'doc', content: [chain(MAX_DOC_DEPTH), chain(MAX_DOC_DEPTH)] };

  const pageId = await newPage(a);
  ok(await postDoc(a, pageId, DEEPEST), 'create');
  const proposed = await hook(suggest, JSON.stringify({ action: 'append', pageId, document: DEEPEST }));
  ok(proposed, 'append at suggest level', 202);
  assert.deepEqual(proposed.body.suggestion.proposedContent, twice);
  ok(await http('POST', `/suggestions/${proposed.body.suggestion.id}/accept`, a.jwt), 'accept append');
  await assertReadable(a, pageId, twice, 'accepted append');

  const child = await hook(suggest, JSON.stringify({ action: 'create', parentId: pageId, title: 'Child', document: DEEPEST }));
  ok(child, 'create at suggest level', 202);
  const made = await http('POST', `/suggestions/${child.body.suggestion.id}/accept`, a.jwt);
  ok(made, 'accept create');
  assert.deepEqual(await storedDocs(a, made.body.createdPageId), [DEEPEST]);

  const applied = await newPage(a);
  ok(await hook(edit, JSON.stringify({ action: 'append', pageId: applied, document: DEEPEST })), 'append at edit level');
  await assertReadable(a, applied, DEEPEST, 'applied append');
  const created = await hook(edit, JSON.stringify({ action: 'create', title: 'Made', document: DEEPEST }));
  ok(created, 'create at edit level', 201);
  await assertReadable(a, created.body.page.id, DEEPEST, 'applied create');

  for (const conn of [suggest, edit]) {
    const refused = await hook(conn, JSON.stringify({ action: 'append', pageId: applied, document: TOO_DEEP_DOC }));
    assert.deepEqual([refused.status, refused.body], [400, { error: TOO_DEEP }]);
    const huge = await hook(conn, `{"action":"append","pageId":"${applied}","document":{"type":"doc","x":${hugeNesting(20_000)}}}`);
    assert.deepEqual([huge.status, huge.body], [400, { error: TOO_DEEP }]);
  }
});

test('Notion import: a page of toggles nested to the limit is imported whole; a deeper one is reported, and the rest still imports', async () => {
  const a = await register('import');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-deep-import-'));
  const at = '2026-12-01T00:00:00.000Z';
  try {
    fs.mkdirSync(path.join(dir, 'pages'));
    // One Notion toggle becomes two nested nodes (toggle, toggleContent); the innermost holds a paragraph with text.
    const toggles = (n: number): Json => {
      let block: Json = { object: 'block', id: 'p', type: 'paragraph', paragraph: { rich_text: [{ type: 'text', plain_text: 'inside', text: { content: 'inside' } }] } };
      for (let i = 0; i < n; i++) block = { object: 'block', id: `t${i}`, type: 'toggle', toggle: { rich_text: [] }, has_children: true, children: [block] };
      return block;
    };
    const ids = { deep: crypto.randomUUID(), tooDeep: crypto.randomUUID(), plain: crypto.randomUUID() };
    for (const [id, blocks] of [[ids.deep, [toggles(31)]], [ids.tooDeep, [toggles(32)]], [ids.plain, [toggles(0)]]] as const) {
      const page = { object: 'page', id, created_time: at, last_edited_time: at, parent: { type: 'workspace', workspace: true }, properties: {} };
      fs.writeFileSync(path.join(dir, 'pages', `${id}.json`), JSON.stringify({ page, blocks }));
    }
    fs.writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({ version: 1, exportedAt: at, databaseIds: [], pageIds: Object.values(ids), rowIds: [], lastEdited: {}, files: {} }),
    );

    const report = await importNotionBundle({ bundleDir: dir, workspaceId: a.workspaceId, asUserId: a.userId, dryRun: false });
    const map = JSON.parse(fs.readFileSync(path.join(dir, 'idmap.json'), 'utf8')) as { entries: Record<string, { jotburyId: string }> };
    assert.deepEqual(report.failures.map((f) => f.id), [ids.tooDeep], JSON.stringify(report.failures));
    for (const id of [ids.deep, ids.plain]) {
      const [doc] = await storedDocs(a, map.entries[id].jotburyId);
      assert.ok(JSON.stringify(doc).includes('"text":"inside"'), id);
      await assertReadable(a, map.entries[id].jotburyId, doc, `import ${id}`);
    }
    assert.deepEqual(await storedDocs(a, map.entries[ids.tooDeep].jotburyId), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
