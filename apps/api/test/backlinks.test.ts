import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildApp } from '../src/app.ts';
import pg from 'pg';
import { backlinksQuery } from '../src/pages/backlinks.ts';
import type { BacklinkItem } from '../src/pages/backlinks.ts';

type App = ReturnType<typeof buildApp>;

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

function pageLinkDoc(targetId: string, times = 1): string {
  const nodes = Array.from({ length: times }, () => ({
    type: 'pageLink',
    attrs: { pageId: targetId },
  }));
  return JSON.stringify({
    type: 'doc',
    content: [{ type: 'paragraph', content: nodes }],
  });
}

function pageMentionDoc(targetId: string, label = 'Target'): string {
  return JSON.stringify({
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [{ type: 'mention', attrs: { kind: 'page', id: targetId, label } }],
      },
    ],
  });
}

async function setup(name: string): Promise<{ app: App; token: string; userId: string; workspaceId: string }> {
  const app = buildApp();
  const email = `bl${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name },
  });
  assert.equal(reg.statusCode, 200);
  const { accessToken, user } = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const wsRes = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(accessToken) });
  assert.equal(wsRes.statusCode, 200);
  const workspaces = JSON.parse(wsRes.body) as Array<{ id: string }>;
  return { app, token: accessToken, userId: user.id, workspaceId: workspaces[0].id };
}

async function seedPage(
  app: App,
  token: string,
  workspaceId: string,
  title: string,
  bodyContent?: string,
  icon?: string | null,
): Promise<{ pageId: string; blockId?: string }> {
  const pRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(token),
    payload: { workspaceId, title, ...(icon !== undefined ? { icon } : {}) },
  });
  assert.equal(pRes.statusCode, 200);
  const page = JSON.parse(pRes.body) as { id: string };
  if (bodyContent === undefined) return { pageId: page.id };

  const bRes = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(token),
    payload: { pageId: page.id, type: 'doc', content: bodyContent },
  });
  assert.equal(bRes.statusCode, 200);
  const block = JSON.parse(bRes.body) as { id: string };
  return { pageId: page.id, blockId: block.id };
}

test('backlinks lists pageLink as link, page mention as mention, deduplicates, and excludes self/deleted', async () => {
  const { app, token, workspaceId } = await setup('Backlink User');

  const target = await seedPage(app, token, workspaceId, 'Target Page');
  const linkSource = await seedPage(
    app,
    token,
    workspaceId,
    'Link Source',
    pageLinkDoc(target.pageId),
    '🔗',
  );
  const mentionSource = await seedPage(
    app,
    token,
    workspaceId,
    'Mention Source',
    pageMentionDoc(target.pageId, 'Target Page'),
  );
  const twiceSource = await seedPage(
    app,
    token,
    workspaceId,
    'Twice Source',
    pageLinkDoc(target.pageId, 2),
  );
  // Self-link on target page must be excluded.
  const selfBlock = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(token),
    payload: { pageId: target.pageId, type: 'doc', content: pageLinkDoc(target.pageId) },
  });
  assert.equal(selfBlock.statusCode, 200);

  // Deleted source page must be excluded.
  const deletedPage = await seedPage(
    app,
    token,
    workspaceId,
    'Deleted Source',
    pageLinkDoc(target.pageId),
  );
  const delPageRes = await app.inject({
    method: 'DELETE',
    url: `/pages/${deletedPage.pageId}`,
    headers: auth(token),
  });
  assert.equal(delPageRes.statusCode, 200);

  // Deleted block must be excluded.
  const deletedBlockPage = await seedPage(
    app,
    token,
    workspaceId,
    'Deleted Block Source',
    pageLinkDoc(target.pageId),
  );
  const delBlockRes = await app.inject({
    method: 'DELETE',
    url: `/blocks/${deletedBlockPage.blockId}`,
    headers: auth(token),
  });
  assert.equal(delBlockRes.statusCode, 200);

  const res = await app.inject({
    method: 'GET',
    url: `/pages/${target.pageId}/backlinks`,
    headers: auth(token),
  });
  assert.equal(res.statusCode, 200);
  const { backlinks } = JSON.parse(res.body) as { backlinks: BacklinkItem[] };

  assert.equal(backlinks.length, 3);
  const byId = new Map(backlinks.map((b) => [b.id, b]));
  assert.deepEqual(byId.get(linkSource.pageId), {
    id: linkSource.pageId,
    title: 'Link Source',
    icon: '🔗',
    kind: 'link',
  });
  assert.deepEqual(byId.get(mentionSource.pageId), {
    id: mentionSource.pageId,
    title: 'Mention Source',
    icon: null,
    kind: 'mention',
  });
  assert.deepEqual(byId.get(twiceSource.pageId), {
    id: twiceSource.pageId,
    title: 'Twice Source',
    icon: null,
    kind: 'link',
  });

  await app.close();
});

test('backlinks enforces auth, UUID validation, and RLS across workspaces', async () => {
  const a = await setup('User A');
  const b = await setup('User B');

  const targetA = await seedPage(a.app, a.token, a.workspaceId, 'A Target');
  await seedPage(b.app, b.token, b.workspaceId, 'B Foreign Link', pageLinkDoc(targetA.pageId));

  // Unauthenticated -> 401
  const unauth = await a.app.inject({
    method: 'GET',
    url: `/pages/${targetA.pageId}/backlinks`,
  });
  assert.equal(unauth.statusCode, 401);

  // Non-UUID id -> 404
  const badId = await a.app.inject({
    method: 'GET',
    url: '/pages/not-a-uuid/backlinks',
    headers: auth(a.token),
  });
  assert.equal(badId.statusCode, 404);

  // Unknown UUID page id -> 404
  const unknownId = await a.app.inject({
    method: 'GET',
    url: `/pages/${crypto.randomUUID()}/backlinks`,
    headers: auth(a.token),
  });
  assert.equal(unknownId.statusCode, 404);

  // Unreadable target (belongs to A) -> 404 for B
  const foreignTarget = await b.app.inject({
    method: 'GET',
    url: `/pages/${targetA.pageId}/backlinks`,
    headers: auth(b.token),
  });
  assert.equal(foreignTarget.statusCode, 404);

  // Deleted target page -> 404 for A
  const delTarget = await seedPage(a.app, a.token, a.workspaceId, 'To Delete');
  const delRes = await a.app.inject({
    method: 'DELETE',
    url: `/pages/${delTarget.pageId}`,
    headers: auth(a.token),
  });
  assert.equal(delRes.statusCode, 200);
  const deletedTargetRes = await a.app.inject({
    method: 'GET',
    url: `/pages/${delTarget.pageId}/backlinks`,
    headers: auth(a.token),
  });
  assert.equal(deletedTargetRes.statusCode, 404);

  // A cannot see B's page in another workspace linking to A's page
  const resA = await a.app.inject({
    method: 'GET',
    url: `/pages/${targetA.pageId}/backlinks`,
    headers: auth(a.token),
  });
  assert.equal(resA.statusCode, 200);
  const bodyA = JSON.parse(resA.body) as { backlinks: BacklinkItem[] };
  assert.equal(bodyA.backlinks.length, 0);

  await a.app.close();
  await b.app.close();
});

test('backlinks caps results at 50', async () => {
  const { app, token, workspaceId } = await setup('Cap User');
  const target = await seedPage(app, token, workspaceId, 'Popular Target');

  for (let i = 0; i < 55; i++) {
    await seedPage(app, token, workspaceId, `Source ${i}`, pageLinkDoc(target.pageId));
  }

  const res = await app.inject({
    method: 'GET',
    url: `/pages/${target.pageId}/backlinks`,
    headers: auth(token),
  });
  assert.equal(res.statusCode, 200);
  const { backlinks } = JSON.parse(res.body) as { backlinks: BacklinkItem[] };
  assert.equal(backlinks.length, 50);

  await app.close();
});

function superConfig(): pg.ConnectionConfig {
  if (!process.env.DATABASE_URL) return { host: '/tmp', user: 'postgres', database: 'notion_test' };
  const u = new URL(process.env.DATABASE_URL);
  const cfg: pg.ConnectionConfig = { user: u.username, database: u.pathname.replace(/^\//, ''), host: u.hostname };
  if (u.port) cfg.port = Number(u.port);
  if (u.password) cfg.password = u.password;
  return cfg;
}

test('backlinks never return another workspace, and the query is index-backed on blocks by workspace (EXPLAIN, other-tenant rows present)', async () => {
  const a = await setup('Scope A');
  const b = await setup('Scope B');
  const target = await seedPage(a.app, a.token, a.workspaceId, 'Scoped Target');
  const own = await seedPage(a.app, a.token, a.workspaceId, 'Own Source', pageLinkDoc(target.pageId));
  // Another tenant: many pages whose bodies embed the very same target id (a crafted or copied document).
  for (let i = 0; i < 20; i++) {
    await seedPage(b.app, b.token, b.workspaceId, `Foreign ${i}`, pageLinkDoc(target.pageId));
  }

  const res = await a.app.inject({ method: 'GET', url: `/pages/${target.pageId}/backlinks`, headers: auth(a.token) });
  assert.equal(res.statusCode, 200);
  const { backlinks } = JSON.parse(res.body) as { backlinks: BacklinkItem[] };
  assert.deepEqual(
    backlinks.map((x) => x.id),
    [own.pageId],
  );

  // The plan, with the other tenant's rows in the table: blocks must be reached through the (workspace_id, page_id) index
  // and carry the workspace condition, so cost follows the workspace and not the whole table.
  const q = backlinksQuery(target.pageId, a.workspaceId, '%x%', '%y%');
  const c = new pg.Client(superConfig());
  await c.connect();
  try {
    await c.query('SET enable_seqscan = off');
    const plan = await c.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${q.text}`, q.values);
    const text = plan.rows.map((r) => r['QUERY PLAN']).join('\n');
    assert.match(text, /blocks_workspace_doc_active_idx/, text);
    assert.match(text, /on blocks b[^\n]*\n\s*Index Cond: [^\n]*workspace_id = /, text);
    assert.doesNotMatch(text, /Seq Scan on blocks/, text);
  } finally {
    await c.end();
  }

  await a.app.close();
  await b.app.close();
});
