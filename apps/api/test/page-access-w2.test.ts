// Jotbury — share-backend security fixes (wave 2 review), backend only.
//
// Each test fails if its guard were removed:
//   1. A page grant is deleted when the workspace member is removed, and does
//      NOT reactivate if the same user is later re-invited and re-joins.
//   2. pages.allow_indexing is enforced server-side: GET /share/:token and the
//      /p/:token page shell carry X-Robots-Tag: noindex, nofollow unless the
//      link allows indexing; unknown and expired tokens are always noindex.
//   3. duplicatePage runs each copied doc block's content through the allowlist
//      sanitiser (a legacy stored doc's disallowed node/key/mark is cleaned).
//   4. A member who can read a private page only through a current grant gets
//      the mention and reply notifications for that page.
//   5. A viewer grant never downgrades a member who already has editor access
//      (grants only ADD access) — documents the rule.
//
// Uses unique data (no TRUNCATE) so it coexists with the other test files.
// Mirrors the helpers in page-access.test.ts.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import type { Role } from '../src/permissions.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

type App = ReturnType<typeof buildApp>;

interface Actor {
  userId: string;
  email: string;
  name: string;
  token: string;
  workspaceId: string;
}

function pgConfig(url: string): pg.ConnectionConfig {
  const u = new URL(url);
  const cfg: pg.ConnectionConfig = {
    user: u.username,
    database: u.pathname.replace(/^\//, ''),
    host: u.hostname,
  };
  if (u.port) cfg.port = Number(u.port);
  if (u.password) cfg.password = u.password;
  return cfg;
}

// Superuser connection for ground-truth checks RLS cannot show.
const SUPER_CFG: pg.ConnectionConfig = process.env.DATABASE_URL
  ? pgConfig(process.env.DATABASE_URL)
  : { host: '/tmp', user: 'postgres', database: 'notion_test' };

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function registerActor(app: App, label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `pw2-${label}-${uniq}@example.com`;
  const name = `PW2 ${label}`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name },
  });
  assert.equal(reg.statusCode, 200, `register ${label}: ${reg.body}`);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const wsRes = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) });
  assert.equal(wsRes.statusCode, 200);
  const workspaces = JSON.parse(wsRes.body) as Array<{ id: string }>;
  return {
    userId: body.user.id,
    email,
    name,
    token: body.accessToken,
    workspaceId: workspaces[0].id,
  };
}

async function inviteAndAccept(
  app: App,
  inviter: Actor,
  workspaceId: string,
  invitee: Actor,
  role: Role,
): Promise<void> {
  const inv = await app.inject({
    method: 'POST',
    url: '/invites',
    headers: auth(inviter.token),
    payload: { workspaceId, email: invitee.email, role },
  });
  assert.equal(inv.statusCode, 200, `invite ${role}: ${inv.body}`);
  const token = await mailedInviteToken(inv);
  const acc = await app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: auth(invitee.token),
    payload: { token },
  });
  assert.equal(acc.statusCode, 200, `accept ${role}: ${acc.body}`);
}

async function createPage(app: App, actor: Actor, title: string, visibility: string): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${actor.workspaceId}/pages`,
    headers: auth(actor.token),
    payload: { title, visibility },
  });
  assert.equal(res.statusCode, 200, `createPage ${visibility}: ${res.body}`);
  return (JSON.parse(res.body) as { id: string }).id;
}

// How many copies of the page are visible to a user under RLS (0 or 1).
async function countPagesAs(actorUserId: string, pageId: string): Promise<number> {
  return withIdentity(actorUserId, async (tx) => {
    const rows = await tx.$queryRawUnsafe<{ n: number }[]>(
      `SELECT count(*)::int AS n FROM pages WHERE id = $1::text`,
      pageId,
    );
    return rows[0]?.n ?? 0;
  });
}

// Ground-truth grant-row count (RLS hides grants from non-managers).
async function countGrantsAs(pageId: string, userId: string): Promise<number> {
  const client = new pg.Client(SUPER_CFG);
  try {
    await client.connect();
    const res = await client.query(
      `SELECT count(*)::int AS n FROM page_permissions WHERE page_id = $1 AND user_id = $2`,
      [pageId, userId],
    );
    return res.rows[0]?.n ?? 0;
  } finally {
    await client.end();
  }
}

// Ground-truth doc-block content of a page.
async function readDocContent(pageId: string): Promise<string> {
  const client = new pg.Client(SUPER_CFG);
  try {
    await client.connect();
    const res = await client.query(
      `SELECT content FROM blocks WHERE page_id = $1 AND type = 'doc' AND deleted_at IS NULL`,
      [pageId],
    );
    return res.rows[0]?.content ?? '';
  } finally {
    await client.end();
  }
}

let app: App;

before(async () => {
  app = buildApp();
  await app.ready();
});

after(async () => {
  await app?.close();
});

test('1. a page grant is removed when the workspace member is removed and does not reactivate on rejoin', async () => {
  const owner = await registerActor(app, 'g1-owner');
  const member = await registerActor(app, 'g1-member');
  await inviteAndAccept(app, owner, owner.workspaceId, member, 'viewer');

  const pageId = await createPage(app, owner, `G1 ${Date.now().toString(36)}`, 'private');

  const put = await app.inject({
    method: 'PUT',
    url: `/pages/${pageId}/access/grants`,
    headers: auth(owner.token),
    payload: { userId: member.userId, role: 'viewer' },
  });
  assert.equal(put.statusCode, 200, put.body);
  assert.equal(await countGrantsAs(pageId, member.userId), 1);
  assert.equal(await countPagesAs(member.userId, pageId), 1);

  // Remove the member through the real removal route.
  const del = await app.inject({
    method: 'DELETE',
    url: `/workspaces/${owner.workspaceId}/members/${member.userId}`,
    headers: auth(owner.token),
  });
  assert.equal(del.statusCode, 200, del.body);
  assert.equal(await countGrantsAs(pageId, member.userId), 0, 'grant survived member removal');

  // Removal ended every session of the member (pen test L3, "Keep it"): sign in again before accepting the re-invite.
  const relogin = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { email: member.email, password: 'password123' },
  });
  assert.equal(relogin.statusCode, 200, relogin.body);
  member.token = (JSON.parse(relogin.body) as { accessToken: string }).accessToken;

  // Re-invite and accept: the member is a workspace member again.
  await inviteAndAccept(app, owner, owner.workspaceId, member, 'viewer');
  assert.equal(await countGrantsAs(pageId, member.userId), 0, 'grant reactivated after rejoin');
  assert.equal(
    await countPagesAs(member.userId, pageId),
    0,
    'rejoined member can read the private page without a grant',
  );
});

test('2. allow_indexing is enforced server-side on /share and /p responses', async () => {
  const owner = await registerActor(app, 'idx-owner');
  const pageId = await createPage(app, owner, `IDX ${Date.now().toString(36)}`, 'private');

  const create = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/share`,
    headers: auth(owner.token),
    payload: { permission: 'view' },
  });
  assert.equal(create.statusCode, 200, create.body);
  const token = (JSON.parse(create.body) as { token: string }).token;
  assert.ok(token.length > 20);

  const NOINDEX = 'noindex, nofollow';

  // Default: allow_indexing is false -> noindex on both endpoints.
  let r = await app.inject({ method: 'GET', url: `/share/${token}` });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.headers['x-robots-tag'], NOINDEX, 'default /share must be noindex');
  assert.equal(r.headers['cache-control'], 'no-store', '/share must never be cached');
  let p = await app.inject({ method: 'GET', url: `/p/${token}` });
  assert.equal(p.statusCode, 200, p.body);
  assert.equal(p.headers['x-robots-tag'], NOINDEX, 'default /p shell must be noindex');
  assert.equal(p.headers['cache-control'], 'no-store', '/p shell must never be cached');

  // allow_indexing true -> no header on either endpoint.
  const on = await app.inject({
    method: 'PATCH',
    url: `/pages/${pageId}/share`,
    headers: auth(owner.token),
    payload: { allowIndexing: true },
  });
  assert.equal(on.statusCode, 200, on.body);
  r = await app.inject({ method: 'GET', url: `/share/${token}` });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.headers['x-robots-tag'], undefined, 'allow_indexing=true /share must not be noindex');
  p = await app.inject({ method: 'GET', url: `/p/${token}` });
  assert.equal(p.statusCode, 200, p.body);
  assert.equal(p.headers['x-robots-tag'], undefined, 'allow_indexing=true /p shell must not be noindex');

  // Back to false -> noindex again.
  const off = await app.inject({
    method: 'PATCH',
    url: `/pages/${pageId}/share`,
    headers: auth(owner.token),
    payload: { allowIndexing: false },
  });
  assert.equal(off.statusCode, 200, off.body);
  r = await app.inject({ method: 'GET', url: `/share/${token}` });
  assert.equal(r.headers['x-robots-tag'], NOINDEX, 'allow_indexing=false /share must be noindex');
  p = await app.inject({ method: 'GET', url: `/p/${token}` });
  assert.equal(p.headers['x-robots-tag'], NOINDEX, 'allow_indexing=false /p shell must be noindex');

  // Unknown token -> 404 on /share, shell on /p, both noindex.
  const unknownShare = await app.inject({ method: 'GET', url: '/share/does-not-exist-token' });
  assert.equal(unknownShare.statusCode, 404);
  assert.equal(unknownShare.headers['x-robots-tag'], NOINDEX, 'unknown /share must be noindex');
  const unknownP = await app.inject({ method: 'GET', url: '/p/does-not-exist-token' });
  assert.equal(unknownP.statusCode, 200);
  assert.equal(unknownP.headers['x-robots-tag'], NOINDEX, 'unknown /p shell must be noindex');

  // Expired token -> 404 on /share, shell on /p, both noindex.
  const past = new Date(Date.now() - 60_000).toISOString();
  const expire = await app.inject({
    method: 'PATCH',
    url: `/pages/${pageId}/share`,
    headers: auth(owner.token),
    payload: { expiresAt: past },
  });
  assert.equal(expire.statusCode, 200, expire.body);
  const expShare = await app.inject({ method: 'GET', url: `/share/${token}` });
  assert.equal(expShare.statusCode, 404);
  assert.equal(expShare.headers['x-robots-tag'], NOINDEX, 'expired /share must be noindex');
  const expP = await app.inject({ method: 'GET', url: `/p/${token}` });
  assert.equal(expP.statusCode, 200);
  assert.equal(expP.headers['x-robots-tag'], NOINDEX, 'expired /p shell must be noindex');
});

test('3. duplicatePage runs the copied doc content through the allowlist sanitiser', async () => {
  const owner = await registerActor(app, 'dup-owner');
  const pageId = await createPage(app, owner, `DUP ${Date.now().toString(36)}`, 'private');

  // A "legacy" doc block stored with a disallowed node type, a disallowed key,
  // and a disallowed mark. Inserted directly (bypassing the API write path) to
  // simulate pre-sanitiser stored content.
  const legacyDoc = {
    type: 'doc',
    content: [
      { type: 'paragraph', 'data-evil': 'inject', content: [{ type: 'text', text: 'keep-me' }] },
      { type: 'iframe', attrs: { src: 'https://evil.example/x' } },
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'tail', marks: [{ type: 'link', href: 'https://evil.example' }] },
        ],
      },
    ],
  };
  await withIdentity(owner.userId, async (tx) => {
    await tx.block.create({
      data: {
        pageId,
        workspaceId: owner.workspaceId,
        type: 'doc',
        content: JSON.stringify(legacyDoc),
        position: 'A0',
      },
    });
  });

  const dup = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/duplicate`,
    headers: auth(owner.token),
  });
  assert.equal(dup.statusCode, 200, dup.body);
  const newRootId = (JSON.parse(dup.body) as { page: { id: string } }).page.id;
  assert.notEqual(newRootId, pageId);

  const parsed = JSON.parse(await readDocContent(newRootId)) as { type: string; content: unknown[] };
  assert.equal(parsed.type, 'doc');
  const flat = JSON.stringify(parsed);
  assert.ok(!flat.includes('iframe'), 'disallowed node type survived the copy');
  assert.ok(!flat.includes('data-evil'), 'disallowed key survived the copy');
  assert.ok(!flat.includes('evil.example'), 'disallowed attribute value survived the copy');
  assert.ok(!/"link"/.test(flat), 'disallowed mark survived the copy');
  assert.ok(flat.includes('keep-me'), 'allowed text was dropped from the copy');
  assert.ok(flat.includes('tail'), 'allowed text was dropped from the copy (2)');
});

test('4. a member who reads a private page only via a grant gets mention and reply notifications', async () => {
  const owner = await registerActor(app, 'ntf-owner');
  const grantee = await registerActor(app, 'ntf-grantee');
  // A commenter can post, but cannot read a private page without a grant.
  await inviteAndAccept(app, owner, owner.workspaceId, grantee, 'commenter');

  const pageId = await createPage(app, owner, `NTF ${Date.now().toString(36)}`, 'private');

  const put = await app.inject({
    method: 'PUT',
    url: `/pages/${pageId}/access/grants`,
    headers: auth(owner.token),
    payload: { userId: grantee.userId, role: 'commenter' },
  });
  assert.equal(put.statusCode, 200, put.body);

  // The grantee opens a thread on the private page.
  const c = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/comments`,
    headers: auth(grantee.token),
    payload: { body: 'grantee opens the thread' },
  });
  assert.equal(c.statusCode, 200, c.body);
  const commentId = (JSON.parse(c.body) as { id: string }).id;

  // Owner replies -> 'reply' notification for the grantee.
  const reply = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/comments`,
    headers: auth(owner.token),
    payload: { body: 'owner replies', parentId: commentId },
  });
  assert.equal(reply.statusCode, 200, reply.body);

  // Owner mentions the grantee -> 'mention' notification for the grantee.
  const mention = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/comments`,
    headers: auth(owner.token),
    payload: { body: 'ping @grantee', mentions: [grantee.userId] },
  });
  assert.equal(mention.statusCode, 200, mention.body);

  const notifs = JSON.parse(
    (await app.inject({ method: 'GET', url: '/notifications?unread=1', headers: auth(grantee.token) })).body,
  ) as { items: Array<{ kind: string; pageId: string }>; unreadCount: number };
  assert.equal(
    notifs.unreadCount,
    2,
    `grantee should have 2 notifications, got ${notifs.unreadCount}: ${JSON.stringify(notifs.items)}`,
  );
  const kinds = notifs.items.map((n) => n.kind).sort();
  assert.deepEqual(kinds, ['mention', 'reply']);
  assert.ok(notifs.items.every((n) => n.pageId === pageId), 'notifications must be for the granted page');
});

test('5. a viewer grant never downgrades a member who already has editor access', async () => {
  const owner = await registerActor(app, 'cap-owner');
  const editor = await registerActor(app, 'cap-editor');
  await inviteAndAccept(app, owner, owner.workspaceId, editor, 'editor');

  const pageId = await createPage(app, owner, `CAP ${Date.now().toString(36)}`, 'workspace');

  // The editor already has write access to a workspace page.
  const before = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(editor.token),
    payload: { pageId, type: 'text', content: 'editor writes' },
  });
  assert.equal(before.statusCode, 200, before.body);

  // A 'viewer' grant must not downgrade the editor's existing write access.
  const put = await app.inject({
    method: 'PUT',
    url: `/pages/${pageId}/access/grants`,
    headers: auth(owner.token),
    payload: { userId: editor.userId, role: 'viewer' },
  });
  assert.equal(put.statusCode, 200, put.body);

  const after = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(editor.token),
    payload: { pageId, type: 'text', content: 'still writes' },
  });
  assert.equal(after.statusCode, 200, `editor with a viewer grant must keep write access: ${after.body}`);
});
