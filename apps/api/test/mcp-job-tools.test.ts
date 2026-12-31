// MCP tools for the job API (docs/MCP.md "Job tools"): edit_page_section, create_database, and the create_row
// (document, idempotencyKey) and update_row (expectedVersion) additions; rename_property was withdrawn on 2026-12-18 (a
// rename needs databases:read, which an MCP write key never holds). Each tool calls the same service
// functions as its /v1 route, so these tests pin the MCP side of the contract: scopes, connection level and page scope,
// tenancy (another workspace's id answers exactly like an unknown id), idempotency, version checks, unreadable bodies.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { resetBadTokenLimiter } from '../src/tokens/auth.ts';
import { jobToolError } from '../src/routes/mcp.ts';
import { ConflictError, InvalidDocumentError } from '../src/blocks/service.ts';
import { BadRequestError, ConflictError as DbConflictError, RowConflictError } from '../src/databases/service.ts';
import { DatabaseLockedError } from '../src/databases/page-access.ts';
import { DocEditError } from '../src/blocks/doc-edit.ts';
import { ForbiddenError, NotFoundError } from '../src/permissions.ts';
import { ensureRls } from './helpers/rls.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

type App = ReturnType<typeof buildApp>;
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

function pgConfig(url: string): pg.ConnectionConfig {
  const u = new URL(url);
  const cfg: pg.ConnectionConfig = { user: u.username, database: u.pathname.replace(/^\//, ''), host: u.hostname };
  if (u.port) cfg.port = Number(u.port);
  if (u.password) cfg.password = u.password;
  return cfg;
}

const SUPER_CFG: pg.ConnectionConfig = process.env.DATABASE_URL
  ? pgConfig(process.env.DATABASE_URL)
  : { host: '/tmp', user: 'postgres', database: 'notion_test' };

const TEST_SECRET_KEY = crypto.randomBytes(32).toString('base64');

let superC: pg.Client;
let app: App;
let savedSecretKey: string | undefined;

interface Actor {
  userId: string;
  email: string;
  jwt: string;
  workspaceId: string;
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` });
const parse = (body: string): Json => JSON.parse(body) as Json;

async function registerActor(label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `mcpjob-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `McpJob ${label}` },
  });
  assert.equal(reg.statusCode, 200, `register ${label}: ${reg.body}`);
  const body = parse(reg.body);
  const wsRes = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) });
  return { userId: body.user.id, email, jwt: body.accessToken, workspaceId: parse(wsRes.body)[0].id };
}

async function invite(inviter: Actor, invitee: Actor, role: 'admin' | 'editor' | 'viewer'): Promise<void> {
  const inv = await app.inject({
    method: 'POST',
    url: '/invites',
    headers: auth(inviter.jwt),
    payload: { workspaceId: inviter.workspaceId, email: invitee.email, role },
  });
  assert.equal(inv.statusCode, 200, inv.body);
  const acc = await app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: auth(invitee.jwt),
    payload: { token: await mailedInviteToken(inv) },
  });
  assert.equal(acc.statusCode, 200, acc.body);
}

async function mint(actor: Actor, scopes: string[], workspaceId = actor.workspaceId): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/tokens`,
    headers: auth(actor.jwt),
    payload: { name: 'mcp job test', scopes },
  });
  assert.equal(res.statusCode, 201, res.body);
  return parse(res.body).token as string;
}

/**
 * A connection token narrowed to `writeScopes`. The product mints an edit-level connection with read AND write scopes,
 * which /mcp refuses outright (read and write cannot mix, L18), and a read-level one with read scopes only, so no write
 * tool is offered to either. A connection whose token holds only write scopes is what reaches a write tool's own
 * connection guards (level, page scope), so the tests narrow the token's scopes in the database to exercise them.
 */
async function connection(
  owner: Actor,
  scope: 'workspace' | 'pages',
  level: 'edit' | 'read',
  pageIds: string[] | undefined,
  writeScopes: string[],
): Promise<string> {
  const r = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/connections`,
    headers: auth(owner.jwt),
    payload: { kind: 'custom', name: `mcp-${scope}-${level}`, level, scope, ...(pageIds ? { pageIds } : {}) },
  });
  assert.equal(r.statusCode, 201, r.body);
  const created = parse(r.body);
  await superC.query(`UPDATE api_tokens SET scopes = $1 WHERE id = (SELECT token_id FROM connections WHERE id = $2)`, [
    writeScopes,
    created.id,
  ]);
  return created.token as string;
}

// REST token for setting up and reading back (REST allows read and write scopes together; MCP does not).
const ALL_REST = ['pages:read', 'pages:write', 'blocks:read', 'blocks:write', 'databases:read', 'databases:write'];

async function v1(method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, token: string, payload?: unknown) {
  const res = await app.inject({ method, url, headers: auth(token), ...(payload === undefined ? {} : { payload: payload as Json }) });
  return { status: res.statusCode, body: res.body ? parse(res.body) : ({} as Json) };
}

async function webPage(actor: Actor, title: string, parentId?: string): Promise<Json> {
  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${actor.workspaceId}/pages`,
    headers: auth(actor.jwt),
    payload: { title, ...(parentId ? { parentId } : {}) },
  });
  assert.equal(res.statusCode, 200, res.body);
  return parse(res.body);
}

type Node = { type: string; attrs?: Json; content?: Node[]; text?: string };
const doc = (...content: Node[]): Node => ({ type: 'doc', content });
const para = (text: string): Node => ({ type: 'paragraph', content: [{ type: 'text', text }] });
const head = (text: string, level = 2): Node => ({ type: 'heading', attrs: { level }, content: [{ type: 'text', text }] });
const texts = (d: Node) => (d.content ?? []).map((n) => (n.content ?? []).map((c) => c.text).join(''));

async function readDoc(restTok: string, pageId: string): Promise<{ doc: Node; version: number }> {
  const r = await v1('GET', `/v1/pages/${pageId}/blocks`, restTok);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const block = (r.body.items as Json[]).find((b) => b.type === 'doc');
  assert.ok(block, 'page has a doc block');
  return { doc: JSON.parse(block.content as string) as Node, version: block.version as number };
}

interface ToolResult {
  status: number;
  isError: boolean;
  text: string;
}

async function call(token: string, name: string, args: Json = {}): Promise<ToolResult> {
  const res = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: { ...auth(token), accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  });
  if (res.statusCode !== 200) return { status: res.statusCode, isError: true, text: res.body };
  const trimmed = res.body.trim();
  const raw = trimmed.startsWith('{')
    ? trimmed
    : trimmed
        .split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice('data:'.length).trim())
        .filter(Boolean)
        .pop()!;
  const rpc = parse(raw);
  if (rpc.error) return { status: 200, isError: true, text: String(rpc.error.message) };
  return { status: 200, isError: rpc.result?.isError === true, text: String(rpc.result?.content?.[0]?.text ?? '') };
}

async function listTools(token: string): Promise<string[]> {
  const res = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: { ...auth(token), accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
  });
  const trimmed = res.body.trim();
  const raw = trimmed.startsWith('{') ? trimmed : trimmed.split('\n').filter((l) => l.startsWith('data:')).pop()!.slice(5).trim();
  return (parse(raw).result.tools as Json[]).map((t) => t.name as string);
}

/** The structured error of a job tool: `{ error: { code, message, ... } }`. */
function errOf(r: ToolResult): Json {
  assert.equal(r.isError, true, `expected a tool error, got: ${r.text}`);
  return parse(r.text).error as Json;
}

function ok(r: ToolResult): Json {
  assert.equal(r.isError, false, r.text);
  return parse(r.text);
}

/** A tool the token's scopes do not allow is not offered, and calling it is refused without running anything. */
async function assertRefusedForScopes(token: string, name: string, args: Json): Promise<void> {
  assert.ok(!(await listTools(token)).includes(name), `${name} must not be offered`);
  const r = await call(token, name, args);
  assert.equal(r.isError, true);
  assert.match(r.text, /not found/i);
}

before(async () => {
  // Connections store an encrypted secret, so they need the key (a throwaway one for the test).
  savedSecretKey = process.env.WEBHOOK_SECRET_KEY;
  process.env.WEBHOOK_SECRET_KEY = TEST_SECRET_KEY;
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  await ensureRls(superC);
  app = buildApp();
  await app.ready();
});

after(async () => {
  if (savedSecretKey === undefined) delete process.env.WEBHOOK_SECRET_KEY;
  else process.env.WEBHOOK_SECRET_KEY = savedSecretKey;
  resetBadTokenLimiter();
  await app?.close();
  await superC?.end();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

// ---------------------------------------------------------------------------------------------------------------
// edit_page_section
// ---------------------------------------------------------------------------------------------------------------

test('edit_page_section: insert blocks at the start or the end (text or Tiptap nodes); other anchors refused; metadata only', async () => {
  const owner = await registerActor('eps');
  const rest = await mint(owner, ALL_REST);
  const tok = await mint(owner, ['blocks:write']);
  const page = await webPage(owner, 'Call log');
  assert.equal((await v1('PUT', `/v1/pages/${page.id}/content`, rest, { document: doc(head('Notes'), para('old'), head('Next'), para('keep')) })).status, 200);

  // An MCP write key never holds blocks:read: anchors that depend on the page's content are refused (writeonly-oracles).
  const readScope = { code: 'read_scope_required', message: 'This edit needs blocks:read.' };
  assert.deepEqual(errOf(await call(tok, 'edit_page_section', { pageId: page.id, op: 'replace_section', heading: { text: 'Notes' }, text: 'new 1\nnew 2' })), readScope);
  assert.deepEqual(errOf(await call(tok, 'edit_page_section', { pageId: page.id, op: 'insert_after', afterHeading: { text: 'Next' }, content: [para('after next')] })), readScope);

  const first = ok(await call(tok, 'edit_page_section', { pageId: page.id, op: 'insert_after', afterIndex: -1, content: [para('first')] }));
  assert.deepEqual(Object.keys(first.block).sort(), ['id', 'pageId', 'updatedAt', 'version'], 'no document text in the result');
  const after1 = await readDoc(rest, page.id);
  assert.equal(first.block.version, after1.version);
  ok(await call(tok, 'edit_page_section', { pageId: page.id, op: 'insert_after', text: 'new 1\nnew 2' }));
  ok(await call(tok, 'edit_page_section', { pageId: page.id, op: 'insert_after', text: 'last' }));
  assert.deepEqual(texts((await readDoc(rest, page.id)).doc), ['first', 'Notes', 'old', 'Next', 'keep', 'new 1', 'new 2', 'last']);

  // sanitised exactly like the REST write: a script node is dropped
  ok(await call(tok, 'edit_page_section', { pageId: page.id, op: 'insert_after', content: [{ type: 'script', content: [{ type: 'text', text: 'x' }] }] }));
  assert.ok(!(await readDoc(rest, page.id)).doc.content!.some((n) => n.type === 'script'));

  // input rules (same body validation as PATCH /v1/pages/:id/content)
  assert.equal(errOf(await call(tok, 'edit_page_section', { pageId: page.id, op: 'insert_after', text: 'a', content: [para('b')] })).code, 'invalid_input');
  assert.equal(errOf(await call(tok, 'edit_page_section', { pageId: page.id, op: 'insert_after' })).code, 'invalid_input');
  const both = errOf(await call(tok, 'edit_page_section', { pageId: page.id, op: 'insert_after', afterIndex: 0, afterHeading: { text: 'Notes' }, text: 'x' }));
  assert.deepEqual(both, { code: 'invalid_input', message: 'Pass afterIndex or afterHeading, not both.' });
  assert.equal(errOf(await call(tok, 'edit_page_section', { pageId: page.id, op: 'replace_section', text: 'x' })).code, 'invalid_input');
  assert.equal(errOf(await call(tok, 'edit_page_section', { pageId: page.id, op: 'replace_section', heading: { text: 'Nope' }, text: 'x' })).code, 'read_scope_required');

  // audited as an MCP call and as a token content write
  const audit = await superC.query(
    `SELECT action FROM audit_log WHERE workspace_id = $1 AND actor_kind = 'token' AND (action = 'page.content_update' OR (action = 'mcp.call' AND meta->>'tool' = 'edit_page_section'))`,
    [owner.workspaceId],
  );
  assert.ok(audit.rows.some((r: Json) => r.action === 'mcp.call'));
});

test('edit_page_section: a stale baseVersion is refused with currentVersion and nothing changes', async () => {
  const owner = await registerActor('eps-ver');
  const rest = await mint(owner, ALL_REST);
  const tok = await mint(owner, ['blocks:write']);
  const page = await webPage(owner, 'Versioned');
  await v1('PUT', `/v1/pages/${page.id}/content`, rest, { document: doc(para('one')) });
  const { version } = await readDoc(rest, page.id);

  ok(await call(tok, 'edit_page_section', { pageId: page.id, op: 'insert_after', text: 'two', baseVersion: version }));
  const now = await readDoc(rest, page.id);
  const stale = errOf(await call(tok, 'edit_page_section', { pageId: page.id, op: 'insert_after', text: 'stale', baseVersion: version }));
  assert.equal(stale.code, 'conflict');
  assert.equal(stale.currentVersion, now.version);
  assert.equal(typeof stale.updatedAt, 'string');
  assert.deepEqual(texts((await readDoc(rest, page.id)).doc), ['one', 'two'], 'a refused edit changes nothing');
});

test('edit_page_section: an unreadable stored document is refused and left exactly as it was', async () => {
  const owner = await registerActor('eps-bad');
  const rest = await mint(owner, ALL_REST);
  const tok = await mint(owner, ['blocks:write']);
  const page = await webPage(owner, 'Broken body');
  await v1('PUT', `/v1/pages/${page.id}/content`, rest, { document: doc(para('x')) });
  const blk = await superC.query(`SELECT id FROM blocks WHERE page_id = $1 AND type = 'doc' AND deleted_at IS NULL`, [page.id]);
  for (const bad of ['{not json', JSON.stringify({ type: 'paragraph' }), JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: 'oops' }] })]) {
    await superC.query(`UPDATE blocks SET content = $1 WHERE id = $2`, [bad, blk.rows[0].id]);
    const r = errOf(await call(tok, 'edit_page_section', { pageId: page.id, op: 'insert_after', text: 'appended' }));
    assert.equal(r.code, 'invalid_document', bad);
    const stored = await superC.query(`SELECT content FROM blocks WHERE id = $1`, [blk.rows[0].id]);
    assert.equal(stored.rows[0].content, bad, 'the stored document is untouched');
  }
});

test('edit_page_section: scopes, connection level and page scope, other workspace answers like an unknown id', async () => {
  const owner = await registerActor('eps-sec');
  const other = await registerActor('eps-sec-other');
  const member = await registerActor('eps-sec-member');
  await invite(owner, member, 'admin');
  await invite(other, member, 'admin');
  const rest = await mint(owner, ALL_REST);
  const root = await webPage(owner, 'Scoped root');
  const inside = await webPage(owner, 'Inside', root.id);
  const outside = await webPage(owner, 'Outside');
  await v1('PUT', `/v1/pages/${inside.id}/content`, rest, { document: doc(para('in')) });
  await v1('PUT', `/v1/pages/${outside.id}/content`, rest, { document: doc(para('out')) });
  const args = (pageId: string) => ({ pageId, op: 'insert_after', text: 'added' });

  // scope missing: a key without blocks:write, and a read-only key
  await assertRefusedForScopes(await mint(owner, ['pages:write']), 'edit_page_section', args(inside.id));
  await assertRefusedForScopes(await mint(owner, ['blocks:read', 'pages:read']), 'edit_page_section', args(inside.id));

  // an edit-level connection as the product mints it (read and write scopes) is refused by /mcp before any tool runs
  const minted = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/connections`,
    headers: auth(owner.jwt),
    payload: { kind: 'custom', name: 'as minted', level: 'edit', scope: 'pages', pageIds: [root.id] },
  });
  assert.equal((await call(parse(minted.body).token as string, 'edit_page_section', args(inside.id))).status, 403);

  // page-scoped connection: inside is written, outside is out_of_scope, an unknown id is not_found
  const scoped = await connection(owner, 'pages', 'edit', [root.id], ['blocks:write']);
  ok(await call(scoped, 'edit_page_section', args(inside.id)));
  const out = errOf(await call(scoped, 'edit_page_section', args(outside.id)));
  assert.equal(out.code, 'out_of_scope');
  assert.deepEqual(texts((await readDoc(rest, outside.id)).doc), ['out'], 'out-of-scope page untouched');
  assert.equal(errOf(await call(scoped, 'edit_page_section', args(crypto.randomUUID()))).code, 'not_found');

  // read-level connection: no direct writes
  const readConn = await connection(owner, 'workspace', 'read', undefined, ['blocks:write']);
  assert.equal(errOf(await call(readConn, 'edit_page_section', args(inside.id))).code, 'insufficient_level');
  // an edit-level workspace connection writes
  ok(await call(await connection(owner, 'workspace', 'edit', undefined, ['blocks:write']), 'edit_page_section', args(outside.id)));

  // another workspace's page: same answer as an unknown id, for a stranger and for a member of both workspaces
  const foreign = await webPage(other, 'Foreign');
  const otherRest = await mint(other, ALL_REST);
  await v1('PUT', `/v1/pages/${foreign.id}/content`, otherRest, { document: doc(para('theirs')) });
  const tok = await mint(owner, ['blocks:write']);
  const memberTok = await mint(member, ['blocks:write'], owner.workspaceId);
  const unknown = await call(tok, 'edit_page_section', args(crypto.randomUUID()));
  assert.deepEqual(errOf(unknown), { code: 'not_found', message: 'Page not found.' });
  assert.equal((await call(tok, 'edit_page_section', args(foreign.id))).text, unknown.text);
  assert.equal((await call(memberTok, 'edit_page_section', args(foreign.id))).text, unknown.text);
  assert.deepEqual(texts((await readDoc(otherRest, foreign.id)).doc), ['theirs'], 'the other workspace is untouched');
});

// ---------------------------------------------------------------------------------------------------------------
// create_database
// ---------------------------------------------------------------------------------------------------------------

test('create_database: creates (top level or under a page), idempotent repeat returns the same database', async () => {
  const owner = await registerActor('cdb');
  const tok = await mint(owner, ['databases:write']);
  const name = `Leads ${crypto.randomUUID().slice(0, 8)}`;
  const first = ok(await call(tok, 'create_database', { name, icon: '📄', idempotencyKey: 'cdb-1' }));
  // Identity only comes back (an MCP write key never reads the schema); the stored database has the name and its title property.
  assert.deepEqual(Object.keys(first.database).sort(), ['id', 'pageId']);
  const stored = await superC.query(`SELECT d.name, array_agg(p.type) AS types FROM databases d JOIN database_properties p ON p.database_id = d.id WHERE d.id = $1 GROUP BY d.name`, [first.database.id]);
  assert.equal(stored.rows[0].name, name);
  assert.deepEqual(stored.rows[0].types, ['title']);
  const again = ok(await call(tok, 'create_database', { name, icon: '📄', idempotencyKey: 'cdb-1' }));
  assert.equal(again.database.id, first.database.id);
  const count = await superC.query(`SELECT count(*)::int AS n FROM databases WHERE workspace_id = $1 AND name = $2`, [owner.workspaceId, name]);
  assert.equal(count.rows[0].n, 1, 'no duplicate');
  assert.equal(errOf(await call(tok, 'create_database', { name: 'Different', idempotencyKey: 'cdb-1' })).code, 'conflict');

  const parent = await webPage(owner, 'Host');
  const child = ok(await call(tok, 'create_database', { name: 'Child', parentId: parent.id }));
  const hosting = await superC.query(`SELECT parent_id FROM pages WHERE id = $1`, [child.database.pageId]);
  assert.equal(hosting.rows[0].parent_id, parent.id);
  const audit = await superC.query(`SELECT 1 FROM audit_log WHERE workspace_id = $1 AND actor_kind = 'token' AND action = 'database.create'`, [owner.workspaceId]);
  assert.ok(audit.rows.length >= 2);
});

test('create_database: scopes, connection level and page scope, a parent in another workspace answers like an unknown id', async () => {
  const owner = await registerActor('cdb-sec');
  const other = await registerActor('cdb-sec-other');
  const member = await registerActor('cdb-sec-member');
  await invite(owner, member, 'admin');
  await invite(other, member, 'admin');
  await assertRefusedForScopes(await mint(owner, ['pages:write', 'blocks:write']), 'create_database', { name: 'no' });
  await assertRefusedForScopes(await mint(owner, ['databases:read']), 'create_database', { name: 'no' });

  const root = await webPage(owner, 'Scoped root');
  const scoped = await connection(owner, 'pages', 'edit', [root.id], ['databases:write']);
  const before = await superC.query(`SELECT count(*)::int AS n FROM databases WHERE workspace_id = $1`, [owner.workspaceId]);
  assert.equal(errOf(await call(scoped, 'create_database', { name: 'no', parentId: root.id })).code, 'out_of_scope');
  assert.equal(errOf(await call(await connection(owner, 'workspace', 'read', undefined, ['databases:write']), 'create_database', { name: 'no' })).code, 'insufficient_level');
  const after = await superC.query(`SELECT count(*)::int AS n FROM databases WHERE workspace_id = $1`, [owner.workspaceId]);
  assert.equal(after.rows[0].n, before.rows[0].n, 'nothing created');
  ok(await call(await connection(owner, 'workspace', 'edit', undefined, ['databases:write']), 'create_database', { name: 'By connection' }));

  const tok = await mint(owner, ['databases:write']);
  const memberTok = await mint(member, ['databases:write'], owner.workspaceId);
  const foreign = await webPage(other, 'Foreign');
  const unknown = await call(tok, 'create_database', { name: 'x', parentId: crypto.randomUUID() });
  assert.deepEqual(errOf(unknown), { code: 'not_found', message: 'Parent page not found.' });
  assert.equal((await call(tok, 'create_database', { name: 'x', parentId: foreign.id })).text, unknown.text);
  assert.equal((await call(memberTok, 'create_database', { name: 'x', parentId: foreign.id })).text, unknown.text);
  const foreignChildren = await superC.query(`SELECT count(*)::int AS n FROM pages WHERE parent_id = $1`, [foreign.id]);
  assert.equal(foreignChildren.rows[0].n, 0);
});

// ---------------------------------------------------------------------------------------------------------------
// rename_property
// ---------------------------------------------------------------------------------------------------------------

test('rename_property: not offered to any MCP key, and a call is refused without renaming anything', async () => {
  // A rename is refused while a formula reads the property and when the name is taken, which describes the schema, so it
  // needs databases:read; an MCP key holding databases:write never holds it. REST keeps the rename for such keys.
  const owner = await registerActor('rp');
  const rest = await mint(owner, ALL_REST);
  const db = (await v1('POST', '/v1/databases', rest, { name: 'Schema' })).body.database;
  const prop = (await v1('POST', `/v1/databases/${db.id}/properties`, rest, { name: 'Contact ID', type: 'text' })).body.property;
  const args = { databaseId: db.id, propertyId: prop.id, name: 'Lead ID' };
  await assertRefusedForScopes(await mint(owner, ['databases:write']), 'rename_property', args);
  await assertRefusedForScopes(await connection(owner, 'workspace', 'edit', undefined, ['databases:write']), 'rename_property', args);
  const still = await superC.query(`SELECT name FROM database_properties WHERE id = $1`, [prop.id]);
  assert.equal(still.rows[0].name, 'Contact ID');
});

// ---------------------------------------------------------------------------------------------------------------
// create_row: document and idempotencyKey
// ---------------------------------------------------------------------------------------------------------------

test('create_row: a row with its page body in one call, idempotent, all or nothing', async () => {
  const owner = await registerActor('cr');
  const rest = await mint(owner, ALL_REST);
  const tok = await mint(owner, ['databases:write']);
  const db = (await v1('POST', '/v1/databases', rest, { name: 'Leads' })).body.database;
  const rowsIn = async () => (await superC.query(`SELECT count(*)::int AS n FROM pages WHERE database_id = $1`, [db.id])).rows[0].n as number;

  const body = doc(head('Summary'), para('one call'));
  const first = ok(await call(tok, 'create_row', { databaseId: db.id, title: 'Lead 1', document: body, idempotencyKey: 'row-1' }));
  assert.equal(typeof first.row.version, 'number');
  assert.deepEqual(texts((await readDoc(rest, first.row.id)).doc), ['Summary', 'one call']);

  const replay = ok(await call(tok, 'create_row', { databaseId: db.id, title: 'Lead 1', document: body, idempotencyKey: 'row-1' }));
  assert.equal(replay.row.id, first.row.id);
  assert.equal(await rowsIn(), 1, 'no duplicate row');
  const docBlocks = await superC.query(`SELECT count(*)::int AS n FROM blocks WHERE page_id = $1 AND type = 'doc'`, [first.row.id]);
  assert.equal(docBlocks.rows[0].n, 1, 'the body is not written twice');
  assert.equal(errOf(await call(tok, 'create_row', { databaseId: db.id, title: 'Lead 1', document: doc(para('other')), idempotencyKey: 'row-1' })).code, 'conflict');

  // a JSON string body, sanitised like PUT
  const str = ok(await call(tok, 'create_row', { databaseId: db.id, title: 'S', document: JSON.stringify(doc(para('as string'), { type: 'script' })) }));
  assert.deepEqual(((await readDoc(rest, str.row.id)).doc.content ?? []).map((n) => n.type), ['paragraph']);

  // invalid document: refused, no row left behind
  const n = await rowsIn();
  assert.equal(errOf(await call(tok, 'create_row', { databaseId: db.id, title: 'Broken', document: '{not json' })).code, 'invalid_document');
  assert.equal(await rowsIn(), n, 'no half-created row');
});

test('create_row with a document: scopes, page scope, another workspace answers like an unknown id', async () => {
  const owner = await registerActor('cr-sec');
  const other = await registerActor('cr-sec-other');
  const rest = await mint(owner, ALL_REST);
  const root = await webPage(owner, 'Scoped root');
  const inDb = (await v1('POST', '/v1/databases', rest, { name: 'In', parentId: root.id })).body.database;
  const outDb = (await v1('POST', '/v1/databases', rest, { name: 'Out' })).body.database;
  const args = (databaseId: string) => ({ databaseId, title: 'r', document: doc(para('body')) });

  await assertRefusedForScopes(await mint(owner, ['blocks:write']), 'create_row', args(inDb.id));
  await assertRefusedForScopes(await mint(owner, ['databases:read']), 'create_row', args(inDb.id));

  const scoped = await connection(owner, 'pages', 'edit', [root.id], ['databases:write']);
  const made = ok(await call(scoped, 'create_row', args(inDb.id)));
  assert.deepEqual(texts((await readDoc(rest, made.row.id)).doc), ['body']);
  const out = await call(scoped, 'create_row', args(outDb.id));
  assert.equal(out.isError, true);
  assert.equal(out.text, 'Database is outside connection scope.');
  assert.equal((await superC.query(`SELECT count(*)::int AS n FROM pages WHERE database_id = $1`, [outDb.id])).rows[0].n, 0);
  assert.equal((await call(await connection(owner, 'workspace', 'read', undefined, ['databases:write']), 'create_row', args(inDb.id))).text, 'Connection level does not allow creating rows.');

  const foreignDb = (await v1('POST', '/v1/databases', await mint(other, ALL_REST), { name: 'Foreign' })).body.database;
  const tok = await mint(owner, ['databases:write']);
  const unknown = await call(tok, 'create_row', args(crypto.randomUUID()));
  assert.equal(unknown.text, 'Database not found.');
  assert.equal((await call(tok, 'create_row', args(foreignDb.id))).text, unknown.text);
  assert.equal((await superC.query(`SELECT count(*)::int AS n FROM pages WHERE database_id = $1`, [foreignDb.id])).rows[0].n, 0);
});

// ---------------------------------------------------------------------------------------------------------------
// update_row: expectedVersion
// ---------------------------------------------------------------------------------------------------------------

test('update_row: expectedVersion chains writes; a stale version is refused with currentVersion and nothing changes', async () => {
  const owner = await registerActor('ur');
  const rest = await mint(owner, ALL_REST);
  const tok = await mint(owner, ['databases:write']);
  const db = (await v1('POST', '/v1/databases', rest, { name: 'Rows' })).body.database;
  const row = ok(await call(tok, 'create_row', { databaseId: db.id, title: 'v0' })).row;

  const first = ok(await call(tok, 'update_row', { rowId: row.id, title: 'v1', expectedVersion: row.version }));
  assert.ok(first.row.version > row.version);
  const read = (await v1('GET', `/v1/rows/${row.id}`, rest)).body.row;
  assert.equal(first.row.version, read.version, 'the returned version is the one a read shows');
  ok(await call(tok, 'update_row', { rowId: row.id, title: 'v2', expectedVersion: first.row.version }));

  const now = (await v1('GET', `/v1/rows/${row.id}`, rest)).body.row;
  const stale = errOf(await call(tok, 'update_row', { rowId: row.id, title: 'stale', expectedVersion: row.version }));
  assert.equal(stale.code, 'conflict');
  assert.equal(stale.currentVersion, now.version);
  assert.equal(typeof stale.currentUpdatedAt, 'string');
  const after = (await v1('GET', `/v1/rows/${row.id}`, rest)).body.row;
  assert.equal(after.title, 'v2');
  assert.equal(after.version, now.version, 'a refused write changes nothing');
});

test('update_row with expectedVersion: scopes, page scope, another workspace answers like an unknown id', async () => {
  const owner = await registerActor('ur-sec');
  const other = await registerActor('ur-sec-other');
  const rest = await mint(owner, ALL_REST);
  const root = await webPage(owner, 'Scoped root');
  const outDb = (await v1('POST', '/v1/databases', rest, { name: 'Out' })).body.database;
  const outRow = (await v1('POST', `/v1/databases/${outDb.id}/rows`, rest, { title: 'out' })).body.row;
  const args = (rowId: string, version = 0) => ({ rowId, title: 'changed', expectedVersion: version });

  await assertRefusedForScopes(await mint(owner, ['databases:read']), 'update_row', args(outRow.id, outRow.version));
  await assertRefusedForScopes(await mint(owner, ['blocks:write']), 'update_row', args(outRow.id, outRow.version));
  const scoped = await connection(owner, 'pages', 'edit', [root.id], ['databases:write']);
  assert.equal((await call(scoped, 'update_row', args(outRow.id, outRow.version))).text, 'Row is outside connection scope.');
  assert.equal((await v1('GET', `/v1/rows/${outRow.id}`, rest)).body.row.title, 'out');

  const otherRest = await mint(other, ALL_REST);
  const foreignDb = (await v1('POST', '/v1/databases', otherRest, { name: 'Foreign' })).body.database;
  const foreignRow = (await v1('POST', `/v1/databases/${foreignDb.id}/rows`, otherRest, { title: 'theirs' })).body.row;
  const tok = await mint(owner, ['databases:write']);
  const unknown = await call(tok, 'update_row', args(crypto.randomUUID()));
  assert.equal(unknown.text, 'Row not found.');
  assert.equal((await call(tok, 'update_row', args(foreignRow.id, foreignRow.version))).text, unknown.text);
  assert.equal((await v1('GET', `/v1/rows/${foreignRow.id}`, otherRest)).body.row.title, 'theirs');
});

// ---------------------------------------------------------------------------------------------------------------
// error mapping
// ---------------------------------------------------------------------------------------------------------------

test('jobToolError maps every service error like the /v1 routes, and never leaks an unexpected error', () => {
  const at = new Date('2026-12-17T00:00:00.000Z');
  const body = (r: ReturnType<typeof jobToolError>) => {
    assert.equal(r.isError, true);
    return parse(r.content[0].text).error as Json;
  };
  assert.deepEqual(body(jobToolError(new RowConflictError(at, 7, 'expectedVersion'), 'nf', 'fb')), {
    code: 'conflict',
    message: 'row was changed since expectedVersion; read it again and retry',
    currentVersion: 7,
    currentUpdatedAt: at.toISOString(),
  });
  assert.deepEqual(body(jobToolError(new ConflictError({ currentVersion: 3, updatedAt: at, updatedBy: null }), 'nf', 'fb')), {
    code: 'conflict',
    message: 'Document version conflict.',
    currentVersion: 3,
    updatedAt: at.toISOString(),
  });
  assert.equal(body(jobToolError(new DatabaseLockedError(), 'nf', 'fb')).code, 'locked');
  assert.deepEqual(body(jobToolError(new NotFoundError(), 'Thing not found.', 'fb')), { code: 'not_found', message: 'Thing not found.' });
  assert.deepEqual(body(jobToolError(new ForbiddenError(), 'nf', 'fb')), { code: 'forbidden', message: 'Forbidden.' });
  assert.deepEqual(body(jobToolError(new InvalidDocumentError('bad doc'), 'nf', 'fb')), { code: 'invalid_document', message: 'bad doc' });
  // No MCP tool meets an anchor failure any more (an MCP write key may only insert at the start or the end); were one to
  // arrive, its detail (the heading count) would not reach the caller.
  assert.deepEqual(body(jobToolError(new DocEditError('ambiguous_heading', 'heading "x" appears 3 times'), 'nf', 'fb')), {
    code: 'internal',
    message: 'fb',
  });
  assert.deepEqual(body(jobToolError(new BadRequestError('bad'), 'nf', 'fb')), { code: 'invalid_input', message: 'bad' });
  assert.deepEqual(body(jobToolError(new DbConflictError('dup'), 'nf', 'fb')), { code: 'conflict', message: 'dup' });
  assert.deepEqual(body(jobToolError(new Error('secret internals'), 'nf', 'Failed.')), { code: 'internal', message: 'Failed.' });
});

// ---------------------------------------------------------------------------------------------------------------
// review: a write-only key learns nothing about content it may not read from an error message
// ---------------------------------------------------------------------------------------------------------------

test('review: a key without blocks:read gets one answer and no counts for any anchor (MCP and REST); blocks:read keeps the detail', async () => {
  const owner = await registerActor('rv-edit');
  const rest = await mint(owner, ALL_REST);
  const restWriteOnly = await mint(owner, ['blocks:write']);
  const tok = await mint(owner, ['blocks:write']);
  const page = await webPage(owner, 'Counts');
  await v1('PUT', `/v1/pages/${page.id}/content`, rest, { document: doc(head('Dup'), para('a'), head('Dup'), para('b'), para('c')) });

  const generic = { code: 'read_scope_required', message: 'This edit needs blocks:read.' };
  const cases: Array<{ body: Json; code: string; detailed: RegExp }> = [
    { body: { op: 'insert_after', afterHeading: { text: 'Dup' } }, code: 'ambiguous_heading', detailed: /appears 2 times/ },
    { body: { op: 'insert_after', afterHeading: { text: 'Dup', occurrence: 7 } }, code: 'heading_not_found', detailed: /no occurrence 7/ },
    { body: { op: 'insert_after', afterIndex: 99 }, code: 'anchor_out_of_range', detailed: /\(5 blocks\)/ },
  ];
  for (const c of cases) {
    const viaMcp = errOf(await call(tok, 'edit_page_section', { pageId: page.id, ...c.body, text: 'x' }));
    assert.deepEqual(viaMcp, generic, `MCP ${c.code}`);
    const viaRestWo = await v1('PATCH', `/v1/pages/${page.id}/content`, restWriteOnly, { ...c.body, content: [para('x')] });
    assert.equal(viaRestWo.status, 403);
    assert.deepEqual([viaRestWo.body.error.code, viaRestWo.body.error.message], [generic.code, generic.message], `REST write-only ${c.code}`);
    const viaRestRead = await v1('PATCH', `/v1/pages/${page.id}/content`, rest, { ...c.body, content: [para('x')] });
    assert.equal(viaRestRead.body.error.code, c.code);
    assert.match(viaRestRead.body.error.message, c.detailed, `REST with blocks:read keeps the detail for ${c.code}`);
  }
});

test('review: renaming a property a formula reads does not name the formula to a key without databases:read (REST)', async () => {
  const owner = await registerActor('rv-prop');
  const rest = await mint(owner, ALL_REST);
  const restWriteOnly = await mint(owner, ['databases:write']);
  const db = (await v1('POST', '/v1/databases', rest, { name: 'Schema' })).body.database;
  const prop = (await v1('POST', `/v1/databases/${db.id}/properties`, rest, { name: 'Base', type: 'text' })).body.property;
  const secretName = `Secret formula ${crypto.randomUUID().slice(0, 6)}`;
  assert.equal((await v1('POST', `/v1/databases/${db.id}/properties`, rest, { name: secretName, type: 'formula', config: { expression: 'prop("Base")' } })).status, 201);

  // Without databases:read every rename gets one answer (writeonly-oracles.test.ts), so nothing names the formula.
  const viaRestWo = await v1('PATCH', `/v1/databases/${db.id}/properties/${prop.id}`, restWriteOnly, { name: 'New' });
  assert.equal(viaRestWo.status, 403);
  assert.deepEqual([viaRestWo.body.error.code, viaRestWo.body.error.message], ['read_scope_required', 'Renaming a property needs databases:read.']);
  assert.ok(!JSON.stringify(viaRestWo.body).includes(secretName));
  const viaRestRead = await v1('PATCH', `/v1/databases/${db.id}/properties/${prop.id}`, rest, { name: 'New' });
  assert.equal(viaRestRead.status, 400);
  assert.ok(viaRestRead.body.error.message.includes(secretName), 'a key with databases:read still gets the helpful message');
});
