// A relation cell shows the title of every row it links to, and its picker searches the whole target database (audit
// 2026-12-22): the browser used to know only the target's first 200 rows, so a link to row 701 read "Untitled" and row 801
// could not be picked. The titles come with the rows; a link the reader cannot read stays without a trace.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { SUPER_CFG, addMember, registerActor, type App } from './guests-helpers.ts';
import { addRowsInBulk } from './helpers/big-database.ts';

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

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
  const res = await app.inject({
    method,
    url,
    headers: { authorization: `Bearer ${token}` },
    ...(payload === undefined ? {} : { payload: payload as Json }),
  });
  return { status: res.statusCode, text: res.body, body: JSON.parse(res.body) as Json };
}
async function ok(token: string, method: Method, url: string, payload?: unknown): Promise<Json> {
  const r = await call(token, method, url, payload);
  assert.ok(r.status === 200 || r.status === 201, `${method} ${url}: ${r.status} ${r.text}`);
  return r.body;
}
const titles = (body: Json) => (body.items as Json[]).map((i) => i.title);

test('the rows of a database and of a view come with the titles of the rows they link to, wherever those are', async () => {
  const me = await registerActor(app, 'titles');
  const ws = me.workspaceId!;
  const target = await ok(me.token, 'POST', `/workspaces/${ws}/databases`, { name: 'Target' });
  const ids = await addRowsInBulk(
    su,
    { id: target.id, workspaceId: ws, createdBy: me.userId },
    Array.from({ length: 900 }, (_, i) => ({ title: i === 750 ? '' : `Target ${i + 1}` })),
  );
  const db = await ok(me.token, 'POST', `/workspaces/${ws}/databases`, { name: 'Linking' });
  const rel = await ok(me.token, 'POST', `/databases/${db.id}/properties`, { name: 'Rel', type: 'relation', config: { targetDatabaseId: target.id, limit: 'many' } });
  await ok(me.token, 'POST', `/databases/${db.id}/rows`, { title: 'a', values: { [rel.id]: [ids[700], ids[0]] } });
  await ok(me.token, 'POST', `/databases/${db.id}/rows`, { title: 'b', values: { [rel.id]: [ids[750], ids[700]] } });
  await ok(me.token, 'POST', `/databases/${db.id}/rows`, { title: 'c' });
  const view = await ok(me.token, 'POST', `/databases/${db.id}/views`, { name: 'V', type: 'table', config: { v: 1 } });
  const expected = { [ids[700]]: 'Target 701', [ids[0]]: 'Target 1', [ids[750]]: '' };
  assert.deepEqual((await ok(me.token, 'GET', `/databases/${db.id}/rows`)).linkTitles, expected);
  assert.deepEqual((await ok(me.token, 'GET', `/views/${view.id}/rows`)).linkTitles, expected);
  assert.deepEqual((await ok(me.token, 'GET', `/views/${view.id}/rows?limit=1`)).linkTitles, { [ids[700]]: 'Target 701', [ids[0]]: 'Target 1' }, 'only of the rows sent');
  assert.deepEqual((await ok(me.token, 'GET', `/databases/${target.id}/rows?limit=1`)).linkTitles, {}, 'no relation, no titles');

  // The picker: a title anywhere in the target; a row without a title is called what the picker calls it.
  const pick = async (t: string) => titles(await ok(me.token, 'GET', `/databases/${target.id}/rows?limit=100&title=${encodeURIComponent(t)}`));
  assert.deepEqual(await pick('target 801'), ['Target 801']);
  assert.deepEqual(await pick('UNTIT'), ['']);
  assert.deepEqual(await pick('%'), []);
  assert.deepEqual(await pick("' OR true --"), []);
  assert.deepEqual(await pick('target 8\u000001'), ['Target 801'], 'a NUL is dropped from a title, as everywhere (request-input.ts)');
  assert.equal((await pick('')).length, 100, 'an empty box lists the first rows');
  assert.equal((await call(me.token, 'GET', `/databases/${target.id}/rows?title=${'x'.repeat(201)}`)).status, 400);
});

test('a title never tells that a hidden row exists: hidden, deleted and made-up links read the same', async () => {
  const owner = await registerActor(app, 'owner');
  const reader = await registerActor(app, 'reader');
  await addMember(app, owner, reader, 'editor');
  const ws = owner.workspaceId!;
  const priv = await ok(owner.token, 'POST', `/workspaces/${ws}/pages`, { title: 'Private', visibility: 'private' });
  const target = await ok(owner.token, 'POST', `/workspaces/${ws}/databases`, { name: 'Target', parentId: priv.id });
  const shown = await ok(owner.token, 'POST', `/databases/${target.id}/rows`, { title: 'Shown title' });
  const hidden = await ok(owner.token, 'POST', `/databases/${target.id}/rows`, { title: 'Hidden title' });
  // The table is shared with the reader and its rows with it; this one is kept out on purpose, in a teamspace without them.
  const closed = await ok(owner.token, 'POST', `/workspaces/${ws}/teamspaces`, { name: 'Without the reader' });
  await ok(owner.token, 'PATCH', `/pages/${hidden.id}/move-space`, { visibility: 'teamspace', teamspaceId: closed.id });
  await ok(owner.token, 'PUT', `/pages/${target.pageId}/access/grants`, { userId: reader.userId, role: 'viewer' });
  await ok(owner.token, 'PUT', `/pages/${shown.id}/access/grants`, { userId: reader.userId, role: 'viewer' });
  const db = await ok(owner.token, 'POST', `/workspaces/${ws}/databases`, { name: 'Shared' });
  const rel = await ok(owner.token, 'POST', `/databases/${db.id}/properties`, { name: 'Rel', type: 'relation', config: { targetDatabaseId: target.id, limit: 'many' } });
  const row = await ok(owner.token, 'POST', `/databases/${db.id}/rows`, { title: 'row', values: { [rel.id]: [hidden.id, shown.id] } });
  const view = await ok(owner.token, 'POST', `/databases/${db.id}/views`, { name: 'V', type: 'table', config: { v: 1 } });

  assert.deepEqual((await ok(owner.token, 'GET', `/databases/${db.id}/rows`)).linkTitles, { [hidden.id]: 'Hidden title', [shown.id]: 'Shown title' });
  const urls = [`/databases/${db.id}/rows`, `/views/${view.id}/rows`];
  const answers = async () => Promise.all(urls.map(async (u) => (await call(reader.token, 'GET', u)).text));
  const withHidden = await answers();
  for (const text of withHidden) {
    assert.deepEqual(JSON.parse(text).linkTitles, { [shown.id]: 'Shown title' });
    assert.ok(!text.includes(hidden.id) && !text.includes('Hidden title'), text);
  }
  // Written without triggers: nothing but the cell changes, so any other difference in the answers would be the server's.
  const put = async (cell: string[]) => {
    await su.query('BEGIN');
    await su.query('SET LOCAL session_replication_role = replica');
    await su.query('UPDATE database_row_values SET value = $1 WHERE page_id = $2 AND property_id = $3', [JSON.stringify(cell), row.id, rel.id]);
    await su.query('COMMIT');
  };
  await put([randomUUID(), shown.id]);
  assert.deepEqual(await answers(), withHidden, 'a link to nothing answers byte for byte like a link to a hidden row');
  const gone = await ok(owner.token, 'POST', `/databases/${target.id}/rows`, { title: 'Gone title' });
  await ok(owner.token, 'PUT', `/pages/${gone.id}/access/grants`, { userId: reader.userId, role: 'viewer' });
  await put([gone.id, shown.id]);
  assert.deepEqual(JSON.parse((await answers())[0]).linkTitles, { [gone.id]: 'Gone title', [shown.id]: 'Shown title' });
  await ok(owner.token, 'DELETE', `/pages/${gone.id}`);
  await ok(owner.token, 'DELETE', `/pages/${gone.id}/permanent`);
  assert.equal((await su.query('SELECT 1 FROM database_row_values WHERE page_id = $1 AND property_id = $2 AND value ? $3', [row.id, rel.id, gone.id])).rowCount, 1, 'the dead link is still stored');
  assert.deepEqual(await answers(), withHidden, 'nor does a link to a row that was deleted for good differ, whoever could read it');
  await put([shown.id]);
  assert.deepEqual(await answers(), withHidden, 'and like no link at all');

  // The picker of someone who can open the target lists and finds only the rows they can read.
  for (const t of ['', '?title=title', '?title=hidden']) {
    assert.deepEqual(titles(await ok(reader.token, 'GET', `/databases/${target.id}/rows${t}`)), t.endsWith('hidden') ? [] : ['Shown title'], t);
  }

  // Connections (v1, MCP) keep their documented answer.
  const token = (await ok(owner.token, 'POST', `/workspaces/${ws}/tokens`, { name: 't', scopes: ['databases:read'] })).token as string;
  assert.ok(!(await call(token, 'POST', `/v1/databases/${db.id}/query`, {})).text.includes('linkTitles'));
  assert.ok(!(await call(token, 'GET', `/v1/rows/${row.id}`)).text.includes('linkTitles'));
});
