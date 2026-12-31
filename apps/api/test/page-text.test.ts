// The text of a page (`searchText`, kept for the search) is in no answer to the web app: it reads it nowhere, and the list
// of the sidebar would carry the text of the whole workspace. A /v1 key with blocks:read still gets it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Prisma } from '@prisma/client';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { listPages } from '../src/pages/service.ts';

const WORD = 'heliotrope';
type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';
type Body = Record<string, unknown>;

const app = buildApp();
let token = '';
let userId = '';
let workspaceId = '';
/** A page with the word in its text and not in its title. */
let pageId = '';

async function send(method: Method, url: string, payload?: Body, as = token): Promise<string> {
  const res = await app.inject({ method, url, headers: { authorization: `Bearer ${as}` }, payload });
  assert.ok(res.statusCode === 200 || res.statusCode === 201, `${method} ${url}: ${res.statusCode} ${res.body}`);
  return res.body;
}

async function read<T = Body>(method: Method, url: string, payload?: Body): Promise<T> {
  return JSON.parse(await send(method, url, payload)) as T;
}

/** The answer to the web app, which must be without the text. */
async function answer<T = Body>(method: Method, url: string, payload?: Body): Promise<T> {
  const body = await send(method, url, payload);
  assert.ok(!body.includes('searchText'), `${method} ${url} names searchText`);
  assert.ok(!body.includes(WORD), `${method} ${url} has the text of the page`);
  return JSON.parse(body) as T;
}

const textOfPage = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: `The ${WORD} is in the garden` }] }] };

before(async () => {
  const email = `page-text-${Date.now().toString(36)}@example.com`;
  const res = await app.inject({ method: 'POST', url: '/auth/register', payload: { email, password: 'password123', name: 'Page Text' } });
  assert.equal(res.statusCode, 200, res.body);
  const account = JSON.parse(res.body) as { accessToken: string; user: { id: string } };
  token = account.accessToken;
  userId = account.user.id;
  workspaceId = (await read<{ id: string }[]>('GET', '/workspaces'))[0].id;
  pageId = (await answer<{ id: string }>('POST', '/pages', { workspaceId, title: 'Garden' })).id;
  await send('POST', '/blocks', { pageId, type: 'doc', content: JSON.stringify(textOfPage) });
});

after(async () => {
  await app.close();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
});

test('the search still finds a page by its text', async () => {
  assert.ok((await send('GET', `/search?workspaceId=${workspaceId}&q=${WORD}`)).includes(pageId));
});

test('a page comes with everything but its text', async () => {
  const page = await answer('GET', `/pages/${pageId}`);
  const columns = Object.keys(Prisma.PageScalarFieldEnum).filter((column) => column !== 'searchText');
  assert.deepEqual(Object.keys(page).sort(), [...columns, 'canMoveSpace', 'canMoveTree'].sort());
  assert.equal(page.title, 'Garden');
  for (const query of ['', '&all=1', '&search=Garden', `&parentId=${pageId}`]) {
    const list = await answer<Body[]>('GET', `/pages?workspaceId=${workspaceId}${query}`);
    if (query.startsWith('&parentId')) assert.equal(list.length, 0);
    else assert.deepEqual(list.find((p) => p.id === pageId), page, `the list with "${query}"`);
  }
});

test('the list is read from the database without the text, not only sent without it', async () => {
  const [page] = await listPages(userId, workspaceId, null, 'Garden');
  assert.equal(page.id, pageId);
  assert.ok(!('searchText' in page));
});

test('no answer to a change of a page has its text', async () => {
  assert.equal((await answer('PATCH', `/pages/${pageId}`, { title: 'Garden two' })).title, 'Garden two');
  assert.equal((await answer('PATCH', `/pages/${pageId}`, { fullWidth: true })).fullWidth, true);
  assert.equal((await answer('POST', `/workspaces/${workspaceId}/pages`, { title: 'Shed', visibility: 'private' })).title, 'Shed');

  const copy = await answer<{ page: Body }>('POST', `/pages/${pageId}/duplicate`, {});
  assert.equal(copy.page.parentId, null);
  assert.ok((await send('GET', `/pages/${String(copy.page.id)}/blocks`)).includes(WORD), 'the copy has the text');

  const moved = await answer<{ page: Body }>('PATCH', `/pages/${pageId}/move-space`, { visibility: 'private' });
  assert.equal(moved.page.visibility, 'private');

  await answer('POST', `/pages/${pageId}/favorite`, {});
  assert.ok(JSON.stringify(await answer('GET', `/workspaces/${workspaceId}/favorites`)).includes(pageId));
  await answer('POST', `/pages/${pageId}/visit`, {});
  assert.ok(JSON.stringify(await answer('GET', `/workspaces/${workspaceId}/recent`)).includes(pageId));
  await answer('GET', `/pages/${pageId}/ancestors`);

  await answer('DELETE', `/pages/${pageId}`);
  assert.ok(JSON.stringify(await answer('GET', `/workspaces/${workspaceId}/trash`)).includes(pageId));
  assert.deepEqual((await answer('POST', `/pages/${pageId}/restore-from-trash`, {})).restoredIds, [pageId]);
});

test('no answer to a restored version has the page with its text', async () => {
  const { items } = await read<{ items: { id: string }[] }>('GET', `/pages/${pageId}/versions`);
  const version = `/pages/${pageId}/versions/${items[0].id}`;
  // The block of this answer is the document itself, which the editor needs.
  const restored = await read<{ page: Body; block: { content: string } }>('POST', `${version}/restore`, {});
  assert.equal(restored.page.id, pageId);
  assert.ok(!('searchText' in restored.page));
  assert.ok(restored.block.content.includes(WORD));
  assert.match(String((await answer('POST', `${version}/restore-as-copy`, {})).title), /restored copy/);
});

test('no answer about a row of a table has the text of its page', async () => {
  const table = await answer<{ id: string }>('POST', `/workspaces/${workspaceId}/databases`, { name: 'Plants' });
  const row = await answer<{ id: string }>('POST', `/databases/${table.id}/rows`, { title: 'Rose' });
  await send('POST', '/blocks', { pageId: row.id, type: 'doc', content: JSON.stringify(textOfPage) });
  await answer('GET', `/pages/${row.id}`);
  await answer('GET', `/rows/${row.id}`);
  await answer('PATCH', `/rows/${row.id}`, { title: 'Rose two' });
  await answer('POST', `/rows/${row.id}/duplicate`, {});
  assert.ok(JSON.stringify(await answer('GET', `/databases/${table.id}/rows`)).includes(row.id));
});

test('a /v1 key with blocks:read still gets the text: one page, the list, and a change', async () => {
  const scopes = ['pages:read', 'pages:write', 'blocks:read', 'blocks:write'];
  const key = (await read<{ token: string }>('POST', `/workspaces/${workspaceId}/tokens`, { name: 'Reader', scopes })).token;
  assert.ok((await send('GET', `/v1/pages/${pageId}`, undefined, key)).includes(WORD));
  assert.ok((await send('GET', '/v1/pages', undefined, key)).includes(WORD));
  assert.ok((await send('PATCH', `/v1/pages/${pageId}`, { title: 'Garden three' }, key)).includes(WORD));
  assert.ok((await send('POST', '/v1/pages', { title: 'New' }, key)).includes('searchText'));
});
