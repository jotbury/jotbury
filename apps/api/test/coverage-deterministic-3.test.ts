import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.ts';
import { appUserPrisma } from '../src/db.ts';
import { ForbiddenError, NotFoundError } from '../src/permissions.ts';
import { ConflictError, InvalidDocumentError } from '../src/blocks/service.ts';
import { DocEditError } from '../src/blocks/doc-edit.ts';
import {
  BadRequestError,
  CellValueError,
  ConflictError as DbConflictError,
  PropertyReferencedError,
  RowConflictError,
} from '../src/databases/service.ts';
import { DatabaseLockedError } from '../src/databases/page-access.ts';
import { ConnectionScopeError } from '../src/connections/service.ts';

// Deterministic closers, part 3 (2026-12-18). The staging gate measures branch coverage on every line changed
// since production, and the catch arms of the job-API routes (/v1 and the MCP job tools) were reached only by tests whose
// path depends on timing or environment, so the same sha passed coverage on one gate run and failed on the next. Here every
// arm of every changed catch is driven on every run: the first database transaction a route's own service call opens fails
// with the error under test, and the response is checked against the arm that must handle it.

type App = ReturnType<typeof buildApp>;
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const auth = (token: string) => ({ authorization: `Bearer ${token}` });
const parse = (body: string): Json => JSON.parse(body) as Json;
const uniq = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

const original = appUserPrisma.$transaction.bind(appUserPrisma);
const holder = appUserPrisma as unknown as Record<string, unknown>;
// A transaction opened by a service module (pages, blocks, databases) on behalf of the route under test. Token
// authentication, the connection guard and background workers never match both frames, so they are never failed.
const SERVICE_FRAME = /\/src\/(?:pages|blocks|databases)\//;
const ROUTE_FRAME = /\/src\/routes\/(?:v1|mcp)\.ts/;

/** Run `fn` with the first matching service transaction failing with `err`; returns fn's result and how often it fired. */
async function withServiceFailure<T>(err: Error, fn: () => Promise<T>): Promise<{ result: T; fired: number }> {
  let fired = 0;
  const savedLimit = Error.stackTraceLimit;
  Error.stackTraceLimit = 100;
  holder.$transaction = async (...args: unknown[]) => {
    if (fired === 0) {
      const stack = new Error().stack ?? '';
      if (SERVICE_FRAME.test(stack) && ROUTE_FRAME.test(stack)) {
        fired += 1;
        throw err;
      }
    }
    return (original as (...a: unknown[]) => Promise<unknown>)(...args);
  };
  const log = mock.method(console, 'error', () => {});
  try {
    return { result: await fn(), fired };
  } finally {
    holder.$transaction = original;
    Error.stackTraceLimit = savedLimit;
    log.mock.restore();
  }
}

async function register(app: App, label: string) {
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email: `det3-${label}-${uniq()}@example.com`, password: 'password123', name: `Det3 ${label}` },
  });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = parse(reg.body);
  const ws = parse((await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) })).body);
  return { jwt: body.accessToken as string, userId: body.user.id as string, workspaceId: ws[0].id as string };
}

async function mint(app: App, u: { jwt: string; workspaceId: string }, scopes: string[]): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${u.workspaceId}/tokens`,
    headers: auth(u.jwt),
    payload: { name: `det3 ${scopes.join(' ')}`, scopes },
  });
  assert.equal(res.statusCode, 201, res.body);
  return parse(res.body).token as string;
}

const AT = new Date('2026-12-18T00:00:00.000Z');
const para = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });

interface V1Case {
  err: Error;
  token: 'read' | 'write';
  status: number;
  code?: string;
  message?: string;
}

/** The /v1 arms. `token` picks a key with or without the read scope; a 500 is the final `throw e`. */
function v1Cases(extra: V1Case[], token: V1Case['token'] = 'write'): V1Case[] {
  return [
    ...extra,
    { err: new NotFoundError(), token, status: 404, code: 'not_found' },
    { err: new ForbiddenError(), token, status: 403, code: 'forbidden', message: 'Forbidden.' },
    { err: new Error('database unavailable'), token, status: 500 },
  ];
}

test('job API /v1 routes: every arm of every changed catch answers its own status, on every run', async () => {
  const app = buildApp();
  try {
    const owner = await register(app, 'v1');
    const tokens = {
      pages: { write: await mint(app, owner, ['pages:write']), read: await mint(app, owner, ['pages:write', 'pages:read']) },
      blocks: { write: await mint(app, owner, ['blocks:write']), read: await mint(app, owner, ['blocks:write', 'blocks:read']) },
      dbs: { write: await mint(app, owner, ['databases:write']), read: await mint(app, owner, ['databases:write', 'databases:read']) },
    };
    const page = parse(
      (await app.inject({ method: 'POST', url: '/pages', headers: auth(owner.jwt), payload: { workspaceId: owner.workspaceId, title: 'Det3' } }))
        .body,
    );
    const db = parse(
      (await app.inject({ method: 'POST', url: '/v1/databases', headers: auth(tokens.dbs.read), payload: { name: 'Det3 DB' } })).body,
    ).database;
    const prop = parse(
      (
        await app.inject({
          method: 'POST',
          url: `/v1/databases/${db.id}/properties`,
          headers: auth(tokens.dbs.read),
          payload: { name: 'P', type: 'text' },
        })
      ).body,
    ).property;
    const row = parse(
      (await app.inject({ method: 'POST', url: `/v1/databases/${db.id}/rows`, headers: auth(tokens.dbs.read), payload: { title: 'r' } })).body,
    ).row;
    assert.ok(page.id && db.id && prop.id && row.id, 'fixtures created');

    const cellErr = () => new CellValueError('"P" expects text');
    const routes: Array<{ name: string; method: 'POST' | 'PATCH'; url: string; payload: Json; tokens: { write: string; read: string }; cases: V1Case[] }> = [
      {
        name: 'POST /v1/pages',
        method: 'POST',
        url: '/v1/pages',
        payload: { title: 'det3' },
        tokens: tokens.pages,
        cases: v1Cases([{ err: new DbConflictError('idempotency key reused'), token: 'write', status: 409, code: 'conflict' }]),
      },
      {
        name: 'PATCH /v1/pages/:id/content',
        method: 'PATCH',
        url: `/v1/pages/${page.id}/content`,
        payload: { op: 'insert_after', content: [para('det3')] },
        tokens: tokens.blocks,
        cases: v1Cases([
          { err: new ConflictError({ currentVersion: 4, updatedAt: AT, updatedBy: null }), token: 'write', status: 409, code: 'conflict' },
          { err: new InvalidDocumentError('too deep'), token: 'write', status: 400, code: 'invalid_document', message: 'too deep' },
          // Only a key holding blocks:read can meet an anchor failure: a write-only key may only insert at the start or end.
          { err: new DocEditError('heading_not_found', 'no heading "x"'), token: 'read', status: 404, code: 'heading_not_found' },
        ]),
      },
      {
        name: 'POST /v1/databases',
        method: 'POST',
        url: '/v1/databases',
        payload: { name: 'det3' },
        tokens: tokens.dbs,
        cases: v1Cases([
          { err: new BadRequestError('bad name'), token: 'write', status: 400, code: 'invalid_input', message: 'bad name' },
          { err: new DbConflictError('idempotency key reused'), token: 'write', status: 409, code: 'conflict' },
        ]),
      },
      {
        name: 'POST /v1/databases/:id/rows',
        method: 'POST',
        url: `/v1/databases/${db.id}/rows`,
        payload: { title: 'det3' },
        tokens: tokens.dbs,
        cases: v1Cases([
          { err: new ConnectionScopeError(), token: 'write', status: 403, code: 'out_of_scope' },
          { err: cellErr(), token: 'write', status: 400, code: 'invalid_input', message: CellValueError.CONTENT_FREE_MESSAGE },
          { err: cellErr(), token: 'read', status: 400, code: 'invalid_input', message: '"P" expects text' },
          { err: new BadRequestError('bad row'), token: 'write', status: 400, code: 'invalid_input', message: 'bad row' },
          { err: new DbConflictError('autonumber exhausted'), token: 'write', status: 409, code: 'conflict' },
          { err: new InvalidDocumentError('too deep'), token: 'write', status: 400, code: 'invalid_document' },
        ]),
      },
      {
        name: 'PATCH /v1/databases/:id/properties/:propId',
        method: 'PATCH',
        url: `/v1/databases/${db.id}/properties/${prop.id}`,
        payload: { name: 'det3' },
        tokens: tokens.dbs,
        // A key without databases:read is refused before the service is called (writeonly-oracles.test.ts).
        cases: v1Cases(
          [
            { err: new DatabaseLockedError(), token: 'read', status: 423, code: 'locked' },
            { err: new PropertyReferencedError('Total'), token: 'read', status: 400, code: 'invalid_input' },
            { err: new BadRequestError('bad'), token: 'read', status: 400, code: 'invalid_input', message: 'bad' },
            { err: new DbConflictError('property name already exists'), token: 'read', status: 409, code: 'conflict' },
          ],
          'read',
        ),
      },
      {
        name: 'PATCH /v1/rows/:id',
        method: 'PATCH',
        url: `/v1/rows/${row.id}`,
        payload: { title: 'det3' },
        tokens: tokens.dbs,
        cases: v1Cases([
          { err: new RowConflictError(AT, 3, 'expectedVersion'), token: 'write', status: 409, code: 'conflict' },
          { err: new ConnectionScopeError(), token: 'write', status: 403, code: 'out_of_scope' },
          { err: cellErr(), token: 'write', status: 400, code: 'invalid_input', message: CellValueError.CONTENT_FREE_MESSAGE },
          { err: cellErr(), token: 'read', status: 400, code: 'invalid_input', message: '"P" expects text' },
          { err: new BadRequestError('bad'), token: 'write', status: 400, code: 'invalid_input', message: 'bad' },
        ]),
      },
    ];

    for (const r of routes) {
      for (const c of r.cases) {
        const label = `${r.name} <- ${c.err.constructor.name} (${c.token} key)`;
        const { result: res, fired } = await withServiceFailure(c.err, () =>
          app.inject({ method: r.method, url: r.url, headers: auth(r.tokens[c.token]), payload: r.payload }),
        );
        assert.equal(fired, 1, `${label}: the route's own service call failed`);
        assert.equal(res.statusCode, c.status, `${label}: ${res.body}`);
        if (c.status !== 500) {
          const e = parse(res.body).error;
          if (c.code) assert.equal(e.code, c.code, label);
          if (c.message) assert.equal(e.message, c.message, label);
        }
      }
    }
  } finally {
    await app.close();
  }
});

async function callTool(app: App, token: string, name: string, args: Json): Promise<{ isError: boolean; text: string }> {
  const res = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: { ...auth(token), accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  });
  assert.equal(res.statusCode, 200, res.body);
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
  assert.equal(rpc.error, undefined, raw);
  return { isError: rpc.result?.isError === true, text: String(rpc.result?.content?.[0]?.text ?? '') };
}

test('MCP job tools: every arm of every changed catch answers its own error, on every run', async () => {
  const app = buildApp();
  try {
    const owner = await register(app, 'mcp');
    const rest = await mint(app, owner, ['databases:write', 'databases:read']);
    const dbsKey = await mint(app, owner, ['databases:write']);
    const blocksKey = await mint(app, owner, ['blocks:write']);
    const page = parse(
      (await app.inject({ method: 'POST', url: '/pages', headers: auth(owner.jwt), payload: { workspaceId: owner.workspaceId, title: 'Det3 MCP' } }))
        .body,
    );
    const db = parse((await app.inject({ method: 'POST', url: '/v1/databases', headers: auth(rest), payload: { name: 'Det3 MCP DB' } })).body).database;
    const prop = parse(
      (await app.inject({ method: 'POST', url: `/v1/databases/${db.id}/properties`, headers: auth(rest), payload: { name: 'P', type: 'text' } }))
        .body,
    ).property;
    const row = parse(
      (await app.inject({ method: 'POST', url: `/v1/databases/${db.id}/rows`, headers: auth(rest), payload: { title: 'r' } })).body,
    ).row;
    assert.ok(page.id && db.id && prop.id && row.id, 'fixtures created');

    const cell = () => new CellValueError('"P" expects text');
    const conflictJson = (msg: string) => JSON.stringify({ error: { code: 'conflict', message: msg } });
    const tools: Array<{ tool: string; key: string; args: Json; cases: Array<{ err: Error; text: string | RegExp }> }> = [
      {
        tool: 'create_row',
        key: dbsKey,
        args: { databaseId: db.id, title: 'det3' },
        cases: [
          { err: new NotFoundError(), text: 'Database not found.' },
          { err: new ConnectionScopeError('outside scope'), text: 'outside scope' },
          { err: cell(), text: CellValueError.CONTENT_FREE_MESSAGE },
          { err: new BadRequestError('bad row'), text: 'bad row' },
          { err: new DbConflictError('autonumber exhausted'), text: conflictJson('autonumber exhausted') },
          { err: new InvalidDocumentError('too deep'), text: JSON.stringify({ error: { code: 'invalid_document', message: 'too deep' } }) },
          { err: new ForbiddenError(), text: 'Forbidden.' },
          { err: new Error('database unavailable'), text: 'Failed to create row.' },
        ],
      },
      {
        tool: 'update_row',
        key: dbsKey,
        args: { rowId: row.id, title: 'det3' },
        cases: [
          { err: new RowConflictError(AT, 3, 'expectedVersion'), text: /"code":"conflict".*"currentVersion":3/ },
          { err: new NotFoundError(), text: 'Row not found.' },
          { err: new ConnectionScopeError('outside scope'), text: 'outside scope' },
          { err: cell(), text: CellValueError.CONTENT_FREE_MESSAGE },
          { err: new BadRequestError('bad'), text: 'bad' },
          { err: new ForbiddenError(), text: 'Forbidden.' },
          { err: new Error('database unavailable'), text: 'Failed to update row.' },
        ],
      },
      {
        tool: 'edit_page_section',
        key: blocksKey,
        args: { pageId: page.id, op: 'insert_after', text: 'det3' },
        cases: [{ err: new Error('database unavailable'), text: JSON.stringify({ error: { code: 'internal', message: 'Failed to edit page.' } }) }],
      },
      {
        tool: 'create_database',
        key: dbsKey,
        args: { name: 'det3' },
        cases: [{ err: new Error('database unavailable'), text: JSON.stringify({ error: { code: 'internal', message: 'Failed to create database.' } }) }],
      },
    ];

    for (const t of tools) {
      for (const c of t.cases) {
        const label = `${t.tool} <- ${c.err.constructor.name}`;
        const { result, fired } = await withServiceFailure(c.err, () => callTool(app, t.key, t.tool, t.args));
        assert.equal(fired, 1, `${label}: the tool's own service call failed`);
        assert.equal(result.isError, true, label);
        if (typeof c.text === 'string') assert.equal(result.text, c.text, label);
        else assert.match(result.text, c.text, label);
      }
    }

    // Nothing the failed calls touched was written.
    const after = parse((await app.inject({ method: 'GET', url: `/v1/rows/${row.id}`, headers: auth(rest) })).body).row;
    assert.equal(after.title, 'r');
  } finally {
    await app.close();
  }
});
