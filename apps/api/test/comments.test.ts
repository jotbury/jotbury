// Jotbury — Stream S10 comments, @mentions, and notifications tests.
//
// Proves:
//   1. Role matrix across GET/POST/PATCH/resolve/reopen/DELETE (owner/admin/editor/commenter/viewer/outsider).
//   2. Author-only edit, reply-depth limit (1 level), member-only mentions (max 10).
//   3. Notifications for mentions + replies, no self-notifications, deduping, unread filter,
//      mark read (ids & all), and strict per-user isolation.
//   4. Plain-text storage (hostile HTML/script stays inert text), length bounds, and 30/min per-user rate limit.
//   5. Soft delete preserves thread shape; page delete cascades comments and notifications.
//   6. Direct Postgres RLS enforcement via withIdentity (no cross-tenant read, no impersonated
//      author_id, no cross-author UPDATE by commenter, no viewer INSERT, no hard DELETE,
//      and strict notification isolation).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import { type Role } from '../src/permissions.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

type App = ReturnType<typeof buildApp>;

interface Actor {
  userId: string;
  email: string;
  name: string;
  token: string;
  personalWorkspaceId: string;
}

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function registerActor(app: App, label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `cmt-${label}-${uniq}@example.com`;
  const name = `Comment ${label}`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name },
  });
  assert.equal(reg.statusCode, 200, `register ${label}: ${reg.body}`);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const wsRes = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) });
  assert.equal(wsRes.statusCode, 200, `list workspaces ${label}: ${wsRes.body}`);
  const workspaces = JSON.parse(wsRes.body) as { id: string }[];
  return {
    userId: body.user.id,
    email,
    name,
    token: body.accessToken,
    personalWorkspaceId: workspaces[0].id,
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

async function createPageAs(app: App, actor: Actor, workspaceId: string, title: string): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(actor.token),
    payload: { workspaceId, title },
  });
  assert.equal(res.statusCode, 200, `createPage ${title}: ${res.body}`);
  return (JSON.parse(res.body) as { id: string }).id;
}

let app: App;
let wsA: string;
let actors: Record<Role, Actor>;
let commenter2: Actor;
let outsider: Actor;
let pageA: string;
let pageA2: string;

before(async () => {
  app = buildApp();
  await app.ready();

  const owner = await registerActor(app, 'owner');
  const admin = await registerActor(app, 'admin');
  const editor = await registerActor(app, 'editor');
  const commenter = await registerActor(app, 'commenter');
  commenter2 = await registerActor(app, 'commenter2');
  const viewer = await registerActor(app, 'viewer');
  outsider = await registerActor(app, 'outsider');

  wsA = owner.personalWorkspaceId;
  await inviteAndAccept(app, owner, wsA, admin, 'admin');
  await inviteAndAccept(app, owner, wsA, editor, 'editor');
  await inviteAndAccept(app, owner, wsA, commenter, 'commenter');
  await inviteAndAccept(app, owner, wsA, commenter2, 'commenter');
  await inviteAndAccept(app, owner, wsA, viewer, 'viewer');

  actors = { owner, admin, editor, commenter, viewer };
  pageA = await createPageAs(app, owner, wsA, 'Discussion Page');
  pageA2 = await createPageAs(app, owner, wsA, 'Other Page');
});

after(async () => {
  await app?.close();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

test('role matrix: read, create, author-only edit, resolve/reopen, and delete', async () => {
  // GET /pages/:pageId/comments: all workspace roles 200, outsider 404.
  for (const role of ['owner', 'admin', 'editor', 'commenter', 'viewer'] as const) {
    const res = await app.inject({
      method: 'GET',
      url: `/pages/${pageA}/comments`,
      headers: auth(actors[role].token),
    });
    assert.equal(res.statusCode, 200, `GET comments [${role}]: ${res.body}`);
    const body = JSON.parse(res.body) as { threads: unknown[]; role: Role };
    assert.equal(body.role, role);
  }
  const outsiderGet = await app.inject({
    method: 'GET',
    url: `/pages/${pageA}/comments`,
    headers: auth(outsider.token),
  });
  assert.equal(outsiderGet.statusCode, 404, 'outsider GET comments must 404');

  // POST /pages/:pageId/comments: owner/admin/editor/commenter 200, viewer 403, outsider 404.
  for (const role of ['owner', 'admin', 'editor', 'commenter'] as const) {
    const res = await app.inject({
      method: 'POST',
      url: `/pages/${pageA}/comments`,
      headers: auth(actors[role].token),
      payload: { body: `Hello from ${role}` },
    });
    assert.equal(res.statusCode, 200, `POST comment [${role}]: ${res.body}`);
  }
  const viewerPost = await app.inject({
    method: 'POST',
    url: `/pages/${pageA}/comments`,
    headers: auth(actors.viewer.token),
    payload: { body: 'Viewer cannot comment' },
  });
  assert.equal(viewerPost.statusCode, 403);
  assert.deepEqual(JSON.parse(viewerPost.body), { error: 'forbidden' });

  const outsiderPost = await app.inject({
    method: 'POST',
    url: `/pages/${pageA}/comments`,
    headers: auth(outsider.token),
    payload: { body: 'Outsider cannot comment' },
  });
  assert.equal(outsiderPost.statusCode, 404);

  // Create a comment as commenter to test PATCH / resolve / reopen / DELETE.
  const createdRes = await app.inject({
    method: 'POST',
    url: `/pages/${pageA}/comments`,
    headers: auth(actors.commenter.token),
    payload: { body: 'Original commenter body' },
  });
  assert.equal(createdRes.statusCode, 200);
  const created = JSON.parse(createdRes.body) as { id: string; editedAt: string | null };
  assert.equal(created.editedAt, null);

  // PATCH /comments/:id: author only (even owner/admin/editor/viewer get 403; outsider 404).
  for (const role of ['owner', 'admin', 'editor', 'viewer'] as const) {
    const denied = await app.inject({
      method: 'PATCH',
      url: `/comments/${created.id}`,
      headers: auth(actors[role].token),
      payload: { body: `Tampered by ${role}` },
    });
    assert.equal(denied.statusCode, 403, `PATCH by non-author ${role} must 403`);
  }
  const outsiderPatch = await app.inject({
    method: 'PATCH',
    url: `/comments/${created.id}`,
    headers: auth(outsider.token),
    payload: { body: 'Outsider edit' },
  });
  assert.equal(outsiderPatch.statusCode, 404);

  const authorPatch = await app.inject({
    method: 'PATCH',
    url: `/comments/${created.id}`,
    headers: auth(actors.commenter.token),
    payload: { body: '  Edited body  ' },
  });
  assert.equal(authorPatch.statusCode, 200, authorPatch.body);
  const patched = JSON.parse(authorPatch.body) as { body: string; editedAt: string | null };
  assert.equal(patched.body, 'Edited body');
  assert.ok(patched.editedAt, 'editedAt must be set on edit');

  // Resolve / reopen: viewer 403, non-author commenter 403, outsider 404, author 200, editor+ 200.
  const viewerResolve = await app.inject({
    method: 'POST',
    url: `/comments/${created.id}/resolve`,
    headers: auth(actors.viewer.token),
  });
  assert.equal(viewerResolve.statusCode, 403);

  const otherCommenterResolve = await app.inject({
    method: 'POST',
    url: `/comments/${created.id}/resolve`,
    headers: auth(commenter2.token),
  });
  assert.equal(otherCommenterResolve.statusCode, 403);

  const outsiderResolve = await app.inject({
    method: 'POST',
    url: `/comments/${created.id}/resolve`,
    headers: auth(outsider.token),
  });
  assert.equal(outsiderResolve.statusCode, 404);

  const authorResolve = await app.inject({
    method: 'POST',
    url: `/comments/${created.id}/resolve`,
    headers: auth(actors.commenter.token),
  });
  assert.equal(authorResolve.statusCode, 200);
  assert.ok((JSON.parse(authorResolve.body) as { resolvedAt: string | null }).resolvedAt);

  const editorReopen = await app.inject({
    method: 'POST',
    url: `/comments/${created.id}/reopen`,
    headers: auth(actors.editor.token),
  });
  assert.equal(editorReopen.statusCode, 200);
  assert.equal((JSON.parse(editorReopen.body) as { resolvedAt: string | null }).resolvedAt, null);

  const editorResolve = await app.inject({
    method: 'POST',
    url: `/comments/${created.id}/resolve`,
    headers: auth(actors.editor.token),
  });
  assert.equal(editorResolve.statusCode, 200);

  // DELETE /comments/:id: viewer 403, non-author editor/commenter 403, outsider 404, admin 200.
  for (const actor of [actors.viewer, actors.editor, commenter2]) {
    const deniedDel = await app.inject({
      method: 'DELETE',
      url: `/comments/${created.id}`,
      headers: auth(actor.token),
    });
    assert.equal(deniedDel.statusCode, 403);
  }
  const outsiderDel = await app.inject({
    method: 'DELETE',
    url: `/comments/${created.id}`,
    headers: auth(outsider.token),
  });
  assert.equal(outsiderDel.statusCode, 404);

  const adminDel = await app.inject({
    method: 'DELETE',
    url: `/comments/${created.id}`,
    headers: auth(actors.admin.token),
  });
  assert.equal(adminDel.statusCode, 200);
});

test('reply depth limit (one level only) and cross-page parent rejection', async () => {
  const rootRes = await app.inject({
    method: 'POST',
    url: `/pages/${pageA}/comments`,
    headers: auth(actors.editor.token),
    payload: { body: 'Top-level thread' },
  });
  assert.equal(rootRes.statusCode, 200);
  const root = JSON.parse(rootRes.body) as { id: string };

  // Reply to top-level succeeds.
  const replyRes = await app.inject({
    method: 'POST',
    url: `/pages/${pageA}/comments`,
    headers: auth(actors.commenter.token),
    payload: { body: 'First-level reply', parentId: root.id },
  });
  assert.equal(replyRes.statusCode, 200);
  const reply = JSON.parse(replyRes.body) as { id: string; parentId: string };
  assert.equal(reply.parentId, root.id);

  // Replying to a reply must fail with 400.
  const nestedRes = await app.inject({
    method: 'POST',
    url: `/pages/${pageA}/comments`,
    headers: auth(actors.editor.token),
    payload: { body: 'Nested reply forbidden', parentId: reply.id },
  });
  assert.equal(nestedRes.statusCode, 400);

  // Resolving a reply must fail with 400.
  const resolveReply = await app.inject({
    method: 'POST',
    url: `/comments/${reply.id}/resolve`,
    headers: auth(actors.editor.token),
  });
  assert.equal(resolveReply.statusCode, 400);

  // Parent from a different page must fail with 404.
  const crossPageReply = await app.inject({
    method: 'POST',
    url: `/pages/${pageA2}/comments`,
    headers: auth(actors.editor.token),
    payload: { body: 'Wrong page parent', parentId: root.id },
  });
  assert.equal(crossPageReply.statusCode, 404);
});

test('mentions validation: rejects non-members and >10 mentions; accepts workspace members', async () => {
  const badMention = await app.inject({
    method: 'POST',
    url: `/pages/${pageA}/comments`,
    headers: auth(actors.editor.token),
    payload: { body: 'Pinging outsider', mentions: [outsider.userId] },
  });
  assert.equal(badMention.statusCode, 400, 'non-member mention must be rejected');

  const tooMany = Array.from({ length: 11 }, () => crypto.randomUUID());
  const overCap = await app.inject({
    method: 'POST',
    url: `/pages/${pageA}/comments`,
    headers: auth(actors.editor.token),
    payload: { body: 'Too many mentions', mentions: tooMany },
  });
  assert.equal(overCap.statusCode, 400, '>10 mentions must be rejected');

  const goodRes = await app.inject({
    method: 'POST',
    url: `/pages/${pageA}/comments`,
    headers: auth(actors.editor.token),
    payload: {
      body: 'Hey @commenter',
      mentions: [actors.commenter.userId, actors.commenter.userId],
    },
  });
  assert.equal(goodRes.statusCode, 200);
  const good = JSON.parse(goodRes.body) as { mentions: { id: string; name: string }[] };
  assert.equal(good.mentions.length, 1);
  assert.equal(good.mentions[0].id, actors.commenter.userId);
});

test('notifications: mention + reply created, no self-notify, deduped, mark read, and strict isolation', async () => {
  // Fresh actors in wsA so notification counts are deterministic.
  const alice = await registerActor(app, 'notif-alice');
  const bob = await registerActor(app, 'notif-bob');
  const carol = await registerActor(app, 'notif-carol');
  await inviteAndAccept(app, actors.owner, wsA, alice, 'commenter');
  await inviteAndAccept(app, actors.owner, wsA, bob, 'commenter');
  await inviteAndAccept(app, actors.owner, wsA, carol, 'commenter');

  // 1) Alice posts a comment mentioning herself + Bob -> only Bob notified, NOT Alice.
  const c1Res = await app.inject({
    method: 'POST',
    url: `/pages/${pageA}/comments`,
    headers: auth(alice.token),
    payload: { body: 'Hi @bob and @alice', mentions: [alice.userId, bob.userId] },
  });
  assert.equal(c1Res.statusCode, 200);
  const c1 = JSON.parse(c1Res.body) as { id: string };

  const aliceNotifs1 = JSON.parse(
    (await app.inject({ method: 'GET', url: '/notifications?unread=1', headers: auth(alice.token) })).body,
  ) as { items: { id: string }[]; unreadCount: number };
  assert.equal(aliceNotifs1.unreadCount, 0, 'self-mention must not notify');

  const bobNotifs1 = JSON.parse(
    (await app.inject({ method: 'GET', url: '/notifications?unread=1', headers: auth(bob.token) })).body,
  ) as { items: { id: string; kind: string; pageId: string; actor: { id: string } }[]; unreadCount: number };
  assert.equal(bobNotifs1.unreadCount, 1);
  assert.equal(bobNotifs1.items[0].kind, 'mention');
  assert.equal(bobNotifs1.items[0].pageId, pageA);
  assert.equal(bobNotifs1.items[0].actor.id, alice.userId);

  // 2) Bob replies to Alice AND mentions Alice + Carol in the same reply:
  //    Alice must get ONE notification (deduped), Carol gets ONE ('mention'), Bob gets 0.
  const r1Res = await app.inject({
    method: 'POST',
    url: `/pages/${pageA}/comments`,
    headers: auth(bob.token),
    payload: {
      body: 'Replying to @alice and looping @carol',
      parentId: c1.id,
      mentions: [alice.userId, carol.userId],
    },
  });
  assert.equal(r1Res.statusCode, 200);

  const aliceNotifs2 = JSON.parse(
    (await app.inject({ method: 'GET', url: '/notifications?unread=1', headers: auth(alice.token) })).body,
  ) as { items: { id: string; kind: string; commentId: string }[]; unreadCount: number };
  assert.equal(aliceNotifs2.unreadCount, 1, 'reply + mention of parent author must be deduped to 1');

  const carolNotifs = JSON.parse(
    (await app.inject({ method: 'GET', url: '/notifications?unread=1', headers: auth(carol.token) })).body,
  ) as { items: { id: string; kind: string }[]; unreadCount: number };
  assert.equal(carolNotifs.unreadCount, 1);
  assert.equal(carolNotifs.items[0].kind, 'mention');

  // 3) Alice replies to her own thread -> no self-reply notification.
  const selfReply = await app.inject({
    method: 'POST',
    url: `/pages/${pageA}/comments`,
    headers: auth(alice.token),
    payload: { body: 'Adding context', parentId: c1.id },
  });
  assert.equal(selfReply.statusCode, 200);
  const aliceNotifs3 = JSON.parse(
    (await app.inject({ method: 'GET', url: '/notifications?unread=1', headers: auth(alice.token) })).body,
  ) as { items: { id: string }[]; unreadCount: number };
  assert.equal(aliceNotifs3.unreadCount, 1, 'self-reply must not notify');

  // 4) Carol replies to Alice (no mention) -> Alice gets a 'reply' notification.
  const r2Res = await app.inject({
    method: 'POST',
    url: `/pages/${pageA}/comments`,
    headers: auth(carol.token),
    payload: { body: 'Plain reply', parentId: c1.id },
  });
  assert.equal(r2Res.statusCode, 200);
  const aliceNotifs4 = JSON.parse(
    (await app.inject({ method: 'GET', url: '/notifications?unread=1&limit=10', headers: auth(alice.token) })).body,
  ) as { items: { id: string; kind: string }[]; unreadCount: number };
  assert.equal(aliceNotifs4.unreadCount, 2);
  assert.equal(aliceNotifs4.items[0].kind, 'reply');

  // 5) Isolation: Bob cannot mark Alice's notifications read.
  const aliceNotifId = aliceNotifs4.items[0].id;
  const crossMark = await app.inject({
    method: 'POST',
    url: '/notifications/read',
    headers: auth(bob.token),
    payload: { ids: [aliceNotifId] },
  });
  assert.equal(crossMark.statusCode, 200);
  assert.equal((JSON.parse(crossMark.body) as { updated: number }).updated, 0);

  // Alice's notification is still unread.
  const aliceStillUnread = JSON.parse(
    (await app.inject({ method: 'GET', url: '/notifications?unread=1', headers: auth(alice.token) })).body,
  ) as { unreadCount: number };
  assert.equal(aliceStillUnread.unreadCount, 2);

  // 6) Alice marks one read, then marks all read.
  const markOne = await app.inject({
    method: 'POST',
    url: '/notifications/read',
    headers: auth(alice.token),
    payload: { ids: [aliceNotifId] },
  });
  assert.equal(markOne.statusCode, 200);
  assert.equal((JSON.parse(markOne.body) as { updated: number }).updated, 1);

  const markAll = await app.inject({
    method: 'POST',
    url: '/notifications/read',
    headers: auth(alice.token),
    payload: { all: true },
  });
  assert.equal(markAll.statusCode, 200);
  assert.equal((JSON.parse(markAll.body) as { updated: number }).updated, 1);

  const aliceAfterAll = JSON.parse(
    (await app.inject({ method: 'GET', url: '/notifications?unread=1', headers: auth(alice.token) })).body,
  ) as { unreadCount: number };
  assert.equal(aliceAfterAll.unreadCount, 0);
});

test('plain-text storage, length limits, and 30/min per-user rate limit', async () => {
  // Hostile HTML/script stays verbatim plain text.
  const hostile = '<script>alert("xss")</script><img src=x onerror=alert(1)>';
  const htmlRes = await app.inject({
    method: 'POST',
    url: `/pages/${pageA}/comments`,
    headers: auth(actors.editor.token),
    payload: { body: `  ${hostile}  ` },
  });
  assert.equal(htmlRes.statusCode, 200);
  assert.equal((JSON.parse(htmlRes.body) as { body: string }).body, hostile);

  // Empty / whitespace-only rejected.
  const emptyRes = await app.inject({
    method: 'POST',
    url: `/pages/${pageA}/comments`,
    headers: auth(actors.editor.token),
    payload: { body: '   \n\t  ' },
  });
  assert.equal(emptyRes.statusCode, 400);

  // Over 4000 chars rejected; exactly 4000 chars accepted.
  const overRes = await app.inject({
    method: 'POST',
    url: `/pages/${pageA}/comments`,
    headers: auth(actors.editor.token),
    payload: { body: 'a'.repeat(4001) },
  });
  assert.equal(overRes.statusCode, 400);

  const exactRes = await app.inject({
    method: 'POST',
    url: `/pages/${pageA}/comments`,
    headers: auth(actors.editor.token),
    payload: { body: 'a'.repeat(4000) },
  });
  assert.equal(exactRes.statusCode, 200);

  // Rate limit: fresh user gets 30/min, 31st is 429; another user is unaffected.
  const spammer = await registerActor(app, 'rate-spammer');
  await inviteAndAccept(app, actors.owner, wsA, spammer, 'commenter');
  for (let i = 0; i < 30; i++) {
    const r = await app.inject({
      method: 'POST',
      url: `/pages/${pageA}/comments`,
      headers: auth(spammer.token),
      payload: { body: `Burst comment ${i}` },
    });
    assert.equal(r.statusCode, 200, `burst #${i}: ${r.body}`);
  }
  const blocked = await app.inject({
    method: 'POST',
    url: `/pages/${pageA}/comments`,
    headers: auth(spammer.token),
    payload: { body: 'Burst comment 31' },
  });
  assert.equal(blocked.statusCode, 429, '31st comment in 1 min must return 429');
  assert.ok(blocked.headers['retry-after'], '429 must include Retry-After header');

  // Another user is not blocked by spammer's bucket.
  const otherOk = await app.inject({
    method: 'POST',
    url: `/pages/${pageA}/comments`,
    headers: auth(actors.owner.token),
    payload: { body: 'Owner still allowed' },
  });
  assert.equal(otherOk.statusCode, 200);
});

test('soft delete preserves thread shape and page delete cascades comments and notifications', async () => {
  const disposablePage = await createPageAs(app, actors.owner, wsA, 'Disposable Thread Page');

  const rootRes = await app.inject({
    method: 'POST',
    url: `/pages/${disposablePage}/comments`,
    headers: auth(actors.commenter.token),
    payload: { body: 'Parent to be soft-deleted', mentions: [actors.editor.userId] },
  });
  assert.equal(rootRes.statusCode, 200);
  const root = JSON.parse(rootRes.body) as { id: string };

  const replyRes = await app.inject({
    method: 'POST',
    url: `/pages/${disposablePage}/comments`,
    headers: auth(actors.editor.token),
    payload: { body: 'Surviving reply', parentId: root.id },
  });
  assert.equal(replyRes.statusCode, 200);
  const reply = JSON.parse(replyRes.body) as { id: string };

  // Soft-delete the parent as its author.
  const delRes = await app.inject({
    method: 'DELETE',
    url: `/comments/${root.id}`,
    headers: auth(actors.commenter.token),
  });
  assert.equal(delRes.statusCode, 200);

  // Thread shape is preserved: parent is marked deleted with empty body, reply remains attached.
  const listRes = await app.inject({
    method: 'GET',
    url: `/pages/${disposablePage}/comments`,
    headers: auth(actors.editor.token),
  });
  assert.equal(listRes.statusCode, 200);
  const { threads } = JSON.parse(listRes.body) as {
    threads: { id: string; deleted: boolean; body: string; replies: { id: string; body: string }[] }[];
  };
  assert.equal(threads.length, 1);
  assert.equal(threads[0].id, root.id);
  assert.equal(threads[0].deleted, true);
  assert.equal(threads[0].body, '');
  assert.equal(threads[0].replies.length, 1);
  assert.equal(threads[0].replies[0].id, reply.id);
  assert.equal(threads[0].replies[0].body, 'Surviving reply');

  // Cannot edit a soft-deleted comment.
  const editDeleted = await app.inject({
    method: 'PATCH',
    url: `/comments/${root.id}`,
    headers: auth(actors.commenter.token),
    payload: { body: 'Resurrected' },
  });
  assert.equal(editDeleted.statusCode, 404);

  // Deleting the page cascades comments and notifications.
  const pageDel = await app.inject({
    method: 'DELETE',
    url: `/pages/${disposablePage}`,
    headers: auth(actors.owner.token),
  });
  assert.equal(pageDel.statusCode, 200);
  // Delete is a soft delete (trash); the cascade happens on permanent delete.
  const pagePerm = await app.inject({
    method: 'DELETE',
    url: `/pages/${disposablePage}/permanent`,
    headers: auth(actors.owner.token),
  });
  assert.equal(pagePerm.statusCode, 200);

  const remainingComments = await withIdentity(actors.owner.userId, (tx) =>
    tx.comment.findMany({ where: { pageId: disposablePage } }),
  );
  assert.equal(remainingComments.length, 0, 'page delete must cascade comments');

  const remainingNotifs = await withIdentity(actors.editor.userId, (tx) =>
    tx.notification.findMany({ where: { pageId: disposablePage } }),
  );
  assert.equal(remainingNotifs.length, 0, 'page delete must cascade notifications');
});

test('DB layer (RLS): direct withIdentity checks on comments and notifications', async () => {
  // Seed a comment by owner on pageA.
  const ownerComment = await withIdentity(actors.owner.userId, (tx) =>
    tx.comment.create({
      data: {
        workspaceId: wsA,
        pageId: pageA,
        authorId: actors.owner.userId,
        body: 'Owner RLS comment',
      },
    }),
  );

  // 1) Commenter cannot UPDATE someone else's comment via RLS.
  const cmtUpdateCount = await withIdentity(actors.commenter.userId, (tx) =>
    tx.comment.updateMany({ where: { id: ownerComment.id }, data: { body: 'Hijacked' } }),
  );
  assert.equal(cmtUpdateCount.count, 0, 'commenter must not UPDATE another user comment via RLS');

  // 2) Commenter cannot INSERT a comment impersonating another author_id.
  await assert.rejects(
    () =>
      withIdentity(actors.commenter.userId, (tx) =>
        tx.comment.create({
          data: {
            workspaceId: wsA,
            pageId: pageA,
            authorId: actors.owner.userId,
            body: 'Impersonated',
          },
        }),
      ),
    /row-level security|42501/i,
    'commenter cannot insert with another author_id',
  );

  // 3) Viewer cannot INSERT a comment directly via RLS.
  await assert.rejects(
    () =>
      withIdentity(actors.viewer.userId, (tx) =>
        tx.comment.create({
          data: {
            workspaceId: wsA,
            pageId: pageA,
            authorId: actors.viewer.userId,
            body: 'Viewer RLS bypass',
          },
        }),
      ),
    /row-level security|42501/i,
    'viewer cannot insert comment via RLS',
  );

  // 4) Outsider cannot read or insert comments in another workspace.
  const outsiderRows = await withIdentity(outsider.userId, (tx) =>
    tx.comment.findMany({ where: { pageId: pageA } }),
  );
  assert.equal(outsiderRows.length, 0, 'outsider must see 0 comments from another workspace');

  await assert.rejects(
    () =>
      withIdentity(outsider.userId, (tx) =>
        tx.comment.create({
          data: {
            workspaceId: wsA,
            pageId: pageA,
            authorId: outsider.userId,
            body: 'Cross-tenant insert',
          },
        }),
      ),
    /row-level security|42501/i,
    'outsider cannot insert comment in another workspace',
  );

  // 5) No hard DELETE grant on comments for the app role.
  await assert.rejects(
    () =>
      withIdentity(actors.owner.userId, (tx) =>
        tx.comment.deleteMany({ where: { id: ownerComment.id } }),
      ),
    /permission denied|42501/i,
    'app role must not have DELETE privilege on comments',
  );

  // 6) Notifications RLS: user cannot read/update another user's notification, nor insert for a non-member.
  const notifId = crypto.randomUUID();
  await withIdentity(actors.owner.userId, (tx) =>
    tx.$executeRawUnsafe(
      `INSERT INTO notifications
         (id, workspace_id, user_id, kind, comment_id, page_id, actor_id, created_at)
       VALUES ($1, $2, $3, 'mention', $4, $5, $6, now())`,
      notifId,
      wsA,
      actors.editor.userId,
      ownerComment.id,
      pageA,
      actors.owner.userId,
    ),
  );

  const foreignNotifs = await withIdentity(actors.commenter.userId, (tx) =>
    tx.notification.findMany({ where: { id: notifId } }),
  );
  assert.equal(foreignNotifs.length, 0, 'user cannot SELECT another user notification via RLS');

  const foreignUpd = await withIdentity(actors.commenter.userId, (tx) =>
    tx.notification.updateMany({ where: { id: notifId }, data: { readAt: new Date() } }),
  );
  assert.equal(foreignUpd.count, 0, 'user cannot UPDATE another user notification via RLS');

  await assert.rejects(
    () =>
      withIdentity(actors.owner.userId, (tx) =>
        tx.$executeRawUnsafe(
          `INSERT INTO notifications
             (id, workspace_id, user_id, kind, comment_id, page_id, actor_id, created_at)
           VALUES ($1, $2, $3, 'mention', $4, $5, $6, now())`,
          crypto.randomUUID(),
          wsA,
          outsider.userId,
          ownerComment.id,
          pageA,
          actors.owner.userId,
        ),
      ),
    /row-level security|42501/i,
    'cannot insert notification for a non-member',
  );
});

test('a reply listed before its parent (same or earlier created_at) is still nested under that parent', async () => {
  // Comments are listed by created_at, then id. A reply whose row sorts before its parent's (equal timestamps, or a
  // clock step) takes the orphan path in listComments and is attached after the loop. Pinned here with an explicit
  // timestamp so the path is covered on every run, not only when two inserts happen to tie.
  const pg = await import('pg');
  const cfg = process.env.DATABASE_URL
    ? { connectionString: process.env.DATABASE_URL }
    : { host: '/tmp', user: 'postgres', database: 'notion_test' };
  const superC = new pg.default.Client(cfg);
  await superC.connect();
  try {
    const rootRes = await app.inject({
      method: 'POST',
      url: `/pages/${pageA2}/comments`,
      headers: auth(actors.editor.token),
      payload: { body: 'Orphan-order parent' },
    });
    assert.equal(rootRes.statusCode, 200, rootRes.body);
    const root = JSON.parse(rootRes.body) as { id: string };
    const replyRes = await app.inject({
      method: 'POST',
      url: `/pages/${pageA2}/comments`,
      headers: auth(actors.commenter.token),
      payload: { body: 'Orphan-order reply', parentId: root.id },
    });
    assert.equal(replyRes.statusCode, 200, replyRes.body);
    const reply = JSON.parse(replyRes.body) as { id: string };
    await superC.query(
      `UPDATE comments SET created_at = (SELECT created_at - interval '1 second' FROM comments WHERE id = $2) WHERE id = $1`,
      [reply.id, root.id],
    );
    const list = await app.inject({ method: 'GET', url: `/pages/${pageA2}/comments`, headers: auth(actors.editor.token) });
    assert.equal(list.statusCode, 200, list.body);
    const threads = (JSON.parse(list.body) as { threads: Array<{ id: string; replies: Array<{ id: string }> }> }).threads;
    const thread = threads.find((t) => t.id === root.id);
    assert.ok(thread, 'the parent thread is listed');
    assert.deepEqual(thread.replies.map((r) => r.id), [reply.id], 'the earlier-sorted reply is nested under its parent');
    assert.ok(!threads.some((t) => t.id === reply.id), 'the reply is not listed as a thread of its own');
  } finally {
    await superC.end();
  }
});

test('comment anchorQuote: create, read back, validation, reply rejection, and page privacy', async () => {
  const anchorPage = await createPageAs(app, actors.owner, wsA, 'Anchor Page');
  const otherPage = await createPageAs(app, actors.owner, wsA, 'Other Anchor Page');

  const createDocBlock = async (pageId: string, text: string): Promise<string> => {
    const res = await app.inject({
      method: 'POST',
      url: '/blocks',
      headers: auth(actors.owner.token),
      payload: {
        pageId,
        type: 'doc',
        content: JSON.stringify({
          type: 'doc',
          content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
        }),
      },
    });
    assert.equal(res.statusCode, 200, `create block: ${res.body}`);
    return (JSON.parse(res.body) as { id: string }).id;
  };

  const blockOnPage = await createDocBlock(anchorPage, 'Anchored sentence in block');
  const blockOnOtherPage = await createDocBlock(otherPage, 'Other page block');

  // 1) Comment without anchorQuote (omitted or explicit null) returns anchorQuote: null.
  const noAnchorRes = await app.inject({
    method: 'POST',
    url: `/pages/${anchorPage}/comments`,
    headers: auth(actors.commenter.token),
    payload: { body: 'Unanchored comment' },
  });
  assert.equal(noAnchorRes.statusCode, 200, noAnchorRes.body);
  const noAnchor = JSON.parse(noAnchorRes.body) as { id: string; anchorQuote: string | null };
  assert.equal(noAnchor.anchorQuote, null);

  const nullAnchorRes = await app.inject({
    method: 'POST',
    url: `/pages/${anchorPage}/comments`,
    headers: auth(actors.commenter.token),
    payload: { body: 'Explicit null anchor', anchorQuote: null },
  });
  assert.equal(nullAnchorRes.statusCode, 200, nullAnchorRes.body);
  assert.equal((JSON.parse(nullAnchorRes.body) as { anchorQuote: string | null }).anchorQuote, null);

  // 2) Create with valid anchorQuote (trimmed) and read back on create, list, update, resolve.
  const anchoredRes = await app.inject({
    method: 'POST',
    url: `/pages/${anchorPage}/comments`,
    headers: auth(actors.commenter.token),
    payload: {
      body: 'Comment on selection',
      blockId: blockOnPage,
      anchorQuote: '  Anchored sentence  ',
    },
  });
  assert.equal(anchoredRes.statusCode, 200, anchoredRes.body);
  const anchored = JSON.parse(anchoredRes.body) as {
    id: string;
    blockId: string | null;
    anchorQuote: string | null;
  };
  assert.equal(anchored.blockId, blockOnPage);
  assert.equal(anchored.anchorQuote, 'Anchored sentence');

  const exact300 = 'x'.repeat(300);
  const exactRes = await app.inject({
    method: 'POST',
    url: `/pages/${anchorPage}/comments`,
    headers: auth(actors.commenter.token),
    payload: { body: 'Max anchor', blockId: blockOnPage, anchorQuote: exact300 },
  });
  assert.equal(exactRes.statusCode, 200, exactRes.body);
  assert.equal((JSON.parse(exactRes.body) as { anchorQuote: string | null }).anchorQuote, exact300);

  const patchRes = await app.inject({
    method: 'PATCH',
    url: `/comments/${anchored.id}`,
    headers: auth(actors.commenter.token),
    payload: { body: 'Updated body' },
  });
  assert.equal(patchRes.statusCode, 200, patchRes.body);
  assert.equal((JSON.parse(patchRes.body) as { anchorQuote: string | null }).anchorQuote, 'Anchored sentence');

  const resolveRes = await app.inject({
    method: 'POST',
    url: `/comments/${anchored.id}/resolve`,
    headers: auth(actors.editor.token),
  });
  assert.equal(resolveRes.statusCode, 200, resolveRes.body);
  assert.equal((JSON.parse(resolveRes.body) as { anchorQuote: string | null }).anchorQuote, 'Anchored sentence');

  const listRes = await app.inject({
    method: 'GET',
    url: `/pages/${anchorPage}/comments`,
    headers: auth(actors.viewer.token),
  });
  assert.equal(listRes.statusCode, 200, listRes.body);
  const { threads } = JSON.parse(listRes.body) as {
    threads: Array<{ id: string; anchorQuote: string | null }>;
  };
  assert.equal(threads.find((t) => t.id === anchored.id)?.anchorQuote, 'Anchored sentence');
  assert.equal(threads.find((t) => t.id === noAnchor.id)?.anchorQuote, null);

  // 3) Rejections (all 400):
  // - anchorQuote without blockId
  const missingBlock = await app.inject({
    method: 'POST',
    url: `/pages/${anchorPage}/comments`,
    headers: auth(actors.commenter.token),
    payload: { body: 'Missing blockId', anchorQuote: 'Anchored sentence' },
  });
  assert.equal(missingBlock.statusCode, 400);

  // - anchorQuote with blockId from another page
  const wrongPageBlock = await app.inject({
    method: 'POST',
    url: `/pages/${anchorPage}/comments`,
    headers: auth(actors.commenter.token),
    payload: { body: 'Wrong page block', blockId: blockOnOtherPage, anchorQuote: 'Other page' },
  });
  assert.equal(wrongPageBlock.statusCode, 400);

  // - anchorQuote on a reply
  const replyWithAnchor = await app.inject({
    method: 'POST',
    url: `/pages/${anchorPage}/comments`,
    headers: auth(actors.commenter.token),
    payload: {
      body: 'Reply with anchor',
      parentId: anchored.id,
      blockId: blockOnPage,
      anchorQuote: 'Anchored sentence',
    },
  });
  assert.equal(replyWithAnchor.statusCode, 400);

  // - empty, whitespace-only, over-length, and control-character anchorQuote
  for (const badQuote of ['', '   ', 'q'.repeat(301), 'line\nbreak', 'tab\tchar', 'nul\u0000byte']) {
    const badRes = await app.inject({
      method: 'POST',
      url: `/pages/${anchorPage}/comments`,
      headers: auth(actors.commenter.token),
      payload: { body: 'Invalid quote', blockId: blockOnPage, anchorQuote: badQuote },
    });
    assert.equal(badRes.statusCode, 400, `expected 400 for bad quote ${JSON.stringify(badQuote)}`);
  }

  // 4) Soft-deleted anchored comment redacts anchorQuote to null.
  const delRes = await app.inject({
    method: 'DELETE',
    url: `/comments/${anchored.id}`,
    headers: auth(actors.commenter.token),
  });
  assert.equal(delRes.statusCode, 200);
  const afterDelList = await app.inject({
    method: 'GET',
    url: `/pages/${anchorPage}/comments`,
    headers: auth(actors.viewer.token),
  });
  assert.equal(afterDelList.statusCode, 200);
  const afterDelThreads = (JSON.parse(afterDelList.body) as { threads: Array<{ id: string; anchorQuote: string | null }> }).threads;
  assert.equal(afterDelThreads.find((t) => t.id === anchored.id)?.anchorQuote, null);

  // 5) Other user cannot read anchored comment when they cannot read the page.
  const privRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsA}/pages`,
    headers: auth(actors.owner.token),
    payload: { title: 'Private Anchor Page', visibility: 'private' },
  });
  assert.equal(privRes.statusCode, 200, privRes.body);
  const privPageId = (JSON.parse(privRes.body) as { id: string }).id;
  const privBlockId = await createDocBlock(privPageId, 'Secret text');
  const privCmtRes = await app.inject({
    method: 'POST',
    url: `/pages/${privPageId}/comments`,
    headers: auth(actors.owner.token),
    payload: { body: 'Private comment', blockId: privBlockId, anchorQuote: 'Secret text' },
  });
  assert.equal(privCmtRes.statusCode, 200, privCmtRes.body);

  const memberDenied = await app.inject({
    method: 'GET',
    url: `/pages/${privPageId}/comments`,
    headers: auth(actors.editor.token),
  });
  assert.equal(memberDenied.statusCode, 404);

  const outsiderDenied = await app.inject({
    method: 'GET',
    url: `/pages/${privPageId}/comments`,
    headers: auth(outsider.token),
  });
  assert.equal(outsiderDenied.statusCode, 404);
});
