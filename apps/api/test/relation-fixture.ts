// Jotbury — shared by the relation tests (pen-test finding L-1): the app, a superuser connection, and one workspace with a
// linked row the reader cannot read. Not a test file, but `node --test` loads every file in this folder: so it opens
// nothing by itself (an open app or connection without tests never ends the run), only when a test file calls startApp().

import { after, before } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { SUPER_CFG, addMember, registerActor, type Actor, type App } from './guests-helpers.ts';

export type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

export let app: App;
export let su: pg.Client;

/** Opens the app and the superuser connection before the tests of the calling file, and closes them after. */
export function startApp() {
  before(async () => {
    app = buildApp();
    await app.ready();
    su = new pg.Client(SUPER_CFG);
    await su.connect();
  });
  after(async () => {
    await app?.close();
    await su?.end();
    await appAuthPrisma.$disconnect();
    await appUserPrisma.$disconnect();
  });
}

export async function call(token: string, method: Method, url: string, payload?: unknown) {
  const res = await app.inject({
    method,
    url,
    headers: { authorization: `Bearer ${token}` },
    ...(payload === undefined ? {} : { payload: payload as Json }),
  });
  const isJson = (res.headers['content-type'] ?? '').toString().includes('json');
  return { status: res.statusCode, headers: res.headers, text: res.body, body: (isJson ? JSON.parse(res.body) : {}) as Json };
}
export async function ok(token: string, method: Method, url: string, payload?: unknown): Promise<Json> {
  const r = await call(token, method, url, payload);
  assert.ok(r.status === 200 || r.status === 201, `${method} ${url}: ${r.status} ${r.text}`);
  return r.body;
}
export async function mcp(token: string, name: string, args: Json): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  });
  assert.equal(res.statusCode, 200, res.body);
  return res.body;
}
export async function mint(actor: Actor, ws: string, scopes: string[]): Promise<string> {
  return (await ok(actor.token, 'POST', `/workspaces/${ws}/tokens`, { name: 'rel', scopes })).token as string;
}
/** What the cell holds in the database, whoever may read it. */
export async function stored(rowId: string, propId: string): Promise<string[] | undefined> {
  const { rows } = await su.query('SELECT value FROM database_row_values WHERE page_id = $1 AND property_id = $2', [rowId, propId]);
  return rows[0]?.value;
}
/** A query-string value. */
export const q = (v: unknown) => encodeURIComponent(JSON.stringify(v));

/**
 * W owns private database B and links rows of the shared database A to it. R edits A. In B, R was granted the database
 * page (viewer: its columns and its rows are readable) and row `vis` (editor). Row `hid` stays closed to R: W has moved it
 * to a teamspace without R (`hide`), so it is not shared the way its table is.
 */
export async function fixture(opts: { aLimit?: 'one' | 'many'; backLimit?: 'one' | 'many' } = {}) {
  const owner = await registerActor(app, 'owner');
  const w = await registerActor(app, 'writer');
  const r = await registerActor(app, 'reader');
  await addMember(app, owner, w, 'editor');
  await addMember(app, owner, r, 'editor');
  const ws = owner.workspaceId!;
  const add = (db: string, payload: Json) => ok(w.token, 'POST', `/databases/${db}/properties`, payload);
  const row = (db: string, title: string, values?: Json) =>
    ok(w.token, 'POST', `/databases/${db}/rows`, { title, ...(values ? { values } : {}) });
  const priv = await ok(w.token, 'POST', `/workspaces/${ws}/pages`, { title: 'W private', visibility: 'private' });
  const dbB = await ok(w.token, 'POST', `/workspaces/${ws}/databases`, { name: 'B private', parentId: priv.id });
  const dbA = await ok(w.token, 'POST', `/workspaces/${ws}/databases`, { name: 'A shared' });
  const hid = await row(dbB.id, 'Hidden title');
  const vis = await row(dbB.id, 'Visible title');
  const vis2 = await row(dbB.id, 'Second visible');
  const rel = await add(dbA.id, { name: 'Rel', type: 'relation', config: { targetDatabaseId: dbB.id, limit: 'many' } });
  const two = await add(dbA.id, {
    name: 'Two',
    type: 'relation',
    config: { targetDatabaseId: dbB.id, limit: opts.aLimit ?? 'many' },
    createBack: true,
  });
  const back = two.backProperty as Json;
  if (opts.backLimit) {
    await su.query(`UPDATE database_properties SET config = jsonb_set(config, '{limit}', to_jsonb($2::text)) WHERE id = $1`, [back.id, opts.backLimit]);
  }
  const grant = (pageId: string, role: string) => ok(w.token, 'PUT', `/pages/${pageId}/access/grants`, { userId: r.userId, role });
  const closed = await ok(owner.token, 'POST', `/workspaces/${ws}/teamspaces`, { name: 'Without R' });
  await ok(owner.token, 'POST', `/teamspaces/${closed.id}/members`, { userId: w.userId, role: 'editor' });
  const hide = (rowId: string) =>
    ok(w.token, 'PATCH', `/pages/${rowId}/move-space`, { visibility: 'teamspace', teamspaceId: closed.id });
  await hide(hid.id);
  await grant(dbB.pageId, 'viewer');
  await grant(vis.id, 'editor');
  await grant(vis2.id, 'editor');
  assert.equal((await call(r.token, 'GET', `/rows/${hid.id}`)).status, 404, 'precondition: R cannot read the hidden row');
  assert.equal((await call(r.token, 'GET', `/rows/${vis.id}`)).status, 200, 'precondition: R can read the visible row');
  return { owner, w, r, ws, dbA, dbB, hid, vis, vis2, rel, two, back, add, row, grant, hide };
}
