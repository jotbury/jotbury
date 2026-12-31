// Rows asked for by id (backlog 129). The browser goes on showing a row that somebody has just made in a filtered view: it
// asks for it by id, whether or not it meets the filter, and asks the view which of these rows it has counted. An id is
// never a way to a row that the person cannot read.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { MAX_ROWS_BY_ID } from '@jotbury/shared';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { SUPER_CFG, addMember, registerActor, type App } from './guests-helpers.ts';

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Method = 'GET' | 'POST' | 'DELETE';

let app: App;
let su: pg.Client;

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

async function call(token: string, method: Method, url: string, payload?: unknown) {
  const res = await app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload: payload as Json } : {}) });
  return { status: res.statusCode, text: res.body, body: JSON.parse(res.body) as Json };
}
async function ok(token: string, method: Method, url: string, payload?: unknown): Promise<Json> {
  const r = await call(token, method, url, payload);
  assert.equal(r.status, 200, `${method} ${url}: ${r.status} ${r.text}`);
  return r.body;
}
const titles = (body: Json) => (body.items as Json[]).map((i) => i.title);

async function desk() {
  const me = await registerActor(app, 'by-id');
  const db = await ok(me.token, 'POST', `/workspaces/${me.workspaceId}/databases`, { name: 'Tasks' });
  const prop = async (name: string, type: string) => (await ok(me.token, 'POST', `/databases/${db.id}/properties`, { name, type })).id as string;
  const [team, day] = [await prop('Team', 'text'), await prop('Day', 'date')];
  const row = async (title: string, values: Json = {}) => (await ok(me.token, 'POST', `/databases/${db.id}/rows`, { title, values })).id as string;
  const view = async (type: string, config: Json) => (await ok(me.token, 'POST', `/databases/${db.id}/views`, { name: type, type, config: { v: 1, ...config } })).id as string;
  return { me, db: db.id as string, team, day, row, view, filter: { propertyId: team, op: 'contains', value: 'Bl' } };
}

test('rows asked for by id come with or without the filter of a view, together with its search and its period', async () => {
  const { me, db, team, day, row, view, filter } = await desk();
  const march = { [day]: { start: '2026-03-05' } };
  const ids = [await row('blue one', { [team]: 'Blue', ...march }), await row('blue two', { [team]: 'Blue' }), await row('no team', march)];
  await row('not asked for', { [team]: 'Blue', ...march });
  const table = await view('table', { filter });
  const timeline = await view('timeline', { filter, timeline: { startPropertyId: day, zoom: 'month' } });
  const get = async (path: string) => titles(await ok(me.token, 'GET', `${path}ids=${ids.join(',')}`));
  assert.deepEqual(await get(`/databases/${db}/rows?`), ['blue one', 'blue two', 'no team']);
  assert.deepEqual(await get(`/databases/${db}/rows?q=blue&`), ['blue one', 'blue two']);
  assert.deepEqual(await get(`/views/${table}/rows?`), ['blue one', 'blue two']);
  assert.deepEqual(await get(`/views/${table}/rows?q=two&`), ['blue two']);
  assert.deepEqual(await get(`/views/${timeline}/rows?from=2026-03-01&to=2026-03-31&`), ['blue one']);

  // Without ids both answer as before.
  assert.equal(titles(await ok(me.token, 'GET', `/databases/${db}/rows`)).length, 4);
  assert.equal(titles(await ok(me.token, 'GET', `/views/${table}/rows`)).length, 3);
});

test('an id leads to no row that is deleted, in another database or not for this person', async () => {
  const { me, db, row, view } = await desk();
  const reader = await registerActor(app, 'reader');
  const stranger = await registerActor(app, 'stranger');
  await addMember(app, me, reader, 'editor');
  const [open, secret, deleted] = [await row('open'), await row('secret'), await row('deleted')];
  await su.query(`UPDATE pages SET visibility = 'private' WHERE id = $1`, [secret]);
  await ok(me.token, 'DELETE', `/rows/${deleted}`);
  const other = await ok(me.token, 'POST', `/workspaces/${me.workspaceId}/databases`, { name: 'Other' });
  const elsewhere = await ok(me.token, 'POST', `/databases/${other.id}/rows`, { title: 'elsewhere' });
  const query = `ids=${[open, secret, deleted, elsewhere.id, randomUUID()].join(',')}`;
  for (const url of [`/databases/${db}/rows?${query}`, `/views/${await view('table', {})}/rows?${query}`]) {
    assert.deepEqual(titles(await ok(me.token, 'GET', url)), ['open', 'secret']);
    assert.deepEqual(titles(await ok(reader.token, 'GET', url)), ['open']);
    assert.equal((await call(stranger.token, 'GET', url)).status, 404);
  }
});

test('ids that are none, or too many, are refused', async () => {
  const { me, db, view } = await desk();
  const many = (n: number) => Array.from({ length: n }, () => randomUUID()).join(',');
  for (const path of [`/databases/${db}/rows`, `/views/${await view('table', {})}/rows`]) {
    const status = async (ids: string) => (await call(me.token, 'GET', `${path}?ids=${ids}`)).status;
    assert.deepEqual([await status(''), await status('x'), await status(`${randomUUID()},`), await status(many(MAX_ROWS_BY_ID + 1))], [400, 400, 400, 400]);
    assert.equal(await status(many(MAX_ROWS_BY_ID)), 200);
  }
});
