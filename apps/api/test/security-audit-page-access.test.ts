// Jotbury — tests for the two page-access questions raised by the 2026-11-24 security audit, settled against the
// test database.
//
//  NV-05  CONFIRMED and fixed: a member holding only a view grant on someone else's private page could still create
//         a child page under it (the child inherits "private", so it was hidden from the page's owner).
//  NV-06  Decided 2026-12-20 (audit run-6): an editor grant on a private page allows editing only. Sharing and
//         moving it stay with its creator (test/editor-grant-scope.test.ts covers the full surface).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

type App = ReturnType<typeof buildApp>;

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function register(app: App, label: string) {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `audit-pa-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `Audit ${label}` },
  });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const ws = JSON.parse((await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) })).body) as Array<{
    id: string;
  }>;
  return { email, jwt: body.accessToken, userId: body.user.id, workspaceId: ws[0].id };
}

async function addEditor(app: App, owner: { jwt: string; workspaceId: string }, member: { jwt: string; email: string }) {
  const inv = await app.inject({
    method: 'POST',
    url: '/invites',
    headers: auth(owner.jwt),
    payload: { workspaceId: owner.workspaceId, email: member.email, role: 'editor' },
  });
  assert.equal(inv.statusCode, 200, inv.body);
  const token = await mailedInviteToken(inv);
  const acc = await app.inject({ method: 'POST', url: '/invites/accept', headers: auth(member.jwt), payload: { token } });
  assert.equal(acc.statusCode, 200, acc.body);
}

async function privatePage(app: App, owner: { jwt: string; workspaceId: string }) {
  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/pages`,
    headers: auth(owner.jwt),
    payload: { title: 'Owner private page', visibility: 'private' },
  });
  assert.equal(res.statusCode, 200, res.body);
  return JSON.parse(res.body) as { id: string };
}

async function grant(app: App, owner: { jwt: string }, pageId: string, userId: string, role: 'viewer' | 'commenter' | 'editor') {
  const res = await app.inject({
    method: 'PUT',
    url: `/pages/${pageId}/access/grants`,
    headers: auth(owner.jwt),
    payload: { userId, role },
  });
  assert.equal(res.statusCode, 200, res.body);
}

test('NV-05: a view-only grantee cannot create a child page under the private page', async () => {
  const app = buildApp();
  try {
    const owner = await register(app, 'nv05-owner');
    const member = await register(app, 'nv05-member');
    await addEditor(app, owner, member);
    const page = await privatePage(app, owner);
    await grant(app, owner, page.id, member.userId, 'viewer');

    const child = await app.inject({
      method: 'POST',
      url: '/pages',
      headers: auth(member.jwt),
      payload: { workspaceId: owner.workspaceId, parentId: page.id, title: 'hidden child' },
    });
    assert.equal(child.statusCode, 403, child.body);

    // A grantee who may edit the page can add children, as before.
    await grant(app, owner, page.id, member.userId, 'editor');
    const ok = await app.inject({
      method: 'POST',
      url: '/pages',
      headers: auth(member.jwt),
      payload: { workspaceId: owner.workspaceId, parentId: page.id, title: 'allowed child' },
    });
    assert.equal(ok.statusCode, 200, ok.body);
  } finally {
    await app.close();
  }
});

test('NV-06: an editor grant on a private page lets the grantee edit it, but not share it or move it between spaces', async () => {
  const app = buildApp();
  try {
    const owner = await register(app, 'nv06-owner');
    const editor = await register(app, 'nv06-editor');
    const viewer = await register(app, 'nv06-viewer');
    await addEditor(app, owner, editor);
    await addEditor(app, owner, viewer);
    const page = await privatePage(app, owner);

    // A viewer or commenter grant cannot publish or re-grant.
    await grant(app, owner, page.id, viewer.userId, 'viewer');
    assert.equal(
      (await app.inject({ method: 'POST', url: `/pages/${page.id}/share`, headers: auth(viewer.jwt), payload: { permission: 'view' } })).statusCode,
      403,
    );

    // An editor grant allows editing only: no share link, no grants.
    await grant(app, owner, page.id, editor.userId, 'editor');
    const share = await app.inject({
      method: 'POST',
      url: `/pages/${page.id}/share`,
      headers: auth(editor.jwt),
      payload: { permission: 'view' },
    });
    assert.equal(share.statusCode, 403, share.body);

    // Moving the page between spaces stays with its creator.
    const move = await app.inject({
      method: 'PATCH',
      url: `/pages/${page.id}/move-space`,
      headers: auth(editor.jwt),
      payload: { visibility: 'workspace' },
    });
    assert.equal(move.statusCode, 403, move.body);
  } finally {
    await app.close();
  }
});

// Audit run-6 (2026-12-18), jotbury.pages.child-under-readonly-parent: NV-05 closed POST /pages, but moving a page under
// a parent (PATCH /pages/:id) and duplicating a child (the copy lands under the same parent) still hung a page under a
// private page the caller may only view or comment on.
test('run-6: a view or comment grantee cannot move their own page under the private page', async () => {
  const app = buildApp();
  try {
    const owner = await register(app, 'r6mv-owner');
    const member = await register(app, 'r6mv-member');
    await addEditor(app, owner, member);
    const page = await privatePage(app, owner);
    const mine = await privatePage(app, { jwt: member.jwt, workspaceId: owner.workspaceId });
    for (const role of ['viewer', 'commenter'] as const) {
      await grant(app, owner, page.id, member.userId, role);
      const moved = await app.inject({
        method: 'PATCH',
        url: `/pages/${mine.id}`,
        headers: auth(member.jwt),
        payload: { parentId: page.id },
      });
      assert.equal(moved.statusCode, 403, `${role}: ${moved.body}`);
    }
    // A grantee who may edit the page can move a page under it, as before.
    await grant(app, owner, page.id, member.userId, 'editor');
    const ok = await app.inject({ method: 'PATCH', url: `/pages/${mine.id}`, headers: auth(member.jwt), payload: { parentId: page.id } });
    assert.equal(ok.statusCode, 200, ok.body);
  } finally {
    await app.close();
  }
});

test('run-6: a view-only grantee cannot duplicate a child into the private page', async () => {
  const app = buildApp();
  try {
    const owner = await register(app, 'r6dup-owner');
    const member = await register(app, 'r6dup-member');
    await addEditor(app, owner, member);
    const page = await privatePage(app, owner);
    await grant(app, owner, page.id, member.userId, 'editor');
    const child = await app.inject({
      method: 'POST',
      url: '/pages',
      headers: auth(member.jwt),
      payload: { workspaceId: owner.workspaceId, parentId: page.id, title: 'member child' },
    });
    assert.equal(child.statusCode, 200, child.body);
    const childId = (JSON.parse(child.body) as { id: string }).id;

    await grant(app, owner, page.id, member.userId, 'viewer');
    const dup = await app.inject({ method: 'POST', url: `/pages/${childId}/duplicate`, headers: auth(member.jwt) });
    assert.equal(dup.statusCode, 403, dup.body);

    await grant(app, owner, page.id, member.userId, 'editor');
    const ok = await app.inject({ method: 'POST', url: `/pages/${childId}/duplicate`, headers: auth(member.jwt) });
    assert.ok(ok.statusCode === 200 || ok.statusCode === 201, ok.body);
  } finally {
    await app.close();
  }
});
