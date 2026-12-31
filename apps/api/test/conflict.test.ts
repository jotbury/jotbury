import test from 'node:test';
import assert from 'node:assert';
import { randomUUID } from 'node:crypto';
import { buildApp } from '../src/app.ts';

type App = ReturnType<typeof buildApp>;

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function setup(name: string): Promise<{
  app: App;
  token: string;
  email: string;
  userId: string;
  workspaceId: string;
  pageId: string;
}> {
  const app = buildApp();
  const email = `cf${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name },
  });
  assert.equal(reg.statusCode, 200, reg.body);
  const { accessToken, user } = JSON.parse(reg.body) as {
    accessToken: string;
    user: { id: string; email: string };
  };
  const ws = JSON.parse(
    (await app.inject({ method: 'GET', url: '/workspaces', headers: auth(accessToken) })).body,
  ) as Array<{ id: string }>;
  const pageRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(accessToken),
    payload: { workspaceId: ws[0].id, title: 'Conflict Test Page' },
  });
  assert.equal(pageRes.statusCode, 200, pageRes.body);
  const page = JSON.parse(pageRes.body) as { id: string };
  return { app, token: accessToken, email, userId: user.id, workspaceId: ws[0].id, pageId: page.id };
}

test('createBlock for doc block returns version 1 and listBlocks includes version', async () => {
  const { app, token, pageId } = await setup('Version Init User');
  const createdRes = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(token),
    payload: { pageId, type: 'doc', content: JSON.stringify({ type: 'doc', content: [] }) },
  });
  assert.equal(createdRes.statusCode, 200, createdRes.body);
  const created = JSON.parse(createdRes.body) as { id: string; version: number };
  assert.equal(created.version, 1, 'new doc block starts at version 1');

  const listRes = await app.inject({
    method: 'GET',
    url: `/pages/${pageId}/blocks`,
    headers: auth(token),
  });
  assert.equal(listRes.statusCode, 200, listRes.body);
  const list = JSON.parse(listRes.body) as Array<{ id: string; version: number }>;
  assert.equal(list.length, 1);
  assert.equal(list[0].id, created.id);
  assert.equal(list[0].version, 1, 'list blocks includes version');

  await app.close();
});

test('matching baseVersion succeeds and increments version by 1; stale baseVersion returns 409 without overwriting or leaking data', async () => {
  const { app, token, email, pageId } = await setup('Secret Owner Name');
  const secretText = 'CONFIDENTIAL_LATEST_CONTENT_XYZ';

  const c = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(token),
    payload: { pageId, type: 'paragraph', content: 'v1 content' },
  });
  assert.equal(c.statusCode, 200, c.body);
  const block = JSON.parse(c.body) as { id: string; version: number };
  assert.equal(block.version, 1);

  // Matching baseVersion succeeds and increments by exactly 1.
  const u1 = await app.inject({
    method: 'PATCH',
    url: `/blocks/${block.id}`,
    headers: auth(token),
    payload: { content: secretText, baseVersion: 1 },
  });
  assert.equal(u1.statusCode, 200, u1.body);
  const b2 = JSON.parse(u1.body) as { version: number; content: string };
  assert.equal(b2.version, 2, 'matching baseVersion increments version by 1');
  assert.equal(b2.content, secretText);

  // Stale baseVersion gets 409, does NOT overwrite, and leaks no content or identity.
  const stale = await app.inject({
    method: 'PATCH',
    url: `/blocks/${block.id}`,
    headers: auth(token),
    payload: { content: 'stale overwrite attempt', baseVersion: 1 },
  });
  assert.equal(stale.statusCode, 409, stale.body);
  const body = JSON.parse(stale.body) as Record<string, unknown>;
  assert.equal(body.error, 'conflict');
  assert.equal(body.currentVersion, 2);
  assert.equal(typeof body.updatedAt, 'string');
  assert.ok(!Number.isNaN(Date.parse(body.updatedAt as string)), 'updatedAt is a valid ISO timestamp');

  assert.equal(body.content, undefined, '409 must not include content');
  assert.equal(body.updatedBy, undefined, '409 must not include updatedBy');
  assert.ok(!stale.body.includes(secretText), '409 body must not contain block content');
  assert.ok(!stale.body.includes(email), '409 body must not contain user email');
  assert.ok(!stale.body.includes('Secret Owner Name'), '409 body must not contain user name');

  // Verify stored content was NOT changed by the rejected save.
  const listRes = await app.inject({ method: 'GET', url: `/pages/${pageId}/blocks`, headers: auth(token) });
  const stored = (JSON.parse(listRes.body) as Array<{ id: string; content: string; version: number }>)[0];
  assert.equal(stored.content, secretText, 'stored content unchanged after 409');
  assert.equal(stored.version, 2, 'stored version unchanged after 409');

  await app.close();
});

test('missing baseVersion stays backwards-compatible and increments; force: true overwrites even with stale baseVersion', async () => {
  const { app, token, pageId } = await setup('Compat Force User');

  const c = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(token),
    payload: { pageId, type: 'paragraph', content: 'v1' },
  });
  const block = JSON.parse(c.body) as { id: string; version: number };
  assert.equal(block.version, 1);

  // Back-compat: no baseVersion still succeeds and increments.
  const legacy = await app.inject({
    method: 'PATCH',
    url: `/blocks/${block.id}`,
    headers: auth(token),
    payload: { content: 'v2 legacy' },
  });
  assert.equal(legacy.statusCode, 200, legacy.body);
  assert.equal((JSON.parse(legacy.body) as { version: number }).version, 2);

  // force: true with stale baseVersion overwrites and increments.
  const forced = await app.inject({
    method: 'PATCH',
    url: `/blocks/${block.id}`,
    headers: auth(token),
    payload: { content: 'v3 forced', baseVersion: 1, force: true },
  });
  assert.equal(forced.statusCode, 200, forced.body);
  const b3 = JSON.parse(forced.body) as { version: number; content: string };
  assert.equal(b3.version, 3);
  assert.equal(b3.content, 'v3 forced');

  await app.close();
});

test('two concurrent PATCHes with the same baseVersion: exactly one 200 and one 409, stored content equals winner', async () => {
  const { app, token, pageId } = await setup('Race User');

  const c = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(token),
    payload: { pageId, type: 'paragraph', content: 'initial' },
  });
  assert.equal(c.statusCode, 200, c.body);
  const block = JSON.parse(c.body) as { id: string; version: number };
  assert.equal(block.version, 1);

  const [r1, r2] = await Promise.all([
    app.inject({
      method: 'PATCH',
      url: `/blocks/${block.id}`,
      headers: auth(token),
      payload: { content: 'writer-A', baseVersion: 1 },
    }),
    app.inject({
      method: 'PATCH',
      url: `/blocks/${block.id}`,
      headers: auth(token),
      payload: { content: 'writer-B', baseVersion: 1 },
    }),
  ]);

  const statuses = [r1.statusCode, r2.statusCode].sort((a, b) => a - b);
  assert.deepStrictEqual(statuses, [200, 409], `expected one 200 and one 409, got ${statuses.join(', ')}`);

  const winnerRes = r1.statusCode === 200 ? r1 : r2;
  const loserRes = r1.statusCode === 409 ? r1 : r2;
  const winner = JSON.parse(winnerRes.body) as { content: string; version: number };
  const loser = JSON.parse(loserRes.body) as { error: string; currentVersion: number };

  assert.equal(winner.version, 2, 'winner advances version to 2');
  assert.equal(loser.error, 'conflict');
  assert.equal(loser.currentVersion, 2, 'loser sees winner version');

  const listRes = await app.inject({ method: 'GET', url: `/pages/${pageId}/blocks`, headers: auth(token) });
  const stored = (JSON.parse(listRes.body) as Array<{ content: string; version: number }>)[0];
  assert.equal(stored.content, winner.content, 'stored content equals winner');
  assert.equal(stored.version, 2);

  await app.close();
});

test('invalid baseVersion is rejected with 400', async () => {
  const { app, token, pageId } = await setup('Validation User');
  const c = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(token),
    payload: { pageId, type: 'paragraph', content: 'v1' },
  });
  const block = JSON.parse(c.body) as { id: string };

  for (const bad of [0, -1, 1.5, '1']) {
    const res = await app.inject({
      method: 'PATCH',
      url: `/blocks/${block.id}`,
      headers: auth(token),
      payload: { content: 'x', baseVersion: bad },
    });
    assert.equal(res.statusCode, 400, `expected 400 for baseVersion=${String(bad)}, got ${res.statusCode}`);
  }

  await app.close();
});

test('GET /blocks/:id/version returns version metadata and is tenant-safe (other workspace gets 404)', async () => {
  const a = await setup('Tenant A');
  const b = await setup('Tenant B');

  const c = await a.app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(a.token),
    payload: { pageId: a.pageId, type: 'paragraph', content: 'private' },
  });
  const block = JSON.parse(c.body) as { id: string };

  // Owner can read version metadata.
  const v1 = await a.app.inject({
    method: 'GET',
    url: `/blocks/${block.id}/version`,
    headers: auth(a.token),
  });
  assert.equal(v1.statusCode, 200, v1.body);
  const meta1 = JSON.parse(v1.body) as { id: string; version: number; updatedAt: string; updatedBy: string | null };
  assert.equal(meta1.id, block.id);
  assert.equal(meta1.version, 1);
  assert.equal(meta1.updatedBy, a.userId);
  assert.ok(!Number.isNaN(Date.parse(meta1.updatedAt)));

  // Other workspace gets 404 on version endpoint AND on PATCH with baseVersion.
  const vOther = await b.app.inject({
    method: 'GET',
    url: `/blocks/${block.id}/version`,
    headers: auth(b.token),
  });
  assert.equal(vOther.statusCode, 404, 'cross-workspace GET /blocks/:id/version -> 404');

  const pOther = await b.app.inject({
    method: 'PATCH',
    url: `/blocks/${block.id}`,
    headers: auth(b.token),
    payload: { content: 'intrusion', baseVersion: 1 },
  });
  assert.equal(pOther.statusCode, 404, 'cross-workspace PATCH -> 404 (never 409)');

  // Unauthenticated request gets 401.
  const unauth = await a.app.inject({
    method: 'GET',
    url: `/blocks/${block.id}/version`,
  });
  assert.equal(unauth.statusCode, 401);

  // Soft-deleted block returns 404.
  await a.app.inject({ method: 'DELETE', url: `/blocks/${block.id}`, headers: auth(a.token) });
  const vDeleted = await a.app.inject({
    method: 'GET',
    url: `/blocks/${block.id}/version`,
    headers: auth(a.token),
  });
  assert.equal(vDeleted.statusCode, 404, 'soft-deleted block version -> 404');

  await a.app.close();
  await b.app.close();
});

test('anonymous share write bumps block version', async () => {
  const { app, token, pageId } = await setup('Share Version User');
  const shareRes = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/share`,
    headers: auth(token),
    payload: { permission: 'edit' },
  });
  assert.equal(shareRes.statusCode, 200, shareRes.body);
  const { token: shareToken } = JSON.parse(shareRes.body) as { token: string };

  const blockId = randomUUID();
  const w1 = await app.inject({
    method: 'POST',
    url: `/share/${shareToken}/blocks`,
    payload: { blockId, position: 'V', type: 'doc', content: '{"type":"doc","content":[]}' },
  });
  assert.equal(w1.statusCode, 200, w1.body);
  assert.equal((JSON.parse(w1.body) as { version: number }).version, 1);
  // Pen test L4: a share write that creates a block gets a server-chosen id; later writes use the returned id.
  const createdId = (JSON.parse(w1.body) as { id: string }).id;

  const w2 = await app.inject({
    method: 'POST',
    url: `/share/${shareToken}/blocks`,
    payload: { blockId: createdId, position: 'V', type: 'doc', content: '{"type":"doc","content":[{"type":"paragraph"}]}' },
  });
  assert.equal(w2.statusCode, 200, w2.body);
  assert.equal((JSON.parse(w2.body) as { version: number }).version, 2);

  await app.close();
});
