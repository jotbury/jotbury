// Text that Postgres cannot store, and JSON it (or the database library) cannot take, on every way in. Until 2026-12-22
// these were a 500: the NUL character (U+0000) in any text, half an emoji (a lone surrogate) in a JSON column, and free
// JSON such as a block's props nested more than about 120 levels deep.
//
// The rule (src/request-input.ts, one hook for all routes): in what people paste or import (page titles, documents, CSV)
// the NUL is dropped and the rest saved; anywhere else the request is a 400. Half an emoji becomes U+FFFD, everywhere.

import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { sanitizeDocContent } from '../src/blocks/service.ts';
import { sanitizeOriginalName } from '../src/files/magic.ts';
import { parseHeadMetadata } from '../src/linkpreview/html.ts';
import { makeStorable } from '../src/request-input.ts';
import { resetHookRateLimiter } from '../src/routes/hooks.ts';
import { signWebhookPayload } from '../src/webhooks/crypto.ts';
import { createPage, registerActor, SUPER_CFG, uniq, type Actor, type App } from './guests-helpers.ts';
import { importNotionBundle } from './helpers/whole-bundle.ts';

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Answer = { status: number; raw: string; body: Json };

let app: App;
let superC: pg.Client;
let savedSecretKey: string | undefined;
let a: Actor;
let page: string;
let docPage: string;
let docBlock: string;
let comment: string;
let shareToken: string;
let linked: { doc: string; text: string }; // the blocks of the page that shareToken shares
let teamspace: string;
let database: Json;
let row: string;
let view: string;
let token: string;
let readToken: string;
let writeToken: string;
let connection: Json;

async function call(method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, as: string | null, payload?: unknown, headers: Json = {}): Promise<Answer> {
  const res = await app.inject({
    method,
    url,
    headers: {
      ...(as ? { authorization: `Bearer ${as}` } : {}),
      ...(typeof payload === 'string' && !headers['content-type'] ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(payload === undefined ? {} : { payload: payload as Json }),
  });
  let body: Json = {};
  try {
    body = JSON.parse(res.body) as Json;
  } catch {
    // not JSON (a CSV export, a page)
  }
  return { status: res.statusCode, raw: res.body, body };
}

/** A tool call; the tool's own refusal counts as a 400, as it would be over REST. */
async function mcp(as: string, name: string, args: Json): Promise<Answer> {
  const accept = { accept: 'application/json, text/event-stream' };
  const res = await call('POST', '/mcp', as, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, accept);
  if (res.status !== 200) return res;
  const line = res.raw.trim().split('\n').filter((l) => l.startsWith('data:')).pop()!;
  const { result } = JSON.parse(line.slice(5)) as Json;
  const text = result.content[0].text as string;
  return { status: result.isError ? (/internal|unexpected/i.test(text) ? 500 : 400) : 200, raw: text, body: {} };
}

async function hook(body: Json): Promise<Answer> {
  resetHookRateLimiter();
  const ts = String(Math.floor(Date.now() / 1000));
  const raw = JSON.stringify(body);
  return call('POST', `/hooks/${connection.id}`, null, raw, {
    'content-type': 'application/json',
    'x-jotbury-signature': signWebhookPayload(connection.signingSecret, ts, raw),
    'x-jotbury-timestamp': ts,
    'x-jotbury-delivery': crypto.randomUUID(),
  });
}

const para = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
/** encodeURIComponent throws on half an emoji, so a browser cannot send one in an address either. */
const wellFormed = (t: string) => t.replace(/\p{Surrogate}/gu, '\ufffd');
const idem = () => ({ 'idempotency-key': crypto.randomUUID() });

before(async () => {
  savedSecretKey = process.env.WEBHOOK_SECRET_KEY;
  process.env.WEBHOOK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
  await app.ready();
  a = await registerActor(app, 'unstorable');
  const made = async (r: Promise<Answer>) => {
    const res = await r;
    assert.ok(res.status < 300, res.raw);
    return res.body;
  };
  page = await createPage(app, a, 'P');
  docPage = await createPage(app, a, 'D');
  docBlock = (await made(call('POST', '/blocks', a.token, { pageId: docPage, type: 'doc', content: JSON.stringify(para('x')) }))).id;
  comment = (await made(call('POST', `/pages/${page}/comments`, a.token, { body: 'hello' }))).id;
  const sharedPage = await createPage(app, a, 'S');
  linked = {
    doc: (await made(call('POST', '/blocks', a.token, { pageId: sharedPage, type: 'doc', content: JSON.stringify(para('x')) }))).id,
    text: (await made(call('POST', '/blocks', a.token, { pageId: sharedPage, type: 'paragraph' }))).id,
  };
  shareToken = (await made(call('POST', `/pages/${sharedPage}/share`, a.token, { permission: 'edit' }))).token;
  teamspace = (await made(call('POST', `/workspaces/${a.workspaceId}/teamspaces`, a.token, { name: 'T' }))).id;
  const minted = (scopes: string[]) => made(call('POST', `/workspaces/${a.workspaceId}/tokens`, a.token, { name: 't', scopes }));
  token = (await minted(['pages:read', 'pages:write', 'blocks:read', 'blocks:write', 'databases:read', 'databases:write'])).token;
  readToken = (await minted(['pages:read', 'blocks:read', 'databases:read', 'search:read'])).token;
  writeToken = (await minted(['pages:write', 'blocks:write', 'databases:write'])).token;
  database = (await made(call('POST', '/v1/databases', token, { name: 'DB' }))).database;
  const text = await made(call('POST', `/databases/${database.id}/properties`, a.token, { name: 'Notes', type: 'text' }));
  database.text = text.id;
  database.titleId = (await superC.query(`SELECT id FROM database_properties WHERE database_id = $1 AND type = 'title'`, [database.id])).rows[0].id;
  row = (await made(call('POST', `/databases/${database.id}/rows`, a.token, { title: 'R' }))).id;
  view = (await made(call('POST', `/databases/${database.id}/views`, a.token, { name: 'V', type: 'table' }))).id;
  connection = await made(call('POST', `/workspaces/${a.workspaceId}/connections`, a.token, { name: 'c', kind: 'n8n', level: 'edit' }));
});

after(async () => {
  if (savedSecretKey === undefined) delete process.env.WEBHOOK_SECRET_KEY;
  else process.env.WEBHOOK_SECRET_KEY = savedSecretKey;
  await app?.close();
  await superC?.end();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

/** Requests by what they do with a text: the NUL in a pasted or imported one is dropped, in the others refused. */
const PASTED: Record<string, (text: string) => Promise<Answer>> = {
  'POST /pages title': (t) => call('POST', '/pages', a.token, { workspaceId: a.workspaceId, title: t }),
  'PATCH /pages/:id title': (t) => call('PATCH', `/pages/${page}`, a.token, { title: t }),
  'POST /workspaces/:id/pages title': (t) => call('POST', `/workspaces/${a.workspaceId}/pages`, a.token, { title: t }),
  'POST /blocks document': async (t) =>
    call('POST', '/blocks', a.token, { pageId: await createPage(app, a, 'P'), type: 'doc', content: JSON.stringify(para(t)) }),
  'PATCH /blocks/:id document': (t) => call('PATCH', `/blocks/${docBlock}`, a.token, { content: JSON.stringify(para(`${t}${uniq()}`)) }),
  'POST /blocks text of another type': (t) => call('POST', '/blocks', a.token, { pageId: page, type: 'paragraph', content: t }),
  'POST /share/:token/blocks': (t) =>
    call('POST', `/share/${shareToken}/blocks`, null, { blockId: linked.doc, position: 'V', type: 'doc', content: JSON.stringify(para(t)) }),
  'POST /databases/:id/rows title': (t) => call('POST', `/databases/${database.id}/rows`, a.token, { title: t }),
  'PATCH /rows/:id title': (t) => call('PATCH', `/rows/${row}`, a.token, { title: t }),
  'CSV import (JSON)': (t) =>
    call('POST', `/databases/${database.id}/import.csv`, a.token, { csv: `Name,Notes\r\n${t},${t}\r\n`, mapping: { Name: database.titleId, Notes: database.text } }),
  'CSV import, dry run (text/csv)': (t) =>
    call('POST', `/databases/${database.id}/import.csv?dryRun=true`, a.token, `Name,Notes\r\n${t},${t}\r\n`, { 'content-type': 'text/csv' }),
  'v1 POST /pages title': (t) => call('POST', '/v1/pages', token, { title: t }),
  'v1 PATCH /pages/:id title': (t) => call('PATCH', `/v1/pages/${page}`, token, { title: t }),
  'v1 PUT content, object': (t) => call('PUT', `/v1/pages/${docPage}/content`, token, { document: para(`${t}${uniq()}`) }),
  'v1 PUT content, string': (t) => call('PUT', `/v1/pages/${docPage}/content`, token, { document: JSON.stringify(para(`${t}${uniq()}`)) }),
  'v1 PUT content, outside its text': (t) =>
    call('PUT', `/v1/pages/${docPage}/content`, token, { document: { ...para(uniq()), attrs: { note: t, [t]: 1 } } }),
  'v1 PATCH content': (t) => call('PATCH', `/v1/pages/${docPage}/content`, token, { op: 'insert_after', content: para(t).content }),
  'v1 POST rows title and document': (t) => call('POST', `/v1/databases/${database.id}/rows`, token, { title: t, document: para(t) }, idem()),
  'v1 PATCH row title': (t) => call('PATCH', `/v1/rows/${row}`, token, { title: t }),
  'v1 POST suggestions document': (t) => call('POST', `/v1/pages/${docPage}/suggestions`, connection.token, { document: para(`${t}${uniq()}`) }),
  'MCP create_page': (t) => mcp(writeToken, 'create_page', { title: t, text: t }),
  'MCP append_to_page': (t) => mcp(writeToken, 'append_to_page', { pageId: docPage, text: t }),
  'MCP edit_page_section': (t) => mcp(writeToken, 'edit_page_section', { pageId: docPage, op: 'insert_after', content: para(t).content }),
  'MCP create_row': (t) => mcp(writeToken, 'create_row', { databaseId: database.id, title: t, document: para(t) }),
  'MCP add_comment': (t) => mcp(writeToken, 'add_comment', { pageId: page, text: t }),
  'hook create': (t) => hook({ action: 'create', title: t, document: para(t) }),
};
const OTHER: Record<string, (text: string) => Promise<Answer>> = {
  'POST /auth/register name': (t) => call('POST', '/auth/register', null, { email: `u-${uniq()}@example.com`, password: 'password123', name: t }),
  'PATCH /workspaces/:id name': (t) => call('PATCH', `/workspaces/${a.workspaceId}`, a.token, { name: t }),
  'POST teamspaces name': (t) => call('POST', `/workspaces/${a.workspaceId}/teamspaces`, a.token, { name: t }),
  'PATCH teamspaces name': (t) => call('PATCH', `/teamspaces/${teamspace}`, a.token, { name: t }),
  'POST tokens name': (t) => call('POST', `/workspaces/${a.workspaceId}/tokens`, a.token, { name: t, scopes: ['pages:read'] }),
  'POST connections name': (t) => call('POST', `/workspaces/${a.workspaceId}/connections`, a.token, { name: t, kind: 'n8n' }),
  'POST comments body': (t) => call('POST', `/pages/${page}/comments`, a.token, { body: t }),
  'POST comments quote': (t) => call('POST', `/pages/${docPage}/comments`, a.token, { body: 'x', blockId: docBlock, anchorQuote: t }),
  'PATCH comments body': (t) => call('PATCH', `/comments/${comment}`, a.token, { body: t }),
  'POST /pages icon': (t) => call('POST', '/pages', a.token, { workspaceId: a.workspaceId, icon: t }),
  'POST /blocks type': (t) => call('POST', '/blocks', a.token, { pageId: page, type: t }),
  'POST /blocks props': (t) => call('POST', '/blocks', a.token, { pageId: page, type: 'paragraph', props: { x: [t] } }),
  'POST /blocks props, a title in it': (t) => call('POST', '/blocks', a.token, { pageId: page, type: 'paragraph', props: { title: t } }),
  'POST /blocks props, a key': (t) => call('POST', '/blocks', a.token, { pageId: page, type: 'paragraph', props: { [t]: 1 } }),
  'PATCH /blocks/:id props': (t) => call('PATCH', `/blocks/${docBlock}`, a.token, { props: { x: t } }),
  'POST /share/:token/blocks props': (t) =>
    call('POST', `/share/${shareToken}/blocks`, null, { blockId: linked.text, position: 'V', type: 'paragraph', props: { x: t } }),
  'POST databases name and description': (t) => call('POST', `/workspaces/${a.workspaceId}/databases`, a.token, { name: t, description: t }),
  'POST properties name': (t) => call('POST', `/databases/${database.id}/properties`, a.token, { name: `${t}${uniq()}`, type: 'text' }),
  'POST properties option': (t) =>
    call('POST', `/databases/${database.id}/properties`, a.token, { name: uniq(), type: 'select', config: { options: [{ id: crypto.randomUUID(), name: t, color: 'gray' }] } }),
  'POST rows value': (t) => call('POST', `/databases/${database.id}/rows`, a.token, { values: { [database.text]: t } }),
  'PATCH rows value': (t) => call('PATCH', `/rows/${row}`, a.token, { values: { [database.text]: t } }),
  'PATCH rows/bulk value': (t) => call('PATCH', `/databases/${database.id}/rows/bulk`, a.token, { pageIds: [row], values: { [database.text]: t } }),
  'PATCH views name': (t) => call('PATCH', `/views/${view}`, a.token, { name: t }),
  'PATCH views filter': (t) =>
    call('PATCH', `/views/${view}`, a.token, { config: { filter: { propertyId: database.text, op: 'contains', value: t } } }),
  'GET rows ?filter': (t) =>
    call('GET', `/databases/${database.id}/rows?filter=${encodeURIComponent(JSON.stringify({ propertyId: database.text, op: 'contains', value: wellFormed(t) }))}`, a.token),
  'POST formula/validate': (t) => call('POST', `/databases/${database.id}/formula/validate`, a.token, { expression: `"${t}"` }),
  'GET search ?q': (t) => call('GET', `/search?workspaceId=${a.workspaceId}&q=${encodeURIComponent(wellFormed(t))}`, a.token),
  'v1 POST databases name': (t) => call('POST', '/v1/databases', token, { name: t }, idem()),
  'v1 POST properties name': (t) => call('POST', `/v1/databases/${database.id}/properties`, token, { name: `${t}${uniq()}`, type: 'text' }),
  'v1 POST rows value': (t) => call('POST', `/v1/databases/${database.id}/rows`, token, { values: { Notes: t } }, idem()),
  'v1 query filter': (t) =>
    call('POST', `/v1/databases/${database.id}/query`, token, { filter: { property: 'Notes', op: 'contains', value: t } }),
  'v1 POST comments body': (t) => call('POST', `/v1/pages/${docPage}/comments`, connection.token, { body: t }),
  'v1 POST suggestions summary': (t) => call('POST', `/v1/pages/${docPage}/suggestions`, connection.token, { document: para(uniq()), summary: t }),
  'MCP search_pages': (t) => mcp(readToken, 'search_pages', { query: t }),
  'MCP create_row value': (t) => mcp(writeToken, 'create_row', { databaseId: database.id, values: { [database.text]: t } }),
  'hook summary': (t) => hook({ action: 'append', pageId: docPage, document: para(uniq()), summary: t }),
};


const NUL = 'n\u0000l';
const HALF_EMOJI = 'h\ud800lf';
/** Texts that look like trouble and are not: they must come back exactly as they were sent. */
const HONEST = 'é 😀 \\u0000 \\ud800 \u0001 "quoted"';

for (const [name, request] of Object.entries(PASTED)) {
  test(`pasted or imported: ${name}: a NUL and half an emoji do not stop the save`, async () => {
    for (const text of ['plain', NUL, HALF_EMOJI]) {
      const r = await request(text);
      assert.ok(r.status < 300, `${JSON.stringify(text)}: ${r.status} ${r.raw.slice(0, 200)}`);
    }
  });
}
for (const [name, request] of Object.entries(OTHER)) {
  test(`elsewhere: ${name}: a NUL is a 400, half an emoji is not`, async () => {
    for (const [text, refused] of [['plain', false], [NUL, true], [HALF_EMOJI, false]] as const) {
      const r = await request(text);
      if (refused) assert.deepEqual([r.status, /NUL character \(U\+0000\) is not allowed|invalid filter JSON/.test(r.raw)], [400, true], r.raw.slice(0, 200));
      else assert.ok(r.status < 300, `${JSON.stringify(text)}: ${r.status} ${r.raw.slice(0, 200)}`);
    }
  });
}

const docText = async (pageId: string): Promise<string> => {
  const blocks = (await call('GET', `/pages/${pageId}/blocks`, a.token)).body as unknown as Json[];
  return JSON.parse(blocks.find((b) => b.type === 'doc')!.content).content.map((n: Json) => n.content?.[0]?.text).join('|');
};
const title = async (pageId: string): Promise<string> => (await call('GET', `/pages/${pageId}`, a.token)).body.title;
const newestVersion = async (pageId: string): Promise<Json> => {
  const { items } = (await call('GET', `/pages/${pageId}/versions`, a.token)).body;
  return (await call('GET', `/pages/${pageId}/versions/${items[0].id}`, a.token)).body;
};

test('what is saved: the text without the NUL, half an emoji as U+FFFD, honest text untouched', async () => {
  for (const [text, saved] of [[NUL, 'nl'], [HALF_EMOJI, 'h\ufffdlf'], [HONEST, HONEST]]) {
    const id = (await call('POST', '/pages', a.token, { workspaceId: a.workspaceId, title: text })).body.id;
    assert.equal((await call('POST', '/blocks', a.token, { pageId: id, type: 'doc', content: JSON.stringify(para(text)) })).status, 200);
    assert.deepEqual([await title(id), await docText(id)], [saved, saved]);
    assert.deepEqual((await newestVersion(id)).content, para(saved), 'and in the history');

    const viaV1 = (await call('POST', `/v1/databases/${database.id}/rows`, token, { title: text, document: para(text) }, idem())).body.row;
    assert.deepEqual([viaV1.title, await docText(viaV1.id)], [saved, saved]);

    const csv = `Name,Notes\r\n"${text.replaceAll('"', '""')}","${text.replaceAll('"', '""')}"\r\n`;
    const imported = await call('POST', `/databases/${database.id}/import.csv`, a.token, { csv, mapping: { Name: database.titleId, Notes: database.text } });
    assert.equal(imported.status, 200, imported.raw);
    const rows = await superC.query(
      `SELECT p.title, v.value FROM pages p JOIN database_row_values v ON v.page_id = p.id WHERE p.database_id = $1 ORDER BY p.created_at DESC LIMIT 1`,
      [database.id],
    );
    assert.deepEqual(rows.rows, [{ title: saved, value: saved }]);
  }
  for (const [text, saved] of [[HALF_EMOJI, 'h\ufffdlf'], [HONEST, HONEST]]) {
    const props = { [text]: [text, { title: text, n: 1, none: null, yes: true }] };
    const block = await call('POST', '/blocks', a.token, { pageId: page, type: 'paragraph', props });
    assert.deepEqual(block.body.props, { [saved]: [saved, { title: saved, n: 1, none: null, yes: true }] });
    assert.equal((await call('POST', `/pages/${page}/comments`, a.token, { body: text })).body.body, saved);
  }
});

test('a CSV file with a NUL in a column name: the preview names the column as the import will', async () => {
  const preview = await call('POST', `/databases/${database.id}/import.csv?dryRun=true`, a.token, 'Na\u0000me\r\nx\r\n', { 'content-type': 'text/csv' });
  assert.equal(preview.status, 200, preview.raw);
  assert.ok(preview.raw.includes('"Name"') && !preview.raw.includes('\\u0000'), preview.raw);
});

test('an upload is not looked at: it is not text, and listing the bytes of a large one would take seconds', async () => {
  const entries = mock.method(Object, 'entries');
  try {
    await call('POST', `/databases/${database.id}/import.csv?dryRun=true`, a.token, 'Name\r\nx\r\n', { 'content-type': 'text/csv' });
    assert.ok(entries.mock.callCount() > 0);
    assert.ok(!entries.mock.calls.some((c) => Buffer.isBuffer(c.arguments[0])));
  } finally {
    entries.mock.restore();
  }
});

test('the address, the query and hidden JSON: 400, in the shape of the route; a cursor with a NUL is an invalid cursor', async () => {
  const message = 'the NUL character (U+0000) is not allowed here';
  assert.deepEqual((await call('GET', '/pages/a%00b', a.token)).body, { error: message });
  assert.deepEqual((await call('GET', `/search?workspaceId=${a.workspaceId}&q=a%00b`, a.token)).body, { error: message });
  for (const [method, url] of [['GET', '/v1/pages/a%00b'], ['POST', '/mcp']] as const) {
    const r = await call(method, url, token, method === 'POST' ? { jsonrpc: '2.0', id: NUL } : undefined);
    const { requestId, ...error } = r.body.error;
    assert.deepEqual([r.status, error], [400, { code: 'invalid_input', message }]);
    assert.match(requestId, /^[0-9a-f-]{36}$/);
  }
  for (const what of ['sort', 'filter']) {
    const hidden = encodeURIComponent(JSON.stringify([{ propertyId: NUL }]));
    const r = await call('GET', `/databases/${database.id}/rows?${what}=${hidden}`, a.token);
    assert.deepEqual([r.status, r.body], [400, { error: `invalid ${what} JSON` }]);
  }
  const cursor = (value: Json) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const rows = await call('GET', `/databases/${database.id}/rows?cursor=${cursor({ pos: NUL, id: crypto.randomUUID(), s: [] })}`, a.token);
  assert.deepEqual([rows.status, rows.body], [400, { error: 'invalid cursor' }]);
  const v1 = await call('GET', `/v1/pages?cursor=${cursor({ p: NUL, i: 'x' })}`, token);
  assert.equal(v1.status, 400, v1.raw);
});

/** `{"a":{"a":...}}`, built as text: JSON.stringify of it would overflow the stack in the test itself. */
const nested = (levels: number) => '{"a":'.repeat(levels) + '1' + '}'.repeat(levels);

test('free JSON nested too deeply, or with too many parts, is a 400 on every route that takes some', async () => {
  const TOO_LARGE = 'request too deeply nested or too large';
  const requests: Record<string, (json: string) => Promise<Answer>> = {
    'POST /blocks props': (j) => call('POST', '/blocks', a.token, `{"pageId":"${page}","type":"paragraph","props":{"x":${j}}}`),
    'POST /blocks props, under a pasted key': (j) => call('POST', '/blocks', a.token, `{"pageId":"${page}","type":"paragraph","props":{"content":${j}}}`),
    'PATCH /blocks/:id props': (j) => call('PATCH', `/blocks/${docBlock}`, a.token, `{"props":{"x":${j}}}`),
    'POST /share/:token/blocks props': (j) =>
      call('POST', `/share/${shareToken}/blocks`, null, `{"blockId":"${linked.text}","position":"V","type":"paragraph","props":{"x":${j}}}`),
    'POST properties config': (j) => call('POST', `/databases/${database.id}/properties`, a.token, `{"name":"${uniq()}","type":"text","config":{"content":${j}}}`),
    'PATCH views config': (j) => call('PATCH', `/views/${view}`, a.token, `{"config":{"filter":{"text":${j}}}}`),
    'POST rows values': (j) => call('POST', `/databases/${database.id}/rows`, a.token, `{"values":{"content":${j}}}`, idem()),
    'v1 POST rows values': (j) => call('POST', `/v1/databases/${database.id}/rows`, token, `{"values":{"content":${j}}}`, idem()),
    'v1 PATCH rows values': (j) => call('PATCH', `/v1/rows/${row}`, token, `{"values":{"Notes":${j}}}`),
    'v1 query filter': (j) => call('POST', `/v1/databases/${database.id}/query`, token, `{"filter":{"text":${j}}}`),
    'v1 query sorts': (j) => call('POST', `/v1/databases/${database.id}/query`, token, `{"sorts":[{"text":${j}}]}`),
    'MCP create_row values': (j) =>
      call('POST', '/mcp', writeToken, `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"create_row","arguments":{"databaseId":"${database.id}","values":{"Notes":${j}}}}}`, {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      }),
    'a field that takes no JSON': (j) => call('POST', `/pages/${page}/comments`, a.token, `{"body":${j}}`),
  };
  for (const [name, request] of Object.entries(requests)) {
    for (const [what, json] of [['200 levels', nested(200)], ['20,000 levels', nested(20_000)], ['100,001 parts', `[${'{},'.repeat(100_000)}{}]`]]) {
      if (name.startsWith('MCP') && what === '100,001 parts') continue; // more than the 256 KB it takes at all: a 413
      const r = await request(json);
      const said = typeof r.body.error === 'string' ? r.body.error : r.body.error.message;
      assert.deepEqual([r.status, said], [400, TOO_LARGE], `${name}, ${what}: ${r.raw.slice(0, 200)}`);
    }
  }
  const deepFilter = await call('GET', `/databases/${database.id}/rows?filter=${encodeURIComponent(nested(200))}`, a.token);
  assert.deepEqual([deepFilter.status, deepFilter.body], [400, { error: 'invalid filter JSON' }]);

  // The limits themselves: 100 levels and 100,000 parts, the request's own object and `props` included.
  const props = (json: string) => call('POST', '/blocks', a.token, `{"pageId":"${page}","type":"paragraph","props":${json}}`);
  const deepest = await props(nested(99));
  assert.equal(deepest.status, 200, deepest.raw.slice(0, 200));
  assert.equal((await call('GET', `/pages/${page}/blocks`, a.token)).status, 200, 'and it reads back');
  assert.equal((await props(nested(100))).status, 400);
  const parts = (n: number) => `{"x":[${Array.from({ length: n - 3 }, () => '{}').join(',')}]}`;
  assert.equal((await props(parts(100_000))).status, 200);
  assert.equal((await props(parts(100_001))).status, 400);
});

test('an emoji cut in half by the server itself: at the length limit of a text, by a formula, in a link preview', async () => {
  const id = await createPage(app, a, 'Cut');
  const longest = 'x'.repeat(199_999);
  const long = await call('POST', '/blocks', a.token, { pageId: id, type: 'doc', content: JSON.stringify(para(`${longest}😀`)) });
  assert.equal(long.status, 200, long.raw.slice(0, 200));
  assert.equal(await docText(id), `${longest}\ufffd`);

  const formula = await call('POST', `/databases/${database.id}/properties`, a.token, {
    name: 'First', type: 'formula', config: { expression: 'substring(prop("Notes"), 0, 1)', resultType: 'string' },
  });
  assert.equal(formula.status, 200, formula.raw);
  const cut = await call('PATCH', `/rows/${row}`, a.token, { values: { [database.text]: '😀' } });
  assert.equal(cut.status, 200, cut.raw);
  const { rows } = await superC.query(`SELECT value FROM database_row_values WHERE page_id = $1 AND value = to_jsonb($2::text)`, [row, '\ufffd']);
  assert.equal(rows.length, 1);

  const preview = parseHeadMetadata('<head><title>a\u0000b&#55357;c</title></head>', 'https://example.com/');
  assert.equal(preview.title, 'ab\ufffdc');
});

test('names the server makes itself and cuts at a length limit: half an emoji at the end is left off', async () => {
  /** A name whose emoji lies across the limit once `prefix` is in front of it. */
  const across = (limit: number, prefix: string) => 'x'.repeat(limit - prefix.length - 1) + '😀';
  const cut = (limit: number, prefix: string) => (prefix + across(limit, prefix)).slice(0, limit - 1);

  const pageTitle = across(500, 'Copy of ');
  const id = await createPage(app, a, pageTitle);
  const copy = await call('POST', `/pages/${id}/duplicate`, a.token, {});
  assert.equal(copy.status, 200, copy.raw.slice(0, 200));
  assert.equal(await title(copy.body.page.id), cut(500, 'Copy of '));
  const untitled = await call('POST', `/pages/${await createPage(app, a, '')}/duplicate`, a.token, {});
  assert.equal(await title(untitled.body.page.id), 'Copy of Untitled');

  const named = (await call('POST', '/v1/databases', token, { name: 'Host' }, idem())).body.database;
  const host = (await superC.query('SELECT page_id FROM databases WHERE id = $1', [named.id])).rows[0].page_id;
  assert.equal((await call('PATCH', `/pages/${host}`, a.token, { title: across(200, 'Copy of ') })).status, 200);
  const hostCopy = await call('POST', `/pages/${host}/duplicate`, a.token, {});
  assert.equal(hostCopy.status, 200, hostCopy.raw.slice(0, 200));
  const copied = await superC.query('SELECT name FROM databases WHERE page_id = $1', [hostCopy.body.page.id]);
  assert.deepEqual(copied.rows, [{ name: cut(200, 'Copy of ') }]);

  const made = await call('POST', `/workspaces/${a.workspaceId}/connections`, a.token, { name: across(100, 'Connection: '), kind: 'n8n', level: 'edit' });
  assert.equal(made.status, 201, made.raw.slice(0, 200));
  const rotated = await call('POST', `/connections/${made.body.id}/rotate`, a.token, {});
  assert.equal(rotated.status, 200, rotated.raw.slice(0, 200));
  const keys = await superC.query('SELECT name FROM api_tokens WHERE workspace_id = $1 AND name LIKE $2', [a.workspaceId, 'Connection: x%']);
  assert.deepEqual(keys.rows, [{ name: cut(100, 'Connection: ') }, { name: cut(100, 'Connection: ') }]);

  assert.equal(sanitizeOriginalName(across(200, '')), cut(200, ''));
});

test('a page whose saved document holds a NUL (a share link could store one before) can be renamed, edited and copied', async () => {
  const id = await createPage(app, a, 'Old');
  await superC.query(
    `INSERT INTO blocks (id, page_id, workspace_id, position, type, content, props, created_at, updated_at) VALUES ($1, $2, $3, 'V', 'doc', $4, '{}', now(), now())`,
    [crypto.randomUUID(), id, a.workspaceId, JSON.stringify(para(NUL))],
  );
  const renamed = await call('PATCH', `/pages/${id}`, a.token, { title: 'New' });
  assert.equal(renamed.status, 200, renamed.raw);
  assert.deepEqual((await newestVersion(id)).content, para('nl'));
  const copy = await call('POST', `/pages/${id}/duplicate`, a.token, {});
  assert.equal(copy.status, 200, copy.raw);
});

test('Notion import: names and text with a NUL arrive without it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-nul-import-'));
  const at = '2026-12-01T00:00:00.000Z';
  const id = crypto.randomUUID();
  const rich = (text: string) => [{ type: 'text', plain_text: text, text: { content: text } }];
  try {
    fs.mkdirSync(path.join(dir, 'pages'));
    const parent = { type: 'workspace', workspace: true };
    const properties = { ['Ti\u0000tle']: { id: 'title', type: 'title', title: rich(`${'x'.repeat(498)}${NUL[0]}\u0000😀`) } };
    const blocks = [{ object: 'block', id: 'p', type: 'paragraph', paragraph: { rich_text: rich(HALF_EMOJI + NUL) } }];
    fs.writeFileSync(path.join(dir, 'pages', `${id}.json`), JSON.stringify({ page: { object: 'page', id, icon: { type: 'emoji', emoji: `${'x'.repeat(15)}😀` }, created_time: at, last_edited_time: at, parent, properties }, blocks }));
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ version: 1, exportedAt: at, databaseIds: [], pageIds: [id], rowIds: [], lastEdited: {}, files: {} }));
    const report = await importNotionBundle({ bundleDir: dir, workspaceId: a.workspaceId!, asUserId: a.userId, dryRun: false });
    assert.deepEqual(report.failures, []);
    const map = JSON.parse(fs.readFileSync(path.join(dir, 'idmap.json'), 'utf8')) as { entries: Record<string, { jotburyId: string }> };
    assert.deepEqual([await title(map.entries[id].jotburyId), await docText(map.entries[id].jotburyId)], [`${'x'.repeat(498)}n`, 'h\ufffdlfnl']);
    const { rows } = await superC.query('SELECT icon FROM pages WHERE id = $1', [map.entries[id].jotburyId]);
    assert.deepEqual(rows, [{ icon: 'x'.repeat(15) }], 'and an emoji across a length limit is left off');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a name that every object has cannot be smuggled into a document with a NUL in it', async () => {
  for (const name of ['__proto__', 'constructor']) {
    const smuggled = JSON.stringify(para('x')).replace('"type":"doc"', `"type":"doc","${name.slice(0, 4)}\\u0000${name.slice(4)}":{"polluted":1}`);
    const r = await call('PUT', `/v1/pages/${docPage}/content`, token, `{"document":${smuggled}}`, { 'content-type': 'application/json' });
    assert.deepEqual([r.status, r.body.error?.message], [400, 'a name in the JSON is not allowed'], r.raw.slice(0, 200));
  }
});

test('a NUL cannot carry an address or a node past the document sanitiser: it checks before it drops the NUL', () => {
  for (const href of ['java\u0000script:alert(1)', '\u0000javascript:alert(1)', 'javascript\u0000:alert(1)', '/\u0000/evil.example']) {
    const marks = [{ type: 'link', attrs: { href } }];
    const content = [{ type: 'paragraph', content: [{ type: 'text', text: 'x', marks }] }, { type: 'bookmark', attrs: { url: href } }];
    assert.equal(sanitizeDocContent('doc', JSON.stringify({ type: 'doc', content })), JSON.stringify(para('x')), href);
  }
  assert.equal(sanitizeDocContent('doc', JSON.stringify({ type: 'doc', content: [{ type: 'para\u0000graph' }] })), '{"type":"doc","content":[]}');
});

test('makeStorable: names are cleaned like values, and an import may be nested as deeply as it likes', () => {
  const deep = JSON.parse(nested(20_000)) as Json;
  makeStorable(deep, true);
  const bundle = { ['a\u0000b']: { ['c\ud800']: ['d\u0000', null, 1] } };
  makeStorable(bundle, true);
  assert.deepEqual(bundle, { ab: { 'c\ufffd': ['d', null, 1] } });
  for (const nothing of [null, undefined, 'text', 1]) makeStorable(nothing);
});
