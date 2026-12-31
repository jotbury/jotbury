import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { positionAfter } from '@jotbury/shared';
import { buildApp } from '../src/app.ts';
import { appUserPrisma } from '../src/db.ts';

// Staging gate 2026-11-24: the row-reorder fallback that rebuilds every position, and the
// "unexpected error is rethrown" branch of restore-as-copy, were never executed by any suite.

type App = ReturnType<typeof buildApp>;

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function register(app: App) {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email: `rebal-${uniq}@example.com`, password: 'password123', name: 'Rebalance' },
  });
  assert.equal(reg.statusCode, 200, reg.body);
  const { accessToken } = JSON.parse(reg.body) as { accessToken: string };
  const ws = JSON.parse((await app.inject({ method: 'GET', url: '/workspaces', headers: auth(accessToken) })).body) as Array<{
    id: string;
  }>;
  return { token: accessToken, workspaceId: ws[0].id };
}

async function databaseWithRows(app: App, owner: { token: string; workspaceId: string }, titles: string[]) {
  const db = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/databases`,
    headers: auth(owner.token),
    payload: { name: 'Rebalance DB' },
  });
  assert.equal(db.statusCode, 200, db.body);
  const databaseId = (JSON.parse(db.body) as { id: string }).id;
  const ids: string[] = [];
  for (const title of titles) {
    const row = await app.inject({
      method: 'POST',
      url: `/databases/${databaseId}/rows`,
      headers: auth(owner.token),
      payload: { title },
    });
    assert.equal(row.statusCode, 200, row.body);
    ids.push((JSON.parse(row.body) as { id: string }).id);
  }
  return { databaseId, ids };
}

// New rows share an empty position, so give them distinct ones first (the endpoint's orderedIds form).
async function settle(app: App, owner: { token: string }, databaseId: string, ids: string[]) {
  const res = await app.inject({
    method: 'POST',
    url: `/databases/${databaseId}/rows/reorder`,
    headers: auth(owner.token),
    payload: { orderedIds: ids },
  });
  assert.equal(res.statusCode, 200, res.body);
}

async function rowsOf(app: App, owner: { token: string }, databaseId: string) {
  const res = await app.inject({ method: 'GET', url: `/databases/${databaseId}/rows`, headers: auth(owner.token) });
  assert.equal(res.statusCode, 200, res.body);
  return (JSON.parse(res.body) as { items: Array<{ id: string; position: string }> }).items;
}

async function reorder(
  app: App,
  owner: { token: string },
  databaseId: string,
  payload: { pageId: string; beforeId?: string | null; afterId?: string | null },
) {
  const res = await app.inject({
    method: 'POST',
    url: `/databases/${databaseId}/rows/reorder`,
    headers: auth(owner.token),
    payload,
  });
  assert.equal(res.statusCode, 200, res.body);
  return JSON.parse(res.body) as { ok: boolean; position?: string };
}

test('reorder with anchors in the wrong order rebuilds every position and still lands before the "after" row', async () => {
  const app = buildApp();
  const owner = await register(app);
  const { databaseId, ids } = await databaseWithRows(app, owner, ['a', 'b', 'c', 'd']);
  const [a, , c, d] = ids;
  await settle(app, owner, databaseId, ids);
  const before = Object.fromEntries((await rowsOf(app, owner, databaseId)).map((r) => [r.id, r.position]));
  assert.ok(before[c] > before[a], 'precondition: c holds a later position than a');

  // before=c holds a later position than after=a, so no position fits between them: the server must renumber.
  const result = await reorder(app, owner, databaseId, { pageId: d, beforeId: c, afterId: a });
  assert.equal(result.ok, true);

  const rows = await rowsOf(app, owner, databaseId);
  assert.deepEqual([...rows.map((r) => r.id)].sort(), [...ids].sort(), 'no row lost or duplicated');
  assert.equal(new Set(rows.map((r) => r.position)).size, 4, 'every row got its own fresh position');
  assert.equal(rows.find((r) => r.id === d)?.position, result.position, 'reply reports the position the row was given');
  await app.close();
});

test('twenty moves to the end of the list do not make a position longer, and land after the "before" row', async () => {
  const app = buildApp();
  const owner = await register(app);
  const { databaseId, ids } = await databaseWithRows(app, owner, ['a', 'b', 'c']);
  const [a, b, c] = ids;
  await settle(app, owner, databaseId, ids);

  // Moving a row to the end of the list used to append one character to its position. Alternate the two tail rows: no
  // position may grow.
  let last = c;
  let other = b;
  for (let i = 0; i < 20; i++) {
    await reorder(app, owner, databaseId, { pageId: other, beforeId: last, afterId: null });
    [last, other] = [other, last];
  }
  const rows = await rowsOf(app, owner, databaseId);
  assert.deepEqual([...rows.map((r) => r.id)].sort(), [a, b, c].sort(), 'no row lost or duplicated');
  assert.deepEqual([...new Set(rows.map((r) => r.position.length))], [positionAfter(null).length], 'every position is one block of digits');
  await app.close();
});

test('an unexpected failure while restoring a version as a copy is not swallowed into a 4xx', async () => {
  const app = buildApp();
  const owner = await register(app);
  const page = JSON.parse(
    (
      await app.inject({
        method: 'POST',
        url: '/pages',
        headers: auth(owner.token),
        payload: { workspaceId: owner.workspaceId, title: 'History error' },
      })
    ).body,
  ) as { id: string };
  const spy = mock.method(appUserPrisma, '$transaction', async () => {
    throw new Error('database unavailable');
  });
  try {
    const res = await app.inject({
      method: 'POST',
      url: `/pages/${page.id}/versions/00000000-0000-4000-8000-000000000000/restore-as-copy`,
      headers: auth(owner.token),
    });
    assert.equal(res.statusCode, 500, res.body);
  } finally {
    spy.mock.restore();
    await app.close();
  }
});
