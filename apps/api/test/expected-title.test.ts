import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { SUPER_CFG } from './guests-helpers.ts';

// A title that could not be saved is sent again by the web app, perhaps much later (apps/web/src/typed-title.ts). It says
// which titles it knows of, and is refused when somebody else has given another one meanwhile (src/expected-title.ts).

type Json = Record<string, unknown>;

const app = buildApp();
const db = new pg.Client(SUPER_CFG);
let token = '';
let workspace = '';

async function call(method: 'GET' | 'POST' | 'PATCH', url: string, payload?: Json) {
  const res = await app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, payload });
  return { status: res.statusCode, body: res.json() as Json };
}

async function create(url: string, payload: Json): Promise<string> {
  const { status, body } = await call('POST', url, payload);
  assert.ok(status < 300, `POST ${url}: ${status} ${JSON.stringify(body)}`);
  return body.id as string;
}

before(async () => {
  await app.ready();
  await db.connect();
  const payload = { email: `titles-${randomUUID()}@example.com`, password: randomUUID(), name: 'Ann' };
  token = (await app.inject({ method: 'POST', url: '/auth/register', payload })).json().accessToken;
  workspace = ((await call('GET', '/workspaces')).body as unknown as { id: string }[])[0].id;
});

after(async () => {
  await app.close();
  await db.end();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
});

const database = () => create(`/workspaces/${workspace}/databases`, { name: 'Plan' });

/** What has a title or a name that is typed in the web app: where it is changed, what the field is called, how it is read. */
const KINDS: Record<string, () => Promise<{ path: string; key: 'title' | 'name'; read: () => Promise<unknown> }>> = {
  page: async () => {
    const id = await create('/pages', { workspaceId: workspace, title: 'Plan' });
    return { path: `/pages/${id}`, key: 'title', read: async () => (await call('GET', `/pages/${id}`)).body.title };
  },
  row: async () => {
    const id = await create(`/databases/${await database()}/rows`, { title: 'Plan' });
    return { path: `/rows/${id}`, key: 'title', read: async () => (await call('GET', `/rows/${id}`)).body.title };
  },
  database: async () => {
    const id = await database();
    return { path: `/databases/${id}`, key: 'name', read: async () => (await call('GET', `/databases/${id}`)).body.name };
  },
  view: async () => {
    const id = await database();
    const view = await create(`/databases/${id}/views`, { name: 'Plan', type: 'table' });
    const read = async () => ((await call('GET', `/databases/${id}/views`)).body as unknown as { id: string; name: string }[]).find((v) => v.id === view)?.name;
    return { path: `/views/${view}`, key: 'name', read };
  },
};

for (const [kind, make] of Object.entries(KINDS)) {
  test(`${kind}: with the titles it expects, a new title does not go over any other`, async () => {
    const { path, key, read } = await make();
    const send = (title: string, expectedTitles?: string[]) => call('PATCH', path, { [key]: title, expectedTitles });
    assert.equal((await send('Plan B', ['Plan'])).status, 200, 'over the one the person started from');
    assert.equal((await send('Plan C', ['Plan', 'Plan B'])).status, 200, 'over one they sent since');
    assert.equal((await send('Plan C', ['Plan'])).status, 200, 'stored already: only the answer was lost');
    const refused = await send('Plan D', ['Plan', 'Plan B']);
    assert.deepEqual([refused.status, refused.body.error], [409, 'Could not save that change. Please try again.']);
    assert.equal(await read(), 'Plan C');
    assert.equal((await send('Plan D')).status, 200, 'without them it goes over whatever is stored');
    assert.equal(await read(), 'Plan D');
    for (const wrong of [[], Array(101).fill('Plan D'), ['x'.repeat(501)]]) assert.equal((await send('Plan E', wrong)).status, 400);
  });

  test(`${kind}: whoever renames it in the same moment is not overwritten either`, async () => {
    const { path, key, read } = await make();
    for (let i = 0; i < 12; i++) {
      await call('PATCH', path, { [key]: 'Plan' });
      const [theirs] = await Promise.all([call('PATCH', path, { [key]: 'Their title' }), call('PATCH', path, { [key]: 'Plan B', expectedTitles: ['Plan'] })]);
      assert.equal(theirs.status, 200);
      assert.equal(await read(), 'Their title', `round ${i}`);
    }
  });
}

test('spaces and line breaks make no other title', async () => {
  const id = await create('/pages', { workspaceId: workspace, title: ' Plan \n for May ' });
  assert.equal((await call('PATCH', `/pages/${id}`, { title: '', expectedTitles: ['Plan   for May'] })).status, 200);
  assert.equal((await call('PATCH', `/pages/${id}`, { title: 'Plan', expectedTitles: [''] })).status, 200);
});

/** Sends a title while somebody else holds `page`, makes `change` in their transaction once it waits, and gives the answer. */
async function whileItWaits(page: string, path: string, body: Json, change: () => Promise<unknown>) {
  await db.query('BEGIN');
  await db.query('SELECT 1 FROM pages WHERE id = $1 FOR UPDATE', [page]);
  const { pid } = (await db.query('SELECT pg_backend_pid() AS pid')).rows[0] as { pid: number };
  const answer = call('PATCH', path, body);
  const waits = () => appUserPrisma.$queryRaw<unknown[]>`SELECT 1 FROM pg_locks WHERE NOT granted AND ${pid}::int = ANY (pg_blocking_pids(pid))`;
  while ((await waits()).length === 0) await new Promise((done) => setTimeout(done, 5));
  await change();
  await db.query('COMMIT');
  return answer;
}

/** The page that a rename waits for, and what is deleted meanwhile. */
const GONE: Record<string, { page: string; remove: string }> = {
  page: { page: 'SELECT $1::text AS id', remove: 'DELETE FROM pages WHERE id = $1' },
  row: { page: 'SELECT $1::text AS id', remove: 'DELETE FROM pages WHERE id = $1' },
  database: { page: 'SELECT page_id AS id FROM databases WHERE id = $1', remove: 'DELETE FROM pages WHERE id = (SELECT page_id FROM databases WHERE id = $1)' },
  view: { page: 'SELECT page_id AS id FROM databases WHERE id = (SELECT database_id FROM database_views WHERE id = $1)', remove: 'DELETE FROM database_views WHERE id = $1' },
};

async function goneMeanwhile(kind: string, expectedTitles?: string[]): Promise<void> {
  const { path, key } = await KINDS[kind]();
  const { page, remove } = GONE[kind];
  const id = path.split('/').pop();
  const held = (await db.query(page, [id])).rows[0].id as string;
  const { status, body } = await whileItWaits(held, path, { [key]: 'Plan B', expectedTitles }, () => db.query(remove, [id]));
  assert.deepEqual([status, body], [404, { error: `${kind} not found` }]);
}

for (const kind of Object.keys(GONE)) {
  test(`${kind}: deleted while the new title waits for its turn: not found, and no unknown error`, () => goneMeanwhile(kind, ['Plan']));
}
test('database: the same for a name sent for the first time, without the titles it expects', () => goneMeanwhile('database'));

test('page: put in the trash while the new title waits for its turn: not found, and it keeps its title there', async () => {
  const { path } = await KINDS.page();
  const id = path.split('/').pop()!;
  const { status } = await whileItWaits(id, path, { title: 'Plan B', expectedTitles: ['Plan'] }, () => db.query('UPDATE pages SET deleted_at = now() WHERE id = $1', [id]));
  assert.equal(status, 404);
  assert.equal((await db.query('SELECT title FROM pages WHERE id = $1', [id])).rows[0].title, 'Plan');
});
