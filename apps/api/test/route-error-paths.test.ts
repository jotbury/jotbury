import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

// Error paths of three routes that the happy-path suites never reached (staging gate 2026-11-24):
//  - DELETE /blocks/:id        -> ForbiddenError becomes 403, any other error propagates (500)
//  - DELETE /pages/:id/share   -> ForbiddenError becomes 403, any other error propagates (500)
//  - POST /auth/login          -> a non-AuthError failure propagates (500), it is not reported as a 401
//  - DELETE /pages/:id and GET /v1/pages/:id -> an unexpected failure propagates (500), it is not reported as a 4xx

type App = ReturnType<typeof buildApp>;

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function register(app: App, label: string) {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `rep-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `Rep ${label}` },
  });
  assert.equal(reg.statusCode, 200, reg.body);
  const { accessToken } = JSON.parse(reg.body) as { accessToken: string };
  const ws = JSON.parse((await app.inject({ method: 'GET', url: '/workspaces', headers: auth(accessToken) })).body) as Array<{
    id: string;
  }>;
  return { email, token: accessToken, workspaceId: ws[0].id };
}

async function inviteViewer(app: App, owner: { token: string; workspaceId: string }) {
  const viewer = await register(app, 'viewer');
  const inv = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/invites`,
    headers: auth(owner.token),
    payload: { email: viewer.email, name: 'Viewer', role: 'viewer' },
  });
  assert.equal(inv.statusCode, 200, inv.body);
  const token = await mailedInviteToken(inv);
  const acc = await app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: auth(viewer.token),
    payload: { token },
  });
  assert.equal(acc.statusCode, 200, acc.body);
  return viewer;
}

async function pageWithBlock(app: App, owner: { token: string; workspaceId: string }) {
  const page = JSON.parse(
    (
      await app.inject({
        method: 'POST',
        url: '/pages',
        headers: auth(owner.token),
        payload: { workspaceId: owner.workspaceId, title: 'Error paths' },
      })
    ).body,
  ) as { id: string };
  const block = JSON.parse(
    (
      await app.inject({
        method: 'POST',
        url: '/blocks',
        headers: auth(owner.token),
        payload: { pageId: page.id, type: 'paragraph', content: 'keep me' },
      })
    ).body,
  ) as { id: string };
  return { pageId: page.id, blockId: block.id };
}

test('a viewer deleting a block gets 403 and the block survives; an unknown block is 404', async () => {
  const app = buildApp();
  const owner = await register(app, 'owner');
  const viewer = await inviteViewer(app, owner);
  const { pageId, blockId } = await pageWithBlock(app, owner);

  const denied = await app.inject({ method: 'DELETE', url: `/blocks/${blockId}`, headers: auth(viewer.token) });
  assert.equal(denied.statusCode, 403, denied.body);
  assert.deepEqual(JSON.parse(denied.body), { error: 'forbidden' });

  const list = await app.inject({ method: 'GET', url: `/pages/${pageId}/blocks`, headers: auth(owner.token) });
  assert.ok(list.body.includes(blockId), 'block must survive the refused delete');

  const unknown = await app.inject({
    method: 'DELETE',
    url: '/blocks/00000000-0000-4000-8000-000000000000',
    headers: auth(owner.token),
  });
  assert.equal(unknown.statusCode, 404);
  await app.close();
});

test('an unexpected failure while deleting a block is not swallowed into a 4xx', async () => {
  const app = buildApp();
  const owner = await register(app, 'owner-blk-err');
  const { blockId } = await pageWithBlock(app, owner);
  const spy = mock.method(appUserPrisma, '$transaction', async () => {
    throw new Error('database unavailable');
  });
  try {
    const res = await app.inject({ method: 'DELETE', url: `/blocks/${blockId}`, headers: auth(owner.token) });
    assert.equal(res.statusCode, 500, res.body);
  } finally {
    spy.mock.restore();
    await app.close();
  }
});

test('a viewer revoking a share link gets 403 and the link keeps working; an unknown page is 404', async () => {
  const app = buildApp();
  const owner = await register(app, 'owner-share');
  const viewer = await inviteViewer(app, owner);
  const { pageId } = await pageWithBlock(app, owner);
  const created = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/share`,
    headers: auth(owner.token),
    payload: { permission: 'view' },
  });
  assert.equal(created.statusCode, 200, created.body);
  const { token } = JSON.parse(created.body) as { token: string };

  const denied = await app.inject({ method: 'DELETE', url: `/pages/${pageId}/share`, headers: auth(viewer.token) });
  assert.equal(denied.statusCode, 403, denied.body);
  assert.deepEqual(JSON.parse(denied.body), { error: 'forbidden' });
  const stillOpen = await app.inject({ method: 'GET', url: `/share/${token}` });
  assert.equal(stillOpen.statusCode, 200, 'link must survive a refused revoke');

  const unknown = await app.inject({
    method: 'DELETE',
    url: '/pages/00000000-0000-4000-8000-000000000000/share',
    headers: auth(owner.token),
  });
  assert.equal(unknown.statusCode, 404);
  await app.close();
});

test('an unexpected failure while revoking a share link is not swallowed into a 4xx', async () => {
  const app = buildApp();
  const owner = await register(app, 'owner-share-err');
  const { pageId } = await pageWithBlock(app, owner);
  const spy = mock.method(appUserPrisma, '$transaction', async () => {
    throw new Error('database unavailable');
  });
  try {
    const res = await app.inject({ method: 'DELETE', url: `/pages/${pageId}/share`, headers: auth(owner.token) });
    assert.equal(res.statusCode, 500, res.body);
  } finally {
    spy.mock.restore();
    await app.close();
  }
});

test('an unexpected failure during login is a 500, not a 401 credentials error', async () => {
  const app = buildApp();
  // Login finds the account with a raw lower(email) query; make that query fail.
  const spy = mock.method(appAuthPrisma, '$queryRaw', async () => {
    throw new Error('database unavailable');
  });
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email: 'nobody@example.com', password: 'password123' },
    });
    assert.equal(res.statusCode, 500, res.body);
  } finally {
    spy.mock.restore();
    await app.close();
  }
});

test('an unexpected failure while deleting a page is not swallowed into a 4xx', async () => {
  const app = buildApp();
  const owner = await register(app, 'owner-page-del-err');
  const { pageId } = await pageWithBlock(app, owner);
  const spy = mock.method(appUserPrisma, '$transaction', async () => {
    throw new Error('database unavailable');
  });
  try {
    const res = await app.inject({ method: 'DELETE', url: `/pages/${pageId}`, headers: auth(owner.token) });
    assert.equal(res.statusCode, 500, res.body);
  } finally {
    spy.mock.restore();
    await app.close();
  }
});

test('an unexpected failure while reading a page through the public v1 API is not swallowed into a 404', async () => {
  const app = buildApp();
  const owner = await register(app, 'owner-v1-err');
  const { pageId } = await pageWithBlock(app, owner);
  const minted = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/tokens`,
    headers: auth(owner.token),
    payload: { name: 'v1 error path', scopes: ['pages:read'] },
  });
  assert.equal(minted.statusCode, 201, minted.body);
  const { token } = JSON.parse(minted.body) as { token: string };

  const ok = await app.inject({ method: 'GET', url: `/v1/pages/${pageId}`, headers: auth(token) });
  assert.equal(ok.statusCode, 200, ok.body);

  // Let the token check through; fail only the page read made by the route itself.
  const realTransaction = appUserPrisma.$transaction.bind(appUserPrisma) as (...args: unknown[]) => Promise<unknown>;
  const spy = mock.method(appUserPrisma, '$transaction', (async (...args: unknown[]) => {
    if (new Error().stack?.includes('/src/pages/service.ts')) throw new Error('database unavailable');
    return realTransaction(...args);
  }) as never);
  try {
    const res = await app.inject({ method: 'GET', url: `/v1/pages/${pageId}`, headers: auth(token) });
    assert.equal(res.statusCode, 500, res.body);
  } finally {
    spy.mock.restore();
    await app.close();
  }
});
