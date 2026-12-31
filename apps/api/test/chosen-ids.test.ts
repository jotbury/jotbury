// The Notion import gives pages, rows and databases ids of its own choice (migrate/jotbury-doc.ts). Nobody else can: an id
// that a caller sends along is refused or ignored by every way in.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { closeDatabasePools } from '../src/db.ts';
import { type Actor, auth, registerActor, SUPER_CFG } from './guests-helpers.ts';

let app: ReturnType<typeof buildApp>;
let superC: pg.Client;
let ann: Actor;
let key: string;

before(async () => {
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
  ann = await registerActor(app, 'chosen-id');
  const scopes = ['pages:write', 'blocks:write', 'databases:write'];
  key = (await post(`/workspaces/${ann.workspaceId}/tokens`, ann.token, { name: 'job', scopes })).json().token;
});

after(async () => {
  await app.close();
  await superC.end();
  await closeDatabasePools();
});

const post = (url: string, token: string, payload: object) =>
  app.inject({ method: 'POST', url, headers: { ...auth(token), accept: 'application/json, text/event-stream' }, payload });

test('no route, key or MCP tool lets a caller choose the id of a page, row or database', async () => {
  const databaseId: string = (await post(`/workspaces/${ann.workspaceId}/databases`, ann.token, { name: 'Tasks' })).json().id;
  const ways: Array<[name: string, token: string, url: string, body: object]> = [
    ['page', ann.token, '/pages', { workspaceId: ann.workspaceId, title: 'x' }],
    ['page of a workspace', ann.token, `/workspaces/${ann.workspaceId}/pages`, { title: 'x' }],
    ['database', ann.token, `/workspaces/${ann.workspaceId}/databases`, { name: 'x' }],
    ['row', ann.token, `/databases/${databaseId}/rows`, { title: 'x' }],
    ['v1 page', key, '/v1/pages', { title: 'x' }],
    ['v1 database', key, '/v1/databases', { name: 'x' }],
    ['v1 row', key, `/v1/databases/${databaseId}/rows`, { title: 'x' }],
    ...(
      [
        ['create_page', { title: 'x' }],
        ['create_database', { name: 'x' }],
        ['create_row', { databaseId, title: 'x' }],
      ] as const
    ).map(([tool, args]): [string, string, string, object] => [tool, key, '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } }]),
  ];
  const made = async () =>
    (await superC.query('SELECT (SELECT count(*) FROM pages WHERE workspace_id = $1)::int + (SELECT count(*) FROM databases WHERE workspace_id = $1)::int AS n', [ann.workspaceId])).rows[0].n as number;
  const chosen: string[] = [];
  for (const [name, token, url, body] of ways) {
    const id = randomUUID();
    chosen.push(id);
    const names = { id, pageId: id, rowId: id, databasePageId: id };
    const params = (body as { params?: { arguments: object } }).params;
    const withIds = params ? { ...body, params: { ...params, arguments: { ...names, ...params.arguments } } } : { ...names, ...body };
    const before = await made();
    await post(url, token, withIds);
    // Without the ids the same call works, so it was not refused for another reason.
    const answer = await post(url, token, body);
    assert.ok(answer.statusCode < 300 && !answer.body.includes('"isError":true'), `${name}: ${answer.statusCode} ${answer.body}`);
    assert.ok((await made()) > before, name);
  }
  const { rows } = await superC.query('SELECT id FROM pages WHERE id = ANY($1) UNION ALL SELECT id FROM databases WHERE id = ANY($1)', [chosen]);
  assert.deepEqual(rows, []);
});
